import { createHash } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import os from "node:os";
import type { HostAddressCandidate, HostAddressKind } from "./panel-contract.js";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

export interface WebSocketClientHandle {
  readonly id: string;
  readonly remoteAddress: string;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
}

export interface LocalWebSocketServer {
  readonly port: number;
  readonly bindHost: string;
  close(): Promise<void>;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const raw = ip.split(".");
  if (raw.length !== 4) return null;
  const nums: number[] = [];
  for (const part of raw) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function isTailscaleIp(ip: string): boolean {
  const parts = parseIpv4Octets(ip);
  return parts !== null && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isLinkLocalOrFakeProxyIp(ip: string): boolean {
  const parts = parseIpv4Octets(ip);
  if (!parts) return false;
  // 169.254.0.0/16 (APIPA link-local)
  if (parts[0] === 169 && parts[1] === 254) return true;
  // 198.18.0.0/15 (RFC 2544 benchmark / Clash / Surge / Mihomo Fake-IP TUN)
  if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
  return false;
}

function isPrivateLanIp(ip: string): boolean {
  const parts = parseIpv4Octets(ip);
  if (!parts) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function isVirtualInterfaceName(name: string): boolean {
  return /^(?:utun|tun|tap|ppp|wg|tailscale|docker|veth|br-|bridge|vmnet|vboxnet|awdl|llw|lo|anpi|ap)(?:\d|$|[-_])/i.test(name);
}

function formatAdvertisableLiteral(host: string): string {
  return host.includes(":") && !(host.startsWith("[") && host.endsWith("]")) ? `[${host}]` : host;
}

function classifyHostAddress(interfaceName: string, ip: string): HostAddressKind {
  if (isTailscaleIp(ip)) return "tailscale";
  if (isPrivateLanIp(ip)) return isVirtualInterfaceName(interfaceName) ? "vpn" : "lan";
  return "other";
}

function interfaceRank(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "en0" || lower === "eth0" || lower === "wlan0" || lower === "wi-fi") return 0;
  if (/^(en|eth|wlan)\d+$/.test(lower)) return 1;
  return 2;
}

const KIND_PRIORITY: Record<HostAddressKind, number> = {
  lan: 0,
  tailscale: 1,
  vpn: 2,
  other: 3,
};

export function listAdvertisableHosts(
  bindHost = "0.0.0.0",
  ifacesOverride?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): HostAddressCandidate[] {
  const ifaces = ifacesOverride ?? os.networkInterfaces();
  const raw: Array<{ address: string; interfaceName: string; kind: HostAddressKind }> = [];
  for (const [interfaceName, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (!info || info.family !== "IPv4" || info.internal) continue;
      if (isLinkLocalOrFakeProxyIp(info.address)) continue;
      raw.push({
        address: info.address,
        interfaceName,
        kind: classifyHostAddress(interfaceName, info.address),
      });
    }
  }

  raw.sort((a, b) => {
    const kindDiff = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
    if (kindDiff !== 0) return kindDiff;
    const rankDiff = interfaceRank(a.interfaceName) - interfaceRank(b.interfaceName);
    if (rankDiff !== 0) return rankDiff;
    const ifaceDiff = a.interfaceName.localeCompare(b.interfaceName, undefined, { numeric: true });
    if (ifaceDiff !== 0) return ifaceDiff;
    return a.address.localeCompare(b.address, undefined, { numeric: true });
  });

  const seen = new Set<string>();
  const deduped: Array<{ address: string; interfaceName: string; kind: HostAddressKind }> = [];
  for (const item of raw) {
    if (seen.has(item.address)) continue;
    seen.add(item.address);
    deduped.push(item);
  }

  const trimmedBind = bindHost.trim();
  if (trimmedBind && trimmedBind !== "0.0.0.0" && trimmedBind !== "::") {
    const formattedBind = formatAdvertisableLiteral(trimmedBind);
    const existingIdx = deduped.findIndex((item) => item.address === formattedBind);
    if (existingIdx >= 0) {
      const [found] = deduped.splice(existingIdx, 1);
      deduped.unshift(found!);
    } else {
      deduped.unshift({
        address: formattedBind,
        interfaceName: "bindHost",
        kind: classifyHostAddress("bindHost", formattedBind),
      });
    }
  }

  return deduped.map((item, idx) => (idx === 0 ? { ...item, recommended: true } : item));
}

export function detectAdvertisableHost(
  bindHost: string,
  ifacesOverride?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string {
  const trimmedBind = bindHost.trim();
  if (trimmedBind && trimmedBind !== "0.0.0.0" && trimmedBind !== "::") {
    return formatAdvertisableLiteral(trimmedBind);
  }
  return listAdvertisableHosts(bindHost, ifacesOverride)[0]?.address ?? "127.0.0.1";
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
    return Buffer.concat([header, payload]);
  }
  if (len < 65536) {
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function encodeCloseFrame(code: number, reason: string): Buffer {
  const reasonBytes = Buffer.from(reason.slice(0, 120), "utf8");
  const payload = Buffer.allocUnsafe(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

export async function startLocalWebSocketServer(options: {
  bindHost: string;
  port: number;
  onClient: (client: WebSocketClientHandle, handlers: {
    setHandlers(h: {
      onMessage: (text: string) => void;
      onClose: (code: number | null, reason: string) => void;
      onError: (error: Error) => void;
    }): void;
  }) => void;
}): Promise<LocalWebSocketServer> {
  const clients = new Set<Duplex>();
  let seqId = 0;

  const server = http.createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("WebSocket Upgrade Required");
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    if (typeof key !== "string" || !key || upgrade !== "websocket") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    clients.add(socket);
    const id = `ws_${++seqId}`;
    let closed = false;
    let buffer = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    let fragmentTotal = 0;
    let clientHandlers: {
      onMessage: (text: string) => void;
      onClose: (code: number | null, reason: string) => void;
      onError: (error: Error) => void;
    } | null = null;

    const cleanup = (code: number | null, reason: string) => {
      if (closed) return;
      closed = true;
      clients.delete(socket);
      clientHandlers?.onClose(code, reason);
    };

    const handle: WebSocketClientHandle = {
      id,
      remoteAddress: req.socket.remoteAddress ?? "unknown",
      sendText(text: string) {
        if (closed || socket.destroyed) return;
        socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
      },
      close(code = 1000, reason = "normal_closure") {
        if (closed) return;
        if (!socket.destroyed) {
          try {
            socket.write(encodeCloseFrame(code, reason));
          } catch {
            // Socket already closing.
          }
          socket.end();
        }
        cleanup(code, reason);
      },
    };

    options.onClient(handle, {
      setHandlers(h) {
        clientHandlers = h;
      },
    });

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0]!;
        const b1 = buffer[1]!;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            handle.close(1009, "message_too_large");
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        if (payloadLen > MAX_FRAME_BYTES) {
          handle.close(1009, "message_too_large");
          return;
        }
        const maskOffset = offset;
        if (masked) offset += 4;
        if (buffer.length < offset + payloadLen) return;

        const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        if (masked) {
          const mask = buffer.subarray(maskOffset, maskOffset + 4);
          for (let i = 0; i < payload.length; i++) {
            payload[i] = payload[i]! ^ mask[i % 4]!;
          }
        }
        buffer = buffer.subarray(offset + payloadLen);

        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
          handle.close(code, reason);
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) {
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
          fragmentTotal += payload.length;
          if (fragmentTotal > MAX_FRAME_BYTES) {
            handle.close(1009, "message_too_large");
            return;
          }
          fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(fragments);
            fragments = [];
            fragmentTotal = 0;
            clientHandlers?.onMessage(full.toString("utf8"));
          }
        }
      }
    });

    socket.on("error", (err) => {
      clientHandlers?.onError(err);
      cleanup(1006, err.message);
    });
    socket.on("close", () => cleanup(1006, "socket_closed"));
  });

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => {
      server.off("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(options.port, options.bindHost);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : options.port;

  return {
    port: actualPort,
    bindHost: options.bindHost,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of clients) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        clients.clear();
        server.close(() => resolve());
      }),
  };
}

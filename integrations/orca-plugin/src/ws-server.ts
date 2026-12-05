import { createHash } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import os from "node:os";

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

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function isPrivateLanIp(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
  return false;
}

export function detectAdvertisableHost(bindHost: string): string {
  if (bindHost && bindHost !== "0.0.0.0" && bindHost !== "::") {
    return bindHost;
  }
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info && info.family === "IPv4" && !info.internal) {
        candidates.push(info.address);
      }
    }
  }
  return (
    candidates.find(isTailscaleIp) ??
    candidates.find(isPrivateLanIp) ??
    candidates[0] ??
    "127.0.0.1"
  );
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

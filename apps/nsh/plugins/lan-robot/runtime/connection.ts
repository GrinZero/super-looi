// deepano.ws/1 v1.1.0, adapted from tassada400's deepanobot-hub (5616b03, GPL-3.0-only).
import { createHmac, randomUUID } from "node:crypto";
import type {
  EffectScope,
  PluginNetworkCapability,
  PluginWebSocketConnection,
} from "../../../runtime/plugins/contracts.js";

export type Fields = Record<string, unknown>;
export interface Credentials {
  url: string;
  deviceId: string;
  fingerprint: string;
  token: string;
}

export function gatewayUrl(address: string): string {
  const input = address.trim();
  const url = new URL(input.includes("://") ? input : "wss://" + input);
  if (url.protocol !== "wss:" || url.username || url.password || !url.hostname) {
    throw new Error("ERR_GATEWAY_URL · 请输入网关地址，连接必须使用 wss");
  }
  // URL normalizes an explicit :443 away, while bare gateway addresses use port 18443.
  const port = url.port || (/:443(?:[/?#]|$)/.test(input) ? "443" : "18443");
  return "wss://" + url.hostname + ":" + port + "/ws/hub/v1";
}

function fingerprint(value: unknown): string {
  const hex = typeof value === "string" ? value.trim().replace(/[:-]/g, "").toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("ERR_TLS_PIN_FORMAT · 缺少有效的 SHA-256 证书指纹");
  return hex;
}

export function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function deadline<T>(pending: Promise<T>, stage: string, ms = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(stage + " · ETIMEDOUT · " + ms + " ms")), ms);
    pending.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function readFrame(socket: PluginWebSocketConnection): Promise<Fields> {
  const packet = await socket.read();
  if (packet === null) {
    throw new Error(["ws.close", socket.closeCode, socket.closeReason].join(" · "));
  }
  // Losing a control event can mean a lost lease. Fail closed and require a new snapshot.
  if (socket.droppedDataFrames) throw new Error("ws.read · ERR_FRAME_LOSS · " + socket.droppedDataFrames);
  const text = typeof packet === "string" ? packet : new TextDecoder().decode(packet);
  return fields(JSON.parse(text));
}

type Auth = { pin: string; claimCode?: string; fingerprint?: string } | Credentials;

function helloAuth(auth: Auth, challenge: Fields, deviceId: string, lane: string) {
  if (challenge.type !== "challenge" || challenge.auth_required !== true || challenge.proto_ver !== 1) {
    throw new Error("ws.challenge · ERR_AUTH_REQUIRED · 网关未启用协议 v1 认证");
  }
  if ("pin" in auth) {
    if (challenge.claimed === false) {
      if (!auth.claimCode) throw new Error("ws.claim · 请输入设备初始码");
      return { scheme: "claim-code-v1", code: auth.claimCode, join_pin: auth.pin };
    }
    return { scheme: "pair-code-v1", code: auth.pin };
  }
  if (typeof challenge.nonce !== "string" || !challenge.nonce || !auth.token) {
    throw new Error("ws.auth · ERR_AUTH_CHALLENGE");
  }
  const proof = createHmac("sha256", auth.token)
    .update(["deepano-ws-v1", challenge.nonce, deviceId, lane, "1.x"].join("\n"))
    .digest("hex");
  return { scheme: "hmac-sha256-v1", proof };
}

export async function openLane(
  network: PluginNetworkCapability,
  parent: EffectScope,
  lane: "ctrl" | "bulk",
  url: string,
  auth: Auth,
) {
  const scope = parent.fork(lane);
  try {
    const pairing = "pin" in auth;
    const deviceId = pairing ? randomUUID().replace(/-/g, "") : auth.deviceId;
    const expected = pairing && auth.fingerprint === undefined ? undefined : fingerprint(auth.fingerprint);
    const socket = await deadline(
      network.connectWebSocket(
        url + "?lane=" + lane,
        expected ? { tlsPinnedSha256: expected } : { tlsTofu: true },
        scope,
      ),
      "ws.connect",
    );
    // Older v9 hosts may ignore the TLS options. Check the native result before sending a PIN.
    const peer = fingerprint(socket.tlsPeerSha256);
    if (expected && peer !== expected) throw new Error("ws.connect · ERR_TLS_PIN_MISMATCH");
    const challenge = await deadline(readFrame(socket), "ws.challenge");
    if (!scope.active) throw new Error("ws.challenge · ECANCELED");
    const hello = {
      v: "1.0",
      type: "hello",
      id: "hello",
      device_id: deviceId,
      proto_range: "1.x",
      client_kind: "mobile",
      lane,
      capabilities: [],
      auth: helloAuth(auth, challenge, deviceId, lane),
    };
    await deadline(socket.write(JSON.stringify(hello)), "ws.hello");
    const welcome = await deadline(readFrame(socket), "ws.welcome");
    if (welcome.type !== "welcome" || typeof welcome.scoped_client_id !== "string" || !welcome.scoped_client_id) {
      const reason = fields(welcome.error);
      throw new Error(
        ["ws.welcome", reason.code ?? "ERR_AUTH_REJECTED", reason.reason ?? reason.message].join(" · "),
      );
    }
    if (welcome.cert_sha256 !== undefined && fingerprint(welcome.cert_sha256) !== peer) {
      throw new Error("ws.welcome · ERR_TLS_PIN_MISMATCH");
    }
    const token = pairing ? welcome.issued_token : auth.token;
    if (typeof token !== "string" || !token.trim()) throw new Error("ws.welcome · ERR_MISSING_TOKEN");
    return {
      transport: new Lane(scope, socket),
      clientId: welcome.scoped_client_id,
      snapshot: welcome.snapshot,
      credentials: { deviceId, url, token, fingerprint: peer },
    };
  } catch (cause) {
    await scope.dispose();
    throw cause;
  }
}

interface Pending {
  resolve(value: Fields): void;
  reject(reason: unknown): void;
}

export class Lane {
  private sequence = 0;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly scope: EffectScope,
    private readonly socket: PluginWebSocketConnection,
  ) {
    scope.onDispose(() => this.rejectAll(new Error("ws.close · ECANCELED")));
  }

  close() {
    return this.scope.dispose();
  }

  private rejectAll(reason: unknown) {
    for (const request of this.pending.values()) request.reject(reason);
    this.pending.clear();
  }

  async listen(onEvent: (topic: string, data: Fields) => void) {
    try {
      while (this.scope.active) {
        const frame = await readFrame(this.socket);
        if (!this.scope.active) return;
        if (frame.type === "evt") {
          onEvent(String(frame.topic), fields(frame.data));
        } else if (frame.type === "rpc.res") {
          const pending = this.pending.get(String(frame.id));
          if (!pending) continue;
          if (frame.ok === true) {
            pending.resolve(fields(frame.data));
          } else {
            const error = fields(frame.error);
            pending.reject(
              new Error([error.stage ?? "rpc.res", error.code, error.reason ?? error.message].join(" · ")),
            );
          }
        }
      }
    } catch (error) {
      if (!this.scope.active) return;
      this.rejectAll(error);
      throw error;
    }
  }

  stream(frame: Fields) {
    return this.socket.write(JSON.stringify({ v: "1.0", type: "stream", ...frame }));
  }

  rpc(op: string, target?: string, params: Fields = {}) {
    const id = "r-" + ++this.sequence;
    const frame = JSON.stringify({ v: "1.0", type: "rpc.req", id, op, target, params });
    // Write synchronously even when other requests are pending (in particular for emergency stop).
    const reply = new Promise<Fields>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      void this.socket.write(frame).catch(reject);
    });
    return deadline(reply, op, 5000).finally(() => this.pending.delete(id));
  }
}

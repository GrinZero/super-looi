import os from "node:os";
import type { OrcaWorkerApi } from "orca/worker";
import {
  BridgeProtocolError,
  encodePairingCode,
  extractBridgeError,
  generateKeyB64,
  generatePairToken,
  importAesGcmKey,
  openFrame,
  sealFrame,
  type AuthAckPayload,
  type AuthHelloPayload,
  type BridgeError,
  type EncryptedWireFrame,
  type PairAckPayload,
  type PairHelloPayload,
  type PairingPayload,
} from "./generated/protocol.js";
import type { ActivePairingInfo, BridgeConnectionStatus, HostAddressCandidate, PairedDeviceMeta } from "./panel-contract.js";
import { renderQrPngDataUrl } from "./qr.js";
import { listAdvertisableHosts } from "./ws-server.js";

export const SECRET_DEVICE_KEY = "device_key";
export const STORAGE_PAIRED_META = "paired_device";
export const STORAGE_MAC_ID = "mac_id";
export const STORAGE_ADVERTISED_HOST = "advertised_host_override";

export function normalizeAdvertisedHostOverride(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return null;
  if (/\s/.test(trimmed) || /[/?#@\\]/.test(trimmed) || trimmed.includes("://")) {
    throw new BridgeProtocolError({
      stage: "bridge.host",
      code: "ERR_INVALID_PARAMS",
      reason: `Invalid pairing host "${trimmed}"; provide a plain IP or hostname without scheme or port`,
    });
  }
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    throw new BridgeProtocolError({
      stage: "bridge.host",
      code: "ERR_INVALID_PARAMS",
      reason: `Invalid pairing host "${trimmed}"; omit port (or wrap IPv6 in brackets)`,
    });
  }
  try {
    const parsed = new URL(`ws://${trimmed}:1`);
    if (!parsed.hostname) throw new Error("empty hostname");
  } catch {
    throw new BridgeProtocolError({
      stage: "bridge.host",
      code: "ERR_INVALID_PARAMS",
      reason: `Invalid pairing host "${trimmed}"`,
    });
  }
  return trimmed;
}

export function safeNormalizeAdvertisedHost(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return normalizeAdvertisedHostOverride(raw);
  } catch {
    return null;
  }
}

export function resolveAdvertisedHostState(options: {
  bindHost: string;
  storedOverride: string | null;
  settingsOverride: string | null;
}): {
  advertisedHost: string;
  advertisedHostMode: "auto" | "manual";
  availableHosts: HostAddressCandidate[];
} {
  const availableHosts = listAdvertisableHosts(options.bindHost);
  const rawBind = options.bindHost.trim();
  const explicitBind =
    rawBind && rawBind !== "0.0.0.0" && rawBind !== "::"
      ? rawBind.includes(":") && !(rawBind.startsWith("[") && rawBind.endsWith("]"))
        ? `[${rawBind}]`
        : rawBind
      : null;
  const manual = options.storedOverride ?? options.settingsOverride;
  const advertisedHost = manual ?? explicitBind ?? availableHosts[0]?.address ?? "127.0.0.1";
  return { advertisedHost, advertisedHostMode: manual || explicitBind ? "manual" : "auto", availableHosts };
}

export interface PendingPairingState {
  readonly info: ActivePairingInfo;
  readonly pairToken: string;
  readonly initialKeyB64: string;
  readonly initialKey: CryptoKey;
}

export async function createPairingSession(options: {
  advertisedHost: string;
  listeningPort: number;
  macId: string;
  ttlSeconds: number;
}): Promise<PendingPairingState> {
  const ttl = Math.max(30, Math.min(1800, Math.floor(options.ttlSeconds)));
  const pairToken = generatePairToken();
  const initialKeyB64 = generateKeyB64();
  const initialKey = await importAesGcmKey(initialKeyB64);
  const deviceName = os.hostname() || "Mac";
  const expiresAt = Date.now() + ttl * 1000;
  const payload: PairingPayload = {
    v: 1,
    host: options.advertisedHost,
    port: options.listeningPort,
    pairToken,
    initialKeyB64,
    macId: options.macId,
    deviceName,
    expiresAt,
  };
  const code = encodePairingCode(payload);
  return {
    pairToken,
    initialKeyB64,
    initialKey,
    info: {
      code,
      qrDataUrl: renderQrPngDataUrl(code, 4, 4),
      host: payload.host,
      port: payload.port,
      macId: payload.macId,
      deviceName,
      expiresAt,
    },
  };
}

export async function processHandshakeFrame(options: {
  orca: OrcaWorkerApi;
  wire: EncryptedWireFrame;
  macId: string;
  pendingPairing?: PendingPairingState;
  sessionKey?: CryptoKey;
  pairedDevice?: PairedDeviceMeta;
}): Promise<
  | {
      ok: true;
      mode: "pair" | "auth";
      ackFrameJson: string;
      sessionKey: CryptoKey;
      pairedDevice: PairedDeviceMeta;
    }
  | { ok: false; error: BridgeError; clearExpiredPairing: boolean }
> {
  const { orca, wire, macId, pendingPairing, sessionKey, pairedDevice } = options;
  if (wire.phase === "pair") {
    if (!pendingPairing) {
      return {
        ok: false,
        clearExpiredPairing: false,
        error: { stage: "bridge.pair", code: "ERR_PAIRING_NOT_ACTIVE", reason: "No active pairing session; generate a pairing code in Orca first" },
      };
    }
    if (Date.now() > pendingPairing.info.expiresAt) {
      return {
        ok: false,
        clearExpiredPairing: true,
        error: { stage: "bridge.pair", code: "ERR_PAIRING_EXPIRED", reason: "Pairing code has expired" },
      };
    }
    try {
      const plain = await openFrame(pendingPairing.initialKey, wire, "m2d", "pair", pendingPairing.pairToken);
      const hello = JSON.parse(plain) as PairHelloPayload;
      if (hello.kind !== "pair_hello" || hello.pairToken !== pendingPairing.pairToken || !hello.mobileDeviceId?.trim()) {
        throw new BridgeProtocolError({ stage: "bridge.pair", code: "ERR_INVALID_PAIR_HELLO", reason: "Invalid pair_hello token or device identity" });
      }
      const newKeyB64 = generateKeyB64();
      const newSessionKey = await importAesGcmKey(newKeyB64);
      const ack: PairAckPayload = {
        kind: "pair_ack",
        protocolVersion: 1,
        macId,
        deviceName: pendingPairing.info.deviceName,
        deviceKeyB64: newKeyB64,
        pairedAt: Date.now(),
      };
      const ackFrame = await sealFrame(
        pendingPairing.initialKey,
        { phase: "pair", dir: "d2m", seq: 0, contextId: pendingPairing.pairToken },
        JSON.stringify(ack),
      );
      const meta: PairedDeviceMeta = {
        mobileDeviceId: hello.mobileDeviceId.trim(),
        mobileDeviceName: hello.mobileDeviceName?.trim() || "Super LOOI Mobile",
        platform: hello.platform?.trim() || "mobile",
        pairedAt: ack.pairedAt,
        lastSeenAt: ack.pairedAt,
      };
      await orca.secrets.set(SECRET_DEVICE_KEY, newKeyB64);
      await orca.storage.set(STORAGE_PAIRED_META, meta as unknown as Record<string, string>);
      return { ok: true, mode: "pair", ackFrameJson: JSON.stringify(ackFrame), sessionKey: newSessionKey, pairedDevice: meta };
    } catch (error) {
      return { ok: false, clearExpiredPairing: false, error: extractBridgeError(error, "bridge.pair.verify", "ERR_PAIRING_FAILED") };
    }
  }

  if (wire.phase === "auth") {
    if (!sessionKey || !pairedDevice) {
      return {
        ok: false,
        clearExpiredPairing: false,
        error: { stage: "bridge.auth", code: "ERR_DEVICE_NOT_PAIRED", reason: "Mac has no paired device key; pair again" },
      };
    }
    try {
      const plain = await openFrame(sessionKey, wire, "m2d", "auth", pairedDevice.mobileDeviceId);
      const hello = JSON.parse(plain) as AuthHelloPayload;
      if (hello.kind !== "auth_hello" || hello.mobileDeviceId !== pairedDevice.mobileDeviceId) {
        throw new BridgeProtocolError({ stage: "bridge.auth", code: "ERR_UNKNOWN_DEVICE", reason: "Mobile device ID does not match paired device" });
      }
      const ack: AuthAckPayload = {
        kind: "auth_ack",
        protocolVersion: 1,
        macId,
        deviceName: os.hostname() || "Mac",
        acceptedAt: Date.now(),
      };
      const ackFrame = await sealFrame(
        sessionKey,
        { phase: "auth", dir: "d2m", seq: 0, contextId: pairedDevice.mobileDeviceId },
        JSON.stringify(ack),
      );
      const updatedMeta: PairedDeviceMeta = {
        ...pairedDevice,
        mobileDeviceName: hello.mobileDeviceName?.trim() || pairedDevice.mobileDeviceName,
        lastSeenAt: ack.acceptedAt,
      };
      await orca.storage.set(STORAGE_PAIRED_META, updatedMeta as unknown as Record<string, string>);
      return { ok: true, mode: "auth", ackFrameJson: JSON.stringify(ackFrame), sessionKey, pairedDevice: updatedMeta };
    } catch (error) {
      return { ok: false, clearExpiredPairing: false, error: extractBridgeError(error, "bridge.auth.verify", "ERR_AUTH_FAILED") };
    }
  }

  return {
    ok: false,
    clearExpiredPairing: false,
    error: { stage: "bridge.auth", code: "ERR_UNAUTHENTICATED_FRAME", reason: "Expected pair or auth handshake before session frames" },
  };
}

export function buildStatusBarPayload(options: {
  status: BridgeConnectionStatus;
  hasPendingPairing: boolean;
  advertisedHost: string;
  listeningPort: number;
  rttMs: number | null;
  pairedDeviceName?: string;
  lastErrorReason?: string;
}): {
  id: string;
  text: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
  tooltip: string;
} {
  let text = "LOOI: 未配对";
  let tone: "neutral" | "accent" | "success" | "warning" | "danger" = "neutral";
  let tooltip = "Super LOOI 未配对，点击生成配对码";
  switch (options.status) {
    case "waiting":
      text = options.hasPendingPairing ? "LOOI: 待扫码配对" : "LOOI: 等待连接";
      tone = "accent";
      tooltip = `监听 ${options.advertisedHost}:${options.listeningPort}`;
      break;
    case "connected":
      text = options.rttMs !== null ? `LOOI: 已连接 · ${options.rttMs}ms` : "LOOI: 已连接";
      tone = "success";
      tooltip = `已连接 ${options.pairedDeviceName ?? "Mobile"}`;
      break;
    case "backgrounded":
      text = "LOOI: 后台休眠";
      tone = "neutral";
      tooltip = "手机 App 退至后台（offline_backgrounded），回前台后自动重连";
      break;
    case "reconnecting":
      text = "LOOI: 重连中";
      tone = "warning";
      tooltip = "手机连接已断开，等待自动重连";
      break;
    case "error":
      text = "LOOI: 异常";
      tone = "danger";
      tooltip = options.lastErrorReason ?? "桥接服务异常";
      break;
  }
  return { id: "bridge-status", text, tone, tooltip };
}

import { base64ToBytes, base64UrlToBytes, bytesToBase64Url, utf8Decode, utf8Encode } from "./crypto.js";
import { BridgeProtocolError } from "./errors.js";

export const PAIRING_CODE_PREFIX = "looi-orca://pair/v1/";

export interface PairingPayload {
  readonly v: 1;
  readonly host: string;
  readonly port: number;
  readonly pairToken: string;
  readonly initialKeyB64: string;
  readonly macId: string;
  readonly deviceName: string;
  readonly expiresAt: number;
}

export function encodePairingCode(payload: PairingPayload): string {
  if (
    payload.v !== 1 ||
    !payload.host.trim() ||
    !Number.isInteger(payload.port) ||
    payload.port < 1 ||
    payload.port > 65535 ||
    !payload.pairToken.trim() ||
    !payload.macId.trim() ||
    !payload.deviceName.trim() ||
    !Number.isFinite(payload.expiresAt)
  ) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.encode",
      code: "ERR_INVALID_PAIRING_PAYLOAD",
      reason: "Pairing payload contains invalid fields",
    });
  }
  const keyBytes = base64ToBytes(payload.initialKeyB64, "protocol.pairing.encode");
  if (keyBytes.byteLength !== 32) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.encode",
      code: "ERR_INVALID_PAIRING_KEY",
      reason: "Pairing initialKeyB64 must decode to 32 bytes",
    });
  }
  return PAIRING_CODE_PREFIX + bytesToBase64Url(utf8Encode(JSON.stringify(payload)));
}

export function decodePairingCode(code: string, nowMs = Date.now()): PairingPayload {
  const trimmed = code.trim();
  if (!trimmed.startsWith(PAIRING_CODE_PREFIX)) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.decode",
      code: "ERR_INVALID_PAIRING_CODE",
      reason: "Pairing code must start with looi-orca://pair/v1/",
    });
  }
  const encoded = trimmed.slice(PAIRING_CODE_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(base64UrlToBytes(encoded, "protocol.pairing.decode")));
  } catch (error) {
    if (error instanceof BridgeProtocolError) throw error;
    throw new BridgeProtocolError({
      stage: "protocol.pairing.decode",
      code: "ERR_INVALID_PAIRING_CODE",
      reason: "Malformed pairing payload JSON",
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.decode",
      code: "ERR_INVALID_PAIRING_CODE",
      reason: "Pairing payload must be a JSON object",
    });
  }
  const p = parsed as Record<string, unknown>;
  if (
    p.v !== 1 ||
    typeof p.host !== "string" ||
    !p.host.trim() ||
    typeof p.port !== "number" ||
    !Number.isInteger(p.port) ||
    p.port < 1 ||
    p.port > 65535 ||
    typeof p.pairToken !== "string" ||
    !p.pairToken.trim() ||
    typeof p.initialKeyB64 !== "string" ||
    typeof p.macId !== "string" ||
    !p.macId.trim() ||
    typeof p.deviceName !== "string" ||
    !p.deviceName.trim() ||
    typeof p.expiresAt !== "number" ||
    !Number.isFinite(p.expiresAt)
  ) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.decode",
      code: "ERR_INVALID_PAIRING_CODE",
      reason: "Pairing payload is missing required fields",
    });
  }
  const keyBytes = base64ToBytes(p.initialKeyB64, "protocol.pairing.decode");
  if (keyBytes.byteLength !== 32) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.decode",
      code: "ERR_INVALID_PAIRING_KEY",
      reason: "Pairing initialKeyB64 must decode to 32 bytes",
    });
  }
  if (nowMs > p.expiresAt) {
    throw new BridgeProtocolError({
      stage: "protocol.pairing.decode",
      code: "ERR_PAIRING_EXPIRED",
      reason: "Pairing code has expired; generate a new code on Mac",
    });
  }
  return {
    v: 1,
    host: p.host.trim(),
    port: p.port,
    pairToken: p.pairToken.trim(),
    initialKeyB64: p.initialKeyB64.trim(),
    macId: p.macId.trim(),
    deviceName: p.deviceName.trim(),
    expiresAt: p.expiresAt,
  };
}

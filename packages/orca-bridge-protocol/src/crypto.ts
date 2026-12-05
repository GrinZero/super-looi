import { BridgeProtocolError, REPLAY_WINDOW_SIZE } from "./errors.js";

export type FramePhase = "pair" | "auth" | "session";
export type FrameDirection = "m2d" | "d2m";

export interface EncryptedWireFrame {
  readonly v: 1;
  readonly phase: FramePhase;
  readonly dir: FrameDirection;
  readonly seq: number;
  readonly iv: string;
  readonly ct: string;
  readonly deviceId?: string;
}

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const AES_KEY_LEN = 32;
const GCM_IV_LEN = 12;

export function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text);
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) out += String.fromCharCode(b0);
    else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++]! & 0x3f));
    else if ((b0 & 0xf0) === 0xe0) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f));
    } else {
      const cp = (((b0 & 0x07) << 18) | ((bytes[i++]! & 0x3f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHA[(n >> 18) & 63];
    out += B64_ALPHA[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64_ALPHA[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64_ALPHA[n & 63] : "=";
  }
  return out;
}

export function base64ToBytes(raw: string, stage = "protocol.crypto.base64"): Uint8Array {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new BridgeProtocolError({ stage, code: "ERR_INVALID_BASE64", reason: "Invalid base64 payload" });
  }
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = B64_ALPHA.indexOf(cleaned[i]!);
    const c1 = B64_ALPHA.indexOf(cleaned[i + 1]!);
    const c2 = cleaned[i + 2] === "=" ? -1 : B64_ALPHA.indexOf(cleaned[i + 2]!);
    const c3 = cleaned[i + 3] === "=" ? -1 : B64_ALPHA.indexOf(cleaned[i + 3]!);
    if (c0 < 0 || c1 < 0 || (cleaned[i + 2] !== "=" && c2 < 0) || (cleaned[i + 3] !== "=" && c3 < 0)) {
      throw new BridgeProtocolError({ stage, code: "ERR_INVALID_BASE64", reason: "Malformed base64 character" });
    }
    const n = (c0 << 18) | (c1 << 12) | ((c2 < 0 ? 0 : c2) << 6) | (c3 < 0 ? 0 : c3);
    out.push((n >> 16) & 0xff);
    if (c2 >= 0) out.push((n >> 8) & 0xff);
    if (c3 >= 0) out.push(n & 0xff);
  }
  return new Uint8Array(out);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(raw: string, stage = "protocol.crypto.base64url"): Uint8Array {
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  return base64ToBytes(mod === 0 ? padded : padded + "=".repeat(4 - mod), stage);
}

function getCrypto(): Crypto {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    throw new BridgeProtocolError({
      stage: "protocol.crypto.env",
      code: "ERR_WEBCRYPTO_UNAVAILABLE",
      reason: "Standard WebCrypto subtle/getRandomValues is required",
    });
  }
  return globalThis.crypto;
}

export function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  getCrypto().getRandomValues(buf);
  return buf;
}

export function generateKeyB64(): string {
  return bytesToBase64(randomBytes(AES_KEY_LEN));
}

export function generatePairToken(): string {
  return bytesToBase64Url(randomBytes(18));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function importAesGcmKey(keyB64: string): Promise<CryptoKey> {
  const keyBytes = base64ToBytes(keyB64, "protocol.crypto.importKey");
  if (keyBytes.byteLength !== AES_KEY_LEN) {
    throw new BridgeProtocolError({
      stage: "protocol.crypto.importKey",
      code: "ERR_INVALID_KEY_LENGTH",
      reason: `Expected 32-byte AES-256 key, got ${keyBytes.byteLength}`,
    });
  }
  return getCrypto().subtle.importKey("raw", toArrayBuffer(keyBytes), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function buildAad(phase: FramePhase, dir: FrameDirection, seq: number, contextId: string): ArrayBuffer {
  return toArrayBuffer(utf8Encode(`orca-bridge:v1:${phase}:${dir}:${seq}:${contextId}`));
}

export async function sealFrame(
  keyOrB64: CryptoKey | string,
  meta: { phase: FramePhase; dir: FrameDirection; seq: number; deviceId?: string; contextId?: string },
  plaintext: string,
): Promise<EncryptedWireFrame> {
  const key = typeof keyOrB64 === "string" ? await importAesGcmKey(keyOrB64) : keyOrB64;
  const iv = randomBytes(GCM_IV_LEN);
  const contextId = meta.contextId ?? meta.deviceId ?? "";
  const encrypted = await getCrypto().subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: buildAad(meta.phase, meta.dir, meta.seq, contextId),
      tagLength: 128,
    },
    key,
    toArrayBuffer(utf8Encode(plaintext)),
  );
  return {
    v: 1,
    phase: meta.phase,
    dir: meta.dir,
    seq: meta.seq,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(encrypted)),
    ...(meta.deviceId ? { deviceId: meta.deviceId } : {}),
  };
}

export async function openFrame(
  keyOrB64: CryptoKey | string,
  frame: EncryptedWireFrame,
  expectedDir: FrameDirection,
  expectedPhase?: FramePhase,
  contextId?: string,
): Promise<string> {
  if (frame.dir !== expectedDir) {
    throw new BridgeProtocolError({
      stage: "protocol.crypto.open",
      code: "ERR_UNEXPECTED_DIRECTION",
      reason: `Expected frame direction ${expectedDir}, got ${frame.dir}`,
    });
  }
  if (expectedPhase && frame.phase !== expectedPhase) {
    throw new BridgeProtocolError({
      stage: "protocol.crypto.open",
      code: "ERR_UNEXPECTED_PHASE",
      reason: `Expected frame phase ${expectedPhase}, got ${frame.phase}`,
    });
  }
  const iv = base64ToBytes(frame.iv, "protocol.crypto.open");
  if (iv.byteLength !== GCM_IV_LEN) {
    throw new BridgeProtocolError({
      stage: "protocol.crypto.open",
      code: "ERR_INVALID_IV",
      reason: `AES-GCM requires 12-byte IV, got ${iv.byteLength}`,
    });
  }
  const ct = base64ToBytes(frame.ct, "protocol.crypto.open");
  const key = typeof keyOrB64 === "string" ? await importAesGcmKey(keyOrB64) : keyOrB64;
  const aadContext = contextId ?? frame.deviceId ?? "";
  try {
    const decrypted = await getCrypto().subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: buildAad(frame.phase, frame.dir, frame.seq, aadContext),
        tagLength: 128,
      },
      key,
      toArrayBuffer(ct),
    );
    return utf8Decode(new Uint8Array(decrypted));
  } catch (error) {
    throw new BridgeProtocolError({
      stage: "protocol.crypto.open",
      code: "ERR_DECRYPT_FAILED",
      reason: error instanceof Error && error.message ? error.message : "AES-GCM authentication failed",
    });
  }
}

export class ReplayWindow {
  private highestSeq = 0;
  private bitmap = 0n;
  private readonly size: number;

  constructor(size = REPLAY_WINDOW_SIZE) {
    this.size = size;
  }

  accept(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      throw new BridgeProtocolError({
        stage: "protocol.replay",
        code: "ERR_REPLAY_DETECTED",
        reason: `Sequence must be a positive integer, got ${seq}`,
      });
    }
    if (this.highestSeq === 0) {
      this.highestSeq = seq;
      this.bitmap = 1n;
      return;
    }
    if (seq > this.highestSeq) {
      const shift = seq - this.highestSeq;
      this.bitmap = shift >= this.size ? 1n : (this.bitmap << BigInt(shift)) | 1n;
      this.highestSeq = seq;
      return;
    }
    const diff = this.highestSeq - seq;
    if (diff >= this.size) {
      throw new BridgeProtocolError({
        stage: "protocol.replay",
        code: "ERR_REPLAY_DETECTED",
        reason: `Sequence ${seq} is outside replay window (highest=${this.highestSeq})`,
      });
    }
    const mask = 1n << BigInt(diff);
    if ((this.bitmap & mask) !== 0n) {
      throw new BridgeProtocolError({
        stage: "protocol.replay",
        code: "ERR_REPLAY_DETECTED",
        reason: `Duplicate sequence ${seq} rejected`,
      });
    }
    this.bitmap |= mask;
  }
}

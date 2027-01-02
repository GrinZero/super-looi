import { PluginKernelError } from "../../../runtime/plugins/errors.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface Pbbp2Header {
  key: string;
  value: string;
}

export interface Pbbp2Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: Pbbp2Header[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

export const PBBP2_METHOD_CONTROL = 0;
export const PBBP2_METHOD_DATA = 1;

function decodeError(reason: string, cause?: unknown): PluginKernelError {
  return new PluginKernelError({
    stage: "feishu.ws.decode",
    code: "ERR_FEISHU_FRAME_DECODE",
    pluginId: "feishu",
    reason,
    cause,
  });
}

function writeVarint(out: number[], value: bigint | number): void {
  let v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
  writeVarint(out, (fieldNumber << 3) | wireType);
}

function writeBytesField(out: number[], fieldNumber: number, bytes: Uint8Array): void {
  writeTag(out, fieldNumber, 2);
  writeVarint(out, bytes.byteLength);
  for (let i = 0; i < bytes.byteLength; i++) {
    out.push(bytes[i]!);
  }
}

function writeStringField(out: number[], fieldNumber: number, value: string): void {
  writeBytesField(out, fieldNumber, TEXT_ENCODER.encode(value));
}

function encodeHeader(header: Pbbp2Header): Uint8Array {
  const out: number[] = [];
  if (header.key.length > 0) {
    writeStringField(out, 1, header.key);
  }
  if (header.value.length > 0) {
    writeStringField(out, 2, header.value);
  }
  return new Uint8Array(out);
}

export function encodeFrame(frame: Pbbp2Frame): Uint8Array {
  const out: number[] = [];

  writeTag(out, 1, 0);
  writeVarint(out, frame.seqId);

  writeTag(out, 2, 0);
  writeVarint(out, frame.logId);

  writeTag(out, 3, 0);
  writeVarint(out, frame.service);

  writeTag(out, 4, 0);
  writeVarint(out, frame.method);

  for (const header of frame.headers) {
    writeBytesField(out, 5, encodeHeader(header));
  }

  if (frame.payloadEncoding !== undefined) {
    writeStringField(out, 6, frame.payloadEncoding);
  }
  if (frame.payloadType !== undefined) {
    writeStringField(out, 7, frame.payloadType);
  }
  if (frame.payload !== undefined) {
    writeBytesField(out, 8, frame.payload);
  }
  if (frame.logIdNew !== undefined) {
    writeStringField(out, 9, frame.logIdNew);
  }

  return new Uint8Array(out);
}

function readVarint(bytes: Uint8Array, startOffset: number): { value: bigint; offset: number } {
  let offset = startOffset;
  let shift = 0n;
  let result = 0n;
  for (let i = 0; i < 10; i++) {
    if (offset >= bytes.byteLength) {
      throw decodeError("Unexpected EOF while reading protobuf varint");
    }
    const byte = bytes[offset++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, offset };
    }
    shift += 7n;
  }
  throw decodeError("Malformed protobuf varint exceeding 10 bytes");
}

function readLengthDelimited(
  bytes: Uint8Array,
  startOffset: number,
): { slice: Uint8Array; offset: number } {
  const lenRes = readVarint(bytes, startOffset);
  const length = Number(lenRes.value);
  if (!Number.isSafeInteger(length) || length < 0 || lenRes.offset + length > bytes.byteLength) {
    throw decodeError(`Invalid protobuf length-delimited field length: ${String(lenRes.value)}`);
  }
  return {
    slice: bytes.subarray(lenRes.offset, lenRes.offset + length),
    offset: lenRes.offset + length,
  };
}

function skipUnknownField(bytes: Uint8Array, offset: number, wireType: number): number {
  switch (wireType) {
    case 0:
      return readVarint(bytes, offset).offset;
    case 1:
      if (offset + 8 > bytes.byteLength) {
        throw decodeError("Unexpected EOF skipping 64-bit protobuf field");
      }
      return offset + 8;
    case 2:
      return readLengthDelimited(bytes, offset).offset;
    case 5:
      if (offset + 4 > bytes.byteLength) {
        throw decodeError("Unexpected EOF skipping 32-bit protobuf field");
      }
      return offset + 4;
    default:
      throw decodeError(`Unsupported protobuf wire type: ${wireType}`);
  }
}

function decodeHeader(bytes: Uint8Array): Pbbp2Header {
  let offset = 0;
  let key = "";
  let value = "";
  while (offset < bytes.byteLength) {
    const tagRes = readVarint(bytes, offset);
    offset = tagRes.offset;
    const tag = Number(tagRes.value);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNumber === 1 && wireType === 2) {
      const res = readLengthDelimited(bytes, offset);
      key = TEXT_DECODER.decode(res.slice);
      offset = res.offset;
    } else if (fieldNumber === 2 && wireType === 2) {
      const res = readLengthDelimited(bytes, offset);
      value = TEXT_DECODER.decode(res.slice);
      offset = res.offset;
    } else {
      offset = skipUnknownField(bytes, offset, wireType);
    }
  }
  return { key, value };
}

function toInt32(value: bigint): number {
  return Number(BigInt.asIntN(32, value));
}

export function decodeFrame(bytes: Uint8Array): Pbbp2Frame {
  let offset = 0;
  const frame: Pbbp2Frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };

  while (offset < bytes.byteLength) {
    const tagRes = readVarint(bytes, offset);
    offset = tagRes.offset;
    const tag = Number(tagRes.value);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;

    if (fieldNumber === 0) {
      throw decodeError("Invalid protobuf field number 0");
    }

    switch (fieldNumber) {
      case 1: {
        if (wireType !== 0) throw decodeError("Invalid wire type for SeqID");
        const res = readVarint(bytes, offset);
        frame.seqId = res.value;
        offset = res.offset;
        break;
      }
      case 2: {
        if (wireType !== 0) throw decodeError("Invalid wire type for LogID");
        const res = readVarint(bytes, offset);
        frame.logId = res.value;
        offset = res.offset;
        break;
      }
      case 3: {
        if (wireType !== 0) throw decodeError("Invalid wire type for service");
        const res = readVarint(bytes, offset);
        frame.service = toInt32(res.value);
        offset = res.offset;
        break;
      }
      case 4: {
        if (wireType !== 0) throw decodeError("Invalid wire type for method");
        const res = readVarint(bytes, offset);
        frame.method = toInt32(res.value);
        offset = res.offset;
        break;
      }
      case 5: {
        if (wireType !== 2) throw decodeError("Invalid wire type for headers");
        const res = readLengthDelimited(bytes, offset);
        frame.headers.push(decodeHeader(res.slice));
        offset = res.offset;
        break;
      }
      case 6: {
        if (wireType !== 2) throw decodeError("Invalid wire type for payload_encoding");
        const res = readLengthDelimited(bytes, offset);
        frame.payloadEncoding = TEXT_DECODER.decode(res.slice);
        offset = res.offset;
        break;
      }
      case 7: {
        if (wireType !== 2) throw decodeError("Invalid wire type for payload_type");
        const res = readLengthDelimited(bytes, offset);
        frame.payloadType = TEXT_DECODER.decode(res.slice);
        offset = res.offset;
        break;
      }
      case 8: {
        if (wireType !== 2) throw decodeError("Invalid wire type for payload");
        const res = readLengthDelimited(bytes, offset);
        frame.payload = res.slice.slice();
        offset = res.offset;
        break;
      }
      case 9: {
        if (wireType !== 2) throw decodeError("Invalid wire type for LogIDNew");
        const res = readLengthDelimited(bytes, offset);
        frame.logIdNew = TEXT_DECODER.decode(res.slice);
        offset = res.offset;
        break;
      }
      default:
        offset = skipUnknownField(bytes, offset, wireType);
        break;
    }
  }

  return frame;
}

export function getFrameHeader(frame: Pbbp2Frame, key: string): string | undefined {
  for (const header of frame.headers) {
    if (header.key === key) {
      return header.value;
    }
  }
  return undefined;
}

export function createPingFrame(serviceId: number, seqId: bigint = 0n): Pbbp2Frame {
  return {
    seqId,
    logId: 0n,
    service: serviceId,
    method: PBBP2_METHOD_CONTROL,
    headers: [{ key: "type", value: "ping" }],
  };
}

export function createAckFrame(
  incoming: Pbbp2Frame,
  bizRtMs: number,
  statusCode: number = 200,
): Pbbp2Frame {
  const filteredHeaders = incoming.headers.filter((h) => h.key !== "biz_rt");
  filteredHeaders.push({
    key: "biz_rt",
    value: String(Math.max(0, Math.round(bizRtMs))),
  });
  return {
    seqId: incoming.seqId,
    logId: incoming.logId,
    service: incoming.service,
    method: incoming.method,
    headers: filteredHeaders,
    ...(incoming.payloadEncoding !== undefined
      ? { payloadEncoding: incoming.payloadEncoding }
      : {}),
    ...(incoming.payloadType !== undefined ? { payloadType: incoming.payloadType } : {}),
    ...(incoming.logIdNew !== undefined ? { logIdNew: incoming.logIdNew } : {}),
    payload: TEXT_ENCODER.encode(JSON.stringify({ code: statusCode })),
  };
}

interface FragmentBucket {
  readonly sum: number;
  readonly parts: Array<Uint8Array | undefined>;
  received: number;
  readonly createdAt: number;
}

const DEFAULT_FRAGMENT_TTL_MS = 60_000;
const DEFAULT_MAX_FRAGMENT_BUCKETS = 128;

export class FrameFragmentAssembler {
  private readonly buckets = new Map<string, FragmentBucket>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxBuckets: number;

  constructor(options?: { now?: () => number; ttlMs?: number; maxBuckets?: number }) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? DEFAULT_FRAGMENT_TTL_MS;
    this.maxBuckets = options?.maxBuckets ?? DEFAULT_MAX_FRAGMENT_BUCKETS;
  }

  push(frame: Pbbp2Frame): Uint8Array | null {
    const payload = frame.payload ?? new Uint8Array(0);
    const sumRaw = getFrameHeader(frame, "sum");
    const seqRaw = getFrameHeader(frame, "seq");
    const messageId = getFrameHeader(frame, "message_id");

    if (!sumRaw || !messageId) {
      return payload;
    }

    const sum = Number(sumRaw);
    const seq = Number(seqRaw ?? "0");
    if (
      !Number.isInteger(sum) ||
      sum < 1 ||
      sum > 64 ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= sum
    ) {
      throw decodeError(`Invalid fragment headers: sum=${sumRaw}, seq=${seqRaw ?? ""}`);
    }
    if (sum === 1) {
      return payload;
    }

    const nowMs = this.now();
    this.prune(nowMs);

    let bucket = this.buckets.get(messageId);
    if (!bucket || bucket.sum !== sum) {
      if (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      bucket = {
        sum,
        parts: Array.from<Uint8Array | undefined>({ length: sum }),
        received: 0,
        createdAt: nowMs,
      };
      this.buckets.set(messageId, bucket);
    }

    if (bucket.parts[seq] === undefined) {
      bucket.received += 1;
    }
    bucket.parts[seq] = payload;

    if (bucket.received < bucket.sum) {
      return null;
    }

    this.buckets.delete(messageId);
    let totalLength = 0;
    for (const part of bucket.parts) {
      totalLength += part?.byteLength ?? 0;
    }
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of bucket.parts) {
      if (part) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
    }
    return merged;
  }

  clear(): void {
    this.buckets.clear();
  }

  size(): number {
    return this.buckets.size;
  }

  private prune(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.createdAt > this.ttlMs) {
        this.buckets.delete(key);
      }
    }
  }
}

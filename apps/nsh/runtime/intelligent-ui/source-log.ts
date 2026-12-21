import {
  IUI_READ_CHUNK_MAX_BYTES,
  IUI_SOURCE_MAX_BYTES,
  type IuiReadReply,
  type UiFailure,
} from "./protocol.js";

interface SourceBlock {
  readonly startByte: number;
  readonly endByte: number;
  readonly text: string;
}

/**
 * Monotonic UTF-8 byte-indexed source chunk log for a single `(sid, attempt)`.
 * - Buffers a trailing unpaired UTF-16 high surrogate across incoming deltas so
 *   UTF-8 offsets and Unicode scalars stay 100% aligned with the Rust compiler.
 * - Reads slice strictly at complete Unicode scalar boundaries (max 4096 bytes)
 *   using binary search over chunk start offsets — never rescanning from byte 0.
 * - Enforces a hard 24 KiB UTF-8 limit.
 */
export class BoundedSourceLog {
  private readonly blocks: SourceBlock[] = [];
  private totalBytesValue = 0;
  private pendingHighSurrogate = "";
  private closed = false;
  private eofValue = false;

  constructor(private readonly maxBytes = IUI_SOURCE_MAX_BYTES) {}

  get bytes(): number {
    return this.totalBytesValue;
  }

  get eof(): boolean {
    return this.eofValue;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  append(delta: string): { ok: true; bytes: number; added: number } | { ok: false; error: UiFailure } {
    if (this.closed) {
      return {
        ok: false,
        error: { stage: "ui.stream", code: "E_CANCELLED", reason: "source log is closed" },
      };
    }
    if (this.eofValue) {
      return {
        ok: false,
        error: { stage: "ui.stream", code: "E_STREAM_DIVERGED", reason: "cannot append after EOF" },
      };
    }
    if (!delta) return { ok: true, bytes: this.totalBytesValue, added: 0 };

    let combined = this.pendingHighSurrogate + delta;
    this.pendingHighSurrogate = "";

    const lastCode = combined.charCodeAt(combined.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      this.pendingHighSurrogate = combined.slice(-1);
      combined = combined.slice(0, -1);
    }

    if (!combined) return { ok: true, bytes: this.totalBytesValue, added: 0 };

    for (let i = 0; i < combined.length; i += 1) {
      const code = combined.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < combined.length ? combined.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
        return {
          ok: false,
          error: { stage: "ui.stream", code: "E_SYNTAX", reason: "unpaired high surrogate in source stream" },
        };
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        return {
          ok: false,
          error: { stage: "ui.stream", code: "E_SYNTAX", reason: "unpaired low surrogate in source stream" },
        };
      }
    }

    const addedBytes = utf8ByteLen(combined);
    if (this.totalBytesValue + addedBytes > this.maxBytes) {
      return {
        ok: false,
        error: {
          stage: "ui.stream",
          code: "E_LIMIT_EXCEEDED",
          reason: `source exceeds ${this.maxBytes} UTF-8 bytes`,
        },
      };
    }

    const startByte = this.totalBytesValue;
    const endByte = startByte + addedBytes;
    this.blocks.push({ startByte, endByte, text: combined });
    this.totalBytesValue = endByte;
    return { ok: true, bytes: endByte, added: addedBytes };
  }

  finish(): { ok: true; bytes: number } | { ok: false; error: UiFailure } {
    if (this.pendingHighSurrogate) {
      this.pendingHighSurrogate = "";
      return {
        ok: false,
        error: {
          stage: "ui.stream",
          code: "E_SYNTAX",
          reason: "dangling UTF-16 high surrogate at EOF",
        },
      };
    }
    this.eofValue = true;
    return { ok: true, bytes: this.totalBytesValue };
  }

  read(offset: number, maxChunkBytes = IUI_READ_CHUNK_MAX_BYTES): { ok: true; value: IuiReadReply } | { ok: false; error: UiFailure } {
    if (this.closed) {
      return {
        ok: false,
        error: { stage: "ui.stream", code: "E_CANCELLED", reason: "source log is closed" },
      };
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > this.totalBytesValue) {
      return {
        ok: false,
        error: {
          stage: "ui.rpc",
          code: "E_OFFSET_OUT_OF_RANGE",
          reason: `offset ${offset} outside 0..${this.totalBytesValue}`,
        },
      };
    }
    if (offset === this.totalBytesValue) {
      return {
        ok: true,
        value: {
          offset,
          next: offset,
          chunk: "",
          eof: this.eofValue,
        },
      };
    }

    const budget = Math.max(4, Math.min(maxChunkBytes, IUI_READ_CHUNK_MAX_BYTES));
    let idx = this.findBlockIndex(offset);
    if (idx < 0) {
      return {
        ok: false,
        error: {
          stage: "ui.rpc",
          code: "E_OFFSET_MISMATCH",
          reason: `offset ${offset} not found in source log`,
        },
      };
    }

    let out = "";
    let outBytes = 0;
    let cursor = offset;

    while (idx < this.blocks.length && outBytes < budget) {
      const block = this.blocks[idx]!;
      const relTarget = cursor - block.startByte;
      const sliced = sliceUtf8FromByteOffset(block.text, relTarget, budget - outBytes);
      if (!sliced.ok) {
        return sliced;
      }
      out += sliced.text;
      outBytes += sliced.bytes;
      cursor += sliced.bytes;
      if (sliced.bytes === 0) break;
      if (cursor >= block.endByte) idx += 1;
      else break;
    }

    return {
      ok: true,
      value: {
        offset,
        next: cursor,
        chunk: out,
        eof: this.eofValue && cursor >= this.totalBytesValue,
      },
    };
  }

  /**
   * Returns full UTF-8 text ONLY for the internal single-shot repair prompt builder
   * (caller enforces `<= 8 KiB` cap and never forwards source to logs, voice, or history).
   */
  toRepairSnapshot(): string {
    if (this.closed) return "";
    return this.blocks.map((b) => b.text).join("");
  }

  /** Checks whether `candidate` starts with the exact committed stream prefix (plus pending surrogate). */
  matchesStreamedPrefix(candidate: string): { ok: true; suffix: string } | { ok: false } {
    let seen = "";
    for (const block of this.blocks) {
      if (!candidate.startsWith(block.text, seen.length)) {
        return { ok: false };
      }
      seen += block.text;
    }
    if (this.pendingHighSurrogate) {
      if (!candidate.startsWith(this.pendingHighSurrogate, seen.length)) {
        return { ok: false };
      }
      // Advance past the buffered high surrogate so appending `suffix` never duplicates it.
      return { ok: true, suffix: candidate.slice(seen.length + this.pendingHighSurrogate.length) };
    }
    return { ok: true, suffix: candidate.slice(seen.length) };
  }

  clear(): void {
    this.blocks.length = 0;
    this.totalBytesValue = 0;
    this.pendingHighSurrogate = "";
    this.eofValue = false;
    this.closed = true;
  }

  private findBlockIndex(byteOffset: number): number {
    let lo = 0;
    let hi = this.blocks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const b = this.blocks[mid]!;
      if (byteOffset < b.startByte) hi = mid - 1;
      else if (byteOffset >= b.endByte) lo = mid + 1;
      else return mid;
    }
    return -1;
  }
}

export function utf8ByteLen(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function sliceUtf8FromByteOffset(
  text: string,
  startRelByte: number,
  maxBytes: number,
): { ok: true; text: string; bytes: number } | { ok: false; error: UiFailure } {
  let relByte = 0;
  let charStart = -1;
  let i = 0;
  while (i < text.length) {
    if (relByte === startRelByte) {
      charStart = i;
      break;
    }
    if (relByte > startRelByte) {
      return {
        ok: false,
        error: {
          stage: "ui.rpc",
          code: "E_OFFSET_NOT_BOUNDARY",
          reason: `byte offset split inside UTF-8 scalar`,
        },
      };
    }
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      relByte += 1;
      i += 1;
    } else if (code <= 0x7ff) {
      relByte += 2;
      i += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      relByte += 4;
      i += 2;
    } else {
      relByte += 3;
      i += 1;
    }
  }
  if (charStart < 0) {
    if (relByte === startRelByte) {
      return { ok: true, text: "", bytes: 0 };
    }
    return {
      ok: false,
      error: {
        stage: "ui.rpc",
        code: "E_OFFSET_NOT_BOUNDARY",
        reason: `byte offset outside block scalar boundary`,
      },
    };
  }

  let outBytes = 0;
  let j = charStart;
  while (j < text.length) {
    const code = text.charCodeAt(j);
    let stepBytes = 3;
    let stepChars = 1;
    if (code <= 0x7f) {
      stepBytes = 1;
    } else if (code <= 0x7ff) {
      stepBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && j + 1 < text.length) {
      stepBytes = 4;
      stepChars = 2;
    }
    if (outBytes + stepBytes > maxBytes) break;
    outBytes += stepBytes;
    j += stepChars;
  }
  return { ok: true, text: text.slice(charStart, j), bytes: outBytes };
}

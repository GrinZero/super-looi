const FENCE_LINE_RE = /^[ \t]*(?:```|~~~)[^\n]*(?:\n|$)/gm;
const HR_LINE_RE = /^[ \t]*(?:[-*_][ \t]*){3,}(?:\n|$)/gm;
const REF_DEF_RE = /^[ \t]*\[[^\]]+\]:[ \t]+\S+.*(?:\n|$)/gm;
const HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+/gm;
const BLOCKQUOTE_RE = /^[ \t]{0,3}(?:>[ \t]?)+/gm;
const UNORDERED_LIST_RE = /^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm;
const ORDERED_LIST_RE = /^[ \t]*\d+\.[ \t]+(?:\[[ xX]\][ \t]+)?/gm;
const IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/g;
const LINK_RE = /\[([^\]]+)\]\([^)]*\)/g;
const REF_LINK_RE = /\[([^\]]+)\]\[[^\]]*\]/g;
const STRIKE_RE = /~~([^~\n]+)~~/g;
const BOLD_ITALIC_STAR_RE = /\*\*\*([^*\n]+)\*\*\*/g;
const BOLD_STAR_RE = /\*\*([^*\n]+)\*\*/g;
const ITALIC_STAR_RE = /\*([^*\n]+)\*/g;
const BOLD_ITALIC_UNDER_RE = /(?<![\p{L}\p{N}_])___([^_\n]+)___(?![\p{L}\p{N}_])/gu;
const BOLD_UNDER_RE = /(?<![\p{L}\p{N}_])__([^_\n]+)__(?![\p{L}\p{N}_])/gu;
const ITALIC_UNDER_RE = /(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu;
const INLINE_CODE_RE = /`([^`\n]*)`/g;

function isSentenceTerminatorCode(c: number): boolean {
  return (
    c === 0x3002 || // 。
    c === 0xff01 || // ！
    c === 0xff1f || // ？
    c === 46 || // .
    c === 33 || // !
    c === 63 || // ?
    c === 59 || // ;
    c === 0xff1b || // ；
    c === 10 // \n
  );
}

function isClauseSeparatorCode(c: number): boolean {
  return (
    c === 0xff0c || // ，
    c === 44 || // ,
    c === 0x3001 || // 、
    c === 0xff1a || // ：
    c === 58 // :
  );
}

function isClosingPunctCode(c: number): boolean {
  return (
    c === 0x201d || // ”
    c === 0x2019 || // ’
    c === 34 || // "
    c === 39 || // '
    c === 41 || // )
    c === 0xff09 || // ）
    c === 0x3011 || // 】
    c === 0x300d || // 」
    c === 0x300f || // 』
    c === 0x300b // 》
  );
}

const DEFAULT_FIRST_MIN_NON_WS = 8;
const DEFAULT_MIN_CHUNK_CHARS = 120;
const DEFAULT_MAX_CHUNK_CHARS = 300;

export interface SpeechChunkerOptions {
  /** Minimum non-whitespace characters before the first chunk can emit on a clause/sentence boundary. */
  firstMinChars?: number;
  /** Minimum characters for subsequent chunks before preferring a sentence boundary. */
  minChunkChars?: number;
  /** Maximum characters for a chunk before falling back to clause/whitespace boundaries. */
  maxChunkChars?: number;
}

function isUnicodeExtraWs(code: number): boolean {
  return (
    code === 11 ||
    code === 12 ||
    code === 160 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || isUnicodeExtraWs(code);
}

/**
 * Single-pass O(N) fast path for plain spoken text without Markdown control markers,
 * line-start list syntax, CRLF, multi-spaces, or extra blank lines.
 * Returns `null` if any construct requires full regex sanitization.
 */
function trySanitizePlainText(text: string): string | null {
  const len = text.length;
  if (len === 0) return "";

  let trimStart = 0;
  while (trimStart < len) {
    const c = text.charCodeAt(trimStart);
    if (c !== 32 && c !== 9 && c !== 10) break;
    trimStart++;
  }
  let trimEnd = len;
  while (trimEnd > trimStart) {
    const c = text.charCodeAt(trimEnd - 1);
    if (c !== 32 && c !== 9 && c !== 10) break;
    trimEnd--;
  }
  if (trimStart >= trimEnd) return "";

  let prevWs = false;
  let nlCount = 0;
  // 0: line start, 1: digits at line start, 2: digits+'.' at line start, 3: line body
  let lineState = 0;

  for (let i = trimStart; i < len; i++) {
    const c = text.charCodeAt(i);
    if (
      c === 96 || // `
      c === 42 || // *
      c === 95 || // _
      c === 126 || // ~
      c === 35 || // #
      c === 62 || // >
      c === 91 || // [
      c === 13 || // \r
      isUnicodeExtraWs(c)
    ) {
      return null;
    }

    if (c === 10) {
      if (i < trimEnd) {
        if (prevWs) return null;
        nlCount++;
        if (nlCount >= 3) return null;
      }
      prevWs = false;
      lineState = 0;
      continue;
    }

    nlCount = 0;
    if (c === 32 || c === 9) {
      if (lineState === 2) return null;
      if (i < trimEnd) {
        if (lineState === 0 || prevWs) return null;
        prevWs = true;
      }
      continue;
    }

    prevWs = false;
    if (lineState === 0) {
      if (c === 45 || c === 43) return null; // - or +
      lineState = c >= 48 && c <= 57 ? 1 : 3;
    } else if (lineState === 1) {
      if (c === 46) lineState = 2;
      else if (c < 48 || c > 57) lineState = 3;
    } else if (lineState === 2) {
      lineState = 3;
    }
  }

  return trimStart === 0 && trimEnd === len ? text : text.slice(trimStart, trimEnd);
}

/**
 * Strips Markdown formatting (fences, backticks, headings, emphasis, list prefixes, link URLs)
 * while preserving readable labels, numeric punctuation, and underscore identifiers.
 */
export function sanitizeSpeakableText(text: string): string {
  const fast = trySanitizePlainText(text);
  if (fast !== null) return fast;

  let out = text.indexOf("\r") >= 0 ? text.replace(/\r\n?/g, "\n") : text;
  const hasBacktick = out.indexOf("`") >= 0;
  const hasTilde = out.indexOf("~") >= 0;
  const hasStar = out.indexOf("*") >= 0;
  const hasUnder = out.indexOf("_") >= 0;
  const hasDash = out.indexOf("-") >= 0;
  const hasBracket = out.indexOf("[") >= 0;

  if (hasBacktick || hasTilde) out = out.replace(FENCE_LINE_RE, "");
  if (hasDash || hasStar || hasUnder) out = out.replace(HR_LINE_RE, "");
  if (hasBracket) {
    out = out.replace(REF_DEF_RE, "");
    if (out.indexOf("!") >= 0) out = out.replace(IMAGE_RE, "$1");
    if (out.indexOf("(") >= 0) out = out.replace(LINK_RE, "$1");
    out = out.replace(REF_LINK_RE, "$1");
  }
  if (out.indexOf("#") >= 0) out = out.replace(HEADING_RE, "");
  if (out.indexOf(">") >= 0) out = out.replace(BLOCKQUOTE_RE, "");
  if (hasDash || hasStar || out.indexOf("+") >= 0) out = out.replace(UNORDERED_LIST_RE, "");
  if (out.indexOf(".") >= 0) out = out.replace(ORDERED_LIST_RE, "");
  if (hasBacktick) out = out.replace(INLINE_CODE_RE, "$1");
  if (hasTilde) out = out.replace(STRIKE_RE, "$1");
  if (hasStar) {
    out = out.replace(BOLD_ITALIC_STAR_RE, "$1");
    out = out.replace(BOLD_STAR_RE, "$1");
    out = out.replace(ITALIC_STAR_RE, "$1");
  }
  if (hasUnder) {
    out = out.replace(BOLD_ITALIC_UNDER_RE, "$1");
    out = out.replace(BOLD_UNDER_RE, "$1");
    out = out.replace(ITALIC_UNDER_RE, "$1");
  }
  if (hasBacktick) out = out.replace(/`+/g, "");
  if (out.indexOf("\n") >= 0) {
    out = out
      .split("\n")
      .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } else {
    out = out.replace(/[ \t]{2,}/g, " ").trim();
  }
  return out;
}

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isAsciiAlphaNumCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
}

function countNonWhitespace(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (!isWhitespaceCode(text.charCodeAt(i))) count++;
  }
  return count;
}

interface BoundaryMatch {
  readonly rawEnd: number;
  readonly kind: "sentence" | "clause";
}

/**
 * Finds valid split points in `raw` outside Markdown `[label](url)` URL bodies
 * and protected numeric/technical punctuation (`1,000`, `3:30`, `3.14`, `v1.2`).
 */
function findBoundaries(raw: string, allowPendingAsciiTrailing: boolean): BoundaryMatch[] {
  const matches: BoundaryMatch[] = [];
  let inLinkUrl = false;
  const len = raw.length;

  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (inLinkUrl) {
      if (code === 41 || code === 10) inLinkUrl = false; // ) or \n
      continue;
    }
    if (code === 93 && i + 1 < len && raw.charCodeAt(i + 1) === 40) {
      inLinkUrl = true;
      i++;
      continue;
    }

    const isSentence = isSentenceTerminatorCode(code);
    const isClause = !isSentence && isClauseSeparatorCode(code);
    if (!isSentence && !isClause) continue;

    const prev = i > 0 ? raw.charCodeAt(i - 1) : -1;
    const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;

    if (code === 44) {
      // ','
      if (isDigitCode(prev) && isDigitCode(next)) continue;
      if (!allowPendingAsciiTrailing && next < 0 && isDigitCode(prev)) continue;
    } else if (code === 58) {
      // ':'
      if (isDigitCode(prev) && isDigitCode(next)) continue;
      if (next === 47 && i + 2 < len && raw.charCodeAt(i + 2) === 47) continue; // ://
      if (!allowPendingAsciiTrailing && next < 0 && (isDigitCode(prev) || prev === 115 || prev === 112)) {
        continue;
      }
    } else if (code === 46) {
      // '.'
      if (isAsciiAlphaNumCode(next)) continue;
      if (prev === 46 || next === 46) {
        if (next === 46) continue;
        if (!allowPendingAsciiTrailing && next < 0) continue;
      }
      if (!allowPendingAsciiTrailing && next < 0 && isAsciiAlphaNumCode(prev)) continue;
    }

    let end = i + 1;
    while (end < len && isClosingPunctCode(raw.charCodeAt(end))) {
      end++;
    }
    matches.push({ rawEnd: end, kind: isSentence ? "sentence" : "clause" });
    i = end - 1;
  }

  return matches;
}

function findWhitespaceFallback(raw: string, maxChars: number): number {
  const limit = Math.min(raw.length, maxChars);
  for (let i = limit; i > 0; i--) {
    if (isWhitespaceCode(raw.charCodeAt(i - 1))) return i;
  }
  return limit;
}

function hasTokenBoundaryTrigger(token: string, prevLastCode: number, sentenceOnly: boolean): boolean {
  if (prevLastCode === 46) return true;
  if (!sentenceOnly && (prevLastCode === 44 || prevLastCode === 58)) return true;
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (isSentenceTerminatorCode(code) || isClosingPunctCode(code)) return true;
    if (!sentenceOnly && isClauseSeparatorCode(code)) return true;
  }
  return false;
}

function hasUnclosedConstruct(raw: string): boolean {
  // Defer splitting if a Markdown `[label](url` or inline code fence is still open.
  const lastBracketOpen = raw.lastIndexOf("[");
  if (lastBracketOpen >= 0) {
    const closeUrl = raw.indexOf(")", lastBracketOpen);
    const linkMid = raw.indexOf("](", lastBracketOpen);
    if (linkMid >= 0 && closeUrl < 0) return true;
  }
  return false;
}

/**
 * Streaming text chunker for cascaded TTS synthesis.
 * Emits the first speakable slice once >= 8 non-whitespace chars reach a comma/colon/sentence end,
 * and subsequent slices at 120-300 chars on natural sentence or clause boundaries.
 */
export class SpeechChunker {
  private readonly firstMinChars: number;
  private readonly minChunkChars: number;
  private readonly maxChunkChars: number;
  private buffer = "";
  private emittedFirst = false;

  constructor(options: SpeechChunkerOptions = {}) {
    this.firstMinChars = options.firstMinChars ?? DEFAULT_FIRST_MIN_NON_WS;
    this.minChunkChars = options.minChunkChars ?? DEFAULT_MIN_CHUNK_CHARS;
    this.maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  }

  reset(): void {
    this.buffer = "";
    this.emittedFirst = false;
  }

  push(token: string): string[] {
    if (!token) return [];
    const prevLen = this.buffer.length;
    const prevLastCode = prevLen > 0 ? this.buffer.charCodeAt(prevLen - 1) : -1;
    this.buffer += token;

    const minNeeded = this.emittedFirst
      ? Math.min(this.minChunkChars, this.maxChunkChars)
      : this.firstMinChars;
    if (this.buffer.length < minNeeded) return [];
    if (this.buffer.length <= this.maxChunkChars && !hasTokenBoundaryTrigger(token, prevLastCode, this.emittedFirst)) {
      return [];
    }

    const chunks: string[] = [];

    while (true) {
      const splitIndex = this.nextSplitIndex();
      if (splitIndex <= 0) break;

      const rawSlice = this.buffer.slice(0, splitIndex);
      this.buffer = this.buffer.slice(splitIndex).replace(/^[ \t]+/, "");

      const speakable = sanitizeSpeakableText(rawSlice);
      if (speakable) {
        chunks.push(speakable);
        this.emittedFirst = true;
      }
    }

    return chunks;
  }

  flush(): string[] {
    const chunks: string[] = [];
    while (this.buffer.length > 0) {
      const sanitizedFull = sanitizeSpeakableText(this.buffer);
      if (!sanitizedFull) {
        this.buffer = "";
        break;
      }
      if (sanitizedFull.length <= this.maxChunkChars) {
        chunks.push(sanitizedFull);
        this.buffer = "";
        this.emittedFirst = true;
        break;
      }

      const boundaries = findBoundaries(this.buffer, true);
      let splitAt = -1;
      for (const b of boundaries) {
        if (sanitizeSpeakableText(this.buffer.slice(0, b.rawEnd)).length <= this.maxChunkChars) {
          splitAt = b.rawEnd;
        }
      }
      if (splitAt <= 0) {
        splitAt = findWhitespaceFallback(this.buffer, this.maxChunkChars);
      }
      const rawSlice = this.buffer.slice(0, splitAt);
      this.buffer = this.buffer.slice(splitAt).replace(/^[ \t]+/, "");
      const speakable = sanitizeSpeakableText(rawSlice);
      if (speakable) {
        chunks.push(speakable);
        this.emittedFirst = true;
      }
    }
    return chunks;
  }

  private nextSplitIndex(): number {
    if (!this.buffer) return -1;
    const mightExceedMax = this.buffer.length > this.maxChunkChars;
    const boundaries = findBoundaries(this.buffer, false);

    if (!this.emittedFirst) {
      for (const b of boundaries) {
        if (b.rawEnd < this.firstMinChars) continue;
        const candidate = sanitizeSpeakableText(this.buffer.slice(0, b.rawEnd));
        if (countNonWhitespace(candidate) >= this.firstMinChars) {
          return b.rawEnd;
        }
      }
      if (mightExceedMax && !hasUnclosedConstruct(this.buffer) && sanitizeSpeakableText(this.buffer).length > this.maxChunkChars) {
        return findWhitespaceFallback(this.buffer, this.maxChunkChars);
      }
      return -1;
    }

    let lastSentenceInWindow = -1;
    let lastClauseInWindow = -1;
    for (const b of boundaries) {
      if (!mightExceedMax && (b.kind !== "sentence" || b.rawEnd < this.minChunkChars)) {
        continue;
      }
      const len = sanitizeSpeakableText(this.buffer.slice(0, b.rawEnd)).length;
      if (len > this.maxChunkChars) break;
      if (b.kind === "sentence") {
        lastSentenceInWindow = b.rawEnd;
        if (len >= this.minChunkChars) {
          return b.rawEnd;
        }
      } else {
        lastClauseInWindow = b.rawEnd;
      }
    }

    if (!mightExceedMax || hasUnclosedConstruct(this.buffer)) {
      return -1;
    }

    const totalSanitizedLen = sanitizeSpeakableText(this.buffer).length;
    if (totalSanitizedLen <= this.maxChunkChars) {
      return -1;
    }

    if (lastSentenceInWindow > 0) return lastSentenceInWindow;
    if (lastClauseInWindow > 0) return lastClauseInWindow;
    return findWhitespaceFallback(this.buffer, this.maxChunkChars);
  }
}

const PCM_SAMPLE_RATE = 24000;
const CHIME_GAIN = 0.1; // -20 dBFS = 10^(-20/20) = 0.1
const MAX_INT16 = 32767;

function renderSineNote(
  view: DataView,
  startSample: number,
  sampleCount: number,
  frequencyHz: number,
  attackSamples: number,
  releaseSamples: number,
): void {
  const twoPiFreq = 2 * Math.PI * frequencyHz;
  for (let i = 0; i < sampleCount; i++) {
    let env = 1;
    if (i < attackSamples) {
      env = 0.5 * (1 - Math.cos((Math.PI * i) / attackSamples));
    } else if (i >= sampleCount - releaseSamples) {
      const rem = sampleCount - 1 - i;
      env = 0.5 * (1 - Math.cos((Math.PI * rem) / releaseSamples));
    }
    const sample = Math.sin((twoPiFreq * i) / PCM_SAMPLE_RATE) * CHIME_GAIN * env;
    const pcm = Math.max(-32768, Math.min(MAX_INT16, Math.round(sample * MAX_INT16)));
    view.setInt16((startSample + i) * 2, pcm, true);
  }
}

let cachedThinkingTonePcm24k: Uint8Array | undefined;

/**
 * Generates a soft 24 kHz mono PCM16LE two-note sine chime (E5 659.25 Hz -> B5 987.77 Hz)
 * at -20 dBFS with raised-cosine attack/release envelopes for the 1.2 s waiting cue.
 */
export function generateThinkingTonePcm24k(): Uint8Array {
  if (!cachedThinkingTonePcm24k) {
    const e5Samples = Math.round(PCM_SAMPLE_RATE * 0.14); // 140 ms
    const gapSamples = Math.round(PCM_SAMPLE_RATE * 0.02); // 20 ms
    const b5Samples = Math.round(PCM_SAMPLE_RATE * 0.2); // 200 ms
    const totalSamples = e5Samples + gapSamples + b5Samples;

    const bytes = new Uint8Array(totalSamples * 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const attackSamples = Math.round(PCM_SAMPLE_RATE * 0.015); // 15 ms
    renderSineNote(view, 0, e5Samples, 659.25, attackSamples, Math.round(PCM_SAMPLE_RATE * 0.045));
    renderSineNote(
      view,
      e5Samples + gapSamples,
      b5Samples,
      987.77,
      attackSamples,
      Math.round(PCM_SAMPLE_RATE * 0.07),
    );
    cachedThinkingTonePcm24k = bytes;
  }
  return new Uint8Array(cachedThinkingTonePcm24k);
}

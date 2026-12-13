import { CascadedStageError } from "./asr.js";
import type { ResolvedTtsTarget, TtsBackend, TtsStage } from "./tts.js";

const TARGET_SAMPLE_RATE = 24_000;
const MAX_PREFETCH_CONCURRENCY = 2;
const DEFAULT_MAX_AHEAD_CHUNKS = 2;
const DEFAULT_MAX_BUFFERED_MS = 12_000;

export const SHORT_REPLY_MIN_MS = 600;

/** Creates zero-filled 24 kHz mono PCM16LE trailing silence for short replies. */
export function createTrailingSilencePcm24k(durationMs = 120): Uint8Array {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return new Uint8Array(0);
  const samples = Math.round((durationMs * TARGET_SAMPLE_RATE) / 1000);
  return new Uint8Array(samples * 2);
}

function hasFourCC(buf: Uint8Array, offset: number, b0: number, b1: number, b2: number, b3: number): boolean {
  return buf[offset] === b0 && buf[offset + 1] === b1 && buf[offset + 2] === b2 && buf[offset + 3] === b3;
}

/** Parses a RIFF/WAV buffer, validates PCM16LE, downmixes stereo, and resamples to 24 kHz mono. */
export function parseWavToPcm24k(wavBytes: Uint8Array, stage: TtsStage): Uint8Array {
  if (wavBytes.byteLength < 44) {
    throw new CascadedStageError(stage, "WAV payload is too short", { code: "ERR_INVALID_WAV" });
  }
  if (!hasFourCC(wavBytes, 0, 0x52, 0x49, 0x46, 0x46) || !hasFourCC(wavBytes, 8, 0x57, 0x41, 0x56, 0x45)) {
    throw new CascadedStageError(stage, "Invalid RIFF/WAVE header", { code: "ERR_INVALID_WAV" });
  }

  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wavBytes.byteLength) {
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;
    const boundedSize = Math.min(chunkSize, wavBytes.byteLength - bodyOffset);

    if (hasFourCC(wavBytes, offset, 0x66, 0x6d, 0x74, 0x20) && boundedSize >= 16) {
      audioFormat = view.getUint16(bodyOffset, true);
      numChannels = view.getUint16(bodyOffset + 2, true);
      sampleRate = view.getUint32(bodyOffset + 4, true);
      bitsPerSample = view.getUint16(bodyOffset + 14, true);
    } else if (hasFourCC(wavBytes, offset, 0x64, 0x61, 0x74, 0x61)) {
      dataStart = bodyOffset;
      dataSize = boundedSize;
      break;
    }
    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || sampleRate <= 0) {
    throw new CascadedStageError(stage, "WAV missing fmt or data chunk", { code: "ERR_INVALID_WAV" });
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || (numChannels !== 1 && numChannels !== 2)) {
    throw new CascadedStageError(
      stage,
      `Unsupported WAV format: format=${audioFormat} bits=${bitsPerSample} ch=${numChannels}`,
      { code: "ERR_INVALID_WAV" },
    );
  }

  const frameBytes = numChannels * 2;
  const alignedSize = dataSize - (dataSize % frameBytes);
  const rawData = wavBytes.subarray(dataStart, dataStart + alignedSize);
  const monoPcm = numChannels === 2 ? downmixStereoToMono(rawData) : rawData;
  return sampleRate === TARGET_SAMPLE_RATE
    ? monoPcm
    : resamplePcm16LeMono(monoPcm, sampleRate, TARGET_SAMPLE_RATE);
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function downmixStereoToMono(pcmStereo: Uint8Array): Uint8Array {
  const frames = pcmStereo.byteLength >> 2;
  const out = new Uint8Array(frames * 2);
  if (IS_LITTLE_ENDIAN && (pcmStereo.byteOffset & 1) === 0) {
    const inSamples = new Int16Array(pcmStereo.buffer, pcmStereo.byteOffset, frames * 2);
    const outSamples = new Int16Array(out.buffer);
    for (let i = 0; i < frames; i++) {
      const j = i << 1;
      outSamples[i] = Math.round((inSamples[j]! + inSamples[j + 1]!) * 0.5);
    }
    return out;
  }
  const inView = new DataView(pcmStereo.buffer, pcmStereo.byteOffset, pcmStereo.byteLength);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < frames; i++) {
    const left = inView.getInt16(i * 4, true);
    const right = inView.getInt16(i * 4 + 2, true);
    outView.setInt16(i * 2, Math.round((left + right) / 2), true);
  }
  return out;
}

/** Linearly resamples mono PCM16LE from `srcRate` to `dstRate` Hz. */
export function resamplePcm16LeMono(pcm: Uint8Array, srcRate: number, dstRate: number): Uint8Array {
  const srcSamples = pcm.byteLength >> 1;
  if (srcSamples === 0 || srcRate === dstRate) return pcm.subarray(0, srcSamples * 2);
  const dstSamples = Math.max(1, Math.round((srcSamples * dstRate) / srcRate));
  const out = new Uint8Array(dstSamples * 2);
  const ratio = srcRate / dstRate;
  const lastIdx = srcSamples - 1;

  if (IS_LITTLE_ENDIAN && (pcm.byteOffset & 1) === 0) {
    const inSamples = new Int16Array(pcm.buffer, pcm.byteOffset, srcSamples);
    const outSamples = new Int16Array(out.buffer);
    if (srcRate === 48_000 && dstRate === 24_000) {
      for (let i = 0; i < dstSamples; i++) {
        const idx = i << 1;
        outSamples[i] = inSamples[idx < lastIdx ? idx : lastIdx]!;
      }
      return out;
    }
    for (let i = 0; i < dstSamples; i++) {
      const srcPos = i * ratio;
      const idx = srcPos | 0;
      const frac = srcPos - idx;
      const s0 = inSamples[idx < lastIdx ? idx : lastIdx]!;
      const s1 = inSamples[idx + 1 < lastIdx ? idx + 1 : lastIdx]!;
      const interpolated = Math.round(s0 + (s1 - s0) * frac);
      outSamples[i] = interpolated < -32768 ? -32768 : interpolated > 32767 ? 32767 : interpolated;
    }
    return out;
  }

  const outView = new DataView(out.buffer);
  const inView = new DataView(pcm.buffer, pcm.byteOffset, srcSamples * 2);
  for (let i = 0; i < dstSamples; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = inView.getInt16(Math.min(idx, lastIdx) * 2, true);
    const s1 = inView.getInt16(Math.min(idx + 1, lastIdx) * 2, true);
    const interpolated = Math.round(s0 + (s1 - s0) * frac);
    outView.setInt16(i * 2, Math.max(-32768, Math.min(32767, interpolated)), true);
  }
  return out;
}

interface QueuedChunk {
  readonly chunkId: string;
  readonly text: string;
  state: "pending" | "synthesizing" | "ready" | "error";
  readonly bufferedPcm: Uint8Array[];
  subIndex: number;
  played: boolean;
  error?: unknown;
}

/**
 * Pipelined sentence synthesis queue with bounded prefetch concurrency, optional
 * playback-ahead / buffered-duration gating, and strict in-order PCM emission.
 */
export class TtsSynthesisQueue {
  private readonly items: QueuedChunk[] = [];
  private inFlight = 0;
  private nextStartIndex = 0;
  private flushIndex = 0;
  private playedIndex = 0;
  private readonly playbackGated: boolean;
  private readonly maxAheadChunks: number;
  private readonly maxBufferedMs: number;
  private finishedEnqueue = false;
  private aborted = false;
  private settled = false;
  private readonly controller = new AbortController();
  private resolveDrain!: () => void;
  private rejectDrain!: (reason?: unknown) => void;
  private readonly drainPromise = new Promise<void>((resolve, reject) => {
    this.resolveDrain = resolve;
    this.rejectDrain = reject;
  });

  constructor(
    private readonly backend: TtsBackend,
    private readonly target: ResolvedTtsTarget,
    private readonly options: {
      readonly lang: string;
      readonly signal: AbortSignal;
      readonly onChunkPcm: (chunkId: string, subIndex: number, pcm24k: Uint8Array) => void;
      readonly onChunkSynthDone?: (chunkId: string) => void;
      readonly onSystemUtterance?: (utteranceId: string, text: string, chunkId: string) => void;
      readonly maxAheadChunks?: number;
      readonly maxBufferedMs?: number;
      readonly getBufferedPlaybackMs?: () => number;
    },
  ) {
    this.playbackGated =
      options.getBufferedPlaybackMs !== undefined ||
      options.maxAheadChunks !== undefined ||
      options.maxBufferedMs !== undefined;
    this.maxAheadChunks = Math.max(0, options.maxAheadChunks ?? DEFAULT_MAX_AHEAD_CHUNKS);
    this.maxBufferedMs = Math.max(0, options.maxBufferedMs ?? DEFAULT_MAX_BUFFERED_MS);
    if (options.signal.aborted) {
      this.abort();
    } else {
      options.signal.addEventListener("abort", () => this.abort(), { once: true });
    }
  }

  enqueue(chunkId: string, text: string): void {
    if (this.aborted || this.settled || !text.trim()) return;
    this.items.push({ chunkId, text, state: "pending", bufferedPcm: [], subIndex: 0, played: false });
    this.pump();
  }

  notifyChunkCompleted(chunkId: string): void {
    if (this.aborted || this.settled) return;
    for (let i = this.playedIndex; i < this.items.length; i++) {
      const item = this.items[i]!;
      if (!item.played && item.chunkId === chunkId) {
        item.played = true;
        break;
      }
    }
    while (this.playedIndex < this.items.length && this.items[this.playedIndex]!.played) {
      this.playedIndex++;
    }
    this.pump();
  }

  notifyPlaybackProgress(): void {
    if (this.aborted || this.settled) return;
    this.pump();
  }

  finish(): void {
    this.finishedEnqueue = true;
    this.checkSettled();
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.controller.abort();
    if (!this.settled) {
      this.settled = true;
      this.resolveDrain();
    }
  }

  waitForDrain(): Promise<void> {
    return this.drainPromise;
  }

  private pump(): void {
    if (this.aborted || this.settled) return;
    const concurrencyLimit = this.target.canDuck ? MAX_PREFETCH_CONCURRENCY : 1;
    while (this.inFlight < concurrencyLimit) {
      while (this.nextStartIndex < this.items.length && this.items[this.nextStartIndex]!.state !== "pending") {
        this.nextStartIndex++;
      }
      if (this.nextStartIndex >= this.items.length) break;
      const nextIdx = this.nextStartIndex;
      if (this.playbackGated && !(nextIdx === this.playedIndex && this.inFlight === 0)) {
        let activeAheadCount = 0;
        for (let i = this.playedIndex; i < this.items.length; i++) {
          const s = this.items[i]!.state;
          if (s === "synthesizing" || s === "ready") activeAheadCount++;
        }
        if (activeAheadCount >= this.maxAheadChunks) break;
        if (
          this.options.getBufferedPlaybackMs &&
          nextIdx > this.playedIndex &&
          this.options.getBufferedPlaybackMs() >= this.maxBufferedMs
        ) {
          break;
        }
      }
      this.nextStartIndex = nextIdx + 1;
      this.startItem(this.items[nextIdx]!);
    }
  }

  private startItem(item: QueuedChunk): void {
    item.state = "synthesizing";
    this.inFlight++;
    void this.backend
      .synthesizeChunk(item.text, this.target, {
        lang: this.options.lang,
        signal: this.controller.signal,
        onPcmChunk: (pcm24k) => {
          if (this.aborted) return;
          if (this.items[this.flushIndex] === item) {
            this.flushHeadBuffered(item);
            this.options.onChunkPcm(item.chunkId, item.subIndex++, pcm24k);
          } else {
            item.bufferedPcm.push(pcm24k);
          }
        },
        onSystemUtterance: (utteranceId, spoken) => {
          this.options.onSystemUtterance?.(utteranceId, spoken, item.chunkId);
        },
      })
      .then(() => {
        item.state = "ready";
        this.options.onChunkSynthDone?.(item.chunkId);
        this.advanceFlush();
        this.pump();
        this.checkSettled();
      })
      .catch((error) => {
        if (this.aborted) return;
        item.state = "error";
        item.error = error;
        this.aborted = true;
        this.controller.abort();
        if (!this.settled) {
          this.settled = true;
          this.rejectDrain(error);
        }
      })
      .finally(() => {
        this.inFlight = Math.max(0, this.inFlight - 1);
        if (!this.aborted && !this.settled) {
          this.pump();
        }
      });
  }

  private flushHeadBuffered(item: QueuedChunk): void {
    if (item.bufferedPcm.length === 0) return;
    for (const pcm of item.bufferedPcm) {
      this.options.onChunkPcm(item.chunkId, item.subIndex++, pcm);
    }
    item.bufferedPcm.length = 0;
  }

  private advanceFlush(): void {
    while (this.flushIndex < this.items.length) {
      const head = this.items[this.flushIndex]!;
      this.flushHeadBuffered(head);
      if (head.state === "ready") {
        this.flushIndex++;
      } else {
        break;
      }
    }
  }

  private checkSettled(): void {
    if (this.aborted || this.settled) return;
    if (this.finishedEnqueue && this.flushIndex >= this.items.length) {
      this.settled = true;
      this.resolveDrain();
    }
  }
}

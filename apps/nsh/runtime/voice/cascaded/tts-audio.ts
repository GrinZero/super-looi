import { CascadedStageError } from "./asr.js";
import type { ResolvedTtsTarget, TtsBackend, TtsStage } from "./tts.js";

const TARGET_SAMPLE_RATE = 24_000;
const MAX_PREFETCH_CONCURRENCY = 2;

/** Parses a RIFF/WAV buffer, validates PCM16LE, downmixes stereo, and resamples to 24 kHz mono. */
export function parseWavToPcm24k(wavBytes: Uint8Array, stage: TtsStage): Uint8Array {
  if (wavBytes.byteLength < 44) {
    throw new CascadedStageError(stage, "WAV payload is too short", { code: "ERR_INVALID_WAV" });
  }
  const ascii = (offset: number, len: number) =>
    String.fromCharCode(...wavBytes.subarray(offset, offset + len));
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") {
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
    const chunkId = ascii(offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;
    const boundedSize = Math.min(chunkSize, wavBytes.byteLength - bodyOffset);

    if (chunkId === "fmt " && boundedSize >= 16) {
      audioFormat = view.getUint16(bodyOffset, true);
      numChannels = view.getUint16(bodyOffset + 2, true);
      sampleRate = view.getUint32(bodyOffset + 4, true);
      bitsPerSample = view.getUint16(bodyOffset + 14, true);
    } else if (chunkId === "data") {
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

function downmixStereoToMono(pcmStereo: Uint8Array): Uint8Array {
  const frames = Math.floor(pcmStereo.byteLength / 4);
  const out = new Uint8Array(frames * 2);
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
  const srcSamples = Math.floor(pcm.byteLength / 2);
  if (srcSamples === 0 || srcRate === dstRate) return pcm.subarray(0, srcSamples * 2);
  const dstSamples = Math.max(1, Math.round((srcSamples * dstRate) / srcRate));
  const out = new Uint8Array(dstSamples * 2);
  const inView = new DataView(pcm.buffer, pcm.byteOffset, srcSamples * 2);
  const outView = new DataView(out.buffer);
  const ratio = srcRate / dstRate;

  for (let i = 0; i < dstSamples; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = inView.getInt16(Math.min(idx, srcSamples - 1) * 2, true);
    const s1 = inView.getInt16(Math.min(idx + 1, srcSamples - 1) * 2, true);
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
  error?: unknown;
}

/**
 * Pipelined sentence synthesis queue with strict prefetch concurrency <= 2 and in-order PCM emission.
 */
export class TtsSynthesisQueue {
  private readonly items: QueuedChunk[] = [];
  private inFlight = 0;
  private flushIndex = 0;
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
    },
  ) {
    if (options.signal.aborted) {
      this.abort();
    } else {
      options.signal.addEventListener("abort", () => this.abort(), { once: true });
    }
  }

  enqueue(chunkId: string, text: string): void {
    if (this.aborted || this.settled || !text.trim()) return;
    this.items.push({ chunkId, text, state: "pending", bufferedPcm: [], subIndex: 0 });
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
      const next = this.items.find((item) => item.state === "pending");
      if (!next) break;
      this.startItem(next);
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
    while (item.bufferedPcm.length > 0) {
      const pcm = item.bufferedPcm.shift()!;
      this.options.onChunkPcm(item.chunkId, item.subIndex++, pcm);
    }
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

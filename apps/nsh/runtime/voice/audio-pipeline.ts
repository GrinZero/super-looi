import { Buffer } from "node:buffer";
import type { VoiceAudioPort } from "./types.js";

export interface AudioItemIdentity {
  itemId: string;
  contentIndex: number;
}

export interface PlayedAudioPosition extends AudioItemIdentity {
  playedMs: number;
}

export interface AudioChunkIdentity {
  responseId?: string;
  turnId?: string;
  chunkId?: string;
}

export interface CompletedAudioChunk {
  responseId: string;
  turnId: string;
  chunkId: string;
}

export interface StoppedAudioProgress {
  responseId: string;
  turnId: string;
  playedMs: number;
}

const CAPTURE_SAMPLE_RATE = 16000;
const CAPTURE_FRAME_BYTES = 640; // 20 ms mono PCM16 @ 16 kHz
const MAX_CAPTURE_FRAMES = 150; // 3000 ms bounded pre-capture FIFO for zero-wait wake speech

const OUTPUT_SAMPLE_RATE = 24000;
const OUTPUT_BYTES_PER_MS = 48; // 24 samples/ms * 2 bytes
const OUTPUT_CHUNK_BYTES = 4800; // 100 ms mono PCM16 @ 24 kHz
const MAX_OUTPUT_BYTES = 1_440_000; // 30 s upper bound
const MAX_OUTPUT_FRAMES = 300;
const MAX_NATIVE_QUEUE_MS = 4500;
const MAX_ENQUEUE_PER_TICK = 5;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

class HeadQueue<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  get first(): T | undefined {
    return this.head < this.items.length ? this.items[this.head] : undefined;
  }

  get last(): T | undefined {
    return this.head < this.items.length ? this.items[this.items.length - 1] : undefined;
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.items[this.head] = undefined;
    this.head += 1;
    if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  trimToMax(maxLength: number): void {
    const excess = this.length - maxLength;
    if (excess <= 0) return;
    const targetHead = this.head + excess;
    for (let i = this.head; i < targetHead; i++) {
      this.items[i] = undefined;
    }
    this.head = targetHead;
    if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  clear(): void {
    this.items.length = 0;
    this.head = 0;
  }
}

export function pcm16Rms(pcm: Uint8Array): number {
  const samples = pcm.byteLength >> 1;
  if (samples <= 0) return 0;
  let sumSq = 0;
  if (IS_LITTLE_ENDIAN && (pcm.byteOffset & 1) === 0) {
    const view = new Int16Array(pcm.buffer, pcm.byteOffset, samples);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let i = 0;
    const limit = samples - 3;
    for (; i < limit; i += 4) {
      const a = view[i]!;
      const b = view[i + 1]!;
      const c = view[i + 2]!;
      const d = view[i + 3]!;
      s0 += a * a;
      s1 += b * b;
      s2 += c * c;
      s3 += d * d;
    }
    sumSq = s0 + s1 + s2 + s3;
    for (; i < samples; i++) {
      const sample = view[i]!;
      sumSq += sample * sample;
    }
  } else {
    const view = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
    for (let i = 0; i < samples; i++) {
      const sample = view.getInt16(i * 2, true);
      sumSq += sample * sample;
    }
  }
  return Math.min(1, (Math.sqrt(sumSq / samples) / 32768) * 3.2);
}

interface OutputFrame {
  pcm: Uint8Array;
  itemId?: string;
  contentIndex?: number;
  responseId?: string;
  turnId?: string;
  chunkId?: string;
  completesChunks?: CompletedAudioChunk[];
}

interface PlaybackFrame {
  itemId?: string;
  contentIndex?: number;
  responseId?: string;
  turnId?: string;
  chunkId?: string;
  durationMs: number;
  rms: number;
  completesChunks?: CompletedAudioChunk[];
}

/**
 * Pure synchronous acoustic buffer and playback truncation ledger for a single
 * live voice session. Owns no timers or network sockets.
 */
export class VoiceAudioPipeline {
  private readonly captureQueue = new HeadQueue<Uint8Array>();
  private readonly outputQueue = new HeadQueue<OutputFrame>();
  private readonly playbackQueue = new HeadQueue<PlaybackFrame>();
  private playbackTotalMs = 0;
  private activePlaybackLevel = 0;
  private playedByItem = new Map<string, number>();
  private playedByChunk = new Map<string, number>();
  private completedChunks: CompletedAudioChunk[] = [];
  private currentAudioItem?: AudioItemIdentity;
  private outputBytes = 0;

  get hasPendingOutputFrames(): boolean {
    return this.outputQueue.length > 0;
  }

  get bufferedOutputBytes(): number {
    return this.outputBytes;
  }

  isDrained(audio: VoiceAudioPort): boolean {
    return this.outputQueue.length === 0 && audio.status().queuedPlaybackMs <= 0;
  }

  trackAudioItem(itemId?: string, contentIndex?: number): void {
    if (itemId) {
      this.currentAudioItem = { itemId, contentIndex: contentIndex ?? 0 };
    }
  }

  appendOutputPcm(
    pcm: Uint8Array,
    itemId?: string,
    contentIndex?: number,
    chunk?: AudioChunkIdentity,
  ): "ok" | "overflow" {
    this.trackAudioItem(itemId, contentIndex);
    if (pcm.byteLength % 2) throw new Error("Invalid PCM length");
    if (
      this.outputBytes + pcm.byteLength > MAX_OUTPUT_BYTES ||
      this.outputQueue.length + Math.ceil(pcm.byteLength / OUTPUT_CHUNK_BYTES) > MAX_OUTPUT_FRAMES
    ) {
      return "overflow";
    }
    const completedChunk =
      chunk?.responseId && chunk?.chunkId
        ? {
            responseId: chunk.responseId,
            turnId: chunk.turnId ?? "",
            chunkId: chunk.chunkId,
          }
        : undefined;
    if (pcm.byteLength === 0) {
      if (completedChunk) {
        const lastPending = this.outputQueue.last ?? this.playbackQueue.last;
        if (lastPending) {
          lastPending.completesChunks = [...(lastPending.completesChunks ?? []), completedChunk];
        } else {
          this.completedChunks.push(completedChunk);
        }
      }
      return "ok";
    }
    for (let offset = 0; offset < pcm.byteLength; offset += OUTPUT_CHUNK_BYTES) {
      const nextOffset = offset + OUTPUT_CHUNK_BYTES;
      const isLastSlice = nextOffset >= pcm.byteLength;
      this.outputQueue.push({
        pcm: pcm.subarray(offset, nextOffset),
        itemId,
        contentIndex,
        responseId: chunk?.responseId,
        turnId: chunk?.turnId,
        chunkId: chunk?.chunkId,
        ...(isLastSlice && completedChunk ? { completesChunks: [completedChunk] } : {}),
      });
    }
    this.outputBytes += pcm.byteLength;
    return "ok";
  }

  appendOutputBase64(
    pcmBase64: string,
    itemId?: string,
    contentIndex?: number,
    chunk?: AudioChunkIdentity,
  ): "ok" | "overflow" {
    if (
      pcmBase64.length > 320000 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(pcmBase64)
    ) {
      throw new Error("Invalid PCM");
    }
    const pcm = Buffer.from(pcmBase64, "base64");
    return this.appendOutputPcm(pcm, itemId, contentIndex, chunk);
  }

  syncPlayback(queuedPlaybackMs: number): void {
    let played = Math.max(0, this.playbackTotalMs - Math.max(0, queuedPlaybackMs));
    while (played > 0 && this.playbackQueue.length > 0) {
      const frame = this.playbackQueue.first!;
      const amount = Math.min(frame.durationMs, played);
      if (frame.itemId) {
        const key = `${frame.itemId}:${frame.contentIndex ?? 0}`;
        this.playedByItem.set(key, (this.playedByItem.get(key) ?? 0) + amount);
      }
      if (frame.responseId && frame.chunkId) {
        const chunkKey = `${frame.responseId}:${frame.turnId ?? ""}:${frame.chunkId}`;
        this.playedByChunk.set(chunkKey, (this.playedByChunk.get(chunkKey) ?? 0) + amount);
      }
      frame.durationMs -= amount;
      this.playbackTotalMs -= amount;
      played -= amount;
      if (frame.durationMs <= 1e-6) {
        this.playbackTotalMs -= frame.durationMs;
        this.playbackQueue.shift();
        if (frame.completesChunks?.length) {
          this.completedChunks.push(...frame.completesChunks);
        }
      }
    }
    if (this.playbackQueue.length === 0) {
      this.playbackTotalMs = 0;
    } else if (this.playbackTotalMs < 0) {
      this.playbackTotalMs = 0;
    }
    this.activePlaybackLevel = this.playbackQueue.first?.rms ?? 0;
  }

  takeCompletedChunks(queuedPlaybackMs?: number): CompletedAudioChunk[] {
    if (queuedPlaybackMs !== undefined) {
      this.syncPlayback(queuedPlaybackMs);
    }
    return this.completedChunks.splice(0);
  }

  private activeHeadProgress(): StoppedAudioProgress | undefined {
    const head = this.playbackQueue.first ?? this.outputQueue.first;
    if (!head?.responseId) {
      return undefined;
    }
    const turnId = head.turnId ?? "";
    const playedMs = head.chunkId
      ? Math.max(
          0,
          Math.round(
            this.playedByChunk.get(`${head.responseId}:${turnId}:${head.chunkId}`) ?? 0,
          ),
        )
      : 0;
    return {
      responseId: head.responseId,
      turnId,
      playedMs,
    };
  }

  playbackProgress(queuedPlaybackMs: number): {
    completedChunks: CompletedAudioChunk[];
    active?: StoppedAudioProgress;
  } {
    this.syncPlayback(queuedPlaybackMs);
    const active = this.activeHeadProgress();
    return active
      ? { completedChunks: [...this.completedChunks], active }
      : { completedChunks: [...this.completedChunks] };
  }

  stopProgress(queuedPlaybackMs: number): {
    completedChunks: CompletedAudioChunk[];
    stopped?: StoppedAudioProgress;
  } {
    this.syncPlayback(queuedPlaybackMs);
    const completedChunks = this.completedChunks.splice(0);
    const stopped = this.activeHeadProgress();
    return stopped ? { completedChunks, stopped } : { completedChunks };
  }

  playedPosition(queuedPlaybackMs: number): PlayedAudioPosition | undefined {
    this.syncPlayback(queuedPlaybackMs);
    if (!this.currentAudioItem) return undefined;
    const key = `${this.currentAudioItem.itemId}:${this.currentAudioItem.contentIndex}`;
    return {
      ...this.currentAudioItem,
      playedMs: this.playedByItem.get(key) ?? 0,
    };
  }

  step(
    audio: VoiceAudioPort,
    muted: boolean,
    options?: { readonly queuedPlaybackMs?: number; readonly skipCapture?: boolean },
  ): {
    peakLevel: number;
    capturePeakLevel: number;
    captureFrameLevels: number[];
    drained: boolean;
    completedChunks: CompletedAudioChunk[];
  } {
    let queuedPlaybackMs = options?.queuedPlaybackMs ?? audio.status().queuedPlaybackMs;
    this.syncPlayback(queuedPlaybackMs);
    let enqueued = false;
    for (let count = 0; count < MAX_ENQUEUE_PER_TICK && this.outputQueue.length > 0; count++) {
      const frame = this.outputQueue.first!;
      const durationMs = frame.pcm.length / OUTPUT_BYTES_PER_MS;
      if (queuedPlaybackMs + durationMs > MAX_NATIVE_QUEUE_MS) {
        break;
      }
      this.outputQueue.shift();
      this.outputBytes -= frame.pcm.length;
      const rms = pcm16Rms(frame.pcm);
      audio.enqueue(frame.pcm, OUTPUT_SAMPLE_RATE);
      this.playbackTotalMs += durationMs;
      this.playbackQueue.push({
        itemId: frame.itemId,
        contentIndex: frame.contentIndex,
        responseId: frame.responseId,
        turnId: frame.turnId,
        chunkId: frame.chunkId,
        durationMs,
        rms,
        completesChunks: frame.completesChunks,
      });
      enqueued = true;
      queuedPlaybackMs += durationMs;
    }
    if (enqueued) {
      this.syncPlayback(queuedPlaybackMs);
    }
    let capturePeakLevel = 0;
    const captureFrameLevels: number[] = [];
    if (!options?.skipCapture) {
      for (const packet of audio.drainCapture()) {
        if (packet.sampleRate !== CAPTURE_SAMPLE_RATE || packet.pcm.length !== CAPTURE_FRAME_BYTES) {
          throw new Error("Invalid capture frame");
        }
        if (!muted) {
          const rms = pcm16Rms(packet.pcm);
          capturePeakLevel = Math.max(capturePeakLevel, rms);
          captureFrameLevels.push(rms);
        }
        this.captureQueue.push(packet.pcm);
      }
      this.captureQueue.trimToMax(MAX_CAPTURE_FRAMES);
    }
    const drained = this.outputQueue.length === 0 && queuedPlaybackMs <= 0;
    return {
      peakLevel: Math.max(this.activePlaybackLevel, capturePeakLevel),
      capturePeakLevel,
      captureFrameLevels,
      drained,
      completedChunks: this.completedChunks.splice(0),
    };
  }

  /**
   * Drains native capture packets into the bounded 3s FIFO while waiting for
   * realtime handshake readiness, without touching playback or network sockets.
   */
  drainPreCapture(
    audio: VoiceAudioPort,
    muted: boolean,
  ): { peakLevel: number; frameLevels: number[]; bufferedFrames: number } {
    let capturePeakLevel = 0;
    const frameLevels: number[] = [];
    for (const packet of audio.drainCapture()) {
      if (packet.sampleRate !== CAPTURE_SAMPLE_RATE || packet.pcm.length !== CAPTURE_FRAME_BYTES) {
        throw new Error("Invalid capture frame");
      }
      if (muted) continue;
      const rms = pcm16Rms(packet.pcm);
      capturePeakLevel = Math.max(capturePeakLevel, rms);
      frameLevels.push(rms);
      this.captureQueue.push(packet.pcm);
    }
    this.captureQueue.trimToMax(MAX_CAPTURE_FRAMES);
    return {
      peakLevel: capturePeakLevel,
      frameLevels,
      bufferedFrames: this.captureQueue.length,
    };
  }

  get captureQueueLength(): number {
    return this.captureQueue.length;
  }

  shiftCapture(): Uint8Array | undefined {
    return this.captureQueue.shift();
  }

  shiftCaptureOrSilence(): Uint8Array {
    return this.shiftCapture() ?? new Uint8Array(CAPTURE_FRAME_BYTES);
  }

  clearCapture(): void {
    this.captureQueue.clear();
  }

  clearOutput(audio: VoiceAudioPort): void {
    this.outputQueue.clear();
    this.outputBytes = 0;
    this.playbackQueue.clear();
    this.playbackTotalMs = 0;
    this.activePlaybackLevel = 0;
    this.playedByItem.clear();
    this.playedByChunk.clear();
    this.completedChunks = [];
    this.currentAudioItem = undefined;
    audio.clearPlayback();
  }
}

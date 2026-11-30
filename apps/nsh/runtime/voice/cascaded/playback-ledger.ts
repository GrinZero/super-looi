import type {
  CompletedAudioChunk,
  StoppedAudioProgress,
} from "../audio-pipeline.js";

const OUTPUT_BYTES_PER_MS = 48; // 24 kHz mono PCM16LE
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

interface SubSegmentRecord {
  readonly subId: string;
  readonly durationMs: number;
  completed: boolean;
}

interface SpokenChunkRecord {
  readonly chunkId: string;
  readonly text: string;
  readonly subSegments: SubSegmentRecord[];
  totalBytes: number;
  synthDone: boolean;
}

interface SystemUtteranceRecord {
  readonly utteranceId: string;
  readonly text: string;
  charEnd: number;
  completed: boolean;
}

export interface TruncatedPlaybackSummary {
  readonly heardText: string;
  readonly fullText: string;
  readonly unheardText: string;
  readonly wasTruncated: boolean;
}

/** Estimates a conservative upper-bound speech duration when a chunk is still synthesizing. */
function estimateSlowSpeechMs(text: string): number {
  let ms = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    ms += CJK_CHAR_RE.test(ch) ? 300 : 90;
  }
  return Math.max(250, ms);
}

/**
 * Tracks per-chunk 24 kHz PCM segments and system TTS character progress for a single
 * cascaded turn so barge-in can compute the exact heard character prefix.
 */
export class TurnPlaybackLedger {
  private readonly chunks: SpokenChunkRecord[] = [];
  private readonly chunkMap = new Map<string, SpokenChunkRecord>();
  private readonly subMap = new Map<string, SubSegmentRecord>();
  private readonly systemUtterances: SystemUtteranceRecord[] = [];
  private readonly systemMap = new Map<string, SystemUtteranceRecord>();

  constructor(
    readonly responseId: string,
    readonly turnId: string,
    readonly canDuck: boolean,
  ) {}

  addChunk(chunkId: string, text: string): void {
    if (this.chunkMap.has(chunkId)) return;
    const record: SpokenChunkRecord = {
      chunkId,
      text,
      subSegments: [],
      totalBytes: 0,
      synthDone: false,
    };
    this.chunks.push(record);
    this.chunkMap.set(chunkId, record);
  }

  recordPcmSegment(chunkId: string, subIndex: number, pcmByteLength: number): string {
    const chunk = this.chunkMap.get(chunkId);
    const subId = `${chunkId}:${subIndex}`;
    const durationMs = pcmByteLength / OUTPUT_BYTES_PER_MS;
    if (chunk) {
      const seg: SubSegmentRecord = { subId, durationMs, completed: false };
      chunk.subSegments.push(seg);
      chunk.totalBytes += pcmByteLength;
      this.subMap.set(subId, seg);
    }
    return subId;
  }

  markChunkSynthDone(chunkId: string): void {
    const chunk = this.chunkMap.get(chunkId);
    if (chunk) chunk.synthDone = true;
  }

  markCompleted(completed: readonly CompletedAudioChunk[]): void {
    for (const item of completed) {
      if (item.responseId !== this.responseId || item.turnId !== this.turnId) continue;
      const seg = this.subMap.get(item.chunkId);
      if (seg) seg.completed = true;
    }
  }

  registerSystemUtterance(utteranceId: string, text: string): void {
    if (this.systemMap.has(utteranceId)) return;
    const rec: SystemUtteranceRecord = { utteranceId, text, charEnd: 0, completed: false };
    this.systemUtterances.push(rec);
    this.systemMap.set(utteranceId, rec);
  }

  updateSystemProgress(utteranceId: string, charOffset: number, charLength: number): void {
    const rec = this.systemMap.get(utteranceId);
    if (!rec) return;
    const nextEnd = Math.max(rec.charEnd, charOffset + Math.max(0, charLength));
    rec.charEnd = Math.min(rec.text.length, nextEnd);
  }

  markSystemDone(utteranceId: string, cancelled: boolean): void {
    const rec = this.systemMap.get(utteranceId);
    if (!rec) return;
    if (!cancelled) {
      rec.completed = true;
      rec.charEnd = rec.text.length;
    }
  }

  currentHeardText(progress?: {
    readonly completedChunks?: readonly CompletedAudioChunk[];
    readonly active?: StoppedAudioProgress;
  }): string {
    return this.computePlaybackSummary(progress?.completedChunks, progress?.active).heardText;
  }

  resolveTruncation(stopProgress: {
    readonly completedChunks: CompletedAudioChunk[];
    readonly stopped?: StoppedAudioProgress;
  }): TruncatedPlaybackSummary {
    this.markCompleted(stopProgress.completedChunks);
    return this.computePlaybackSummary(undefined, stopProgress.stopped);
  }

  private computePlaybackSummary(
    completedChunks?: readonly CompletedAudioChunk[],
    active?: StoppedAudioProgress,
  ): TruncatedPlaybackSummary {
    const fullText = this.chunks.map((c) => c.text).join("");

    if (!this.canDuck && this.systemUtterances.length > 0) {
      let heard = "";
      for (const utt of this.systemUtterances) {
        heard += utt.completed ? utt.text : utt.text.slice(0, utt.charEnd);
        if (!utt.completed && utt.charEnd < utt.text.length) break;
      }
      const sysFull = this.systemUtterances.map((u) => u.text).join("");
      const effectiveFull = fullText || sysFull;
      return {
        heardText: heard,
        fullText: effectiveFull,
        unheardText: effectiveFull.slice(heard.length),
        wasTruncated: heard.length < effectiveFull.length,
      };
    }

    const completedSet = new Set<string>();
    if (completedChunks) {
      for (const item of completedChunks) {
        if (item.responseId === this.responseId && item.turnId === this.turnId) {
          completedSet.add(item.chunkId);
        }
      }
    }
    const isCompleted = (seg: SubSegmentRecord): boolean =>
      seg.completed || completedSet.has(seg.subId);

    const activePlayedMs =
      active && active.responseId === this.responseId && active.turnId === this.turnId
        ? active.playedMs
        : 0;

    let heardText = "";
    let headConsumed = false;

    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      const hasSegments = chunk.subSegments.length > 0;
      const allSegsCompleted = hasSegments && chunk.subSegments.every(isCompleted);
      const nextChunkHasAudio = this.chunks.slice(i + 1).some((c) => c.subSegments.length > 0);
      const isFullyDone = allSegsCompleted && (chunk.synthDone || nextChunkHasAudio);

      if (isFullyDone) {
        heardText += chunk.text;
        continue;
      }

      if (!headConsumed && hasSegments) {
        headConsumed = true;
        const completedMs = chunk.subSegments
          .filter(isCompleted)
          .reduce((sum, s) => sum + s.durationMs, 0);
        const totalPlayedMs = completedMs + activePlayedMs;
        if (totalPlayedMs > 0) {
          const synthTotalMs = chunk.totalBytes / OUTPUT_BYTES_PER_MS;
          const denominatorMs = chunk.synthDone
            ? synthTotalMs
            : Math.max(synthTotalMs, estimateSlowSpeechMs(chunk.text), totalPlayedMs);
          const ratio = denominatorMs > 0 ? Math.min(1, Math.max(0, totalPlayedMs / denominatorMs)) : 0;
          const chars = Math.min(chunk.text.length, Math.round(chunk.text.length * ratio));
          heardText += chunk.text.slice(0, chars);
        }
      }
      break;
    }

    return {
      heardText,
      fullText,
      unheardText: fullText.slice(heardText.length),
      wasTruncated: heardText.length < fullText.length,
    };
  }
}

export function formatTruncatedTurnNote(summary: TruncatedPlaybackSummary): string {
  const heard = summary.heardText.trim();
  const unheard = summary.unheardText.trim();
  if (!heard) {
    return "[Interrupted Reply] 你上一轮回复还未被用户听到就被打断了，请根据用户最新发言重新回应。";
  }
  const unheardPreview = unheard.length > 120 ? `${unheard.slice(0, 120)}…` : unheard;
  return unheardPreview
    ? `[Interrupted Reply] 你上一轮回复说到「${heard}」时被用户打断，后续内容（「${unheardPreview}」）用户没有听到。`
    : `[Interrupted Reply] 你上一轮回复说到「${heard}」时被用户打断。`;
}

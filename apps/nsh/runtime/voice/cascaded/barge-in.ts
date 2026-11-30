import type { CascadedPausePreset } from "../credentials.js";
import type { VoiceAudioPort } from "../types.js";
import { overWords } from "./turn-words.js";

const DUCKING_GAIN_LINEAR = 0.2512; // -12 dB
const BARGE_IN_MIN_UTTERANCE_MS = 350;
const BARGE_IN_FAST_TIMEOUT_MS = 1_600;
const BARGE_IN_STREAMING_MIN_CHARS = 4;

const PAUSE_EXTRA_MS: Record<CascadedPausePreset, number> = {
  fast: 0,
  balanced: 400,
  patient: 1_000,
};

/** Returns additional fast-interrupt grace time in ms for a pause preset. */
export function pauseExtraMs(preset: CascadedPausePreset): number {
  return PAUSE_EXTRA_MS[preset] ?? 0;
}

const countNonWs = (s: string): number => s.replace(/\s+/g, "").length;

export interface BargeInSnapshot {
  readonly startedAt: number;
  readonly turnId: string;
  fastInterrupted: boolean;
  pendingOver: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export type UtteranceBargeDecision =
  | { readonly action: "ignore_noise" }
  | { readonly action: "resume_playback" }
  | { readonly action: "stop_quietly" }
  | { readonly action: "submit_speech" };

export interface BargeInHost {
  readonly audio: VoiceAudioPort;
  readonly isDisposed: () => boolean;
  readonly onFastInterrupt: (reason: string) => void;
  readonly onSystemBargeStop: () => void;
  readonly onDuckError: (error: unknown) => void;
  readonly getPausePreset?: () => CascadedPausePreset;
}

/**
 * Owns the two-stage barge-in state machine during AI playback and pre-playback generation:
 * -12 dB ducking on speech onset, <350 ms noise ignore, pause-aware or >=4-char streaming fast interrupt,
 * and `overWords()` classification for short utterances inside the grace window.
 */
export class BargeInController {
  private state?: BargeInSnapshot;
  private ducked = false;
  private pausePreset: CascadedPausePreset;
  private lastHostPreset?: CascadedPausePreset;

  constructor(private readonly host: BargeInHost) {
    this.lastHostPreset = host.getPausePreset?.();
    this.pausePreset = this.lastHostPreset ?? "fast";
  }

  get isActive(): boolean {
    return Boolean(this.state);
  }

  /** Updates the pause preset and reschedules any active non-fast-interrupted timer relative to `startedAt`. */
  updatePausePreset(preset: CascadedPausePreset): void {
    this.pausePreset = preset;
    const snapshot = this.state;
    if (!snapshot || snapshot.fastInterrupted || !snapshot.timer) return;
    clearTimeout(snapshot.timer);
    snapshot.timer = undefined;
    const remainingMs = this.deadlineMsFor(preset) - (Date.now() - snapshot.startedAt);
    this.armFastInterruptTimer(snapshot, remainingMs);
  }

  onSpeechStart(turnId: string, canDuck: boolean, playbackStarted = true): void {
    if (this.state) return;
    const preset = this.resolvePausePreset();
    if (!playbackStarted) {
      const snapshot: BargeInSnapshot = {
        startedAt: Date.now(),
        turnId,
        fastInterrupted: false,
        pendingOver: true,
      };
      this.state = snapshot;
      this.armFastInterruptTimer(snapshot, this.deadlineMsFor(preset));
      return;
    }
    if (canDuck) {
      if (!this.tryApplyDuck()) return;
      const snapshot: BargeInSnapshot = {
        startedAt: Date.now(),
        turnId,
        fastInterrupted: false,
        pendingOver: false,
      };
      this.state = snapshot;
      this.armFastInterruptTimer(snapshot, this.deadlineMsFor(preset));
      return;
    }

    this.host.onSystemBargeStop();
    this.state = { startedAt: Date.now(), turnId, fastInterrupted: true, pendingOver: false };
  }

  /** Applies deferred ducking or system-TTS stop once AI playback begins while user speech is already active. */
  onPlaybackStarted(canDuck: boolean): void {
    const snapshot = this.state;
    if (!snapshot || snapshot.fastInterrupted || !snapshot.pendingOver) return;
    snapshot.pendingOver = false;
    if (canDuck) {
      if (!this.tryApplyDuck()) {
        if (snapshot.timer) clearTimeout(snapshot.timer);
        snapshot.timer = undefined;
        if (this.state === snapshot) this.state = undefined;
      }
      return;
    }
    snapshot.fastInterrupted = true;
    if (snapshot.timer) clearTimeout(snapshot.timer);
    snapshot.timer = undefined;
    this.host.onSystemBargeStop();
  }

  onStreamingPartial(text: string): void {
    if (!this.state || this.state.fastInterrupted) return;
    if (countNonWs(text) >= BARGE_IN_STREAMING_MIN_CHARS && overWords(text) !== "backchannel") {
      this.triggerFastInterrupt("barge_in_streaming");
    }
  }

  takeUtteranceSnapshot(durationMs: number): { snapshot?: BargeInSnapshot; ignoreShortNoise: boolean } {
    const snapshot = this.state;
    if (!snapshot) return { ignoreShortNoise: false };
    if (snapshot.timer) clearTimeout(snapshot.timer);
    snapshot.timer = undefined;
    this.state = undefined;
    if (!snapshot.fastInterrupted && durationMs > 0 && durationMs < BARGE_IN_MIN_UTTERANCE_MS) {
      this.restoreGain();
      return { snapshot, ignoreShortNoise: true };
    }
    return { snapshot, ignoreShortNoise: false };
  }

  classifyTranscribedUtterance(
    snapshot: BargeInSnapshot | undefined,
    text: string,
    durationMs: number,
    hasActiveTurn: boolean,
  ): UtteranceBargeDecision {
    if (!snapshot) return { action: "submit_speech" };
    const wordKind = overWords(text);
    if (!snapshot.fastInterrupted) {
      if (wordKind === "backchannel") {
        if (!this.state) this.restoreGain();
        return { action: "resume_playback" };
      }
      this.restoreGain();
      return { action: wordKind === "stop" ? "stop_quietly" : "submit_speech" };
    }

    this.restoreGain();
    if (
      wordKind === "stop" ||
      (durationMs > 0 && durationMs < BARGE_IN_MIN_UTTERANCE_MS) ||
      (!hasActiveTurn && wordKind === "backchannel")
    ) {
      return { action: "stop_quietly" };
    }
    return { action: "submit_speech" };
  }

  restoreGainIfIdle(): void {
    if (!this.state) this.restoreGain();
  }

  restoreGain(): void {
    if (!this.ducked) return;
    this.ducked = false;
    try {
      this.host.audio.setPlaybackGain?.(1.0, 80);
    } catch {
      // Ignore gain-restore errors during teardown/idle transitions.
    }
  }

  clear(restore: boolean): void {
    if (this.state?.timer) clearTimeout(this.state.timer);
    this.state = undefined;
    if (restore) this.restoreGain();
  }

  private resolvePausePreset(): CascadedPausePreset {
    if (this.host.getPausePreset) {
      const hostPreset = this.host.getPausePreset();
      if (hostPreset !== this.lastHostPreset) {
        this.lastHostPreset = hostPreset;
        this.pausePreset = hostPreset;
      }
    }
    return this.pausePreset;
  }

  private deadlineMsFor(preset: CascadedPausePreset): number {
    return BARGE_IN_FAST_TIMEOUT_MS + pauseExtraMs(preset);
  }

  private tryApplyDuck(): boolean {
    try {
      this.host.audio.setPlaybackGain?.(DUCKING_GAIN_LINEAR, 60);
      this.ducked = true;
      return true;
    } catch (error) {
      this.host.onDuckError(error);
      return false;
    }
  }

  private armFastInterruptTimer(snapshot: BargeInSnapshot, delayMs: number): void {
    if (delayMs <= 0) {
      if (!this.host.isDisposed() && this.state === snapshot && !snapshot.fastInterrupted) {
        this.triggerFastInterrupt("barge_in_timeout");
      }
      return;
    }
    snapshot.timer = setTimeout(() => {
      if (!this.host.isDisposed() && this.state === snapshot && !snapshot.fastInterrupted) {
        this.triggerFastInterrupt("barge_in_timeout");
      }
    }, delayMs);
  }

  private triggerFastInterrupt(reason: string): void {
    if (!this.state || this.state.fastInterrupted) return;
    this.state.fastInterrupted = true;
    this.state.pendingOver = false;
    if (this.state.timer) clearTimeout(this.state.timer);
    this.state.timer = undefined;
    this.restoreGain();
    this.host.onFastInterrupt(reason);
  }
}

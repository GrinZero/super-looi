import type { VoiceAudioPort } from "../types.js";
import { overWords } from "./turn-words.js";

const DUCKING_GAIN_LINEAR = 0.2512; // -12 dB
const BARGE_IN_MIN_UTTERANCE_MS = 350;
const BARGE_IN_FAST_TIMEOUT_MS = 1_600;
const BARGE_IN_STREAMING_MIN_CHARS = 4;

const countNonWs = (s: string): number => s.replace(/\s+/g, "").length;

export interface BargeInSnapshot {
  readonly startedAt: number;
  readonly turnId: string;
  fastInterrupted: boolean;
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
}

/**
 * Owns the two-stage barge-in state machine during AI playback:
 * -12 dB ducking on speech onset, <350 ms noise ignore, >=1.6 s or >=4-char streaming fast interrupt,
 * and `overWords()` classification for short utterances inside 1.6 s.
 */
export class BargeInController {
  private state?: BargeInSnapshot;
  private ducked = false;

  constructor(private readonly host: BargeInHost) {}

  get isActive(): boolean {
    return Boolean(this.state);
  }

  onSpeechStart(turnId: string, canDuck: boolean): void {
    if (this.state) return;
    if (canDuck) {
      try {
        this.host.audio.setPlaybackGain?.(DUCKING_GAIN_LINEAR, 60);
        this.ducked = true;
      } catch (error) {
        this.host.onDuckError(error);
        return;
      }
      const snapshot: BargeInSnapshot = { startedAt: Date.now(), turnId, fastInterrupted: false };
      snapshot.timer = setTimeout(() => {
        if (!this.host.isDisposed() && this.state === snapshot && !snapshot.fastInterrupted) {
          this.triggerFastInterrupt("barge_in_timeout");
        }
      }, BARGE_IN_FAST_TIMEOUT_MS);
      this.state = snapshot;
      return;
    }

    this.host.onSystemBargeStop();
    this.state = { startedAt: Date.now(), turnId, fastInterrupted: true };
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

  private triggerFastInterrupt(reason: string): void {
    if (!this.state || this.state.fastInterrupted) return;
    this.state.fastInterrupted = true;
    if (this.state.timer) clearTimeout(this.state.timer);
    this.state.timer = undefined;
    this.restoreGain();
    this.host.onFastInterrupt(reason);
  }
}

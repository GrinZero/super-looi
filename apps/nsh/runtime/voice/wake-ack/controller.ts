import { randomUUID } from "node:crypto";
import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import type { VoiceAudioPort } from "../types.js";
import {
  WAKE_ACK_SAMPLE_RATE,
  wakeAckCacheKey,
  wakeAckPhrases,
  type WakeAckMode,
  type WakeAckVoiceKey,
} from "./catalog.js";
import { WakeAckStore } from "./store.js";
import {
  synthesizeMissingWakeAckClips,
  type WakeAckSynthesisTarget,
} from "./synthesizer.js";

const DEFAULT_OBSERVE_WINDOW_MS = 260;
const DEFAULT_SPEECH_RMS_THRESHOLD = 0.085;
const DEFAULT_SPEECH_STREAK_REQUIRED = 2;
const DEFAULT_SYNTH_DEBOUNCE_MS = 450;
const SYSTEM_TTS_SAFETY_TIMEOUT_MS = 4_000;
const BASE_RETRY_BACKOFF_MS = 30_000;
const MAX_RETRY_BACKOFF_MS = 300_000;

export interface WakeAckProfile {
  readonly key: WakeAckVoiceKey;
  readonly credentialFingerprint?: string;
  readonly target: WakeAckSynthesisTarget;
}

export interface WakeAckArmContext {
  readonly mode: WakeAckMode;
  readonly quietHours: boolean;
  readonly muted: boolean;
  readonly language: ConversationLanguage;
}

export interface WakeAckControllerOptions {
  readonly audio: VoiceAudioPort;
  readonly cacheDir?: string;
  readonly observeWindowMs?: number;
  readonly speechRmsThreshold?: number;
  readonly speechStreakRequired?: number;
  readonly synthDebounceMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly synthesize?: typeof synthesizeMissingWakeAckClips;
  readonly onEvent?: (event: WakeAckTelemetryEvent) => void;
}

export type WakeAckTelemetryEvent =
  | { readonly kind: "armed"; readonly mode: WakeAckMode }
  | { readonly kind: "skipped_continuous_speech" }
  | { readonly kind: "played_cached_voice"; readonly phrase: string; readonly durationMs: number }
  | { readonly kind: "played_system_tts"; readonly phrase: string }
  | { readonly kind: "played_soft_chime"; readonly reason: "chime_mode" | "cold_cache" }
  | { readonly kind: "interrupted"; readonly reason: string }
  | {
      readonly kind: "synthesis_finished";
      readonly savedCount: number;
      readonly attemptedCount: number;
      readonly aborted: boolean;
      readonly stage?: string;
      readonly code?: string;
      readonly reason?: string;
    };

type ActiveAckState = "idle" | "observing" | "playing_pcm" | "playing_system_tts";

/**
 * Coordinates SOTA wake-up acknowledgements across Realtime and Cascaded voice:
 * preloads/synthesizes same-voice short clips in the background, avoids talking
 * over continuous wake commands via a short RMS observation window, plays cached
 * PCM with zero network latency (falling back to a soft non-destructive chime),
 * and yields immediately when the user speaks.
 */
export class WakeAckController {
  readonly store: WakeAckStore;
  private readonly observeWindowMs: number;
  private readonly speechRmsThreshold: number;
  private readonly speechStreakRequired: number;
  private readonly synthDebounceMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly synthesizeFn: typeof synthesizeMissingWakeAckClips;

  private profile: WakeAckProfile | null = null;
  private profileHash = "";
  private credentialFingerprint = "";
  private lastAllowSynthesize = false;
  private lastMode: WakeAckMode = "voice";
  private activeState: ActiveAckState = "idle";
  private activeContext?: WakeAckArmContext;
  private activeSystemUtteranceId = "";
  private speechFrameStreak = 0;
  private observeTimer?: ReturnType<typeof setTimeout>;
  private playbackDoneTimer?: ReturnType<typeof setTimeout>;
  private synthScheduleTimer?: ReturnType<typeof setTimeout>;
  private synthController?: AbortController;
  private synthInFlightHash = "";
  private lastSystemPhraseIdx = -1;
  private readonly failureBackoff = new Map<string, { failures: number; retryAtMs: number }>();
  private disposed = false;

  constructor(private readonly options: WakeAckControllerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.store = new WakeAckStore(options.cacheDir, this.now);
    this.observeWindowMs = Math.max(0, options.observeWindowMs ?? DEFAULT_OBSERVE_WINDOW_MS);
    this.speechRmsThreshold = options.speechRmsThreshold ?? DEFAULT_SPEECH_RMS_THRESHOLD;
    this.speechStreakRequired = Math.max(1, options.speechStreakRequired ?? DEFAULT_SPEECH_STREAK_REQUIRED);
    this.synthDebounceMs = Math.max(0, options.synthDebounceMs ?? DEFAULT_SYNTH_DEBOUNCE_MS);
    this.synthesizeFn = options.synthesize ?? synthesizeMissingWakeAckClips;
  }

  get state(): ActiveAckState {
    return this.activeState;
  }

  syncProfile(
    profile: WakeAckProfile | null,
    options: { readonly mode: WakeAckMode; readonly allowSynthesize: boolean },
  ): void {
    if (this.disposed) return;
    this.lastMode = options.mode;
    this.lastAllowSynthesize = options.allowSynthesize;
    const nextHash = profile ? wakeAckCacheKey(profile.key) : "";
    const nextFingerprint = profile?.credentialFingerprint ?? "";
    const keyChanged = nextHash !== this.profileHash;
    const credentialChanged = nextFingerprint !== this.credentialFingerprint;
    if (keyChanged || credentialChanged) {
      this.pauseBackgroundSynthesis();
      if (nextHash) {
        this.failureBackoff.delete(nextHash);
      }
      this.profile = profile;
      this.profileHash = nextHash;
      this.credentialFingerprint = nextFingerprint;
      if (profile && profile.target.kind !== "system_tts") {
        this.store.preload(profile.key);
      }
    } else {
      this.profile = profile;
    }

    if (
      !profile ||
      options.mode !== "voice" ||
      !options.allowSynthesize ||
      profile.target.kind === "system_tts"
    ) {
      if (!options.allowSynthesize || options.mode !== "voice") {
        this.pauseBackgroundSynthesis();
      }
      return;
    }
    if (this.store.hasCompleteSet(profile.key)) return;
    this.scheduleSynthesis(profile, nextHash);
  }

  pauseBackgroundSynthesis(): void {
    if (this.synthScheduleTimer) {
      clearTimeout(this.synthScheduleTimer);
      this.synthScheduleTimer = undefined;
    }
    if (this.synthController) {
      const controller = this.synthController;
      this.synthController = undefined;
      this.synthInFlightHash = "";
      controller.abort();
    }
  }

  arm(context: WakeAckArmContext): boolean {
    if (this.disposed) return false;
    this.cancel("rearm");
    this.pauseBackgroundSynthesis();

    if (context.mode === "off" || context.quietHours || context.muted) {
      return false;
    }

    this.options.onEvent?.({ kind: "armed", mode: context.mode });

    if (context.mode === "chime") {
      this.playSoftChime("chime_mode");
      return true;
    }

    // Mode === "voice": wait a brief observation window to detect continuous wake speech.
    this.activeState = "observing";
    this.activeContext = context;
    this.speechFrameStreak = 0;
    if (this.observeWindowMs === 0) {
      this.fireVoiceAck();
      return true;
    }
    this.observeTimer = setTimeout(() => {
      this.observeTimer = undefined;
      if (this.disposed || this.activeState !== "observing") return;
      this.fireVoiceAck();
    }, this.observeWindowMs);
    return true;
  }

  observeUserAudio(signal: { readonly rms?: number; readonly speechDetected?: boolean }): void {
    if (this.disposed || this.activeState === "idle") return;
    if (this.activeState === "observing") {
      if (signal.speechDetected) {
        this.clearActiveTimers();
        this.activeState = "idle";
        this.activeContext = undefined;
        this.speechFrameStreak = 0;
        this.options.onEvent?.({ kind: "skipped_continuous_speech" });
        return;
      }
      if (typeof signal.rms === "number") {
        if (signal.rms >= this.speechRmsThreshold) {
          this.speechFrameStreak += 1;
          if (this.speechFrameStreak >= this.speechStreakRequired) {
            this.clearActiveTimers();
            this.activeState = "idle";
            this.activeContext = undefined;
            this.speechFrameStreak = 0;
            this.options.onEvent?.({ kind: "skipped_continuous_speech" });
          }
        } else {
          this.speechFrameStreak = 0;
        }
      }
      return;
    }

    if (signal.speechDetected) {
      this.cancel("user_barge_in");
    }
  }

  notifySystemTtsDone(utteranceId: string): void {
    if (
      this.disposed ||
      this.activeState !== "playing_system_tts" ||
      !this.activeSystemUtteranceId ||
      utteranceId !== this.activeSystemUtteranceId
    ) {
      return;
    }
    this.clearActiveTimers();
    this.activeState = "idle";
    this.activeSystemUtteranceId = "";
  }

  /**
   * Called when real assistant speech starts so we cancel any pending wake-ack
   * observation window without wiping the assistant's newly queued playback audio.
   */
  markAssistantSpeaking(): void {
    const prev = this.activeState;
    this.clearActiveTimers();
    this.activeState = "idle";
    this.activeContext = undefined;
    this.activeSystemUtteranceId = "";
    this.speechFrameStreak = 0;
    if (prev === "playing_system_tts") {
      try {
        this.options.audio.stopSystemTts?.();
      } catch {
        // Ignore teardown races.
      }
      this.options.onEvent?.({ kind: "interrupted", reason: "assistant_speaking" });
    }
  }

  cancel(reason = "cancelled"): void {
    const prev = this.activeState;
    this.clearActiveTimers();
    this.activeState = "idle";
    this.activeContext = undefined;
    this.activeSystemUtteranceId = "";
    this.speechFrameStreak = 0;

    if (prev === "playing_pcm") {
      try {
        this.options.audio.clearPlayback();
      } catch {
        // Ignore teardown races if audio already stopped.
      }
      this.options.onEvent?.({ kind: "interrupted", reason });
    } else if (prev === "playing_system_tts") {
      try {
        this.options.audio.stopSystemTts?.();
      } catch {
        // Ignore teardown races.
      }
      this.options.onEvent?.({ kind: "interrupted", reason });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pauseBackgroundSynthesis();
    this.cancel("disposed");
  }

  private fireVoiceAck(): void {
    const context = this.activeContext;
    this.activeContext = undefined;
    this.speechFrameStreak = 0;
    if (!context) {
      this.activeState = "idle";
      return;
    }

    const profile = this.profile;
    if (profile && profile.target.kind === "system_tts" && this.options.audio.speakSystemTts) {
      const phrases = wakeAckPhrases(context.language);
      const nextIdx = this.pickNonRepeatingIndex(phrases.length, this.lastSystemPhraseIdx);
      this.lastSystemPhraseIdx = nextIdx;
      const phrase = phrases[nextIdx] ?? phrases[0]!;
      const utteranceId = `wake_ack_${randomUUID()}`;
      try {
        this.options.audio.speakSystemTts(utteranceId, phrase, context.language);
        this.activeState = "playing_system_tts";
        this.activeSystemUtteranceId = utteranceId;
        this.playbackDoneTimer = setTimeout(() => {
          this.playbackDoneTimer = undefined;
          if (this.activeState === "playing_system_tts" && this.activeSystemUtteranceId === utteranceId) {
            this.activeState = "idle";
            this.activeSystemUtteranceId = "";
          }
        }, SYSTEM_TTS_SAFETY_TIMEOUT_MS);
        (this.playbackDoneTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
        this.options.onEvent?.({ kind: "played_system_tts", phrase });
        return;
      } catch {
        // Fall through to soft chime if platform system TTS fails.
      }
    }

    if (profile && profile.target.kind !== "system_tts") {
      this.store.preload(profile.key);
      const clip = this.store.pickNextClip(profile.key, this.random);
      if (clip) {
        try {
          if (this.options.audio.playWakeAckPcm) {
            this.options.audio.playWakeAckPcm(clip.pcm, WAKE_ACK_SAMPLE_RATE);
          } else if (this.options.audio.enqueueCue) {
            this.options.audio.enqueueCue(clip.pcm, WAKE_ACK_SAMPLE_RATE);
          } else {
            this.options.audio.enqueue(clip.pcm, WAKE_ACK_SAMPLE_RATE);
          }
          this.activeState = "playing_pcm";
          this.playbackDoneTimer = setTimeout(() => {
            this.playbackDoneTimer = undefined;
            if (this.activeState === "playing_pcm") {
              this.activeState = "idle";
            }
          }, clip.durationMs + 140);
          this.options.onEvent?.({
            kind: "played_cached_voice",
            phrase: clip.phrase,
            durationMs: clip.durationMs,
          });
          return;
        } catch {
          // Fall through to soft chime on transient playback backpressure.
        }
      }
    }

    this.activeState = "idle";
    this.playSoftChime("cold_cache");
  }

  private playSoftChime(reason: "chime_mode" | "cold_cache"): void {
    try {
      if (this.options.audio.playWakeSoftCue) {
        this.options.audio.playWakeSoftCue();
        this.options.onEvent?.({ kind: "played_soft_chime", reason });
      }
    } catch {
      // Ignore transient playback errors so wake never fails because of a chime.
    }
  }

  private scheduleSynthesis(profile: WakeAckProfile, hash: string): void {
    if (this.synthInFlightHash === hash && this.synthController) return;
    if (this.synthScheduleTimer) {
      clearTimeout(this.synthScheduleTimer);
      this.synthScheduleTimer = undefined;
    }
    const backoff = this.failureBackoff.get(hash);
    const delayMs = backoff
      ? Math.max(this.synthDebounceMs, backoff.retryAtMs - this.now())
      : this.synthDebounceMs;

    this.synthScheduleTimer = setTimeout(() => {
      this.synthScheduleTimer = undefined;
      if (this.disposed || this.profileHash !== hash || !this.profile) return;
      if (this.activeState !== "idle") return;
      const missingIndices = this.store.missingPhraseIndices(this.profile.key);
      if (missingIndices.length === 0) return;

      const controller = new AbortController();
      this.synthController = controller;
      this.synthInFlightHash = hash;
      const activeProfile = this.profile;

      void this.synthesizeFn({
        target: activeProfile.target,
        missingIndices,
        signal: controller.signal,
        onClip: (index, phrase, pcm24k) => {
          this.store.saveClip(activeProfile.key, index, phrase, pcm24k);
        },
      })
        .then((result) => {
          if (this.synthController === controller) {
            this.synthController = undefined;
            this.synthInFlightHash = "";
          }
          if (this.disposed) return;
          this.options.onEvent?.({
            kind: "synthesis_finished",
            savedCount: result.savedCount,
            attemptedCount: result.attemptedCount,
            aborted: result.aborted,
            ...(result.failure
              ? {
                  stage: result.failure.stage,
                  code: result.failure.code,
                  reason: result.failure.reason,
                }
              : {}),
          });
          if (result.aborted) return;
          if (this.store.hasCompleteSet(activeProfile.key)) {
            this.failureBackoff.delete(hash);
            return;
          }
          if (result.failure || result.savedCount === 0) {
            this.recordSynthesisBackoff(hash, result.failure);
          }
        })
        .catch((error) => {
          if (this.synthController === controller) {
            this.synthController = undefined;
            this.synthInFlightHash = "";
          }
          if (this.disposed || controller.signal.aborted) return;
          this.recordSynthesisBackoff(hash, {
            stage: "wake_ack.synthesize",
            reason: error instanceof Error ? error.message : String(error),
          });
        });
    }, Math.max(0, delayMs));
    (this.synthScheduleTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }

  private recordSynthesisBackoff(
    hash: string,
    failure?: { readonly stage: string; readonly code?: string; readonly reason: string },
  ): void {
    const nextFailures = (this.failureBackoff.get(hash)?.failures ?? 0) + 1;
    const waitMs = Math.min(MAX_RETRY_BACKOFF_MS, BASE_RETRY_BACKOFF_MS * Math.pow(2, nextFailures - 1));
    this.failureBackoff.set(hash, { failures: nextFailures, retryAtMs: this.now() + waitMs });
    if (failure) {
      console.warn("Wake ack background synthesis deferred", {
        stage: failure.stage,
        ...(failure.code ? { code: failure.code } : {}),
        reason: failure.reason,
        retryInMs: waitMs,
      });
    }
    if (this.lastAllowSynthesize && this.lastMode === "voice" && this.profileHash === hash && this.profile) {
      this.scheduleSynthesis(this.profile, hash);
    }
  }

  private pickNonRepeatingIndex(length: number, previous: number): number {
    if (length <= 1) return 0;
    const raw = Math.floor(Math.max(0, Math.min(0.999999, this.random())) * (length - (previous >= 0 && previous < length ? 1 : 0)));
    if (previous >= 0 && previous < length && raw >= previous) {
      return raw + 1;
    }
    return raw % length;
  }

  private clearActiveTimers(): void {
    if (this.observeTimer) {
      clearTimeout(this.observeTimer);
      this.observeTimer = undefined;
    }
    if (this.playbackDoneTimer) {
      clearTimeout(this.playbackDoneTimer);
      this.playbackDoneTimer = undefined;
    }
  }
}

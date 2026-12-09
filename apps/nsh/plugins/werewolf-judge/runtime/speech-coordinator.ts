import type { PluginAiCapability, PluginFailure } from "../../../runtime/plugins/contracts.js";
import type { WerewolfJudgeVoiceStatus, WerewolfLocale } from "../contracts.js";
import { DEFAULT_WEREWOLF_LOCALE } from "../i18n.js";
import { msgRuntimeText } from "./i18n-runtime.js";
import { WerewolfRuleError } from "./engine.js";

export interface JudgeSpeechCoordinatorOptions {
  readonly ai?: PluginAiCapability;
  readonly pluginId: string;
  readonly getLocale?: () => WerewolfLocale;
  readonly isPaused: () => boolean;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly onStatusChange: () => void;
  readonly onSpeechFailure?: (failure: PluginFailure) => void;
  /** Keep-alive window (ms) for muted broadcast reuse across human tabletop turns. */
  readonly holdAliveMs?: number;
  /** Brief backoff (ms) before retrying a fast transient disconnect once. */
  readonly retryDelayMs?: number;
  /** Cooldown (ms) throttling automatic background re-warm after degradation. */
  readonly rewarmCooldownMs?: number;
  readonly now?: () => number;
}

const DEALING_SEAT_SPEECH_DELAY_MS = 250;
const DEFAULT_BROADCAST_HOLD_ALIVE_MS = 90_000;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 150;
const DEFAULT_BACKGROUND_REWARM_COOLDOWN_MS = 5_000;

const HARD_NON_RETRYABLE_REASONS = new Set([
  "voice_closed",
  "voice_unavailable",
  "empty_speech",
  "voice_provider_unconfigured",
  "microphone_permission_required",
  "ai_proactive_disabled",
  "ai_capability_unavailable",
  "quiet_hours_suppressed",
  "duplicate_notice_id",
  "speech_cancelled",
  "session_inactive",
  "session_stopped",
  "runtime_closed",
  "queue_overflow",
  "barge_in",
  "preempted",
]);

function isTimeoutReason(reason: string): boolean {
  return (
    reason.includes("ETIMEDOUT") ||
    reason.includes("not ready within") ||
    reason.includes("did not respond within") ||
    reason.includes("response.timeout") ||
    reason.includes("playback_timeout")
  );
}

function isHardNonRecoverableReason(reason: string): boolean {
  return (
    HARD_NON_RETRYABLE_REASONS.has(reason) ||
    reason.includes("@looi:configureVoiceKey") ||
    reason.includes("@looi:runtimeAllowMicrophoneAccess") ||
    reason.includes("@looi:runtimeMicrophoneAccessUnavailable") ||
    reason.includes("@looi:runtimeMicrophoneRequestCancelled") ||
    reason.includes("Invalid API key") ||
    reason.includes("invalid_api_key") ||
    reason.includes("authentication_error") ||
    /(?:\b(?:401|403)\b|status(?:Code)?=(?:401|403)\b|code=(?:401|403)\b)/i.test(reason)
  );
}

/**
 * Timeouts have already waited a full deadline window; retrying synchronously would
 * double the stall (e.g. 16s-30s) and freeze tabletop pacing. Instead we degrade
 * immediately to subtitles and trigger a non-blocking background re-warm.
 */
function isNonRetryableReason(reason: string): boolean {
  return isHardNonRecoverableReason(reason) || isTimeoutReason(reason);
}

function parseVoiceStageMarker(reason: string): { stage?: string; detail?: string } | null {
  const marker = "@looi:runtimeVoiceStageFailed|";
  const idx = reason.indexOf(marker);
  if (idx < 0) return null;
  try {
    const parsed = JSON.parse(reason.slice(idx + marker.length)) as {
      stage?: unknown;
      detail?: unknown;
    };
    return {
      stage: typeof parsed.stage === "string" && parsed.stage.trim() ? parsed.stage.trim() : undefined,
      detail: typeof parsed.detail === "string" && parsed.detail.trim() ? parsed.detail.trim() : undefined,
    };
  } catch {
    return null;
  }
}

function buildSpeechFailure(
  reason: string,
  defaultCode: string,
  rawError?: unknown,
): PluginFailure {
  const parsed = parseVoiceStageMarker(reason);
  const rawStage =
    rawError && typeof rawError === "object" && "stage" in rawError && typeof rawError.stage === "string"
      ? rawError.stage.trim()
      : parsed?.stage;
  const rawCode =
    rawError && typeof rawError === "object" && "code" in rawError &&
    (typeof rawError.code === "string" || typeof rawError.code === "number")
      ? rawError.code
      : undefined;
  return {
    stage: rawStage ? `judge_speech:${rawStage}` : "judge_speech",
    code: rawCode ?? defaultCode,
    reason,
  };
}

/**
 * Serializes tabletop referee announcements onto a single voice barrier using
 * muted broadcast isolation, long keep-alive reuse, fast transient retry without
 * double-timeout stalls, non-blocking background re-warm, subtitle retention, and replay.
 */
export class JudgeSpeechCoordinator {
  private epoch = new AbortController();
  private pendingDealingSpeech: AbortController | null = null;
  private speakBarrier: Promise<void> = Promise.resolve();
  private speaking = false;
  private mutedByHost = false;
  private lastSpokenText: string | null = null;
  private lastContextNote: string;
  private lastInterruptedReason: string | null = null;
  private degradedToSubtitles = false;
  private connectionState: NonNullable<WerewolfJudgeVoiceStatus["connectionState"]> = "idle";
  private warmPromise: Promise<void> | null = null;
  private lastBackgroundRewarmAt = -Infinity;

  constructor(private readonly options: JudgeSpeechCoordinatorOptions) {
    this.lastContextNote = this.defaultContextNote();
  }

  private currentLocale(): WerewolfLocale {
    return this.options.getLocale?.() ?? DEFAULT_WEREWOLF_LOCALE;
  }

  private defaultContextNote(): string {
    return `[${this.options.pluginId}] ${msgRuntimeText(this.currentLocale(), "judge_context_note").replace(/^\[werewolf-judge\]\s*/, "")}`;
  }

  private get holdAliveMs(): number {
    return Math.max(1_000, this.options.holdAliveMs ?? DEFAULT_BROADCAST_HOLD_ALIVE_MS);
  }

  private get retryDelayMs(): number {
    return Math.max(0, this.options.retryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS);
  }

  private get rewarmCooldownMs(): number {
    return Math.max(0, this.options.rewarmCooldownMs ?? DEFAULT_BACKGROUND_REWARM_COOLDOWN_MS);
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  status(): WerewolfJudgeVoiceStatus {
    return {
      speaking: this.speaking,
      mutedByHost: this.mutedByHost,
      lastSpokenText: this.lastSpokenText,
      lastInterruptedReason: this.lastInterruptedReason,
      degradedToSubtitles: this.degradedToSubtitles,
      connectionState: this.connectionState,
    };
  }

  isMutedByHost(): boolean {
    return this.mutedByHost;
  }

  restoreMutedByHost(muted: boolean): void {
    this.mutedByHost = muted;
  }

  setMutedByHost(muted: boolean): void {
    if (this.mutedByHost === muted) return;
    this.mutedByHost = muted;
    if (muted) {
      this.bumpEpoch();
      this.degradedToSubtitles = false;
      this.lastInterruptedReason = null;
      this.connectionState = "idle";
    }
    this.options.onStatusChange();
  }

  waitForSpeech(): Promise<void> {
    return this.speakBarrier;
  }

  async finishDealingPrompt(): Promise<void> {
    if (this.speaking) await this.speakBarrier;
    else this.cancelDealingSpeech();
  }

  cancelDealingSpeech(): void {
    this.pendingDealingSpeech?.abort();
    this.pendingDealingSpeech = null;
  }

  bumpEpoch(): void {
    this.epoch.abort();
    this.epoch = new AbortController();
    this.cancelDealingSpeech();
    this.warmPromise = null;
    this.speaking = false;
  }

  /** Called when the host releases the broadcast connection (e.g. backgrounding or leaving stage). */
  markReleased(): void {
    this.bumpEpoch();
    this.warmPromise = null;
    this.connectionState = "idle";
  }

  resetForIdle(): void {
    this.bumpEpoch();
    this.warmPromise = null;
    this.mutedByHost = false;
    this.lastSpokenText = null;
    this.lastInterruptedReason = null;
    this.degradedToSubtitles = false;
    this.connectionState = "idle";
    this.lastBackgroundRewarmAt = -Infinity;
    this.lastContextNote = this.defaultContextNote();
  }

  seedSubtitle(text: string): void {
    const clean = text.trim();
    if (clean) {
      this.lastSpokenText = clean;
    }
  }

  syncOnLocaleChange(text: string): void {
    const clean = text.trim();
    this.lastSpokenText = clean || null;
    this.lastContextNote = this.defaultContextNote();
    this.lastInterruptedReason = null;
  }

  /**
   * Pre-warms or extends the cloud broadcast session without blocking gameplay.
   * Coalesces concurrent calls and automatically clears degraded status on recovery.
   */
  async warmConnection(options?: {
    readonly force?: boolean;
    readonly reportError?: boolean;
  }): Promise<void> {
    if (this.mutedByHost || this.options.isPaused() || !this.options.ai?.prepareBroadcast) {
      return;
    }
    if (this.warmPromise) {
      return this.warmPromise;
    }
    const force = options?.force === true;
    const wasReady = this.connectionState === "ready";
    const now = this.nowMs();
    // Only throttle non-forced recovery attempts when not already ready; keep-alive
    // touches on a ready connection must never consume the post-failure re-warm budget.
    if (!wasReady && !force && now - this.lastBackgroundRewarmAt < this.rewarmCooldownMs) {
      return;
    }
    if (!wasReady && !force) {
      this.lastBackgroundRewarmAt = now;
    }

    if (!wasReady && !this.speaking) {
      this.connectionState = "connecting";
      this.options.onStatusChange();
    }

    const myEpoch = this.epoch;
    const run = (async () => {
      try {
        const prepared = await this.options.ai!.prepareBroadcast!({ holdAliveMs: this.holdAliveMs });
        if (myEpoch !== this.epoch || this.mutedByHost || this.options.isPaused()) return;
        if (prepared === false) {
          if (this.connectionState === "connecting") {
            this.connectionState = this.degradedToSubtitles ? "degraded" : "idle";
            this.options.onStatusChange();
          }
          return;
        }
        this.connectionState = "ready";
        this.lastBackgroundRewarmAt = -Infinity;
        if (this.degradedToSubtitles) {
          this.degradedToSubtitles = false;
          this.lastInterruptedReason = null;
        }
        this.options.onStatusChange();
      } catch (error) {
        if (myEpoch !== this.epoch) return;
        if (this.connectionState === "connecting") {
          this.connectionState = this.degradedToSubtitles ? "degraded" : "idle";
          this.options.onStatusChange();
        }
        const errCode =
          error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (options?.reportError && errCode !== "ERR_BROADCAST_ABORTED") {
          const reason = error instanceof Error && error.message ? error.message : String(error);
          this.options.onSpeechFailure?.(
            buildSpeechFailure(reason, "ERR_JUDGE_VOICE_PREPARE", error),
          );
        }
      }
    })();

    const wrapped = run.finally(() => {
      if (this.warmPromise === wrapped) {
        this.warmPromise = null;
      }
    });
    this.warmPromise = wrapped;
    return wrapped;
  }

  private scheduleBackgroundRewarm(reason: string): void {
    if (
      this.mutedByHost ||
      this.options.isPaused() ||
      !this.options.ai?.prepareBroadcast ||
      isHardNonRecoverableReason(reason)
    ) {
      return;
    }
    // Clear any stale pre-failure warm promise so degradation always schedules a fresh recovery attempt.
    this.warmPromise = null;
    void this.warmConnection({ force: false, reportError: false });
  }

  async speakSequential(options: {
    readonly text: string;
    readonly contextNote?: string;
    readonly dealing?: "seat" | "phase";
    readonly clearDegradedOnStart?: boolean;
  }): Promise<void> {
    const clean = options.text.trim();
    if (!clean) return;
    if (options.dealing) this.cancelDealingSpeech();

    this.lastSpokenText = clean;
    if (options.contextNote) {
      this.lastContextNote = options.contextNote;
    }

    if (this.mutedByHost) {
      this.degradedToSubtitles = false;
      this.lastInterruptedReason = null;
      this.connectionState = "idle";
      this.options.onStatusChange();
      return;
    }

    if (!this.options.ai) {
      this.degradedToSubtitles = true;
      this.lastInterruptedReason = "ai_capability_unavailable";
      this.connectionState = "degraded";
      this.options.onStatusChange();
      return;
    }

    const dealingSpeech = options.dealing ? new AbortController() : null;
    if (dealingSpeech) this.pendingDealingSpeech = dealingSpeech;
    const queueSignal = dealingSpeech?.signal ?? this.epoch.signal;
    const ready = options.dealing === "seat"
      ? this.options.sleep(DEALING_SEAT_SPEECH_DELAY_MS, queueSignal)
      : undefined;
    const myEpoch = this.epoch;
    const contextNote = options.contextNote ?? this.lastContextNote;

    const task = this.speakBarrier.then(async () => {
      if (ready) await ready;
      if (queueSignal.aborted || myEpoch.signal.aborted || this.mutedByHost || this.options.isPaused()) {
        return;
      }
      if (dealingSpeech && this.pendingDealingSpeech === dealingSpeech) {
        this.pendingDealingSpeech = null;
      }

      const activeSignal = myEpoch.signal;
      const stale = () => activeSignal.aborted;
      this.speaking = true;
      if (options.clearDegradedOnStart) {
        this.degradedToSubtitles = false;
      }
      this.lastInterruptedReason = null;
      if (this.connectionState !== "ready") {
        this.connectionState = "connecting";
      }
      this.options.onStatusChange();

      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (stale() || this.mutedByHost || this.options.isPaused()) {
            return;
          }

          let receipt: { readonly completed: boolean; readonly interruptedReason?: string };
          try {
            receipt = await this.options.ai!.speak({
              spokenText: clean,
              contextNote,
              delivery: "when_idle",
              capturePolicy: "muted_broadcast",
              verbatim: true,
              holdAliveMs: this.holdAliveMs,
              signal: activeSignal,
            });
          } catch (error) {
            if (stale()) return;
            const reason = error instanceof Error && error.message ? error.message : String(error);
            if (attempt === 0 && !isNonRetryableReason(reason)) {
              await this.options.sleep(this.retryDelayMs, activeSignal);
              continue;
            }
            if (myEpoch === this.epoch) {
              this.degradedToSubtitles = true;
              this.lastInterruptedReason = reason;
              this.connectionState = "degraded";
              this.options.onSpeechFailure?.(
                buildSpeechFailure(reason, "ERR_JUDGE_SPEECH_FAILED", error),
              );
              this.scheduleBackgroundRewarm(reason);
            }
            return;
          }

          if (stale()) {
            return;
          }
          if (receipt.completed) {
            this.degradedToSubtitles = false;
            this.lastInterruptedReason = null;
            this.connectionState = "ready";
            this.lastBackgroundRewarmAt = -Infinity;
            return;
          }

          const reason = receipt.interruptedReason?.trim() || "speak_interrupted";
          const canRetry =
            attempt === 0 &&
            !isNonRetryableReason(reason) &&
            !this.mutedByHost &&
            !this.options.isPaused();
          if (canRetry) {
            await this.options.sleep(this.retryDelayMs, activeSignal);
            continue;
          }

          this.degradedToSubtitles = true;
          this.lastInterruptedReason = reason;
          this.connectionState = "degraded";
          this.options.onSpeechFailure?.(
            buildSpeechFailure(reason, "ERR_JUDGE_SPEECH_INTERRUPTED"),
          );
          this.scheduleBackgroundRewarm(reason);
          return;
        }
      } finally {
        if (myEpoch === this.epoch) {
          this.speaking = false;
          if (this.connectionState === "connecting" && !this.warmPromise) {
            this.connectionState = this.degradedToSubtitles ? "degraded" : "idle";
          }
        }
        this.options.onStatusChange();
      }
    });

    this.speakBarrier = task.catch(() => {}).finally(() => {
      if (dealingSpeech && this.pendingDealingSpeech === dealingSpeech) this.pendingDealingSpeech = null;
    });
    await this.speakBarrier;
  }

  async replayLast(inDealing: boolean): Promise<void> {
    const locale = this.currentLocale();
    if (!this.lastSpokenText) {
      throw new WerewolfRuleError(
        "replay_last_speech",
        "ERR_NO_JUDGE_SPEECH",
        msgRuntimeText(locale, "no_judge_speech"),
      );
    }
    if (this.mutedByHost) {
      throw new WerewolfRuleError(
        "replay_last_speech",
        "ERR_JUDGE_VOICE_MUTED",
        msgRuntimeText(locale, "judge_voice_muted"),
      );
    }
    this.bumpEpoch();
    await this.speakSequential({
      text: this.lastSpokenText,
      contextNote: this.lastContextNote,
      dealing: inDealing ? "phase" : undefined,
      clearDegradedOnStart: true,
    });
  }
}

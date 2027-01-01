import { describeTool } from "@super-looi/runtime/agent/tool-inventory";
import { randomUUID } from "node:crypto";
import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import type { Observation, TraceContext, VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import {
  CascadedSessionTraceTracker,
  describeCascadedTurnFailure,
  emitCascadedSessionFailure,
  settleTurnTraces,
  transcribeUtteranceWithTrace,
} from "./trace.js";
import type { PluginTurnContextBlock, PluginVoiceTool } from "../../plugins/contracts.js";
import { VoiceAudioPipeline } from "../audio-pipeline.js";
import type { CascadedVoiceConfig } from "../credentials.js";
import { isTurnScopedVoiceStage, nativeAudioFailure } from "../failure.js";
import type { VoiceSession, VoiceSessionStatePatch } from "../session.js";
import type { VoiceToolDefinition } from "../tools/definitions.js";
import type { CascadedAudioEvent, FastPathAudioEvent, VoiceProactiveNotice } from "../types.js";
import { AsrBackend, CascadedStageError, isAbortError } from "./asr.js";
import { BargeInController } from "./barge-in.js";
import { prewarmCascadedLlm } from "./llm-turn.js";
import { formatTruncatedTurnNote } from "./playback-ledger.js";
import { PreemptiveTurnManager } from "./preemptive.js";
import { TtsBackend } from "./tts.js";
import {
  buildCascadedToolDefinitions, clearTurnThinkingCue,
  executeLlmBackedTurn, executeVerbatimTurn,
  launchSpeculativeUserTurn, resolveSpeculativeUserTurn,
  type ActiveTurnState, type CascadedVoiceSessionOptions, type TurnExecutionHost,
} from "./turn-runner.js";

export type { CascadedVoiceSessionOptions };

const TICK_INTERVAL_MS = 20;
const FAST_TICK_INTERVAL_MS = 4;
const IDLE_SLEEP_MS = 12_000;
const MAX_TASK_KEEP_ALIVE_MS = 60_000;
const MAX_NOTICE_QUEUE = 8;
const USER_SPEAKING_WATCHDOG_MS = 25_000;
const MAX_DRAIN_WAIT_MS = 25_000;
const NOTICE_DRAIN_RETRY_MS = 250;

/** Owns the full lifecycle, two-stage barge-in, ASR->LLM->TTS pipelining, and truncation writeback for cascaded voice. */
export class CascadedVoiceSession implements VoiceSession {
  private readonly audioPipeline = new VoiceAudioPipeline();
  private readonly asr: AsrBackend;
  private readonly tts: TtsBackend;
  private readonly bargeIn: BargeInController;
  private readonly preemptive = new PreemptiveTurnManager();
  private readonly sessionId: string;
  private readonly connectionId: string;
  private readonly purpose: "conversation" | "preview";
  private readonly previousHomeChoices: string;
  private readonly noticeQueue: VoiceProactiveNotice[] = [];
  private readonly seenNoticeIds = new Set<string>();
  private readonly resolvedNoticeCallbacks = new WeakSet<VoiceProactiveNotice>();
  private readonly conversationHistory: VoiceConversationMessage[];
  private readonly sessionMessages: VoiceConversationMessage[] = [];
  private config: CascadedVoiceConfig;
  private toolDefinitions: VoiceToolDefinition[];
  private conversationLanguage: ConversationLanguage;
  private continuingLanguage = false;
  private contextNote: string;
  private pluginContextNote: string;
  private truncatedTurnNote = "";
  private phase: "connecting" | "listening" | "speaking" = "connecting";
  private turnActivity: "waiting_user" | "user_speaking" | "awaiting_reply" = "waiting_user";
  private muted = false;
  private transcript = "";
  private userTranscript = "";
  private toolsRunning = 0;
  private silenceSince = 0;
  private idleHoldUntilMs = 0;
  private turnSeq = 0;
  private utteranceSeq = 0;
  private utteranceReceiver?: ((text: string) => boolean) | null;
  private transcriptionQueue: Promise<void> = Promise.resolve();
  private activeAsrController?: AbortController;
  private activeAsrUtteranceId?: string;
  private activeTurn?: ActiveTurnState;
  private readonly handledFastPathUtteranceIds = new Set<string>();
  private readonly claimedPanelTurns = new Set<string>();
  private readonly fastPathEnrichByUtteranceId = new Map<string, readonly PluginTurnContextBlock[]>();
  private readonly pendingNativeHitByUtteranceId = new Map<string, Promise<void>>();
  private pendingFastPathEnrichBlocks: readonly PluginTurnContextBlock[] = [];
  private readonly traceTracker = new CascadedSessionTraceTracker();
  private tickTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private userSpeakingTimer?: ReturnType<typeof setTimeout>;
  private drainStartedAt = 0;
  private disposed = false;

  constructor(private readonly options: CascadedVoiceSessionOptions) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.connectionId = options.connectionId ?? this.sessionId;
    this.purpose = options.purpose ?? "conversation";
    this.muted = Boolean(options.initialMuted);
    this.conversationLanguage = options.initialLanguage;
    this.contextNote = (options.initialContextNote ?? "").trim();
    this.pluginContextNote = (options.initialPluginContext ?? "").trim();
    this.conversationHistory = [...(options.history ?? [])];
    this.config = options.voiceIdOverride !== undefined ? { ...options.config, ttsVoiceId: options.voiceIdOverride } : options.config;
    const homeChoices = options.home?.references.lastPresented();
    this.previousHomeChoices = homeChoices?.length ? `重连前最后一组家居候选数据，按当时的返回顺序排列。用户继续选择时可参考这些引用，后续工具返回的候选优先。\n${JSON.stringify(homeChoices)}` : "";
    this.asr = new AsrBackend({ audio: options.audio, config: () => this.config, fetch: options.fetch, redactSecrets: options.redactSecrets });
    this.tts = new TtsBackend({ audio: options.audio, vault: options.vault, credentials: options.credentials, config: () => this.config, localTts: options.localTts, fetch: options.fetch, redactSecrets: options.redactSecrets });
    this.bargeIn = new BargeInController({
      audio: options.audio, isDisposed: () => this.disposed,
      onFastInterrupt: (reason) => {
        const wasAudible = this.isAudiblePlaybackActive();
        void this.options.stopVoiceMotion?.().catch(() => {});
        this.abortActiveTurn(reason, { flushTruncation: true });
        this.phase = "listening";
        this.turnActivity = "user_speaking";
        this.startUserSpeakingWatchdog();
        this.options.onUserSpeechStarted?.({ interruptedSpeaking: wasAudible });
        this.publish({ phase: "listening", transcript: this.transcript });
      },
      onSystemBargeStop: () => {
        const wasAudible = this.isAudiblePlaybackActive();
        this.tts.stopSystemTts();
        this.abortActiveTurn("barge_in_system_stop", { flushTruncation: true });
        this.phase = "listening";
        this.turnActivity = "user_speaking";
        this.startUserSpeakingWatchdog();
        this.options.onUserSpeechStarted?.({ interruptedSpeaking: wasAudible });
        this.publish({ phase: "listening" });
      },
      onDuckError: (error) => this.failWithCause("audio.duck", error),
    });
    this.toolDefinitions = buildCascadedToolDefinitions(
      options,
      this.sessionId,
      this.config,
      options.pluginVoiceTools,
      (callId) => this.traceTracker.getToolContext(callId),
      {
        turnId: () => this.activeTurn?.turnId ?? `u_${this.utteranceSeq}`,
        claimTurn: (key) => this.claimPanelTurn(key),
        locale: () => this.conversationLanguage,
      },
    );
    if (options.initialTurnWaterfallNote?.trim()) {
      this.pendingFastPathEnrichBlocks = [
        {
          pluginId: "intent-router",
          priority: 1500,
          text: options.initialTurnWaterfallNote.trim(),
        },
      ];
    }
  }

  private claimPanelTurn(turnKey: string): boolean {
    if (this.claimedPanelTurns.has(turnKey)) return false;
    this.claimedPanelTurns.add(turnKey);
    while (this.claimedPanelTurns.size > 64) {
      const oldest = this.claimedPanelTurns.values().next().value;
      if (oldest !== undefined) this.claimedPanelTurns.delete(oldest);
    }
    return true;
  }

  registeredTools() { return this.toolDefinitions.map((tool) => describeTool(tool.schema)); }
  get isDisposed(): boolean { return this.disposed; }
  get sessionPurpose(): "conversation" | "preview" { return this.purpose; }
  get isMuted(): boolean { return this.muted; }
  get asrBackend(): AsrBackend { return this.asr; }

  private turnHost(): TurnExecutionHost {
    return {
      purpose: this.purpose, audio: this.options.audio, audioPipeline: this.audioPipeline, tts: this.tts,
      vault: this.options.vault, llmModelManager: this.options.llmModelManager, tracer: this.options.tracer,
      getSessionTraceContext: () => this.traceTracker.context(),
      setToolTraceContext: (callId, ctx) => this.traceTracker.setToolContext(callId, ctx),
      getConfig: () => this.config, getLanguage: () => this.conversationLanguage, getContinuingLanguage: () => this.continuingLanguage,
      setLanguage: (lang, continuing) => { this.conversationLanguage = lang; this.continuingLanguage = continuing; },
      getHistory: () => this.conversationHistory, getTools: () => this.toolDefinitions,
      getAmbientContext: () => this.options.ambientContext?.() ?? "",
      previousHomeChoices: this.previousHomeChoices,
      getPluginContextNote: () => this.pluginContextNote,
      getContextNote: () => (this.options.getContextNote?.() ?? this.contextNote).trim(),
      peekTruncatedTurnNote: () => this.truncatedTurnNote,
      takeTruncatedTurnNote: () => { const note = this.truncatedTurnNote; this.truncatedTurnNote = ""; return note; },
      evaluateVoiceUserTurn: this.options.evaluateVoiceUserTurn, assembleVoiceTurn: this.options.assembleVoiceTurn,
      intentRouter: this.options.intentRouter,
      getAudioGeneration: this.options.getAudioGeneration,
      markUtteranceHandled: (utteranceId) => this.markFastPathUtteranceHandled(utteranceId),
      redactSecrets: this.options.redactSecrets,
      isDisposed: () => this.disposed, getActiveTurn: () => this.activeTurn, setActiveTurn: (turn) => { this.activeTurn = turn; },
      nextTurnIds: (prefix) => ({ turnId: `turn_${++this.turnSeq}`, responseId: `resp_${prefix}_${this.turnSeq}` }),
      setPhaseSpeaking: () => { if (this.phase !== "speaking") { this.phase = "speaking"; this.publish({ phase: "speaking", error: "" }); } },
      publish: (patch) => this.publish(patch), setTranscript: (text) => { this.transcript = text; },
      appendTranscriptDelta: (delta) => (this.transcript += delta),
      onToolStart: () => { this.toolsRunning++; }, onToolEnd: () => { this.toolsRunning = Math.max(0, this.toolsRunning - 1); },
      onInterruptOverflow: () => { this.interrupt("manual"); this.publish({ error: "@looi:runtimePlaybackStoppedBecauseTheReplyWasTooLong" }); },
      onGuardSkipped: (reply) => {
        if (reply) this.enqueueNotice({ id: `guard_${randomUUID()}`, spokenText: reply, delivery: "interrupt", verbatim: true });
        else { this.turnActivity = "waiting_user"; this.silenceSince = Date.now(); this.resumeWaiting(); }
      },
      onTurnDrainedReady: () => { if (this.phase !== "speaking") this.finishActiveTurnPlayback(); },
      flushAudioOutput: () => {
        if (!this.disposed && this.audioPipeline.hasPendingOutputFrames) {
          if (typeof this.options.audio.pollCascadedTick === "function") {
            const polled = this.pollCascadedTickStep();
            if (polled && !this.disposed) {
              for (const evt of polled.events) this.handleCascadedEvent(evt);
            }
          } else {
            this.stepAudioPipeline();
          }
        }
      },
      resolvePreemptiveTurn: (text, ctx) => resolveSpeculativeUserTurn(this.turnHost(), this.preemptive, text, ctx),
      cancelPreemptiveTurn: () => this.preemptive.cancel(),
      resolveNotice: (notice, result) => this.resolveNotice(notice, result),
      failWithCause: (stage, error) => this.failWithCause(stage, error),
    };
  }

  async open(): Promise<void> {
    if (this.disposed) return;
    this.traceTracker.openSession(this.options.tracer, this.sessionId, this.purpose, this.config);
    this.publish({ phase: "connecting", error: "", transcript: "", ...(this.purpose === "conversation" ? { userTranscript: "" } : {}), purpose: this.purpose, activeVoiceId: this.config.ttsVoiceId });
    const audio = this.options.audio;
    try {
      const status = audio.status();
      if (status.errorCode) throw nativeAudioFailure(status);
      if (this.purpose === "preview") {
        if (status.state !== "running") audio.start(false);
      } else {
        audio.setCascadedConfig?.(this.nativeCascadedConfigJson());
        audio.setCaptureMode("cascaded");
        audio.setMuted(this.muted);
      }
      const after = audio.status();
      if (after.errorCode) throw nativeAudioFailure(after);
      if (this.purpose === "conversation") {
        this.options.onWakeCaptureReady?.();
      }
    } catch (error) {
      const status = audio.status();
      this.failWithCause("audio.start", status.errorCode ? nativeAudioFailure(status) : error);
      return;
    }
    if (this.disposed) return;
    if (this.purpose === "preview") {
      const sample = this.options.previewText?.trim() || (this.conversationLanguage === "en-US" ? "Hi, I am LOOI. Let's start chatting." : "你好，我是 LOOI。我们可以开始聊天了。");
      this.tick();
      void executeVerbatimTurn(this.turnHost(), sample);
      return;
    }
    this.phase = "listening";
    this.turnActivity = "waiting_user";
    this.silenceSince = Date.now();
    this.asr.prewarmLocal();
    void prewarmCascadedLlm({
      vault: this.options.vault,
      llmOverride: this.config.llmOverride,
      llmModelManager: this.options.llmModelManager,
    });
    this.publish({ phase: "listening", muted: this.muted, purpose: "conversation", activeVoiceId: this.config.ttsVoiceId });
    this.flushNoticeIfIdle();
    if (!this.activeTurn) this.startIdleTimer();
    this.tick();
  }

  dispose(
    _mode: "graceful" | "immediate",
    reason = "session_disposed",
    _failure?: import("@super-looi/runtime/proactive").ProactiveFailure,
  ): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeAsrController?.abort(); this.activeAsrController = undefined;
    if (this.activeAsrUtteranceId) {
      this.options.audio.cancelLocalAsr?.(this.activeAsrUtteranceId);
      this.activeAsrUtteranceId = undefined;
    }
    this.preemptive.cancel();
    this.bargeIn.clear(false);
    this.abortActiveTurn(reason, { flushTruncation: false });
    for (const queued of this.noticeQueue.splice(0)) this.resolveNotice(queued, { completed: false, interruptedReason: reason });
    this.seenNoticeIds.clear();
    if (this.tickTimer) clearTimeout(this.tickTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.userSpeakingTimer) clearTimeout(this.userSpeakingTimer);
    this.tickTimer = undefined; this.idleTimer = undefined; this.userSpeakingTimer = undefined;
    this.drainStartedAt = 0;
    this.audioPipeline.clearCapture(); this.audioPipeline.clearOutput(this.options.audio);
    this.options.onAudioLevel?.(0);
    this.traceTracker.endSession(this.sessionMessages, reason);
  }

  mute(value: boolean): void {
    if (this.disposed) return;
    this.muted = value;
    if (!value) this.idleHoldUntilMs = 0;
    else {
      this.preemptive.cancel();
      this.bargeIn.clear(true);
      this.clearUserSpeakingWatchdog();
    }
    this.options.audio.setMuted(value);
    this.audioPipeline.clearCapture();
    this.publish({ muted: value });
    if (value && this.turnActivity === "user_speaking" && !this.activeTurn && this.toolsRunning === 0) {
      this.silenceSince = Date.now();
      this.resumeWaiting();
    }
  }

  applyInterrupt(trigger: "manual" | "server_vad" = "manual"): void {
    this.interrupt(trigger);
  }

  interrupt(trigger: "manual" | "server_vad" = "manual"): void {
    if (this.disposed || (this.phase !== "listening" && this.phase !== "speaking" && !this.activeTurn && !this.activeAsrController)) return;
    this.bargeIn.clear(true);
    this.clearUserSpeakingWatchdog();
    this.activeAsrController?.abort();
    this.activeAsrController = undefined;
    if (this.activeAsrUtteranceId) {
      this.options.audio.cancelLocalAsr?.(this.activeAsrUtteranceId);
      this.activeAsrUtteranceId = undefined;
    }
    if (trigger === "server_vad" && this.options.stopVoiceMotion) void this.options.stopVoiceMotion().catch(() => {});
    else void this.options.controlBody?.("stop").catch(() => {});
    this.abortActiveTurn(trigger, { flushTruncation: true });
    if (this.phase === "speaking") { this.phase = "listening"; this.publish({ phase: "listening", transcript: this.transcript }); }
    this.turnActivity = "waiting_user";
    this.silenceSince = Date.now();
    this.resumeWaiting();
  }

  enqueueNotice(notice: VoiceProactiveNotice): void {
    if (this.disposed || !notice.spokenText.trim()) {
      this.resolveNotice(notice, { completed: false, interruptedReason: this.disposed ? "session_disposed" : "empty_speech" });
      return;
    }
    if (this.seenNoticeIds.has(notice.id)) { this.resolveNotice(notice, { completed: false, interruptedReason: "duplicate_notice_id" }); return; }
    if (notice.respectQuietHours && this.options.isQuietHoursNow?.()) {
      if (notice.contextNote) this.updateContextNote(notice.contextNote, true);
      if (this.phase !== "speaking" && !this.activeTurn) { this.audioPipeline.clearOutput(this.options.audio); this.options.onAudioLevel?.(0); }
      this.resolveNotice(notice, { completed: false, interruptedReason: "quiet_hours_suppressed" });
      return;
    }
    if (this.seenNoticeIds.size >= 128) { const oldest = this.seenNoticeIds.values().next().value; if (oldest !== undefined) this.seenNoticeIds.delete(oldest); }
    this.seenNoticeIds.add(notice.id);
    if (this.noticeQueue.length >= MAX_NOTICE_QUEUE) this.resolveNotice(this.noticeQueue.shift(), { completed: false, interruptedReason: "queue_overflow" });
    if (notice.delivery === "interrupt") {
      this.noticeQueue.unshift(notice);
      if (this.isPlaybackActive() || this.activeTurn) {
        this.bargeIn.clear(true); this.abortActiveTurn("manual", { flushTruncation: true });
        if (this.phase === "speaking") { this.phase = "listening"; this.publish({ phase: "listening" }); }
      }
      if (this.turnActivity !== "user_speaking" && this.toolsRunning === 0) { this.turnActivity = "waiting_user"; this.flushNoticeIfIdle(); }
      return;
    }
    this.noticeQueue.push(notice);
    this.flushNoticeIfIdle();
  }

  cancelNotice(notice: VoiceProactiveNotice): void {
    const idx = this.noticeQueue.indexOf(notice);
    if (idx >= 0) {
      this.noticeQueue.splice(idx, 1); this.resolveNotice(notice, { completed: false, interruptedReason: "speech_cancelled" }); return;
    }
    if (this.activeTurn?.notice === notice) {
      this.bargeIn.clear(true);
      this.abortActiveTurn("speech_cancelled", { flushTruncation: true });
      if (this.phase === "speaking") { this.phase = "listening"; this.publish({ phase: "listening" }); }
      if (this.turnActivity !== "user_speaking" && this.toolsRunning === 0) {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
    }
  }

  takePendingNotices(): VoiceProactiveNotice[] { return this.noticeQueue.splice(0); }
  updateContextNote(note: string, _syncImmediately?: boolean): void { if (!this.disposed) this.contextNote = note.trim(); }
  updatePluginContext(note: string, _syncImmediately?: boolean): void { if (!this.disposed) this.pluginContextNote = note.trim(); }
  updatePluginVoiceTools(pluginTools: readonly PluginVoiceTool[], _syncImmediately?: boolean): void {
    if (!this.disposed && this.purpose !== "preview") {
      this.preemptive.cancel();
      this.toolDefinitions = buildCascadedToolDefinitions(
        this.options,
        this.sessionId,
        this.config,
        pluginTools,
        (callId) => this.traceTracker.getToolContext(callId),
        {
          turnId: () => this.activeTurn?.turnId ?? `u_${this.utteranceSeq}`,
          claimTurn: (key) => this.claimPanelTurn(key),
          locale: () => this.conversationLanguage,
        },
      );
    }
  }
  updateCascadedConfig(next: CascadedVoiceConfig): void {
    if (this.disposed) return;
    this.preemptive.cancel();
    this.config = next; this.traceTracker.registerSecrets(this.options.tracer, next);
    if (this.purpose === "conversation") { this.options.audio.setCascadedConfig?.(this.nativeCascadedConfigJson()); this.publish({ activeVoiceId: next.ttsVoiceId }); }
  }
  private nativeCascadedConfigJson(): string {
    const modelsDir = this.options.cascadedModelsDir;
    return JSON.stringify({ asrMode: this.config.asrMode, pausePreset: this.config.pausePreset, streamingEnabled: this.config.streamingSubtitleEnabled, ...(modelsDir ? { senseVoiceDir: `${modelsDir}/${this.config.localAsrModel}`, zipformerDir: `${modelsDir}/zipformer` } : {}) });
  }
  holdIdleFor(durationMs: number): void {
    if (this.disposed || durationMs <= 0) return;
    this.idleHoldUntilMs = Math.max(this.idleHoldUntilMs, Date.now() + durationMs);
    if (this.idleTimer) this.startIdleTimer();
  }

  private stepAudioPipeline(preFetched?: { state: string; error: string; errorCode?: string; queuedPlaybackMs: number }): boolean | undefined {
    try {
      const status = preFetched ?? this.options.audio.status();
      if (status.state !== "running") throw nativeAudioFailure(this.options.audio.status());
      const { peakLevel, drained, completedChunks } = this.audioPipeline.step(
        this.options.audio,
        this.purpose === "preview" ? true : this.muted,
        { queuedPlaybackMs: status.queuedPlaybackMs, skipCapture: true },
      );
      this.options.onAudioLevel?.(peakLevel);
      if (completedChunks.length > 0) this.activeTurn?.ledger.markCompleted(completedChunks);
      return drained;
    } catch (error) {
      const status = this.options.audio.status();
      const detail = error instanceof Error ? error.message : String(error);
      this.failWithCause("audio.pipeline", status.errorCode && status.error && detail.includes(status.error) ? nativeAudioFailure(status) : error);
      return undefined;
    }
  }

  private pollCascadedTickStep(): { drained: boolean; events: CascadedAudioEvent[] } | undefined {
    if (typeof this.options.audio.pollCascadedTick === "function") {
      try {
        const snap = this.options.audio.pollCascadedTick();
        const drained = this.stepAudioPipeline(snap);
        if (drained === undefined || this.disposed) return undefined;
        return { drained, events: snap.events };
      } catch (error) {
        const status = this.options.audio.status();
        const detail = error instanceof Error ? error.message : String(error);
        this.failWithCause("audio.pipeline", status.errorCode && status.error && detail.includes(status.error) ? nativeAudioFailure(status) : error);
        return undefined;
      }
    }
    const drained = this.stepAudioPipeline();
    if (drained === undefined || this.disposed) return undefined;
    return { drained, events: this.options.audio.drainCascadedEvents?.() ?? [] };
  }

  private tick(): void {
    if (this.disposed) return;
    if (this.purpose === "conversation" && this.options.audio.drainFastpathEvents) {
      const fpEvents = this.options.audio.drainFastpathEvents();
      if (fpEvents.length > 0) {
        this.handleFastpathEvents(fpEvents);
        if (this.disposed) return;
      }
    }
    const polled = this.pollCascadedTickStep();
    if (!polled || this.disposed) return;
    const { drained, events } = polled;
    for (const evt of events) this.handleCascadedEvent(evt);
    if (this.activeTurn?.outputStreamDone) {
      let readyToFinish = !this.activeTurn.canDuck || drained;
      if (!readyToFinish) {
        const nowMs = Date.now();
        if (this.drainStartedAt === 0) {
          this.drainStartedAt = nowMs;
        } else if (nowMs - this.drainStartedAt > MAX_DRAIN_WAIT_MS) {
          this.audioPipeline.clearOutput(this.options.audio);
          this.options.onAudioLevel?.(0);
          this.drainStartedAt = 0;
          readyToFinish = true;
        }
      }
      if (readyToFinish) this.finishActiveTurnPlayback();
    } else if (
      !this.activeTurn &&
      this.phase === "listening" &&
      this.noticeQueue.length > 0 &&
      drained
    ) {
      this.flushNoticeIfIdle();
    }
    const nextTickMs =
      this.turnActivity === "user_speaking" ||
      this.activeAsrController !== undefined ||
      this.preemptive.activeHypothesis !== undefined ||
      this.audioPipeline.hasPendingOutputFrames
        ? FAST_TICK_INTERVAL_MS
        : TICK_INTERVAL_MS;
    this.tickTimer = setTimeout(() => this.tick(), nextTickMs);
  }

  private handleCascadedEvent(event: CascadedAudioEvent): void {
    if (this.disposed) return;
    switch (event.kind) {
      case "gate_degraded":
        console.warn("Cascaded native gate degraded", { stage: event.stage || "gate.init", reason: event.reason });
        return;
      case "mic_level":
        if (this.purpose === "conversation" && !this.muted) {
          this.options.onWakeAudioObserved?.({ rms: event.rms });
        }
        return;
      case "streaming_partial":
        this.asr.ingestPartialEvent(event);
        if (this.purpose === "conversation" && !this.muted) {
          if (event.text.trim()) {
            this.options.onWakeAudioObserved?.({ speechDetected: true });
          }
          if (this.turnActivity === "user_speaking") {
            this.startUserSpeakingWatchdog();
          }
          this.userTranscript = event.text.slice(-1024);
          this.publish({ userTranscript: this.userTranscript, error: "" });
          this.bargeIn.onStreamingPartial(event.text);
          if (event.isEndpoint) this.maybeLaunchPreemptive(event.text);
        }
        return;
      case "speech_start":
        if (this.purpose === "conversation" && !this.muted) {
          this.options.onWakeAudioObserved?.({ speechDetected: true });
          this.preemptive.cancel();
          this.utteranceReceiver = this.options.transcriptReceiver?.() ?? null;
          this.pauseIdleTimer();
          const playbackActive = this.isPlaybackActive();
          if (!playbackActive) {
            this.turnActivity = "user_speaking";
            this.startUserSpeakingWatchdog();
            this.options.onUserSpeechStarted?.({ interruptedSpeaking: false });
            return;
          }
          if (!this.isAudiblePlaybackActive()) {
            this.options.onUserSpeechStarted?.({ interruptedSpeaking: false });
          }
          this.bargeIn.onSpeechStart(this.activeTurn?.turnId ?? "", this.activeTurn ? this.activeTurn.canDuck : this.tts.canDuck);
        }
        return;
      case "utterance_wav":
        if (this.purpose === "conversation" && !this.muted) {
          const receiver = this.utteranceReceiver === undefined ? this.options.transcriptReceiver?.() : this.utteranceReceiver;
          this.utteranceReceiver = undefined;
          if (receiver) {
            // Conversation barge-in supersedes earlier recognition. A seat owns every completed phrase.
            this.transcriptionQueue = this.transcriptionQueue.then(() => this.onUtteranceWav(event, receiver)).catch((error) => {
              if (!this.disposed) this.failWithCause("asr.transcript", error);
            });
          } else {
            void this.onUtteranceWav(event).catch((error) => {
              if (!this.disposed) this.failWithCause("asr.transcript", error);
            });
          }
        } else if (event.utteranceId) {
          this.options.audio.cancelLocalAsr?.(event.utteranceId);
        }
        return;
      case "system_tts_progress":
        this.activeTurn?.ttsTrace?.onFirstAudio();
        this.activeTurn?.ledger.updateSystemProgress(event.utteranceId, event.charOffset, event.charLength);
        return;
      case "system_tts_done":
        this.options.onSystemTtsDone?.(event.utteranceId);
        this.activeTurn?.ledger.markSystemDone(event.utteranceId, event.cancelled);
        this.tts.notifySystemTtsDone(event.utteranceId, event.cancelled);
        return;
    }
  }

  private isAudiblePlaybackActive(): boolean {
    return this.phase === "speaking" || this.audioPipeline.bufferedOutputBytes > 0 || this.options.audio.status().queuedPlaybackMs > 0;
  }

  private isPlaybackActive(): boolean {
    return this.isAudiblePlaybackActive() || Boolean(this.activeTurn?.ttsQueue);
  }

  private maybeLaunchPreemptive(hypothesis: string): void {
    if (this.disposed || this.purpose !== "conversation" || this.muted) return;
    if (this.utteranceReceiver ?? this.options.transcriptReceiver?.()) return;
    if (this.activeTurn || this.isPlaybackActive() || this.bargeIn.isActive || this.toolsRunning > 0) return;
    launchSpeculativeUserTurn(this.turnHost(), this.preemptive, hypothesis);
  }

  private markFastPathUtteranceHandled(utteranceId: string): void {
    if (!utteranceId) return;
    if (this.handledFastPathUtteranceIds.size >= 128) {
      const oldest = this.handledFastPathUtteranceIds.values().next().value;
      if (oldest !== undefined) this.handledFastPathUtteranceIds.delete(oldest);
    }
    this.handledFastPathUtteranceIds.add(utteranceId);
    this.fastPathEnrichByUtteranceId.delete(utteranceId);
  }

  private bindFastPathEnrichBlocks(
    utteranceId: string,
    blocks: readonly PluginTurnContextBlock[],
  ): void {
    if (blocks.length === 0) return;
    if (utteranceId) {
      if (this.fastPathEnrichByUtteranceId.size >= 64) {
        const oldest = this.fastPathEnrichByUtteranceId.keys().next().value;
        if (oldest !== undefined) this.fastPathEnrichByUtteranceId.delete(oldest);
      }
      this.fastPathEnrichByUtteranceId.set(utteranceId, blocks);
    }
    this.pendingFastPathEnrichBlocks = blocks;
  }

  private handleFastpathEvents(events: readonly FastPathAudioEvent[]): void {
    if (this.disposed || events.length === 0) return;

    // 1. Scan ALL emergency_stop events FIRST before processing any fastpath_hit in the same batch.
    const estopEvents = events.filter((ev) => ev.kind === "emergency_stop");
    if (estopEvents.length > 0) {
      this.activeAsrController?.abort();
      if (this.activeAsrUtteranceId) {
        this.options.audio.cancelLocalAsr?.(this.activeAsrUtteranceId);
      }
      this.preemptive.cancel();
      const latest = estopEvents.reduce((best, cur) =>
        cur.generation >= best.generation ? cur : best,
      );
      if (this.options.onEmergencyStop) {
        this.options.onEmergencyStop(latest.generation, latest.reason || "estop");
      } else {
        this.interrupt("manual");
      }
      return;
    }

    for (const ev of events) {
      if (this.disposed) return;
      this.options.acceptAudioGeneration?.(ev.generation);

      if (ev.kind === "fastpath_hit") {
        const curGen = this.options.getAudioGeneration?.();
        if (curGen !== undefined && ev.generation !== curGen) {
          continue;
        }
        const runHit = this.executeCascadedFastpathHit(ev);
        if (ev.utteranceId) {
          this.pendingNativeHitByUtteranceId.set(ev.utteranceId, runHit);
          void runHit.finally(() => {
            if (this.pendingNativeHitByUtteranceId.get(ev.utteranceId) === runHit) {
              this.pendingNativeHitByUtteranceId.delete(ev.utteranceId);
            }
          });
        }
      } else if (ev.kind === "fastpath_enrich") {
        const blocks =
          this.options.intentRouter?.buildNativeEnrichBlocks(ev.topKJson, {
            reason: ev.reason,
          }) ?? [];
        if (blocks.length > 0) {
          this.bindFastPathEnrichBlocks(ev.utteranceId, blocks);
          this.preemptive.cancel();
        }
      }
    }
  }

  private async executeCascadedFastpathHit(ev: FastPathAudioEvent): Promise<void> {
    const router = this.options.intentRouter;
    if (!router || this.disposed) return;

    const decision = await router.executeNativeMatch({
      utterance: ev.reason || ev.entityId,
      actionKind: ev.actionKind || undefined,
      entityId: ev.entityId,
      controlId: ev.controlId || undefined,
      valueJson: ev.valueJson || undefined,
      confidence: ev.confidence,
      generation: ev.generation,
    });
    if (this.disposed) return;

    if (decision.mode === "handled") {
      if (ev.utteranceId) {
        this.markFastPathUtteranceHandled(ev.utteranceId);
        this.options.audio.cancelLocalAsr?.(ev.utteranceId);
      }
      if (!ev.utteranceId || this.activeAsrUtteranceId === ev.utteranceId) {
        this.activeAsrController?.abort();
      }
      this.preemptive.cancel();
      const reply = decision.spokenReply?.trim();
      if (reply && !this.muted) {
        let canUseVerbatim = false;
        if (!this.activeTurn) {
          try {
            this.tts.resolveTarget();
            canUseVerbatim = true;
          } catch {
            canUseVerbatim = false;
          }
        }
        if (canUseVerbatim) {
          void executeVerbatimTurn(this.turnHost(), reply);
        } else if (this.options.audio.speakSystemTts) {
          try {
            this.options.audio.speakSystemTts(
              `fp_${randomUUID()}`,
              reply,
              this.conversationLanguage,
            );
          } catch {
            try {
              this.options.audio.playReadyCue();
            } catch {}
          }
        } else {
          try {
            this.options.audio.playReadyCue();
          } catch {}
        }
      }
      if (!this.activeTurn && !this.isPlaybackActive() && this.turnActivity === "user_speaking") {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
      return;
    }

    if (decision.mode === "enrich") {
      this.bindFastPathEnrichBlocks(ev.utteranceId, decision.contextBlocks);
      this.preemptive.cancel();
    }
  }

  private async onUtteranceWav(event: CascadedAudioEvent, receiver?: (text: string) => boolean): Promise<void> {
    if (this.disposed) {
      if (event.utteranceId) this.options.audio.cancelLocalAsr?.(event.utteranceId);
      return;
    }
    if (event.utteranceId) {
      const pendingHit = this.pendingNativeHitByUtteranceId.get(event.utteranceId);
      if (pendingHit) {
        await pendingHit.catch(() => {});
        if (this.disposed) return;
      }
      if (this.handledFastPathUtteranceIds.has(event.utteranceId)) {
        this.options.audio.cancelLocalAsr?.(event.utteranceId);
        this.preemptive.cancel();
        if (!this.activeTurn && !this.isPlaybackActive() && this.turnActivity === "user_speaking") {
          this.silenceSince = Date.now();
          this.resumeWaiting();
        }
        return;
      }
    }
    this.clearUserSpeakingWatchdog();
    const { snapshot, ignoreShortNoise } = this.bargeIn.takeUtteranceSnapshot(event.durationMs);
    if (ignoreShortNoise) {
      if (event.utteranceId) this.options.audio.cancelLocalAsr?.(event.utteranceId);
      this.preemptive.cancel();
      if (!this.activeTurn && !this.isPlaybackActive() && this.turnActivity === "user_speaking") {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
      return;
    }
    const seq = ++this.utteranceSeq;
    this.activeAsrController?.abort();
    if (this.activeAsrUtteranceId && this.activeAsrUtteranceId !== event.utteranceId) {
      this.options.audio.cancelLocalAsr?.(this.activeAsrUtteranceId);
    }
    const asrController = new AbortController();
    this.activeAsrController = asrController;
    this.activeAsrUtteranceId = event.utteranceId || undefined;
    let res: Awaited<ReturnType<typeof transcribeUtteranceWithTrace>>;
    try {
      res = await transcribeUtteranceWithTrace({
        tracer: this.options.tracer, sessionTrace: this.traceTracker.observation(), seq, durationMs: event.durationMs,
        asrMode: this.config.asrMode, asr: this.asr, audio: this.options.audio, pcm: event.pcm,
        utteranceId: event.utteranceId || undefined,
        language: this.conversationLanguage, signal: asrController.signal,
        isSuperseded: () => this.disposed || seq !== this.utteranceSeq,
      });
    } finally {
      if (this.activeAsrController === asrController) {
        this.activeAsrController = undefined;
        this.activeAsrUtteranceId = undefined;
      }
    }
    if (res.status === "cancelled") { if (seq === this.utteranceSeq) this.preemptive.cancel(); return; }
    if (res.status === "error") {
      if (seq === this.utteranceSeq) this.preemptive.cancel();
      this.bargeIn.restoreGainIfIdle();
      this.failWithCause(res.error instanceof CascadedStageError ? res.error.stage : "asr.local", res.error);
      return;
    }
    const { text, turnSpan } = res;
    if (this.disposed || seq !== this.utteranceSeq) {
      turnSpan?.end({ "langfuse.observation.metadata.cancelled": true });
      return;
    }
    if (event.utteranceId && this.handledFastPathUtteranceIds.has(event.utteranceId)) {
      this.preemptive.cancel();
      turnSpan?.end({ "langfuse.observation.metadata.fastPathHandled": true });
      if (!this.activeTurn && !this.isPlaybackActive() && this.turnActivity === "user_speaking") {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
      return;
    }
    if (!text) {
      this.preemptive.cancel();
      turnSpan?.end({ "langfuse.observation.output": "" });
      this.bargeIn.restoreGainIfIdle();
      if (!this.isPlaybackActive() && !this.activeTurn) { this.silenceSince = Date.now(); this.resumeWaiting(); }
      return;
    }
    if (receiver?.(text)) {
      this.preemptive.cancel();
      turnSpan?.end({ "langfuse.observation.output": text });
      this.userTranscript = text; this.publish({ userTranscript: text, error: "" });
      this.silenceSince = Date.now(); this.resumeWaiting();
      return;
    }
    const decision = this.bargeIn.classifyTranscribedUtterance(snapshot, text, event.durationMs, Boolean(this.activeTurn));
    if (decision.action === "resume_playback") {
      this.preemptive.cancel();
      turnSpan?.end({ "langfuse.observation.output": text });
      if (!this.activeTurn && !this.isPlaybackActive() && this.turnActivity === "user_speaking") {
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
      return;
    }
    if (decision.action === "stop_quietly") {
      this.preemptive.cancel();
      turnSpan?.end({ "langfuse.observation.output": text });
      if (snapshot && !snapshot.fastInterrupted) {
        const wasAudible = this.isAudiblePlaybackActive();
        void this.options.stopVoiceMotion?.().catch(() => {});
        this.abortActiveTurn("barge_in_stop", { flushTruncation: true });
        this.phase = "listening"; this.publish({ phase: "listening", transcript: this.transcript });
        if (wasAudible) this.options.onUserSpeechStarted?.({ interruptedSpeaking: true });
      }
      this.turnActivity = "waiting_user"; this.silenceSince = Date.now(); this.resumeWaiting();
      return;
    }
    if (this.activeTurn) {
      const wasAudible = this.isAudiblePlaybackActive();
      void this.options.stopVoiceMotion?.().catch(() => {});
      this.abortActiveTurn("barge_in_speech", { flushTruncation: true });
      this.phase = "listening"; this.publish({ phase: "listening", transcript: this.transcript });
      if (wasAudible) this.options.onUserSpeechStarted?.({ interruptedSpeaking: true });
    }
    this.dropCancelledOnUserTurnNotices();
    this.userTranscript = text.slice(-1024);
    this.publish({ userTranscript: this.userTranscript, error: "" });
    this.options.onConversationActivity?.();
    this.pauseIdleTimer();
    this.turnActivity = "awaiting_reply";
    const boundEnrich =
      (event.utteranceId
        ? this.fastPathEnrichByUtteranceId.get(event.utteranceId)
        : undefined) ??
      (this.pendingFastPathEnrichBlocks.length > 0
        ? this.pendingFastPathEnrichBlocks
        : undefined);
    if (event.utteranceId) this.fastPathEnrichByUtteranceId.delete(event.utteranceId);
    this.pendingFastPathEnrichBlocks = [];
    const turnInput = {
      kind: "user" as const,
      text,
      labelSeed: `asr_${seq}`,
      ...(event.utteranceId ? { utteranceId: event.utteranceId } : {}),
      ...(boundEnrich && boundEnrich.length > 0 ? { fastPathEnrichBlocks: boundEnrich } : {}),
      userTurnTrace: turnSpan,
    };
    if (receiver) {
      // Do not head-of-line block subsequent plugin-monitored utterances behind an entire LLM+TTS turn.
      void executeLlmBackedTurn(this.turnHost(), turnInput);
    } else {
      await executeLlmBackedTurn(this.turnHost(), turnInput);
    }
  }

  private finishActiveTurnPlayback(): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = undefined;
    this.drainStartedAt = 0;
    this.bargeIn.clear(true);
    clearTurnThinkingCue(turn);
    settleTurnTraces(turn, { kind: "completed", spokenText: turn.spokenText });
    if (turn.notice) this.resolveNotice(turn.notice, { completed: true });
    else if (turn.userText && this.purpose === "conversation") this.appendHistory(turn.userText, turn.spokenText);
    if (this.purpose === "preview") { this.options.onSessionComplete(); return; }
    this.phase = "listening"; this.turnActivity = "waiting_user"; this.silenceSince = Date.now();
    this.publish({ phase: "listening" });
    this.resumeWaiting();
  }

  private abortActiveTurn(reason: string, options: { readonly flushTruncation: boolean }): void {
    this.preemptive.cancel();
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = undefined;
    clearTurnThinkingCue(turn);
    settleTurnTraces(turn, { kind: "interrupted", reason, spokenText: turn.spokenText });
    turn.controller.abort();
    turn.ttsQueue?.abort();
    if (!turn.canDuck) this.tts.stopSystemTts();
    if (options.flushTruncation && !turn.notice?.voiceOnly) {
      const summary = turn.ledger.resolveTruncation(this.audioPipeline.stopProgress(this.options.audio.status().queuedPlaybackMs));
      if (summary.wasTruncated || summary.heardText) {
        this.transcript = summary.heardText; this.publish({ transcript: this.transcript });
        if (!turn.notice) {
          this.truncatedTurnNote = formatTruncatedTurnNote(summary);
          if (turn.userText && this.purpose === "conversation") this.appendHistory(turn.userText, summary.heardText);
        }
      }
    }
    this.audioPipeline.clearOutput(this.options.audio);
    this.options.onAudioLevel?.(0);
    if (turn.notice) this.resolveNotice(turn.notice, { completed: false, interruptedReason: reason });
  }

  private appendHistory(userText: string, assistantText: string): void {
    const added: VoiceConversationMessage[] = [];
    if (userText.trim()) added.push({ role: "user", content: userText.trim() });
    if (assistantText.trim()) added.push({ role: "assistant", content: assistantText.trim() });
    if (added.length === 0) return;
    this.conversationHistory.push(...added);
    this.sessionMessages.push(...added);
    this.options.onConversation?.([...this.sessionMessages]);
  }

  private dropCancelledOnUserTurnNotices(): void {
    for (let i = this.noticeQueue.length - 1; i >= 0; i -= 1) {
      const queued = this.noticeQueue[i]!;
      if (queued.cancelOnUserTurn) {
        this.noticeQueue.splice(i, 1);
        this.resolveNotice(queued, { completed: false, interruptedReason: "superseded_by_user_turn" });
      }
    }
  }

  private flushNoticeIfIdle(): boolean {
    if (this.disposed || this.purpose === "preview" || this.activeTurn || this.phase !== "listening" || this.turnActivity !== "waiting_user" || this.toolsRunning > 0 || !this.audioPipeline.isDrained(this.options.audio)) return false;
    while (this.noticeQueue.length > 0) {
      const notice = this.noticeQueue.shift()!;
      if (notice.connectionId && notice.connectionId !== this.connectionId) {
        this.resolveNotice(notice, { completed: false, interruptedReason: "connection_changed" });
        continue;
      }
      if (notice.contextNote && !this.options.getContextNote && !notice.skipContextLedger) {
        this.contextNote = notice.contextNote.trim();
      }
      if (notice.suppressWhenMuted && this.muted) {
        this.resolveNotice(notice, { completed: false, interruptedReason: "muted_suppressed" });
        continue;
      }
      if (notice.respectQuietHours && this.options.isQuietHoursNow?.()) {
        this.audioPipeline.clearOutput(this.options.audio);
        this.options.onAudioLevel?.(0);
        this.resolveNotice(notice, { completed: false, interruptedReason: "quiet_hours_suppressed" });
        continue;
      }
      this.pauseIdleTimer();
      this.turnActivity = "awaiting_reply";
      if (notice.verbatim) void executeVerbatimTurn(this.turnHost(), notice.spokenText, notice);
      else void executeLlmBackedTurn(this.turnHost(), { kind: "notice", notice });
      return true;
    }
    return false;
  }

  private startIdleTimer(): void {
    this.pauseIdleTimer();
    const idleBudget = this.options.idleSleepMs ?? IDLE_SLEEP_MS;
    const waitMs = Math.max(0, idleBudget - (Date.now() - this.silenceSince), this.idleHoldUntilMs - Date.now());
    this.idleTimer = setTimeout(() => {
      if (this.disposed || this.turnActivity !== "waiting_user" || this.toolsRunning !== 0 || this.activeTurn) {
        return;
      }
      if (this.noticeQueue.length > 0) {
        if (this.flushNoticeIfIdle()) return;
        this.idleTimer = setTimeout(() => {
          if (!this.disposed && this.turnActivity === "waiting_user" && this.toolsRunning === 0 && !this.activeTurn) {
            if (!this.flushNoticeIfIdle()) this.startIdleTimer();
          }
        }, NOTICE_DRAIN_RETRY_MS);
        return;
      }
      if (this.options.transcriptReceiver?.()) {
        this.silenceSince = Date.now();
        this.startIdleTimer();
        return;
      }
      const elapsed = Date.now() - this.silenceSince;
      const remainingKeepAlive = MAX_TASK_KEEP_ALIVE_MS - elapsed;
      if (
        !this.muted &&
        this.options.taskBridge?.hasActiveTask &&
        remainingKeepAlive > 0
      ) {
        this.idleHoldUntilMs = Math.max(
          this.idleHoldUntilMs,
          Date.now() + Math.min(8_000, remainingKeepAlive),
        );
        this.startIdleTimer();
        return;
      }
      this.options.onSessionComplete();
    }, waitMs);
  }

  private startUserSpeakingWatchdog(): void {
    this.clearUserSpeakingWatchdog();
    this.userSpeakingTimer = setTimeout(() => {
      this.userSpeakingTimer = undefined;
      if (
        !this.disposed &&
        this.turnActivity === "user_speaking" &&
        !this.activeTurn &&
        this.toolsRunning === 0 &&
        !this.isPlaybackActive()
      ) {
        this.bargeIn.clear(true);
        this.silenceSince = Date.now();
        this.resumeWaiting();
      }
    }, USER_SPEAKING_WATCHDOG_MS);
  }

  private clearUserSpeakingWatchdog(): void {
    if (this.userSpeakingTimer) clearTimeout(this.userSpeakingTimer);
    this.userSpeakingTimer = undefined;
  }

  private pauseIdleTimer(): void { if (this.idleTimer) clearTimeout(this.idleTimer); this.idleTimer = undefined; }
  private resumeWaiting(): void { this.clearUserSpeakingWatchdog(); this.turnActivity = "waiting_user"; if (!this.flushNoticeIfIdle()) this.startIdleTimer(); }
  private resolveNotice(notice: VoiceProactiveNotice | undefined, result: { readonly completed: boolean; readonly interruptedReason?: string }): void {
    if (!notice || !notice.onResult || this.resolvedNoticeCallbacks.has(notice)) return;
    this.resolvedNoticeCallbacks.add(notice);
    try { notice.onResult(result); } catch {}
  }
  private publish(patch: VoiceSessionStatePatch): void { if (!this.disposed) this.options.onStatePatch(patch); }
  private failWithCause(stage: string, error: unknown): void {
    if (this.disposed) return;
    if (this.purpose === "conversation" && isTurnScopedVoiceStage(stage)) {
      const { failure, uiError } = describeCascadedTurnFailure(
        this.options,
        this.sessionId,
        this.config,
        stage,
        error,
        this.traceTracker.context(),
      );
      console.error("Voice turn failed", { ...failure });
      this.recoverTurnFailure(uiError);
      return;
    }
    emitCascadedSessionFailure(this.options, this.sessionId, this.config, stage, error, this.traceTracker.takeFailureTarget(this.sessionMessages));
  }

  /** Drops the failed turn and resumes listening; the session stays connected. */
  private recoverTurnFailure(uiError: string): void {
    this.silenceSince = Date.now();
    this.phase = "listening";
    this.publish({ phase: "listening", error: uiError });
    if (this.activeTurn) {
      this.abortActiveTurn("turn_failure", { flushTruncation: true });
    } else {
      this.tts.stopSystemTts();
      this.audioPipeline.clearOutput(this.options.audio);
      this.options.onAudioLevel?.(0);
    }
    this.resumeWaiting();
  }
}

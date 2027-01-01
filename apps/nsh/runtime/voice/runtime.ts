import { describeTool } from "@super-looi/runtime/agent/tool-inventory";
import { randomUUID } from "node:crypto";
import {
  VoiceCredentialStore,
  type CascadedVoiceConfig,
  type CascadedVoiceConfigurationSnapshot,
  type VoiceConfigurationSnapshot,
} from "./credentials.js";
import { LiveVoiceSession } from "./live-session.js";
import { CascadedVoiceSession } from "./cascaded/session.js";
import { TtsBackend } from "./cascaded/tts.js";
import {
  WakeAckController,
  normalizeWakeAckMode,
  wakeAckCredentialFingerprint,
  type WakeAckMode,
  type WakeAckProfile,
  type WakeAckVoiceKey,
} from "./wake-ack/index.js";
import {
  CascadedModelError,
  CascadedModelManager,
  type CascadedModelId,
  type ModelCardStatus,
  type ModelDownloadProgress,
} from "./cascaded/model-manager.js";
import type { VoiceSession } from "./session.js";
import { VoiceConversationWindow } from "./conversation-window.js";
import { VoiceContextLedger } from "./context-brief.js";
import { VoiceSocketPrewarmer } from "./socket-prewarmer.js";
import { logVoiceDiag } from "./echo-diag.js";
import { createVoiceToolDefinitions } from "./tools/definitions.js";
import { VoiceHomeReferences } from "./tools/home.js";
import type { IntelligentUiVoiceToolPort } from "./tools/intelligent-ui.js";
import { describeVoiceFailure, nativeAudioFailure } from "./failure.js";
import type { VoiceConversationMessage, VoiceSessionFailure } from "@super-looi/runtime/telemetry";
import {
  createVoiceProtocol,
  type RealtimeProtocolAdapter,
} from "./protocol.js";
import type {
  ProactiveFailure,
  ProactiveSpeakOutcome,
  ProactiveSpeakRequest,
  ProactiveSpeechEvidence,
} from "@super-looi/runtime/proactive";
import {
  deliverStandbyProactiveTts,
  resolveStandbyTtsRoute,
} from "./standby-broadcast.js";
import { createTimeoutError } from "./timeout.js";
import { VoiceAudioPipeline, pcm16Rms } from "./audio-pipeline.js";
import type { IntentRouter } from "./intent-router.js";
import type { PluginTurnContextBlock } from "../plugins/shared-types.js";
import { redactSecret } from "../openai-setup.js";
import type {
  FastPathAudioEvent,
  VoiceAudioPort,
  VoiceConnectionTestInput,
  VoiceConnectionTestResult,
  VoiceConversationSnapshot,
  VoiceProactiveNotice,
  VoiceRuntimeOptions,
  VoiceSocket,
  VoiceState,
} from "./types.js";

type VoiceAudioStatus = ReturnType<VoiceAudioPort["status"]>;

export interface CascadedModelCardSnapshot extends ModelCardStatus {
  readonly progress?: ModelDownloadProgress;
}

export type CascadedModelsSnapshot = Record<CascadedModelId, CascadedModelCardSnapshot>;

export interface CascadedStageState {
  readonly activity: "idle" | "listening" | "thinking" | "speaking";
  readonly ducking: boolean;
  readonly interrupted: boolean;
  readonly gateDegradedReason?: string;
}

const STANDBY_POLL_MS = 25;
const WAKE_EVAL_TICK_MS = 20;
const WAKE_EVAL_TIMEOUT_MS = 3_000; // Covers up to 2.8s multi-word post-wake commands; native FastPathWorker bails out in 640ms on silence or earlier via streaming early-exit.
const PERMISSION_POLL_MS = 250;
const MODEL_PROGRESS_THROTTLE_MS = 100;
const INTERRUPTED_BADGE_HOLD_MS = 3_000;
const DEFAULT_BROADCAST_HOLD_MS = 20_000;
const DEFAULT_PROACTIVE_FOLLOW_UP_MS = 8_000;
const BROADCAST_CONNECT_DEADLINE_MS = 8_000;
const START_WAKE_TIMEOUT_MS = 10_000;
const STANDBY_RETRY_MS = 1_500;
const DEFAULT_CASCADED_STAGE: CascadedStageState = {
  activity: "idle",
  ducking: false,
  interrupted: false,
};

/**
 * Foreground voice supervisor: coordinates microphone permission, local KWS
 * standby polling, at most one disposable VoiceSession at a time, and
 * cross-session background task receipts / `WHEN_IDLE` notice delivery.
 */
export class VoiceRuntime {
  private readonly credentials: VoiceCredentialStore;
  private readonly wakeAck: WakeAckController;
  private readonly wakeAckTts: TtsBackend;
  private lastAudioStatus?: ReturnType<VoiceAudioPort["status"]>;
  private providerId: string;
  private protocol?: RealtimeProtocolAdapter;
  private state: VoiceState;
  private pendingMediaStandby = false;
  private mediaStandbyTimer?: ReturnType<typeof setTimeout>;
  private session?: VoiceSession;
  private readonly contextLedger = new VoiceContextLedger();
  private readonly socketPrewarmer: VoiceSocketPrewarmer;
  private pluginContextNote = "";
  private readonly conversationWindow = new VoiceConversationWindow();
  private conversation?: { id: string; messages: VoiceConversationMessage[]; homeReferences: VoiceHomeReferences };
  private readonly pendingNotices: VoiceProactiveNotice[] = [];
  private standbyTimer?: ReturnType<typeof setTimeout>;
  private cueStopTimer?: ReturnType<typeof setTimeout>;
  private broadcastHoldTimer?: ReturnType<typeof setTimeout>;
  private standbyTtsAbort?: AbortController;
  private lastSessionFailure?: ProactiveFailure;
  private proactiveFollowUpTimer?: ReturnType<typeof setTimeout>;
  private proactiveFollowUpSession?: VoiceSession;
  private standbyGeneration = 0;
  private standbyPreparing?: number;
  private suppressAutoStandbyPrompt = false;
  private sessionOpenedForBroadcast = false;
  // Set only while one plugin has exclusive use of this broadcast session.
  private broadcastPluginId?: string;
  private broadcastRequests = 0;
  private broadcastHandshake?: { ready: Promise<void>; finish: (error?: Error) => void };
  private pluginListening?: { session: VoiceSession; deadlineMs: number; onTranscript?: (text: string) => boolean; fail?: (cause: unknown) => void };
  private prePreviewTranscript?: string;
  private readonly modelManager?: CascadedModelManager;
  private readonly modelSubscribers = new Set<(snapshot: CascadedModelsSnapshot) => void>();
  private readonly modelProgress: Partial<Record<CascadedModelId, ModelDownloadProgress>> = {};
  private cascadedModelsCache?: CascadedModelsSnapshot;
  private cascadedStage: CascadedStageState = DEFAULT_CASCADED_STAGE;
  private readonly stageSubscribers = new Set<(state: CascadedStageState) => void>();
  private manualInterruptPending = false;
  private interruptedClearTimer?: ReturnType<typeof setTimeout>;
  private prewarmActive = false;
  private localAsrPrewarmPaused = false;
  private wakeDoaTimer?: ReturnType<typeof setTimeout>;
  private wakeEvalTimer?: ReturnType<typeof setTimeout>;
  private wakeEvalAbort?: AbortController;
  private wakeEvalSeq = 0;
  private latestAudioGeneration = 0;
  private fastPathIndexReady = false;
  private lastPushedFastPathIndexJson = "";
  private fastPathIndexUnsub?: () => void;
  private bufferedWakeEvent?: {
    readonly wakeWord: string;
    readonly wakeSeq?: number;
    readonly wakeDoa?: VoiceAudioStatus["wakeDoa"];
    readonly wakeDoaSeq?: number;
  };
  private closed = false;
  private intelligentUiPort?: IntelligentUiVoiceToolPort;
  private activeConnectionId = "";
  private activeConversationId = "";

  setIntelligentUiPort(port: IntelligentUiVoiceToolPort | undefined): void {
    this.intelligentUiPort = port;
  }

  holdIdleForActive(durationMs: number): void {
    if (this.closed) return;
    if (this.session?.sessionPurpose === "conversation" && !this.session.isDisposed) {
      this.session.holdIdleFor(durationMs);
    }
  }

  isConnectionActive(connectionId: string, conversationId: string): boolean {
    if (this.closed) return false;
    if (!this.session || this.session.isDisposed || this.session.sessionPurpose !== "conversation") {
      return false;
    }
    return (
      this.activeConnectionId === connectionId &&
      this.activeConversationId === conversationId
    );
  }

  async submitIntelligentUiChoice(req: {
    readonly sid: string;
    readonly actionId: string;
    readonly origin: {
      readonly kind: "voice";
      readonly conversationId: string;
      readonly connectionId: string;
      readonly turnId: string;
      readonly providerId: string;
      readonly ingressSeq?: number;
    };
    readonly values: Record<string, unknown>;
    readonly summaryText: string;
    readonly spokenText?: string;
  }): Promise<{ status: "accepted" | "completed"; error?: { stage: string; code: string; reason: string } }> {
    if (!this.isConnectionActive(req.origin.connectionId, req.origin.conversationId)) {
      return {
        status: "completed",
        error: {
          stage: "ui.submit",
          code: "E_CONNECTION_CLOSED",
          reason: "originating voice connection is no longer active",
        },
      };
    }
    const active = this.session;
    if (!active || active.isDisposed) {
      return {
        status: "completed",
        error: {
          stage: "ui.submit",
          code: "E_CONNECTION_CLOSED",
          reason: "voice session is disposed",
        },
      };
    }
    // Record once in VoiceContextLedger and immediately push `session.update` decoupled from spoken notice
    // so OpenAI/Doubao/MOSS always receive the updated context even if speech is cancelled by barge-in.
    this.contextLedger.record(req.summaryText);
    active.updateContextNote(this.contextLedger.render(), true);
    if (active.isMuted) {
      return { status: "completed" };
    }
    const spokenText =
      req.spokenText?.trim() ||
      ((this.options.defaultLanguage?.() ?? "zh-CN") === "en-US"
        ? "Got your choices from the panel."
        : "已收到你在屏幕上的选择。");
    // Bind `connectionId` + `onResult` so disconnects never replay across reconnects,
    // pass `skipContextLedger: true` to avoid double ledger write or duplicate `session.update`,
    // and disallow all tools during this acknowledgement turn.
    active.enqueueNotice({
      id: `iui_choice_${req.sid}_${req.actionId}`,
      spokenText,
      contextNote: req.summaryText,
      skipContextLedger: true,
      connectionId: req.origin.connectionId,
      kind: "iui_choice",
      disallowTools: true,
      cancelOnUserTurn: true,
      suppressWhenMuted: true,
      delivery: "when_idle",
      verbatim: false,
      onResult: () => {},
    });
    return { status: "accepted" };
  }

  notifyIntelligentUiFailure(req: {
    readonly sid: string;
    readonly origin: {
      readonly kind: "voice";
      readonly conversationId: string;
      readonly connectionId: string;
      readonly turnId: string;
      readonly providerId: string;
      readonly ingressSeq?: number;
    };
    readonly failure: { stage: string; code: string | number; reason: string };
    readonly spokenFact: string;
  }): void {
    if (!this.isConnectionActive(req.origin.connectionId, req.origin.conversationId)) return;
    const active = this.session;
    if (!active || active.isDisposed || active.isMuted) return;
    active.enqueueNotice({
      id: `iui_fail_${req.sid}`,
      spokenText: req.spokenFact,
      connectionId: req.origin.connectionId,
      kind: "iui_failure",
      disallowTools: true,
      cancelOnUserTurn: true,
      suppressWhenMuted: true,
      delivery: "when_idle",
      verbatim: true,
      onResult: () => {},
    });
  }

  toolInventory() {
    if (this.session && !this.session.isDisposed) {
      return { source: "session" as const, tools: this.session.registeredTools() };
    }
    const home = this.options.home?.();
    const tools = createVoiceToolDefinitions({
      requestTask: this.options.requestTask,
      taskBridge: this.options.taskBridge,
      setExpression: this.options.setExpression,
      expressionResolver: this.options.expressionResolver,
      controlBody: this.options.controlBody,
      home: home && { runtime: home, references: new VoiceHomeReferences() },
      schedule: this.options.schedule?.(),
      ...(this.intelligentUiPort
        ? {
            intelligentUi: {
              port: this.intelligentUiPort,
              conversationId: this.conversation?.id ?? "",
              connectionId: this.activeConnectionId || "preview_inventory",
              locale: () => this.options.defaultLanguage?.() ?? "zh-CN",
              providerId: () => this.providerId,
            },
          }
        : {}),
      pluginTools: this.options.pluginVoiceTools?.(),
    });
    return { source: "configured" as const, tools: tools.map((tool) => describeTool(tool.schema)) };
  }

  constructor(private readonly options: VoiceRuntimeOptions) {
    this.socketPrewarmer = new VoiceSocketPrewarmer({
      connect: options.connect,
      keepWarm: true,
    });
    this.pluginContextNote = (options.initialPluginContext?.() ?? "").trim();
    this.credentials = new VoiceCredentialStore(options.vault);
    this.wakeAck = new WakeAckController({
      audio: options.audio,
      cacheDir: options.wakeAckCacheDir?.trim() || undefined,
      observeWindowMs: options.wakeAckObserveWindowMs,
      onEvent: (event) => {
        if (event.kind === "synthesis_finished") return;
        logVoiceDiag(
          "wake_ack",
          {
            kind: event.kind,
            ...(event.kind === "played_cached_voice"
              ? { phrase: event.phrase, durationMs: event.durationMs }
              : event.kind === "played_system_tts"
                ? { phrase: event.phrase }
                : event.kind === "played_soft_chime" || event.kind === "interrupted"
                  ? { reason: event.reason }
                  : event.kind === "armed"
                    ? { mode: event.mode }
                    : {}),
          },
          this.lastAudioStatus,
        );
      },
    });
    this.wakeAckTts = new TtsBackend({
      localTts: options.localTts,
      audio: options.audio,
      vault: options.vault,
      credentials: this.credentials,
      config: () => this.credentials.cascadedConfig,
      fetch: options.fetch,
      redactSecrets: options.redactSecrets,
    });
    if (options.cascadedModelsDir?.trim()) {
      this.modelManager = new CascadedModelManager({
        baseDir: options.cascadedModelsDir.trim(),
        audio: options.audio,
        redactSecrets: options.redactSecrets,
        tracer: options.tracer,
      });
    }
    const initialProvider =
      options.protocol?.providerId ??
      (this.credentials.selectedProviderId || process.env.VOICE_PROVIDER || "").trim();
    if (initialProvider === "cascaded" && !options.protocol) {
      this.providerId = "cascaded";
      this.protocol = undefined;
    } else {
      this.protocol =
        options.protocol ??
        createVoiceProtocol({
          providerId: initialProvider || undefined,
          baseUrl: process.env.VOICE_BASE_URL,
          model: process.env.VOICE_MODEL,
        });
      this.providerId = this.protocol.providerId;
    }
    this.state = {
      phase: this.credentials.corruptOnLoad ? "error" : "idle",
      muted: false,
      wakeEnabled: this.credentials.wakeEnabled,
      wakeAutoTurnEnabled: this.credentials.wakeAutoTurnEnabled,
      wakeAckMode: this.credentials.wakeAckMode,
      transcript: "",
      error: this.credentials.corruptOnLoad
        ? "@looi:runtimeVoiceCredentialsUnavailableConfigureThemAgain"
        : "",
    };
    try {
      options.audio.setWakeDoaEnabled?.(this.credentials.wakeAutoTurnEnabled);
    } catch {}
    if (this.modelManager) {
      void this.cascadedModelsStatus().catch(() => {});
    }
    if (options.intentRouter) {
      this.fastPathIndexUnsub = options.intentRouter.onIndexChanged(() => {
        this.syncFastPathIndexFromRouter();
      });
      this.syncFastPathIndexFromRouter();
    }
    this.syncWakeAckProfile();
  }

  isFastPathGenerationCurrent(generation: number): boolean {
    return generation === this.latestAudioGeneration;
  }

  setFastPathIndexReady(ready: boolean): void {
    this.fastPathIndexReady = ready;
  }

  syncFastPathIndexFromRouter(): void {
    const router = this.options.intentRouter;
    if (!router || this.closed) return;
    try {
      const packs = router.listPacks();
      const indexJson = router.compileFastPathNativeIndexJson();
      if (indexJson === this.lastPushedFastPathIndexJson) {
        return;
      }
      const res = this.options.audio.pushFastpathIndex?.(indexJson);
      if (res && typeof res === "object" && "ok" in res && res.ok === false) {
        this.fastPathIndexReady = false;
        return;
      }
      this.lastPushedFastPathIndexJson = indexJson;
      this.fastPathIndexReady = packs.length > 0;
    } catch {
      this.fastPathIndexReady = false;
    }
  }

  private isFastPathWakeEvalArmed(): boolean {
    return (
      typeof this.options.audio.drainFastpathEvents === "function" &&
      this.fastPathIndexReady
    );
  }

  private acceptAudioGeneration(generation: number): void {
    if (generation > this.latestAudioGeneration) {
      this.latestAudioGeneration = generation;
    }
  }

  private handleEmergencyStop(generation: number, _reason: string): void {
    this.latestAudioGeneration = Math.max(this.latestAudioGeneration + 1, generation);
    this.wakeAck.cancel("emergency_stop");
    this.abortStandbyTts();
    this.cancelWakeEval();
    if (this.session && !this.session.isDisposed) {
      if (this.state.phase === "connecting") {
        this.endSession();
      } else {
        const active = this.session as VoiceSession & {
          applyInterrupt?: (trigger?: "manual" | "server_vad") => void;
        };
        if (typeof active.applyInterrupt === "function") {
          active.applyInterrupt("manual");
        } else {
          active.interrupt("manual");
        }
      }
    }
    void Promise.resolve(this.options.emergencyStopBody?.()).catch(() => {});
  }

  private localVoiceReadiness() {
    return {
      isLocalAsrReady: this.isLocalAsrReady(),
      isLocalTtsReady: this.options.localTts?.isReady() ?? false,
    };
  }

  private isLocalAsrReady(): boolean {
    if (!this.modelManager) return true;
    const activeModel = this.credentials.cascadedConfig.localAsrModel;
    return this.cascadedModelsCache?.[activeModel]?.state === "ready";
  }

  configuration(): VoiceConfigurationSnapshot {
    return this.credentials.configuration(this.providerId, this.localVoiceReadiness());
  }

  cascadedConfig(): CascadedVoiceConfig {
    return this.credentials.cascadedConfig;
  }

  cascadedConfigSnapshot(): CascadedVoiceConfigurationSnapshot {
    return this.credentials.cascadedSnapshot();
  }

  setCascadedConfig(patch: Partial<CascadedVoiceConfig>): VoiceConfigurationSnapshot {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    const next = this.credentials.setCascadedConfig(patch);
    if (next.cloudAsrApiKey) this.options.tracer?.registerSecret(next.cloudAsrApiKey);
    if (next.ttsCustomApiKey) this.options.tracer?.registerSecret(next.ttsCustomApiKey);
    if (this.session instanceof CascadedVoiceSession && !this.session.isDisposed) {
      this.session.updateCascadedConfig(next);
    }
    this.prewarmLocalAsrIfNeeded();
    return this.refreshCredentials(this.state.wakeEnabled);
  }

  cascadedModelsSnapshot(): CascadedModelsSnapshot | null {
    return this.cascadedModelsCache ?? null;
  }

  async cascadedModelsStatus(): Promise<CascadedModelsSnapshot> {
    const manager = this.requireCascadedModelManager();
    const raw = await manager.listStatuses();
    return this.updateCascadedModelsSnapshot(raw);
  }

  async downloadCascadedModel(modelId: CascadedModelId): Promise<CascadedModelsSnapshot> {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    const manager = this.requireCascadedModelManager();
    const current = this.cascadedModelsCache?.[modelId] ?? (await manager.status(modelId));
    this.modelProgress[modelId] = {
      modelId,
      file: "",
      fileIndex: 0,
      fileCount: current.files.length,
      downloadedBytes: current.installedBytes,
      totalBytes: current.totalBytes,
      percent: current.totalBytes > 0 ? Math.round((current.installedBytes / current.totalBytes) * 1000) / 10 : 0,
    };
    this.emitDownloadingOverlay(modelId);
    let lastEmitAt = 0;
    try {
      await manager.download(modelId, {
        onProgress: (progress) => {
          this.modelProgress[modelId] = progress;
          const now = Date.now();
          if (now - lastEmitAt >= MODEL_PROGRESS_THROTTLE_MS || progress.percent >= 100 || progress.state === "verifying") {
            lastEmitAt = now;
            this.emitDownloadingOverlay(modelId);
          }
        },
      });
    } catch (error) {
      delete this.modelProgress[modelId];
      await this.cascadedModelsStatus().catch(() => {});
      throw error;
    }
    delete this.modelProgress[modelId];
    return await this.cascadedModelsStatus();
  }

  async cancelCascadedModelDownload(modelId: CascadedModelId): Promise<CascadedModelsSnapshot> {
    const manager = this.requireCascadedModelManager();
    delete this.modelProgress[modelId];
    await manager.cancel(modelId);
    return this.cascadedModelsStatus();
  }

  async deleteCascadedModel(modelId: CascadedModelId): Promise<CascadedModelsSnapshot> {
    const manager = this.requireCascadedModelManager();
    delete this.modelProgress[modelId];
    await manager.delete(modelId);
    return this.cascadedModelsStatus();
  }

  async releaseCascadedModelMemory(): Promise<void> {
    if (!["idle", "standby", "error"].includes(this.state.phase)) {
      throw new Error("voice.models.release:ERR_VOICE_ACTIVE:End the conversation before releasing model memory");
    }
    const audio = this.options.audio;
    if (!audio.releaseCascadedModelMemory) {
      throw new Error("voice.models.release:ERR_UNSUPPORTED:Native model memory release is unavailable");
    }
    this.localAsrPrewarmPaused = true;
    await audio.releaseCascadedModelMemory();
  }

  subscribeCascadedModels(listener: (snapshot: CascadedModelsSnapshot) => void): () => void {
    this.modelSubscribers.add(listener);
    if (this.cascadedModelsCache) {
      listener(this.cascadedModelsCache);
    } else if (this.modelManager && !this.closed) {
      void this.cascadedModelsStatus().catch(() => {});
    }
    return () => {
      this.modelSubscribers.delete(listener);
    };
  }

  cascadedStageState(): CascadedStageState {
    return { ...this.cascadedStage };
  }

  subscribeCascadedStageState(listener: (state: CascadedStageState) => void): () => void {
    this.stageSubscribers.add(listener);
    listener(this.cascadedStageState());
    return () => {
      this.stageSubscribers.delete(listener);
    };
  }

  selectProvider(providerId: string): VoiceConfigurationSnapshot {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.suppressAutoStandbyPrompt = false;
    this.localAsrPrewarmPaused = false;
    const normalized = providerId.trim();
    if (normalized === "cascaded") {
      this.protocol = undefined;
      this.providerId = "cascaded";
    } else {
      this.protocol = createVoiceProtocol({
        providerId: normalized,
        baseUrl: process.env.VOICE_BASE_URL,
        model: process.env.VOICE_MODEL,
      });
      this.providerId = this.protocol.providerId;
    }
    this.credentials.setProviderId(this.providerId);
    this.publish({ wakeNeedsConfiguration: false });
    this.stop();
    this.prewarmLocalAsrIfNeeded();
    if (
      this.state.wakeEnabled &&
      this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness())
    ) {
      void this.enterStandby();
    }
    this.prewarm();
    this.syncWakeAckProfile();
    return this.configuration();
  }

  refreshCredentials(autoStandby = true, modelProviderId?: string): VoiceConfigurationSnapshot {
    if (!modelProviderId || modelProviderId === this.providerId) {
      this.prewarmActive = false;
      this.socketPrewarmer.invalidate();
    }
    if (this.state.wakeNeedsConfiguration && modelProviderId === this.providerId &&
        this.credentials.usesModelApiKey(modelProviderId)) {
      this.publish({ wakeNeedsConfiguration: false });
      this.stop();
    }
    const configuration = this.configuration();
    if (!configuration.hasKey && !["idle", "error"].includes(this.state.phase)) {
      this.stop();
    } else if (
      autoStandby &&
      configuration.hasKey &&
      this.state.wakeEnabled &&
      ["idle", "error"].includes(this.state.phase)
    ) {
      void this.enterStandby();
    }
    this.syncWakeAckProfile();
    return configuration;
  }

  configure(value: string): void {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.suppressAutoStandbyPrompt = false;
    const next = this.credentials.setApiKey(this.providerId, value);
    this.publish({ wakeNeedsConfiguration: false });
    this.stop();
    this.options.tracer?.registerSecret(next);
    if (this.state.wakeEnabled) void this.enterStandby();
    this.syncWakeAckProfile();
  }

  clearCredentials(): void {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.suppressAutoStandbyPrompt = false;
    this.credentials.clearApiKey(this.providerId);
    this.publish({ wakeNeedsConfiguration: false });
    this.stop();
    this.syncWakeAckProfile();
  }

  configureVoiceId(value: string): void {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.credentials.setVoiceId(this.providerId, value);
    if (this.providerId === "cascaded" && this.session instanceof CascadedVoiceSession && !this.session.isDisposed) {
      this.session.updateCascadedConfig(this.credentials.cascadedConfig);
    }
    if (this.state.wakeNeedsConfiguration) {
      this.publish({ wakeNeedsConfiguration: false });
      void this.enterStandby();
    }
    this.syncWakeAckProfile();
  }

  setWakeAckMode(mode: WakeAckMode): void {
    if (this.closed) return;
    const next = normalizeWakeAckMode(mode);
    this.credentials.setWakeAckMode(next);
    this.publish({ wakeAckMode: next });
    if (next === "off") {
      this.wakeAck.cancel("wake_ack_disabled");
    }
    this.syncWakeAckProfile();
  }

  /** Refreshes cached wake-ack profile (e.g., after app language preference changes). */
  refreshWakeAck(): void {
    this.syncWakeAckProfile();
  }

  setWakeAutoTurnEnabled(enabled: boolean): void {
    if (this.closed) return;
    const next = Boolean(enabled);
    this.publish({ wakeAutoTurnEnabled: next });
    this.credentials.setWakeAutoTurnEnabled(next);
    try {
      this.options.audio.setWakeDoaEnabled?.(next);
    } catch {}
  }

  setWakeEnabled(enabled: boolean, options: { autoStandby?: boolean } = {}): void {
    if (this.closed) return;
    if (enabled) this.suppressAutoStandbyPrompt = false;
    this.publish({ wakeEnabled: enabled });
    this.credentials.setWakeEnabled(enabled);
    if (
      enabled &&
      options.autoStandby !== false &&
      this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness()) &&
      ["idle", "error", "permission"].includes(this.state.phase)
    ) {
      void this.enterStandby();
    }
    if (!enabled) {
      this.stopStandby();
      if (this.state.phase === "error" && !this.state.error) {
        this.publish({ phase: "idle" });
      }
    }
  }

  snapshot(): VoiceState {
    return { ...this.state };
  }

  conversationSnapshot(): VoiceConversationSnapshot {
    return {
      conversationId: this.conversation?.id ?? "",
      messages: this.conversation
        ? this.conversation.messages.map((message) => ({
            role: message.role,
            content: message.content,
          }))
        : [],
    };
  }

  /**
   * Queues a proactive notice (`WHEN_IDLE`) if a live conversation is active;
   * always persists `notice.contextNote` so subsequent sessions retain the receipt.
   */
  enqueueNotice(notice: VoiceProactiveNotice): void {
    if (this.closed) {
      this.settleNotice(notice, "runtime_closed");
      return;
    }
    if (notice.contextNote && !notice.skipContextLedger) {
      this.contextLedger.record(notice.contextNote);
    }
    if (this.session?.sessionPurpose === "conversation") {
      this.session.enqueueNotice(notice);
    } else {
      this.pushPendingNotice(notice);
    }
  }

  /** Updates background context note for future turns or active session instructions. */
  setContextNote(note: string, syncActiveSession = false): void {
    if (this.closed) return;
    const trimmed = note.trim();
    if (!trimmed) {
      this.contextLedger.clear();
    } else {
      this.contextLedger.record(trimmed);
    }
    this.session?.updateContextNote(this.contextLedger.render(), syncActiveSession);
  }

  /**
   * Zero-billing connection probe: performs a naked WebSocket upgrade via
   * `protocol.connectTarget(apiKey)` and closes the socket immediately on open
   * without sending `session.create`, `session.update`, or audio frames, and
   * without mutating stored credentials or active voice sessions.
   */
  async testConnection(
    input: VoiceConnectionTestInput = {},
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<VoiceConnectionTestResult> {
    const providerId = input.providerId?.trim() || this.providerId;
    if (this.closed) {
      return {
        ok: false,
        providerId,
        stage: "voice.test.validate",
        code: "ERR_VOICE_CLOSED",
        reason: "@looi:runtimeVoiceClosed",
      };
    }

    const redact = (text: string, secret?: string): string => {
      let scrubbed = text;
      if (secret) scrubbed = redactSecret(scrubbed, secret);
      if (this.options.redactSecrets) scrubbed = this.options.redactSecrets(scrubbed);
      return scrubbed.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
    };

    const protocol =
      providerId === this.providerId
        ? this.protocol
        : providerId === "cascaded"
          ? undefined
          : createVoiceProtocol({ providerId });
    if (!protocol) {
      return {
        ok: false,
        providerId,
        stage: "voice.test.validate",
        code: "ERR_UNSUPPORTED_PROVIDER",
        reason: "@looi:runtimeUnsupportedVoiceProvider",
      };
    }

    let apiKey: string;
    if (input.apiKey !== undefined && input.apiKey.trim() !== "") {
      const raw = input.apiKey;
      if (raw.length > 8192 || /[\r\n]/.test(raw)) {
        return {
          ok: false,
          providerId,
          stage: "voice.test.validate",
          code: "ERR_INVALID_API_KEY",
          reason: "@looi:runtimeEnterAValidVoiceApiKey",
        };
      }
      apiKey = raw.trim();
    } else {
      apiKey = this.credentials.resolveApiKey(providerId);
      if (!apiKey) {
        return {
          ok: false,
          providerId,
          stage: "voice.test.validate",
          code: "ERR_MISSING_API_KEY",
          reason: "@looi:runtimeEnterAValidVoiceApiKey",
        };
      }
    }

    let target: { url: string; headers: Record<string, string> };
    try {
      target = protocol.connectTarget(apiKey);
    } catch (error) {
      return {
        ok: false,
        providerId,
        stage: "voice.test.validate",
        code: "ERR_INVALID_TARGET",
        reason: redact(error instanceof Error ? error.message : String(error), apiKey),
      };
    }

    if (options.signal?.aborted) {
      return {
        ok: false,
        providerId,
        stage: "voice.test.connect",
        code: "ERR_ABORTED",
        reason: "Aborted",
      };
    }

    const timeoutMs = options.timeoutMs ?? 10_000;
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    let rawConnect: Promise<VoiceSocket>;
    try {
      rawConnect = this.options.connect(target.url, { headers: { ...target.headers } });
    } catch (error) {
      rawConnect = Promise.reject(error);
    }

    try {
      const socket = await new Promise<VoiceSocket>((resolve, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          timedOut = true;
          reject(createTimeoutError("voice.test.connect", `Connection timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        onAbort = () => {
          if (settled) return;
          settled = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });

        rawConnect.then(
          (sock) => {
            if (settled) {
              void sock.close().catch(() => {});
              return;
            }
            settled = true;
            resolve(sock);
          },
          (error) => {
            if (settled) return;
            settled = true;
            reject(error);
          },
        );
      });

      // Immediately close the naked socket after handshake — zero session/audio frames written.
      await socket.close().catch(() => {});
      if (options.signal?.aborted) {
        return {
          ok: false,
          providerId,
          stage: "voice.test.connect",
          code: "ERR_ABORTED",
          reason: "Aborted",
        };
      }
      return { ok: true, providerId };
    } catch (error) {
      if (options.signal?.aborted) {
        return {
          ok: false,
          providerId,
          stage: "voice.test.connect",
          code: "ERR_ABORTED",
          reason: redact(error instanceof Error ? error.message : "Aborted", apiKey),
        };
      }
      if (timedOut) {
        return {
          ok: false,
          providerId,
          stage: "voice.test.connect",
          code: "ETIMEDOUT",
          reason: "@looi:connectionTestTimedOut",
        };
      }
      const errObj = error as { code?: unknown; status?: unknown; cause?: { code?: unknown } } | null;
      const statusMatch =
        error instanceof Error ? /\b([45]\d{2})\b/.exec(error.message)?.[1] : undefined;
      const code =
        typeof errObj?.status === "number"
          ? errObj.status
          : statusMatch
            ? Number(statusMatch)
            : typeof errObj?.cause?.code === "string" || typeof errObj?.cause?.code === "number"
              ? errObj.cause.code
              : typeof errObj?.code === "string" || typeof errObj?.code === "number"
                ? errObj.code
                : "ERR_VOICE_CONNECT";
      const reason = redact(
        error instanceof Error ? error.message : String(error),
        apiKey,
      );
      return {
        ok: false,
        providerId,
        stage: "voice.test.connect",
        code,
        reason: reason || String(code),
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Zero-billing cold-start prewarm: for realtime providers, opens a naked
   * WebSocket (DNS + TCP + TLS + WS Upgrade only, zero session/audio frames,
   * 15s idle TTL); for cascaded local ASR, prewarms the selected native offline model.
   */
  prewarm(): void {
    if (this.closed) return;
    if (this.providerId === "cascaded") {
      this.prewarmLocalAsrIfNeeded();
      return;
    }
    if (!this.protocol) return;
    const apiKey = this.credentials.resolveApiKey(this.protocol.providerId);
    if (!apiKey) return;
    this.prewarmActive = true;
    if (this.session && !this.session.isDisposed) return;
    try {
      const target = this.protocol.connectTarget(apiKey);
      this.socketPrewarmer.prewarm(target);
    } catch {
      // Prewarm is best-effort; actual start() surfaces configuration errors cleanly.
    }
  }

  /** Re-syncs the ambient context snapshot on the active conversation session (e.g. after sidecar memory writes). */
  refreshAmbientContext(syncActiveSession = true): void {
    if (this.closed) return;
    if (this.session?.sessionPurpose === "conversation" && !this.session.isDisposed) {
      this.session.refreshAmbientContext?.(syncActiveSession);
    }
  }

  private prewarmLocalAsrIfNeeded(): void {
    if (
      this.closed ||
      this.localAsrPrewarmPaused ||
      this.providerId !== "cascaded" ||
      this.credentials.cascadedConfig.asrMode !== "local"
    ) {
      return;
    }
    try {
      const cfg = this.credentials.cascadedConfig;
      const modelsDir = this.options.cascadedModelsDir;
      if (modelsDir) {
        this.options.audio.setCascadedConfig?.(
          JSON.stringify({
            asrMode: cfg.asrMode,
            pausePreset: cfg.pausePreset,
            streamingEnabled: cfg.streamingSubtitleEnabled,
            senseVoiceDir: `${modelsDir}/${cfg.localAsrModel}`,
            zipformerDir: `${modelsDir}/zipformer`,
          }),
        );
      }
      this.options.audio.prewarmLocalAsr?.();
    } catch {
      // Prewarm is best-effort; actual ASR turn surfaces real native failures.
    }
  }

  /** Updates ambient plugin persona and context slices independently from task receipts. */
  setPluginContext(note: string, syncActiveSession = true): void {
    if (this.closed) return;
    this.pluginContextNote = note.trim();
    if (this.session?.sessionPurpose === "conversation") {
      this.session.updatePluginContext(this.pluginContextNote, syncActiveSession);
    }
  }

  /** Refreshes plugin-contributed voice tools on an active conversation session. */
  refreshPluginVoiceTools(): void {
    if (this.closed) return;
    if (this.session?.sessionPurpose === "conversation") {
      this.session.updatePluginVoiceTools(this.options.pluginVoiceTools?.() ?? [], true);
    }
  }

  /**
   * Pre-warms or extends a silent broadcast voice session across any configured provider.
   * Returns `true` only when a conversation session is genuinely ready (`listening`/`speaking`),
   * or `false` when skipped (closed, unconfigured, missing permission, or preview active).
   */
  async prepareBroadcast(
    pluginId: string,
    options?: { readonly holdAliveMs?: number },
  ): Promise<boolean> {
    if (this.closed) return false;
    const holdMs = Math.max(1_000, options?.holdAliveMs ?? DEFAULT_BROADCAST_HOLD_MS);
    if (this.session && !this.session.isDisposed) {
      if (this.session.sessionPurpose !== "conversation") return false;
      if (
        this.sessionOpenedForBroadcast &&
        this.broadcastPluginId === pluginId &&
        this.broadcastRequests === 0 &&
        this.pluginListening?.session !== this.session
      ) {
        this.scheduleBroadcastStandby(this.session, holdMs);
      }
      if (this.state.phase === "connecting") {
        await this.ensureBroadcastHandshake().ready;
      }
      return this.isBroadcastReady();
    }
    if (
      this.readAudioStatus().permission !== "granted" ||
      !this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness())
    ) {
      return false;
    }

    const opening = this.start({
      initialMuted: true,
      connectDeadlineMs: BROADCAST_CONNECT_DEADLINE_MS,
    });
    const active = this.session;
    if (active && this.sessionOpenedForBroadcast) {
      this.broadcastPluginId = pluginId;
      this.scheduleBroadcastStandby(active, holdMs);
      if (this.state.phase === "connecting") {
        const handshake = this.ensureBroadcastHandshake();
        await Promise.all([opening, handshake.ready]);
        return this.isBroadcastReady(active);
      }
    }
    await opening;
    return this.isBroadcastReady(active);
  }

  releaseBroadcast(pluginId: string): void {
    if (this.sessionOpenedForBroadcast && this.broadcastPluginId === pluginId) this.endSession();
  }

  /** Temporarily enables capture on a session opened for plugin broadcasts. */
  async listenUntil(deadlineMs: number, signal: AbortSignal, onTranscript?: (text: string) => boolean, pluginId?: string): Promise<void> {
    if (signal.aborted) return;
    const permission = this.readAudioStatus().permission;
    const reason = this.closed ? "voice_closed"
      : permission !== "granted" ? `microphone_permission_${permission}`
      : this.session?.sessionPurpose === "preview" ? "voice_preview_active"
      : !this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness()) ? "voice_provider_unconfigured"
      : undefined;
    if (reason) {
      if (onTranscript) throw Object.assign(new Error(reason), { stage: "voice.listen", code: reason });
      return;
    }
    const current = this.session;
    const opening = !current || current.isDisposed ? this.start({ initialMuted: true }) : undefined;
    const active = this.session;
    if (active && !active.isDisposed) {
      let fail: ((cause: unknown) => void) | undefined;
      let resolveFinished: (() => void) | undefined;
      const finished = onTranscript ? new Promise<void>((resolve, reject) => {
        resolveFinished = resolve;
        fail = reject;
      }) : undefined;
      const ownsMic = this.sessionOpenedForBroadcast;
      if (ownsMic) {
        if (opening) this.broadcastPluginId = pluginId;
        else if (this.broadcastPluginId !== pluginId) this.broadcastPluginId = undefined;
        this.clearBroadcastHoldTimer();
      }
      const listening = { session: active, deadlineMs, onTranscript, fail };
      this.pluginListening = listening;
      if (ownsMic) active.mute(false);
      const remainingMs = Math.max(0, deadlineMs - Date.now());
      if (!active.isMuted) active.holdIdleFor(remainingMs);
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanupListening = () => {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        signal.removeEventListener("abort", cleanupListening);
        resolveFinished?.();
        if (this.pluginListening !== listening) return;
        this.pluginListening = undefined;
        if (this.session !== active || active.isDisposed) return;
        if (ownsMic && this.sessionOpenedForBroadcast) {
          active.mute(true);
          this.scheduleBroadcastStandby(active, 20_000);
        }
      };
      signal.addEventListener("abort", cleanupListening, { once: true });
      if (Number.isFinite(deadlineMs)) {
        deadlineTimer = setTimeout(cleanupListening, remainingMs);
      }
      if (signal.aborted) {
        cleanupListening();
        return;
      }
      await Promise.all([opening, finished]);
      return;
    }
    await opening;
  }

  /**
   * Unified SOTA proactive announcement executor backing `ProactiveAnnouncer`:
   * - Active conversation: injects cleanly into the live session (`active_session`).
   * - Standby + `followUpExpected`: opens direct duplex Realtime/Cascaded session
   *   and keeps a short post-announcement follow-up window (`standby_realtime`).
   * - Standby + one-way: uses zero-WebSocket standalone TTS (`standby_tts`), falling
   *   back to `muted_broadcast` only for realtime-only providers without HTTP TTS.
   */
  async announceProactive(request: ProactiveSpeakRequest): Promise<ProactiveSpeakOutcome> {
    const { signal } = request;
    if (signal?.aborted) {
      return { completed: false, channel: "none", interruptedReason: "speech_cancelled" };
    }
    const text = request.spokenText.trim();
    if (this.closed) {
      return { completed: false, channel: "none", interruptedReason: "voice_closed" };
    }
    if (!text) {
      return { completed: false, channel: "none", interruptedReason: "empty_speech" };
    }

    const ledgerEntry = request.contextNote
      ? `[Recent Proactive Announcement]\n${text}\n${request.contextNote}`
      : `[Recent Proactive Announcement]\n${text}`;
    this.setContextNote(ledgerEntry, true);

    if (request.respectQuietHours && this.options.isQuietHoursNow?.()) {
      return { completed: false, channel: "none", interruptedReason: "quiet_hours_suppressed" };
    }

    // Mode 1: Active conversation session already open -> inject directly without reconnecting.
    const existing = this.session;
    if (existing && existing.sessionPurpose === "conversation" && !existing.isDisposed) {
      this.clearBroadcastHoldTimer();
      const wasFollowUpSession = this.proactiveFollowUpSession === existing;
      if (wasFollowUpSession && this.proactiveFollowUpTimer) {
        clearTimeout(this.proactiveFollowUpTimer);
        this.proactiveFollowUpTimer = undefined;
      }
      const result = await new Promise<{
        readonly completed: boolean;
        readonly interruptedReason?: string;
        readonly error?: ProactiveFailure;
        readonly deliveryEvidence?: ProactiveSpeechEvidence;
      }>((resolve) => {
        const cancel = () => existing.cancelNotice(notice);
        const notice: VoiceProactiveNotice = {
          id: request.id,
          voiceOnly: request.voiceOnly,
          taskId: request.taskId,
          traceContext: request.traceContext,
          spokenText: text,
          contextNote: ledgerEntry,
          delivery: request.delivery,
          verbatim: request.verbatim,
          respectQuietHours: request.respectQuietHours,
          onResult: (outcome) => {
            signal?.removeEventListener("abort", cancel);
            resolve(outcome);
          },
        };
        signal?.addEventListener("abort", cancel, { once: true });
        existing.enqueueNotice(notice);
      });
      if (
        wasFollowUpSession &&
        !this.closed &&
        this.session === existing &&
        !existing.isDisposed &&
        this.proactiveFollowUpSession === existing
      ) {
        if (result.completed) {
          this.armProactiveFollowUpWindow(
            existing,
            Math.max(2_000, request.followUpWindowMs ?? DEFAULT_PROACTIVE_FOLLOW_UP_MS),
          );
        } else {
          // Failed / empty-stream proactive speech on a follow-up session must immediately
          // reclaim the unmuted microphone instead of leaving capture open indefinitely.
          this.proactiveFollowUpSession = undefined;
          this.endSession();
        }
      }
      return {
        completed: result.completed,
        channel: "active_session",
        ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.deliveryEvidence ? { deliveryEvidence: result.deliveryEvidence } : {}),
      };
    }

    // Mode 2: Standby + followUpExpected -> open direct duplex Realtime/Cascaded session with short follow-up window.
    if (request.followUpExpected) {
      if (!this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness())) {
        return { completed: false, channel: "none", interruptedReason: "voice_provider_unconfigured" };
      }
      if (this.readAudioStatus().permission !== "granted") {
        return { completed: false, channel: "none", interruptedReason: "microphone_permission_required" };
      }
      if (this.session?.sessionPurpose === "preview") {
        this.stop();
      }
      this.abortStandbyTts();
      try {
        await this.start({ initialMuted: false, openedForBroadcast: true });
      } catch (error) {
        const info = error && typeof error === "object" ? (error as { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown }) : undefined;
        const stage = typeof info?.stage === "string" && info.stage ? info.stage : "voice.proactive.start_realtime";
        const code =
          typeof info?.code === "string" || typeof info?.code === "number"
            ? info.code
            : "ERR_SESSION_START_FAILED";
        const detail =
          (typeof info?.reason === "string" && info.reason) ||
          (error instanceof Error ? error.message : String(error));
        return {
          completed: false,
          channel: "standby_realtime",
          interruptedReason: detail ? `${stage}:${detail}` : "session_start_failed",
          error: {
            stage,
            code,
            reason: detail || "Failed to start voice session for follow-up broadcast",
          },
        };
      }
      const active = this.session;
      if (!active || active.sessionPurpose !== "conversation" || active.isDisposed) {
        const failure = this.lastSessionFailure;
        return {
          completed: false,
          channel: "standby_realtime",
          interruptedReason: failure?.reason || this.state.error || "session_inactive",
          ...(failure ? { error: failure } : {}),
        };
      }
      let userEngaged = false;
      this.proactiveFollowUpSession = active;
      const result = await new Promise<{
        readonly completed: boolean;
        readonly interruptedReason?: string;
        readonly error?: ProactiveFailure;
        readonly deliveryEvidence?: ProactiveSpeechEvidence;
      }>((resolve) => {
        active.enqueueNotice({
          id: request.id,
          voiceOnly: request.voiceOnly,
          taskId: request.taskId,
          traceContext: request.traceContext,
          spokenText: text,
          contextNote: ledgerEntry,
          delivery: request.delivery,
          verbatim: request.verbatim,
          respectQuietHours: request.respectQuietHours,
          onResult: (res) => {
            userEngaged = this.proactiveFollowUpSession !== active;
            resolve(res);
          },
        });
      });
      if (
        !userEngaged &&
        !this.closed &&
        this.session === active &&
        !active.isDisposed &&
        this.proactiveFollowUpSession === active
      ) {
        if (result.completed) {
          this.armProactiveFollowUpWindow(
            active,
            Math.max(2_000, request.followUpWindowMs ?? DEFAULT_PROACTIVE_FOLLOW_UP_MS),
          );
        } else {
          // Proactive speech failed (e.g. 0-byte empty stream) and the user never engaged:
          // close the opened duplex session immediately so the microphone is not left unmuted.
          this.proactiveFollowUpSession = undefined;
          this.endSession();
        }
      }
      return {
        completed: result.completed,
        channel: "standby_realtime",
        ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.deliveryEvidence ? { deliveryEvidence: result.deliveryEvidence } : {}),
      };
    }

    // Mode 3: Standby + one-way -> Direct zero-WebSocket standalone TTS when available.
    const standbyCtx = {
      providerId: this.providerId,
      protocol: this.protocol,
      credentials: this.credentials,
      tts: this.wakeAckTts,
      audio: this.options.audio,
      language: this.options.defaultLanguage?.() ?? "zh-CN",
      fetch: this.options.fetch,
      redactSecrets: this.options.redactSecrets,
      onAudioLevel: this.options.onAudioLevel,
    } as const;
    const directRoute = resolveStandbyTtsRoute(standbyCtx);
    if (directRoute) {
      if (this.session?.sessionPurpose === "preview") {
        this.stop();
      }
      this.abortStandbyTts();
      ++this.standbyGeneration;
      this.standbyPreparing = undefined;
      this.bufferedWakeEvent = undefined;
      this.clearStandbyTimer();
      this.clearCueStopTimer();
      this.wakeAck.cancel("standby_proactive_tts");
      this.wakeAck.pauseBackgroundSynthesis();

      const controller = new AbortController();
      this.standbyTtsAbort = controller;
      this.sessionOpenedForBroadcast = true;
      this.publish({
        phase: "speaking",
        muted: true,
        transcript: request.voiceOnly ? "" : text,
        error: "",
      });

      let cleanedUpStandby = false;
      const cleanupStandby = (resumeStandby: boolean) => {
        if (cleanedUpStandby) return;
        cleanedUpStandby = true;
        signal?.removeEventListener("abort", cancel);
        const stillOwner = this.standbyTtsAbort === controller;
        if (stillOwner) {
          this.standbyTtsAbort = undefined;
        }
        if (stillOwner && !this.closed && !this.session) {
          this.sessionOpenedForBroadcast = false;
          this.options.audio.stop();
          const canResumeWake =
            resumeStandby &&
            this.state.wakeEnabled &&
            this.options.canAutoStandby?.() !== false &&
            this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness());
          this.publish({ phase: "idle", muted: false });
          if (canResumeWake) {
            void this.enterStandby();
          }
        }
      };

      const canFallbackRealtime = Boolean(
        !this.closed &&
          this.protocol?.supportsProactiveSpeech &&
          this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness()) &&
          this.readAudioStatus().permission === "granted",
      );

      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        return await deliverStandbyProactiveTts({
          ctx: standbyCtx,
          route: directRoute,
          noticeId: request.id,
          spokenText: text,
          signal: controller.signal,
          isOwner: () => this.standbyTtsAbort === controller,
          beforeFallback: () => cleanupStandby(false),
          ...(canFallbackRealtime
            ? {
                fallbackRealtimeSpeak: async () =>
                  await this.speak({
                    signal,
                    voiceOnly: request.voiceOnly,
                    spokenText: text,
                    contextNote: ledgerEntry,
                    delivery: request.delivery,
                    capturePolicy: "muted_broadcast",
                    verbatim: request.verbatim,
                    respectQuietHours: request.respectQuietHours,
                    closeToStandbyOnComplete: true,
                  }),
              }
            : {}),
        });
      } finally {
        cleanupStandby(true);
      }
    }

    // Fallback for realtime-only providers without standalone HTTP TTS (e.g. Doubao).
    const res = await this.speak({
      signal,
      voiceOnly: request.voiceOnly,
      spokenText: text,
      contextNote: ledgerEntry,
      delivery: request.delivery,
      capturePolicy: "muted_broadcast",
      verbatim: request.verbatim,
      respectQuietHours: request.respectQuietHours,
      closeToStandbyOnComplete: true,
    });
    const evidence = res.deliveryEvidence
      ? { ...res.deliveryEvidence, noticeId: request.id }
      : undefined;
    return {
      completed: res.completed,
      channel: "standby_muted_broadcast",
      ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(evidence ? { deliveryEvidence: evidence } : {}),
    };
  }

  /**
   * Speaks proactive plugin text with playback-completion synchronization.
   * Resolves `{ completed: true }` only when hardware audio playback drains,
   * or `{ completed: false, interruptedReason, error, deliveryEvidence }` if interrupted, closed, empty, or inactive.
   */
  async speak(options: {
    pluginId?: string;
    voiceOnly?: boolean;
    spokenText: string;
    contextNote?: string;
    delivery?: "when_idle" | "interrupt";
    capturePolicy?: "inherit" | "duplex" | "muted_broadcast";
    verbatim?: boolean;
    respectQuietHours?: boolean;
    holdAliveMs?: number;
    closeToStandbyOnComplete?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    readonly completed: boolean;
    readonly interruptedReason?: string;
    readonly error?: ProactiveFailure;
    readonly deliveryEvidence?: ProactiveSpeechEvidence;
  }> {
    const text = options.spokenText.trim();
    const signal = options.signal;
    const cancelled = { completed: false, interruptedReason: "speech_cancelled" } as const;
    if (signal?.aborted) return cancelled;
    if (this.closed) {
      return { completed: false, interruptedReason: "voice_closed" };
    }
    if (!text) {
      return { completed: false, interruptedReason: "empty_speech" };
    }
    if (options.contextNote) {
      this.setContextNote(options.contextNote, true);
    }
    if (options.respectQuietHours && this.options.isQuietHoursNow?.()) {
      if (this.state.phase !== "speaking") {
        this.options.audio.clearPlayback();
      }
      return { completed: false, interruptedReason: "quiet_hours_suppressed" };
    }
    this.clearBroadcastHoldTimer();
    this.abortStandbyTts();

    const mutedBroadcast = options.capturePolicy === "muted_broadcast";
    if (!this.session || this.session.sessionPurpose !== "conversation" || this.session.isDisposed) {
      if (!this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness())) {
        return { completed: false, interruptedReason: "voice_provider_unconfigured" };
      }
      if (this.readAudioStatus().permission !== "granted") {
        return { completed: false, interruptedReason: "microphone_permission_required" };
      }
      if (this.session?.sessionPurpose === "preview") {
        this.stop();
      }
      if (["idle", "standby", "error", "permission"].includes(this.state.phase)) {
        try {
          const opening = this.start({
            initialMuted: mutedBroadcast,
            connectDeadlineMs: mutedBroadcast ? BROADCAST_CONNECT_DEADLINE_MS : undefined,
          });
          const startedSession = this.session;
          if (this.sessionOpenedForBroadcast) this.broadcastPluginId = options.pluginId;
          if (signal) {
            await new Promise<void>((resolve, reject) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              const onAbort = () => resolve();
              signal.addEventListener("abort", onAbort, { once: true });
              opening.then(
                () => {
                  signal.removeEventListener("abort", onAbort);
                  resolve();
                },
                (err) => {
                  signal.removeEventListener("abort", onAbort);
                  reject(err);
                },
              );
            });
            if (signal.aborted) {
              void opening
                .finally(() => {
                  if (
                    !this.closed &&
                    startedSession &&
                    this.session === startedSession &&
                    !startedSession.isDisposed &&
                    this.sessionOpenedForBroadcast &&
                    this.broadcastRequests === 0 &&
                    !this.broadcastHoldTimer &&
                    this.pluginListening?.session !== startedSession
                  ) {
                    this.scheduleBroadcastStandby(
                      startedSession,
                      Math.max(1_000, options.holdAliveMs ?? DEFAULT_BROADCAST_HOLD_MS),
                    );
                  }
                })
                .catch(() => {});
              return cancelled;
            }
          } else {
            await opening;
          }
        } catch (error) {
          const info =
            error && typeof error === "object"
              ? (error as { stage?: unknown; code?: unknown; reason?: unknown })
              : undefined;
          const stage =
            typeof info?.stage === "string" && info.stage
              ? info.stage
              : "voice.proactive.session_start";
          const code =
            typeof info?.code === "string" || typeof info?.code === "number"
              ? info.code
              : "ERR_SESSION_START_FAILED";
          const detail =
            (typeof info?.reason === "string" && info.reason) ||
            (error instanceof Error ? error.message : String(error));
          return {
            completed: false,
            interruptedReason: detail ? `session_start_failed:${detail}` : "session_start_failed",
            error: {
              stage,
              code,
              reason: detail || "Failed to start realtime voice session for proactive speech",
            },
          };
        }
      }
    }

    const active = this.session;
    if (signal?.aborted) return cancelled;
    if (!active || active.sessionPurpose !== "conversation" || active.isDisposed) {
      const failure = this.lastSessionFailure;
      const reason =
        failure?.code
          ? String(failure.code)
          : failure?.reason ||
            this.state.error ||
            (this.state.phase === "permission"
              ? "microphone_permission_required"
              : "session_inactive");
      return {
        completed: false,
        interruptedReason: reason,
        ...(failure ? { error: failure } : {}),
        deliveryEvidence: {
          pcmBytesEnqueued: 0,
          audioChunks: 0,
          naturalDrain: false,
          silentCompletion: false,
          interruptedReason: reason,
        },
      };
    }
    if (options.respectQuietHours && this.options.isQuietHoursNow?.()) {
      if (this.state.phase !== "speaking") {
        this.options.audio.clearPlayback();
      }
      if (mutedBroadcast && this.sessionOpenedForBroadcast) {
        this.scheduleBroadcastStandby(active, 600);
      }
      return { completed: false, interruptedReason: "quiet_hours_suppressed" };
    }

    if (this.broadcastPluginId !== options.pluginId) this.broadcastPluginId = undefined;
    const previousMuted = active.isMuted;
    const listeningDuringBroadcast = this.pluginListening?.session === active && this.sessionOpenedForBroadcast;
    if (mutedBroadcast && !previousMuted) {
      active.mute(true);
    } else if (options.capturePolicy === "duplex" && previousMuted) {
      this.sessionOpenedForBroadcast = false;
      active.mute(false);
    }

    // Re-clear any broadcast standby timer that may have been armed concurrently while awaiting opening.
    this.clearBroadcastHoldTimer();
    this.broadcastRequests++;
    return new Promise((resolve) => {
      const cancel = () => active.cancelNotice(notice);
      const notice: VoiceProactiveNotice = {
        id: `plugin_speak_${randomUUID()}`,
        voiceOnly: options.voiceOnly,
        spokenText: text,
        contextNote: options.contextNote,
        delivery: options.delivery ?? "when_idle",
        verbatim: options.verbatim,
        respectQuietHours: options.respectQuietHours,
        onResult: (result) => {
          signal?.removeEventListener("abort", cancel);
          if (this.session === active) this.broadcastRequests--;
          if (mutedBroadcast && this.session === active && !active.isDisposed) {
            const listening = this.pluginListening;
            if (this.sessionOpenedForBroadcast && (listeningDuringBroadcast || listening?.session === active)) {
              if (listening?.session === active) {
                active.mute(false);
                active.holdIdleFor(listening.deadlineMs - Date.now());
              }
            } else if (listening?.session === active) {
              active.mute(previousMuted);
              if (!previousMuted) active.holdIdleFor(listening.deadlineMs - Date.now());
            } else if (options.closeToStandbyOnComplete) {
              this.scheduleBroadcastStandby(active, 600);
            } else if (this.sessionOpenedForBroadcast) {
              this.scheduleBroadcastStandby(active, Math.max(1_000, options.holdAliveMs ?? 15_000));
            } else if (!previousMuted) {
              active.mute(false);
            }
          }
          resolve(result);
        },
      };
      if (signal?.aborted) {
        notice.onResult?.(cancelled);
      } else {
        signal?.addEventListener("abort", cancel, { once: true });
        active.enqueueNotice(notice);
      }
    });
  }

  async enterStandby(sessionError = ""): Promise<void> {
    if (
      this.closed ||
      this.options.canAutoStandby?.() === false ||
      this.options.localTts?.isPlaybackActive?.() ||
      this.state.wakeNeedsConfiguration ||
      !this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness()) ||
      !this.state.wakeEnabled
    ) {
      return;
    }
    if (
      this.state.phase === "standby" ||
      this.standbyPreparing !== undefined ||
      this.standbyTtsAbort !== undefined ||
      this.state.phase === "speaking" ||
      (this.session !== undefined && !this.session.isDisposed)
    ) {
      return;
    }
    this.prewarmLocalAsrIfNeeded();

    const initial = this.readAudioStatus();
    if (initial.errorCode === "AUDIOFOCUS_LOSS") {
      this.failWake("wake.focus", nativeAudioFailure(initial));
      return;
    }
    const permission = initial.permission;
    if (permission !== "granted") {
      if (this.suppressAutoStandbyPrompt) {
        return;
      }
      const result =
        ["undetermined", "cancelled"].includes(permission) &&
        this.state.phase !== "permission"
          ? this.options.audio.requestPermission()
          : permission;
      if (result !== "granted") {
        if (result !== "undetermined") {
          this.options.audio.stop();
          this.publish({
            phase: "error",
            error:
              result === "cancelled"
                ? "@looi:runtimeMicrophoneRequestCancelledEnableVoiceWakeupAgain"
                : "@looi:runtimeMicrophoneAccessUnavailableEnableItInSystemSettings",
          });
          return;
        }
        this.publish({ phase: "permission", error: "@looi:runtimeAllowMicrophoneAccess" });
        const generation = ++this.standbyGeneration;
        if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
        this.standbyTimer = setTimeout(() => {
          if (this.isStandbyGeneration(generation) && this.state.wakeEnabled) {
            void this.enterStandby(sessionError);
          }
        }, PERMISSION_POLL_MS);
        return;
      }
    }

    if (initial.wakeFocus === "waiting") {
      this.waitForAudioFocus(sessionError);
      return;
    }

    const generation = ++this.standbyGeneration;
    this.standbyPreparing = generation;
    let startWakeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.cueStopTimer) {
        this.clearCueStopTimer();
        this.options.audio.stop();
      }
      const resumeFocus = initial.wakeFocus === "ready";
      startWakeTimer = setTimeout(() => {
        startWakeTimer = undefined;
        if (!this.isStandbyGeneration(generation) || this.standbyPreparing !== generation) return;
        ++this.standbyGeneration;
        this.standbyPreparing = undefined;
        this.failWake(
          "wake.start",
          createTimeoutError(
            "wake.start",
            `Voice wake engine did not start within ${START_WAKE_TIMEOUT_MS}ms`,
          ),
        );
      }, START_WAKE_TIMEOUT_MS);
      const started = await this.options.audio.startWake(this.options.audio.beginWake(), resumeFocus);
      if (startWakeTimer !== undefined) {
        clearTimeout(startWakeTimer);
        startWakeTimer = undefined;
      }
      if (!this.isStandbyGeneration(generation)) return;
      const status = this.readAudioStatus();
      if (!started) {
        if (status.wakeFocus) {
          this.waitForAudioFocus(sessionError);
        } else if (resumeFocus) {
          this.failWake("wake.focus", nativeAudioFailure(status));
        } else if (this.state.wakeEnabled) {
          this.clearStandbyTimer();
          this.standbyTimer = setTimeout(() => {
            if (this.isStandbyGeneration(generation) && this.state.wakeEnabled) {
              void this.enterStandby(sessionError);
            }
          }, STANDBY_RETRY_MS);
        }
        return;
      }
      if (status.wakeFocus) {
        this.failWake("wake.capture", nativeAudioFailure(status), true);
        this.waitForAudioFocus();
        return;
      }
      if (status.state !== "running" || status.captureMode !== "kws" || !status.kwsReady) {
        throw nativeAudioFailure(status);
      }
      if (this.wakeDoaTimer !== undefined) {
        clearTimeout(this.wakeDoaTimer);
        this.wakeDoaTimer = undefined;
      }
      this.clearStandbyTimer();
      this.standbyPreparing = undefined;
      this.publish({
        phase: "standby",
        muted: false,
        purpose: undefined,
        activeVoiceId: undefined,
        transcript: "",
        userTranscript: "",
        error: sessionError,
      });
      if (
        (this.prewarmActive ||
          this.isFastPathWakeEvalArmed() ||
          Boolean(this.options.intentRouter)) &&
        !sessionError &&
        !resumeFocus
      ) {
        this.prewarm();
      }
      this.syncWakeAckProfile();
      this.pollStandby(generation);
    } catch (error) {
      if (!this.isStandbyGeneration(generation)) return;
      const status = this.options.audio.status();
      const detail = error instanceof Error ? error.message : String(error);
      const cause = status.errorCode && status.error && detail.includes(status.error)
        ? nativeAudioFailure(status)
        : error;
      this.failWake("wake.start", cause);
    } finally {
      if (startWakeTimer !== undefined) {
        clearTimeout(startWakeTimer);
        startWakeTimer = undefined;
      }
      if (this.standbyPreparing === generation) this.standbyPreparing = undefined;
    }
  }

  async start(
    options: {
      fromWakeWord?: boolean;
      initialMuted?: boolean;
      openedForBroadcast?: boolean;
      connectDeadlineMs?: number;
      wakeEvalPromoted?: boolean;
      wakeEvalRewindFromSample16k?: number;
      wakeEvalEnrichBlocks?: readonly PluginTurnContextBlock[];
    } = {},
  ): Promise<void> {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.cancelWakeEval();
    this.abortStandbyTts();
    this.lastSessionFailure = undefined;
    this.clearBroadcastHoldTimer();
    this.clearProactiveFollowUpTimer();
    this.suppressAutoStandbyPrompt = false;
    this.prePreviewTranscript = undefined;
    const broadcastHold = options.initialMuted === true;
    const proactiveBroadcast = options.openedForBroadcast === true || broadcastHold;
    if (!proactiveBroadcast) {
      this.sessionOpenedForBroadcast = false;
      if (!this.pluginListening?.onTranscript) this.pluginListening = undefined;
      if (this.session?.sessionPurpose === "preview" && !this.session.isDisposed) {
        this.stop(undefined, "", false, true);
      }
      if (
        this.session &&
        this.session.sessionPurpose === "conversation" &&
        !this.session.isDisposed &&
        this.session.isMuted
      ) {
        this.session.mute(false);
      }
    }
    if (!["idle", "standby", "error", "permission"].includes(this.state.phase)) {
      return;
    }
    const isCascaded = this.providerId === "cascaded";
    const protocol = isCascaded ? undefined : this.requireRealtimeProtocol();
    const apiKey = protocol ? this.credentials.resolveApiKey(protocol.providerId) : "";
    if (protocol && !apiKey) throw new Error("@looi:configureVoiceKey");

    const selectedVoiceId = protocol
      ? this.credentials.voiceIdFor(protocol.providerId)
      : this.credentials.voiceIdFor("cascaded");
    const initialLanguage = this.options.defaultLanguage?.() ?? "zh-CN";
    const fromStandby = this.state.phase === "standby";

    ++this.standbyGeneration;
    this.bufferedWakeEvent = undefined;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    if (!fromStandby) this.stop(undefined, "", false, true);
    this.broadcastRequests = 0;
    this.broadcastPluginId = undefined;
    this.sessionOpenedForBroadcast = proactiveBroadcast;

    if (this.options.audio.status().permission !== "granted") {
      const permission = this.options.audio.requestPermission();
      if (permission !== "granted") {
        this.publish({
          phase: "permission",
          error: "@looi:runtimeAllowMicrophoneAccessThenTapLiveAgainIf",
        });
        return;
      }
    }

    const conversationId = this.options.conversationId?.() ?? this.conversationWindow.current();
    if (this.conversation?.id !== conversationId) {
      if (this.conversation) {
        this.contextLedger.clear();
        for (const stale of this.pendingNotices.splice(0)) {
          this.settleNotice(stale, "conversation_changed");
        }
      }
      this.conversation = { id: conversationId, messages: [], homeReferences: new VoiceHomeReferences() };
      this.options.onConversationUpdated?.(conversationId, []);
    }
    const history = [...this.conversation.messages];
    const home = this.options.home?.();
    const schedule = this.options.schedule?.();
    let wakeAckArmed = options.wakeEvalPromoted === true;
    let createdSession: VoiceSession | undefined;
    const armWakeAckOnce = () => {
      if (
        wakeAckArmed ||
        options.fromWakeWord !== true ||
        broadcastHold ||
        !createdSession ||
        this.session !== createdSession
      ) {
        return;
      }
      wakeAckArmed = true;
      this.syncWakeAckProfile(false);
      this.wakeAck.arm({
        mode: this.credentials.wakeAckMode,
        quietHours: this.options.isQuietHoursNow?.() === true,
        muted: broadcastHold,
        language: initialLanguage,
      });
    };
    const connectionId = `conn_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const sharedConversationHooks = {
      purpose: "conversation" as const,
      initialLanguage,
      initialContextNote: this.contextLedger.render(),
      getContextNote: () => this.contextLedger.render(),
      initialPluginContext: this.options.initialPluginContext
        ? this.options.initialPluginContext()
        : this.pluginContextNote,
      ambientContext: this.options.ambientContext,
      setExpression: this.options.setExpression,
      expressionResolver: this.options.expressionResolver,
      intelligentUi: this.intelligentUiPort,
      conversationId,
      connectionId,
      onUserSpeechStarted: (info: { readonly interruptedSpeaking: boolean }) => {
        this.clearProactiveFollowUpTimer();
        this.options.onUserSpeechStarted?.(info);
      },
      onWakeAudioObserved: (signal: { readonly rms?: number; readonly speechDetected?: boolean }) => {
        this.wakeAck.observeUserAudio(signal);
      },
      onWakeCaptureReady: armWakeAckOnce,
      idleSleepMs: this.options.resolveIdleSleepMs?.() ?? this.options.idleSleepMs,
      pluginVoiceTools: this.options.pluginVoiceTools?.(),
      evaluateVoiceToolCall: this.options.evaluateVoiceToolCall,
      transcriptReceiver: () => this.pluginListening?.onTranscript,
      evaluateVoiceUserTurn: this.options.evaluateVoiceUserTurn,
      assembleVoiceTurn: this.options.assembleVoiceTurn,
      sessionId: conversationId,
      history,
      onConversation: (messages: VoiceConversationMessage[]) => {
        if (this.conversation?.id !== conversationId) return;
        const retained = [...history, ...messages].slice(-80);
        let chars = retained.reduce((total, message) => total + message.content.length, 0);
        while (chars > 24_000 && retained.length > 1) chars -= retained.shift()!.content.length;
        this.conversation.messages = retained;
        this.options.onConversationUpdated?.(conversationId, retained);
      },
      initialMuted: broadcastHold,
      audio: this.options.audio,
      tracer: this.options.tracer,
      requestTask: this.options.requestTask,
      taskBridge: this.options.taskBridge,
      home: home ? { runtime: home, references: this.conversation.homeReferences } : undefined,
      schedule,
      isQuietHoursNow: this.options.isQuietHoursNow,
      onConversationActivity: () => {
        this.clearProactiveFollowUpTimer();
        this.conversationWindow.touch();
        this.options.onConversationActivity?.();
      },
      controlBody: this.options.controlBody,
      stopVoiceMotion: this.options.stopVoiceMotion,
      redactSecrets: this.options.redactSecrets,
      onAudioLevel: this.options.onAudioLevel,
    };

    const initialWaterfallNote = options.wakeEvalEnrichBlocks?.length
      ? options.wakeEvalEnrichBlocks
          .map((block) => block.text.trim())
          .filter(Boolean)
          .join("\n")
      : undefined;
    const sharedFastPathHooks = {
      intentRouter: this.options.intentRouter,
      fastPathEnabled: this.isFastPathWakeEvalArmed(),
      ...(options.wakeEvalRewindFromSample16k !== undefined
        ? { wakeEvalRewindFromSample16k: options.wakeEvalRewindFromSample16k }
        : {}),
      ...(initialWaterfallNote ? { initialTurnWaterfallNote: initialWaterfallNote } : {}),
      getAudioGeneration: () => this.latestAudioGeneration,
      acceptAudioGeneration: (gen: number) => this.acceptAudioGeneration(gen),
      onEmergencyStop: (gen: number, reason: string) => this.handleEmergencyStop(gen, reason),
    };

    const session: VoiceSession = isCascaded
      ? new CascadedVoiceSession({
          localTts: this.options.localTts,
          ...sharedConversationHooks,
          ...sharedFastPathHooks,
          fromWakeWord: options.fromWakeWord === true,
          onSystemTtsDone: (utteranceId) => this.wakeAck.notifySystemTtsDone(utteranceId),
          audio: this.createCascadedAudioObserver(this.options.audio),
          onConversationActivity: () => {
            this.updateCascadedStage({ activity: "thinking", ducking: false, interrupted: false });
            sharedConversationHooks.onConversationActivity();
          },
          config: this.credentials.cascadedConfig,
          credentials: this.credentials,
          vault: this.options.vault,
          llmModelManager: this.options.llmModelManager?.(),
          cascadedModelsDir: this.options.cascadedModelsDir,
          onStatePatch: (patch) => {
            if (this.session === session) {
              if (patch.phase === "speaking") this.wakeAck.markAssistantSpeaking();
              const prevPhase = this.state.phase;
              this.applyCascadedStatePatchToStage(prevPhase, patch);
              this.publish(patch.phase === "listening" ? { ...patch, wakeNeedsConfiguration: false } : patch);
            }
          },
          onSessionComplete: () => {
            if (this.session === session) this.endSession();
          },
          onSessionError: (message, failure) => {
            if (this.session === session) this.fail(message, failure);
          },
        })
      : new LiveVoiceSession({
          ...sharedConversationHooks,
          ...sharedFastPathHooks,
          ...(options.connectDeadlineMs !== undefined ? { connectDeadlineMs: options.connectDeadlineMs } : {}),
          apiKey,
          voiceId: selectedVoiceId,
          fromWakeWord: options.fromWakeWord === true,
          protocol: protocol!,
          connect: this.options.connect,
          fetch: this.options.fetch,
          takePrewarmedSocket: (url, headers) => this.socketPrewarmer.take(url, headers),
          onStatePatch: (patch) => {
            if (this.session === session) {
              if (patch.phase === "speaking") this.wakeAck.markAssistantSpeaking();
              this.publish(patch.phase === "listening" ? { ...patch, wakeNeedsConfiguration: false } : patch);
            }
          },
          onSessionComplete: () => {
            if (this.session === session) this.endSession();
          },
          onSessionError: (message, failure) => {
            if (this.session === session) this.fail(message, failure);
          },
        });
    createdSession = session;
    this.session = session;
    this.activeConnectionId = connectionId;
    this.activeConversationId = conversationId;
    if (options.wakeEvalPromoted !== true) {
      this.wakeAck.cancel("session_start");
    }
    this.wakeAck.pauseBackgroundSynthesis();
    await session.open();
    if (this.session === session && !session.isDisposed) {
      for (const notice of this.pendingNotices.splice(0)) {
        if (notice.contextNote) {
          this.contextLedger.record(notice.contextNote);
          session.updateContextNote(this.contextLedger.render(), true);
        }
        if (notice.respectQuietHours && this.options.isQuietHoursNow?.()) {
          if (this.state.phase !== "speaking") {
            this.options.audio.clearPlayback();
          }
          this.settleNotice(notice, "quiet_hours_suppressed");
          continue;
        }
        session.enqueueNotice(notice);
      }
    }
  }

  async preview(options: { voiceId?: string; sampleText?: string } = {}): Promise<void> {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    if (this.activeConnectionId) {
      this.intelligentUiPort?.cancelByConnection(this.activeConnectionId, "voice_preview");
    }
    const isCascaded = this.providerId === "cascaded";
    const protocol = isCascaded ? undefined : this.requireRealtimeProtocol();
    const apiKey = protocol ? this.credentials.resolveApiKey(protocol.providerId) : "";
    if (protocol && !apiKey) throw new Error("@looi:configureVoiceKey");

    let targetVoiceId = this.credentials.voiceIdFor(protocol ? protocol.providerId : "cascaded");
    if (options.voiceId !== undefined) {
      const candidate = options.voiceId.trim();
      if (!isCascaded && candidate && !/^[A-Za-z0-9_-]{1,256}$/.test(candidate)) {
        throw new Error("@looi:runtimeEnterAValidDoubaoSpeakerId");
      }
      targetVoiceId = candidate || targetVoiceId;
    }

    this.suppressAutoStandbyPrompt = true;
    const savedTranscript =
      this.prePreviewTranscript !== undefined
        ? this.prePreviewTranscript
        : this.state.transcript;
    const initialLanguage = this.options.defaultLanguage?.() ?? "zh-CN";
    ++this.standbyGeneration;
    this.bufferedWakeEvent = undefined;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    this.stop(undefined, "", true, true);
    this.prePreviewTranscript = savedTranscript;

    const session: VoiceSession = isCascaded
      ? new CascadedVoiceSession({
          localTts: this.options.localTts,
          purpose: "preview",
          previewText: options.sampleText,
          voiceIdOverride: targetVoiceId,
          config: this.credentials.cascadedConfig,
          credentials: this.credentials,
          vault: this.options.vault,
          llmModelManager: this.options.llmModelManager?.(),
          cascadedModelsDir: this.options.cascadedModelsDir,
          initialLanguage,
          audio: this.createCascadedAudioObserver(this.options.audio),
          tracer: this.options.tracer,
          redactSecrets: this.options.redactSecrets,
          onStatePatch: (patch) => {
            if (this.session === session) this.publish(patch);
          },
          onAudioLevel: this.options.onAudioLevel,
          onSessionComplete: () => {
            if (this.session === session) this.endSession();
          },
          onSessionError: (message, failure) => {
            if (this.session === session) this.fail(message, failure);
          },
        })
      : new LiveVoiceSession({
          apiKey,
          voiceId: targetVoiceId,
          purpose: "preview",
          previewText: options.sampleText,
          initialLanguage,
          fromWakeWord: false,
          protocol: protocol!,
          audio: this.options.audio,
          connect: this.options.connect,
          takePrewarmedSocket: (url, headers) => this.socketPrewarmer.take(url, headers),
          tracer: this.options.tracer,
          onStatePatch: (patch) => {
            if (this.session === session) this.publish(patch);
          },
          onAudioLevel: this.options.onAudioLevel,
          onSessionComplete: () => {
            if (this.session === session) this.endSession();
          },
          onSessionError: (message, failure) => {
            if (this.session === session) this.fail(message, failure);
          },
        });
    this.session = session;
    this.wakeAck.cancel("preview_start");
    this.wakeAck.pauseBackgroundSynthesis();
    await session.open();
  }

  async restartSession(): Promise<void> {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.stop();
    await this.start();
  }

  mute(value: boolean): void {
    if (value) this.wakeAck.cancel("muted");
    if (this.sessionOpenedForBroadcast) {
      this.clearBroadcastHoldTimer();
      this.sessionOpenedForBroadcast = false;
      if (!this.pluginListening?.onTranscript) this.pluginListening = undefined;
    }
    this.session?.mute(value);
  }

  interrupt(trigger: "manual" | "server_vad" = "manual"): void {
    this.wakeAck.cancel("interrupt");
    if (this.standbyTtsAbort) {
      this.abortStandbyTts();
      if (
        !this.closed &&
        !this.session &&
        this.state.wakeEnabled &&
        this.options.canAutoStandby?.() !== false &&
        this.credentials.isProviderReady(this.providerId, this.localVoiceReadiness())
      ) {
        void this.enterStandby();
      }
      return;
    }
    if (this.providerId === "cascaded" && this.state.phase === "speaking") {
      this.manualInterruptPending = true;
    }
    this.session?.interrupt(trigger);
  }

  /**
   * Plays a short magnetic attach / detach sound cue, sharing the active KWS/voice output
   * stream when running or opening a temporary output-only stream (no microphone prompt) when idle.
   */
  playDockCue(docked: boolean): void {
    if (
      this.closed ||
      this.state.phase === "speaking" ||
      this.state.phase === "connecting" ||
      this.state.phase === "permission"
    ) {
      return;
    }
    const audioRunning = this.readAudioStatus().state === "running";
    if (audioRunning && !this.cueStopTimer) {
      try {
        if (this.options.audio.playDockCue) {
          this.options.audio.playDockCue(docked);
        } else if (docked) {
          this.options.audio.playReadyCue();
        }
      } catch {
        // Ignore transient playback backpressure
      }
      return;
    }

    this.clearCueStopTimer();
    try {
      if (!audioRunning) {
        this.options.audio.start(false);
      }
      if (this.options.audio.playDockCue) {
        this.options.audio.playDockCue(docked);
      } else if (docked) {
        this.options.audio.playReadyCue();
      }
      const timer = setTimeout(() => {
        if (this.cueStopTimer === timer) {
          this.cueStopTimer = undefined;
        }
        if (
          !this.closed &&
          !this.session &&
          this.state.phase !== "standby"
        ) {
          try {
            this.options.audio.stop();
          } catch {}
        }
      }, 420);
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
      this.cueStopTimer = timer;
    } catch {
      this.clearCueStopTimer();
      if (!this.session && this.state.phase !== "standby") {
        try {
          this.options.audio.stop();
        } catch {}
      }
    }
  }

  stopIdleCue(): void {
    this.socketPrewarmer.invalidate();
    const hadTimer = Boolean(this.cueStopTimer);
    this.clearCueStopTimer();
    if (hadTimer && !this.session && this.state.phase === "idle") {
      try {
        this.options.audio.stop();
      } catch {}
    }
  }

  private clearMediaStandby(): void {
    this.pendingMediaStandby = false;
    if (this.mediaStandbyTimer !== undefined) {
      clearTimeout(this.mediaStandbyTimer);
      this.mediaStandbyTimer = undefined;
    }
  }

  /** Allow the current voice tool to finish its spoken confirmation first. */
  yieldToMediaPlayback(): void {
    if (this.closed) return;
    if (this.state.phase === "connecting") {
      this.endSession();
      return;
    }
    if (this.state.phase !== "speaking" && this.state.phase !== "listening") return;
    this.clearMediaStandby();
    this.pendingMediaStandby = true;
    if (this.state.phase === "listening") this.scheduleMediaStandby(2_500);
  }

  private scheduleMediaStandby(delayMs: number): void {
    this.mediaStandbyTimer = setTimeout(() => {
      this.clearMediaStandby();
      if (!this.closed && this.state.phase === "listening") this.endSession();
    }, delayMs);
  }

  endSession(
    preserveError = "",
    standbyError = preserveError,
    failure?: ProactiveFailure,
  ): void {
    this.clearMediaStandby();
    ++this.standbyGeneration;
    this.cancelWakeEval();
    this.bufferedWakeEvent = undefined;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    this.clearBroadcastHoldTimer();
    this.clearProactiveFollowUpTimer();
    this.abortStandbyTts();
    this.wakeAck.cancel("session_stopped");
    this.wakeAck.pauseBackgroundSynthesis();
    this.finishBroadcastHandshake(
      preserveError
        ? new Error(preserveError)
        : Object.assign(new Error("broadcast_aborted"), {
            stage: "voice.prepare",
            code: "ERR_BROADCAST_ABORTED",
          }),
    );
    this.sessionOpenedForBroadcast = false;
    this.pluginListening = undefined;
    const active = this.session;
    const wasPreview = active?.sessionPurpose === "preview";
    const clearedPreviewSubtitles = wasPreview ? { transcript: "", userTranscript: "" } : undefined;
    this.prePreviewTranscript = undefined;
    const prevConnectionId = this.activeConnectionId;
    this.activeConnectionId = "";
    this.activeConversationId = "";
    if (prevConnectionId) {
      this.intelligentUiPort?.cancelByConnection(prevConnectionId, "voice_disconnected");
    }
    this.session = undefined;
    if (active) {
      for (const pending of active.takePendingNotices()) {
        if (pending.onResult || pending.connectionId) {
          this.settleNotice(pending, preserveError || "session_ended", failure);
        } else {
          this.pushPendingNotice(pending);
        }
      }
      active.dispose(
        preserveError ? "immediate" : "graceful",
        preserveError || undefined,
        failure,
      );
    } else {
      this.options.audio.clearPlayback();
      this.options.onAudioLevel?.(0);
    }
    if (wasPreview) {
      if (!this.options.audio.status().wakeFocus) this.options.audio.stop();
      this.options.onAudioLevel?.(0);
    }
    (this.options.onSessionEnd ?? this.options.cancelTask)?.();
    this.resetCascadedStage();
    const canResumeWake =
      this.state.wakeEnabled &&
      !this.options.localTts?.isPlaybackActive?.() &&
      !this.closed &&
      this.options.canAutoStandby?.() !== false &&
      (!wasPreview || this.options.audio.status().permission === "granted");
    const shouldRePrewarm =
      this.prewarmActive && !this.closed && !preserveError && !standbyError;
    if (canResumeWake) {
      this.publish({
        phase: preserveError ? "error" : "idle",
        muted: false,
        purpose: undefined,
        activeVoiceId: undefined,
        ...(clearedPreviewSubtitles ?? {}),
        ...(preserveError ? { error: preserveError } : {}),
      });
      void this.enterStandby(standbyError);
      if (shouldRePrewarm) {
        this.prewarm();
      }
    } else {
      this.stop(wasPreview ? "" : undefined, preserveError, false, shouldRePrewarm);
      if (shouldRePrewarm) {
        this.prewarm();
      }
    }
  }

  /** Cancel pending or active local wake without ending a live conversation. */
  stopStandby(): void {
    this.prewarmActive = false;
    this.socketPrewarmer.invalidate();
    if (this.standbyPreparing !== undefined || this.standbyTimer !== undefined ||
        ["standby", "permission"].includes(this.state.phase)) {
      this.stop();
    }
  }

  stop(
    restoredTranscriptOverride?: string,
    error = "",
    preparingPreview = false,
    preservePrewarmed = false,
    failure?: ProactiveFailure,
  ): void {
    this.clearMediaStandby();
    ++this.standbyGeneration;
    this.standbyPreparing = undefined;
    this.cancelWakeEval();
    this.bufferedWakeEvent = undefined;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    this.clearBroadcastHoldTimer();
    this.clearProactiveFollowUpTimer();
    this.abortStandbyTts();
    this.wakeAck.cancel("session_stopped");
    this.wakeAck.pauseBackgroundSynthesis();
    if (!preservePrewarmed) {
      this.prewarmActive = false;
      this.socketPrewarmer.invalidate();
    }
    this.finishBroadcastHandshake(
      error
        ? new Error(error)
        : Object.assign(new Error("broadcast_aborted"), {
            stage: "voice.prepare",
            code: "ERR_BROADCAST_ABORTED",
          }),
    );
    this.sessionOpenedForBroadcast = false;
    this.pluginListening = undefined;
    const active = this.session;
    const wasPreview = active?.sessionPurpose === "preview";
    const restoredTranscript =
      restoredTranscriptOverride !== undefined
        ? restoredTranscriptOverride
        : wasPreview
          ? ""
          : undefined;
    const clearedPreviewUserTranscript =
      wasPreview || restoredTranscriptOverride === "" ? { userTranscript: "" } : undefined;
    this.prePreviewTranscript = undefined;
    const prevConnectionId = this.activeConnectionId;
    this.activeConnectionId = "";
    this.activeConversationId = "";
    if (prevConnectionId) {
      this.intelligentUiPort?.cancelByConnection(prevConnectionId, "voice_disconnected");
    }
    this.session = undefined;
    if (active) {
      for (const pending of active.takePendingNotices()) {
        if (pending.onResult || pending.connectionId) {
          this.settleNotice(pending, error || "session_stopped", failure);
        } else {
          this.pushPendingNotice(pending);
        }
      }
      active.dispose("immediate", error || undefined, failure);
    }
    this.options.audio.stop();
    this.options.onAudioLevel?.(0);
    this.resetCascadedStage();
    (this.options.onSessionEnd ?? this.options.cancelTask)?.();
    this.publish({
      phase: error ? "error" : preparingPreview ? "connecting" : "idle",
      muted: false,
      purpose: preparingPreview ? "preview" : undefined,
      activeVoiceId: undefined,
      ...(restoredTranscript !== undefined ? { transcript: restoredTranscript } : {}),
      ...(clearedPreviewUserTranscript ?? {}),
      error: error || (this.state.wakeNeedsConfiguration && !preparingPreview ? this.state.error : ""),
    });
  }

  close(): void {
    this.closed = true;
    this.prewarmActive = false;
    this.fastPathIndexUnsub?.();
    this.fastPathIndexUnsub = undefined;
    this.cancelWakeEval();
    this.wakeAck.dispose();
    this.socketPrewarmer.close();
    this.stop();
    void this.modelManager?.cancel("sensevoice").catch(() => {});
    void this.modelManager?.cancel("whisper-small").catch(() => {});
    void this.modelManager?.cancel("whisper-turbo").catch(() => {});
    void this.modelManager?.cancel("zipformer").catch(() => {});
    this.modelSubscribers.clear();
    this.stageSubscribers.clear();
    for (const pending of this.pendingNotices.splice(0)) {
      this.settleNotice(pending, "runtime_closed");
    }
  }

  private settleNotice(
    notice: VoiceProactiveNotice,
    reason: string,
    failure?: ProactiveFailure,
  ): void {
    try {
      const effectiveReason = failure?.code ? String(failure.code) : reason;
      notice.onResult?.({
        completed: false,
        interruptedReason: effectiveReason,
        ...(failure
          ? {
              error: failure,
              deliveryEvidence: {
                noticeId: notice.id,
                pcmBytesEnqueued: 0,
                audioChunks: 0,
                naturalDrain: false,
                silentCompletion: false,
                interruptedReason: effectiveReason,
              },
            }
          : {}),
      });
    } catch {
      // Isolate notice settlement listener errors from VoiceRuntime teardown.
    }
  }

  private pushPendingNotice(notice: VoiceProactiveNotice): void {
    while (this.pendingNotices.length >= 16) {
      const evicted = this.pendingNotices.shift();
      if (evicted) this.settleNotice(evicted, "queue_overflow");
    }
    this.pendingNotices.push(notice);
  }

  private readAudioStatus(): VoiceAudioStatus {
    const status = this.options.audio.status();
    if (status.wakeWord && this.state.phase === "standby") {
      this.bufferedWakeEvent = {
        wakeWord: status.wakeWord,
        wakeSeq: status.wakeSeq,
        wakeDoa: status.wakeDoa,
        wakeDoaSeq: status.wakeDoaSeq,
      };
    }
    return status;
  }

  private pollStandby(generation: number): void {
    if (!this.isStandbyGeneration(generation) || this.state.phase !== "standby") {
      return;
    }
    const status = this.options.audio.status();
    if (status.state !== "running" || status.captureMode !== "kws" || !status.kwsReady) {
      if (status.errorCode === "ACTIVITY_PAUSED") {
        this.stop();
        return;
      }
      this.failWake("wake.capture", nativeAudioFailure(status), Boolean(status.wakeFocus));
      if (status.wakeFocus) void this.enterStandby(this.state.error);
      return;
    }
    const buffered = this.bufferedWakeEvent;
    this.bufferedWakeEvent = undefined;
    const wakeWord = status.wakeWord || buffered?.wakeWord;
    if (!wakeWord && this.options.audio.drainFastpathEvents) {
      const standbyEvents = this.options.audio.drainFastpathEvents();
      const estops = standbyEvents.filter((ev) => ev.kind === "emergency_stop");
      if (estops.length > 0) {
        const latest = estops.reduce((best, cur) =>
          cur.generation >= best.generation ? cur : best,
        );
        this.handleEmergencyStop(latest.generation, latest.reason || "estop");
      }
    }
    if (wakeWord) {
      const detectedAtMs = Date.now();
      const wakeSeq = (status.wakeWord ? status.wakeSeq : buffered?.wakeSeq) ?? 0;
      const initialDoa = (status.wakeWord ? status.wakeDoa : buffered?.wakeDoa) ?? null;
      const initialDoaSeq =
        (status.wakeWord ? status.wakeDoaSeq : buffered?.wakeDoaSeq) ??
        (initialDoa ? wakeSeq : 0);
      this.lastAudioStatus = status;
      logVoiceDiag(
        "wake_detected",
        {
          wakeSeq,
          fastPathEval: this.isFastPathWakeEvalArmed(),
          wakeAckMode: this.credentials.wakeAckMode,
          wakeDoaEnabled: this.state.wakeAutoTurnEnabled !== false,
        },
        status,
      );

      if (this.isFastPathWakeEvalArmed()) {
        this.startWakeEval();
      } else {
        // Classic path when Fast-Path native bridge/index is not armed.
        void this.start({ fromWakeWord: true }).catch((error) => {
          if (!this.closed && this.state.phase === "standby" && !this.session) {
            this.failWake("wake.start", error);
          }
        });
      }

      if (initialDoa || wakeSeq === 0 || this.state.wakeAutoTurnEnabled === false) {
        const matchedDoa =
          initialDoa && (initialDoaSeq === 0 || initialDoaSeq === wakeSeq) ? initialDoa : undefined;
        this.dispatchWakeDetected({ wakeWord, wakeDoa: matchedDoa, detectedAtMs });
      } else {
        this.awaitAsyncWakeDoa(wakeWord, wakeSeq, detectedAtMs);
      }
      return;
    }
    this.standbyTimer = setTimeout(() => this.pollStandby(generation), STANDBY_POLL_MS);
  }

  private cancelWakeEval(): void {
    ++this.wakeEvalSeq;
    if (this.wakeEvalTimer !== undefined) {
      clearTimeout(this.wakeEvalTimer);
      this.wakeEvalTimer = undefined;
    }
    if (this.wakeEvalAbort) {
      const abort = this.wakeEvalAbort;
      this.wakeEvalAbort = undefined;
      abort.abort();
    }
  }

  private resumeStandbyPollingAfterWakeEval(): void {
    if (this.closed || this.session || this.state.phase !== "standby") return;
    const status = this.options.audio.status();
    if (status.state !== "running" || status.captureMode !== "kws" || !status.kwsReady) {
      void this.enterStandby();
      return;
    }
    const nextGen = ++this.standbyGeneration;
    this.clearStandbyTimer();
    this.standbyTimer = setTimeout(() => this.pollStandby(nextGen), STANDBY_POLL_MS);
  }

  private speakZeroWsLocalConfirmation(replyText: string): void {
    const text = replyText.trim();
    if (!text) return;
    const language = this.options.defaultLanguage?.() ?? "zh-CN";
    if (this.options.audio.speakSystemTts) {
      try {
        this.options.audio.speakSystemTts(`fp_${randomUUID()}`, text, language);
        return;
      } catch {
        // Fall back to zero-WS local ready cue if system TTS is unavailable on this platform.
      }
    }
    try {
      this.options.audio.playReadyCue();
    } catch {
      // Never fail Fast-Path confirmation on transient cue backpressure.
    }
  }

  private startWakeEval(): void {
    this.cancelWakeEval();
    ++this.standbyGeneration;
    this.clearStandbyTimer();

    const evalSeq = ++this.wakeEvalSeq;
    const evalAbort = new AbortController();
    this.wakeEvalAbort = evalAbort;
    const language = this.options.defaultLanguage?.() ?? "zh-CN";
    this.syncWakeAckProfile(false);
    this.wakeAck.arm({
      mode: this.credentials.wakeAckMode,
      quietHours: this.options.isQuietHoursNow?.() === true,
      muted: false,
      language,
    });
    const deadlineMs = Date.now() + WAKE_EVAL_TIMEOUT_MS;
    let fallbackRewindSample16k: number | undefined;

    const promoteToSession = (opts: {
      rewindFromSample16k?: number;
      enrichBlocks?: readonly PluginTurnContextBlock[];
    }) => {
      if (this.closed || evalSeq !== this.wakeEvalSeq || this.state.phase !== "standby") return;
      this.cancelWakeEval();
      void this.start({
        fromWakeWord: true,
        wakeEvalPromoted: true,
        ...(opts.rewindFromSample16k !== undefined
          ? { wakeEvalRewindFromSample16k: opts.rewindFromSample16k }
          : {}),
        ...(opts.enrichBlocks?.length ? { wakeEvalEnrichBlocks: opts.enrichBlocks } : {}),
      }).catch((error) => {
        if (!this.closed && this.state.phase === "standby" && !this.session) {
          this.failWake("wake.start", error);
        }
      });
    };

    const tickWakeEval = () => {
      this.wakeEvalTimer = undefined;
      if (this.closed || evalSeq !== this.wakeEvalSeq || this.state.phase !== "standby") {
        return;
      }

      try {
        const packets = this.options.audio.drainCapture();
        let peak = 0;
        for (const pkt of packets) {
          if (fallbackRewindSample16k === undefined && Number.isFinite(pkt.timestampMs)) {
            fallbackRewindSample16k = Math.max(0, Math.floor(pkt.timestampMs * 16) - 4_800);
          }
          const rms = pcm16Rms(pkt.pcm);
          if (rms > peak) peak = rms;
          this.wakeAck.observeUserAudio({ rms });
        }
        if (packets.length > 0) {
          this.options.onAudioLevel?.(peak);
        }
      } catch {
        // Ignore transient capture drain errors during wake_eval.
      }

      const fpEvents: FastPathAudioEvent[] =
        this.options.audio.drainFastpathEvents?.() ?? [];

      // Always scan and process ALL emergency_stop events FIRST in the same batch.
      const estopEvents = fpEvents.filter((ev) => ev.kind === "emergency_stop");
      if (estopEvents.length > 0) {
        const latest = estopEvents.reduce((best, cur) =>
          cur.generation >= best.generation ? cur : best,
        );
        this.cancelWakeEval();
        this.handleEmergencyStop(latest.generation, latest.reason || "estop");
        this.resumeStandbyPollingAfterWakeEval();
        return;
      }

      for (const ev of fpEvents) {
        this.acceptAudioGeneration(ev.generation);

        if (ev.kind === "fastpath_hit") {
          if (ev.generation !== this.latestAudioGeneration) {
            continue;
          }
          this.wakeAck.cancel("fastpath_hit");
          this.cancelWakeEval();
          void this.handleWakeEvalFastpathHit(ev);
          return;
        }

        if (ev.kind === "fastpath_enrich") {
          this.wakeAck.observeUserAudio({ speechDetected: true });
          const blocks =
            this.options.intentRouter?.buildNativeEnrichBlocks(ev.topKJson, {
              reason: ev.reason,
            }) ?? [];
          promoteToSession({
            rewindFromSample16k: ev.rewindFromSample16k,
            enrichBlocks: blocks,
          });
          return;
        }

        if (ev.kind === "fastpath_miss") {
          // Only suppress wake acknowledgement when the user actually started speaking;
          // a 640ms `no_post_wake_speech` silence timeout means the user only said the wake word.
          if (ev.reason !== "no_post_wake_speech") {
            this.wakeAck.observeUserAudio({ speechDetected: true });
          }
          promoteToSession({ rewindFromSample16k: ev.rewindFromSample16k });
          return;
        }
      }

      if (Date.now() >= deadlineMs) {
        promoteToSession(
          fallbackRewindSample16k !== undefined
            ? { rewindFromSample16k: fallbackRewindSample16k }
            : {},
        );
        return;
      }

      this.wakeEvalTimer = setTimeout(tickWakeEval, WAKE_EVAL_TICK_MS);
    };

    this.wakeEvalTimer = setTimeout(tickWakeEval, WAKE_EVAL_TICK_MS);
  }

  private async handleWakeEvalFastpathHit(ev: FastPathAudioEvent): Promise<void> {
    const router = this.options.intentRouter;
    if (!router) {
      if (!this.closed && this.state.phase === "standby" && !this.session) {
        void this.start({
          fromWakeWord: true,
          wakeEvalPromoted: true,
          wakeEvalRewindFromSample16k: ev.rewindFromSample16k,
        }).catch((error) => {
          if (!this.closed && this.state.phase === "standby" && !this.session) {
            this.failWake("wake.start", error);
          }
        });
      }
      return;
    }

    const decision = await router.executeNativeMatch({
      utterance: ev.reason || ev.entityId,
      actionKind: ev.actionKind || undefined,
      entityId: ev.entityId,
      controlId: ev.controlId || undefined,
      valueJson: ev.valueJson || undefined,
      confidence: ev.confidence,
      generation: ev.generation,
    });
    if (this.closed || this.state.phase !== "standby" || this.session) return;

    if (decision.mode === "handled") {
      if (decision.spokenReply?.trim()) {
        this.speakZeroWsLocalConfirmation(decision.spokenReply);
      }
      this.resumeStandbyPollingAfterWakeEval();
      return;
    }

    void this.start({
      fromWakeWord: true,
      wakeEvalPromoted: true,
      wakeEvalRewindFromSample16k: ev.rewindFromSample16k,
      ...(decision.mode === "enrich" ? { wakeEvalEnrichBlocks: decision.contextBlocks } : {}),
    }).catch((error) => {
      if (!this.closed && this.state.phase === "standby" && !this.session) {
        this.failWake("wake.start", error);
      }
    });
  }

  private dispatchWakeDetected(event: {
    readonly wakeWord: string;
    readonly wakeDoa?: import("./types.js").VoiceAudioStatusWakeDoa;
    readonly detectedAtMs: number;
  }): void {
    const observer = this.options.onWakeDetected;
    if (!observer || this.closed) return;
    Promise.resolve()
      .then(() => observer(event))
      .catch(() => {
        // Isolate both synchronous throws and asynchronous Promise rejections from VoiceRuntime.
      });
  }

  private awaitAsyncWakeDoa(wakeWord: string, wakeSeq: number, detectedAtMs: number): void {
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    const deadlineMs = detectedAtMs + 80;
    const poll = () => {
      this.wakeDoaTimer = undefined;
      if (this.closed) return;
      let doa = this.options.audio.takeWakeDoa?.(wakeSeq) ?? null;
      if (!doa && !this.options.audio.takeWakeDoa) {
        const st = this.options.audio.status();
        if (st.wakeDoa && (st.wakeDoaSeq === undefined || st.wakeDoaSeq === 0 || st.wakeDoaSeq === wakeSeq)) {
          doa = st.wakeDoa;
        }
      }
      if (doa || Date.now() >= deadlineMs) {
        this.dispatchWakeDetected({
          wakeWord,
          wakeDoa: doa ?? undefined,
          detectedAtMs,
        });
        return;
      }
      this.wakeDoaTimer = setTimeout(poll, 5);
      (this.wakeDoaTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    };
    this.wakeDoaTimer = setTimeout(poll, 0);
    (this.wakeDoaTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }

  private waitForAudioFocus(sessionError = ""): void {
    const generation = ++this.standbyGeneration;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.standbyTimer = setTimeout(() => {
      if (!this.isStandbyGeneration(generation) || !this.state.wakeEnabled ||
          this.options.canAutoStandby?.() === false) return;
      const status = this.options.audio.status();
      if (status.wakeFocus) void this.enterStandby(sessionError);
      else if (status.errorCode === "ACTIVITY_PAUSED") this.stop();
      else this.failWake("wake.focus", nativeAudioFailure(status));
    }, PERMISSION_POLL_MS);
  }

  private failWake(defaultStage: string, error: unknown, recovering = false): void {
    const secret = this.credentials.resolveApiKey(this.providerId);
    const nativeStage = (error as { stage?: unknown } | null)?.stage;
    const stage = typeof nativeStage === "string" && nativeStage.startsWith("wake.") ? nativeStage : defaultStage;
    const failure = describeVoiceFailure(stage, error, secret);
    this.options.tracer?.start("voice.wake", "span", { traceId: "", traceName: "voice.wake" }).end({
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": failure.message,
      "langfuse.observation.metadata.failureStage": failure.stage,
      ...(failure.code ? { "langfuse.observation.metadata.errorCode": failure.code } : {}),
    });
    const message = `@looi:runtimeWakeStageFailed|${JSON.stringify({ stage, detail: failure.message })}`;
    if (!recovering) this.options.audio.stop();
    this.publish({ phase: "error", muted: false, error: message });
  }

  private fail(message: string, failure?: VoiceSessionFailure): void {
    this.lastSessionFailure = failure
      ? {
          stage: failure.stage,
          ...(failure.code !== undefined ? { code: failure.code } : {}),
          reason: failure.message || message,
        }
      : {
          stage: "voice.session",
          reason: message,
        };
    const cause = Object.assign(new Error(message), failure);
    this.finishBroadcastHandshake(cause);
    this.pluginListening?.fail?.(cause);
    const status = this.options.audio.status();
    const code = failure?.code;
    const audioCode = status.errorCode || (failure?.stage.startsWith("audio.") ? code : undefined);
    if (audioCode === "ACTIVITY_PAUSED") {
      this.stop();
      return;
    }
    const configurationRejected = code === "invalid_api_key" || code === "authentication_error" ||
      code === "401" || code === "403" ||
      (!code && failure?.stage === "provider.error" && this.state.phase === "connecting");
    if (configurationRejected) this.publish({ wakeNeedsConfiguration: true });
    if (audioCode === "AUDIOFOCUS_LOSS" || configurationRejected ||
        (status.permission !== "granted" && !status.wakeFocus)) {
      this.stop(undefined, message, false, false, this.lastSessionFailure);
      return;
    }
    this.endSession(
      message,
      code === "AUDIOFOCUS_LOSS_TRANSIENT" ? "" : message,
      this.lastSessionFailure,
    );
  }

  private isStandbyGeneration(generation: number): boolean {
    return !this.closed && generation === this.standbyGeneration;
  }

  private requireRealtimeProtocol(): RealtimeProtocolAdapter {
    if (!this.protocol) {
      throw Object.assign(
        new Error(`Realtime protocol is unavailable for provider ${this.providerId}`),
        { stage: "voice.protocol", code: "ERR_PROTOCOL_UNAVAILABLE" },
      );
    }
    return this.protocol;
  }

  private scheduleBroadcastStandby(active: VoiceSession, delayMs: number): void {
    if (this.broadcastRequests > 0) return;
    this.clearBroadcastHoldTimer();
    active.holdIdleFor(delayMs + 500);
    const timer = setTimeout(() => {
      if (this.broadcastHoldTimer === timer) {
        this.broadcastHoldTimer = undefined;
      }
      if (
        !this.closed &&
        this.session === active &&
        !active.isDisposed &&
        this.broadcastRequests === 0 &&
        this.pluginListening?.session !== active
      ) {
        this.sessionOpenedForBroadcast = false;
        this.endSession();
      }
    }, delayMs);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.broadcastHoldTimer = timer;
  }

  private clearBroadcastHoldTimer(): void {
    if (this.broadcastHoldTimer) clearTimeout(this.broadcastHoldTimer);
    this.broadcastHoldTimer = undefined;
  }

  private abortStandbyTts(): void {
    if (this.standbyTtsAbort) {
      const controller = this.standbyTtsAbort;
      this.standbyTtsAbort = undefined;
      controller.abort();
      this.options.audio.clearPlayback();
      this.wakeAckTts.stopSystemTts();
      this.options.onAudioLevel?.(0);
      if (!this.session && this.state.phase === "speaking") {
        this.sessionOpenedForBroadcast = false;
        this.publish({ phase: "idle", muted: false });
      }
    }
  }

  private armProactiveFollowUpWindow(active: VoiceSession, windowMs: number): void {
    this.clearProactiveFollowUpTimer();
    this.proactiveFollowUpSession = active;
    active.holdIdleFor(windowMs + 500);
    const timer = setTimeout(() => {
      if (this.proactiveFollowUpTimer === timer) {
        this.proactiveFollowUpTimer = undefined;
      }
      if (
        !this.closed &&
        this.session === active &&
        !active.isDisposed &&
        this.proactiveFollowUpSession === active
      ) {
        this.proactiveFollowUpSession = undefined;
        this.endSession();
      }
    }, windowMs);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    this.proactiveFollowUpTimer = timer;
  }

  private clearProactiveFollowUpTimer(): void {
    if (this.proactiveFollowUpTimer) clearTimeout(this.proactiveFollowUpTimer);
    this.proactiveFollowUpTimer = undefined;
    this.proactiveFollowUpSession = undefined;
  }

  private clearStandbyTimer(): void {
    if (this.standbyTimer) clearTimeout(this.standbyTimer);
    this.standbyTimer = undefined;
  }

  private clearCueStopTimer(): void {
    if (this.cueStopTimer) clearTimeout(this.cueStopTimer);
    this.cueStopTimer = undefined;
  }

  private requireCascadedModelManager(): CascadedModelManager {
    if (!this.modelManager) {
      throw new CascadedModelError(
        "model.disk_space",
        "ERR_CASCADED_MODELS_DIR_UNCONFIGURED",
        "Cascaded models directory is not configured",
      );
    }
    return this.modelManager;
  }

  private updateCascadedModelsSnapshot(
    raw: Record<CascadedModelId, ModelCardStatus>,
  ): CascadedModelsSnapshot {
    const activeModel = this.credentials.cascadedConfig.localAsrModel;
    const prevReady = this.cascadedModelsCache?.[activeModel]?.state === "ready";
    const mergeCard = (id: CascadedModelId): CascadedModelCardSnapshot => {
      const card = raw[id];
      const progress = this.modelProgress[id];
      if (!progress || card.state === "ready") return card;
      return {
        ...card,
        state: card.state === "verifying" || progress.state === "verifying" ? "verifying" : "downloading",
        installedBytes: Math.max(card.installedBytes, progress.downloadedBytes),
        missingBytes: Math.max(0, card.totalBytes - Math.max(card.installedBytes, progress.downloadedBytes)),
        progress,
      };
    };
    const next: CascadedModelsSnapshot = {
      sensevoice: mergeCard("sensevoice"),
      "whisper-small": mergeCard("whisper-small"),
      "whisper-turbo": mergeCard("whisper-turbo"),
      zipformer: mergeCard("zipformer"),
    };
    this.cascadedModelsCache = next;
    for (const listener of this.modelSubscribers) {
      try { listener(next); } catch {}
    }
    const nextReady = next[activeModel]?.state === "ready";
    if (prevReady !== nextReady && !this.closed) {
      this.refreshCredentials(this.state.wakeEnabled);
    }
    return next;
  }

  private emitDownloadingOverlay(modelId: CascadedModelId): void {
    const progress = this.modelProgress[modelId];
    if (!progress || !this.cascadedModelsCache) return;
    const prev = this.cascadedModelsCache[modelId];
    const downloaded = Math.min(prev.totalBytes, Math.max(prev.installedBytes, progress.downloadedBytes));
    const next: CascadedModelsSnapshot = {
      ...this.cascadedModelsCache,
      [modelId]: {
        ...prev,
        state: progress.state === "verifying" ? "verifying" : "downloading",
        installedBytes: downloaded,
        missingBytes: Math.max(0, prev.totalBytes - downloaded),
        lastError: undefined,
        progress,
      },
    };
    this.cascadedModelsCache = next;
    for (const listener of this.modelSubscribers) {
      try { listener(next); } catch {}
    }
  }

  private createCascadedAudioObserver(base: VoiceAudioPort): VoiceAudioPort {
    const observeEvents = (events: readonly import("./types.js").CascadedAudioEvent[]) => {
      for (const evt of events) {
        if (evt.kind === "gate_degraded") {
          this.updateCascadedStage({ gateDegradedReason: evt.reason || evt.stage || "gate.init" });
        } else if (evt.kind === "speech_start") {
          this.updateCascadedStage({ interrupted: false });
        } else if (evt.kind === "streaming_partial" && evt.text.trim()) {
          this.updateCascadedStage({ interrupted: false });
        }
      }
    };
    return {
      requestPermission: () => base.requestPermission(),
      start: (capture) => base.start(capture),
      beginWake: () => base.beginWake(),
      startWake: (ticket, resumeFocus) => base.startWake(ticket, resumeFocus),
      stop: () => base.stop(),
      enqueue: (pcm, rate) => base.enqueue(pcm, rate),
      ...(base.enqueueCue ? { enqueueCue: (pcm: Uint8Array, rate: number) => base.enqueueCue!(pcm, rate) } : {}),
      clearPlayback: () => base.clearPlayback(),
      setMuted: (muted) => base.setMuted(muted),
      setCaptureMode: (mode) => base.setCaptureMode(mode),
      playReadyCue: () => base.playReadyCue(),
      ...(base.playWakeSoftCue ? { playWakeSoftCue: () => base.playWakeSoftCue!() } : {}),
      ...(base.playWakeAckPcm
        ? { playWakeAckPcm: (pcm: Uint8Array, rate: number) => base.playWakeAckPcm!(pcm, rate) }
        : {}),
      ...(base.playDockCue ? { playDockCue: (docked: boolean) => base.playDockCue!(docked) } : {}),
      ...(base.setCascadedConfig ? { setCascadedConfig: (cfg: string) => base.setCascadedConfig!(cfg) } : {}),
      ...(base.setPlaybackGain
        ? {
            setPlaybackGain: (gainLinear: number, rampMs?: number) => {
              base.setPlaybackGain!(gainLinear, rampMs);
              this.updateCascadedStage({ ducking: gainLinear < 0.99 });
            },
          }
        : {}),
      ...(base.drainCascadedEvents
        ? {
            drainCascadedEvents: () => {
              const events = base.drainCascadedEvents!();
              observeEvents(events);
              return events;
            },
          }
        : {}),
      ...(base.pollCascadedTick
        ? {
            pollCascadedTick: () => {
              const snap = base.pollCascadedTick!();
              if (snap.events.length > 0) observeEvents(snap.events);
              return snap;
            },
          }
        : {}),
      ...(base.prewarmLocalAsr ? { prewarmLocalAsr: () => base.prewarmLocalAsr!() } : {}),
      ...(base.transcribeLocal
        ? { transcribeLocal: (wavOrPcm: Uint8Array, sampleRate: number) => base.transcribeLocal!(wavOrPcm, sampleRate) }
        : {}),
      ...(base.awaitLocalAsr
        ? { awaitLocalAsr: (utteranceId: string) => base.awaitLocalAsr!(utteranceId) }
        : {}),
      ...(base.cancelLocalAsr
        ? { cancelLocalAsr: (utteranceId: string) => base.cancelLocalAsr!(utteranceId) }
        : {}),
      ...(base.takeLocalAsrMetrics
        ? { takeLocalAsrMetrics: () => base.takeLocalAsrMetrics!() }
        : {}),
      ...(base.speakSystemTts
        ? { speakSystemTts: (id: string, text: string, lang: string) => base.speakSystemTts!(id, text, lang) }
        : {}),
      ...(base.stopSystemTts ? { stopSystemTts: () => base.stopSystemTts!() } : {}),
      ...(base.setFastpathModel
        ? { setFastpathModel: (bytesOrBase64: Uint8Array | string) => base.setFastpathModel!(bytesOrBase64) }
        : {}),
      ...(base.pushFastpathIndex
        ? { pushFastpathIndex: (indexJson: string) => base.pushFastpathIndex!(indexJson) }
        : {}),
      ...(base.setFastpathHold
        ? { setFastpathHold: (enabled: boolean) => base.setFastpathHold!(enabled) }
        : {}),
      ...(base.drainFastpathEvents
        ? { drainFastpathEvents: () => base.drainFastpathEvents!() }
        : {}),
      ...(base.takeWakeRewindPackets
        ? { takeWakeRewindPackets: (fromSample16k: number) => base.takeWakeRewindPackets!(fromSample16k) }
        : {}),
      drainCapture: () => base.drainCapture(),
      status: () => base.status(),
    };
  }

  private resolveWakeAckProfile(): WakeAckProfile | null {
    const language = this.options.defaultLanguage?.() ?? "zh-CN";
    if (this.providerId === "cascaded") {
      try {
        const resolved = this.wakeAckTts.resolveTarget();
        const key: WakeAckVoiceKey = {
          providerId: "cascaded",
          channel: resolved.channel,
          model: resolved.model,
          voiceId: resolved.voiceId,
          ...(resolved.channel === "custom" ? { baseUrl: resolved.baseUrl } : {}),
          language,
        };
        if (resolved.channel === "system") {
          return { key, target: { kind: "system_tts", key } };
        }
        return {
          key,
          credentialFingerprint: wakeAckCredentialFingerprint(resolved.apiKey),
          target: {
            kind: "cascaded_cloud",
            key,
            tts: this.wakeAckTts,
            resolved,
            redactSecrets: this.options.redactSecrets,
          },
        };
      } catch {
        return null;
      }
    }
    const protocol = this.protocol;
    if (!protocol) return null;
    const apiKey = this.credentials.resolveApiKey(protocol.providerId);
    if (!apiKey) return null;
    const voiceId = this.credentials.voiceIdFor(protocol.providerId);
    const customBaseUrl = process.env.VOICE_BASE_URL?.trim();
    const key: WakeAckVoiceKey = {
      providerId: protocol.providerId,
      channel: protocol.providerId,
      model: protocol.model,
      voiceId,
      ...(customBaseUrl ? { baseUrl: customBaseUrl } : {}),
      language,
    };
    const injectedProtocol = this.options.protocol;
    const providerId = protocol.providerId;
    const createProtocol = () =>
      injectedProtocol && injectedProtocol.providerId === providerId && providerId !== "moss"
        ? injectedProtocol
        : createVoiceProtocol({
            providerId,
            baseUrl: process.env.VOICE_BASE_URL,
            model: process.env.VOICE_MODEL,
          });
    return {
      key,
      credentialFingerprint: wakeAckCredentialFingerprint(apiKey),
      target: {
        kind: "realtime",
        key,
        createProtocol,
        apiKey,
        connect: this.options.connect,
        fetch: this.options.fetch,
        redactSecrets: this.options.redactSecrets,
      },
    };
  }

  private syncWakeAckProfile(allowBackgroundSynth = true): void {
    if (this.closed) return;
    const profile = this.resolveWakeAckProfile();
    const allowSynthesize =
      allowBackgroundSynth &&
      Boolean(this.options.wakeAckCacheDir?.trim()) &&
      !this.session &&
      (this.state.phase === "idle" || this.state.phase === "standby");
    this.wakeAck.syncProfile(profile, {
      mode: this.credentials.wakeAckMode,
      allowSynthesize,
    });
  }

  private applyCascadedStatePatchToStage(prevPhase: VoiceState["phase"], patch: Partial<VoiceState>): void {
    if (patch.phase === "speaking") {
      this.manualInterruptPending = false;
      this.updateCascadedStage({ activity: "speaking", interrupted: false });
      return;
    }
    if (patch.phase === "listening") {
      const wasInterrupted =
        prevPhase === "speaking" &&
        (this.manualInterruptPending || "transcript" in patch);
      this.manualInterruptPending = false;
      this.updateCascadedStage({
        activity: "listening",
        ducking: false,
        interrupted: wasInterrupted,
      });
      if (wasInterrupted) {
        if (this.interruptedClearTimer) clearTimeout(this.interruptedClearTimer);
        const timer = setTimeout(() => {
          if (this.interruptedClearTimer === timer) this.interruptedClearTimer = undefined;
          if (!this.closed && this.cascadedStage.interrupted) {
            this.updateCascadedStage({ interrupted: false });
          }
        }, INTERRUPTED_BADGE_HOLD_MS);
        (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
        this.interruptedClearTimer = timer;
      }
      return;
    }
    if (patch.phase && patch.phase !== "connecting") {
      this.resetCascadedStage();
    }
  }

  private resetCascadedStage(): void {
    this.manualInterruptPending = false;
    if (this.interruptedClearTimer) clearTimeout(this.interruptedClearTimer);
    this.interruptedClearTimer = undefined;
    this.updateCascadedStage({ activity: "idle", ducking: false, interrupted: false });
  }

  private updateCascadedStage(patch: Partial<CascadedStageState>): void {
    const next: CascadedStageState = { ...this.cascadedStage, ...patch };
    if (
      next.activity === this.cascadedStage.activity &&
      next.ducking === this.cascadedStage.ducking &&
      next.interrupted === this.cascadedStage.interrupted &&
      next.gateDegradedReason === this.cascadedStage.gateDegradedReason
    ) {
      return;
    }
    this.cascadedStage = next;
    for (const listener of this.stageSubscribers) {
      try { listener(this.cascadedStageState()); } catch {}
    }
  }

  private isBroadcastReady(expected?: VoiceSession): boolean {
    if (this.closed) return false;
    const active = this.session;
    if (!active || active.isDisposed || active.sessionPurpose !== "conversation") return false;
    if (expected && active !== expected) return false;
    return this.state.phase === "listening" || this.state.phase === "speaking";
  }

  private ensureBroadcastHandshake(): { ready: Promise<void>; finish: (error?: Error) => void } {
    if (this.broadcastHandshake) return this.broadcastHandshake;
    let finish!: (error?: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve());
    });
    this.broadcastHandshake = { ready, finish };
    return this.broadcastHandshake;
  }

  private finishBroadcastHandshake(error?: Error): void {
    const handshake = this.broadcastHandshake;
    this.broadcastHandshake = undefined;
    handshake?.finish(error);
  }

  private publish(patch: Partial<VoiceState>): void {
    if (this.pendingMediaStandby && patch.phase && patch.phase !== this.state.phase) {
      this.clearMediaStandby();
      if (patch.phase === "speaking" || patch.phase === "listening") {
        this.pendingMediaStandby = true;
        if (patch.phase === "listening") this.scheduleMediaStandby(0);
      }
    }
    if (patch.phase === "listening") this.finishBroadcastHandshake();
    const next: VoiceState = { ...this.state, ...patch };
    if (patch.error && patch.phase !== "standby") {
      next.errorSeq = (this.state.errorSeq ?? 0) + 1;
    }
    if (this.sessionOpenedForBroadcast) {
      next.broadcast = true;
    } else {
      delete next.broadcast;
    }
    this.state = next;
    this.options.onState(this.snapshot());
  }
}

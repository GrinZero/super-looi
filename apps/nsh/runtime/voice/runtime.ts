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
import { createVoiceToolDefinitions } from "./tools/definitions.js";
import { VoiceHomeReferences } from "./tools/home.js";
import { describeVoiceFailure, nativeAudioFailure } from "./failure.js";
import type { VoiceConversationMessage, VoiceSessionFailure } from "@super-looi/runtime/telemetry";
import {
  createVoiceProtocol,
  type RealtimeProtocolAdapter,
} from "./protocol.js";
import type {
  VoiceAudioPort,
  VoiceProactiveNotice,
  VoiceRuntimeOptions,
  VoiceState,
} from "./types.js";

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
const PERMISSION_POLL_MS = 250;
const MODEL_PROGRESS_THROTTLE_MS = 100;
const INTERRUPTED_BADGE_HOLD_MS = 3_000;
const DEFAULT_BROADCAST_HOLD_MS = 20_000;
const BROADCAST_CONNECT_DEADLINE_MS = 8_000;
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
  private providerId: string;
  private protocol?: RealtimeProtocolAdapter;
  private state: VoiceState;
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
  private cachedPreviewInput?: Uint8Array;
  private previewInputLoad?: Promise<Uint8Array>;
  private wakeDoaTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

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
  }

  private isLocalAsrReady(): boolean {
    if (!this.modelManager) return true;
    return this.cascadedModelsCache?.sensevoice.state === "ready";
  }

  configuration(): VoiceConfigurationSnapshot {
    return this.credentials.configuration(this.providerId, {
      isLocalAsrReady: this.isLocalAsrReady(),
    });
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
      this.credentials.isProviderReady(this.providerId, { isLocalAsrReady: this.isLocalAsrReady() })
    ) {
      void this.enterStandby();
    }
    this.prewarm();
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
  }

  clearCredentials(): void {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.suppressAutoStandbyPrompt = false;
    this.credentials.clearApiKey(this.providerId);
    this.publish({ wakeNeedsConfiguration: false });
    this.stop();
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
      this.credentials.isProviderReady(this.providerId, { isLocalAsrReady: this.isLocalAsrReady() }) &&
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

  /**
   * Queues a proactive notice (`WHEN_IDLE`) if a live conversation is active;
   * always persists `notice.contextNote` so subsequent sessions retain the receipt.
   */
  enqueueNotice(notice: VoiceProactiveNotice): void {
    if (this.closed) {
      this.settleNotice(notice, "runtime_closed");
      return;
    }
    if (notice.contextNote) {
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
   * Zero-billing cold-start prewarm: for realtime providers, opens a naked
   * WebSocket (DNS + TCP + TLS + WS Upgrade only, zero session/audio frames,
   * 15s idle TTL); for cascaded local ASR, prewarms the native SenseVoice runtime.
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
            pausePreset: cfg.pausePreset,
            streamingEnabled: cfg.streamingSubtitleEnabled,
            senseVoiceDir: `${modelsDir}/sensevoice`,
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
      this.options.audio.status().permission !== "granted" ||
      !this.credentials.isProviderReady(this.providerId, { isLocalAsrReady: this.isLocalAsrReady() })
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
    const permission = this.options.audio.status().permission;
    const reason = this.closed ? "voice_closed"
      : permission !== "granted" ? `microphone_permission_${permission}`
      : this.session?.sessionPurpose === "preview" ? "voice_preview_active"
      : !this.credentials.isProviderReady(this.providerId, { isLocalAsrReady: this.isLocalAsrReady() }) ? "voice_provider_unconfigured"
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
      const finished = onTranscript ? new Promise<void>((resolve, reject) => {
        fail = reject;
        signal.addEventListener("abort", () => resolve(), { once: true });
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
      if (!active.isMuted) active.holdIdleFor(deadlineMs - Date.now());
      signal.addEventListener("abort", () => {
        if (this.pluginListening !== listening) return;
        this.pluginListening = undefined;
        if (this.session !== active || active.isDisposed) return;
        if (ownsMic && this.sessionOpenedForBroadcast) {
          active.mute(true);
          this.scheduleBroadcastStandby(active, 20_000);
        }
      }, { once: true });
      await Promise.all([opening, finished]);
      return;
    }
    await opening;
  }

  /**
   * Speaks proactive plugin text with playback-completion synchronization.
   * Resolves `{ completed: true }` only when hardware audio playback drains,
   * or `{ completed: false, interruptedReason }` if interrupted, closed, or inactive.
   */
  async speak(options: {
    pluginId?: string;
    spokenText: string;
    contextNote?: string;
    delivery?: "when_idle" | "interrupt";
    capturePolicy?: "inherit" | "duplex" | "muted_broadcast";
    verbatim?: boolean;
    respectQuietHours?: boolean;
    holdAliveMs?: number;
    closeToStandbyOnComplete?: boolean;
    signal?: AbortSignal;
  }): Promise<{ readonly completed: boolean; readonly interruptedReason?: string }> {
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

    const mutedBroadcast = options.capturePolicy === "muted_broadcast";
    if (!this.session || this.session.sessionPurpose !== "conversation" || this.session.isDisposed) {
      if (!this.credentials.isProviderReady(this.providerId, { isLocalAsrReady: this.isLocalAsrReady() })) {
        return { completed: false, interruptedReason: "voice_provider_unconfigured" };
      }
      if (this.options.audio.status().permission !== "granted") {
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
          const detail = error instanceof Error ? error.message : String(error);
          return {
            completed: false,
            interruptedReason: detail ? `session_start_failed:${detail}` : "session_start_failed",
          };
        }
      }
    }

    const active = this.session;
    if (signal?.aborted) return cancelled;
    if (!active || active.sessionPurpose !== "conversation" || active.isDisposed) {
      const reason =
        this.state.error ||
        (this.state.phase === "permission"
          ? "microphone_permission_required"
          : "session_inactive");
      return { completed: false, interruptedReason: reason };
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
      this.state.wakeNeedsConfiguration ||
      !this.credentials.isProviderReady(this.providerId, { isLocalAsrReady: this.isLocalAsrReady() }) ||
      !this.state.wakeEnabled
    ) {
      return;
    }
    if (this.state.phase === "standby" || this.standbyPreparing !== undefined) return;
    this.prewarmLocalAsrIfNeeded();

    const initial = this.options.audio.status();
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
    try {
      if (this.cueStopTimer) {
        this.clearCueStopTimer();
        this.options.audio.stop();
      }
      const resumeFocus = initial.wakeFocus === "ready";
      const started = await this.options.audio.startWake(this.options.audio.beginWake(), resumeFocus);
      if (!this.isStandbyGeneration(generation)) return;
      const status = this.options.audio.status();
      if (!started) {
        if (status.wakeFocus) this.waitForAudioFocus(sessionError);
        else if (resumeFocus) this.failWake("wake.focus", nativeAudioFailure(status));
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
        error: sessionError,
      });
      if (this.prewarmActive && !sessionError && !resumeFocus) {
        this.prewarm();
      }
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
      if (this.standbyPreparing === generation) this.standbyPreparing = undefined;
    }
  }

  async start(options: { fromWakeWord?: boolean; initialMuted?: boolean; connectDeadlineMs?: number } = {}): Promise<void> {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.clearBroadcastHoldTimer();
    this.suppressAutoStandbyPrompt = false;
    this.prePreviewTranscript = undefined;
    const broadcastHold = options.initialMuted === true;
    if (!broadcastHold) {
      this.sessionOpenedForBroadcast = false;
      if (!this.pluginListening?.onTranscript) this.pluginListening = undefined;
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
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    if (!fromStandby) this.stop(undefined, "", false, true);
    this.broadcastRequests = 0;
    this.broadcastPluginId = undefined;
    this.sessionOpenedForBroadcast = broadcastHold;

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
    }
    const history = [...this.conversation.messages];
    const home = this.options.home?.();
    const schedule = this.options.schedule?.();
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
      onUserSpeechStarted: this.options.onUserSpeechStarted,
      idleSleepMs: this.options.idleSleepMs,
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
        this.conversationWindow.touch();
        this.options.onConversationActivity?.();
      },
      controlBody: this.options.controlBody,
      stopVoiceMotion: this.options.stopVoiceMotion,
      redactSecrets: this.options.redactSecrets,
      onAudioLevel: this.options.onAudioLevel,
    };

    const session: VoiceSession = isCascaded
      ? new CascadedVoiceSession({
          ...sharedConversationHooks,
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
          ...(options.connectDeadlineMs !== undefined ? { connectDeadlineMs: options.connectDeadlineMs } : {}),
          apiKey,
          voiceId: selectedVoiceId,
          fromWakeWord: options.fromWakeWord === true,
          protocol: protocol!,
          connect: this.options.connect,
          takePrewarmedSocket: (url, headers) => this.socketPrewarmer.take(url, headers),
          onStatePatch: (patch) => {
            if (this.session === session) {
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
    this.session = session;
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
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    this.stop(undefined, "", true, true);
    this.prePreviewTranscript = savedTranscript;

    let previewInput = this.options.previewInput;
    if (!isCascaded && protocol && protocol.providerId === "moss" && this.options.previewInput) {
      const cached = this.cachedPreviewInput;
      if (cached?.length) {
        previewInput = () => Promise.resolve(cached);
      } else {
        const inputPromise = this.resolvePreviewInput();
        inputPromise.catch(() => {});
        previewInput = () => inputPromise;
        // Overlap cold preview PCM loading with zero-billing naked WebSocket connect.
        this.prewarm();
      }
    }

    const session: VoiceSession = isCascaded
      ? new CascadedVoiceSession({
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
          previewInput,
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
    await session.open();
  }

  async restartSession(): Promise<void> {
    if (this.closed) throw new Error("@looi:runtimeVoiceClosed");
    this.stop();
    await this.start();
  }

  mute(value: boolean): void {
    if (this.sessionOpenedForBroadcast) {
      this.clearBroadcastHoldTimer();
      this.sessionOpenedForBroadcast = false;
      if (!this.pluginListening?.onTranscript) this.pluginListening = undefined;
    }
    this.session?.mute(value);
  }

  interrupt(trigger: "manual" | "server_vad" = "manual"): void {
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
    const audioRunning = this.options.audio.status().state === "running";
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

  endSession(preserveError = "", standbyError = preserveError): void {
    ++this.standbyGeneration;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    this.clearBroadcastHoldTimer();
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
    const restoredTranscript =
      wasPreview && this.prePreviewTranscript !== undefined
        ? this.prePreviewTranscript
        : undefined;
    this.prePreviewTranscript = undefined;
    this.session = undefined;
    if (active) {
      for (const pending of active.takePendingNotices()) {
        if (pending.onResult) {
          this.settleNotice(pending, preserveError || "session_ended");
        } else {
          this.pushPendingNotice(pending);
        }
      }
      active.dispose(preserveError ? "immediate" : "graceful", preserveError || undefined);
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
        ...(restoredTranscript !== undefined ? { transcript: restoredTranscript } : {}),
        ...(preserveError ? { error: preserveError } : {}),
      });
      void this.enterStandby(standbyError);
      if (shouldRePrewarm) {
        this.prewarm();
      }
    } else {
      this.stop(restoredTranscript, preserveError, false, shouldRePrewarm);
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
  ): void {
    ++this.standbyGeneration;
    this.standbyPreparing = undefined;
    if (this.wakeDoaTimer !== undefined) {
      clearTimeout(this.wakeDoaTimer);
      this.wakeDoaTimer = undefined;
    }
    this.clearStandbyTimer();
    this.clearCueStopTimer();
    this.clearBroadcastHoldTimer();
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
    const restoredTranscript =
      restoredTranscriptOverride !== undefined
        ? restoredTranscriptOverride
        : active?.sessionPurpose === "preview" && this.prePreviewTranscript !== undefined
          ? this.prePreviewTranscript
          : undefined;
    this.prePreviewTranscript = undefined;
    this.session = undefined;
    if (active) {
      for (const pending of active.takePendingNotices()) {
        if (pending.onResult) {
          this.settleNotice(pending, error || "session_stopped");
        } else {
          this.pushPendingNotice(pending);
        }
      }
      active.dispose("immediate", error || undefined);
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
      error: error || (this.state.wakeNeedsConfiguration && !preparingPreview ? this.state.error : ""),
    });
  }

  close(): void {
    this.closed = true;
    this.prewarmActive = false;
    this.cachedPreviewInput = undefined;
    this.previewInputLoad = undefined;
    this.socketPrewarmer.close();
    this.stop();
    void this.modelManager?.cancel("sensevoice").catch(() => {});
    void this.modelManager?.cancel("zipformer").catch(() => {});
    this.modelSubscribers.clear();
    this.stageSubscribers.clear();
    for (const pending of this.pendingNotices.splice(0)) {
      this.settleNotice(pending, "runtime_closed");
    }
  }

  private resolvePreviewInput(): Promise<Uint8Array> {
    if (this.cachedPreviewInput?.length) {
      return Promise.resolve(this.cachedPreviewInput);
    }
    if (this.previewInputLoad) {
      return this.previewInputLoad;
    }
    const loader = this.options.previewInput;
    if (!loader) {
      return Promise.resolve(new Uint8Array(0));
    }
    const pending = loader().then(
      (pcm) => {
        if (this.previewInputLoad === pending) this.previewInputLoad = undefined;
        if (!this.closed && pcm.length > 0) {
          this.cachedPreviewInput = pcm;
        }
        return pcm;
      },
      (error) => {
        if (this.previewInputLoad === pending) this.previewInputLoad = undefined;
        throw error;
      },
    );
    this.previewInputLoad = pending;
    return pending;
  }

  private settleNotice(notice: VoiceProactiveNotice, reason: string): void {
    try {
      notice.onResult?.({ completed: false, interruptedReason: reason });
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
      if (status.wakeFocus) void this.enterStandby();
      return;
    }
    if (status.wakeWord) {
      const detectedAtMs = Date.now();
      const wakeWord = status.wakeWord;
      const wakeSeq = status.wakeSeq ?? 0;
      const initialDoa = status.wakeDoa ?? null;
      const initialDoaSeq = status.wakeDoaSeq ?? (initialDoa ? wakeSeq : 0);

      // Start the voice conversation main chain immediately with zero blocking.
      void this.start({ fromWakeWord: true }).catch(() => {});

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

  private failWake(stage: string, error: unknown, recovering = false): void {
    const secret = this.credentials.resolveApiKey(this.providerId);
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
      this.stop(undefined, message);
      return;
    }
    this.endSession(message, code === "AUDIOFOCUS_LOSS_TRANSIENT" ? "" : message);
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
    const prevReady = this.cascadedModelsCache?.sensevoice.state === "ready";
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
      zipformer: mergeCard("zipformer"),
    };
    this.cascadedModelsCache = next;
    for (const listener of this.modelSubscribers) {
      try { listener(next); } catch {}
    }
    const nextReady = next.sensevoice.state === "ready";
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
    return {
      requestPermission: () => base.requestPermission(),
      start: (capture) => base.start(capture),
      beginWake: () => base.beginWake(),
      startWake: (ticket, resumeFocus) => base.startWake(ticket, resumeFocus),
      stop: () => base.stop(),
      enqueue: (pcm, rate) => base.enqueue(pcm, rate),
      clearPlayback: () => base.clearPlayback(),
      setMuted: (muted) => base.setMuted(muted),
      setCaptureMode: (mode) => base.setCaptureMode(mode),
      playReadyCue: () => base.playReadyCue(),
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
              for (const evt of events) {
                if (evt.kind === "gate_degraded") {
                  this.updateCascadedStage({ gateDegradedReason: evt.reason || evt.stage || "gate.init" });
                } else if (evt.kind === "speech_start") {
                  this.updateCascadedStage({ interrupted: false });
                } else if (evt.kind === "streaming_partial" && evt.text.trim()) {
                  this.updateCascadedStage({ interrupted: false });
                }
              }
              return events;
            },
          }
        : {}),
      ...(base.prewarmLocalAsr ? { prewarmLocalAsr: () => base.prewarmLocalAsr!() } : {}),
      ...(base.transcribeLocal
        ? { transcribeLocal: (wavOrPcm: Uint8Array, sampleRate: number) => base.transcribeLocal!(wavOrPcm, sampleRate) }
        : {}),
      ...(base.takeLocalAsrMetrics
        ? { takeLocalAsrMetrics: () => base.takeLocalAsrMetrics!() }
        : {}),
      ...(base.speakSystemTts
        ? { speakSystemTts: (id: string, text: string, lang: string) => base.speakSystemTts!(id, text, lang) }
        : {}),
      ...(base.stopSystemTts ? { stopSystemTts: () => base.stopSystemTts!() } : {}),
      drainCapture: () => base.drainCapture(),
      status: () => base.status(),
    };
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
    if (patch.phase === "listening") this.finishBroadcastHandshake();
    const next: VoiceState = { ...this.state, ...patch };
    if (this.sessionOpenedForBroadcast) {
      next.broadcast = true;
    } else {
      delete next.broadcast;
    }
    this.state = next;
    this.options.onState(this.snapshot());
  }
}

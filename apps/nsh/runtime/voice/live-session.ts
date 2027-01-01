import { resolveSpokenNotice, enqueueNotice, cancelNotice, takePendingNotices, canDispatchNotice, flushNoticeIfIdle } from "./live-notices.js";
import { applyMute, applyInterrupt, markResponseCancelled, finishResponseCancellation, flushStoppedPlayback } from "./live-interrupt.js";
import { handleEvent } from "./live-events.js";
import { handleTurnEvent, publishHistory, enterSpeaking } from "./live-turn-events.js";
import { tick, scheduleTick, sendAudio, pauseTurnTimers, startIdleTimer, startAwaitingTimer, startUserSpeakingWatchdog, remainingSilenceMs, resumeWaiting, clearTimers } from "./live-tick.js";
import type { LiveVoiceSessionOptions } from "./live-options.js";
export type { LiveVoiceSessionOptions } from "./live-options.js";
import { describeTool } from "@super-looi/runtime/agent/tool-inventory";
import { randomUUID } from "node:crypto";
import { type ConversationLanguage } from "@super-looi/runtime/agent/language";
import { NOOP_TRACER } from "@super-looi/runtime/telemetry";
import { VoiceAudioPipeline } from "./audio-pipeline.js";
import { voiceInstructions } from "./prompts.js";
import { createVoiceToolDefinitions } from "./tools/definitions.js";
import type { DeterministicPanelCommand } from "./tools/intelligent-ui.js";
import { createVoiceTools } from "./tools/index.js";
import { RealtimeAgent, RealtimeSession } from "@openai/agents-realtime";
import { NativeRealtimeTransport } from "./sdk-transport.js";
import { describeVoiceFailure, isTurnScopedVoiceStage } from "./failure.js";
import type { PluginVoiceTool } from "../plugins/contracts.js";
import type { IntentRouter } from "./intent-router.js";
import type { VoiceSession } from "./session.js";
import type { FastPathAudioEvent, VoiceProactiveNotice, VoiceSocket, VoiceState } from "./types.js";

export interface LiveSessionFastPathOptions {
  readonly intentRouter?: IntentRouter;
  readonly fastPathEnabled?: boolean;
  readonly wakeEvalRewindFromSample16k?: number;
  readonly initialTurnWaterfallNote?: string;
  readonly getAudioGeneration?: () => number;
  readonly acceptAudioGeneration?: (generation: number) => void;
  readonly onEmergencyStop?: (generation: number, reason: string) => void;
}

export type LiveVoiceSessionOptionsWithFastPath = LiveVoiceSessionOptions & LiveSessionFastPathOptions;

const CONNECT_DEADLINE_MS = 15_000;
const MOSS_MAX_INSTRUCTIONS_CHARS = 16_000;
const VOICE_INSTRUCTIONS_CACHE = new Map<string, string>();

function cachedVoiceInstructions(
  language: ConversationLanguage,
  continuing: boolean,
  includeIntelligentUi: boolean,
): string {
  const key = `${language}:${continuing ? 1 : 0}:${includeIntelligentUi ? 1 : 0}`;
  let cached = VOICE_INSTRUCTIONS_CACHE.get(key);
  if (cached === undefined) {
    cached = voiceInstructions(language, continuing, includeIntelligentUi);
    VOICE_INSTRUCTIONS_CACHE.set(key, cached);
  }
  return cached;
}

/**
 * Owns the complete lifecycle of one foreground Realtime WebSocket session,
 * including turn gating and `WHEN_IDLE` proactive background-task announcements.
 */
class SessionRuntime implements VoiceSession {
  readonly audioPipeline = new VoiceAudioPipeline();
  readonly transport: NativeRealtimeTransport;
  readonly agent: RealtimeAgent;
  readonly session: RealtimeSession;
  toolsRunning = 0;
  readonly noticeQueue: VoiceProactiveNotice[] = [];
  readonly seenNoticeIds = new Set<string>();
  readonly toolCallResponseIds = new Set<string>();
  conversationLanguage: ConversationLanguage;
  continuingLanguage = false;
  contextNote: string;
  contextNoteSynced = true;
  pluginContextNote: string;
  turnWaterfallNote = "";
  activeSpokenNotice?: VoiceProactiveNotice;
  activeSpokenNoticePcmBytes = 0;
  activeSpokenNoticeAudioChunks = 0;
  lastSessionFailure?: import("@super-looi/runtime/proactive").ProactiveFailure;
  noticeResponseRequested = false;
  readonly resolvedNoticeCallbacks = new WeakSet<VoiceProactiveNotice>();
  phase: "connecting" | "listening" | "speaking" = "connecting";
  muted = false;
  transcript = "";
  transcriptTurnOpen = false;
  transcriptResponseId = "";
  userTranscript = "";
  readonly purpose: "conversation" | "preview";
  turnActivity: "waiting_user" | "user_speaking" | "awaiting_reply" =
    "waiting_user";
  silenceSince = 0;
  idleHoldUntilMs = 0;
  utteranceReceiver?: (text: string) => boolean;
  readonly transcriptReceivers = new Map<string, ((text: string) => boolean) | undefined>();
  currentUtteranceTranscript = "";
  utteranceSeq = 0;
  evaluatedUtteranceSeq = -1;
  lastEvaluatedItemId = "";
  pendingAutoResponseCancel = false;
  pendingInstructionSync = false;
  pendingInstructionSyncStage = "context.update";
  pendingAmbientSync = false;
  private lastSyncedInstructions = "";
  private lastSyncedToolsSignature = "";
  private cachedToolsSignature = "";
  private instructionSyncScheduled = false;
  private scheduledInstructionSyncStage = "context.update";
  private readonly historyBlock: string;
  private renderedInstructions = "";
  private renderedLanguage: ConversationLanguage;
  private renderedContinuing = false;
  private renderedAmbient = "";
  private renderedPluginContext = "";
  private renderedWaterfall = "";
  private renderedContextNote = "";

  get socket(): VoiceSocket | undefined {
    return this.transport.socket;
  }
  get writeQueue(): Promise<void> {
    return this.transport.pendingWrites;
  }
  nextTickAt?: number;
  tickTimer?: ReturnType<typeof setTimeout>;
  preCaptureTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  awaitingTimer?: ReturnType<typeof setTimeout>;
  userSpeakingTimer?: ReturnType<typeof setTimeout>;
  speakingLastActivityAt = 0;
  speakingDrainStartedAt = 0;
  noticeResponseFinishedDuringDispatch = false;
  readonly sessionAbortController = new AbortController();
  private resolveOpenCancel?: () => void;

  readonly fastPathRewindQueue: Uint8Array[] = [];
  private fastPathRewindLoaded = false;
  fastPathHoldActive = false;
  fastPathHitPending = false;
  fastPathTurnResolved = false;
  private fastPathExecSeq = 0;

  audioWriting = false;
  dispatchingNotice = false;
  preCaptureActive = false;
  preCapturedFrames = 0;
  lastAudioStatus?: ReturnType<LiveVoiceSessionOptions["audio"]["status"]>;

  discardOutput = false;
  lastSettledCancelEventId = "";
  responseId = "";
  turnId = "";
  audioDoneTurn?: { responseId: string; turnId: string };
  cancelledResponses = new Set<string>();
  responseInProgress = false;
  serverResponseDone = false;
  cancelEventId = "";
  audioStartedResponseId = "";
  outputStreamDone = false;
  disposed = false;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly connectionId: string;
  ingressSeq = 0;
  activeUserTurnId = "";
  pendingRestrictedNoticeResponse = false;
  restrictedUntilNextUserTurn = false;
  readonly restrictedNoticeResponseIds = new Set<string>();
  readonly blockedToolCallIds = new Set<string>();
  readonly callIdToResponseId = new Map<string, string>();
  readonly responseToTurn = new Map<string, { readonly turnId: string; readonly ingressSeq: number }>();
  private readonly claimedPanelTurns = new Set<string>();
  private readonly panelTurnOutcomes = new Map<
    string,
    { readonly kind: "present" | "dismiss"; readonly promise: Promise<unknown> }
  >();
  readonly previousHomeChoices: string;
  connectStartedAt = 0;
  wsConnectedAt = 0;
  handshakeSentAt = 0;
  sessionReadyAt = 0;
  firstReplyAudioAt = 0;
  usedPrewarmedSocket = false;
  connectionStage = "websocket.connect";

  constructor(readonly options: LiveVoiceSessionOptionsWithFastPath) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.conversationId = options.conversationId ?? this.sessionId;
    this.connectionId = options.connectionId ?? `conn_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    if (options.initialTurnWaterfallNote?.trim()) {
      this.turnWaterfallNote = options.initialTurnWaterfallNote.trim();
    }
    const homeChoices = options.home?.references.lastPresented();
    this.previousHomeChoices = homeChoices?.length
      ? `重连前最后一组家居候选数据，按当时的返回顺序排列。用户继续选择时可参考这些引用，后续工具返回的候选优先。\n${JSON.stringify(homeChoices)}`
      : "";
    this.purpose = options.purpose ?? "conversation";
    this.muted = Boolean(options.initialMuted);
    this.conversationLanguage = options.initialLanguage;
    this.renderedLanguage = options.initialLanguage;
    this.contextNote = (options.initialContextNote ?? "").trim();
    this.pluginContextNote = (options.initialPluginContext ?? "").trim();
    this.historyBlock = options.history?.length
      ? `[Previous Voice Conversation]\n以下是重连前可见的语音对话，按发生顺序排列。回答历史追问时同时参考这些对话与任务回执，保留日期、时间和数字原文。\n${JSON.stringify(options.history)}`
      : "";
    this.transport = new NativeRealtimeTransport({
      protocol: options.protocol,
      voiceId: options.voiceId,
      purpose: this.purpose,
      sessionId: this.sessionId,
      fromWakeWord: options.fromWakeWord,
      tracer: options.tracer,
      connect: options.connect,
      takePrewarmedSocket: options.takePrewarmedSocket,
      stage: (stage) => {
        this.connectionStage = stage;
      },
      onMilestone: (milestone, atMs, meta) => {
        if (milestone === "ws_connected") {
          this.wsConnectedAt = atMs;
          if (meta?.prewarmedSocket !== undefined) {
            this.usedPrewarmedSocket = meta.prewarmedSocket;
          }
        } else if (milestone === "handshake_sent") {
          this.handshakeSentAt = atMs;
        }
      },
      onEvent: (event, raw) => this.handleEvent(event, raw),
      onInterrupt: () => this.applyInterrupt(),
      onMute: (value) => this.applyMute(value),
    });
    this.renderedInstructions = this.renderInstructions();
    this.agent = new RealtimeAgent({
      name: "LOOI",
      instructions: this.renderedInstructions,
      tools: this.buildSessionTools(options.pluginVoiceTools),
    });
    this.cachedToolsSignature = this.toolsSignature();
    this.session = new RealtimeSession(this.agent, {
      transport: this.transport,
      tracingDisabled: true,
    });
    this.session.on("error", ({ error }) => {
      const stage =
        error && typeof error === "object" && "stage" in error
          ? String(error.stage)
          : "sdk.session";
      this.failWithCause(stage, error);
    });
    this.session.on("agent_tool_start", () => {
      this.toolsRunning++;
      this.pauseTurnTimers();
    });
    this.session.on("agent_tool_end", () => {
      if (this.disposed) return;
      this.toolsRunning--;
      if (this.turnActivity !== "user_speaking") {
        this.turnActivity = "awaiting_reply";
        this.silenceSince = Date.now();
        this.startAwaitingTimer();
      }
    });
    this.session.on("history_updated", (history) =>
      this.publishHistory(history),
    );
  }

  registeredTools() {
    return this.agent.tools.filter((tool) => tool.type === "function").map(describeTool);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get sessionPurpose(): "conversation" | "preview" {
    return this.purpose;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  dropCancelledOnUserTurnNotices(): void {
    for (let i = this.noticeQueue.length - 1; i >= 0; i -= 1) {
      const queued = this.noticeQueue[i]!;
      if (queued.cancelOnUserTurn) {
        this.noticeQueue.splice(i, 1);
        this.resolveSpokenNotice(queued, {
          completed: false,
          interruptedReason: "superseded_by_user_turn",
        });
      }
    }
  }

  markRestrictedNoticeResponse(responseId: string): void {
    if (!responseId) return;
    this.restrictedNoticeResponseIds.add(responseId);
    while (this.restrictedNoticeResponseIds.size > 64) {
      const oldest = this.restrictedNoticeResponseIds.values().next().value;
      if (oldest !== undefined) this.restrictedNoticeResponseIds.delete(oldest);
    }
  }

  bindResponseToCurrentTurn(responseId: string): void {
    if (!responseId || this.responseToTurn.has(responseId)) return;
    const turnId = this.activeUserTurnId || `u_${this.ingressSeq || 1}`;
    this.responseToTurn.set(responseId, { turnId, ingressSeq: this.ingressSeq });
    while (this.responseToTurn.size > 64) {
      const oldest = this.responseToTurn.keys().next().value;
      if (oldest !== undefined) this.responseToTurn.delete(oldest);
    }
  }

  recordToolCallResponse(callId: string, responseId: string, block: boolean): void {
    if (!callId) return;
    if (responseId) {
      this.callIdToResponseId.set(callId, responseId);
      while (this.callIdToResponseId.size > 128) {
        const oldest = this.callIdToResponseId.keys().next().value;
        if (oldest !== undefined) this.callIdToResponseId.delete(oldest);
      }
    }
    if (block) {
      this.blockedToolCallIds.add(callId);
      while (this.blockedToolCallIds.size > 128) {
        const oldest = this.blockedToolCallIds.values().next().value;
        if (oldest !== undefined) this.blockedToolCallIds.delete(oldest);
      }
    }
  }

  isToolCallBlocked(
    _toolName: string,
    callId: string,
  ): { readonly code: string; readonly reason: string } | undefined {
    const mappedResponseId = callId ? this.callIdToResponseId.get(callId) : undefined;
    const restricted =
      this.restrictedUntilNextUserTurn ||
      (callId && this.blockedToolCallIds.has(callId)) ||
      (mappedResponseId && this.restrictedNoticeResponseIds.has(mappedResponseId)) ||
      this.pendingRestrictedNoticeResponse ||
      Boolean(
        this.activeSpokenNotice?.disallowTools ||
          this.activeSpokenNotice?.kind === "iui_choice" ||
          this.activeSpokenNotice?.kind === "iui_failure",
      );
    if (!restricted) return undefined;
    if (mappedResponseId) {
      this.markRestrictedNoticeResponse(mappedResponseId);
      this.transport.blockContinuationForResponse(mappedResponseId);
    } else if (this.responseId) {
      this.markRestrictedNoticeResponse(this.responseId);
      this.transport.blockContinuationForResponse(this.responseId);
    }
    this.restrictedUntilNextUserTurn = true;
    return {
      code: "ERR_TOOL_DISALLOWED_IN_NOTICE",
      reason: "Tools are disabled during panel choice acknowledgement turns",
    };
  }

  claimPanelTurn(turnKey: string): boolean {
    if (this.claimedPanelTurns.has(turnKey)) return false;
    this.claimedPanelTurns.add(turnKey);
    while (this.claimedPanelTurns.size > 64) {
      const oldest = this.claimedPanelTurns.values().next().value;
      if (oldest !== undefined) this.claimedPanelTurns.delete(oldest);
    }
    return true;
  }

  private buildIntelligentUiBinding(turnIdOverride?: string, ingressSeqOverride?: number) {
    if (!this.options.intelligentUi || this.purpose !== "conversation") return undefined;
    const resolveTurn = (callId?: string) => {
      if (turnIdOverride) {
        return { turnId: turnIdOverride, ingressSeq: ingressSeqOverride ?? this.ingressSeq };
      }
      const rid = callId ? this.callIdToResponseId.get(callId) : undefined;
      if (rid) {
        const mapped = this.responseToTurn.get(rid);
        if (mapped) return mapped;
      }
      if (this.responseId) {
        const mapped = this.responseToTurn.get(this.responseId);
        if (mapped) return mapped;
      }
      return {
        turnId: this.activeUserTurnId || this.turnId || `u_${this.ingressSeq || this.utteranceSeq}`,
        ingressSeq: this.ingressSeq,
      };
    };
    return {
      port: this.options.intelligentUi,
      conversationId: this.conversationId,
      connectionId: this.connectionId,
      locale: () => this.conversationLanguage,
      providerId: () => this.options.protocol.providerId,
      turnId: (callId?: string) => resolveTurn(callId).turnId,
      ingressSeq: (callId?: string) => resolveTurn(callId).ingressSeq,
      claimTurn: (key: string) => this.claimPanelTurn(key),
      getTurnOutcome: (key: string) => this.panelTurnOutcomes.get(key),
      setTurnOutcome: (
        key: string,
        outcome: { readonly kind: "present" | "dismiss"; readonly promise: Promise<unknown> },
      ) => {
        this.panelTurnOutcomes.set(key, outcome);
        while (this.panelTurnOutcomes.size > 64) {
          const oldest = this.panelTurnOutcomes.keys().next().value;
          if (oldest !== undefined) this.panelTurnOutcomes.delete(oldest);
        }
      },
    };
  }

  async executeDeterministicPanelCommand(
    cmd: DeterministicPanelCommand,
    turnId: string,
    ingressSeq?: number,
  ): Promise<{ executed: boolean; ok: boolean; spokenText?: string }> {
    const binding = this.buildIntelligentUiBinding(turnId, ingressSeq);
    if (!binding) return { executed: false, ok: false };
    const toolName = cmd.kind === "close" ? "dismiss_intelligent_ui" : "present_intelligent_ui";
    const defs = createVoiceToolDefinitions(
      {
        sessionId: this.sessionId,
        signal: this.sessionAbortController.signal,
        intelligentUi: binding,
        evaluateToolCall: this.options.evaluateVoiceToolCall,
        redactSecrets: this.options.redactSecrets,
      },
      this.options.apiKey,
    );
    const def = defs.find((d) => d.schema.name === toolName);
    if (!def) return { executed: false, ok: false };
    const args =
      cmd.kind === "close"
        ? { reason: "voice_command" }
        : { goal: cmd.goal, facts: "" };
    try {
      const res = (await def.execute(args, `${turnId}:${toolName}`, this.sessionAbortController.signal)) as
        | { status?: string; dismissed?: boolean; error?: { reason?: string } }
        | undefined;
      if (cmd.kind === "close") {
        return {
          executed: true,
          ok: true,
          spokenText:
            res?.dismissed === false
              ? this.conversationLanguage === "en-US"
                ? "There is no panel open right now."
                : "现在没有打开的面板。"
              : this.conversationLanguage === "en-US"
                ? "Closed the panel."
                : "好的，已收起面板。",
        };
      }
      if (res?.status === "failed") {
        return {
          executed: true,
          ok: false,
          spokenText:
            this.conversationLanguage === "en-US"
              ? "The panel could not open right now."
              : "现在没法打开面板，咱们直接说吧。",
        };
      }
      return {
        executed: true,
        ok: true,
        spokenText:
          this.conversationLanguage === "en-US"
            ? "Opening that panel on screen."
            : "正在屏幕上帮你准备面板。",
      };
    } catch {
      return {
        executed: true,
        ok: false,
        spokenText:
          this.conversationLanguage === "en-US"
            ? "The panel could not open right now."
            : "现在没法打开面板，咱们直接说吧。",
      };
    }
  }

  buildSessionTools(pluginTools?: readonly PluginVoiceTool[]) {
    if (this.purpose === "preview") return [];
    const intelligentUi = this.buildIntelligentUiBinding();
    return createVoiceTools(
      {
        sessionId: this.sessionId,
        signal: this.sessionAbortController.signal,
        requestTask: this.options.requestTask,
        taskBridge: this.options.taskBridge,
        home: this.options.home,
        schedule: this.options.schedule,
        ...(intelligentUi ? { intelligentUi } : {}),
        setExpression: this.options.setExpression,
        expressionResolver: this.options.expressionResolver,
        controlBody: this.options.controlBody,
        pluginTools,
        evaluateToolCall: this.options.evaluateVoiceToolCall,
        isToolCallBlocked: (toolName, callId) => this.isToolCallBlocked(toolName, callId),
        redactSecrets: this.options.redactSecrets,
        toolTraceContext: (callId) =>
          this.socket?.getToolTraceContext?.(callId),
      },
      this.options.apiKey,
    );
  }

  readonly resolveSpokenNotice = resolveSpokenNotice;
  readonly enqueueNotice = enqueueNotice;
  readonly cancelNotice = cancelNotice;
  readonly takePendingNotices = takePendingNotices;

  requestInstructionSync(stage: string): void {
    this.agent.instructions = this.renderInstructions();
    if (this.socket && this.phase !== "connecting") {
      this.pendingInstructionSync = false;
      if (stage !== "context.update" || !this.instructionSyncScheduled) {
        this.scheduledInstructionSyncStage = stage;
      }
      if (this.instructionSyncScheduled) return;
      this.instructionSyncScheduled = true;
      queueMicrotask(() => {
        const syncStage = this.scheduledInstructionSyncStage;
        this.instructionSyncScheduled = false;
        this.scheduledInstructionSyncStage = "context.update";
        if (this.disposed) return;
        if (!this.socket || this.phase === "connecting") {
          this.pendingInstructionSync = true;
          this.pendingInstructionSyncStage = syncStage;
          return;
        }
        void this.syncInstructions().catch((error) => {
          this.failWithCause(syncStage, error);
        });
      });
    } else {
      this.pendingInstructionSync = true;
      this.pendingInstructionSyncStage = stage;
    }
  }

  updateContextNote(note: string, syncImmediately = false): void {
    if (this.disposed) return;
    const next = note.trim();
    const changed = next !== this.contextNote;
    if (!changed && (!syncImmediately || this.contextNoteSynced)) return;
    this.contextNote = next;
    if (syncImmediately) {
      this.contextNoteSynced = true;
      this.requestInstructionSync("context.update");
    } else if (changed) {
      this.contextNoteSynced = false;
    }
  }

  refreshAmbientContext(syncImmediately = true): void {
    if (this.disposed || this.purpose === "preview") return;
    this.agent.instructions = this.renderInstructions();
    if (!syncImmediately) return;
    if (!this.socket || this.phase === "connecting") {
      this.pendingInstructionSync = true;
      this.pendingInstructionSyncStage = "context.update";
      return;
    }
    if (this.phase === "speaking" || this.responseInProgress) {
      // Defer background memory sync until playback completes so sidecar writes never compete with active speech.
      this.pendingAmbientSync = true;
      return;
    }
    this.pendingAmbientSync = false;
    void this.syncInstructions().catch((error) => {
      console.warn("Deferred ambient voice context sync failed", {
        stage: "voice.memory.sidecar.sync",
        reason: error instanceof Error ? error.message : String(error),
      });
    });
  }

  updatePluginContext(note: string, syncImmediately = false): void {
    if (this.disposed) return;
    const next = note.trim();
    if (next === this.pluginContextNote) return;
    this.pluginContextNote = next;
    if (syncImmediately) {
      this.requestInstructionSync("context.update");
    }
  }

  updatePluginVoiceTools(pluginTools: readonly PluginVoiceTool[], syncImmediately = true): void {
    if (this.disposed || this.purpose === "preview") return;
    this.agent.tools = this.buildSessionTools(pluginTools);
    this.cachedToolsSignature = this.toolsSignature();
    if (syncImmediately) {
      this.requestInstructionSync("tools.update");
    }
  }

  stopWakePreCapture(): void {
    if (this.preCaptureTimer) {
      clearTimeout(this.preCaptureTimer);
      this.preCaptureTimer = undefined;
    }
  }

  private enqueueWakeRewindPacketsIfNeeded(): void {
    if (
      this.fastPathRewindLoaded ||
      this.options.wakeEvalRewindFromSample16k === undefined ||
      !this.options.audio.takeWakeRewindPackets
    ) {
      return;
    }
    this.fastPathRewindLoaded = true;
    try {
      const packets = this.options.audio.takeWakeRewindPackets(
        this.options.wakeEvalRewindFromSample16k,
      );
      for (const pkt of packets) {
        if (pkt.sampleRate !== 16_000 || pkt.pcm.byteLength !== 640) continue;
        if (this.fastPathRewindQueue.length >= 250) {
          this.fastPathRewindQueue.shift();
        }
        this.fastPathRewindQueue.push(pkt.pcm);
      }
    } catch {
      // Ignore transient rewind read failures; live capture continues.
    }
  }

  private startPreCapture(): void {
    if (
      this.disposed ||
      this.purpose !== "conversation" ||
      this.muted
    ) {
      return;
    }
    try {
      const status = this.options.audio.status();
      if (status.state !== "running" || status.errorCode) return;
      if (!this.options.fromWakeWord && status.captureMode === "idle") return;
      this.enqueueWakeRewindPacketsIfNeeded();
      if (status.captureMode !== "conversation") {
        this.options.audio.setCaptureMode("conversation");
      }
      this.options.audio.setMuted(false);
      this.preCaptureActive = true;
      this.options.onWakeCaptureReady?.();
      const pump = () => {
        if (this.disposed || this.phase !== "connecting") {
          this.stopWakePreCapture();
          return;
        }
        try {
          const { peakLevel, frameLevels, bufferedFrames } = this.audioPipeline.drainPreCapture(
            this.options.audio,
            this.muted,
          );
          this.preCapturedFrames = bufferedFrames;
          this.options.onAudioLevel?.(peakLevel);
          for (const rms of frameLevels) {
            this.options.onWakeAudioObserved?.({ rms });
          }
        } catch (error) {
          this.preCaptureActive = false;
          this.stopWakePreCapture();
          console.warn("Wake pre-capture pump stopped", {
            stage: "audio.pre_capture",
            reason: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        this.preCaptureTimer = setTimeout(pump, 20);
      };
      this.preCaptureTimer = setTimeout(pump, 20);
    } catch {
      // Fall back to standard capture switch in `session_ready` if early switch is unavailable.
      this.preCaptureActive = false;
    }
  }

  async open(): Promise<void> {
    if (this.disposed) return;
    this.connectStartedAt = Date.now();
    this.wsConnectedAt = 0;
    this.handshakeSentAt = 0;
    this.sessionReadyAt = 0;
    this.firstReplyAudioAt = 0;
    this.preCaptureActive = false;
    this.preCapturedFrames = 0;
    this.options.tracer?.registerSecret(this.options.apiKey);
    this.publish({
      phase: "connecting",
      error: "",
      transcript: "",
      ...(this.purpose === "conversation" ? { userTranscript: "" } : {}),
      purpose: this.purpose,
      activeVoiceId: this.options.voiceId,
    });
    // Zero-wait capture: begin buffering microphone audio into the 3s FIFO
    // while WebSocket TLS + session handshake run in parallel.
    this.startPreCapture();
    const connectDeadlineMs = Math.max(
      1_000,
      this.options.connectDeadlineMs ?? CONNECT_DEADLINE_MS,
    );
    const openCancelled = new Promise<void>((resolve) => {
      this.resolveOpenCancel = resolve;
    });
    this.deadlineTimer = setTimeout(() => {
      this.failWithCause(
        this.connectionStage,
        Object.assign(
          new Error(`Voice connection was not ready within ${connectDeadlineMs}ms`),
          { code: "ETIMEDOUT" },
        ),
      );
      this.resolveOpenCancel?.();
      this.resolveOpenCancel = undefined;
    }, connectDeadlineMs);

    try {
      this.pendingInstructionSync = false;
      this.instructionSyncScheduled = false;
      const ambient = this.options.ambientContext?.().trim() ?? "";
      const resolvedContextNote = (this.options.getContextNote?.() ?? this.contextNote).trim();
      if (
        this.conversationLanguage !== this.renderedLanguage ||
        this.continuingLanguage !== this.renderedContinuing ||
        ambient !== this.renderedAmbient ||
        this.pluginContextNote !== this.renderedPluginContext ||
        this.turnWaterfallNote !== this.renderedWaterfall ||
        resolvedContextNote !== this.renderedContextNote
      ) {
        this.renderedInstructions = this.renderInstructionsWith(ambient, resolvedContextNote);
        this.agent.instructions = this.renderedInstructions;
      }
      this.lastSyncedInstructions = this.renderedInstructions;
      this.lastSyncedToolsSignature = this.cachedToolsSignature;
      const connectPromise = this.session.connect({ apiKey: this.options.apiKey });
      connectPromise.catch(() => {});
      await Promise.race([connectPromise, openCancelled]);
    } catch (error) {
      this.failWithCause(this.connectionStage, error);
    } finally {
      this.resolveOpenCancel?.();
      this.resolveOpenCancel = undefined;
    }
  }

  mute(value: boolean): void {
    if (value && (this.fastPathHoldActive || this.fastPathHitPending)) {
      ++this.fastPathExecSeq;
      this.fastPathHitPending = false;
      this.fastPathHoldActive = false;
      try {
        this.options.audio.setFastpathHold?.(false);
      } catch {}
    }
    this.session.mute(value);
  }

  holdIdleFor(durationMs: number): void {
    if (this.disposed || durationMs <= 0) return;
    this.idleHoldUntilMs = Math.max(this.idleHoldUntilMs, Date.now() + durationMs);
    if (this.idleTimer) {
      this.startIdleTimer();
    }
  }

  readonly applyMute = applyMute;

  interrupt(trigger: "manual" | "server_vad" = "manual"): void {
    if (trigger === "manual") {
      if (this.fastPathHoldActive || this.fastPathHitPending) {
        ++this.fastPathExecSeq;
        this.fastPathHitPending = false;
        this.fastPathHoldActive = false;
        try {
          this.options.audio.setFastpathHold?.(false);
        } catch {}
      }
      this.session.interrupt();
    } else {
      this.applyInterrupt(trigger);
    }
  }

  readonly applyInterrupt = applyInterrupt;
  readonly markResponseCancelled = markResponseCancelled;
  readonly finishResponseCancellation = finishResponseCancellation;

  dispose(
    mode: "graceful" | "immediate",
    reason = "session_disposed",
    failure?: import("@super-looi/runtime/proactive").ProactiveFailure,
  ): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessionAbortController.abort(new Error(reason));
    this.resolveOpenCancel?.();
    this.resolveOpenCancel = undefined;

    const effectiveFailure = failure ?? this.lastSessionFailure;
    const effectiveReason = effectiveFailure?.code
      ? String(effectiveFailure.code)
      : reason;

    if (this.activeSpokenNotice) {
      const active = this.activeSpokenNotice;
      const pcmBytes = this.activeSpokenNoticePcmBytes;
      const audioChunks = this.activeSpokenNoticeAudioChunks;
      this.activeSpokenNotice = undefined;
      this.activeSpokenNoticePcmBytes = 0;
      this.activeSpokenNoticeAudioChunks = 0;
      this.resolveSpokenNotice(active, {
        completed: false,
        interruptedReason: effectiveReason,
        ...(effectiveFailure
          ? {
              error: effectiveFailure,
              deliveryEvidence: {
                noticeId: active.id,
                pcmBytesEnqueued: pcmBytes,
                audioChunks,
                naturalDrain: false,
                silentCompletion: false,
                interruptedReason: effectiveReason,
              },
            }
          : {}),
      });
    }
    for (const queued of this.noticeQueue) {
      this.resolveSpokenNotice(queued, {
        completed: false,
        interruptedReason: effectiveReason,
        ...(effectiveFailure
          ? {
              error: effectiveFailure,
              deliveryEvidence: {
                noticeId: queued.id,
                pcmBytesEnqueued: 0,
                audioChunks: 0,
                naturalDrain: false,
                silentCompletion: false,
                interruptedReason: effectiveReason,
              },
            }
          : {}),
      });
    }

    this.clearTimers();
    this.instructionSyncScheduled = false;
    ++this.fastPathExecSeq;
    this.fastPathHitPending = false;
    this.fastPathRewindQueue.length = 0;
    if (this.fastPathHoldActive) {
      this.fastPathHoldActive = false;
      try {
        this.options.audio.setFastpathHold?.(false);
      } catch {}
    }
    this.noticeQueue.length = 0;
    this.seenNoticeIds.clear();
    this.toolCallResponseIds.clear();
    this.toolsRunning = 0;
    this.transport.shutdown(mode);
    this.session.close();
    this.audioPipeline.clearCapture();
    this.audioPipeline.clearOutput(this.options.audio);
    this.options.onAudioLevel?.(0);
  }

  previewSample(): string {
    return (
      this.options.previewText?.trim() ||
      (this.conversationLanguage === "en-US"
        ? "Hi, I am LOOI. Let's start chatting."
        : "你好，我是 LOOI。我们可以开始聊天了。")
    );
  }

  renderInstructions(): string {
    const ambient = this.options.ambientContext?.().trim() ?? "";
    const resolvedContextNote = (this.options.getContextNote?.() ?? this.contextNote).trim();
    return this.renderInstructionsWith(ambient, resolvedContextNote);
  }

  private renderInstructionsWith(ambient: string, resolvedContextNote: string): string {
    const includeIntelligentUi = Boolean(
      this.options.intelligentUi && this.purpose === "conversation",
    );
    const base = cachedVoiceInstructions(
      this.conversationLanguage,
      this.continuingLanguage,
      includeIntelligentUi,
    );
    this.renderedLanguage = this.conversationLanguage;
    this.renderedContinuing = this.continuingLanguage;
    this.renderedAmbient = ambient;
    this.renderedPluginContext = this.pluginContextNote;
    this.renderedWaterfall = this.turnWaterfallNote;
    this.renderedContextNote = resolvedContextNote;
    let sections = [
      base,
      ambient,
      this.historyBlock,
      this.previousHomeChoices,
      this.pluginContextNote,
      this.turnWaterfallNote,
      resolvedContextNote,
    ].filter(Boolean);
    let rendered = sections.join("\n\n");
    if (this.options.protocol.providerId === "moss" && rendered.length > MOSS_MAX_INSTRUCTIONS_CHARS) {
      // Preserve safety rules (`base`) and recent `[UI choice ...]` entries first before trimming history/ambient.
      const budgetForRest = Math.max(0, MOSS_MAX_INSTRUCTIONS_CHARS - base.length - 4);
      const priorityNote = resolvedContextNote
        .split(/\n{2,}/)
        .filter((part) => part.startsWith("[UI choice "))
        .slice(-3)
        .join("\n\n");
      const trimmedPriority = priorityNote.slice(0, budgetForRest);
      const remaining = Math.max(0, budgetForRest - trimmedPriority.length - (trimmedPriority ? 2 : 0));
      const optionalPool = [
        this.turnWaterfallNote,
        this.pluginContextNote,
        this.previousHomeChoices,
        resolvedContextNote
          .split(/\n{2,}/)
          .filter((part) => !part.startsWith("[UI choice "))
          .join("\n\n"),
        ambient,
        this.historyBlock,
      ]
        .filter(Boolean)
        .join("\n\n");
      const trimmedOptional = remaining > 0 ? optionalPool.slice(0, remaining) : "";
      rendered = [base, trimmedOptional, trimmedPriority].filter(Boolean).join("\n\n");
    }
    this.renderedInstructions = rendered;
    return rendered;
  }

  private toolsSignature(): string {
    return this.agent.tools.map((tool) => tool.name).join(",");
  }

  async syncInstructions(): Promise<void> {
    const nextInstructions = this.renderInstructions();
    const nextToolsSig = this.cachedToolsSignature;
    this.agent.instructions = nextInstructions;
    if (
      this.lastSyncedInstructions === nextInstructions &&
      this.lastSyncedToolsSignature === nextToolsSig
    ) {
      return;
    }
    const prevInstructions = this.lastSyncedInstructions;
    const prevToolsSig = this.lastSyncedToolsSignature;
    this.lastSyncedInstructions = nextInstructions;
    this.lastSyncedToolsSignature = nextToolsSig;
    try {
      await this.session.updateAgent(this.agent);
      await this.writeQueue;
    } catch (error) {
      if (this.lastSyncedInstructions === nextInstructions) {
        this.lastSyncedInstructions = prevInstructions;
      }
      if (this.lastSyncedToolsSignature === nextToolsSig) {
        this.lastSyncedToolsSignature = prevToolsSig;
      }
      throw error;
    }
  }

  readonly canDispatchNotice = canDispatchNotice;
  readonly flushNoticeIfIdle = flushNoticeIfIdle;
  readonly flushStoppedPlayback = flushStoppedPlayback;

  publish(
    patch: Partial<
      Pick<
        VoiceState,
        | "phase"
        | "muted"
        | "transcript"
        | "userTranscript"
        | "purpose"
        | "activeVoiceId"
        | "error"
      >
    >,
  ): void {
    if (this.disposed) return;
    this.options.onStatePatch(this.activeSpokenNotice?.voiceOnly && patch.transcript
      ? { ...patch, transcript: "" }
      : patch);
  }

  fail(message: string, failure?: ReturnType<typeof describeVoiceFailure>): void {
    if (this.disposed) return;
    this.options.onSessionError(message, failure);
  }

  /** Drops the failed turn and resumes listening; transport and audio device stay usable. */
  private recoverFailedTurn(
    uiError: string,
    failure?: import("@super-looi/runtime/proactive").ProactiveFailure,
  ): void {
    if (this.activeSpokenNotice) {
      this.silenceSince = Date.now();
      this.cancelNotice(
        this.activeSpokenNotice,
        failure?.code ? String(failure.code) : uiError,
        failure,
      );
      this.publish({ error: uiError });
      return;
    }
    if (
      this.phase === "speaking" ||
      this.responseInProgress ||
      this.audioPipeline.bufferedOutputBytes > 0 ||
      this.options.audio.status().queuedPlaybackMs > 0
    ) {
      this.applyInterrupt("manual");
    }
    this.silenceSince = Date.now();
    this.publish({ error: uiError });
    if (
      this.toolsRunning === 0 &&
      !this.dispatchingNotice &&
      this.turnActivity !== "user_speaking"
    ) {
      this.resumeWaiting();
    }
  }

  failWithCause(stage: string, error: unknown): void {
    if (this.disposed) return;
    const failure = describeVoiceFailure(stage, error, this.options.apiKey);
    const structuredFailure: import("@super-looi/runtime/proactive").ProactiveFailure = {
      stage: failure.stage,
      ...(failure.code !== undefined ? { code: failure.code } : {}),
      reason: failure.message,
    };
    if (this.purpose === "conversation" && isTurnScopedVoiceStage(stage)) {
      console.error("Voice turn failed", {
        provider: this.options.protocol.providerId,
        ...failure,
      });
      this.options.tracer
        ?.start("voice.turn", "span", {
          traceId: "",
          traceName: "voice.session",
          sessionId: this.sessionId,
        })
        .end({
          "langfuse.observation.level": "ERROR",
          "langfuse.observation.status_message": failure.message,
          "langfuse.observation.metadata.failureStage": failure.stage,
          ...(failure.code
            ? { "langfuse.observation.metadata.errorCode": failure.code }
            : {}),
          "langfuse.observation.metadata.providerId":
            this.options.protocol.providerId,
        });
      this.recoverFailedTurn(
        `@looi:runtimeVoiceStageFailed|${JSON.stringify({
          provider: this.options.protocol.providerId,
          stage: failure.stage,
          code: failure.code,
          detail: failure.message,
        })}`,
        structuredFailure,
      );
      return;
    }
    this.lastSessionFailure = structuredFailure;
    if (this.socket) {
      this.socket.finalizeSession?.("error", failure);
    } else {
      const tracer = this.options.tracer ?? NOOP_TRACER;
      const root = tracer.start(
        "voice.session",
        "span",
        {
          traceId: "",
          traceName: "voice.session",
          sessionId: this.sessionId,
        },
        {},
        this.connectStartedAt,
      );
      const attributes = {
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": failure.message,
        "langfuse.observation.metadata.failureStage": stage,
        "langfuse.observation.metadata.errorCode": failure.code,
        "langfuse.observation.metadata.providerId":
          this.options.protocol.providerId,
        "langfuse.observation.metadata.model": this.options.protocol.model,
      };
      tracer
        .start(
          "realtime.handshake",
          "span",
          root.context,
          {},
          this.connectStartedAt,
        )
        .end(attributes);
      root.end(attributes);
    }
    console.error("Voice session failed", {
      provider: this.options.protocol.providerId,
      ...failure,
    });
    this.fail(
      `@looi:runtimeVoiceStageFailed|${JSON.stringify({
        provider: this.options.protocol.providerId,
        stage,
        detail: failure.message,
      })}`,
      failure,
    );
  }

  async send(value: unknown): Promise<void> {
    try {
      await this.transport.write(value);
    } catch (error) {
      this.failWithCause(
        this.phase === "connecting" ? "handshake.send" : "websocket.write",
        error,
      );
      throw error;
    }
  }

  handleFastpathEvents(events: readonly FastPathAudioEvent[]): void {
    if (this.disposed || events.length === 0) return;

    // 1. Scan ALL emergency_stop events FIRST before evaluating any fastpath_hit in the same batch.
    const estopEvents = events.filter((ev) => ev.kind === "emergency_stop");
    if (estopEvents.length > 0) {
      ++this.fastPathExecSeq;
      this.fastPathHitPending = false;
      this.fastPathHoldActive = false;
      this.fastPathRewindQueue.length = 0;
      try {
        this.options.audio.setFastpathHold?.(false);
      } catch {}
      const latest = estopEvents.reduce((best, cur) =>
        cur.generation >= best.generation ? cur : best,
      );
      if (this.options.onEmergencyStop) {
        this.options.onEmergencyStop(latest.generation, latest.reason || "estop");
      } else {
        this.applyInterrupt("manual");
      }
      return;
    }

    for (const ev of events) {
      if (this.disposed) return;
      this.options.acceptAudioGeneration?.(ev.generation);

      if (ev.kind === "fastpath_hit") {
        const currentGen = this.options.getAudioGeneration?.();
        if (currentGen !== undefined && ev.generation !== currentGen) {
          continue;
        }
        if (!this.options.intentRouter) {
          this.fastPathHitPending = false;
          this.fastPathHoldActive = false;
          try {
            this.options.audio.setFastpathHold?.(false);
          } catch {}
          continue;
        }
        // Keep fastPathHoldActive = true while executeOpenSessionFastpathHit awaits
        // IntentRouter.executeNativeMatch so held frames are not flushed prematurely.
        this.fastPathHitPending = true;
        this.fastPathHoldActive = true;
        void this.executeOpenSessionFastpathHit(ev);
      } else if (ev.kind === "fastpath_enrich") {
        ++this.fastPathExecSeq;
        this.fastPathHitPending = false;
        this.fastPathHoldActive = false;
        try {
          this.options.audio.setFastpathHold?.(false);
        } catch {}
        const blocks =
          this.options.intentRouter?.buildNativeEnrichBlocks(ev.topKJson, {
            reason: ev.reason,
          }) ?? [];
        if (blocks.length > 0) {
          const nextWaterfall = blocks.map((b) => b.text.trim()).filter(Boolean).join("\n");
          if (nextWaterfall && nextWaterfall !== this.turnWaterfallNote) {
            this.turnWaterfallNote = nextWaterfall;
            this.requestInstructionSync("context.update");
          }
        }
      } else if (ev.kind === "fastpath_miss") {
        ++this.fastPathExecSeq;
        this.fastPathHitPending = false;
        this.fastPathHoldActive = false;
        try {
          this.options.audio.setFastpathHold?.(false);
        } catch {}
      }
    }
  }

  private async executeOpenSessionFastpathHit(ev: FastPathAudioEvent): Promise<void> {
    const router = this.options.intentRouter;
    if (!router || this.disposed) {
      this.fastPathHitPending = false;
      this.fastPathHoldActive = false;
      try {
        this.options.audio.setFastpathHold?.(false);
      } catch {}
      return;
    }
    const seq = ++this.fastPathExecSeq;
    this.fastPathHitPending = true;
    this.fastPathHoldActive = true;
    try {
      const decision = await router.executeNativeMatch({
        utterance: ev.reason || ev.entityId,
        actionKind: ev.actionKind || undefined,
        entityId: ev.entityId,
        controlId: ev.controlId || undefined,
        valueJson: ev.valueJson || undefined,
        confidence: ev.confidence,
        generation: ev.generation,
        signal: this.sessionAbortController.signal,
      });
      if (this.disposed || seq !== this.fastPathExecSeq) return;

      if (decision.mode === "handled") {
        // Drop held capture frames FIRST before releasing native FastPathHold so zero
        // held frames leak to Doubao input_audio_buffer.append.
        this.audioPipeline.clearCapture();
        this.fastPathRewindQueue.length = 0;
        try {
          this.options.audio.setFastpathHold?.(false);
        } catch {}
        this.fastPathHoldActive = false;
        this.fastPathHitPending = false;
        this.fastPathTurnResolved = true;
        if (this.turnWaterfallNote) {
          this.turnWaterfallNote = "";
          this.requestInstructionSync("context.update");
        }
        const hadActiveResponse =
          this.responseInProgress ||
          this.phase === "speaking" ||
          this.audioPipeline.bufferedOutputBytes > 0 ||
          this.options.audio.status().queuedPlaybackMs > 0;
        this.silenceSince = Date.now();
        this.turnActivity = "waiting_user";
        this.applyInterrupt("manual", { preservePluginServo: true });
        if (!hadActiveResponse) {
          this.pendingAutoResponseCancel = true;
        }
        const reply = decision.spokenReply?.trim();
        if (reply) {
          if (this.options.audio.speakSystemTts) {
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
        if (!this.discardOutput && this.toolsRunning === 0) {
          this.resumeWaiting();
        }
        return;
      }

      try {
        this.options.audio.setFastpathHold?.(false);
      } catch {}
      this.fastPathHoldActive = false;
      this.fastPathHitPending = false;
      if (decision.mode === "enrich") {
        const nextWaterfall = decision.contextBlocks
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join("\n");
        if (nextWaterfall && nextWaterfall !== this.turnWaterfallNote) {
          this.turnWaterfallNote = nextWaterfall;
          this.requestInstructionSync("context.update");
        }
      }
    } catch {
      if (!this.disposed && seq === this.fastPathExecSeq) {
        try {
          this.options.audio.setFastpathHold?.(false);
        } catch {}
        this.fastPathHoldActive = false;
      }
    } finally {
      if (seq === this.fastPathExecSeq) {
        this.fastPathHitPending = false;
        if (this.disposed && this.fastPathHoldActive) {
          this.fastPathHoldActive = false;
        }
      }
    }
  }

  readonly handleEvent = handleEvent;
  readonly handleTurnEvent = handleTurnEvent;
  readonly sendAudio = sendAudio;
  readonly publishHistory = publishHistory;
  readonly enterSpeaking = enterSpeaking;

  readonly scheduleTick = scheduleTick;
  readonly tick = tick;
  readonly pauseTurnTimers = pauseTurnTimers;
  readonly startIdleTimer = startIdleTimer;
  readonly startAwaitingTimer = startAwaitingTimer;
  readonly startUserSpeakingWatchdog = startUserSpeakingWatchdog;
  readonly remainingSilenceMs = remainingSilenceMs;
  readonly resumeWaiting = resumeWaiting;
  readonly clearTimers = clearTimers;
}

export type LiveVoiceSession = VoiceSession;
export const LiveVoiceSession: new (options: LiveVoiceSessionOptionsWithFastPath) => LiveVoiceSession = SessionRuntime;
export type { SessionRuntime };

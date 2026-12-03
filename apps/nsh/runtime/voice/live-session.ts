import { resolveSpokenNotice, enqueueNotice, cancelNotice, takePendingNotices, canDispatchNotice, flushNoticeIfIdle } from "./live-notices.js";
import { applyMute, applyInterrupt, markResponseCancelled, finishResponseCancellation, flushStoppedPlayback } from "./live-interrupt.js";
import { handleEvent } from "./live-events.js";
import { handleTurnEvent, publishHistory, enterSpeaking } from "./live-turn-events.js";
import { tick, scheduleTick, sendAudio, pauseTurnTimers, startIdleTimer, startAwaitingTimer, remainingSilenceMs, resumeWaiting, clearTimers } from "./live-tick.js";
import type { LiveVoiceSessionOptions } from "./live-options.js";
export type { LiveVoiceSessionOptions } from "./live-options.js";
import { describeTool } from "@super-looi/runtime/agent/tool-inventory";
import { randomUUID } from "node:crypto";
import { type ConversationLanguage } from "@super-looi/runtime/agent/language";
import { NOOP_TRACER } from "@super-looi/runtime/telemetry";
import { VoiceAudioPipeline } from "./audio-pipeline.js";
import { voiceInstructions } from "./prompts.js";
import { createVoiceTools } from "./tools/index.js";
import { RealtimeAgent, RealtimeSession } from "@openai/agents-realtime";
import { NativeRealtimeTransport } from "./sdk-transport.js";
import { describeVoiceFailure } from "./failure.js";
import type { PluginVoiceTool } from "../plugins/contracts.js";
import type { VoiceSession } from "./session.js";
import type { VoiceProactiveNotice, VoiceSocket, VoiceState } from "./types.js";

const CONNECT_DEADLINE_MS = 15_000;

/**
 * Owns the complete lifecycle of one foreground Realtime WebSocket session,
 * including turn gating and `WHEN_IDLE` proactive background-task announcements.
 */
class SessionRuntime implements VoiceSession {
  readonly audioPipeline = new VoiceAudioPipeline();
  previewPcm?: Uint8Array;
  previewOffset = 0;
  previewPlaybackReported = false;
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
  pluginContextNote: string;
  turnWaterfallNote = "";
  activeSpokenNotice?: VoiceProactiveNotice;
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

  get socket(): VoiceSocket | undefined {
    return this.transport.socket;
  }
  get writeQueue(): Promise<void> {
    return this.transport.pendingWrites;
  }
  nextTickAt?: number;
  tickTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  awaitingTimer?: ReturnType<typeof setTimeout>;

  audioWriting = false;
  dispatchingNotice = false;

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
  readonly previousHomeChoices: string;
  connectStartedAt = 0;
  connectionStage = "websocket.connect";

  constructor(readonly options: LiveVoiceSessionOptions) {
    this.sessionId = options.sessionId ?? randomUUID();
    const homeChoices = options.home?.references.lastPresented();
    this.previousHomeChoices = homeChoices?.length
      ? `重连前最后一组家居候选数据，按当时的返回顺序排列。用户继续选择时可参考这些引用，后续工具返回的候选优先。\n${JSON.stringify(homeChoices)}`
      : "";
    this.purpose = options.purpose ?? "conversation";
    this.muted = Boolean(options.initialMuted);
    this.conversationLanguage = options.initialLanguage;
    this.contextNote = (options.initialContextNote ?? "").trim();
    this.pluginContextNote = (options.initialPluginContext ?? "").trim();
    this.transport = new NativeRealtimeTransport({
      protocol: options.protocol,
      voiceId: options.voiceId,
      purpose: this.purpose,
      sessionId: this.sessionId,
      fromWakeWord: options.fromWakeWord,
      tracer: options.tracer,
      connect: options.connect,
      stage: (stage) => {
        this.connectionStage = stage;
      },
      onEvent: (event, raw) => this.handleEvent(event, raw),
      onInterrupt: () => this.applyInterrupt(),
      onMute: (value) => this.applyMute(value),
    });
    this.agent = new RealtimeAgent({
      name: "LOOI",
      instructions: this.renderInstructions(),
      tools: this.buildSessionTools(options.pluginVoiceTools),
    });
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

  buildSessionTools(pluginTools?: readonly PluginVoiceTool[]) {
    if (this.purpose === "preview") return [];
    return createVoiceTools(
      {
        sessionId: this.sessionId,
        requestTask: this.options.requestTask,
        taskBridge: this.options.taskBridge,
        home: this.options.home,
        schedule: this.options.schedule,
        controlBody: this.options.controlBody,
        pluginTools,
        evaluateToolCall: this.options.evaluateVoiceToolCall,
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
      void this.syncInstructions().catch((error) => {
        this.failWithCause(stage, error);
      });
    } else {
      this.pendingInstructionSync = true;
      this.pendingInstructionSyncStage = stage;
    }
  }

  updateContextNote(note: string, syncImmediately = false): void {
    if (this.disposed) return;
    const next = note.trim();
    if (next === this.contextNote) return;
    this.contextNote = next;
    if (syncImmediately) {
      this.requestInstructionSync("context.update");
    }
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
    if (syncImmediately) {
      this.requestInstructionSync("tools.update");
    }
  }

  async open(): Promise<void> {
    if (this.disposed) return;
    this.connectStartedAt = Date.now();
    this.options.tracer?.registerSecret(this.options.apiKey);
    this.publish({
      phase: "connecting",
      error: "",
      transcript: "",
      ...(this.purpose === "conversation" ? { userTranscript: "" } : {}),
      purpose: this.purpose,
      activeVoiceId: this.options.voiceId,
    });
    this.deadlineTimer = setTimeout(() => {
      this.failWithCause(
        this.connectionStage,
        Object.assign(
          new Error("Voice connection was not ready within 15000ms"),
          { code: "ETIMEDOUT" },
        ),
      );
    }, CONNECT_DEADLINE_MS);

    try {
      if (
        this.purpose === "preview" &&
        this.options.protocol.providerId === "moss"
      ) {
        this.connectionStage = "preview.input";
        this.previewPcm = await this.options.previewInput?.();
        if (this.disposed) return;
        if (!this.previewPcm?.length)
          throw new Error("MOSS preview requires its prerecorded 16 kHz input");
      }
      this.pendingInstructionSync = false;
      this.agent.instructions = this.renderInstructions();
      await this.session.connect({ apiKey: this.options.apiKey });
    } catch (error) {
      this.failWithCause(this.connectionStage, error);
    }
  }

  mute(value: boolean): void {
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
    if (trigger === "server_vad") this.applyInterrupt(trigger);
    else this.session.interrupt();
  }

  readonly applyInterrupt = applyInterrupt;
  readonly markResponseCancelled = markResponseCancelled;
  readonly finishResponseCancellation = finishResponseCancellation;

  dispose(mode: "graceful" | "immediate", reason = "session_disposed"): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.activeSpokenNotice) {
      const active = this.activeSpokenNotice;
      this.activeSpokenNotice = undefined;
      this.resolveSpokenNotice(active, {
        completed: false,
        interruptedReason: reason,
      });
    }
    for (const queued of this.noticeQueue) {
      this.resolveSpokenNotice(queued, {
        completed: false,
        interruptedReason: reason,
      });
    }

    this.clearTimers();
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
    if (
      this.purpose === "preview" &&
      this.options.protocol.providerId === "moss"
    ) {
      return `这是音色试听。听到问候后，只朗读下面引号内的完整文本，不增加解释或其他内容：
${JSON.stringify(this.previewSample())}`;
    }
    const base = voiceInstructions(
      this.conversationLanguage,
      this.continuingLanguage,
    );
    const history = this.options.history?.length
      ? `[Previous Voice Conversation]\n以下是重连前可见的语音对话，按发生顺序排列。回答历史追问时同时参考这些对话与任务回执，保留日期、时间和数字原文。\n${JSON.stringify(this.options.history)}`
      : "";
    return [
      base,
      history,
      this.previousHomeChoices,
      this.pluginContextNote,
      this.turnWaterfallNote,
      this.contextNote,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  async syncInstructions(): Promise<void> {
    this.agent.instructions = this.renderInstructions();
    await this.session.updateAgent(this.agent);
    await this.writeQueue;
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
    this.options.onStatePatch(patch);
  }

  fail(message: string, failure?: ReturnType<typeof describeVoiceFailure>): void {
    if (this.disposed) return;
    this.options.onSessionError(message, failure);
  }

  failWithCause(stage: string, error: unknown): void {
    if (this.disposed) return;
    const failure = describeVoiceFailure(stage, error, this.options.apiKey);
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
  readonly remainingSilenceMs = remainingSilenceMs;
  readonly resumeWaiting = resumeWaiting;
  readonly clearTimers = clearTimers;
}

export type LiveVoiceSession = VoiceSession;
export const LiveVoiceSession: new (options: LiveVoiceSessionOptions) => LiveVoiceSession = SessionRuntime;
export type { SessionRuntime };

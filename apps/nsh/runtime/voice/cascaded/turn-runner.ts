import { randomUUID } from "node:crypto";
import { replyTextLanguage, type ConversationLanguage } from "@super-looi/runtime/agent/language";
import type {
  LangfuseTracer,
  Observation,
  TraceContext,
  VoiceConversationMessage,
} from "@super-looi/runtime/telemetry";
import type { LlmModelManager } from "../../agent/models.js";
import type {
  AiTurnDraft,
  PluginTurnContextBlock,
  PluginVoiceTool,
  ToolCallBailResult,
  UserTurnBailResult,
} from "../../plugins/contracts.js";
import type { IntentRouter } from "../intent-router.js";
import type { Vault } from "../../vault.js";
import type { VoiceAudioPipeline } from "../audio-pipeline.js";
import type { CascadedVoiceConfig, VoiceCredentialStore } from "../credentials.js";
import type { describeVoiceFailure } from "../failure.js";
import type { VoiceSessionStatePatch } from "../session.js";
import { createVoiceToolDefinitions, type VoiceToolDefinition } from "../tools/definitions.js";
import {
  matchDeterministicPanelCommand,
  type IntelligentUiVoiceToolPort,
} from "../tools/intelligent-ui.js";
import type { VoiceToolHost } from "../tools/types.js";
import type { VoiceAudioPort, VoiceProactiveNotice, VoiceTaskBridge } from "../types.js";
import { CascadedStageError, isAbortError } from "./asr.js";
import { generateThinkingTonePcm24k, sanitizeSpeakableText, SpeechChunker } from "./chunker.js";
import { runCascadedLlmTurn, type CascadedLlmTurnResult, type RunCascadedLlmTurnOptions } from "./llm-turn.js";
import { TurnPlaybackLedger } from "./playback-ledger.js";
import { normalizeHypothesisText, type PreemptiveResolveResult, type PreemptiveTurnManager } from "./preemptive.js";
import {
  settleTurnTraces,
  startCascadedTtsTrace,
  type CascadedTtsTraceTracker,
} from "./trace.js";
import { TtsBackend, TtsSynthesisQueue, type ResolvedTtsTarget } from "./tts.js";

export interface CascadedVoiceSessionOptions {
  readonly purpose?: "conversation" | "preview";
  readonly previewText?: string;
  readonly voiceIdOverride?: string;
  readonly config: CascadedVoiceConfig;
  readonly credentials: VoiceCredentialStore;
  readonly vault: Vault;
  readonly llmModelManager?: LlmModelManager;
  readonly cascadedModelsDir?: string;
  readonly initialLanguage: ConversationLanguage;
  readonly initialContextNote?: string;
  readonly getContextNote?: () => string;
  readonly initialPluginContext?: string;
  readonly ambientContext?: () => string;
  readonly setExpression?: VoiceToolHost["setExpression"];
  readonly expressionResolver?: VoiceToolHost["expressionResolver"];
  readonly onUserSpeechStarted?: (info: { readonly interruptedSpeaking: boolean }) => void;
  readonly onWakeAudioObserved?: (signal: { readonly rms?: number; readonly speechDetected?: boolean }) => void;
  readonly onWakeCaptureReady?: () => void;
  readonly onSystemTtsDone?: (utteranceId: string) => void;
  readonly fromWakeWord?: boolean;
  readonly idleSleepMs?: number;
  readonly pluginVoiceTools?: readonly PluginVoiceTool[];
  readonly evaluateVoiceToolCall?: (call: { toolName: string; arguments: Record<string, unknown> }) => Promise<(Exclude<ToolCallBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  readonly transcriptReceiver?: () => ((text: string) => boolean) | undefined;
  readonly evaluateVoiceUserTurn?: (text: string) => Promise<(Exclude<UserTurnBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  readonly assembleVoiceTurn?: (text: string) => Promise<AiTurnDraft>;
  readonly sessionId?: string;
  readonly history?: VoiceConversationMessage[];
  readonly onConversation?: (messages: VoiceConversationMessage[]) => void;
  readonly initialMuted?: boolean;
  readonly audio: VoiceAudioPort;
  readonly tracer?: LangfuseTracer;
  readonly requestTask?: (prompt: string, traceContext?: TraceContext) => Promise<string>;
  readonly taskBridge?: VoiceTaskBridge;
  readonly home?: VoiceToolHost["home"];
  readonly schedule?: VoiceToolHost["schedule"];
  readonly intelligentUi?: IntelligentUiVoiceToolPort;
  readonly conversationId?: string;
  readonly connectionId?: string;
  readonly isQuietHoursNow?: () => boolean;
  readonly onConversationActivity?: () => void;
  readonly controlBody?: VoiceToolHost["controlBody"];
  readonly stopVoiceMotion?: () => Promise<unknown>;
  readonly redactSecrets?: (text: string) => string;
  readonly localTts?: import("./tts.js").CascadedLocalTtsPort;
  readonly fetch?: typeof globalThis.fetch;
  readonly onStatePatch: (patch: VoiceSessionStatePatch) => void;
  readonly onAudioLevel?: (level: number) => void;
  readonly onSessionComplete: () => void;
  readonly onSessionError: (errorMessage: string, failure?: ReturnType<typeof describeVoiceFailure>) => void;
  readonly intentRouter?: IntentRouter;
  readonly initialTurnWaterfallNote?: string;
  readonly getAudioGeneration?: () => number;
  readonly acceptAudioGeneration?: (generation: number) => void;
  readonly onEmergencyStop?: (generation: number, reason: string) => void;
}

export function buildCascadedToolDefinitions(
  options: CascadedVoiceSessionOptions,
  sessionId: string,
  config: CascadedVoiceConfig,
  pluginTools?: readonly PluginVoiceTool[],
  toolTraceContext?: (callId: string) => TraceContext | undefined,
  extraIntelligentUi?: {
    readonly turnId: () => string;
    readonly claimTurn: (turnKey: string) => boolean;
    readonly locale: () => ConversationLanguage;
  },
): VoiceToolDefinition[] {
  if (options.purpose === "preview") return [];
  const intelligentUi = options.intelligentUi
    ? {
        port: options.intelligentUi,
        conversationId: options.conversationId ?? sessionId,
        connectionId: options.connectionId ?? sessionId,
        locale: extraIntelligentUi?.locale ?? (() => options.initialLanguage),
        providerId: () => "cascaded",
        ...(extraIntelligentUi?.turnId ? { turnId: extraIntelligentUi.turnId } : {}),
        ...(extraIntelligentUi?.claimTurn ? { claimTurn: extraIntelligentUi.claimTurn } : {}),
      }
    : undefined;
  return createVoiceToolDefinitions(
    {
      sessionId,
      requestTask: options.requestTask,
      taskBridge: options.taskBridge,
      home: options.home,
      schedule: options.schedule,
      ...(intelligentUi ? { intelligentUi } : {}),
      setExpression: options.setExpression,
      expressionResolver: options.expressionResolver,
      controlBody: options.controlBody,
      pluginTools,
      evaluateToolCall: options.evaluateVoiceToolCall,
      redactSecrets: options.redactSecrets,
      toolTraceContext,
    },
    [config.cloudAsrApiKey, config.ttsCustomApiKey],
  );
}

const THINKING_CUE_DELAY_MS = 1_200;

export interface ActiveTurnState {
  readonly turnId: string;
  readonly responseId: string;
  readonly controller: AbortController;
  readonly ledger: TurnPlaybackLedger;
  readonly canDuck: boolean;
  ttsQueue?: TtsSynthesisQueue;
  thinkingCueTimer?: ReturnType<typeof setTimeout>;
  thinkingCueFired: boolean;
  userTurnTrace?: Observation;
  firstTextReceived: boolean;
  outputStreamDone: boolean;
  spokenText: string;
  userText?: string;
  notice?: VoiceProactiveNotice;
  ttsTrace?: CascadedTtsTraceTracker;
  deliveryTrace?: Observation;
}

export interface TurnExecutionHost {
  readonly purpose: "conversation" | "preview";
  readonly audio: VoiceAudioPort;
  readonly audioPipeline: VoiceAudioPipeline;
  readonly tts: TtsBackend;
  readonly vault: Vault;
  readonly llmModelManager?: LlmModelManager;
  readonly tracer?: LangfuseTracer;
  readonly getSessionTraceContext: () => TraceContext | undefined;
  readonly setToolTraceContext: (callId: string, context: TraceContext | undefined) => void;
  readonly getConfig: () => CascadedVoiceConfig;
  readonly getLanguage: () => ConversationLanguage;
  readonly getContinuingLanguage: () => boolean;
  readonly setLanguage: (lang: ConversationLanguage, continuing: boolean) => void;
  readonly getHistory: () => readonly VoiceConversationMessage[];
  readonly getTools: () => readonly VoiceToolDefinition[];
  readonly getAmbientContext?: () => string;
  readonly previousHomeChoices: string;
  readonly getPluginContextNote: () => string;
  readonly getContextNote: () => string;
  readonly peekTruncatedTurnNote: () => string;
  readonly takeTruncatedTurnNote: () => string;
  readonly evaluateVoiceUserTurn?: (
    text: string,
  ) => Promise<(Exclude<UserTurnBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  readonly assembleVoiceTurn?: (text: string) => Promise<AiTurnDraft>;
  readonly intentRouter?: IntentRouter;
  readonly getAudioGeneration?: () => number;
  readonly markUtteranceHandled?: (utteranceId: string) => void;
  readonly redactSecrets?: (text: string) => string;
  readonly isDisposed: () => boolean;
  readonly getActiveTurn: () => ActiveTurnState | undefined;
  readonly setActiveTurn: (turn: ActiveTurnState | undefined) => void;
  readonly nextTurnIds: (prefix: string) => { turnId: string; responseId: string };
  readonly setPhaseSpeaking: () => void;
  readonly publish: (patch: VoiceSessionStatePatch) => void;
  readonly setTranscript: (text: string) => void;
  readonly appendTranscriptDelta: (delta: string) => string;
  readonly onToolStart: () => void;
  readonly onToolEnd: () => void;
  readonly onInterruptOverflow: () => void;
  readonly onGuardSkipped: (spokenReply?: string) => void;
  readonly onTurnDrainedReady: () => void;
  readonly flushAudioOutput: () => void;
  readonly resolvePreemptiveTurn?: (
    text: string,
    context: { readonly turnWaterfallNote: string; readonly truncatedTurnNote: string },
  ) => PreemptiveResolveResult;
  readonly cancelPreemptiveTurn?: () => void;
  readonly resolveNotice: (
    notice: VoiceProactiveNotice | undefined,
    result: { readonly completed: boolean; readonly interruptedReason?: string },
  ) => void;
  readonly failWithCause: (stage: string, error: unknown) => void;
}

export function clearTurnThinkingCue(turn: ActiveTurnState): void {
  if (turn.thinkingCueTimer) clearTimeout(turn.thinkingCueTimer);
  turn.thinkingCueTimer = undefined;
}

function createTurnTtsQueue(
  host: TurnExecutionHost,
  turn: ActiveTurnState,
  target: ResolvedTtsTarget,
): TtsSynthesisQueue {
  const queue = new TtsSynthesisQueue(host.tts, target, {
    lang: host.getLanguage(),
    signal: turn.controller.signal,
    onChunkPcm: (chunkId, subIndex, pcm24k) => {
      if (host.isDisposed() || host.getActiveTurn() !== turn || turn.controller.signal.aborted) return;
      host.setPhaseSpeaking();
      turn.ttsTrace?.recordPcmChunk(pcm24k.byteLength);
      const subId = turn.ledger.recordPcmSegment(chunkId, subIndex, pcm24k.byteLength);
      const res = host.audioPipeline.appendOutputPcm(pcm24k, undefined, undefined, {
        responseId: turn.responseId,
        turnId: turn.turnId,
        chunkId: subId,
      });
      if (res === "overflow") {
        host.onInterruptOverflow();
      } else {
        host.flushAudioOutput();
      }
    },
    onChunkSynthDone: (chunkId) => {
      turn.ledger.markChunkSynthDone(chunkId);
    },
    onSystemUtterance: (utteranceId, spoken) => {
      if (host.isDisposed() || host.getActiveTurn() !== turn || turn.controller.signal.aborted) return;
      host.setPhaseSpeaking();
      turn.ttsTrace?.onFirstAudio();
      turn.ledger.registerSystemUtterance(utteranceId, spoken);
    },
  });
  turn.ttsQueue = queue;
  return queue;
}

function scheduleTurnThinkingCue(host: TurnExecutionHost, turn: ActiveTurnState): void {
  clearTurnThinkingCue(turn);
  turn.thinkingCueTimer = setTimeout(() => {
    if (
      host.isDisposed() ||
      host.getActiveTurn() !== turn ||
      turn.controller.signal.aborted ||
      turn.firstTextReceived ||
      turn.thinkingCueFired ||
      host.audio.status().state !== "running"
    ) {
      return;
    }
    turn.thinkingCueFired = true;
    host.audioPipeline.appendOutputPcm(generateThinkingTonePcm24k());
    host.flushAudioOutput();
  }, THINKING_CUE_DELAY_MS);
}

/** Runs a verbatim preview/notice turn directly through `SpeechChunker` -> `TtsBackend` (zero LLM). */
export async function executeVerbatimTurn(
  host: TurnExecutionHost,
  spokenText: string,
  notice?: VoiceProactiveNotice,
): Promise<void> {
  let target: ResolvedTtsTarget;
  try {
    target = host.tts.resolveTarget();
  } catch (error) {
    host.resolveNotice(notice, { completed: false, interruptedReason: "tts_unconfigured" });
    host.failWithCause(error instanceof CascadedStageError ? error.stage : "tts.mimo", error);
    return;
  }

  const { turnId, responseId } = host.nextTurnIds("verbatim");
  const controller = new AbortController();
  const deliveryTrace = notice?.traceContext
    ? host.tracer?.start("voice.delivery", "span", notice.traceContext, {
        "langfuse.observation.input": { noticeId: notice.id, spokenText: notice.spokenText, contextNote: notice.contextNote },
      })
    : undefined;
  const turnParent = deliveryTrace?.context ?? host.getSessionTraceContext();
  const ttsTrace = startCascadedTtsTrace(host.tracer, turnParent, {
    channel: target.channel,
    stage: target.stage,
    model: target.model,
    voiceId: target.voiceId,
  });
  const turn: ActiveTurnState = {
    turnId,
    responseId,
    controller,
    ledger: new TurnPlaybackLedger(responseId, turnId, target.canDuck),
    canDuck: target.canDuck,
    thinkingCueFired: false,
    firstTextReceived: true,
    outputStreamDone: false,
    spokenText: "",
    notice,
    ttsTrace,
    deliveryTrace,
  };
  host.setActiveTurn(turn);

  const queue = createTurnTtsQueue(host, turn, target);
  const cleaned = sanitizeSpeakableText(spokenText) || spokenText.trim();
  const chunker = new SpeechChunker();
  const slices = [...chunker.push(cleaned), ...chunker.flush()];
  if (slices.length === 0 && cleaned) slices.push(cleaned);

  const transcript = notice?.voiceOnly ? "" : cleaned;
  host.setTranscript(transcript);
  host.publish({
    transcript,
    ...(host.purpose === "preview"
      ? { purpose: "preview", activeVoiceId: host.getConfig().ttsVoiceId }
      : {}),
  });

  slices.forEach((slice, idx) => {
    const chunkId = `chunk_${idx}`;
    turn.ledger.addChunk(chunkId, slice);
    turn.spokenText += slice;
    queue.enqueue(chunkId, slice);
  });
  queue.finish();

  try {
    await queue.waitForDrain();
    if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
    turn.outputStreamDone = true;
    if (!turn.spokenText) host.onTurnDrainedReady();
  } catch (error) {
    if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) {
      settleTurnTraces(turn, { kind: "interrupted", reason: "aborted" });
      return;
    }
    const stage = error instanceof CascadedStageError ? error.stage : target.stage;
    settleTurnTraces(turn, { kind: "error", stage, message: error instanceof Error ? error.message : String(error) });
    controller.abort();
    host.setActiveTurn(undefined);
    host.resolveNotice(notice, { completed: false, interruptedReason: "tts_failed" });
    host.failWithCause(stage, error);
  }
}

function speculativeSnapshotForHost(
  host: TurnExecutionHost,
  truncatedTurnNote: string,
  turnWaterfallNote = "",
): readonly unknown[] {
  const override = host.getConfig().llmOverride;
  return [
    host.getLanguage(),
    host.getContinuingLanguage(),
    host.getHistory().length,
    host.getContextNote(),
    host.getPluginContextNote(),
    host.getAmbientContext?.() ?? "",
    truncatedTurnNote,
    turnWaterfallNote,
    override?.providerId ?? "",
    override?.modelId ?? "",
    host.getTools(),
  ];
}

function buildLlmTurnBaseOptions(
  host: TurnExecutionHost,
  params: {
    readonly userText: string;
    readonly history: readonly VoiceConversationMessage[];
    readonly turnWaterfallNote: string;
    readonly truncatedTurnNote: string;
    readonly traceContext: TraceContext | undefined;
    readonly signal: AbortSignal;
    readonly onTextDelta: (delta: string) => void;
    readonly deferToolCallsUntil?: Promise<"proceed" | "abort">;
  },
): RunCascadedLlmTurnOptions {
  return {
    userText: params.userText,
    language: host.getLanguage(),
    continuingLanguage: host.getContinuingLanguage(),
    history: params.history,
    ambientContext: host.getAmbientContext?.(),
    previousHomeChoices: host.previousHomeChoices,
    pluginContextNote: host.getPluginContextNote(),
    turnWaterfallNote: params.turnWaterfallNote,
    contextNote: host.getContextNote(),
    truncatedTurnNote: params.truncatedTurnNote,
    llmOverride: host.getConfig().llmOverride,
    llmModelManager: host.llmModelManager,
    vault: host.vault,
    tools: host.getTools(),
    signal: params.signal,
    ...(params.deferToolCallsUntil ? { deferToolCallsUntil: params.deferToolCallsUntil } : {}),
    tracer: host.tracer,
    traceContext: params.traceContext,
    onToolTraceContext: host.setToolTraceContext,
    redactSecrets: host.redactSecrets,
    onTextDelta: params.onTextDelta,
    onToolStart: host.onToolStart,
    onToolEnd: host.onToolEnd,
  };
}

/** Launches a speculative LLM turn from a streaming ASR endpoint hypothesis with deferred tool calls. */
export function launchSpeculativeUserTurn(
  host: TurnExecutionHost,
  preemptive: PreemptiveTurnManager,
  hypothesis: string,
): void {
  const normalized = normalizeHypothesisText(hypothesis);
  if (!normalized) return;
  if (preemptive.activeHypothesis !== undefined && normalizeHypothesisText(preemptive.activeHypothesis) === normalized) {
    return;
  }
  const truncatedTurnNote = host.peekTruncatedTurnNote();
  const snapshot = speculativeSnapshotForHost(host, truncatedTurnNote);
  const historySnapshot = [...host.getHistory()];
  preemptive.start(
    hypothesis,
    ({ signal, deferToolCallsUntil, onTextDelta }) =>
      runCascadedLlmTurn(
        buildLlmTurnBaseOptions(host, {
          userText: hypothesis,
          history: historySnapshot,
          turnWaterfallNote: "",
          truncatedTurnNote,
          traceContext: host.getSessionTraceContext(),
          signal,
          deferToolCallsUntil,
          onTextDelta,
        }),
      ),
    snapshot,
  );
}

/** Resolves any active speculative run if the final prompt context matches the speculative launch snapshot. */
export function resolveSpeculativeUserTurn(
  host: TurnExecutionHost,
  preemptive: PreemptiveTurnManager,
  text: string,
  context: { readonly turnWaterfallNote: string; readonly truncatedTurnNote: string },
): PreemptiveResolveResult {
  if (context.turnWaterfallNote) {
    preemptive.cancel();
    return { matched: false };
  }
  return preemptive.resolve(text, speculativeSnapshotForHost(host, context.truncatedTurnNote));
}

/** Runs an LLM-backed user or proactive-notice turn with synchronous plugin hooks and pipelined TTS. */
export async function executeLlmBackedTurn(
  host: TurnExecutionHost,
  input:
    | {
        readonly kind: "user";
        readonly text: string;
        readonly labelSeed: string;
        readonly utteranceId?: string;
        readonly fastPathEnrichBlocks?: readonly PluginTurnContextBlock[];
        readonly userTurnTrace?: Observation;
      }
    | { readonly kind: "notice"; readonly notice: VoiceProactiveNotice },
): Promise<void> {
  const notice = input.kind === "notice" ? input.notice : undefined;
  let userTurnTrace = input.kind === "user" ? input.userTurnTrace : undefined;
  let target: ResolvedTtsTarget;
  try {
    target = host.tts.resolveTarget();
  } catch (error) {
    userTurnTrace?.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": error instanceof Error ? error.message : String(error) });
    host.resolveNotice(notice, { completed: false, interruptedReason: "tts_unconfigured" });
    host.failWithCause(error instanceof CascadedStageError ? error.stage : "tts.mimo", error);
    return;
  }

  const { turnId, responseId } = host.nextTurnIds(
    input.kind === "user" ? input.labelSeed : `notice_${randomUUID().slice(0, 8)}`,
  );
  const controller = new AbortController();
  const deliveryTrace = notice?.traceContext
    ? host.tracer?.start("voice.delivery", "span", notice.traceContext, {
        "langfuse.observation.input": { noticeId: notice.id, spokenText: notice.spokenText, contextNote: notice.contextNote },
      })
    : undefined;
  const turnParent = input.kind === "user"
    ? (userTurnTrace?.context ?? host.getSessionTraceContext())
    : (deliveryTrace?.context ?? host.getSessionTraceContext());
  const turn: ActiveTurnState = {
    turnId,
    responseId,
    controller,
    ledger: new TurnPlaybackLedger(responseId, turnId, target.canDuck),
    canDuck: target.canDuck,
    thinkingCueFired: false,
    firstTextReceived: input.kind === "notice",
    outputStreamDone: false,
    spokenText: "",
    userText: input.kind === "user" ? input.text : undefined,
    notice,
    deliveryTrace,
    userTurnTrace,
  };
  host.setActiveTurn(turn);
  if (input.kind === "user") scheduleTurnThinkingCue(host, turn);

  try {
    let turnWaterfallNote = "";
    let truncatedTurnNote = "";
    if (input.kind === "user") {
      if (host.evaluateVoiceUserTurn) {
        const guard = await host.evaluateVoiceUserTurn(input.text);
        if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) {
          host.cancelPreemptiveTurn?.();
          turn.userTurnTrace?.end({ "langfuse.observation.metadata.cancelled": true });
          turn.userTurnTrace = undefined;
          return;
        }
        if (guard) {
          host.cancelPreemptiveTurn?.();
          clearTurnThinkingCue(turn);
          turn.userTurnTrace?.end({
            "langfuse.observation.output": guard.spokenReply?.trim() ?? "",
            "langfuse.observation.metadata.guardSkipped": true,
          });
          turn.userTurnTrace = undefined;
          host.setActiveTurn(undefined);
          host.onGuardSkipped(guard.spokenReply?.trim());
          return;
        }
      }
      const panelCmd = matchDeterministicPanelCommand(input.text);
      if (panelCmd) {
        const toolName = panelCmd.kind === "close" ? "dismiss_intelligent_ui" : "present_intelligent_ui";
        const panelTool = host.getTools().find((t) => t.schema.name === toolName);
        if (panelTool) {
          host.cancelPreemptiveTurn?.();
          clearTurnThinkingCue(turn);
          const args =
            panelCmd.kind === "close"
              ? { reason: "voice_command" }
              : { goal: panelCmd.goal, facts: "" };
          let spokenReply = "";
          try {
            const res = (await panelTool.execute(args, `${turnId}:${toolName}`, controller.signal)) as
              | { status?: string; dismissed?: boolean }
              | undefined;
            const isEn = host.getLanguage() === "en-US";
            if (panelCmd.kind === "close") {
              spokenReply =
                res?.dismissed === false
                  ? isEn
                    ? "There is no panel open right now."
                    : "现在没有打开的面板。"
                  : isEn
                    ? "Closed the panel."
                    : "好的，已收起面板。";
            } else {
              spokenReply =
                res?.status === "failed"
                  ? isEn
                    ? "The panel could not open right now."
                    : "现在没法打开面板，咱们直接说吧。"
                  : isEn
                    ? "Opening that panel on screen."
                    : "正在屏幕上帮你准备面板。";
            }
          } catch {
            spokenReply =
              host.getLanguage() === "en-US"
                ? "The panel could not open right now."
                : "现在没法打开面板，咱们直接说吧。";
          }
          turn.userTurnTrace?.end({
            "langfuse.observation.output": spokenReply,
            "langfuse.observation.metadata.panelCommand": panelCmd.kind,
          });
          turn.userTurnTrace = undefined;
          host.setActiveTurn(undefined);
          host.onGuardSkipped(spokenReply);
          return;
        }
      }
      let fpEnrichBlocks: readonly PluginTurnContextBlock[] = [];
      if (host.intentRouter) {
        const fpDecision = await host.intentRouter.routeTurn({
          utterance: input.text,
          channel: "voice",
          generation: host.getAudioGeneration?.() ?? 0,
          signal: controller.signal,
        });
        if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) {
          host.cancelPreemptiveTurn?.();
          turn.userTurnTrace?.end({ "langfuse.observation.metadata.cancelled": true });
          turn.userTurnTrace = undefined;
          return;
        }
        if (fpDecision.mode === "handled") {
          host.cancelPreemptiveTurn?.();
          clearTurnThinkingCue(turn);
          if (input.utteranceId) {
            host.markUtteranceHandled?.(input.utteranceId);
          }
          turn.userTurnTrace?.end({
            "langfuse.observation.output": fpDecision.spokenReply?.trim() ?? "",
            "langfuse.observation.metadata.fastPathHandled": true,
          });
          turn.userTurnTrace = undefined;
          host.setActiveTurn(undefined);
          host.onGuardSkipped(fpDecision.spokenReply?.trim());
          return;
        }
        if (fpDecision.mode === "enrich") {
          fpEnrichBlocks = fpDecision.contextBlocks;
        }
      }
      const effectiveEnrichBlocks =
        fpEnrichBlocks.length > 0 ? fpEnrichBlocks : (input.fastPathEnrichBlocks ?? []);
      let draftBlocks: string[] = [];
      if (host.assembleVoiceTurn) {
        const draft = await host.assembleVoiceTurn(input.text);
        if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) {
          host.cancelPreemptiveTurn?.();
          turn.userTurnTrace?.end({ "langfuse.observation.metadata.cancelled": true });
          turn.userTurnTrace = undefined;
          return;
        }
        draftBlocks = draft.contextBlocks.map((b) => b.text.trim()).filter(Boolean);
      }
      turnWaterfallNote = [
        ...effectiveEnrichBlocks.map((b) => b.text.trim()),
        ...draftBlocks,
      ]
        .filter(Boolean)
        .join("\n");
      truncatedTurnNote = host.takeTruncatedTurnNote();
    }

    const queue = createTurnTtsQueue(host, turn, target);
    const chunker = new SpeechChunker();
    let chunkSeq = 0;
    const emitChunk = (speakable: string) => {
      if (!speakable || controller.signal.aborted || host.getActiveTurn() !== turn) return;
      turn.ttsTrace ??= startCascadedTtsTrace(host.tracer, turnParent, {
        channel: target.channel,
        stage: target.stage,
        model: target.model,
        voiceId: target.voiceId,
      });
      const chunkId = `chunk_${chunkSeq++}`;
      turn.ledger.addChunk(chunkId, speakable);
      turn.spokenText += speakable;
      queue.enqueue(chunkId, speakable);
    };

    host.setTranscript("");
    const onDelta = (delta: string) => {
      if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
      if (!turn.firstTextReceived) {
        turn.firstTextReceived = true;
        clearTurnThinkingCue(turn);
      }
      if (!notice?.voiceOnly) host.publish({ transcript: host.appendTranscriptDelta(delta) });
      for (const piece of chunker.push(delta)) emitChunk(piece);
    };

    const preemptive =
      input.kind === "user"
        ? host.resolvePreemptiveTurn?.(input.text, { turnWaterfallNote, truncatedTurnNote })
        : undefined;

    let llmResult: CascadedLlmTurnResult;
    if (preemptive?.matched) {
      if (controller.signal.aborted || host.isDisposed() || host.getActiveTurn() !== turn) {
        preemptive.controller.abort();
        return;
      }
      const onTurnAbort = () => preemptive.controller.abort();
      controller.signal.addEventListener("abort", onTurnAbort, { once: true });
      try {
        if (preemptive.bufferedDeltas.length > 0) {
          const bufferedText = preemptive.bufferedDeltas.join("");
          if (bufferedText) onDelta(bufferedText);
        }
        preemptive.attachDeltaListener(onDelta);
        llmResult = await preemptive.resultPromise;
      } finally {
        controller.signal.removeEventListener("abort", onTurnAbort);
      }
    } else {
      const promptText =
        input.kind === "user"
          ? input.text
          : `[Proactive Notification] 请用简短自然的口语向用户播报以下通知内容：${input.notice.spokenText}`;

      const baseLlmOpts = buildLlmTurnBaseOptions(host, {
        userText: promptText,
        history: host.getHistory(),
        turnWaterfallNote,
        truncatedTurnNote,
        traceContext: turnParent,
        signal: controller.signal,
        onTextDelta: onDelta,
      });
      const isRestrictedNotice =
        input.kind === "notice" &&
        Boolean(
          input.notice.disallowTools ||
            input.notice.kind === "iui_choice" ||
            input.notice.kind === "iui_failure",
        );
      llmResult = await runCascadedLlmTurn(
        isRestrictedNotice
          ? {
              ...baseLlmOpts,
              tools: [],
              disallowTools: true,
            }
          : input.kind === "notice"
            ? {
                ...baseLlmOpts,
                tools: host
                  .getTools()
                  .filter(
                    (t) =>
                      t.schema.name !== "present_intelligent_ui" &&
                      t.schema.name !== "dismiss_intelligent_ui",
                  ),
              }
            : baseLlmOpts,
      );
    }

    if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
    clearTurnThinkingCue(turn);
    for (const piece of chunker.flush()) emitChunk(piece);
    queue.finish();

    if (input.kind === "user") {
      const detectedLang = replyTextLanguage(llmResult.text, host.getLanguage());
      if (detectedLang !== host.getLanguage()) host.setLanguage(detectedLang, true);
    }

    await queue.waitForDrain();
    if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
    turn.outputStreamDone = true;
    if (!turn.spokenText) host.onTurnDrainedReady();
  } catch (error) {
    clearTurnThinkingCue(turn);
    if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) {
      settleTurnTraces(turn, { kind: "interrupted", reason: "aborted" });
      return;
    }
    const stage = error instanceof CascadedStageError ? error.stage : "llm.stream";
    const msg = error instanceof Error ? error.message : String(error);
    settleTurnTraces(turn, { kind: "error", stage, message: msg });
    controller.abort();
    host.setActiveTurn(undefined);
    host.resolveNotice(notice, { completed: false, interruptedReason: "turn_failed" });
    host.failWithCause(stage, error);
  }
}

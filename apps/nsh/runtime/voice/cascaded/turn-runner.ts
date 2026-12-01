import { randomUUID } from "node:crypto";
import { replyTextLanguage, type ConversationLanguage } from "@super-looi/runtime/agent/language";
import type { VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import type { LlmModelManager } from "../../agent/models.js";
import type { AiTurnDraft, PluginVoiceTool, ToolCallBailResult, UserTurnBailResult } from "../../plugins/contracts.js";
import type { Vault } from "../../vault.js";
import type { VoiceAudioPipeline } from "../audio-pipeline.js";
import type { CascadedVoiceConfig, VoiceCredentialStore } from "../credentials.js";
import type { describeVoiceFailure as _describeVoiceFailure } from "../failure.js";
import type { VoiceSessionStatePatch } from "../session.js";
import { createVoiceToolDefinitions, type VoiceToolDefinition } from "../tools/definitions.js";
import type { VoiceToolHost } from "../tools/types.js";
import type { VoiceAudioPort, VoiceProactiveNotice, VoiceTaskBridge } from "../types.js";
import { NOOP_TRACER, type LangfuseTracer, type TraceContext } from "@super-looi/runtime/telemetry";
import { describeVoiceFailure } from "../failure.js";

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
  readonly initialPluginContext?: string;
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
  readonly isQuietHoursNow?: () => boolean;
  readonly onConversationActivity?: () => void;
  readonly controlBody?: VoiceToolHost["controlBody"];
  readonly stopVoiceMotion?: () => Promise<unknown>;
  readonly redactSecrets?: (text: string) => string;
  readonly fetch?: typeof globalThis.fetch;
  readonly onStatePatch: (patch: VoiceSessionStatePatch) => void;
  readonly onAudioLevel?: (level: number) => void;
  readonly onSessionComplete: () => void;
  readonly onSessionError: (errorMessage: string, failure?: ReturnType<typeof _describeVoiceFailure>) => void;
}

export function buildCascadedToolDefinitions(
  options: CascadedVoiceSessionOptions,
  sessionId: string,
  config: CascadedVoiceConfig,
  pluginTools?: readonly PluginVoiceTool[],
): VoiceToolDefinition[] {
  if (options.purpose === "preview") return [];
  return createVoiceToolDefinitions(
    {
      sessionId,
      requestTask: options.requestTask,
      taskBridge: options.taskBridge,
      home: options.home,
      schedule: options.schedule,
      controlBody: options.controlBody,
      pluginTools,
      evaluateToolCall: options.evaluateVoiceToolCall,
      redactSecrets: options.redactSecrets,
    },
    [config.cloudAsrApiKey, config.ttsCustomApiKey],
  );
}

export function emitCascadedSessionFailure(
  options: CascadedVoiceSessionOptions,
  sessionId: string,
  config: CascadedVoiceConfig,
  stage: string,
  error: unknown,
): void {
  const rawFailure = describeVoiceFailure(stage, error, config.cloudAsrApiKey);
  const redact = (value: string): string => {
    let out = options.redactSecrets ? options.redactSecrets(value) : value;
    if (config.ttsCustomApiKey) out = out.replaceAll(config.ttsCustomApiKey, "[redacted]");
    return out;
  };
  const failure = {
    ...rawFailure,
    ...(rawFailure.code ? { code: redact(rawFailure.code) } : {}),
    message: redact(rawFailure.message),
  };
  (options.tracer ?? NOOP_TRACER)
    .start("voice.session", "span", { traceId: "", traceName: "voice.session", sessionId })
    .end({
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": failure.message,
      "langfuse.observation.metadata.failureStage": failure.stage,
      "langfuse.observation.metadata.errorCode": failure.code,
      "langfuse.observation.metadata.providerId": "cascaded",
    });
  options.onSessionError(
    `@looi:runtimeVoiceStageFailed|${JSON.stringify({
      provider: "cascaded",
      stage: failure.stage,
      ...(failure.code ? { code: failure.code } : {}),
      detail: failure.message,
    })}`,
    failure,
  );
}
import { CascadedStageError, isAbortError } from "./asr.js";
import { generateThinkingTonePcm24k, sanitizeSpeakableText, SpeechChunker } from "./chunker.js";
import { runCascadedLlmTurn } from "./llm-turn.js";
import { TurnPlaybackLedger } from "./playback-ledger.js";
import { TtsBackend, TtsSynthesisQueue, type ResolvedTtsTarget } from "./tts.js";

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
  firstTextReceived: boolean;
  outputStreamDone: boolean;
  spokenText: string;
  userText?: string;
  notice?: VoiceProactiveNotice;
}

export interface TurnExecutionHost {
  readonly purpose: "conversation" | "preview";
  readonly audio: VoiceAudioPort;
  readonly audioPipeline: VoiceAudioPipeline;
  readonly tts: TtsBackend;
  readonly vault: Vault;
  readonly llmModelManager?: LlmModelManager;
  readonly getConfig: () => CascadedVoiceConfig;
  readonly getLanguage: () => ConversationLanguage;
  readonly getContinuingLanguage: () => boolean;
  readonly setLanguage: (lang: ConversationLanguage, continuing: boolean) => void;
  readonly getHistory: () => readonly VoiceConversationMessage[];
  readonly getTools: () => readonly VoiceToolDefinition[];
  readonly previousHomeChoices: string;
  readonly getPluginContextNote: () => string;
  readonly getContextNote: () => string;
  readonly takeTruncatedTurnNote: () => string;
  readonly evaluateVoiceUserTurn?: (
    text: string,
  ) => Promise<(Exclude<UserTurnBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  readonly assembleVoiceTurn?: (text: string) => Promise<AiTurnDraft>;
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
      const subId = turn.ledger.recordPcmSegment(chunkId, subIndex, pcm24k.byteLength);
      const res = host.audioPipeline.appendOutputPcm(pcm24k, undefined, undefined, {
        responseId: turn.responseId,
        turnId: turn.turnId,
        chunkId: subId,
      });
      if (res === "overflow") {
        host.onInterruptOverflow();
      }
    },
    onChunkSynthDone: (chunkId) => {
      turn.ledger.markChunkSynthDone(chunkId);
    },
    onSystemUtterance: (utteranceId, spoken) => {
      if (host.isDisposed() || host.getActiveTurn() !== turn || turn.controller.signal.aborted) return;
      host.setPhaseSpeaking();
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
  };
  host.setActiveTurn(turn);

  const queue = createTurnTtsQueue(host, turn, target);
  const cleaned = sanitizeSpeakableText(spokenText) || spokenText.trim();
  const chunker = new SpeechChunker();
  const slices = [...chunker.push(cleaned), ...chunker.flush()];
  if (slices.length === 0 && cleaned) slices.push(cleaned);

  const display = cleaned.slice(-4096);
  host.setTranscript(display);
  host.publish({
    transcript: display,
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
    if (host.isDisposed() || host.getActiveTurn() !== turn || isAbortError(error, controller.signal)) return;
    host.setActiveTurn(undefined);
    host.resolveNotice(notice, { completed: false, interruptedReason: "tts_failed" });
    host.failWithCause(error instanceof CascadedStageError ? error.stage : target.stage, error);
  }
}

/** Runs an LLM-backed user or proactive-notice turn with synchronous plugin hooks and pipelined TTS. */
export async function executeLlmBackedTurn(
  host: TurnExecutionHost,
  input:
    | { readonly kind: "user"; readonly text: string; readonly labelSeed: string }
    | { readonly kind: "notice"; readonly notice: VoiceProactiveNotice },
): Promise<void> {
  const notice = input.kind === "notice" ? input.notice : undefined;
  let target: ResolvedTtsTarget;
  try {
    target = host.tts.resolveTarget();
  } catch (error) {
    host.resolveNotice(notice, { completed: false, interruptedReason: "tts_unconfigured" });
    host.failWithCause(error instanceof CascadedStageError ? error.stage : "tts.mimo", error);
    return;
  }

  const { turnId, responseId } = host.nextTurnIds(
    input.kind === "user" ? input.labelSeed : `notice_${randomUUID().slice(0, 8)}`,
  );
  const controller = new AbortController();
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
  };
  host.setActiveTurn(turn);
  if (input.kind === "user") scheduleTurnThinkingCue(host, turn);

  try {
    let turnWaterfallNote = "";
    let truncatedTurnNote = "";
    if (input.kind === "user") {
      if (host.evaluateVoiceUserTurn) {
        const guard = await host.evaluateVoiceUserTurn(input.text);
        if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
        if (guard) {
          clearTurnThinkingCue(turn);
          host.setActiveTurn(undefined);
          host.onGuardSkipped(guard.spokenReply?.trim());
          return;
        }
      }
      if (host.assembleVoiceTurn) {
        const draft = await host.assembleVoiceTurn(input.text);
        if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
        turnWaterfallNote = draft.contextBlocks.map((b) => b.text.trim()).filter(Boolean).join("\n");
      }
      truncatedTurnNote = host.takeTruncatedTurnNote();
    }

    const queue = createTurnTtsQueue(host, turn, target);
    const chunker = new SpeechChunker();
    let chunkSeq = 0;
    const emitChunk = (speakable: string) => {
      if (!speakable || controller.signal.aborted || host.getActiveTurn() !== turn) return;
      const chunkId = `chunk_${chunkSeq++}`;
      turn.ledger.addChunk(chunkId, speakable);
      turn.spokenText += speakable;
      queue.enqueue(chunkId, speakable);
    };

    host.setTranscript("");
    const promptText =
      input.kind === "user"
        ? input.text
        : `[Proactive Notification] 请用简短自然的口语向用户播报以下通知内容：${input.notice.spokenText}`;

    const llmResult = await runCascadedLlmTurn({
      userText: promptText,
      language: host.getLanguage(),
      continuingLanguage: host.getContinuingLanguage(),
      history: host.getHistory(),
      previousHomeChoices: host.previousHomeChoices,
      pluginContextNote: host.getPluginContextNote(),
      turnWaterfallNote,
      contextNote: host.getContextNote(),
      truncatedTurnNote,
      llmOverride: host.getConfig().llmOverride,
      llmModelManager: host.llmModelManager,
      vault: host.vault,
      tools: host.getTools(),
      signal: controller.signal,
      redactSecrets: host.redactSecrets,
      onTextDelta: (delta) => {
        if (host.isDisposed() || host.getActiveTurn() !== turn || controller.signal.aborted) return;
        if (!turn.firstTextReceived) {
          turn.firstTextReceived = true;
          clearTurnThinkingCue(turn);
        }
        host.publish({ transcript: host.appendTranscriptDelta(delta) });
        for (const piece of chunker.push(delta)) emitChunk(piece);
      },
      onToolStart: host.onToolStart,
      onToolEnd: host.onToolEnd,
    });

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
    if (host.isDisposed() || host.getActiveTurn() !== turn || isAbortError(error, controller.signal)) return;
    host.setActiveTurn(undefined);
    host.resolveNotice(notice, { completed: false, interruptedReason: "turn_failed" });
    host.failWithCause(error instanceof CascadedStageError ? error.stage : "llm.stream", error);
  }
}

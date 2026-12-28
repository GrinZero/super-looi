import { NOOP_TRACER, type LangfuseTracer, type Observation, type TraceContext, type VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import type { createLooiModelsRegistry } from "@super-looi/runtime/agent/llm-providers";
import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import type { CascadedVoiceConfig } from "../credentials.js";
import { describeVoiceFailure } from "../failure.js";
import type { VoiceAudioPort } from "../types.js";
import { CascadedStageError, isAbortError, type AsrBackend } from "./asr.js";

type ModelsRegistry = ReturnType<typeof createLooiModelsRegistry>;
type PiModel = Parameters<ModelsRegistry["streamSimple"]>[0];
type PiAssistantMessage = Awaited<ReturnType<ModelsRegistry["completeSimple"]>>;

export interface LocalAsrMetricsPayload {
  modelLoadMs?: number;
  decodeMs?: number;
  audioMs?: number;
}

export function parseLocalAsrMetrics(raw: string | undefined): LocalAsrMetricsPayload | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      modelLoadMs?: unknown;
      model_load_ms?: unknown;
      decodeMs?: unknown;
      decode_ms?: unknown;
      audioMs?: unknown;
      audio_ms?: unknown;
    };
    const modelLoadMs = Number(parsed.modelLoadMs ?? parsed.model_load_ms);
    const decodeMs = Number(parsed.decodeMs ?? parsed.decode_ms);
    const audioMs = Number(parsed.audioMs ?? parsed.audio_ms);
    if (!Number.isFinite(decodeMs)) return undefined;
    return {
      ...(Number.isFinite(modelLoadMs) && modelLoadMs > 0 ? { modelLoadMs } : {}),
      decodeMs: Math.max(0, decodeMs),
      ...(Number.isFinite(audioMs) && audioMs >= 0 ? { audioMs } : {}),
    };
  } catch {
    return undefined;
  }
}

export function recordLocalAsrSubSpans(
  tracer: LangfuseTracer | undefined,
  parent: TraceContext | undefined,
  audio: VoiceAudioPort,
  endedAtMs: number,
): LocalAsrMetricsPayload | undefined {
  const metrics = parseLocalAsrMetrics(audio.takeLocalAsrMetrics?.());
  if (!metrics || !tracer?.enabled || !parent) return metrics;
  const loadMs = metrics.modelLoadMs ?? 0;
  const decodeMs = metrics.decodeMs ?? 0;
  const totalMs = loadMs + decodeMs;
  let cursor = endedAtMs - totalMs;
  if (loadMs > 0) {
    tracer.recordSpan({
      name: "asr.local.model_load",
      type: "span",
      parent,
      startTimeMs: cursor,
      endTimeMs: cursor + loadMs,
      attributes: {
        "langfuse.observation.metadata.durationMs": loadMs,
      },
    });
    cursor += loadMs;
  }
  tracer.recordSpan({
    name: "asr.local.decode",
    type: "span",
    parent,
    startTimeMs: cursor,
    endTimeMs: cursor + decodeMs,
    attributes: {
      "langfuse.observation.metadata.durationMs": decodeMs,
      ...(metrics.audioMs !== undefined ? { "langfuse.observation.metadata.audioDurationMs": metrics.audioMs } : {}),
    },
  });
  return metrics;
}

export function startCascadedSessionObservation(
  tracer: LangfuseTracer | undefined,
  sessionId: string,
  purpose: "conversation" | "preview",
  config: CascadedVoiceConfig,
): Observation {
  return (tracer ?? NOOP_TRACER).start(
    "voice.session",
    "span",
    { traceId: "", traceName: "voice.session", sessionId },
    {
      "langfuse.observation.metadata.providerId": "cascaded",
      "langfuse.observation.metadata.purpose": purpose,
      "langfuse.observation.metadata.asrMode": config.asrMode,
      "langfuse.observation.metadata.ttsSource": config.ttsSource,
    },
  );
}

export function endCascadedSessionObservation(
  obs: Observation | undefined,
  messages: ReadonlyArray<{ role: string; content: string }>,
  closeReason: string,
  failure?: { stage: string; code?: string; message: string },
): void {
  if (!obs) return;
  const lastIsAssistant = messages.at(-1)?.role === "assistant";
  obs.end({
    "langfuse.observation.input": lastIsAssistant ? messages.slice(0, -1) : messages,
    "langfuse.observation.output": lastIsAssistant ? [messages[messages.length - 1]] : [],
    "langfuse.observation.metadata.closeReason": closeReason,
    ...(failure
      ? {
          "langfuse.observation.level": "ERROR",
          "langfuse.observation.status_message": failure.message,
          "langfuse.observation.metadata.failureStage": failure.stage,
          ...(failure.code ? { "langfuse.observation.metadata.errorCode": failure.code } : {}),
        }
      : {}),
  });
}

export function cascadedLlmGenerationAttributes(
  model: PiModel,
  message: PiAssistantMessage,
  firstDeltaMs?: number,
) {
  const usage = message.usage;
  const toolCallsCount = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === "toolCall").length
    : 0;
  const usageReported =
    (usage.input ?? 0) > 0 ||
    (usage.output ?? 0) > 0 ||
    (usage.cacheRead ?? 0) > 0 ||
    (usage.cacheWrite ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0;
  const priced =
    usage.cost.totalFromProvider === true ||
    [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite].some((v) => v > 0);
  return {
    "langfuse.observation.output": message.content,
    ...(message.stopReason ? { "langfuse.observation.metadata.stopReason": message.stopReason } : {}),
    "langfuse.observation.metadata.toolCallsCount": toolCallsCount,
    "langfuse.observation.metadata.usage_reported": usageReported,
    ...(message.stopReason === "aborted" ? { "langfuse.observation.metadata.cancelled": true } : {}),
    ...(firstDeltaMs !== undefined ? { "langfuse.observation.completion_start_time": firstDeltaMs } : {}),
    "langfuse.observation.usage_details": {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      total: usage.totalTokens,
      ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
    },
    ...(priced
      ? {
          "langfuse.observation.cost_details": {
            input: usage.cost.input,
            output: usage.cost.output,
            cacheRead: usage.cost.cacheRead,
            cacheWrite: usage.cost.cacheWrite,
            total: usage.cost.total,
          },
        }
      : {}),
    ...(message.stopReason === "error"
      ? {
          "langfuse.observation.level": "ERROR",
          "langfuse.observation.status_message": message.errorMessage || "LLM stream failed",
        }
      : {}),
  };
}

export interface CascadedTtsTraceTracker {
  onFirstAudio(atMs?: number): void;
  recordPcmChunk(bytes: number): void;
  end(extra?: { cancelled?: boolean; error?: string; stage?: string }): void;
}

export function startCascadedTtsTrace(
  tracer: LangfuseTracer | undefined,
  parent: TraceContext | undefined,
  meta: { channel: string; stage: string; model: string; voiceId: string },
): CascadedTtsTraceTracker {
  const startedAt = Date.now();
  const obs = tracer?.start("cascaded.tts", "span", parent, {
    "langfuse.observation.metadata.channel": meta.channel,
    "langfuse.observation.metadata.stage": meta.stage,
    "langfuse.observation.metadata.model": meta.model,
    "langfuse.observation.metadata.voiceId": meta.voiceId,
  }, startedAt);
  let firstAudioMs: number | undefined;
  let chunksCount = 0;
  let outputBytes = 0;
  let ended = false;
  return {
    onFirstAudio(atMs = Date.now()) {
      if (firstAudioMs === undefined) firstAudioMs = atMs;
    },
    recordPcmChunk(bytes) {
      if (firstAudioMs === undefined) firstAudioMs = Date.now();
      chunksCount++;
      outputBytes += bytes;
    },
    end(extra = {}) {
      if (ended) return;
      ended = true;
      observerEnd(obs, {
        ...(firstAudioMs !== undefined
          ? {
              "langfuse.observation.completion_start_time": firstAudioMs,
              "langfuse.observation.metadata.ttfaMs": Math.max(0, firstAudioMs - startedAt),
            }
          : {}),
        "langfuse.observation.metadata.chunksCount": chunksCount,
        "langfuse.observation.metadata.outputBytes": outputBytes,
        ...(extra.cancelled ? { "langfuse.observation.metadata.cancelled": true } : {}),
        ...(extra.error
          ? {
              "langfuse.observation.level": "ERROR",
              "langfuse.observation.status_message": extra.error,
              ...(extra.stage ? { "langfuse.observation.metadata.failureStage": extra.stage } : {}),
            }
          : {}),
      });
    },
  };
}

function observerEnd(obs: Observation | undefined, output?: Record<string, unknown>, endTimeMs?: number): void {
  obs?.end(output, endTimeMs);
}

/** Runs ASR for a single utterance inside a `cascaded.user_turn` -> `cascaded.asr` trace pair. */
export async function transcribeUtteranceWithTrace(params: {
  tracer?: LangfuseTracer;
  sessionTrace?: Observation;
  seq: number;
  durationMs: number;
  asrMode: CascadedVoiceConfig["asrMode"];
  asr: AsrBackend;
  audio: VoiceAudioPort;
  pcm: Uint8Array;
  utteranceId?: string;
  language: ConversationLanguage;
  signal: AbortSignal;
  isSuperseded: () => boolean;
}): Promise<
  | { readonly status: "ok"; readonly text: string; readonly turnSpan?: Observation }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly error: unknown }
> {
  const { tracer, sessionTrace, seq, durationMs, asrMode, asr, audio, pcm, utteranceId, language, signal, isSuperseded } = params;
  const turnSpan = tracer?.start("cascaded.user_turn", "span", sessionTrace?.context, {
    "langfuse.observation.metadata.turn": seq,
    "langfuse.observation.metadata.audioDurationMs": durationMs,
  });
  const asrSpan = tracer?.start("cascaded.asr", "span", turnSpan?.context, {
    "langfuse.observation.metadata.asrMode": asrMode,
  });
  try {
    const text = await asr.transcribe(pcm, 16000, { signal, language, utteranceId });
    const asrEnded = Date.now();
    const metrics = asrMode === "local" ? recordLocalAsrSubSpans(tracer, asrSpan?.context, audio, asrEnded) : undefined;
    asrSpan?.end({
      "langfuse.observation.output": text,
      ...(metrics?.modelLoadMs !== undefined ? { "langfuse.observation.metadata.modelLoadMs": metrics.modelLoadMs } : {}),
      ...(metrics?.decodeMs !== undefined ? { "langfuse.observation.metadata.decodeMs": metrics.decodeMs } : {}),
    }, asrEnded);
    return { status: "ok", text, turnSpan };
  } catch (error) {
    if (isSuperseded() || isAbortError(error, signal)) {
      asrSpan?.end({ "langfuse.observation.metadata.cancelled": true });
      turnSpan?.end({ "langfuse.observation.metadata.cancelled": true });
      return { status: "cancelled" };
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    const stage = error instanceof CascadedStageError ? error.stage : "asr.local";
    asrSpan?.end({
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": errMsg,
      "langfuse.observation.metadata.failureStage": stage,
    });
    turnSpan?.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": errMsg });
    return { status: "error", error };
  }
}

export interface TurnTraceSet {
  ttsTrace?: CascadedTtsTraceTracker;
  deliveryTrace?: Observation;
  userTurnTrace?: Observation;
}

/** Finalizes turn-level TTS, delivery, and user_turn spans consistently across complete/abort/error paths. */
export function settleTurnTraces(
  turn: TurnTraceSet,
  outcome:
    | { readonly kind: "completed"; readonly spokenText: string }
    | { readonly kind: "interrupted"; readonly reason: string; readonly spokenText?: string }
    | { readonly kind: "error"; readonly message: string; readonly stage: string },
): void {
  if (outcome.kind === "completed") {
    turn.ttsTrace?.end();
    turn.deliveryTrace?.end({ "langfuse.observation.output": { status: "completed", spokenText: outcome.spokenText } });
    turn.userTurnTrace?.end({ "langfuse.observation.output": outcome.spokenText });
  } else if (outcome.kind === "interrupted") {
    turn.ttsTrace?.end({ cancelled: true });
    turn.deliveryTrace?.end({ "langfuse.observation.output": { status: "interrupted", reason: outcome.reason } });
    turn.userTurnTrace?.end({
      "langfuse.observation.metadata.cancelled": true,
      ...(outcome.spokenText !== undefined ? { "langfuse.observation.output": outcome.spokenText } : {}),
    });
  } else {
    turn.ttsTrace?.end({ error: outcome.message, stage: outcome.stage });
    turn.deliveryTrace?.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": outcome.message });
    turn.userTurnTrace?.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": outcome.message });
  }
  turn.userTurnTrace = undefined;
}

interface DescribedCascadedFailure {
  readonly failure: { readonly stage: string; readonly code?: string; readonly message: string };
  readonly uiError: string;
}

/** Shared secret-redacting failure description plus the user-facing i18n error payload. */
function describeCascadedFailure(
  options: { readonly redactSecrets?: (text: string) => string },
  config: CascadedVoiceConfig,
  stage: string,
  error: unknown,
): DescribedCascadedFailure {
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
  const isAudioInterrupted =
    failure.stage === "audio.pipeline" && failure.message.includes("audio interrupted:");
  const uiError =
    failure.code === "ERR_LLM_UNCONFIGURED"
      ? `@looi:runtimeCascadedLlmUnconfigured|${JSON.stringify({ stage: failure.stage, code: failure.code })}`
      : failure.code === "ERR_LLM_PROVIDER_NOT_FOUND"
        ? `@looi:runtimeCascadedLlmProviderMissing|${JSON.stringify({
            stage: failure.stage,
            code: failure.code,
            detail: failure.message,
          })}`
        : isAudioInterrupted
          ? `@looi:runtimeVoiceAudioInterrupted|${JSON.stringify({ detail: failure.message })}`
          : `@looi:runtimeVoiceStageFailed|${JSON.stringify({
              provider: "cascaded",
              stage: failure.stage,
              ...(failure.code ? { code: failure.code } : {}),
              detail: failure.message,
            })}`;
  return { failure, uiError };
}

/** Records a turn-scoped failure under the still-open session trace and returns the UI error payload. */
export function describeCascadedTurnFailure(
  options: {
    readonly tracer?: LangfuseTracer;
    readonly redactSecrets?: (text: string) => string;
  },
  sessionId: string,
  config: CascadedVoiceConfig,
  stage: string,
  error: unknown,
  sessionContext?: TraceContext,
): DescribedCascadedFailure {
  const described = describeCascadedFailure(options, config, stage, error);
  (options.tracer ?? NOOP_TRACER)
    .start("voice.turn", "span", sessionContext ?? { traceId: "", traceName: "voice.session", sessionId })
    .end({
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": described.failure.message,
      "langfuse.observation.metadata.failureStage": described.failure.stage,
      ...(described.failure.code ? { "langfuse.observation.metadata.errorCode": described.failure.code } : {}),
      "langfuse.observation.metadata.providerId": "cascaded",
    });
  return described;
}

/** Redacts, closes or records an error on `voice.session`, and emits `onSessionError`. */
export function emitCascadedSessionFailure(
  options: {
    readonly tracer?: LangfuseTracer;
    readonly redactSecrets?: (text: string) => string;
    readonly onSessionError: (errorMessage: string, failure?: ReturnType<typeof describeVoiceFailure>) => void;
  },
  sessionId: string,
  config: CascadedVoiceConfig,
  stage: string,
  error: unknown,
  existingSessionTrace?: { readonly obs: Observation; readonly messages: ReadonlyArray<VoiceConversationMessage> },
): void {
  const { failure, uiError } = describeCascadedFailure(options, config, stage, error);
  if (existingSessionTrace) {
    endCascadedSessionObservation(existingSessionTrace.obs, existingSessionTrace.messages, "error", failure);
  } else {
    (options.tracer ?? NOOP_TRACER)
      .start("voice.session", "span", { traceId: "", traceName: "voice.session", sessionId })
      .end({
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": failure.message,
        "langfuse.observation.metadata.failureStage": failure.stage,
        "langfuse.observation.metadata.errorCode": failure.code,
        "langfuse.observation.metadata.providerId": "cascaded",
      });
  }
  options.onSessionError(uiError, failure);
}

/** Encapsulates cascaded voice session root trace lifecycle and per-call tool trace mapping. */
export class CascadedSessionTraceTracker {
  private sessionTrace?: Observation;
  private sessionEnded = false;
  private readonly toolTraceContexts = new Map<string, TraceContext>();

  openSession(
    tracer: LangfuseTracer | undefined,
    sessionId: string,
    purpose: "conversation" | "preview",
    config: CascadedVoiceConfig,
  ): void {
    this.sessionTrace ??= startCascadedSessionObservation(tracer, sessionId, purpose, config);
    this.registerSecrets(tracer, config);
  }

  registerSecrets(tracer: LangfuseTracer | undefined, config: CascadedVoiceConfig): void {
    if (config.cloudAsrApiKey) tracer?.registerSecret(config.cloudAsrApiKey);
    if (config.ttsCustomApiKey) tracer?.registerSecret(config.ttsCustomApiKey);
  }

  context(): TraceContext | undefined {
    return this.sessionTrace?.context;
  }

  observation(): Observation | undefined {
    return this.sessionTrace;
  }

  setToolContext(callId: string, context: TraceContext | undefined): void {
    if (context) this.toolTraceContexts.set(callId, context);
    else this.toolTraceContexts.delete(callId);
  }

  getToolContext(callId: string): TraceContext | undefined {
    return this.toolTraceContexts.get(callId);
  }

  endSession(messages: ReadonlyArray<VoiceConversationMessage>, reason: string): void {
    if (!this.sessionEnded) {
      this.sessionEnded = true;
      endCascadedSessionObservation(this.sessionTrace, messages, reason);
    }
    this.toolTraceContexts.clear();
  }

  takeFailureTarget(messages: ReadonlyArray<VoiceConversationMessage>) {
    if (!this.sessionTrace || this.sessionEnded) return undefined;
    this.sessionEnded = true;
    return { obs: this.sessionTrace, messages };
  }
}

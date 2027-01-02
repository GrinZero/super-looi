import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  getCurrentSystemMessage,
  getSystemMessageText,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { completeSingleTurnLlm, resolvePiModelAndStream } from "@super-looi/runtime/agent";
import type { AgentModelTier } from "@super-looi/runtime/agent/tiered-models";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";
import {
  buildCassetteKey,
  CassetteStore,
  computeRequestDigest,
  createSecretRedactor,
  emptyUsage,
  estimateCostUsd,
} from "./cassette.js";
import type {
  EvalGatewayHandle,
  EvalModelMode,
  EvalModelTarget,
  EvalUsage,
  RecordedAssistantPayload,
} from "./types.js";

export interface EvalGatewayOptions {
  readonly mode: EvalModelMode;
  readonly target: EvalModelTarget;
  readonly suite: string;
  readonly caseId: string;
  readonly cassette?: CassetteStore;
  readonly recordCassette?: CassetteStore;
  readonly strictDigest?: boolean;
  readonly secrets?: readonly string[];
}

function toAssistantMessage(
  model: Model<Api>,
  payload: RecordedAssistantPayload,
): AssistantMessage {
  const input = payload.usage?.input ?? 0;
  const output = payload.usage?.output ?? 0;
  const cacheRead = payload.usage?.cacheRead ?? 0;
  const cacheWrite = payload.usage?.cacheWrite ?? 0;
  const totalTokens = payload.usage?.totalTokens ?? input + output + cacheRead + cacheWrite;
  return {
    role: "assistant",
    content: structuredClone(payload.content) as AssistantMessage["content"],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: payload.stopReason,
    ...(payload.errorMessage ? { errorMessage: payload.errorMessage } : {}),
    timestamp: Date.now(),
  };
}

const EPHEMERAL_EVAL_PATH_RE =
  /(?:[A-Za-z]:)?[^\s"'`]*?looi-eval-(?:agent|dream|vmem)-[A-Za-z0-9_-]+/g;
const EPHEMERAL_ACT_RE = /\b(?:act|rec)_\d+_[a-z0-9]+\b/gi;
const EPHEMERAL_READBACK_RE = /\breadback_(?:applied_)?\d+\b/gi;
const EPHEMERAL_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EPHEMERAL_ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

function normalizeForDigest(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(EPHEMERAL_EVAL_PATH_RE, "<EVAL_TMP>")
      .replace(EPHEMERAL_ACT_RE, "<ACT_REC_ID>")
      .replace(EPHEMERAL_READBACK_RE, "<READBACK_ID>")
      .replace(EPHEMERAL_UUID_RE, "<UUID>")
      .replace(EPHEMERAL_ISO_RE, "<ISO_TS>");
  }
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalizeForDigest);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = normalizeForDigest(item);
  }
  return out;
}

function summarizeContextDigest(context: Parameters<StreamFn>[1]): string {
  const sys = getCurrentSystemMessage(context.messages);
  const systemText = sys ? getSystemMessageText(sys) : "";
  const nonVolatileMessages = context.messages.map((msg) => {
    const rec = msg as unknown as Record<string, unknown>;
    return {
      role: rec.role,
      content: rec.content,
      ...(rec.toolCallId ? { toolCallId: rec.toolCallId } : {}),
      ...(rec.toolName ? { toolName: rec.toolName } : {}),
    };
  });
  return computeRequestDigest(
    normalizeForDigest({
      systemPrompt: systemText,
      tools: (sys?.toolsAdded ?? []).map((t) => t.name),
      messages: nonVolatileMessages,
    }),
  );
}

export class EvalModelGateway implements EvalGatewayHandle {
  readonly mode: EvalModelMode;
  readonly model: string;
  readonly providerId: string;
  private readonly redact: (text: string) => string;
  private readonly callCounters = new Map<string, number>();
  private usageAcc: EvalUsage = emptyUsage();

  constructor(private readonly options: EvalGatewayOptions) {
    this.mode = options.mode;
    this.model = options.target.model;
    this.providerId = options.target.providerId ?? "looi";
    this.redact = createSecretRedactor([
      ...(options.secrets ?? []),
      ...(options.target.apiKey ? [options.target.apiKey] : []),
    ]);
  }

  private isAnthropicEndpoint(): boolean {
    const base = (this.options.target.baseUrl ?? "").toLowerCase();
    return base.includes("/anthropic");
  }

  resolveModelSpec(): Model<Api> {
    const anthropic = this.isAnthropicEndpoint();
    const isMiniMaxM31 = /minimax-m3\.1/i.test(this.model);
    return {
      id: this.model,
      name: this.model,
      api: anthropic ? "anthropic-messages" : "openai-completions",
      provider: this.providerId,
      baseUrl: this.options.target.baseUrl ?? "https://eval.invalid/v1",
      reasoning: anthropic && isMiniMaxM31,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: isMiniMaxM31 ? 1_000_000 : 65536,
      maxTokens: isMiniMaxM31 ? 524_288 : 4096,
      ...(anthropic && isMiniMaxM31
        ? { compat: { forceAdaptiveThinking: true } as unknown as Model<Api>["compat"] }
        : {}),
    };
  }

  resolveModelsRegistry(): Models {
    const modelSpec = this.resolveModelSpec();
    const models = createModels();
    const key = this.options.target.apiKey || "eval-offline-key";
    models.setProvider(
      createProvider({
        id: this.providerId,
        name: "Super-LOOI Eval Gateway",
        baseUrl: modelSpec.baseUrl,
        auth: {
          apiKey: {
            name: "Eval API Key",
            resolve: async () => ({ auth: { apiKey: key } }),
          },
        },
        models: [modelSpec],
        api: this.isAnthropicEndpoint() ? anthropicMessagesApi() : openAICompletionsApi(),
      }),
    );
    return models;
  }

  peekAccumulatedUsage(): EvalUsage {
    return { ...this.usageAcc };
  }

  consumeAccumulatedUsage(): EvalUsage {
    const snapshot = this.usageAcc;
    this.usageAcc = emptyUsage();
    return snapshot;
  }

  private addUsageFromMessage(modelId: string, message: AssistantMessage): void {
    const u = message.usage;
    const inputTokens = u?.input ?? 0;
    const outputTokens = u?.output ?? 0;
    const cacheReadTokens = u?.cacheRead ?? 0;
    const cacheWriteTokens = u?.cacheWrite ?? 0;
    const totalTokens = u?.totalTokens ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    const providerCost = u?.cost?.totalFromProvider ? u.cost.total : 0;
    const costUsd =
      providerCost > 0
        ? providerCost
        : estimateCostUsd(modelId, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
    this.usageAcc = {
      inputTokens: this.usageAcc.inputTokens + inputTokens,
      outputTokens: this.usageAcc.outputTokens + outputTokens,
      cacheReadTokens: this.usageAcc.cacheReadTokens + cacheReadTokens,
      cacheWriteTokens: this.usageAcc.cacheWriteTokens + cacheWriteTokens,
      totalTokens: this.usageAcc.totalTokens + totalTokens,
      costUsd: Number((this.usageAcc.costUsd + costUsd).toFixed(6)),
      calls: this.usageAcc.calls + 1,
    };
  }

  async completeText(request: {
    readonly systemPrompt?: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
    readonly label?: string;
    readonly mockResponseText?: string;
  }): Promise<{ readonly text: string; readonly usage: EvalUsage; readonly latencyMs: number }> {
    const started = performance.now();
    const beforeCalls = this.usageAcc;
    this.usageAcc = emptyUsage();
    const streamFn = this.createStreamFn({
      label: request.label ?? "single_turn",
      ...(request.mockResponseText !== undefined
        ? {
            mockResponder: () => ({
              content: [{ type: "text", text: request.mockResponseText! }],
              stopReason: "stop",
              usage: { input: 80, output: 20, totalTokens: 100 },
            }),
          }
        : {}),
    });
    try {
      const res = await completeSingleTurnLlm(
        {
          model: this.model,
          providerId: this.providerId,
          modelSpec: this.resolveModelSpec(),
          streamFn,
        },
        {
          systemPrompt: request.systemPrompt,
          prompt: request.prompt,
          maxTokens: request.maxTokens,
          signal: request.signal,
        },
      );
      const turnUsage = this.usageAcc;
      this.usageAcc = {
        inputTokens: beforeCalls.inputTokens + turnUsage.inputTokens,
        outputTokens: beforeCalls.outputTokens + turnUsage.outputTokens,
        cacheReadTokens: beforeCalls.cacheReadTokens + turnUsage.cacheReadTokens,
        cacheWriteTokens: beforeCalls.cacheWriteTokens + turnUsage.cacheWriteTokens,
        totalTokens: beforeCalls.totalTokens + turnUsage.totalTokens,
        costUsd: Number((beforeCalls.costUsd + turnUsage.costUsd).toFixed(6)),
        calls: beforeCalls.calls + turnUsage.calls,
      };
      return {
        text: res.text,
        usage: turnUsage,
        latencyMs: Number((performance.now() - started).toFixed(2)),
      };
    } catch (error) {
      const partial = this.usageAcc;
      this.usageAcc = {
        inputTokens: beforeCalls.inputTokens + partial.inputTokens,
        outputTokens: beforeCalls.outputTokens + partial.outputTokens,
        cacheReadTokens: beforeCalls.cacheReadTokens + partial.cacheReadTokens,
        cacheWriteTokens: beforeCalls.cacheWriteTokens + partial.cacheWriteTokens,
        totalTokens: beforeCalls.totalTokens + partial.totalTokens,
        costUsd: Number((beforeCalls.costUsd + partial.costUsd).toFixed(6)),
        calls: beforeCalls.calls + partial.calls,
      };
      throw error;
    }
  }

  createStreamFn(options?: {
    readonly label?: string;
    readonly tracer?: LangfuseTracer;
    readonly getTraceContext?: () => TraceContext | undefined;
    readonly tier?: AgentModelTier;
    readonly mockResponder?: (
      context: unknown,
      callIndex: number,
    ) => RecordedAssistantPayload | Promise<RecordedAssistantPayload>;
  }): StreamFn {
    const callLabel = options?.label ?? "default";
    let liveResolved: ReturnType<typeof resolvePiModelAndStream> | undefined;

    return (model, context, streamOptions) => {
      const nextIndex = (this.callCounters.get(callLabel) ?? 0) + 1;
      this.callCounters.set(callLabel, nextIndex);
      const requestDigest = summarizeContextDigest(context);
      const sysMsg = getCurrentSystemMessage(context.messages);
      const span = options?.tracer?.start("llm.chat", "generation", options.getTraceContext?.(), {
        "langfuse.observation.model.name": model.id,
        "langfuse.observation.metadata.eval_mode": this.mode,
        "langfuse.observation.metadata.eval_label": callLabel,
        "langfuse.observation.metadata.eval_call_index": nextIndex,
        ...(options?.tier ? { "langfuse.observation.metadata.model_tier": options.tier } : {}),
        "langfuse.observation.input": {
          systemPrompt: sysMsg ? getSystemMessageText(sysMsg) : undefined,
          messages: context.messages,
        },
      });

      const targetStream = createAssistantMessageEventStream();

      const finishObservation = (msg: AssistantMessage) => {
        this.addUsageFromMessage(model.id, msg);
        span?.end({
          "langfuse.observation.output": msg.content,
          "langfuse.observation.metadata.stopReason": msg.stopReason,
          "langfuse.observation.usage_details": {
            input: msg.usage?.input ?? 0,
            output: msg.usage?.output ?? 0,
            total: msg.usage?.totalTokens ?? 0,
          },
          ...(msg.stopReason === "error"
            ? {
                "langfuse.observation.level": "ERROR",
                "langfuse.observation.status_message": msg.errorMessage || "Model call failed",
              }
            : {}),
        });
      };

      void (async () => {
        try {
          if (this.mode === "replay") {
            const store = this.options.cassette;
            if (!store) {
              throw Object.assign(new Error("Replay mode requires a loaded CassetteStore"), {
                stage: "eval.gateway.replay",
                code: "ERR_CASSETTE_NOT_CONFIGURED",
              });
            }
            const entry = store.lookup({
              suite: this.options.suite,
              caseId: this.options.caseId,
              callLabel,
              callIndex: nextIndex,
              requestDigest,
              strictDigest: this.options.strictDigest,
            });
            if (!entry) {
              const expectedKey = buildCassetteKey({
                suite: this.options.suite,
                caseId: this.options.caseId,
                callLabel,
                callIndex: nextIndex,
              });
              throw Object.assign(
                new Error(
                  `Cassette miss for key="${expectedKey}" (digest=${requestDigest})`,
                ),
                { stage: "eval.gateway.replay", code: "ERR_CASSETTE_MISS" },
              );
            }
            const msg = toAssistantMessage(model, entry.assistant);
            finishObservation(msg);
            if (msg.stopReason === "error") {
              targetStream.push({ type: "error", reason: "error", error: msg });
            } else {
              targetStream.push({
                type: "done",
                reason: msg.stopReason === "toolUse" ? "toolUse" : "stop",
                message: msg,
              });
            }
            targetStream.end(msg);
            return;
          }

          if (this.mode === "mock") {
            if (!options?.mockResponder) {
              throw Object.assign(new Error(`Mock mode requires mockResponder for label="${callLabel}"`), {
                stage: "eval.gateway.mock",
                code: "ERR_MOCK_RESPONDER_MISSING",
              });
            }
            const payload = await options.mockResponder(context, nextIndex);
            const msg = toAssistantMessage(model, payload);
            finishObservation(msg);
            targetStream.push(
              msg.stopReason === "error"
                ? { type: "error", reason: "error", error: msg }
                : { type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg },
            );
            targetStream.end(msg);
            return;
          }

          // Live mode: use Anthropic Messages when baseUrl targets `/anthropic` (matching production `provider-minimax`),
          // otherwise use real runtime `resolvePiModelAndStream`.
          if (!liveResolved) {
            if (this.isAnthropicEndpoint()) {
              const models = this.resolveModelsRegistry();
              const spec = this.resolveModelSpec();
              const apiKey = this.options.target.apiKey;
              liveResolved = {
                model: spec,
                streamFn: (m, c, opts) =>
                  models.streamSimple(m, c, {
                    ...opts,
                    ...(spec.reasoning && !(opts as { reasoning?: unknown } | undefined)?.reasoning
                      ? { reasoning: "low" as const }
                      : {}),
                    ...(apiKey ? { apiKey } : {}),
                  }),
              };
            } else {
              liveResolved = resolvePiModelAndStream({
                baseUrl: this.options.target.baseUrl,
                apiKey: this.options.target.apiKey,
                model: this.model,
              });
            }
          }
          const source = await liveResolved.streamFn(liveResolved.model, context, streamOptions);
          for await (const event of source) {
            targetStream.push(event);
          }
          const finalMessage = await source.result();
          finishObservation(finalMessage);

          if (this.options.recordCassette) {
            const key = buildCassetteKey({
              suite: this.options.suite,
              caseId: this.options.caseId,
              callLabel,
              callIndex: nextIndex,
            });
            this.options.recordCassette.record(
              {
                key,
                suite: this.options.suite,
                caseId: this.options.caseId,
                callLabel,
                callIndex: nextIndex,
                model: this.model,
                recordedAt: new Date().toISOString(),
                requestDigest,
                assistant: {
                  content: finalMessage.content,
                  stopReason: finalMessage.stopReason,
                  ...(finalMessage.errorMessage ? { errorMessage: finalMessage.errorMessage } : {}),
                  usage: {
                    input: finalMessage.usage?.input ?? 0,
                    output: finalMessage.usage?.output ?? 0,
                    cacheRead: finalMessage.usage?.cacheRead ?? 0,
                    cacheWrite: finalMessage.usage?.cacheWrite ?? 0,
                    totalTokens: finalMessage.usage?.totalTokens ?? 0,
                  },
                },
              },
              this.redact,
            );
          }
          targetStream.end(finalMessage);
        } catch (error) {
          const reason = this.redact(error instanceof Error ? error.message : String(error));
          const errObj = error as { stage?: string; code?: string | number };
          const codePrefix =
            errObj?.stage || errObj?.code !== undefined
              ? `[${errObj.stage ?? "eval.gateway"}:${String(errObj.code ?? "ERR")}] `
              : "";
          const failed: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "error",
            errorMessage: `${codePrefix}${reason}`,
            timestamp: Date.now(),
          };
          finishObservation(failed);
          targetStream.push({ type: "error", reason: "error", error: failed });
          targetStream.end(failed);
        }
      })();

      return targetStream;
    };
  }
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(concurrency, items.length));
  const results = Array.from<R>({ length: items.length });
  let cursor = 0;

  const runners = Array.from({ length: cap }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

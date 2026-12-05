import { randomUUID } from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  contentText,
  createModels,
  createProvider,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
  type Usage,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { AgentExecutionError } from "../executor.js";
import type {
  AgentModelTier,
  ModelRoutingSource,
  TaskModelCallRecord,
} from "../tiered-models.js";

export interface ModelStreamConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  streamFn?: StreamFn;
  modelSpec?: Model<Api>;
  modelsRegistry?: Models;
  providerId?: string;
  modelTier?: AgentModelTier;
  routingSource?: ModelRoutingSource;
  callLabel?: string;
  onCallRecorded?: (record: TaskModelCallRecord) => void;
}

/**
 * Resolves the active `Model<Api>` and `StreamFn` from explicit injection,
 * a shared `Models` registry, or direct OpenAI-compatible gateway credentials.
 */
export function resolvePiModelAndStream(config: ModelStreamConfig): {
  model: Model<Api>;
  streamFn: StreamFn;
  models?: Models;
} {
  if (config.streamFn && config.modelSpec) {
    return { model: config.modelSpec, streamFn: config.streamFn, models: config.modelsRegistry };
  }
  if (config.streamFn) {
    const fallbackModel: Model<"openai-completions"> = {
      id: config.model ?? "pi-custom-model",
      name: config.model ?? "pi-custom-model",
      api: "openai-completions",
      provider: "looi",
      baseUrl: config.baseUrl ?? "https://example.invalid/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 4096,
    };
    return { model: fallbackModel, streamFn: config.streamFn };
  }

  if (config.modelsRegistry && config.providerId) {
    const modelId = config.model;
    if (!modelId) {
      throw new Error(
        "PiAgentExecutor requires a model when using modelsRegistry",
      );
    }
    const found = config.modelsRegistry.getModel(config.providerId, modelId);
    if (!found) {
      throw new Error(
        `Model ${modelId} not found in provider ${config.providerId}`,
      );
    }
    return {
      model: found,
      streamFn: config.modelsRegistry.streamSimple.bind(config.modelsRegistry),
      models: config.modelsRegistry,
    };
  }

  const baseUrl = config.baseUrl ?? process.env.LLM_BASE_URL;
  const apiKey = config.apiKey ?? process.env.LLM_API_KEY;
  const modelId = config.model ?? process.env.LLM_MODEL;
  if (!baseUrl || !apiKey || !modelId) {
    throw new Error(
      "PiAgentExecutor requires LLM_BASE_URL, LLM_API_KEY and LLM_MODEL",
    );
  }

  const modelSpec: Model<"openai-completions"> = {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: "looi",
    baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStore: false,
      maxTokensField: "max_tokens",
    },
  };

  const models = createModels();
  const provider = createProvider({
    id: "looi",
    name: "LOOI OpenAI Gateway",
    baseUrl,
    auth: {
      apiKey: {
        name: "LOOI API Key",
        resolve: async () => ({ auth: { apiKey } }),
      },
    },
    models: [modelSpec],
    api: openAICompletionsApi(),
  });
  models.setProvider(provider);

  return {
    model: modelSpec,
    streamFn: models.streamSimple.bind(models),
    models,
  };
}

export interface SingleTurnLlmRequest {
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly images?: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export interface SingleTurnLlmResult {
  readonly text: string;
  readonly message: AssistantMessage;
}

function toCallUsage(usage?: Usage): {
  usageReported: boolean;
  mapped?: TaskModelCallRecord["usage"];
} {
  if (!usage) return { usageReported: false };
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const total = usage.totalTokens ?? 0;
  if (!(input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0 || total > 0)) {
    return { usageReported: false };
  }
  return {
    usageReported: true,
    mapped: {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: total || input + output,
    },
  };
}

/** Dispatches one normalized `Context` turn against a resolved `Model` / `StreamFn`. */
export async function dispatchModelContext(
  resolved: ReturnType<typeof resolvePiModelAndStream>,
  modelConfig: ModelStreamConfig,
  context: Context,
  options?: { maxTokens?: number; signal?: AbortSignal },
): Promise<AssistantMessage> {
  const reqOptions = {
    ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
  let message: AssistantMessage;
  if (resolved.models && !modelConfig.streamFn) {
    message = await resolved.models.completeSimple(resolved.model, context, reqOptions);
  } else {
    const stream = await resolved.streamFn(
      resolved.model,
      normalizeContext(context),
      reqOptions,
    );
    message = await stream.result();
  }
  const reported = toCallUsage(message.usage);
  modelConfig.onCallRecorded?.({
    id: randomUUID(),
    tier: modelConfig.modelTier ?? "main",
    providerId: modelConfig.providerId ?? resolved.model.provider,
    modelId: resolved.model.id,
    routingSource: modelConfig.routingSource ?? "auto-tier",
    usageReported: reported.usageReported,
    ...(reported.mapped ? { usage: reported.mapped } : {}),
    timestamp: new Date().toISOString(),
    ...(modelConfig.callLabel ? { label: modelConfig.callLabel } : {}),
  });
  return message;
}

function extractThrownStageCode(
  error: unknown,
  defaultStage: string,
  defaultCode: string,
): { stage: string; code: string | number; reason: string } {
  if (error instanceof AgentExecutionError && error.failure) {
    return {
      stage: error.failure.stage,
      code: error.failure.code ?? defaultCode,
      reason: error.failure.reason,
    };
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      stage?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
    };
    const stage =
      typeof candidate.stage === "string" && candidate.stage
        ? candidate.stage
        : defaultStage;
    const code =
      typeof candidate.code === "string" || typeof candidate.code === "number"
        ? candidate.code
        : typeof candidate.status === "number"
          ? candidate.status
          : typeof candidate.statusCode === "number"
            ? candidate.statusCode
            : defaultCode;
    const reason =
      typeof candidate.message === "string" && candidate.message
        ? candidate.message
        : String(error);
    return { stage, code, reason };
  }
  return { stage: defaultStage, code: defaultCode, reason: String(error) };
}

/**
 * Executes a single-turn text/multimodal LLM completion using the active `ModelStreamConfig`.
 * Preserves resolve/provider/empty-response failure stages and codes.
 */
export async function completeSingleTurnLlm(
  modelConfig: ModelStreamConfig,
  request: SingleTurnLlmRequest,
): Promise<SingleTurnLlmResult> {
  if (request.signal?.aborted) {
    throw new AgentExecutionError("Single-turn LLM request aborted", undefined, {
      stage: "ai.complete.model",
      code: "ERR_LLM_ABORTED",
    });
  }

  let resolved: ReturnType<typeof resolvePiModelAndStream>;
  try {
    resolved = resolvePiModelAndStream(modelConfig);
  } catch (error) {
    const info = extractThrownStageCode(
      error,
      "ai.complete.resolve_model",
      "ERR_LLM_MODEL_UNAVAILABLE",
    );
    throw new AgentExecutionError(info.reason, undefined, {
      stage: info.stage,
      code: info.code,
      cause: error,
    });
  }

  const userContent =
    request.images && request.images.length > 0
      ? [
          { type: "text" as const, text: request.prompt },
          ...request.images.map((image) => ({
            type: "image" as const,
            data: image.data,
            mimeType: image.mimeType,
          })),
        ]
      : request.prompt;

  const context: Context = {
    ...(request.systemPrompt ? { systemPrompt: request.systemPrompt } : {}),
    messages: [
      {
        role: "user",
        content: userContent,
        timestamp: Date.now(),
      },
    ],
  };

  let assistant: AssistantMessage;
  try {
    assistant = await dispatchModelContext(resolved, modelConfig, context, {
      maxTokens: request.maxTokens ?? 512,
      signal: request.signal,
    });
  } catch (error) {
    const info = extractThrownStageCode(
      error,
      "ai.complete.model",
      "ERR_LLM_REQUEST_FAILED",
    );
    throw new AgentExecutionError(info.reason, undefined, {
      stage: info.stage,
      code: info.code,
      cause: error,
    });
  }

  if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
    const diagCode = assistant.diagnostics?.find(
      (d) => d.error?.code !== undefined,
    )?.error?.code;
    const reason =
      assistant.errorMessage || assistant.stopReason || "Model request failed";
    const httpMatch = reason.match(/\b(4\d\d|5\d\d)\b/);
    const code =
      diagCode ??
      (httpMatch?.[1] ? Number(httpMatch[1]) : undefined) ??
      (assistant.stopReason === "aborted" ? "ERR_LLM_ABORTED" : "ERR_LLM_MODEL_FAILED");
    throw new AgentExecutionError(reason, undefined, {
      stage: "ai.complete.model",
      code,
    });
  }

  const text = contentText(assistant.content).trim();
  if (!text) {
    throw new AgentExecutionError("Model returned an empty response", undefined, {
      stage: "ai.complete.model",
      code: "ERR_LLM_EMPTY_RESPONSE",
    });
  }

  return { text, message: assistant };
}

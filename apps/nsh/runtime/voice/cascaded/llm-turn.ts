import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import {
  VaultCredentialStore,
  createLooiModelsRegistry,
  type ModelProviderCatalogRegistry,
} from "@super-looi/runtime/agent/llm-providers";
import type { LangfuseTracer, TraceContext, VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import { cascadedLlmGenerationAttributes } from "./trace.js";
import type { LlmModelManager } from "../../agent/models.js";
import type { Vault } from "../../vault.js";
import type { CascadedLlmOverride } from "../credentials.js";
import { voiceInstructions } from "../prompts.js";
import type { VoiceToolDefinition } from "../tools/definitions.js";
import { CascadedStageError, isAbortError } from "./asr.js";
import { composeTimeoutSignal } from "../timeout.js";

const LLM_AUTH_TIMEOUT_MS = 15_000;
const LLM_STREAM_IDLE_TIMEOUT_MS = 30_000;

export type ModelsRegistry = ReturnType<typeof createLooiModelsRegistry>;
type PiModel = Parameters<ModelsRegistry["streamSimple"]>[0];
type PiContext = Parameters<ModelsRegistry["streamSimple"]>[1];
type PiSimpleStreamOptions = NonNullable<Parameters<ModelsRegistry["streamSimple"]>[2]>;
type PiTool = NonNullable<PiContext["tools"]>[number];
type PiMessage = PiContext["messages"][number];
type PiAssistantMessage = Awaited<ReturnType<ModelsRegistry["completeSimple"]>>;

const MAX_TOOL_ROUNDS = 6;
const CASCADED_SPOKEN_ADDENDUM =
  "当前处于低延迟语音对话模式：请直接输出自然、简短、适合口语朗读的纯文本回复；禁止使用 Markdown 标题、项目符号列表、代码块、链接语法或括号动作提示。";

export interface RunCascadedLlmTurnOptions {
  readonly userText: string;
  readonly language: ConversationLanguage;
  readonly continuingLanguage?: boolean;
  readonly history?: readonly VoiceConversationMessage[];
  readonly ambientContext?: string;
  readonly previousHomeChoices?: string;
  readonly pluginContextNote?: string;
  readonly turnWaterfallNote?: string;
  readonly contextNote?: string;
  readonly truncatedTurnNote?: string;
  readonly llmOverride: CascadedLlmOverride | null;
  readonly llmModelManager?: LlmModelManager;
  readonly providerCatalog?: ModelProviderCatalogRegistry;
  readonly vault: Vault;
  readonly modelsRegistry?: ModelsRegistry;
  readonly tools?: readonly VoiceToolDefinition[];
  readonly disallowTools?: boolean;
  readonly signal: AbortSignal;
  readonly deferToolCallsUntil?: Promise<"proceed" | "abort">;
  readonly maxTokens?: number;
  readonly tracer?: LangfuseTracer;
  readonly traceContext?: TraceContext;
  readonly onToolTraceContext?: (callId: string, context: TraceContext | undefined) => void;
  readonly redactSecrets?: (text: string) => string;
  readonly onTextDelta: (delta: string) => void;
  readonly onToolStart?: (toolName: string) => void;
  readonly onToolEnd?: (toolName: string) => void;
}

export interface CascadedLlmTurnResult {
  readonly text: string;
  readonly toolCallsExecuted: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly stopReason?: PiAssistantMessage["stopReason"];
}

const abortedLlmError = (cause?: unknown) =>
  new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED", ...(cause !== undefined ? { cause } : {}) });

const EMPTY_USAGE: PiAssistantMessage["usage"] = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Keeps the most recent non-empty messages within count and character budgets, preserving at least the last turn. */
export function trimCascadedHistory(
  history: readonly VoiceConversationMessage[] | undefined,
  maxMessages = 24,
  maxChars = 12_000,
): VoiceConversationMessage[] {
  if (!history?.length || maxMessages <= 0) return [];
  const kept: VoiceConversationMessage[] = [];
  let totalChars = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    if (msg.content.trim().length === 0) continue;
    if (kept.length >= maxMessages) break;
    if (kept.length > 0 && totalChars + msg.content.length > maxChars) break;
    kept.push(msg);
    totalChars += msg.content.length;
  }
  return kept.reverse();
}

function buildHistoryMessages(
  history: readonly VoiceConversationMessage[] | undefined,
  model: PiModel,
): PiMessage[] {
  const trimmed = trimCascadedHistory(history);
  if (!trimmed.length) return [];
  const baseTs = Date.now() - trimmed.length * 1000;
  return trimmed.map((m, idx): PiMessage => {
    const timestamp = baseTs + idx * 1000;
    if (m.role === "user") {
      return { role: "user", content: m.content, timestamp };
    }
    return {
      role: "assistant",
      content: [{ type: "text", text: m.content }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: EMPTY_USAGE,
      stopReason: "stop",
      timestamp,
    };
  });
}

const BASE_INSTRUCTIONS_CACHE = new Map<string, string>();

function cachedVoiceInstructions(language: ConversationLanguage, continuingLanguage?: boolean): string {
  const key = `${language}:${continuingLanguage ? "1" : "0"}`;
  let cached = BASE_INSTRUCTIONS_CACHE.get(key);
  if (cached === undefined) {
    cached = voiceInstructions(language, continuingLanguage);
    BASE_INSTRUCTIONS_CACHE.set(key, cached);
  }
  return cached;
}

function buildSystemPrompt(options: RunCascadedLlmTurnOptions): string {
  const parts: string[] = [
    cachedVoiceInstructions(options.language, options.continuingLanguage),
    CASCADED_SPOKEN_ADDENDUM,
  ];
  const pushTrimmed = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) parts.push(trimmed);
  };
  pushTrimmed(options.ambientContext);
  pushTrimmed(options.previousHomeChoices);
  pushTrimmed(options.pluginContextNote);
  pushTrimmed(options.turnWaterfallNote);
  pushTrimmed(options.contextNote);
  pushTrimmed(options.truncatedTurnNote);
  return parts.join("\n\n");
}

function resolveLowTtftReasoning(model: PiModel): PiSimpleStreamOptions["reasoning"] {
  if (!model.reasoning) return undefined;
  // In `@earendil-works/pi-ai`, omitting `reasoning` maps to `off`/`disabled` when supported.
  if (model.thinkingLevelMap?.off !== null) return undefined;
  if (model.thinkingLevelMap?.minimal !== null) return "minimal";
  if (model.thinkingLevelMap?.low !== null) return "low";
  return "minimal";
}

interface CachedResolution {
  readonly rawModelSlot: string;
  readonly manager: LlmModelManager | undefined;
  readonly catalog: ModelProviderCatalogRegistry | undefined;
  readonly explicitRegistry: ModelsRegistry | undefined;
  readonly overrideProviderId: string;
  readonly overrideModelId: string;
  readonly selectionProviderId: string;
  readonly selectionModelId: string;
  readonly registry: ModelsRegistry;
  readonly model: PiModel;
  readonly secrets: readonly string[];
}

const resolutionCache = new WeakMap<Vault, CachedResolution>();

interface CachedPiTools {
  readonly length: number;
  readonly first?: VoiceToolDefinition;
  readonly last?: VoiceToolDefinition;
  readonly toolByName: ReadonlyMap<string, VoiceToolDefinition>;
  readonly piTools: PiTool[];
}

const piToolsCache = new WeakMap<readonly VoiceToolDefinition[], CachedPiTools>();

function resolveToolMappings(toolDefs: readonly VoiceToolDefinition[]): {
  toolByName: ReadonlyMap<string, VoiceToolDefinition>;
  piTools: PiTool[];
} {
  if (toolDefs.length === 0) {
    return { toolByName: new Map(), piTools: [] };
  }
  const first = toolDefs[0];
  const last = toolDefs[toolDefs.length - 1];
  const cached = piToolsCache.get(toolDefs);
  if (cached && cached.length === toolDefs.length && cached.first === first && cached.last === last) {
    return { toolByName: cached.toolByName, piTools: cached.piTools };
  }
  const toolByName = new Map<string, VoiceToolDefinition>();
  const piTools: PiTool[] = new Array(toolDefs.length);
  for (let i = 0; i < toolDefs.length; i++) {
    const def = toolDefs[i]!;
    toolByName.set(def.schema.name, def);
    piTools[i] = {
      name: def.schema.name,
      description: def.schema.description,
      parameters: def.schema.parameters,
    };
  }
  piToolsCache.set(toolDefs, { length: toolDefs.length, first, last, toolByName, piTools });
  return { toolByName, piTools };
}

function resolveRegistryAndModel(options: RunCascadedLlmTurnOptions): {
  registry: ModelsRegistry;
  model: PiModel;
  secrets: readonly string[];
} {
  const manager = options.llmModelManager;
  const catalog = options.providerCatalog ?? manager?.catalog;
  const explicitRegistry = options.modelsRegistry;
  const rawModelSlot = options.vault.get("model");
  const overrideProviderId = options.llmOverride?.providerId ?? "";
  const overrideModelId = options.llmOverride?.modelId ?? "";
  const resolvedMain = !options.llmOverride ? manager?.resolveTierPlan("main").candidates[0] : undefined;
  const resolvedMainKey = resolvedMain ? `${resolvedMain.providerId}:${resolvedMain.modelId}` : "";

  const cached = resolutionCache.get(options.vault);
  if (
    cached &&
    cached.rawModelSlot === rawModelSlot &&
    cached.manager === manager &&
    cached.catalog === catalog &&
    cached.explicitRegistry === explicitRegistry &&
    cached.overrideProviderId === overrideProviderId &&
    cached.overrideModelId === overrideModelId &&
    (!resolvedMainKey || `${cached.selectionProviderId}:${cached.selectionModelId}` === resolvedMainKey)
  ) {
    const liveModel =
      manager || explicitRegistry
        ? cached.registry.getModel(cached.selectionProviderId, cached.selectionModelId) ?? cached.model
        : cached.model;
    return { registry: cached.registry, model: liveModel, secrets: cached.secrets };
  }

  const store = manager?.store ?? new VaultCredentialStore(options.vault);
  const registry =
    explicitRegistry ??
    manager?.registry ??
    createLooiModelsRegistry(store, { catalog });
  const envelope = store.readEnvelope();
  const selection =
    options.llmOverride ??
    envelope.tiers?.main ??
    (resolvedMain ? { providerId: resolvedMain.providerId, modelId: resolvedMain.modelId } : undefined);

  if (!selection?.providerId || !selection?.modelId) {
    throw new CascadedStageError("llm.stream", "No active LLM model or cascaded LLM override is configured", { code: "ERR_LLM_UNCONFIGURED" });
  }

  let model = registry.getModel(selection.providerId, selection.modelId);
  if (!model) {
    const provider = registry.getProvider(selection.providerId);
    if (!provider) {
      throw new CascadedStageError("llm.stream", `LLM provider "${selection.providerId}" is not registered`, { code: "ERR_LLM_PROVIDER_NOT_FOUND" });
    }
    const template = provider.getModels()[0];
    model = template
      ? { ...template, id: selection.modelId, name: selection.modelId, reasoning: false }
      : {
          id: selection.modelId, name: selection.modelId, api: "openai-completions",
          provider: provider.id, baseUrl: provider.baseUrl ?? "", reasoning: false,
          input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_768, maxTokens: 4_096,
        };
  }

  const rawSecrets = manager?.secretValues() ?? [];
  const cred = envelope.credentials[selection.providerId];
  if (cred?.type === "api_key" && cred.key) rawSecrets.push(cred.key);
  if (cred?.type === "oauth") {
    const oauth = cred as unknown as { access?: string; refresh?: string };
    if (oauth.access) rawSecrets.push(oauth.access);
    if (oauth.refresh) rawSecrets.push(oauth.refresh);
  }
  const secrets = rawSecrets.filter((s) => s.length >= 4);

  resolutionCache.set(options.vault, {
    rawModelSlot,
    manager,
    catalog,
    explicitRegistry,
    overrideProviderId,
    overrideModelId,
    selectionProviderId: selection.providerId,
    selectionModelId: selection.modelId,
    registry,
    model,
    secrets,
  });

  return { registry, model, secrets };
}

function extractStreamError(
  error: unknown,
  assistantError: PiAssistantMessage | undefined,
  redact: (s: string) => string,
): CascadedStageError {
  if (error instanceof CascadedStageError) return error;

  let code: string | undefined;
  let statusCode: number | undefined;
  let message = "";

  if (assistantError) {
    for (const diag of assistantError.diagnostics ?? []) {
      const diagErr = diag.error as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown } | undefined;
      if (!code && diagErr?.code !== undefined) code = String(diagErr.code);
      const st = diagErr?.statusCode ?? diagErr?.status;
      if (statusCode === undefined && typeof st === "number") statusCode = st;
      if (!message && typeof diagErr?.message === "string") message = diagErr.message;
    }
    if (assistantError.errorMessage) {
      message = assistantError.errorMessage;
    }
  }

  if (error && typeof error === "object") {
    const obj = error as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (!code && (typeof obj.code === "string" || typeof obj.code === "number")) {
      code = String(obj.code);
    }
    if (statusCode === undefined) {
      if (typeof obj.statusCode === "number") statusCode = obj.statusCode;
      else if (typeof obj.status === "number") statusCode = obj.status;
    }
    if (!message && typeof obj.message === "string") {
      message = obj.message;
    }
  }

  if (!message) {
    message = error ? String(error) : "LLM stream failed";
  }
  if (statusCode === undefined) {
    const statusMatch = /\b([45]\d\d)\b/.exec(message);
    if (statusMatch?.[1]) statusCode = Number(statusMatch[1]);
  }
  if (!code) {
    code = statusCode !== undefined ? `HTTP_${statusCode}` : "ERR_LLM_STREAM";
  }

  return new CascadedStageError("llm.stream", redact(message), {
    code: redact(code),
    ...(statusCode !== undefined ? { statusCode } : {}),
    cause: error ?? assistantError,
  });
}

function wrapStreamFailure(
  error: unknown,
  assistantError: PiAssistantMessage | undefined,
  lastHttpStatus: number | undefined,
  redact: (s: string) => string,
): CascadedStageError {
  const wrapped = extractStreamError(error, assistantError, redact);
  if (lastHttpStatus !== undefined && wrapped.statusCode === undefined) {
    return new CascadedStageError("llm.stream", wrapped.message, { code: wrapped.code, statusCode: lastHttpStatus, cause: wrapped.cause });
  }
  return wrapped;
}

function serializeToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  try { return JSON.stringify(result ?? null); } catch { return String(result); }
}

type ToolCallBlock = Extract<PiAssistantMessage["content"][number], { type: "toolCall" }>;

async function awaitToolCallGate(
  gate: Promise<"proceed" | "abort">,
  signal: AbortSignal,
): Promise<"proceed" | "abort"> {
  if (signal.aborted) return "abort";
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      gate,
      new Promise<"abort">((resolve) => {
        onAbort = () => resolve("abort");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function executeToolCallsParallel(
  toolCalls: readonly ToolCallBlock[],
  toolByName: ReadonlyMap<string, VoiceToolDefinition>,
  options: Pick<RunCascadedLlmTurnOptions, "signal" | "onToolStart" | "onToolEnd" | "tracer" | "onToolTraceContext" | "disallowTools">,
  parentContext: TraceContext | undefined,
  redact: (s: string) => string,
): Promise<Array<{ readonly executed: boolean; readonly message: PiMessage }>> {
  return Promise.all(
    toolCalls.map(async (call) => {
      const def = toolByName.get(call.name);
      const startedAt = Date.now();
      const toolSpan = options.tracer?.start("realtime.tool_call", "tool", parentContext, {
        "langfuse.observation.input": { name: call.name, arguments: call.arguments },
        "langfuse.observation.metadata.providerId": "cascaded",
        "langfuse.observation.metadata.callId": call.id,
      }, startedAt);
      options.onToolTraceContext?.(call.id, toolSpan?.context);
      options.onToolStart?.(call.name);
      let resultText = "";
      let isError = false;
      let executed = false;
      let rawOutput: unknown;
      try {
        if (options.disallowTools) {
          isError = true;
          resultText = JSON.stringify({
            error: {
              stage: "voice.notice.tool_guard",
              code: "ERR_TOOL_DISALLOWED_IN_NOTICE",
              reason: "Tools are disabled during panel choice acknowledgement turns",
            },
          });
        } else if (!def) {
          isError = true;
          resultText = JSON.stringify({ error: { stage: `tool.${call.name}`, code: "ERR_UNKNOWN_TOOL", message: `Unknown voice tool: ${call.name}` } });
        } else if (call.argumentsError) {
          isError = true;
          resultText = def.formatError(Object.assign(new Error(call.argumentsError), { code: "ERR_INVALID_TOOL_ARGUMENTS" }));
        } else {
          rawOutput = await def.execute(call.arguments as Record<string, unknown>, call.id, options.signal);
          resultText = serializeToolResult(rawOutput);
          executed = true;
        }
      } catch (error) {
        isError = true;
        resultText = def ? def.formatError(error) : redact(error instanceof Error ? error.message : String(error));
      } finally {
        options.onToolTraceContext?.(call.id, undefined);
        toolSpan?.end({
          "langfuse.observation.output": rawOutput ?? resultText,
          ...(isError ? { "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": resultText } : {}),
        });
        options.onToolEnd?.(call.name);
      }
      return {
        executed,
        message: { role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: resultText }], isError, timestamp: Date.now(), durationMs: Math.max(0, Date.now() - startedAt) },
      };
    }),
  );
}

const warmedApis = new Set<string>();

/**
 * Warms the `Vault` resolution cache and dynamically loads `pi-ai`'s lazy provider
 * adapter during `CascadedVoiceSession.open()` with zero network requests or billing.
 */
export async function prewarmCascadedLlm(options: {
  readonly vault: Vault;
  readonly llmOverride: CascadedLlmOverride | null;
  readonly llmModelManager?: LlmModelManager;
  readonly providerCatalog?: ModelProviderCatalogRegistry;
}): Promise<void> {
  try {
    const { registry, model } = resolveRegistryAndModel({
      userText: "",
      language: "zh-CN",
      llmOverride: options.llmOverride,
      llmModelManager: options.llmModelManager,
      providerCatalog: options.providerCatalog,
      vault: options.vault,
      signal: new AbortController().signal,
      onTextDelta: () => {},
    });
    if (warmedApis.has(model.api)) return;
    const provider = registry.getProvider(model.provider) as
      | { streamSimple?: (m: PiModel, c: PiContext, o: Record<string, unknown>) => { result?: () => Promise<unknown> } }
      | undefined;
    if (!provider?.streamSimple) return;
    warmedApis.add(model.api);
    const ac = new AbortController();
    const stream = provider.streamSimple(
      model,
      { systemPrompt: "", messages: [] },
      {
        apiKey: "prewarm",
        signal: ac.signal,
        onPayload: () => {
          ac.abort();
          throw new Error("prewarm");
        },
        fetch: () => {
          throw new Error("prewarm");
        },
      },
    );
    await stream.result?.().catch(() => {});
  } catch {
    // Unconfigured models are reported only when an actual turn runs.
  }
}

/**
 * Streams a cascaded foreground voice LLM turn via `LlmModelManager` / `@earendil-works/pi-ai`,
 * suppressing reasoning for low TTFT and executing multi-round voice tool calls.
 */
export async function runCascadedLlmTurn(
  options: RunCascadedLlmTurnOptions,
): Promise<CascadedLlmTurnResult> {
  const { registry, model, secrets } = resolveRegistryAndModel(options);
  const redact =
    !options.redactSecrets && secrets.length === 0
      ? (raw: string): string => raw
      : (raw: string): string => {
          let out = options.redactSecrets ? options.redactSecrets(raw) : raw;
          for (const s of secrets) out = out.replaceAll(s, "[redacted]");
          return out;
        };

  if (options.signal.aborted) throw abortedLlmError();

  const authTimeout = composeTimeoutSignal(LLM_AUTH_TIMEOUT_MS, options.signal);
  try {
    const auth = await registry.getAuth(model, { signal: authTimeout.signal });
    if (!auth) {
      throw new CascadedStageError("llm.stream", `Credentials for LLM provider "${model.provider}" are not configured`, { code: "ERR_LLM_AUTH_UNCONFIGURED" });
    }
  } catch (error) {
    if (authTimeout.timedOut()) {
      throw new CascadedStageError("llm.stream", `LLM auth timed out after ${LLM_AUTH_TIMEOUT_MS}ms`, {
        code: "ETIMEDOUT",
        cause: error,
      });
    }
    if (isAbortError(error, options.signal)) throw abortedLlmError(error);
    throw extractStreamError(error, undefined, redact);
  } finally {
    authTimeout.cleanup();
  }

  const { toolByName, piTools } = resolveToolMappings(options.tools ?? []);

  const messages: PiMessage[] = [
    ...buildHistoryMessages(options.history, model),
    { role: "user", content: options.userText, timestamp: Date.now() },
  ];
  const systemPrompt = buildSystemPrompt(options);
  const reasoning = resolveLowTtftReasoning(model);

  let fullText = "";
  let toolCallsExecuted = 0;
  let lastStopReason: PiAssistantMessage["stopReason"] | undefined;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (options.signal.aborted) throw abortedLlmError();

    const context: PiContext = {
      systemPrompt,
      messages,
      ...(piTools.length > 0 ? { tools: piTools } : {}),
    };
    const roundController = new AbortController();
    let streamTimedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearStreamIdleTimer = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const onParentAbort = () => {
      clearStreamIdleTimer();
      if (!roundController.signal.aborted) {
        roundController.abort(options.signal.reason);
      }
    };
    options.signal.addEventListener("abort", onParentAbort, { once: true });
    const armStreamIdleTimer = () => {
      clearStreamIdleTimer();
      if (roundController.signal.aborted) return;
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (roundController.signal.aborted) return;
        streamTimedOut = true;
        roundController.abort(
          new CascadedStageError(
            "llm.stream",
            `LLM stream produced no events for ${LLM_STREAM_IDLE_TIMEOUT_MS}ms`,
            { code: "ETIMEDOUT" },
          ),
        );
      }, LLM_STREAM_IDLE_TIMEOUT_MS);
    };

    const streamOptions: PiSimpleStreamOptions = {
      signal: roundController.signal,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    };

    let finalMessage: PiAssistantMessage | undefined;
    let streamErrorMessage: PiAssistantMessage | undefined;
    let lastHttpStatus: number | undefined;
    let firstDeltaMs: number | undefined;
    const llmSpan = options.tracer?.start("cascaded.llm", "generation", options.traceContext, {
      "langfuse.observation.metadata.step": round + 1,
      "langfuse.observation.model.name": model.id,
      "langfuse.observation.input": { systemPrompt, messages, tools: piTools },
    });

    try {
      armStreamIdleTimer();
      let rejectRoundAbort: ((err: Error) => void) | undefined;
      const onRoundAbort = () => {
        rejectRoundAbort?.(
          streamTimedOut
            ? new CascadedStageError(
                "llm.stream",
                `LLM stream produced no events for ${LLM_STREAM_IDLE_TIMEOUT_MS}ms`,
                { code: "ETIMEDOUT" },
              )
            : abortedLlmError(),
        );
      };
      const roundAbortPromise = new Promise<never>((_, reject) => {
        rejectRoundAbort = reject;
        if (roundController.signal.aborted) onRoundAbort();
        else roundController.signal.addEventListener("abort", onRoundAbort, { once: true });
      });
      roundAbortPromise.catch(() => {});
      const eventStream = registry.streamSimple(model, context, {
        ...streamOptions,
        onResponse: (resp) => {
          if (typeof resp?.status === "number") lastHttpStatus = resp.status;
        },
      });
      const iterator = eventStream[Symbol.asyncIterator]();
      while (true) {
        const nextPromise = iterator.next();
        nextPromise.catch(() => {});
        const step = await Promise.race([nextPromise, roundAbortPromise]);
        if (step.done) break;
        armStreamIdleTimer();
        const event = step.value;
        if (options.signal.aborted) throw abortedLlmError();
        if (!firstDeltaMs && (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta")) {
          firstDeltaMs = Date.now();
        }
        if (event.type === "text_delta" && event.delta) {
          fullText += event.delta;
          options.onTextDelta(event.delta);
        } else if (event.type === "done") {
          finalMessage = event.message;
        } else if (event.type === "error") {
          streamErrorMessage = event.error;
        }
      }
      if (!finalMessage && !streamErrorMessage) {
        armStreamIdleTimer();
        const resultPromise = eventStream.result();
        resultPromise.catch(() => {});
        finalMessage = await Promise.race([resultPromise, roundAbortPromise]);
      }
    } catch (error) {
      if (streamTimedOut) {
        const failure = new CascadedStageError(
          "llm.stream",
          `LLM stream produced no events for ${LLM_STREAM_IDLE_TIMEOUT_MS}ms`,
          { code: "ETIMEDOUT", cause: error },
        );
        llmSpan?.end({ "langfuse.observation.metadata.stopReason": "error", "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": failure.message });
        throw failure;
      }
      const aborted = isAbortError(error, options.signal);
      const failure = aborted ? abortedLlmError(error) : wrapStreamFailure(error, streamErrorMessage, lastHttpStatus, redact);
      llmSpan?.end({ "langfuse.observation.metadata.stopReason": aborted ? "aborted" : "error", ...(aborted ? { "langfuse.observation.metadata.cancelled": true } : {}), "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": failure.message });
      throw failure;
    } finally {
      clearStreamIdleTimer();
      options.signal.removeEventListener("abort", onParentAbort);
    }

    if (streamErrorMessage || finalMessage?.stopReason === "error") {
      const failure = wrapStreamFailure(undefined, streamErrorMessage ?? finalMessage, lastHttpStatus, redact);
      llmSpan?.end({ "langfuse.observation.metadata.stopReason": "error", "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": failure.message });
      throw failure;
    }
    if (finalMessage?.stopReason === "aborted" || options.signal.aborted) {
      llmSpan?.end({ "langfuse.observation.metadata.stopReason": "aborted", "langfuse.observation.metadata.cancelled": true });
      throw abortedLlmError();
    }
    if (!finalMessage) {
      llmSpan?.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": "LLM stream ended without a final message" });
      throw new CascadedStageError("llm.stream", "LLM stream ended without a final message", { code: "ERR_LLM_EMPTY_STREAM" });
    }
    lastStopReason = finalMessage.stopReason;
    llmSpan?.end(cascadedLlmGenerationAttributes(model, finalMessage, firstDeltaMs));

    messages.push(finalMessage);
    const toolCalls = finalMessage.content.filter((block): block is ToolCallBlock => block.type === "toolCall");
    if (toolCalls.length === 0 && finalMessage.stopReason !== "toolUse") break;

    if (toolCalls.length > 0) {
      if (options.signal.aborted) throw abortedLlmError();
      if (options.deferToolCallsUntil) {
        const gate = await awaitToolCallGate(options.deferToolCallsUntil, options.signal);
        if (gate === "abort" || options.signal.aborted) throw abortedLlmError();
      }
      if (options.disallowTools) {
        for (const call of toolCalls) {
          messages.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: {
                    stage: "voice.notice.tool_guard",
                    code: "ERR_TOOL_DISALLOWED_IN_NOTICE",
                    reason: "Tools are disabled during panel choice acknowledgement turns",
                  },
                }),
              },
            ],
            isError: true,
            timestamp: Date.now(),
            durationMs: 0,
          });
        }
        break;
      }
      const results = await executeToolCallsParallel(toolCalls, toolByName, options, llmSpan?.context ?? options.traceContext, redact);
      if (options.signal.aborted) throw abortedLlmError();
      for (const entry of results) {
        if (entry.executed) toolCallsExecuted++;
        messages.push(entry.message);
      }
    }
  }

  return {
    text: fullText,
    toolCallsExecuted,
    providerId: model.provider,
    modelId: model.id,
    ...(lastStopReason ? { stopReason: lastStopReason } : {}),
  };
}

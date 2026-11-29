import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import {
  VaultCredentialStore,
  createLooiModelsRegistry,
} from "@super-looi/runtime/agent/llm-providers";
import type { VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import type { LlmModelManager } from "../../agent/models.js";
import type { Vault } from "../../vault.js";
import type { CascadedLlmOverride } from "../credentials.js";
import { voiceInstructions } from "../prompts.js";
import type { VoiceToolDefinition } from "../tools/definitions.js";
import { CascadedStageError, isAbortError } from "./asr.js";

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
  readonly previousHomeChoices?: string;
  readonly pluginContextNote?: string;
  readonly turnWaterfallNote?: string;
  readonly contextNote?: string;
  readonly truncatedTurnNote?: string;
  readonly llmOverride: CascadedLlmOverride | null;
  readonly llmModelManager?: LlmModelManager;
  readonly vault: Vault;
  readonly modelsRegistry?: ModelsRegistry;
  readonly tools?: readonly VoiceToolDefinition[];
  readonly signal: AbortSignal;
  readonly maxTokens?: number;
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
}

const EMPTY_USAGE: PiAssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function buildHistoryMessages(
  history: readonly VoiceConversationMessage[] | undefined,
  model: PiModel,
): PiMessage[] {
  if (!history?.length) return [];
  const baseTs = Date.now() - history.length * 1000;
  return history
    .filter((m) => m.content.trim().length > 0)
    .map((m, idx): PiMessage => {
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

function buildSystemPrompt(options: RunCascadedLlmTurnOptions): string {
  const base = voiceInstructions(options.language, options.continuingLanguage);
  return [
    base,
    CASCADED_SPOKEN_ADDENDUM,
    options.previousHomeChoices?.trim(),
    options.pluginContextNote?.trim(),
    options.turnWaterfallNote?.trim(),
    options.contextNote?.trim(),
    options.truncatedTurnNote?.trim(),
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
}

function resolveLowTtftReasoning(model: PiModel): PiSimpleStreamOptions["reasoning"] {
  if (!model.reasoning) return undefined;
  // In `@earendil-works/pi-ai`, omitting `reasoning` maps to `off`/`disabled` when supported.
  if (model.thinkingLevelMap?.off !== null) return undefined;
  if (model.thinkingLevelMap?.minimal !== null) return "minimal";
  if (model.thinkingLevelMap?.low !== null) return "low";
  return "minimal";
}

function resolveRegistryAndModel(options: RunCascadedLlmTurnOptions): {
  registry: ModelsRegistry;
  model: PiModel;
  secrets: string[];
} {
  const manager = options.llmModelManager;
  const store = manager?.store ?? new VaultCredentialStore(options.vault);
  const registry =
    options.modelsRegistry ??
    manager?.registry ??
    createLooiModelsRegistry(store);
  const envelope = store.readEnvelope();
  const selection = options.llmOverride ?? envelope.active;

  if (!selection?.providerId || !selection?.modelId) {
    throw new CascadedStageError(
      "llm.stream",
      "No active LLM model or cascaded LLM override is configured",
      { code: "ERR_LLM_UNCONFIGURED" },
    );
  }

  let model = registry.getModel(selection.providerId, selection.modelId);
  if (!model) {
    const provider = registry.getProvider(selection.providerId);
    if (!provider) {
      throw new CascadedStageError(
        "llm.stream",
        `LLM provider "${selection.providerId}" is not registered`,
        { code: "ERR_LLM_PROVIDER_NOT_FOUND" },
      );
    }
    const template = provider.getModels()[0];
    model = template
      ? {
          ...template,
          id: selection.modelId,
          name: selection.modelId,
          reasoning: false,
        }
      : {
          id: selection.modelId,
          name: selection.modelId,
          api: "openai-completions",
          provider: provider.id,
          baseUrl: provider.baseUrl ?? "",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_768,
          maxTokens: 4_096,
        };
  }

  const secrets = manager?.secretValues() ?? [];
  const cred = envelope.credentials[selection.providerId];
  if (cred?.type === "api_key" && cred.key) secrets.push(cred.key);
  if (cred?.type === "oauth") {
    const oauth = cred as unknown as { access?: string; refresh?: string };
    if (oauth.access) secrets.push(oauth.access);
    if (oauth.refresh) secrets.push(oauth.refresh);
  }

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

function serializeToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result ?? null);
  } catch {
    return String(result);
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
  const redact = (raw: string): string => {
    let out = options.redactSecrets ? options.redactSecrets(raw) : raw;
    for (const s of secrets) {
      if (s.length >= 4) out = out.replaceAll(s, "[redacted]");
    }
    return out;
  };

  if (options.signal.aborted) {
    throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED" });
  }

  try {
    const auth = await registry.getAuth(model, { signal: options.signal });
    if (!auth) {
      throw new CascadedStageError(
        "llm.stream",
        `Credentials for LLM provider "${model.provider}" are not configured`,
        { code: "ERR_LLM_AUTH_UNCONFIGURED" },
      );
    }
  } catch (error) {
    if (isAbortError(error, options.signal)) {
      throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED", cause: error });
    }
    throw extractStreamError(error, undefined, redact);
  }

  const toolDefs = options.tools ?? [];
  const toolByName = new Map<string, VoiceToolDefinition>(
    toolDefs.map((def) => [def.schema.name, def]),
  );
  const piTools: PiTool[] = toolDefs.map((def) => ({
    name: def.schema.name,
    description: def.schema.description,
    parameters: def.schema.parameters,
  }));

  const messages: PiMessage[] = [
    ...buildHistoryMessages(options.history, model),
    { role: "user", content: options.userText, timestamp: Date.now() },
  ];
  const systemPrompt = buildSystemPrompt(options);
  const reasoning = resolveLowTtftReasoning(model);

  let fullText = "";
  let toolCallsExecuted = 0;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (options.signal.aborted) {
      throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED" });
    }

    const context: PiContext = {
      systemPrompt,
      messages,
      ...(piTools.length > 0 ? { tools: piTools } : {}),
    };
    const streamOptions: PiSimpleStreamOptions = {
      signal: options.signal,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    };

    let finalMessage: PiAssistantMessage | undefined;
    let streamErrorMessage: PiAssistantMessage | undefined;
    let lastHttpStatus: number | undefined;

    try {
      const eventStream = registry.streamSimple(model, context, {
        ...streamOptions,
        onResponse: (resp) => {
          if (typeof resp?.status === "number") lastHttpStatus = resp.status;
        },
      });
      for await (const event of eventStream) {
        if (options.signal.aborted) {
          throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED" });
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
        finalMessage = await eventStream.result();
      }
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED", cause: error });
      }
      const wrapped = extractStreamError(error, streamErrorMessage, redact);
      if (lastHttpStatus !== undefined && wrapped.statusCode === undefined) {
        throw new CascadedStageError("llm.stream", wrapped.message, {
          code: wrapped.code,
          statusCode: lastHttpStatus,
          cause: wrapped.cause,
        });
      }
      throw wrapped;
    }

    if (streamErrorMessage || finalMessage?.stopReason === "error") {
      const errMsg = streamErrorMessage ?? finalMessage;
      const wrapped = extractStreamError(undefined, errMsg, redact);
      if (lastHttpStatus !== undefined && wrapped.statusCode === undefined) {
        throw new CascadedStageError("llm.stream", wrapped.message, {
          code: wrapped.code,
          statusCode: lastHttpStatus,
          cause: wrapped.cause,
        });
      }
      throw wrapped;
    }

    if (finalMessage?.stopReason === "aborted" || options.signal.aborted) {
      throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED" });
    }

    if (!finalMessage) {
      throw new CascadedStageError("llm.stream", "LLM stream ended without a final message", {
        code: "ERR_LLM_EMPTY_STREAM",
      });
    }

    messages.push(finalMessage);
    const toolCalls = finalMessage.content.filter(
      (block): block is Extract<PiAssistantMessage["content"][number], { type: "toolCall" }> =>
        block.type === "toolCall",
    );

    if (toolCalls.length === 0 && finalMessage.stopReason !== "toolUse") {
      break;
    }

    for (const call of toolCalls) {
      if (options.signal.aborted) {
        throw new CascadedStageError("llm.stream", "LLM turn aborted", { code: "ERR_LLM_ABORTED" });
      }
      const def = toolByName.get(call.name);
      const startedAt = Date.now();
      options.onToolStart?.(call.name);
      let resultText = "";
      let isError = false;
      try {
        if (!def) {
          isError = true;
          resultText = JSON.stringify({
            error: { stage: `tool.${call.name}`, code: "ERR_UNKNOWN_TOOL", message: `Unknown voice tool: ${call.name}` },
          });
        } else if (call.argumentsError) {
          isError = true;
          resultText = def.formatError(
            Object.assign(new Error(call.argumentsError), { code: "ERR_INVALID_TOOL_ARGUMENTS" }),
          );
        } else {
          const raw = await def.execute(call.arguments as Record<string, unknown>, call.id);
          resultText = serializeToolResult(raw);
          toolCallsExecuted++;
        }
      } catch (error) {
        isError = true;
        resultText = def
          ? def.formatError(error)
          : redact(error instanceof Error ? error.message : String(error));
      } finally {
        options.onToolEnd?.(call.name);
      }

      messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: resultText }],
        isError,
        timestamp: Date.now(),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    }
  }

  return {
    text: fullText,
    toolCallsExecuted,
    providerId: model.provider,
    modelId: model.id,
  };
}

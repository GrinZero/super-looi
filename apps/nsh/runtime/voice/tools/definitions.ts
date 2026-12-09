import type { PluginVoiceTool } from "../../plugins/contracts.js";
import { createControlLooiBody } from "./control-looi-body.js";
import { createSetLooiExpression } from "./expression.js";
import { createVoiceHomeTools } from "./home.js";
import { createManageAgentTask } from "./manage-agent-task.js";
import { createDelegateTask } from "./delegate-task.js";
import { createVoiceScheduleTools } from "./schedule.js";
import type { VoiceToolHost } from "./types.js";

export interface VoiceToolJsonSchema {
  readonly type: "object";
  readonly properties: Record<string, any>;
  readonly required: string[];
  readonly additionalProperties: false;
}

export interface VoiceToolNormalizedSchema {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: VoiceToolJsonSchema;
}

export interface VoiceToolDefinition {
  readonly schema: VoiceToolNormalizedSchema;
  execute(args: Record<string, unknown>, callId?: string, signal?: AbortSignal): Promise<unknown>;
  formatError(error: unknown): string;
}

type RawVoiceToolDefinition = {
  readonly schema: Omit<VoiceToolNormalizedSchema, "type"> & {
    readonly type?: "function";
  };
  execute(args: Record<string, unknown>, callId: string, signal?: AbortSignal): unknown;
};

function createToolSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  if (typeof AbortSignal.any === "function") {
    return {
      signal: AbortSignal.any([timeoutSignal, externalSignal]),
      cleanup: () => {},
    };
  }
  const controller = new AbortController();
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  if (externalSignal.aborted) {
    abortFrom(externalSignal);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (timeoutSignal.aborted) {
    abortFrom(timeoutSignal);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onExternalAbort = () => abortFrom(externalSignal);
  const onTimeoutAbort = () => abortFrom(timeoutSignal);
  externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      externalSignal.removeEventListener("abort", onExternalAbort);
      timeoutSignal.removeEventListener("abort", onTimeoutAbort);
    },
  };
}

const MAX_REDACTOR_CACHE = 32;
const secretRegexCache = new Map<string, RegExp>();
const plainRedactorCache = new Map<string, (raw: string) => string>();
const pluginSchemaCache = new WeakMap<
  PluginVoiceTool,
  {
    readonly name: string;
    readonly description: string;
    readonly paramsRef: unknown;
    readonly schema: VoiceToolNormalizedSchema;
  }
>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getCompiledSecretRegex(secretList: readonly string[]): RegExp {
  const rawKey = secretList.join("\0");
  let cached = secretRegexCache.get(rawKey);
  if (cached) return cached;
  const sorted = [...new Set(secretList)].sort((a, b) => b.length - a.length);
  const canonicalKey = sorted.join("\0");
  cached = secretRegexCache.get(canonicalKey);
  if (cached) {
    secretRegexCache.set(rawKey, cached);
    return cached;
  }
  const compiled = new RegExp(sorted.map(escapeRegExp).join("|"), "g");
  secretRegexCache.set(canonicalKey, compiled);
  if (rawKey !== canonicalKey) secretRegexCache.set(rawKey, compiled);
  while (secretRegexCache.size > MAX_REDACTOR_CACHE) {
    const oldest = secretRegexCache.keys().next().value;
    if (oldest !== undefined) secretRegexCache.delete(oldest);
  }
  return compiled;
}

const IDENTITY_REDACTOR = (raw: string): string => raw;

function normalizePluginSchema(pluginTool: PluginVoiceTool): VoiceToolNormalizedSchema {
  const cached = pluginSchemaCache.get(pluginTool);
  if (
    cached &&
    cached.name === pluginTool.name &&
    cached.description === pluginTool.description &&
    cached.paramsRef === pluginTool.parametersJsonSchema
  ) {
    return cached.schema;
  }
  const rawParams = pluginTool.parametersJsonSchema ?? {};
  const schema: VoiceToolNormalizedSchema = {
    type: "function",
    name: pluginTool.name,
    description: pluginTool.description,
    parameters: {
      type: "object",
      properties:
        (rawParams.properties as VoiceToolJsonSchema["properties"]) ?? {},
      required: Array.isArray(rawParams.required)
        ? (rawParams.required as string[])
        : [],
      additionalProperties: false,
    },
  };
  pluginSchemaCache.set(pluginTool, {
    name: pluginTool.name,
    description: pluginTool.description,
    paramsRef: pluginTool.parametersJsonSchema,
    schema,
  });
  return schema;
}

export function createVoiceRedactor(
  host: Pick<VoiceToolHost, "redactSecrets">,
  secrets: string | readonly string[] = "",
): (raw: string) => string {
  const hasMultiple = Array.isArray(secrets);
  if (!hasMultiple) {
    if (typeof secrets !== "string" || secrets.length === 0) {
      return host.redactSecrets ? (raw: string) => host.redactSecrets!(raw) : IDENTITY_REDACTOR;
    }
    if (!host.redactSecrets) {
      let cached = plainRedactorCache.get(secrets);
      if (!cached) {
        cached = (raw: string): string => (raw.includes(secrets) ? raw.replaceAll(secrets, "[redacted]") : raw);
        plainRedactorCache.set(secrets, cached);
        if (plainRedactorCache.size > MAX_REDACTOR_CACHE) {
          plainRedactorCache.delete(plainRedactorCache.keys().next().value!);
        }
      }
      return cached;
    }
    return (raw: string): string => {
      const base = host.redactSecrets!(raw);
      return base.includes(secrets) ? base.replaceAll(secrets, "[redacted]") : base;
    };
  }
  const secretList = secrets.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  if (secretList.length === 0) {
    return host.redactSecrets ? (raw: string) => host.redactSecrets!(raw) : IDENTITY_REDACTOR;
  }
  if (secretList.length === 1) {
    return createVoiceRedactor(host, secretList[0]!);
  }
  const cacheKey = secretList.join("\0");
  if (!host.redactSecrets) {
    let cached = plainRedactorCache.get(cacheKey);
    if (!cached) {
      const secretRegex = getCompiledSecretRegex(secretList);
      cached = (raw: string): string => raw.replace(secretRegex, "[redacted]");
      plainRedactorCache.set(cacheKey, cached);
      if (plainRedactorCache.size > MAX_REDACTOR_CACHE) {
        plainRedactorCache.delete(plainRedactorCache.keys().next().value!);
      }
    }
    return cached;
  }
  const secretRegex = getCompiledSecretRegex(secretList);
  return (raw: string): string => host.redactSecrets!(raw).replace(secretRegex, "[redacted]");
}

export async function guardVoiceTool(
  host: Pick<VoiceToolHost, "evaluateToolCall">,
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  const decision = await host.evaluateToolCall?.({ toolName, arguments: args });
  if (!decision) return;
  if (decision.decision === "deny") {
    throw Object.assign(new Error(decision.reason), {
      stage: decision.stage ?? "plugin.voice.tool_guard",
      code: decision.code,
      ...(decision.cause !== undefined ? { cause: decision.cause } : {}),
    });
  }
  if (decision.decision === "ask") {
    throw Object.assign(
      new Error(
        "Tool requires interactive user approval; delegate via delegate_task or confirm in UI",
      ),
      {
        stage: "plugin.voice.tool_guard",
        code: "ERR_VOICE_TOOL_APPROVAL_REQUIRED",
      },
    );
  }
}

export function toolFailure(
  stage: string,
  error: unknown,
): Record<string, unknown> {
  if (!error || typeof error !== "object") {
    return { stage, message: String(error) };
  }
  const info = error as Record<string, unknown>;
  return {
    stage: typeof info.stage === "string" ? info.stage : stage,
    message: typeof info.message === "string" ? info.message : String(error),
    ...Object.fromEntries(
      ["code", "errno", "domain", "status", "statusCode"]
        .filter((key) => info[key] !== undefined)
        .map((key) => [key, info[key]]),
    ),
    ...(info.cause !== undefined
      ? { cause: toolFailure(stage, info.cause) }
      : {}),
    ...(info.diagnostics !== undefined
      ? { diagnostics: info.diagnostics }
      : {}),
  };
}

const DEFAULT_VOICE_TOOL_TIMEOUT_MS = 30_000;

function makeToolAbortedError(toolName: string, cause: unknown) {
  return Object.assign(new Error("Tool execution aborted"), {
    stage: `tool.${toolName}`,
    code: "ERR_TOOL_ABORTED",
    ...(cause !== undefined ? { cause } : {}),
  });
}

function makeToolTimeoutError(toolName: string, timeoutMs: number) {
  return Object.assign(new Error(`Voice tool "${toolName}" timed out after ${timeoutMs}ms`), {
    stage: `tool.${toolName}`,
    code: "ETIMEDOUT",
  });
}

function wrapVoiceTool(
  raw: RawVoiceToolDefinition,
  host: VoiceToolHost,
  redactText: (raw: string) => string,
): VoiceToolDefinition {
  const schema: VoiceToolNormalizedSchema =
    raw.schema.type === "function"
      ? (raw.schema as VoiceToolNormalizedSchema)
      : {
          type: "function",
          name: raw.schema.name,
          description: raw.schema.description,
          parameters: raw.schema.parameters,
        };
  return {
    schema,
    execute: async (args, callId = "", signal) => {
      const parentSignal = signal ?? host.signal;
      if (parentSignal?.aborted) throw makeToolAbortedError(schema.name, parentSignal.reason);
      const record = (args ?? {}) as Record<string, unknown>;
      const { signal: combinedSignal, cleanup } = createToolSignal(
        DEFAULT_VOICE_TOOL_TIMEOUT_MS,
        parentSignal,
      );
      let abortReject: ((error: Error) => void) | undefined;
      const onSignalAbort = () => {
        if (parentSignal?.aborted) {
          abortReject?.(makeToolAbortedError(schema.name, parentSignal.reason));
        } else {
          abortReject?.(makeToolTimeoutError(schema.name, DEFAULT_VOICE_TOOL_TIMEOUT_MS));
        }
      };
      const abortPromise = new Promise<never>((_, reject) => {
        abortReject = reject;
        if (combinedSignal.aborted) {
          onSignalAbort();
        } else {
          combinedSignal.addEventListener("abort", onSignalAbort, { once: true });
        }
      });
      try {
        const run = async () => {
          if (host.evaluateToolCall) {
            await guardVoiceTool(host, schema.name, record);
            if (parentSignal?.aborted) throw makeToolAbortedError(schema.name, parentSignal.reason);
            if (combinedSignal.aborted) throw makeToolTimeoutError(schema.name, DEFAULT_VOICE_TOOL_TIMEOUT_MS);
          }
          return raw.execute(record, callId, combinedSignal);
        };
        const runPromise = run();
        runPromise.catch(() => {});
        return await Promise.race([runPromise, abortPromise]);
      } finally {
        combinedSignal.removeEventListener("abort", onSignalAbort);
        cleanup();
      }
    },
    formatError: (error) =>
      redactText(
        JSON.stringify({
          error: toolFailure(`tool.${schema.name}`, error),
        }),
      ),
  };
}

/**
 * Builds transport-agnostic voice tool definitions (built-in + plugin-contributed)
 * with unified tool-guard enforcement, structured error serialization, and secret redaction.
 */
export function createVoiceToolDefinitions(
  host: VoiceToolHost,
  secrets: string | readonly string[] = "",
): VoiceToolDefinition[] {
  const redactText = createVoiceRedactor(host, secrets);
  const definitions: VoiceToolDefinition[] = [];
  const push = (raw: RawVoiceToolDefinition) => {
    definitions.push(wrapVoiceTool(raw, host, redactText));
  };

  push(createDelegateTask(host));
  if (host.taskBridge) push(createManageAgentTask(host));
  if (host.setExpression) {
    push(
      createSetLooiExpression({
        apply: host.setExpression,
        resolver: host.expressionResolver,
      }),
    );
  }
  if (host.controlBody) push(createControlLooiBody(host));
  if (host.home) {
    for (const toolDef of createVoiceHomeTools(
      host.home.runtime,
      host.sessionId ?? "",
      host.home.references,
    )) {
      push(toolDef);
    }
  }
  if (host.schedule) {
    for (const toolDef of createVoiceScheduleTools(host.schedule, host.sessionId ?? "")) {
      push(toolDef);
    }
  }
  if (host.pluginTools) {
    const sessionId = host.sessionId ?? "";
    for (const pluginTool of host.pluginTools) {
      push({
        schema: normalizePluginSchema(pluginTool),
        execute: async (args, _callId, signal) => {
          const { signal: combinedSignal, cleanup } = createToolSignal(30_000, signal);
          try {
            return await pluginTool.execute(args, { sessionId, signal: combinedSignal });
          } finally {
            cleanup();
          }
        },
      });
    }
  }

  return definitions;
}

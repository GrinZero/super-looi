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

export function createVoiceRedactor(
  host: Pick<VoiceToolHost, "redactSecrets">,
  secrets: string | readonly string[] = "",
): (raw: string) => string {
  const secretList = (Array.isArray(secrets) ? secrets : [secrets]).filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  return (raw: string): string => {
    let redacted = host.redactSecrets ? host.redactSecrets(raw) : raw;
    for (const secret of secretList) {
      redacted = redacted.replaceAll(secret, "[redacted]");
    }
    return redacted;
  };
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

/**
 * Builds transport-agnostic voice tool definitions (built-in + plugin-contributed)
 * with unified tool-guard enforcement, structured error serialization, and secret redaction.
 */
export function createVoiceToolDefinitions(
  host: VoiceToolHost,
  secrets: string | readonly string[] = "",
): VoiceToolDefinition[] {
  const redactText = createVoiceRedactor(host, secrets);

  const builtinDefinitions: RawVoiceToolDefinition[] = [
    createDelegateTask(host),
    ...(host.taskBridge ? [createManageAgentTask(host)] : []),
    ...(host.setExpression
      ? [
          createSetLooiExpression({
            apply: host.setExpression,
            resolver: host.expressionResolver,
          }),
        ]
      : []),
    ...(host.controlBody ? [createControlLooiBody(host)] : []),
    ...(host.home
      ? createVoiceHomeTools(
          host.home.runtime,
          host.sessionId ?? "",
          host.home.references,
        )
      : []),
    ...(host.schedule
      ? createVoiceScheduleTools(host.schedule, host.sessionId ?? "")
      : []),
  ];

  const contributedDefinitions: RawVoiceToolDefinition[] = (
    host.pluginTools ?? []
  ).map((pluginTool) => {
    const rawParams = pluginTool.parametersJsonSchema ?? {};
    const parameters: VoiceToolJsonSchema = {
      type: "object",
      properties:
        (rawParams.properties as VoiceToolJsonSchema["properties"]) ??
        {},
      required: Array.isArray(rawParams.required)
        ? (rawParams.required as string[])
        : [],
      additionalProperties: false,
    };
    return {
      schema: {
        type: "function",
        name: pluginTool.name,
        description: pluginTool.description,
        parameters,
      },
      execute: async (args, _callId, signal) => {
        const { signal: combinedSignal, cleanup } = createToolSignal(30_000, signal);
        try {
          return await pluginTool.execute(args, {
            sessionId: host.sessionId ?? "",
            signal: combinedSignal,
          });
        } finally {
          cleanup();
        }
      },
    };
  });

  return [...builtinDefinitions, ...contributedDefinitions].map(
    ({ schema, execute }) => ({
      schema: {
        type: "function" as const,
        name: schema.name,
        description: schema.description,
        parameters: schema.parameters,
      },
      execute: async (args, callId = "", signal) => {
        if (signal?.aborted) {
          throw Object.assign(new Error("Tool execution aborted"), {
            stage: `tool.${schema.name}`,
            code: "ERR_TOOL_ABORTED",
            ...(signal.reason !== undefined ? { cause: signal.reason } : {}),
          });
        }
        const record = (args ?? {}) as Record<string, unknown>;
        await guardVoiceTool(host, schema.name, record);
        if (signal?.aborted) {
          throw Object.assign(new Error("Tool execution aborted"), {
            stage: `tool.${schema.name}`,
            code: "ERR_TOOL_ABORTED",
            ...(signal.reason !== undefined ? { cause: signal.reason } : {}),
          });
        }
        return execute(record, callId, signal);
      },
      formatError: (error) =>
        redactText(
          JSON.stringify({
            error: toolFailure(`tool.${schema.name}`, error),
          }),
        ),
    }),
  );
}

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import {
  redactSensitiveErrorReason,
  TierResolutionError,
  type ModelRoutingSource,
} from "../tiered-models.js";
import type { WorkspaceToolsHost } from "./types.js";

export const DELEGATE_SUBTASK_TOOL = "delegate_subtask";

export interface DelegateSubtaskResult {
  objective: string;
  answer: string;
  providerId: string;
  modelId: string;
  routingSource: ModelRoutingSource;
  isolatedContext: true;
  toolCallsExecuted: number;
}

const params = obj({
  objective: str({
    description:
      "Clear, self-contained goal for the subagent to accomplish and return.",
  }),
  context: opt(
    str({
      description:
        "Minimal required facts, file paths, or constraints extracted for the subagent. Do not pass full chat history.",
    }),
  ),
  allowedTools: opt(
    arr(
      str({
        description:
          "Optional subset of tool names the subagent is permitted to call.",
      }),
    ),
  ),
});

export function createDelegateSubtaskTool(
  host: WorkspaceToolsHost,
): AgentTool<any> {
  return {
    name: DELEGATE_SUBTASK_TOOL,
    label: "Delegate Subtask",
    description:
      "Delegate an isolated subtask (lookup, material summarization, focused local analysis) to the subagent tier in an independent context window.",
    parameters: params,
    async execute(_toolCallId, rawParams, signal) {
      const input = rawParams as {
        objective?: string;
        context?: string;
        allowedTools?: string[];
      };
      const objective = typeof input.objective === "string" ? input.objective.trim() : "";
      const context = typeof input.context === "string" ? input.context.trim() : "";
      if (!objective) {
        const failure = {
          stage: "subagent.input",
          code: "EMPTY_OBJECTIVE",
          reason: "delegate_subtask requires a non-empty objective.",
        };
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(failure) }],
          details: failure,
        };
      }

      if (!host.runSubtask) {
        const failure = {
          stage: "subagent.dispatch",
          code: "SUBTASK_RUNNER_UNAVAILABLE",
          reason: "Subtask execution is not enabled in this session context.",
        };
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(failure) }],
          details: failure,
        };
      }

      try {
        const result = await host.runSubtask({
          objective,
          context,
          allowedTools: Array.isArray(input.allowedTools)
            ? input.allowedTools
                .filter((name): name is string => typeof name === "string")
                .map((name) => name.trim())
                .filter((name) => name.length > 0 && name !== DELEGATE_SUBTASK_TOOL)
            : undefined,
          signal,
        });
        return {
          content: [{ type: "text", text: result.answer || JSON.stringify(result) }],
          details: result,
        };
      } catch (error) {
        if (error instanceof TierResolutionError) {
          const failure = {
            stage: error.stage,
            code: error.code,
            reason: redactSensitiveErrorReason(error.reason),
            providerId: error.providerId,
            modelId: error.modelId,
            attempts: error.attempts,
          };
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(failure) }],
            details: failure,
          };
        }
        const raw =
          error && typeof error === "object"
            ? (error as { stage?: string; code?: string; message?: string })
            : {};
        const failure = {
          stage: raw.stage ?? "subagent.execution",
          code: raw.code ?? "SUBTASK_FAILED",
          reason: redactSensitiveErrorReason(
            raw.message ?? (error instanceof Error ? error.message : String(error)),
          ),
        };
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(failure) }],
          details: failure,
        };
      }
    },
  };
}

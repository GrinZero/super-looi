import fs from "node:fs";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CliReceipt, PluginFailure, PluginTaskContext } from "../../../runtime/plugins/contracts.js";
import type { AgyEffortLevel, AgyPluginState } from "../contracts.js";
import { redactSecretValues } from "./process.js";
import {
  buildAgyLocalArgs,
  buildAgyRemoteArgs,
  createAgyStreamTracker,
  DEFAULT_GEMINI_BASE_URL,
  plainTerminalText,
  receiptSucceeded,
  toolResult,
  type AgyTrackedSummary,
} from "./stream-exec.js";
import { parseAgyUsageOutput } from "./auth.js";

function sanitizeSummary(summary: AgyTrackedSummary, secrets?: readonly string[]): AgyTrackedSummary {
  if (!secrets?.some(Boolean)) return summary;
  return {
    ...summary,
    answer: redactSecretValues(summary.answer, secrets),
    ...(summary.error ? { error: redactSecretValues(summary.error, secrets) } : {}),
    activities: summary.activities.map((item) => ({
      ...item,
      ...(item.detail ? { detail: redactSecretValues(item.detail, secrets) } : {}),
    })),
    ...(summary.failure
      ? { failure: { ...summary.failure, reason: redactSecretValues(summary.failure.reason, secrets) } }
      : {}),
  };
}

const EFFORT_VALUES = new Set<AgyEffortLevel>(["low", "medium", "high", "xhigh", "max"]);

const execParams = obj({
  prompt: str({ description: "Natural-language coding or workspace task for local agy CLI" }),
  conversationId: opt(str({ description: "Existing local agy conversation ID to continue" })),
  cwd: opt(str({ description: "App Linux working directory" })),
  model: opt(str({ description: "Optional model override for this run" })),
  effort: opt(str({ description: "Optional thinking effort override: low, medium, high, xhigh, max" })),
});

const remoteParams = obj({
  prompt: str({ description: "Coding task or follow-up prompt for Google Antigravity Remote Agents" }),
  conversationId: opt(str({ description: "Existing Remote Agent conversation ID to resume" })),
  project: opt(str({ description: "Remote Agent project ID or name; defaults to plugin setting" })),
  model: opt(str({ description: "Optional model override for Remote Agent" })),
  effort: opt(str({ description: "Optional thinking effort: low, medium, high, xhigh, max" })),
});

const usageParams = obj({});

export interface AgyToolsHost {
  getState(): AgyPluginState;
  getApiKey(): string;
  recordOperation(stage: string, failure?: PluginFailure): void;
  invoke(input: {
    context: PluginTaskContext;
    stage: string;
    args: string[];
    signal?: AbortSignal;
    cwd?: string;
    toolCallId?: string;
    env?: Record<string, string | undefined>;
    redactSecrets?: readonly string[];
    onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  }): Promise<CliReceipt>;
}

function readReceiptStdout(receipt: CliReceipt, host: AgyToolsHost, stage: string): { text?: string; failure?: PluginFailure } {
  if (!receipt.outputFiles?.stdout) return { text: receipt.stdout };
  try {
    return { text: fs.readFileSync(receipt.outputFiles.stdout, "utf8") };
  } catch (error) {
    const failure: PluginFailure = {
      stage,
      code: (error as NodeJS.ErrnoException).code,
      reason: error instanceof Error ? error.message : String(error),
    };
    host.recordOperation(failure.stage, failure);
    return { failure };
  }
}

function parseEffort(raw: string | undefined, fallback: AgyEffortLevel): AgyEffortLevel {
  const trimmed = raw?.trim().toLowerCase() as AgyEffortLevel | undefined;
  return trimmed && EFFORT_VALUES.has(trimmed) ? trimmed : fallback;
}

/** Builds Task Agent tools (`agy_exec`, `agy_remote`, `agy_usage`) for the Antigravity plugin. */
export function createAgyTools(host: AgyToolsHost, context: PluginTaskContext): AgentTool<any>[] {
  const state = host.getState();

  const usageTool: AgentTool<typeof usageParams> = {
    name: "agy_usage",
    label: "Antigravity Usage",
    description: "Read-only lookup of current Google account subscription quota and status via `agy usage --json`.",
    parameters: usageParams,
    executionMode: "sequential",
    execute: async (callId, _params, signal) => {
      const currentState = host.getState();
      if (currentState.authMode !== "google_oauth") {
        return toolResult(
          {
            outcome: "failed",
            failure: {
              stage: "agy.usage.auth",
              code: "ERR_AGY_USAGE_REQUIRES_GOOGLE_AUTH",
              reason: "Usage lookup requires Google OAuth authentication mode",
            },
          },
          true,
        );
      }

      const receipt = await host.invoke({
        context,
        stage: "agy.usage",
        args: ["usage", "--json"],
        signal,
        toolCallId: callId,
      });
      if (!receiptSucceeded(receipt)) {
        const failure = receipt.failure ?? {
          stage: receipt.stage,
          code: receipt.exitCode ?? "ERR_AGY_USAGE",
          reason: receipt.stderr.trim() || `agy usage ended with ${receipt.state}`,
        };
        const outcome =
          receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
            ? receipt.state
            : "failed";
        return toolResult({ outcome, execution: receipt, failure }, true);
      }

      const read = readReceiptStdout(receipt, host, "agy.usage.output");
      if (read.failure) {
        return toolResult({ outcome: "failed", execution: receipt, failure: read.failure }, true);
      }
      const { accountLabel, usageSummary } = parseAgyUsageOutput(read.text ?? "");
      return toolResult({ outcome: "ok", accountLabel, usage: usageSummary, execution: receipt }, false);
    },
  };

  if (context.scheduleExecutionPolicy === "check_only") {
    return [usageTool];
  }

  const execTool: AgentTool<typeof execParams> = {
    name: "agy_exec",
    label: "Antigravity Exec",
    description: `Delegate a local workspace task to Antigravity CLI (mode: ${state.authMode}). Returns final answer and conversationId.`,
    parameters: execParams,
    executionMode: "sequential",
    execute: async (callId, params, signal, onUpdate) => {
      const currentState = host.getState();
      const apiKey = currentState.authMode === "gemini_api_key" ? host.getApiKey() : "";
      if (currentState.authMode === "gemini_api_key" && !apiKey) {
        return toolResult(
          {
            outcome: "failed",
            failure: {
              stage: "agy.exec.auth",
              code: "ERR_AGY_API_KEY_MISSING",
              reason: "Configure a Gemini API Key on the Plugins page first",
            },
          },
          true,
        );
      }

      const secrets = apiKey ? [apiKey] : undefined;
      const tracker = createAgyStreamTracker({
        stagePrefix: "agy.exec",
        initialConversationId: params.conversationId,
        onMessage: ({ conversationId, answer }) =>
          onUpdate?.(toolResult({ conversationId, answer: redactSecretValues(answer, secrets), state: "working" })),
      });
      const args = buildAgyLocalArgs({
        prompt: params.prompt,
        conversationId: params.conversationId,
        model: params.model ?? currentState.defaultModel,
        effort: parseEffort(params.effort, currentState.defaultEffort),
        approvalMode: context.approvalMode,
        authMode: currentState.authMode,
      });
      const env =
        currentState.authMode === "gemini_api_key"
          ? {
              GEMINI_API_KEY: apiKey,
              ...(currentState.geminiBaseUrl && currentState.geminiBaseUrl !== DEFAULT_GEMINI_BASE_URL
                ? { GOOGLE_GEMINI_BASE_URL: currentState.geminiBaseUrl }
                : {}),
            }
          : undefined;

      const receipt = await host.invoke({
        context,
        stage: "agy.exec",
        args,
        signal,
        cwd: params.cwd,
        toolCallId: callId,
        env,
        redactSecrets: secrets,
        onOutput: (stream, text) => {
          if (stream === "stdout") tracker.feed(text);
        },
      });

      const read = receiptSucceeded(receipt)
        ? readReceiptStdout(receipt, host, "agy.exec.output")
        : { text: receipt.stdout };
      if (read.failure) {
        return toolResult({ outcome: "failed", execution: receipt, failure: read.failure }, true);
      }
      const rawText = read.text ? redactSecretValues(read.text, secrets) : read.text;
      const summary = sanitizeSummary(tracker.finish(rawText), secrets);

      if (!receiptSucceeded(receipt)) {
        const failure = summary.failure ?? receipt.failure ?? {
          stage: receipt.stage,
          code: receipt.exitCode ?? "ERR_AGY_EXEC",
          reason: summary.error || plainTerminalText(receipt.stderr).trim() || `agy exited with ${receipt.state}`,
        };
        const outcome =
          receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
            ? receipt.state
            : "failed";
        return toolResult({ ...summary, outcome, execution: receipt, failure }, true);
      }

      if (summary.resultStatus === "failed") {
        return toolResult({ ...summary, outcome: "failed", execution: receipt, failure: summary.failure }, true);
      }
      return toolResult(
        { ...summary, outcome: summary.resultStatus ?? "completed", execution: receipt },
        summary.resultStatus === "cancelled",
      );
    },
  };

  const remoteTool: AgentTool<typeof remoteParams> = {
    name: "agy_remote",
    label: "Antigravity Remote Agent",
    description: `Start or continue a cloud Remote Agent task via agy --remote-agent. Default project: ${state.defaultProject || "unset"}.`,
    parameters: remoteParams,
    executionMode: "sequential",
    execute: async (callId, params, signal, onUpdate) => {
      const currentState = host.getState();
      if (currentState.authMode !== "google_oauth") {
        return toolResult(
          {
            outcome: "failed",
            failure: {
              stage: "agy.remote.auth",
              code: "ERR_AGY_REMOTE_REQUIRES_GOOGLE_AUTH",
              reason: "Remote Agents require signing in with a personal Google account",
            },
          },
          true,
        );
      }

      const tracker = createAgyStreamTracker({
        stagePrefix: "agy.remote",
        initialConversationId: params.conversationId,
        onMessage: ({ conversationId, answer }) =>
          onUpdate?.(toolResult({ conversationId, answer, state: "working" })),
      });
      const args = buildAgyRemoteArgs({
        prompt: params.prompt,
        conversationId: params.conversationId,
        project: params.project ?? currentState.defaultProject,
        model: params.model ?? currentState.defaultModel,
        effort: parseEffort(params.effort, currentState.defaultEffort),
      });

      const receipt = await host.invoke({
        context,
        stage: "agy.remote",
        args,
        signal,
        toolCallId: callId,
        onOutput: (stream, text) => {
          if (stream === "stdout") tracker.feed(text);
        },
      });

      const read = receiptSucceeded(receipt)
        ? readReceiptStdout(receipt, host, "agy.remote.output")
        : { text: receipt.stdout };
      if (read.failure) {
        return toolResult({ outcome: "failed", execution: receipt, failure: read.failure }, true);
      }
      const summary = tracker.finish(read.text);

      if (!receiptSucceeded(receipt)) {
        const failure = summary.failure ?? receipt.failure ?? {
          stage: receipt.stage,
          code: receipt.exitCode ?? "ERR_AGY_REMOTE",
          reason: summary.error || plainTerminalText(receipt.stderr).trim() || `agy remote exited with ${receipt.state}`,
        };
        const outcome =
          receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
            ? receipt.state
            : "failed";
        return toolResult({ ...summary, outcome, execution: receipt, failure }, true);
      }

      if (summary.resultStatus === "failed") {
        return toolResult({ ...summary, outcome: "failed", execution: receipt, failure: summary.failure }, true);
      }
      return toolResult(
        { ...summary, outcome: summary.resultStatus ?? "completed", execution: receipt },
        summary.resultStatus === "cancelled",
      );
    },
  };

  return [usageTool, execTool, remoteTool];
}

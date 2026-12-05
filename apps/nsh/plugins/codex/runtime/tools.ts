import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { obj, str, opt } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  CliReceipt,
  PluginFailure,
  PluginTaskContext,
} from "../../../runtime/plugins/contracts.js";
import type { CodexPluginState } from "../contracts.js";
import { supportsNativeCloudExec } from "./cli-update.js";
import {
  APPROVAL_WAITING_RE,
  CLOUD_TASK_ID_RE,
  buildCloudExecArgs,
  buildLocalExecArgs,
  createCodexJsonlTracker,
  plainTerminalText,
  receiptSucceeded,
  toolResult,
} from "./cloud-exec.js";

const execParams = obj({
  prompt: str({ description: "Natural-language task for the local Codex agent" }),
  sessionId: opt(str({ description: "Local Codex session ID to continue, not a Cloud thread ID" })),
  cwd: opt(str({ description: "App Linux working directory" })),
});

const cloudParams = obj({
  prompt: str({ description: "Coding task or follow-up instruction for Codex Cloud" }),
  threadId: opt(str({ description: "Existing Codex Cloud thread ID to resume and continue" })),
  environment: opt(str({ description: "Cloud environment ID or unique name when starting a new thread; defaults to plugin setting" })),
  model: opt(str({ description: "Optional model override when starting a new Cloud thread" })),
});

const cloudStatusParams = obj({
  taskId: str({ description: "Codex Cloud thread/task ID (4-128 characters matching ^[a-zA-Z0-9_-]{4,128}$)" }),
});

export interface CodexToolsHost {
  getState(): CodexPluginState;
  getLastError(): PluginFailure | undefined;
  unavailable(stage: string, reason: string, code: string | number): CliReceipt;
  resolveEnvironmentId(requestedNameOrId: string): Promise<string>;
  recordOperation(stage: string, failure?: PluginFailure): void;
  recordExecution(receipt: CliReceipt): void;
  invoke(
    context: PluginTaskContext,
    stage: string,
    args: string[],
    signal?: AbortSignal,
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
    cwd?: string,
    toolCallId?: string,
  ): Promise<CliReceipt>;
}

/** Builds Task Agent tools (`codex_exec`, `codex_cloud`, `codex_cloud_status`) for the Codex plugin. */
export function createCodexTools(host: CodexToolsHost, context: PluginTaskContext): AgentTool<any>[] {
  const state = host.getState();
  const defaults = `Default Cloud environment: ${state.environment || "unset"}.`;

  const cloudStatusTool: AgentTool<typeof cloudStatusParams> = {
    name: "codex_cloud_status",
    label: "Codex Cloud Status",
    description:
      "Read-only status lookup for an existing Codex Cloud thread/task ID via the Cloud thread history service. Does not modify files or start a turn.",
    parameters: cloudStatusParams,
    executionMode: "sequential",
    execute: async (callId, params, signal) => {
      const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
      if (!CLOUD_TASK_ID_RE.test(taskId)) {
        return toolResult(
          {
            taskId: params.taskId,
            outcome: "failed",
            failure: {
              stage: "codex.cloud_status.validate",
              code: "ERR_INVALID_ARGUMENT",
              reason: "taskId must match ^[a-zA-Z0-9_-]{4,128}$",
            },
          },
          true,
        );
      }
      const receipt = await host.invoke(context, "cloud.status", ["status", taskId], signal, undefined, undefined, callId);
      if (receiptSucceeded(receipt)) {
        let output = receipt.stdout;
        if (receipt.outputFiles) {
          try {
            output = fs.readFileSync(receipt.outputFiles.stdout, "utf8");
          } catch (error) {
            const failure = {
              stage: "cloud.history.output",
              code: (error as NodeJS.ErrnoException).code,
              reason: error instanceof Error ? error.message : String(error),
            };
            host.recordOperation(failure.stage, failure);
            return toolResult({ taskId, outcome: "failed", execution: receipt, failure }, true);
          }
        }
        return toolResult({ taskId, outcome: "ok", statusText: plainTerminalText(output).trim(), execution: receipt }, false);
      }
      const baseFailure = receipt.failure ?? {
        stage: receipt.stage,
        code: receipt.exitCode ?? "ERR_CODEX_CLOUD_STATUS",
        reason: receipt.stderr.trim() || `Cloud status ended with ${receipt.state}`,
      };
      const outcome =
        receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
          ? receipt.state
          : "failed";
      return toolResult({ taskId, outcome, execution: receipt, failure: baseFailure }, true);
    },
  };

  if (context.scheduleExecutionPolicy === "check_only") {
    return [cloudStatusTool];
  }

  const execTool: AgentTool<typeof execParams> = {
    name: "codex_exec",
    label: "Codex EXEC",
    description: `Delegate a natural-language task to the App's local Codex agent. Returns answer and local Codex session ID. ${defaults}`,
    parameters: execParams,
    executionMode: "sequential",
    execute: async (callId, params, signal, onUpdate) => {
      const tracker = createCodexJsonlTracker({
        stagePrefix: "codex.exec",
        initialThreadId: params.sessionId,
        onMessage: ({ threadId, answer }) =>
          onUpdate?.(toolResult({ sessionId: threadId, answer, state: "working" })),
      });
      const args = buildLocalExecArgs({
        prompt: params.prompt,
        sessionId: params.sessionId,
        approvalMode: context.approvalMode,
      });
      const receipt = await host.invoke(
        context,
        "codex.exec",
        args,
        signal,
        (stream, text) => {
          if (stream === "stdout") tracker.feed(text);
        },
        params.cwd,
        callId,
      );
      tracker.flush();
      const parsed = tracker.snapshot();
      const outcome =
        receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
          ? receipt.state
          : receiptSucceeded(receipt) && parsed.completed && !parsed.turnFailed
            ? "completed"
            : "failed";
      const failure =
        parsed.turnFailed ??
        receipt.failure ??
        (outcome === "failed"
          ? { stage: "codex.exec", reason: "Codex did not emit a completed turn", code: receipt.exitCode ?? undefined }
          : undefined);
      return toolResult(
        {
          sessionId: parsed.threadId,
          outcome,
          answer: parsed.answer,
          activities: parsed.activities,
          execution: receipt,
          failure,
        },
        outcome !== "completed",
      );
    },
  };

  const cloudTool: AgentTool<typeof cloudParams> = {
    name: "codex_cloud",
    label: "Codex Cloud",
    description: `Start or resume a coding task in Codex Cloud. Pass threadId to continue and steer an existing Cloud thread; omit threadId to start a new thread. ${defaults}`,
    parameters: cloudParams,
    executionMode: "sequential",
    execute: async (callId, params, signal, onUpdate) => {
      const latestState = host.getState();
      const requestedThreadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
      const nativeCloud = supportsNativeCloudExec(latestState.cliVersion);

      if (requestedThreadId && !nativeCloud) {
        return toolResult(
          {
            outcome: "failed",
            threadId: requestedThreadId,
            failure: {
              stage: "cloud.resume",
              code: "ERR_CODEX_UPGRADE_REQUIRED",
              reason: "Codex Cloud resume requires Codex CLI >= 0.176.0-alpha.1; update Codex CLI on the Plugins page",
            },
          },
          true,
        );
      }

      if (requestedThreadId && !CLOUD_TASK_ID_RE.test(requestedThreadId)) {
        return toolResult(
          {
            outcome: "failed",
            threadId: requestedThreadId,
            failure: {
              stage: "cloud.resume.validate",
              code: "ERR_INVALID_ARGUMENT",
              reason: "threadId must match ^[a-zA-Z0-9_-]{4,128}$",
            },
          },
          true,
        );
      }

      let configId = "";
      if (!requestedThreadId) {
        const environment = params.environment ?? latestState.environment;
        if (!environment?.trim()) {
          return toolResult(
            {
              outcome: "not_submitted",
              execution: host.unavailable("cloud.configuration", "Choose a Codex Cloud environment", "configuration_required"),
            },
            true,
          );
        }
        try {
          configId = await host.resolveEnvironmentId(environment);
        } catch (error) {
          const failure: PluginFailure =
            error && typeof error === "object" && "stage" in error && "reason" in error
              ? (error as PluginFailure)
              : { stage: "cloud.configuration", code: "ERR_CLOUD_ENVIRONMENT", reason: String(error) };
          host.recordOperation(failure.stage, failure);
          return toolResult({ outcome: "not_submitted", failure }, true);
        }
      }

      if (nativeCloud) {
        const { stage, args } = buildCloudExecArgs({
          prompt: params.prompt,
          environmentId: configId || undefined,
          threadId: requestedThreadId || undefined,
          model: params.model,
        });
        const tracker = createCodexJsonlTracker({
          stagePrefix: stage,
          initialThreadId: requestedThreadId || undefined,
          onMessage: ({ threadId, answer }) =>
            onUpdate?.(toolResult({ threadId, answer, state: "working", resumed: Boolean(requestedThreadId) })),
        });
        const receipt = await host.invoke(
          context,
          stage,
          args,
          signal,
          (stream, text) => {
            if (stream === "stdout") tracker.feed(text);
          },
          undefined,
          callId,
        );
        tracker.flush();
        const parsed = tracker.snapshot();
        const combinedErrorText = `${receipt.stderr}\n${receipt.failure?.reason ?? ""}`;
        const needsApproval = parsed.needsApproval || APPROVAL_WAITING_RE.test(combinedErrorText);
        if (needsApproval) {
          return toolResult(
            {
              outcome: "needs_approval",
              threadId: parsed.threadId,
              ...(parsed.threadId ? { task: { id: parsed.threadId } } : {}),
              resumed: Boolean(requestedThreadId),
              answer: parsed.answer,
              activities: parsed.activities,
              execution: receipt,
              failure: {
                stage: "cloud.approval",
                code: "ERR_CLOUD_APPROVAL_REQUIRED",
                reason: receipt.stderr.trim() || parsed.turnFailed?.reason || "Cloud thread is waiting for approval or user input",
              },
            },
            false,
          );
        }
        const outcome =
          receipt.state === "cancelled" || receipt.state === "timed_out" || receipt.state === "stop_unconfirmed"
            ? receipt.state
            : receiptSucceeded(receipt) && parsed.completed && !parsed.turnFailed
              ? "completed"
              : "failed";
        const failure =
          parsed.turnFailed ??
          receipt.failure ??
          (outcome === "failed"
            ? {
                stage,
                code: receipt.exitCode ?? undefined,
                reason: receipt.stderr.trim() || "Codex Cloud did not emit a completed turn",
              }
            : undefined);
        return toolResult(
          {
            outcome,
            threadId: parsed.threadId,
            ...(parsed.threadId ? { task: { id: parsed.threadId } } : {}),
            resumed: Boolean(requestedThreadId),
            answer: parsed.answer,
            activities: parsed.activities,
            execution: receipt,
            failure,
          },
          outcome !== "completed",
        );
      }

      // Legacy fallback for installed CLI < 0.176.0-alpha.1 (new tasks only).
      const messageId = randomUUID();
      const execution = await host.invoke(
        context,
        "cloud.submit",
        ["submit", configId, messageId, params.prompt],
        signal,
        undefined,
        undefined,
        callId,
      );
      if (receiptSucceeded(execution)) {
        try {
          const task = JSON.parse(execution.stdout.trim().split("\n").at(-1)!);
          if (task.messageId === messageId && typeof task.id === "string" && CLOUD_TASK_ID_RE.test(task.id)) {
            return toolResult({ outcome: "accepted", task, execution });
          }
        } catch {
          // Missing admission receipt leaves the message unconfirmed.
        }
        execution.failure = { stage: "cloud.admission", code: "ERR_CLOUD_RECEIPT", reason: "Missing Cloud admission receipt" };
        host.recordExecution(execution);
      }
      const stage = execution.failure?.stage ?? execution.stage;
      const beforeAdmission = ["cloud.prewarm", "cloud.auth", "cloud.auth.refresh", "cloud.connect", "cloud.configuration"].includes(stage);
      const outcome = beforeAdmission || execution.state === "not_started" || execution.state === "start_failed"
        ? "not_submitted"
        : "submission_unconfirmed";
      const prepared = execution.stdout.match(/^\{"preparedThreadId":"([a-zA-Z0-9_-]+)"\}$/m)?.[1];
      return toolResult({ outcome, messageId, ...(prepared ? { task: { id: prepared } } : {}), execution, failure: execution.failure }, true);
    },
  };

  return [execTool, cloudTool, cloudStatusTool];
}

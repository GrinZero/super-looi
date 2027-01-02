import type { CliReceipt, PluginFailure } from "../../../runtime/plugins/contracts.js";

export const CODEX_SKILL = `---
name: codex
description: Delegate coding tasks to Codex Cloud (preferred, supports multi-turn resume) or the App's local Codex agent, and inspect Cloud task status.
---
Use codex_cloud to start or resume a coding task in a Codex Cloud environment. Pass threadId to continue and steer the same Cloud session across turns; omit threadId to start a new Cloud thread in the selected environment.
Use codex_exec only for local App Linux tasks (such as inspecting local files or running local commands). Include the returned sessionId to continue a local session; Cloud thread IDs and local session IDs are distinct.
Use codex_cloud_status with a Cloud task/thread ID for read-only progress lookup without starting a new turn. Do not submit the same goal twice if a Cloud thread already exists; resume it instead.
Always pair multi-turn or Cloud coding tasks with manage_work_item so the user can track title, state, linked sessions (including the Codex Cloud threadId and environment), acceptance criteria, and agent activity summaries.
After submitting or pausing a Cloud task, or creating/updating a GitHub PR, quietly call manage_schedule (origin="agent_inferred", executionPolicy="check_only", unique dedupeKey) carrying exact taskId/threadId or owner/repo/pullNumber; automated checks use only github_pr_status or codex_cloud_status and update the work item.
Cloud tools use the App's Codex login. Account setup is on the Plugins page. Respect actual execution failures and include their stage and reason.
`;

export const CLOUD_TASK_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
export const APPROVAL_WAITING_RE = /waiting for approval or user input/i;
const MAX_ACTIVITIES = 24;

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-?]*[ -/]*[@-~]`, "g");

export const plainTerminalText = (text: string): string =>
  text.replace(ANSI_CSI_RE, "");

export const receiptSucceeded = (receipt: CliReceipt): boolean =>
  receipt.state === "exited" && receipt.exitCode === 0 && !receipt.failure;

export const toolResult = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
  isError,
});

export interface CodexJsonlTracker {
  feed(chunk: string): void;
  flush(): void;
  snapshot(): {
    threadId?: string;
    answer: string;
    activities: string[];
    completed: boolean;
    turnFailed?: PluginFailure;
    needsApproval: boolean;
  };
}

function summarizeCompletedItem(item: any): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const type = typeof item.type === "string" ? item.type : "";
  if (type === "command_execution" && typeof item.command === "string") {
    const code = typeof item.exit_code === "number" ? ` (exit ${item.exit_code})` : "";
    return `Command: ${item.command.trim().slice(0, 120)}${code}`;
  }
  if (type === "file_change" && Array.isArray(item.changes)) {
    const paths = item.changes
      .map((entry: any) => (typeof entry?.path === "string" ? entry.path : undefined))
      .filter(Boolean)
      .slice(0, 4);
    if (paths.length) return `Files changed: ${paths.join(", ")}`;
  }
  if (type === "mcp_tool_call" && typeof item.tool === "string") {
    return `Tool call: ${item.tool}`;
  }
  if (type === "web_search" && typeof item.query === "string") {
    return `Web search: ${item.query.slice(0, 100)}`;
  }
  if (type === "error" && typeof item.message === "string") {
    return `Error: ${item.message.slice(0, 160)}`;
  }
  return undefined;
}

/** Shared line-delimited JSON event tracker for both local `exec --json` and `exec --cloud --json`. */
export function createCodexJsonlTracker(options?: {
  stagePrefix?: string;
  initialThreadId?: string;
  onMessage?: (snapshot: { threadId?: string; answer: string }) => void;
}): CodexJsonlTracker {
  const stagePrefix = options?.stagePrefix ?? "codex.exec";
  let threadId = options?.initialThreadId;
  let answer = "";
  let buffer = "";
  let completed = false;
  let needsApproval = false;
  let turnFailed: PluginFailure | undefined;
  const activities: string[] = [];

  const pushActivity = (entry: string | undefined) => {
    if (!entry || activities.length >= MAX_ACTIVITIES) return;
    activities.push(entry);
  };

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: any;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string" && event.thread_id) {
      threadId = event.thread_id;
    }
    if (event.type === "item.completed" && event.item) {
      if (event.item.type === "agent_message" && typeof event.item.text === "string") {
        answer = event.item.text;
        options?.onMessage?.({ threadId, answer });
      } else {
        pushActivity(summarizeCompletedItem(event.item));
      }
    }
    if (event.type === "turn.failed") {
      const reason = event.error?.message ?? JSON.stringify(event.error);
      if (typeof reason === "string" && APPROVAL_WAITING_RE.test(reason)) {
        needsApproval = true;
      }
      turnFailed = {
        stage: `${stagePrefix}.turn`,
        code: event.error?.code,
        reason,
      };
    }
    if (event.type === "error" && typeof event.message === "string") {
      if (APPROVAL_WAITING_RE.test(event.message)) {
        needsApproval = true;
      }
      pushActivity(`Error: ${event.message.slice(0, 160)}`);
    }
    if (event.type === "turn.completed") {
      completed = true;
    }
  };

  return {
    feed(chunk: string) {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processLine(line);
      }
    },
    flush() {
      if (buffer.trim()) {
        processLine(buffer);
      }
      buffer = "";
    },
    snapshot() {
      return { threadId, answer, activities: [...activities], completed, turnFailed, needsApproval };
    },
  };
}

export function buildLocalExecArgs(input: {
  prompt: string;
  sessionId?: string;
  approvalMode: "ask" | "local_auto" | "yolo";
}): string[] {
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--sandbox",
    input.approvalMode === "yolo" ? "danger-full-access" : "workspace-write",
    "-c",
    'approval_policy="never"',
    "-c",
    "sandbox_workspace_write.network_access=true",
  ];
  if (input.sessionId) args.push("resume", input.sessionId);
  args.push("--", input.prompt);
  return args;
}

/**
 * Cloud execution deliberately omits local sandbox, approval_policy, and skip-git-repo flags
 * because upstream `CloudOptions::validate` rejects local execution overrides.
 */
export function buildCloudExecArgs(input: {
  prompt: string;
  environmentId?: string;
  threadId?: string;
  model?: string;
}): { stage: "cloud.exec" | "cloud.resume"; args: string[] } {
  const threadId = input.threadId?.trim();
  if (threadId) {
    return {
      stage: "cloud.resume",
      args: ["exec", "--cloud", "resume", threadId, "--json", "--", input.prompt],
    };
  }
  const args = ["exec", "--cloud"];
  if (input.environmentId?.trim()) {
    args.push("--env", input.environmentId.trim());
  }
  if (input.model?.trim()) {
    args.push("--model", input.model.trim());
  }
  args.push("--json", "--", input.prompt);
  return { stage: "cloud.exec", args };
}

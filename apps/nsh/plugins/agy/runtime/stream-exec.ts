import type { CliReceipt, PluginFailure, PluginTaskContext } from "../../../runtime/plugins/contracts.js";
import type { AgyAuthMode, AgyEffortLevel } from "../contracts.js";

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

export const AGY_SKILL = `---
name: agy
description: Delegate local workspace coding tasks or cloud Remote Agent tasks to the Google Antigravity CLI (agy) and inspect agy quota status.
---
# Antigravity (agy) Agent Integration

You can delegate coding and workspace tasks to the Google Antigravity CLI (\`agy\`) running in the App's Linux environment, or offload asynchronous tasks to cloud Remote Agents.

## Tools

1. **\`agy_exec\`**: Run a local \`agy\` task in the Linux workspace (\`prompt\`, optional \`conversationId\`, \`cwd\`, \`model\`, \`effort\`). Works with either Google OAuth or a Gemini API Key.
2. **\`agy_remote\`**: Start or continue a Google-hosted Remote Agent task via \`agy --remote-agent\` (\`prompt\`, optional \`conversationId\`, \`project\`, \`model\`, \`effort\`). Requires Google OAuth sign-in. Returns \`conversationId\` so follow-up calls resume the same remote conversation.
3. **\`agy_usage\`**: Read-only quota and status lookup via \`agy usage --json\`. Requires Google OAuth sign-in.

## Guidance

- Pass back returned \`conversationId\` for multi-turn continuity instead of repeating long context.
- If a tool reports \`outcome: "needs_approval"\`, explain the pending confirmation clearly and wait for the user's decision.
`;

export function formatNetworkFailureReason(
  error: unknown,
  fallbackReason: string,
): { readonly code?: string | number; readonly reason: string } {
  const err = error as { code?: unknown; message?: unknown; cause?: unknown } | undefined;
  const cause = err?.cause as { code?: unknown; message?: unknown } | undefined;
  const code =
    typeof err?.code === "string" || typeof err?.code === "number"
      ? err.code
      : typeof cause?.code === "string" || typeof cause?.code === "number"
        ? cause.code
        : undefined;
  const topMsg = err instanceof Error ? err.message : typeof err?.message === "string" ? err.message : "";
  const causeMsg =
    cause instanceof Error ? cause.message : typeof cause?.message === "string" ? cause.message : "";
  const parts = [topMsg.trim(), causeMsg.trim()].filter((part, idx, list) => part && list.indexOf(part) === idx);
  return {
    ...(code !== undefined ? { code } : {}),
    reason: parts.join(": ") || fallbackReason,
  };
}

export function normalizeGeminiBaseUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_GEMINI_BASE_URL;
  return trimmed;
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[a-zA-Z]`, "g");

export function plainTerminalText(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "").replace(/\r/g, "");
}

export function receiptSucceeded(receipt: CliReceipt): boolean {
  return receipt.state === "exited" && receipt.exitCode === 0;
}

export function toolResult(details: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, isError };
}

export function buildAgyLocalArgs(params: {
  readonly prompt: string;
  readonly conversationId?: string;
  readonly model?: string;
  readonly effort?: AgyEffortLevel;
  readonly approvalMode: PluginTaskContext["approvalMode"];
  readonly authMode: AgyAuthMode;
}): string[] {
  const args = ["-p", params.prompt, "--output-format", "stream-json"];
  if (params.conversationId?.trim()) {
    args.push("--conversation", params.conversationId.trim());
  }
  if (params.model?.trim()) {
    args.push("--model", params.model.trim());
  }
  if (params.effort) {
    args.push("--effort", params.effort);
  }
  if (params.approvalMode === "yolo") {
    args.push("--dangerously-skip-permissions");
  } else if (params.approvalMode === "local_auto") {
    args.push("--mode", "accept-edits");
  }
  if (params.authMode === "gemini_api_key") {
    args.push("--settings", '{"modelProvider":"gemini"}');
  }
  return args;
}

export function buildAgyRemoteArgs(params: {
  readonly prompt: string;
  readonly conversationId?: string;
  readonly project?: string;
  readonly model?: string;
  readonly effort?: AgyEffortLevel;
}): string[] {
  // Remote Agents disallow local --settings, --add-dir, --sandbox, and local edit-approval flags.
  const args = ["--remote-agent", "-p", params.prompt, "--output-format", "stream-json"];
  if (params.project?.trim()) {
    args.push("--project", params.project.trim());
  }
  if (params.conversationId?.trim()) {
    args.push("--conversation", params.conversationId.trim());
  }
  if (params.model?.trim()) {
    args.push("--model", params.model.trim());
  }
  if (params.effort) {
    args.push("--effort", params.effort);
  }
  return args;
}

export interface AgyActivityItem {
  readonly kind: "tool" | "subagent";
  readonly name: string;
  readonly state: "ACTIVE" | "DONE";
  readonly detail?: string;
}

export type AgyResultStatus = "completed" | "needs_approval" | "cancelled" | "failed";

export interface AgyTrackedSummary {
  readonly conversationId?: string;
  readonly answer: string;
  readonly resultStatus?: AgyResultStatus;
  readonly rawStatus?: string;
  readonly error?: string;
  readonly model?: string;
  readonly numTurns?: number;
  readonly durationSeconds?: number;
  readonly usage?: Record<string, unknown>;
  readonly activities: readonly AgyActivityItem[];
  readonly failure?: PluginFailure;
}

interface StreamEventPayload {
  event?: unknown;
  conversation_id?: unknown;
  init?: {
    model?: unknown;
    permission_mode?: unknown;
    cwd?: unknown;
  };
  step_update?: {
    conversation_id?: unknown;
    step_type?: unknown;
    state?: unknown;
    tool_name?: unknown;
    text_delta?: unknown;
    tool_info?: {
      name?: unknown;
      output?: unknown;
      error?: unknown;
    };
    subagent_info?: {
      name?: unknown;
      task?: unknown;
      status?: unknown;
    };
  };
  result?: {
    conversation_id?: unknown;
    status?: unknown;
    response?: unknown;
    error?: unknown;
    duration_seconds?: unknown;
    num_turns?: unknown;
    usage?: unknown;
  };
}

const MAX_ACTIVITIES = 24;

export function createAgyStreamTracker(options: {
  readonly stagePrefix: string;
  readonly initialConversationId?: string;
  readonly onMessage?: (update: { conversationId?: string; answer: string }) => void;
}) {
  let lineBuffer = "";
  let receivedAnyChunk = false;
  let parsedStructuredEvent = false;
  let conversationId = options.initialConversationId?.trim() || undefined;
  let answer = "";
  let resultStatus: AgyResultStatus | undefined;
  let rawStatus: string | undefined;
  let resultError: string | undefined;
  let model: string | undefined;
  let numTurns: number | undefined;
  let durationSeconds: number | undefined;
  let usage: Record<string, unknown> | undefined;
  const activities: AgyActivityItem[] = [];

  const pushActivity = (item: AgyActivityItem) => {
    if (activities.length >= MAX_ACTIVITIES) {
      activities.shift();
    }
    activities.push(item);
  };

  const applyLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("{")) return;
    let payload: StreamEventPayload;
    try {
      payload = JSON.parse(line) as StreamEventPayload;
    } catch {
      return;
    }

    const evtConv =
      typeof payload.conversation_id === "string"
        ? payload.conversation_id
        : typeof payload.step_update?.conversation_id === "string"
          ? payload.step_update.conversation_id
          : typeof payload.result?.conversation_id === "string"
            ? payload.result.conversation_id
            : undefined;
    if (evtConv) {
      conversationId = evtConv;
      parsedStructuredEvent = true;
    }

    if (payload.event === "init" && payload.init) {
      parsedStructuredEvent = true;
      if (typeof payload.init.model === "string" && payload.init.model) {
        model = payload.init.model;
      }
      return;
    }

    if (payload.event === "step_update" && payload.step_update) {
      parsedStructuredEvent = true;
      const update = payload.step_update;
      const itemState = update.state === "ACTIVE" ? "ACTIVE" : "DONE";
      if (update.step_type === "agent_response" && typeof update.text_delta === "string" && update.text_delta) {
        answer += update.text_delta;
        options.onMessage?.({ conversationId, answer });
      }
      if (update.step_type === "tool") {
        const name =
          typeof update.tool_name === "string" && update.tool_name
            ? update.tool_name
            : typeof update.tool_info?.name === "string"
              ? update.tool_info.name
              : "tool";
        const err = typeof update.tool_info?.error === "string" ? update.tool_info.error : undefined;
        pushActivity({ kind: "tool", name, state: itemState, ...(err ? { detail: err } : {}) });
      }
      if (update.subagent_info) {
        const subName =
          typeof update.subagent_info.name === "string" && update.subagent_info.name
            ? update.subagent_info.name
            : "subagent";
        const detail =
          typeof update.subagent_info.status === "string"
            ? update.subagent_info.status
            : typeof update.subagent_info.task === "string"
              ? update.subagent_info.task
              : undefined;
        pushActivity({ kind: "subagent", name: subName, state: itemState, ...(detail ? { detail } : {}) });
      }
      return;
    }

    if (payload.event === "result" && payload.result) {
      parsedStructuredEvent = true;
      const res = payload.result;
      if (typeof res.response === "string" && res.response) {
        answer = res.response;
      }
      if (typeof res.error === "string" && res.error) {
        resultError = res.error;
      }
      if (typeof res.num_turns === "number") numTurns = res.num_turns;
      if (typeof res.duration_seconds === "number") durationSeconds = res.duration_seconds;
      if (res.usage && typeof res.usage === "object") usage = res.usage as Record<string, unknown>;

      rawStatus = typeof res.status === "string" ? res.status : undefined;
      switch (rawStatus) {
        case "SUCCESS":
          resultStatus = "completed";
          break;
        case "WAITING":
          resultStatus = "needs_approval";
          break;
        case "CANCELED":
        case "INTERRUPTED":
          resultStatus = "cancelled";
          break;
        case "ERROR":
        case "INVALID":
          resultStatus = "failed";
          break;
        default:
          if (resultError) resultStatus = "failed";
          break;
      }
    }
  };

  return {
    feed(chunk: string) {
      if (!chunk) return;
      receivedAnyChunk = true;
      lineBuffer += chunk;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) applyLine(line);
    },
    finish(fallbackStdout?: string): AgyTrackedSummary {
      if (!receivedAnyChunk && fallbackStdout?.trim()) {
        lineBuffer += fallbackStdout;
        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) applyLine(line);
      }
      if (lineBuffer.trim()) {
        applyLine(lineBuffer);
        lineBuffer = "";
      }
      const trimmedAnswer = answer.trim() || (!parsedStructuredEvent && fallbackStdout ? plainTerminalText(fallbackStdout).trim() : "");
      const failure: PluginFailure | undefined =
        resultStatus === "failed"
          ? {
              stage: `${options.stagePrefix}.result`,
              code: rawStatus || "ERR_AGY_RESULT_FAILED",
              reason: resultError || `Antigravity run ended with ${rawStatus || "ERROR"}`,
            }
          : undefined;
      return {
        ...(conversationId ? { conversationId } : {}),
        answer: trimmedAnswer,
        ...(resultStatus ? { resultStatus } : {}),
        ...(rawStatus ? { rawStatus } : {}),
        ...(resultError ? { error: resultError } : {}),
        ...(model ? { model } : {}),
        ...(numTurns !== undefined ? { numTurns } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(usage ? { usage } : {}),
        activities: [...activities],
        ...(failure ? { failure } : {}),
      };
    },
  };
}

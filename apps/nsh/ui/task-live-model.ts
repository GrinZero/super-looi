import type {
  NativeActiveTaskSummary,
  NativeShellOutput,
} from "../generated/looi-runtime.js";
import { t, translateMessage } from "../i18n";

export interface LiveShellOutputBuffer {
  readonly taskId: string;
  readonly callId: string;
  readonly command: string;
  readonly text: string;
  readonly status: string;
}

const MAX_TRACKED_SHELL_TASKS = 16;
const MAX_SHELL_TAIL_BYTES = 16 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isTaskActiveState(state?: string): boolean {
  return (
    state === "queued" ||
    state === "running" ||
    state === "awaiting_approval" ||
    state === "awaiting_input" ||
    state === "cancelling"
  );
}

export function isTaskWaitingUser(state?: string): boolean {
  return state === "awaiting_approval" || state === "awaiting_input";
}

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return decoder.decode(bytes.subarray(start));
}

/** Keeps one bounded live terminal buffer per taskId so concurrent tasks never overwrite each other. */
export function appendTaskShellOutput(
  current: Readonly<Record<string, LiveShellOutputBuffer>>,
  event: NativeShellOutput,
): Record<string, LiveShellOutputBuffer> {
  const previous = current[event.taskId];
  const base: LiveShellOutputBuffer =
    previous && previous.callId === event.callId
      ? previous
      : {
          taskId: event.taskId,
          callId: event.callId,
          command: event.command,
          text: "",
          status: "",
        };
  const updated: LiveShellOutputBuffer = {
    ...base,
    ...(event.stream === "status"
      ? { status: event.chunk }
      : {
          text: utf8Tail(base.text + event.chunk, MAX_SHELL_TAIL_BYTES),
          status: "",
        }),
  };
  const next: Record<string, LiveShellOutputBuffer> = {};
  const entries = Object.entries(current).filter(([id]) => id !== event.taskId);
  const trimmed =
    entries.length >= MAX_TRACKED_SHELL_TASKS
      ? entries.slice(entries.length - (MAX_TRACKED_SHELL_TASKS - 1))
      : entries;
  for (const [id, buf] of trimmed) next[id] = buf;
  next[event.taskId] = updated;
  return next;
}

/** Formats wall-clock elapsed duration for tabular-nums display (e.g. 00:42, 12:08, 1:05:19). */
export function formatElapsedDuration(createdAtIso: string, nowMs: number): string {
  const startedMs = Date.parse(createdAtIso);
  if (!Number.isFinite(startedMs)) return "00:00";
  const totalSec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Prioritizes tasks awaiting user action so they surface immediately on the live pill. */
export function selectPrimaryActiveTask(
  tasks: readonly NativeActiveTaskSummary[],
): NativeActiveTaskSummary | undefined {
  if (tasks.length === 0) return undefined;
  return tasks.find((item) => isTaskWaitingUser(item.state)) ?? tasks[0];
}

export function formatLiveStepSummary(
  step?: { readonly phase?: string; readonly toolName?: string; readonly summary?: string },
  fallbackState?: string,
): string {
  if (step?.summary) {
    const translated = translateMessage(step.summary).trim();
    if (translated) return translated;
  }
  if (step?.toolName) return step.toolName;
  if (fallbackState === "awaiting_approval") return t("awaitingApproval");
  if (fallbackState === "awaiting_input") return t("awaitingYourAnswer");
  if (fallbackState === "cancelling") return t("stopping");
  if (fallbackState === "queued") return t("queued");
  return t("running");
}

export function taskLaneBadgeLabel(lane?: string): string | undefined {
  if (lane === "voice") return t("taskLaneVoice");
  if (lane === "plugin") return t("taskLanePlugin");
  if (lane === "schedule") return t("taskLaneSchedule");
  return undefined;
}

/** Structural equality check so idle or observation-only ticks never churn UI signals. */
export function areActiveTasksEqual(
  prev: readonly NativeActiveTaskSummary[],
  next: readonly NativeActiveTaskSummary[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.state !== b.state ||
      a.updatedAt !== b.updatedAt ||
      a.stepCount !== b.stepCount ||
      a.latestStep?.summary !== b.latestStep?.summary ||
      a.latestStep?.phase !== b.latestStep?.phase ||
      a.latestStep?.step !== b.latestStep?.step
    ) {
      return false;
    }
  }
  return true;
}

import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { utf8Tail } from "../agent/shell-output.js";
import {
  DEFAULT_PRECHECK_TIMEOUT_SECONDS,
  RULE_STATE_FILENAME,
  normalizePrecheckConfig,
  resolvePrecheckEntryPath,
  resolvePrecheckRuntime,
} from "./manifest-store.js";
import type { LangfuseTracer, TraceContext } from "../telemetry/langfuse.js";
import { injectShellTraceEnv, recordShellTimings, type ShellPhaseTimings } from "../telemetry/shell-trace.js";
import type {
  ScheduleFailure,
  SchedulePrecheck,
  SchedulePrecheckRunMeta,
  SchedulePrecheckRuntime,
  ScheduleRunTriggerReason,
} from "./types.js";

const PRECHECK_STDOUT_TAIL_BYTES = 64 * 1024;
const PRECHECK_STDERR_TAIL_BYTES = 8 * 1024;
const PRECHECK_SUMMARY_MAX_CHARS = 400;
const PRECHECK_CONTEXT_MAX_BYTES = 8 * 1024;

export interface SchedulePrecheckCommandResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: { code?: string | number; message: string };
  shellTimings?: ShellPhaseTimings;
}

export type SchedulePrecheckRunner = (input: {
  runtime: SchedulePrecheckRuntime;
  entryPath: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<SchedulePrecheckCommandResult>;

export type SchedulePrecheckResult =
  | {
      outcome: "matched";
      entry: string;
      runtime: SchedulePrecheckRuntime;
      durationMs: number;
      summary?: string;
      context?: unknown;
    }
  | {
      outcome: "unmatched";
      entry: string;
      runtime: SchedulePrecheckRuntime;
      durationMs: number;
      summary?: string;
    }
  | {
      outcome: "error";
      entry: string;
      runtime: SchedulePrecheckRuntime;
      durationMs: number;
      error: ScheduleFailure;
    };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function truncatePrecheckSummary(text: string): string | undefined {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length <= PRECHECK_SUMMARY_MAX_CHARS
    ? cleaned
    : `${cleaned.slice(0, PRECHECK_SUMMARY_MAX_CHARS - 1)}…`;
}

function boundPrecheckContext(value: unknown): unknown {
  if (value === undefined) return undefined;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return undefined;
  if (Buffer.byteLength(serialized, "utf8") <= PRECHECK_CONTEXT_MAX_BYTES) {
    return value;
  }
  return `${utf8Tail(serialized, PRECHECK_CONTEXT_MAX_BYTES)}… [truncated; see rule directory files for full payload]`;
}

/** Default precheck runner executing `python3` or `/bin/sh` with bounded stdout/stderr and timeout. */
export const defaultPrecheckRunner: SchedulePrecheckRunner = async (input) => {
  const file = input.runtime === "python3" ? "python3" : "/bin/sh";
  // NSH child_process requires `-c` when spawning `/bin/sh`; wrapping `/bin/sh <script>` works identically on Node and NSH.
  const args =
    input.runtime === "python3"
      ? [input.entryPath]
      : ["-c", `/bin/sh ${shellQuote(input.entryPath)}`];

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let desktopTimeout: ReturnType<typeof setTimeout> | undefined;
    let stdout = "";
    let stderr = "";
    const decoders = {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        cwd: input.cwd,
        env: { ...process.env, ...input.env },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: input.timeoutMs,
      });
    } catch (error) {
      const errObj = error as { code?: string | number; message?: string };
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: {
          ...(errObj?.code !== undefined ? { code: errObj.code } : {}),
          message: errObj?.message ?? String(error),
        },
      });
      return;
    }

    const terminate = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore if already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 250);
      killTimer.unref?.();
    };

    const onAbort = () => terminate();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) terminate();

    if (String(process.platform) !== "nsh") {
      desktopTimeout = setTimeout(() => {
        timedOut = true;
        terminate();
      }, input.timeoutMs);
      desktopTimeout.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = utf8Tail(stdout + decoders.stdout.write(chunk), PRECHECK_STDOUT_TAIL_BYTES);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = utf8Tail(stderr + decoders.stderr.write(chunk), PRECHECK_STDERR_TAIL_BYTES);
    });

    const finish = (result: SchedulePrecheckCommandResult) => {
      if (settled) return;
      settled = true;
      if (desktopTimeout) clearTimeout(desktopTimeout);
      if (killTimer) clearTimeout(killTimer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    child.once("error", (error) => {
      const errObj = error as { code?: string | number; message?: string };
      finish({
        exitCode: null,
        signal: null,
        stdout: utf8Tail(stdout + decoders.stdout.end(), PRECHECK_STDOUT_TAIL_BYTES),
        stderr: utf8Tail(stderr + decoders.stderr.end(), PRECHECK_STDERR_TAIL_BYTES),
        timedOut,
        spawnError: {
          ...(errObj?.code !== undefined ? { code: errObj.code } : {}),
          message: errObj?.message ?? String(error),
        },
      });
    });

    child.once("close", (code, signal) => {
      const childState = child as unknown as { timedOut?: boolean; shellTimings?: ShellPhaseTimings };
      finish({
        exitCode: code,
        signal: signal ? String(signal) : null,
        stdout: utf8Tail(stdout + decoders.stdout.end(), PRECHECK_STDOUT_TAIL_BYTES),
        stderr: utf8Tail(stderr + decoders.stderr.end(), PRECHECK_STDERR_TAIL_BYTES),
        timedOut: timedOut || Boolean(childState.timedOut),
        ...(childState.shellTimings ? { shellTimings: childState.shellTimings } : {}),
      });
    });
  });
};

function tryParseObjectJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fallback handled by caller
  }
  return undefined;
}

/** Parses `{ trigger, summary?, context? }` from full stdout or its final non-empty JSON line. */
export function parsePrecheckStdout(stdout: string): {
  trigger: boolean;
  summary?: string;
  context?: unknown;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Precheck stdout was empty; expected JSON object with boolean 'trigger'");
  }

  let obj = tryParseObjectJson(trimmed);
  if (!obj) {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines[i]!.trim();
      if (!candidate) continue;
      const parsed = tryParseObjectJson(candidate);
      if (parsed) {
        obj = parsed;
        break;
      }
    }
  }

  if (!obj || typeof obj.trigger !== "boolean") {
    throw new Error(
      `Invalid precheck JSON output; expected object with boolean 'trigger', got: ${utf8Tail(trimmed, 300)}`,
    );
  }

  const summary = typeof obj.summary === "string" ? truncatePrecheckSummary(obj.summary) : undefined;
  const context = boundPrecheckContext(obj.context);
  return {
    trigger: obj.trigger,
    ...(summary !== undefined ? { summary } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}

/** Executes a rule's precheck script and converts process exit/stdout into a 3-state outcome. */
export async function runSchedulePrecheck(input: {
  ruleId: string;
  title: string;
  ruleDir: string;
  precheck: SchedulePrecheck;
  triggerReason: ScheduleRunTriggerReason;
  dryRun: boolean;
  now: Date;
  lastCheckedAt?: string;
  lastTriggeredAt?: string;
  runner?: SchedulePrecheckRunner;
  redactSecrets?: (text: string) => string;
  signal?: AbortSignal;
  tracer?: LangfuseTracer;
  traceContext?: TraceContext;
}): Promise<SchedulePrecheckResult> {
  const startMs = Date.now();
  const redact = input.redactSecrets ?? ((text: string) => text);
  const span = input.tracer?.start(
    "schedule.precheck",
    "span",
    input.traceContext ?? { traceId: "", traceName: "schedule.precheck" },
    {
      "langfuse.observation.input": { ruleId: input.ruleId, title: input.title, entry: input.precheck.entry, triggerReason: input.triggerReason, dryRun: input.dryRun },
      "langfuse.observation.metadata.ruleId": input.ruleId,
      "langfuse.observation.metadata.triggerReason": input.triggerReason,
      "langfuse.observation.metadata.dryRun": input.dryRun,
    },
    startMs,
  );
  const finishError = (entry: string, runtime: SchedulePrecheckRuntime, failure: ScheduleFailure): SchedulePrecheckResult => {
    const endMs = Date.now();
    span?.end({
      "langfuse.observation.level": "ERROR",
      "langfuse.observation.status_message": failure.reason,
      "langfuse.observation.metadata.failureStage": failure.stage,
      "langfuse.observation.metadata.errorCode": failure.code,
      "langfuse.observation.output": { outcome: "error", failure },
    }, endMs);
    return { outcome: "error", entry, runtime, durationMs: Math.max(0, endMs - startMs), error: failure };
  };

  let normalized: SchedulePrecheck;
  let runtime: SchedulePrecheckRuntime;
  let entryPath: string;
  try {
    normalized = normalizePrecheckConfig(input.precheck, "schedule.precheck.validate");
    runtime = resolvePrecheckRuntime(normalized, "schedule.precheck.validate");
    entryPath = resolvePrecheckEntryPath(input.ruleDir, normalized.entry, "schedule.precheck.validate");
  } catch (error) {
    const fallbackRuntime = input.precheck.runtime ?? "python3";
    const errObj = error as { stage?: string; code?: string | number; reason?: string; message?: string };
    return finishError(input.precheck.entry, fallbackRuntime, {
      stage: errObj.stage ?? "schedule.precheck.validate",
      code: errObj.code ?? "ERR_INVALID_PRECHECK",
      reason: redact(errObj.reason ?? errObj.message ?? String(error)),
    });
  }

  try {
    const stat = statSync(entryPath);
    if (!stat.isFile()) throw new Error("Entry is not a regular file");
  } catch (error) {
    return finishError(normalized.entry, runtime, {
      stage: "schedule.precheck.missing",
      code: "ERR_PRECHECK_SCRIPT_MISSING",
      reason: redact(`Precheck script "${normalized.entry}" not found at ${entryPath}: ${error instanceof Error ? error.message : String(error)}`),
    });
  }

  const resolvedRuleDir = realpathSync(input.ruleDir);
  const resolvedEntryPath = path.resolve(resolvedRuleDir, normalized.entry);
  const timeoutMs = (normalized.timeoutSeconds ?? DEFAULT_PRECHECK_TIMEOUT_SECONDS) * 1000;
  const baseEnv: Record<string, string> = {
    LOOI_SCHEDULE_DIR: resolvedRuleDir,
    LOOI_SCHEDULE_STATE_FILE: path.join(resolvedRuleDir, RULE_STATE_FILENAME),
    LOOI_PRECHECK_META: JSON.stringify({
      ruleId: input.ruleId, title: input.title, now: input.now.toISOString(),
      triggerReason: input.triggerReason, dryRun: input.dryRun,
      lastCheckedAt: input.lastCheckedAt ?? null, lastTriggeredAt: input.lastTriggeredAt ?? null,
    }),
  };
  const env = (injectShellTraceEnv(baseEnv, input.tracer, span?.context) ?? baseEnv) as Record<string, string>;

  const runner = input.runner ?? defaultPrecheckRunner;
  const cmdResult = await runner({ runtime, entryPath: resolvedEntryPath, cwd: resolvedRuleDir, env, timeoutMs, signal: input.signal });
  const finishedAt = Date.now();
  const durationMs = Math.max(0, finishedAt - startMs);
  recordShellTimings(input.tracer, span?.context, cmdResult.shellTimings, finishedAt);

  if (cmdResult.spawnError) {
    return finishError(normalized.entry, runtime, {
      stage: "schedule.precheck.spawn",
      code: cmdResult.spawnError.code ?? "ERR_PRECHECK_SPAWN_FAILED",
      reason: redact(cmdResult.spawnError.message),
    });
  }
  if (cmdResult.timedOut) {
    const detail = (cmdResult.stderr || cmdResult.stdout).trim();
    return finishError(normalized.entry, runtime, {
      stage: "schedule.precheck.timeout",
      code: "ERR_PRECHECK_TIMEOUT",
      reason: redact(`Precheck "${normalized.entry}" timed out after ${Math.round(timeoutMs / 1000)}s${detail ? `: ${utf8Tail(detail, 500)}` : ""}`),
    });
  }
  if (cmdResult.signal !== null || cmdResult.exitCode !== 0) {
    const detail = cmdResult.stderr.trim() || cmdResult.stdout.trim() || "non-zero exit";
    return finishError(normalized.entry, runtime, {
      stage: "schedule.precheck.exec",
      code: cmdResult.signal ?? cmdResult.exitCode ?? "ERR_PRECHECK_FAILED",
      reason: redact(utf8Tail(detail, 1200)),
    });
  }

  try {
    const parsed = parsePrecheckStdout(cmdResult.stdout);
    const outcome = parsed.trigger ? "matched" : "unmatched";
    span?.end({
      "langfuse.observation.metadata.outcome": outcome,
      "langfuse.observation.metadata.durationMs": durationMs,
      "langfuse.observation.output": { outcome, ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}) },
    }, finishedAt);
    if (parsed.trigger) {
      return {
        outcome: "matched", entry: normalized.entry, runtime, durationMs,
        ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
        ...(parsed.context !== undefined ? { context: parsed.context } : {}),
      };
    }
    return { outcome: "unmatched", entry: normalized.entry, runtime, durationMs, ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}) };
  } catch (error) {
    return finishError(normalized.entry, runtime, {
      stage: "schedule.precheck.parse",
      code: "ERR_PRECHECK_INVALID_OUTPUT",
      reason: redact(error instanceof Error ? error.message : String(error)),
    });
  }
}

/** Formats matched precheck evidence to prepend to the woken Agent prompt. */
export function buildPrecheckPromptSection(
  ruleDir: string,
  meta: SchedulePrecheckRunMeta,
): string {
  const lines = [
    "[Precheck Matched]",
    `Rule directory: ${ruleDir}`,
    `Entry: ${meta.entry} (${meta.runtime}, ${meta.durationMs}ms)`,
  ];
  if (meta.summary) lines.push(`Summary: ${meta.summary}`);
  if (meta.context !== undefined) {
    lines.push(`Context: ${JSON.stringify(meta.context)}`);
  }
  return lines.join("\n");
}

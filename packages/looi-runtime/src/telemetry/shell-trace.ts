import type { LangfuseTracer, TraceContext } from "./langfuse.js";

export interface ShellPhaseTimings {
  engine: "proot" | "ish" | "sandbox";
  installMs?: number;
  bootMs?: number;
  execMs: number;
  cleanupMs?: number;
}

/**
 * Injects W3C `TRACEPARENT` (and `TRACESTATE` if present) into a child-process
 * environment copy without mutating the caller's map.
 */
export function injectShellTraceEnv(
  env: Record<string, string | undefined> | undefined,
  tracer: LangfuseTracer | undefined,
  traceContext: TraceContext | undefined,
): Record<string, string | undefined> | undefined {
  if (!tracer?.enabled || !traceContext) return env;
  const carrier = tracer.injectTraceContext(traceContext);
  if (!carrier.traceparent) return env;
  return {
    ...env,
    TRACEPARENT: carrier.traceparent,
    ...(carrier.tracestate ? { TRACESTATE: carrier.tracestate } : {}),
  };
}

/**
 * Records sequential non-overlapping Linux guest / sandbox shell sub-spans
 * reconstructed backwards from the child completion timestamp.
 */
export function recordShellTimings(
  tracer: LangfuseTracer | undefined,
  parent: TraceContext | undefined,
  timings: ShellPhaseTimings | undefined,
  finishedAtMs: number,
): void {
  if (!tracer?.enabled || !parent || !timings) return;

  const phases: Array<{ name: string; ms: number }> = [];
  if (typeof timings.installMs === "number" && timings.installMs > 0) {
    phases.push({ name: "linux_shell.install", ms: timings.installMs });
  }
  if (typeof timings.bootMs === "number" && timings.bootMs > 0) {
    phases.push({ name: "linux_shell.boot", ms: timings.bootMs });
  }
  if (typeof timings.execMs === "number" && timings.execMs >= 0) {
    phases.push({ name: "linux_shell.exec", ms: timings.execMs });
  }
  if (typeof timings.cleanupMs === "number" && timings.cleanupMs > 0) {
    phases.push({ name: "linux_shell.cleanup", ms: timings.cleanupMs });
  }
  if (phases.length === 0) return;

  const totalMs = phases.reduce((acc, item) => acc + item.ms, 0);
  let cursor = finishedAtMs - totalMs;
  for (const phase of phases) {
    const startTimeMs = cursor;
    const endTimeMs = cursor + phase.ms;
    cursor = endTimeMs;
    tracer.recordSpan({
      name: phase.name,
      type: "span",
      parent,
      startTimeMs,
      endTimeMs,
      attributes: {
        "linux_shell.engine": timings.engine,
        "langfuse.observation.metadata.engine": timings.engine,
        "langfuse.observation.metadata.durationMs": phase.ms,
      },
    });
  }
}

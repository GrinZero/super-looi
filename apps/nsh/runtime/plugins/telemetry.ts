import {
  NOOP_TRACER,
  coerceTraceContext,
  type LangfuseTracer,
  type ObservationAttributes,
  type ShellPhaseTimings,
  type TraceContext,
} from "@super-looi/runtime/telemetry";
import type {
  PluginSpanHandle,
  PluginSpanOptions,
  PluginSubSpanInput,
  PluginTelemetryCapability,
  PluginTraceContext,
} from "./telemetry-contracts.js";

/** Converts an internal host `TraceContext` into the plugin-facing `PluginTraceContext`. */
export function toPluginTraceContext(
  ctx: TraceContext | undefined,
): PluginTraceContext | undefined {
  if (!ctx?.traceId) return undefined;
  return {
    traceId: ctx.traceId,
    spanId: ctx.parentSpanId ?? "",
    ...(ctx.traceName ? { traceName: ctx.traceName } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
  };
}

function formatErrorAttributes(error: unknown, explicitMessage?: string): ObservationAttributes {
  const errObj =
    error && typeof error === "object"
      ? (error as { message?: unknown; code?: unknown; stage?: unknown })
      : undefined;
  const message =
    explicitMessage ??
    (error instanceof Error
      ? error.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : String(error));
  const attrs: ObservationAttributes = {
    "langfuse.observation.level": "ERROR",
    "langfuse.observation.status_message": message,
  };
  if (typeof errObj?.stage === "string" && errObj.stage) {
    attrs["langfuse.observation.metadata.failureStage"] = errObj.stage;
  }
  if (typeof errObj?.code === "string" || typeof errObj?.code === "number") {
    attrs["langfuse.observation.metadata.errorCode"] = String(errObj.code);
  }
  return attrs;
}

function mapSpanType(
  type: PluginSpanOptions["type"] | PluginSubSpanInput["type"],
): "span" | "tool" | "generation" {
  if (type === "tool" || type === "generation") return type;
  return "span";
}

function mergeMetadata(
  attrs: ObservationAttributes,
  metadata: Record<string, unknown> | undefined,
): void {
  if (!metadata) return;
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== undefined) {
      attrs[`langfuse.observation.metadata.${key}`] = value as never;
    }
  }
}

export interface CreatePluginTelemetryOptions {
  readonly pluginId: string;
  readonly tracer?: LangfuseTracer;
  readonly activeTraceContext?: () => TraceContext | undefined;
}

/** Creates a plugin-scoped telemetry capability delegating into the host's OTel JS v3 pipeline. */
export function createPluginTelemetryCapability(
  options: CreatePluginTelemetryOptions,
): PluginTelemetryCapability {
  const tracer = options.tracer ?? NOOP_TRACER;
  const { pluginId, activeTraceContext } = options;

  const basePluginAttributes = (kind?: string): ObservationAttributes => ({
    "looi.plugin.id": pluginId,
    "langfuse.observation.metadata.pluginId": pluginId,
    ...(kind === "event" ? { "langfuse.observation.metadata.kind": "event" } : {}),
  });

  const currentTraceContext = (): PluginTraceContext | undefined =>
    toPluginTraceContext(activeTraceContext?.());

  const startSpan = (name: string, spanOptions?: PluginSpanOptions): PluginSpanHandle => {
    const parent =
      coerceTraceContext(spanOptions?.parent, name) ??
      activeTraceContext?.() ??
      { traceId: "", traceName: name };
    const startAttrs: ObservationAttributes = {
      ...basePluginAttributes(spanOptions?.type),
      ...(spanOptions?.input !== undefined ? { "langfuse.observation.input": spanOptions.input as never } : {}),
    };
    mergeMetadata(startAttrs, spanOptions?.metadata);

    const obs = tracer.start(
      name,
      mapSpanType(spanOptions?.type),
      parent,
      startAttrs,
      spanOptions?.startTimeMs,
    );
    const pendingAttrs: ObservationAttributes = {};
    let ended = false;

    const context: PluginTraceContext = {
      traceId: obs.context.traceId,
      spanId: obs.spanId,
      traceName: obs.context.traceName,
      ...(obs.context.sessionId ? { sessionId: obs.context.sessionId } : {}),
    };

    return {
      context,
      setAttribute(key, value) {
        if (!ended && value !== undefined) {
          pendingAttrs[key] = value as never;
        }
      },
      end(result) {
        if (ended) return;
        ended = true;
        const endAttrs: ObservationAttributes = { ...pendingAttrs };
        if (result?.output !== undefined) {
          endAttrs["langfuse.observation.output"] = result.output as never;
        }
        if (result?.level) {
          endAttrs["langfuse.observation.level"] = result.level;
        }
        if (result?.statusMessage) {
          endAttrs["langfuse.observation.status_message"] = result.statusMessage;
        }
        if (result?.error !== undefined) {
          Object.assign(endAttrs, formatErrorAttributes(result.error, result.statusMessage));
        }
        mergeMetadata(endAttrs, result?.metadata);
        obs.end(endAttrs, result?.endTimeMs);
      },
    };
  };

  return {
    enabled: tracer.enabled,
    currentTraceContext,
    startSpan,
    async withSpan<T>(
      name: string,
      spanOptions: PluginSpanOptions | undefined,
      fn: (span: PluginSpanHandle) => Promise<T> | T,
    ): Promise<T> {
      const span = startSpan(name, spanOptions);
      try {
        const result = await fn(span);
        span.end();
        return result;
      } catch (error) {
        span.end({ error });
        throw error;
      }
    },
    injectHeaders(
      carrier?: Record<string, string>,
      context?: PluginTraceContext,
    ): Record<string, string> {
      const target =
        coerceTraceContext(context, `plugin.${pluginId}`) ??
        activeTraceContext?.();
      return tracer.injectTraceContext(target, carrier);
    },
    recordSubSpan(input: PluginSubSpanInput): void {
      const parent =
        coerceTraceContext(input.parent, input.name) ??
        activeTraceContext?.();
      const attrs: ObservationAttributes = {
        ...basePluginAttributes(input.type),
        ...(input.attributes as ObservationAttributes | undefined),
      };
      if (input.error !== undefined || input.statusMessage) {
        Object.assign(attrs, formatErrorAttributes(input.error ?? input.statusMessage, input.statusMessage));
      }
      tracer.recordSpan({
        name: input.name,
        type: mapSpanType(input.type),
        parent,
        startTimeMs: input.startTimeMs,
        endTimeMs: input.endTimeMs,
        attributes: attrs,
        ...(input.error !== undefined || input.statusMessage
          ? {
              error: {
                message:
                  input.statusMessage ??
                  (input.error instanceof Error ? input.error.message : String(input.error)),
              },
            }
          : {}),
      });
    },
  };
}

/** Shared no-op capability for unit tests constructing bare mock `PluginContext` values. */
export const NOOP_PLUGIN_TELEMETRY: PluginTelemetryCapability =
  createPluginTelemetryCapability({ pluginId: "noop", tracer: NOOP_TRACER });

/** Emits standard `linux_shell.*` sub-spans onto a plugin span without duplicating phase timing math. */
export function recordPluginShellTimings(
  telemetry: PluginTelemetryCapability | undefined,
  parent: PluginTraceContext | undefined,
  timings: ShellPhaseTimings | undefined,
  finishedAtMs: number,
): void {
  if (!telemetry?.enabled || !parent || !timings) return;
  const phases: Array<{ name: string; ms: number }> = [];
  if (typeof timings.installMs === "number" && timings.installMs > 0) phases.push({ name: "linux_shell.install", ms: timings.installMs });
  if (typeof timings.bootMs === "number" && timings.bootMs > 0) phases.push({ name: "linux_shell.boot", ms: timings.bootMs });
  if (typeof timings.execMs === "number" && timings.execMs >= 0) phases.push({ name: "linux_shell.exec", ms: timings.execMs });
  if (typeof timings.cleanupMs === "number" && timings.cleanupMs > 0) phases.push({ name: "linux_shell.cleanup", ms: timings.cleanupMs });
  if (phases.length === 0) return;

  const totalMs = phases.reduce((sum, item) => sum + item.ms, 0);
  let cursor = finishedAtMs - totalMs;
  for (const phase of phases) {
    telemetry.recordSubSpan({
      name: phase.name,
      type: "span",
      parent,
      startTimeMs: cursor,
      endTimeMs: cursor + phase.ms,
      attributes: {
        "linux_shell.engine": timings.engine,
        "langfuse.observation.metadata.engine": timings.engine,
        "langfuse.observation.metadata.durationMs": phase.ms,
      },
    });
    cursor += phase.ms;
  }
}

import {
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  propagation,
  trace,
  type Context,
  type TextMapGetter,
  type TextMapSetter,
  type Tracer as OtelTracer,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  TracerProvider,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { LocalObservationSpanProcessor, hrTimeToMs } from "./local-processor.js";
import { createLangfuseOtlpExporter } from "./otel-exporter.js";
import type { ObservationAttributes, TraceObservation } from "./observation.js";
export type { ObservationAttributes, TraceObservation } from "./observation.js";

export interface TraceContext {
  traceId: string;
  parentSpanId?: string;
  traceName: string;
  sessionId?: string;
}

export type TraceContextLike =
  | TraceContext
  | {
      readonly traceId: string;
      readonly spanId?: string;
      readonly parentSpanId?: string;
      readonly traceName?: string;
      readonly sessionId?: string;
    };

/** Converts either a host `TraceContext` or a plugin `{ traceId, spanId }` reference into a `TraceContext`. */
export function coerceTraceContext(
  input: TraceContextLike | undefined,
  fallbackTraceName = "looi",
): TraceContext | undefined {
  if (!input?.traceId) return undefined;
  const spanId = "spanId" in input && typeof input.spanId === "string" && input.spanId ? input.spanId : undefined;
  return {
    traceId: input.traceId,
    ...(spanId ?? input.parentSpanId ? { parentSpanId: spanId ?? input.parentSpanId } : {}),
    traceName: input.traceName || fallbackTraceName,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  };
}

export interface Observation {
  readonly context: TraceContext;
  readonly spanId: string;
  end(attributes?: ObservationAttributes, endTimeMs?: number): void;
}

export interface RecordedSpanInput {
  name: string;
  type?: "span" | "agent" | "generation" | "tool";
  parent?: TraceContext;
  startTimeMs: number;
  endTimeMs: number;
  attributes?: ObservationAttributes;
  error?: { message?: string };
}

export interface LangfuseTracer {
  readonly enabled: boolean;
  readonly provider?: TracerProvider;
  getTracer(name: string, version?: string): OtelTracer;
  start(
    name: string,
    type: "span" | "agent" | "generation" | "tool",
    context?: TraceContext,
    attributes?: ObservationAttributes,
    startTimeMs?: number,
  ): Observation;
  recordSpan(input: RecordedSpanInput): void;
  injectTraceContext(
    traceContext?: TraceContext,
    carrier?: Record<string, string>,
  ): Record<string, string>;
  extractTraceContext(
    carrier: Record<string, string | undefined>,
    defaults?: { traceName?: string; sessionId?: string },
  ): TraceContext | undefined;
  registerSecret(value: string): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

const VALID_TRACE_ID = /^[0-9a-f]{32}$/i;
const ZERO_TRACE_ID = /^0{32}$/;
const VALID_SPAN_ID = /^[0-9a-f]{16}$/i;
const ZERO_SPAN_ID = /^0{16}$/;
const w3cPropagator = new W3CTraceContextPropagator();

const recordGetter: TextMapGetter<Record<string, string | undefined>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => carrier[key] ?? carrier[key.toLowerCase()] ?? carrier[key.toUpperCase()],
};

const recordSetter: TextMapSetter<Record<string, string>> = {
  set: (carrier, key, value) => {
    carrier[key] = value;
  },
};

function isValidTraceId(value: string | undefined): value is string {
  return Boolean(value && VALID_TRACE_ID.test(value) && !ZERO_TRACE_ID.test(value));
}

function isValidSpanId(value: string | undefined): value is string {
  return Boolean(value && VALID_SPAN_ID.test(value) && !ZERO_SPAN_ID.test(value));
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId.toLowerCase()}-${spanId.toLowerCase()}-${sampled ? "01" : "00"}`;
}

export function parseTraceparent(
  header: string | undefined,
): { traceId: string; spanId: string; traceFlags: number } | undefined {
  if (!header) return undefined;
  const ctx = w3cPropagator.extract(ROOT_CONTEXT, { traceparent: header.trim() }, recordGetter);
  const sc = trace.getSpanContext(ctx);
  if (!sc || !isValidTraceId(sc.traceId) || !isValidSpanId(sc.spanId)) return undefined;
  return { traceId: sc.traceId, spanId: sc.spanId, traceFlags: sc.traceFlags };
}

function sanitizeAnyValue(value: unknown, visited: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
      return Number.isNaN(value) ? String(value) : value;
    case "bigint":
      return value.toString();
    case "symbol":
    case "function":
      return String(value);
    case "object":
      break;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (value instanceof Uint8Array) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack } : {}),
    };
  }
  if (visited.has(value)) return "[Circular]";
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : sanitizeAnyValue(item, visited)));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) {
        out[key] = sanitizeAnyValue(item, visited);
      }
    }
    return out;
  } finally {
    visited.delete(value);
  }
}

interface TraceMetaEntry {
  traceName?: string;
  sessionId?: string;
  experimentAttrs?: Record<string, string>;
}

const EXPERIMENT_PROPAGATION_KEYS = [
  "langfuse.experiment.id",
  "langfuse.experiment.name",
  "langfuse.experiment.description",
  "langfuse.experiment.dataset.id",
  "langfuse.experiment.item.id",
  "langfuse.experiment.item.root_observation_id",
] as const;

function toOtelParentContext(
  parent: TraceContext | undefined,
  traceMetaById: Map<string, TraceMetaEntry>,
): Context {
  if (parent && isValidTraceId(parent.traceId)) {
    const existing = traceMetaById.get(parent.traceId);
    traceMetaById.set(parent.traceId, {
      ...existing,
      traceName: existing?.traceName || parent.traceName || undefined,
      sessionId: existing?.sessionId || parent.sessionId || undefined,
    });
  }
  if (parent && isValidTraceId(parent.traceId) && isValidSpanId(parent.parentSpanId)) {
    return trace.setSpanContext(ROOT_CONTEXT, {
      traceId: parent.traceId.toLowerCase(),
      spanId: parent.parentSpanId.toLowerCase(),
      traceFlags: TraceFlags.SAMPLED,
      isRemote: false,
    });
  }
  return ROOT_CONTEXT;
}

class TraceMetaPropagatorProcessor implements SpanProcessor {
  constructor(private readonly metaByTraceId: Map<string, TraceMetaEntry>) {}

  onStart(span: import("@opentelemetry/sdk-trace").Span): void {
    const sc = span.spanContext();
    const traceId = sc.traceId;
    const attrs = span.attributes as Record<string, unknown>;
    const existing = this.metaByTraceId.get(traceId);
    const traceName =
      (typeof attrs["langfuse.trace.name"] === "string" && attrs["langfuse.trace.name"]) ||
      existing?.traceName ||
      span.name;
    const sessionId =
      (typeof attrs["session.id"] === "string" && attrs["session.id"]) ||
      (typeof attrs["langfuse.session.id"] === "string" && attrs["langfuse.session.id"]) ||
      existing?.sessionId;

    const mergedExperiment: Record<string, string> = { ...(existing?.experimentAttrs ?? {}) };
    for (const key of EXPERIMENT_PROPAGATION_KEYS) {
      const val = attrs[key];
      if (typeof val === "string" && val.length > 0) {
        mergedExperiment[key] = val;
      }
    }
    if (
      mergedExperiment["langfuse.experiment.item.id"] &&
      !mergedExperiment["langfuse.experiment.item.root_observation_id"]
    ) {
      mergedExperiment["langfuse.experiment.item.root_observation_id"] = sc.spanId;
    }
    const hasExperiment = Object.keys(mergedExperiment).length > 0;

    this.metaByTraceId.set(traceId, {
      traceName,
      ...(sessionId ? { sessionId } : {}),
      ...(hasExperiment ? { experimentAttrs: mergedExperiment } : {}),
    });
    if (this.metaByTraceId.size > 1024) {
      const firstKey = this.metaByTraceId.keys().next().value;
      if (firstKey) this.metaByTraceId.delete(firstKey);
    }
    if (attrs["langfuse.trace.name"] === undefined) {
      span.setAttribute("langfuse.trace.name", traceName);
    }
    if (sessionId && attrs["session.id"] === undefined) {
      span.setAttribute("session.id", sessionId);
    }
    if (sessionId && attrs["langfuse.session.id"] === undefined) {
      span.setAttribute("langfuse.session.id", sessionId);
    }
    if (hasExperiment) {
      for (const [key, val] of Object.entries(mergedExperiment)) {
        if (attrs[key] === undefined) {
          span.setAttribute(key, val);
        }
      }
    }
    if (attrs["langfuse.observation.type"] === undefined) {
      span.setAttribute("langfuse.observation.type", "span");
    }
  }

  onEnd(): void {}
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> {
    this.metaByTraceId.clear();
    return Promise.resolve();
  }
}

const noopObservation: Observation = {
  context: { traceId: "", traceName: "" },
  spanId: "",
  end() {},
};

export const NOOP_TRACER: LangfuseTracer = {
  enabled: false,
  getTracer: (name, version) => trace.getTracer(name, version),
  start: () => noopObservation,
  recordSpan: () => {},
  injectTraceContext: (_ctx, carrier = {}) => carrier,
  extractTraceContext: () => undefined,
  registerSecret: () => {},
  flush: async () => {},
  shutdown: async () => {},
};

export function createLangfuseTracer(config?: {
  baseUrl?: string;
  publicKey?: string;
  secretKey?: string;
  fetch?: typeof fetch;
  flushIntervalMs?: number;
  serviceName?: string;
  registerGlobal?: boolean;
  onObservation?: (observation: TraceObservation) => void;
}): LangfuseTracer {
  const remote = Boolean(config?.baseUrl && config.publicKey && config.secretKey);
  if (!remote && !config?.onObservation) return NOOP_TRACER;

  const secrets = new Set<string>(config?.secretKey ? [config.secretKey] : []);
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") {
      let result = value;
      for (const secret of secrets) {
        if (secret.length >= 4) result = result.replaceAll(secret, "[redacted]");
      }
      return result;
    }
    if (value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, scrub(item)]),
      );
    }
    return value;
  };

  const sanitizeAttributes = (values: ObservationAttributes): ObservationAttributes => {
    const clean = sanitizeAnyValue(values, new WeakSet()) as ObservationAttributes;
    return scrub(clean) as ObservationAttributes;
  };

  const traceMetaById = new Map<string, TraceMetaEntry>();
  const spanProcessors: SpanProcessor[] = [new TraceMetaPropagatorProcessor(traceMetaById)];
  if (config?.onObservation) {
    spanProcessors.push(new LocalObservationSpanProcessor(config.onObservation, scrub));
  }
  if (remote) {
    const exporter = createLangfuseOtlpExporter({
      baseUrl: config!.baseUrl!,
      publicKey: config!.publicKey!,
      secretKey: config!.secretKey!,
      fetch: config?.fetch,
      scrub,
    });
    spanProcessors.push(
      new BatchSpanProcessor({
        exporter,
        scheduledDelayMillis: config?.flushIntervalMs ?? 5000,
        maxQueueSize: 500,
      }),
    );
  }

  const serviceName = config?.serviceName ?? "super-looi";
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    spanProcessors,
  });

  if (config?.registerGlobal) {
    trace.setGlobalTracerProvider(provider);
    propagation.setGlobalPropagator(w3cPropagator);
  }

  const rootOtelTracer = provider.getTracer(serviceName);
  let closed = false;

  const start: LangfuseTracer["start"] = (name, type, parent, initial = {}, startTimeMs) => {
    const parentCtx = toOtelParentContext(parent, traceMetaById);
    const traceName =
      parent?.traceName ||
      (parent?.traceId ? traceMetaById.get(parent.traceId)?.traceName : undefined) ||
      name;
    const sessionId =
      parent?.sessionId ||
      (parent?.traceId ? traceMetaById.get(parent.traceId)?.sessionId : undefined);
    const initialAttrs = sanitizeAttributes({
      "langfuse.observation.type": type,
      "langfuse.trace.name": traceName,
      ...(sessionId ? { "session.id": sessionId, "langfuse.session.id": sessionId } : {}),
      ...initial,
    });
    const otelSpan = rootOtelTracer.startSpan(
      name,
      {
        ...(startTimeMs !== undefined ? { startTime: startTimeMs } : {}),
        attributes: initialAttrs as import("@opentelemetry/api").Attributes,
      },
      parentCtx,
    );
    const sc = otelSpan.spanContext();
    const started = startTimeMs ?? hrTimeToMs((otelSpan as unknown as { startTime: [number, number] }).startTime);
    const context: TraceContext = {
      traceId: sc.traceId,
      parentSpanId: sc.spanId,
      traceName,
      ...(sessionId ? { sessionId } : {}),
    };
    let ended = false;
    return {
      context,
      spanId: sc.spanId,
      end(final = {}, endTimeMs) {
        if (ended) return;
        ended = true;
        const cleanFinal = sanitizeAttributes(final);
        for (const [key, value] of Object.entries(cleanFinal)) {
          if (value !== undefined) {
            otelSpan.setAttribute(key, value as import("@opentelemetry/api").AttributeValue);
          }
        }
        if (cleanFinal["langfuse.observation.level"] === "ERROR") {
          otelSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: typeof cleanFinal["langfuse.observation.status_message"] === "string"
              ? cleanFinal["langfuse.observation.status_message"]
              : undefined,
          });
        }
        const safeEnd = endTimeMs !== undefined ? Math.max(started, endTimeMs) : undefined;
        otelSpan.end(safeEnd);
      },
    };
  };

  return {
    enabled: true,
    provider,
    getTracer(name, version) {
      return provider.getTracer(name, version);
    },
    start,
    recordSpan(input) {
      const span = start(
        input.name,
        input.type ?? "span",
        input.parent,
        input.attributes,
        input.startTimeMs,
      );
      span.end(
        input.error
          ? {
              "langfuse.observation.level": "ERROR",
              ...(input.error.message
                ? { "langfuse.observation.status_message": input.error.message }
                : {}),
            }
          : {},
        Math.max(input.startTimeMs, input.endTimeMs),
      );
    },
    injectTraceContext(traceContext, carrier = {}) {
      if (!traceContext || !isValidTraceId(traceContext.traceId) || !isValidSpanId(traceContext.parentSpanId)) {
        return carrier;
      }
      const otelCtx = trace.setSpanContext(ROOT_CONTEXT, {
        traceId: traceContext.traceId.toLowerCase(),
        spanId: traceContext.parentSpanId.toLowerCase(),
        traceFlags: TraceFlags.SAMPLED,
        isRemote: false,
      });
      w3cPropagator.inject(otelCtx, carrier, recordSetter);
      return carrier;
    },
    extractTraceContext(carrier, defaults) {
      const otelCtx = w3cPropagator.extract(ROOT_CONTEXT, carrier, recordGetter);
      const sc = trace.getSpanContext(otelCtx);
      if (!sc || !isValidTraceId(sc.traceId) || !isValidSpanId(sc.spanId)) {
        return undefined;
      }
      const meta = traceMetaById.get(sc.traceId);
      const sessionId = defaults?.sessionId ?? meta?.sessionId;
      const traceName = defaults?.traceName ?? meta?.traceName ?? "external";
      return {
        traceId: sc.traceId,
        parentSpanId: sc.spanId,
        traceName,
        ...(sessionId ? { sessionId } : {}),
      };
    },
    registerSecret(value) {
      if (value.length >= 4) secrets.add(value);
    },
    async flush() {
      await provider.forceFlush();
    },
    async shutdown() {
      if (closed) return;
      closed = true;
      await provider.shutdown();
      if (config?.registerGlobal && trace.getTracerProvider() === (provider as unknown)) {
        trace.disable();
      }
    },
  };
}

export function createLangfuseTracerFromEnv(
  env: Record<string, string | undefined> = process.env,
): LangfuseTracer {
  return createLangfuseTracer({
    baseUrl: env.LANGFUSE_BASE_URL,
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
  });
}

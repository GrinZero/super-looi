import type { Context, HrTime } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import type { ObservationAttributes, TraceObservation } from "./observation.js";

const VALID_TYPES = new Set<TraceObservation["type"]>(["span", "agent", "generation", "tool"]);

export function hrTimeToMs(time: HrTime): number {
  return Math.round(time[0] * 1000 + time[1] / 1_000_000);
}

function resolveType(raw: unknown): TraceObservation["type"] {
  if (typeof raw === "string" && VALID_TYPES.has(raw as TraceObservation["type"])) {
    return raw as TraceObservation["type"];
  }
  return "span";
}

/** Projects OTel SDK span start/end lifecycle events into local `TraceObservation` snapshots. */
export class LocalObservationSpanProcessor implements SpanProcessor {
  constructor(
    private readonly onObservation: (observation: TraceObservation) => void,
    private readonly scrub: (value: unknown) => unknown,
  ) {}

  onStart(span: Span, _parentContext: Context): void {
    this.emit(span, false);
  }

  onEnd(span: ReadableSpan): void {
    this.emit(span, true);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private emit(span: Span | ReadableSpan, ended: boolean): void {
    const sc = span.spanContext();
    const rawAttributes = span.attributes as Record<string, unknown>;
    const scrubbed = this.scrub(rawAttributes) as ObservationAttributes;
    const type = resolveType(scrubbed["langfuse.observation.type"]);
    const startedAt = hrTimeToMs(span.startTime);
    const endedAt = ended ? Math.max(startedAt, hrTimeToMs(span.endTime)) : undefined;
    const parentSpanId = span.parentSpanContext?.spanId;
    const record: TraceObservation = {
      traceId: sc.traceId,
      spanId: sc.spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name: span.name,
      type,
      startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      attributes: scrubbed,
    };
    this.onObservation(structuredClone(record));
  }
}

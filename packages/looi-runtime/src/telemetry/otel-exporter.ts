import { Buffer } from "node:buffer";
import {
  ExporterMetrics,
  OTLPExporterBase,
  createOtlpNetworkExportDelegate,
  getSharedConfigurationDefaults,
  type ExportResponse,
  type IExporterTransport,
} from "@opentelemetry/otlp-exporter-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { JsonTraceSerializer, TraceExporterMetricsHelper } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import type { Attributes, AttributeValue } from "@opentelemetry/api";
import type { ExportResult } from "@opentelemetry/core";

const LANGFUSE_STRINGIFIED_KEYS = new Set([
  "langfuse.observation.input",
  "langfuse.observation.output",
  "langfuse.observation.usage_details",
  "langfuse.observation.cost_details",
  "langfuse.observation.model.parameters",
  "langfuse.experiment.metadata",
  "langfuse.experiment.item.expected_output",
  "langfuse.experiment.item.metadata",
]);

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function toLangfuseOtlpAttributes(
  raw: Attributes,
  scrub: (value: unknown) => unknown,
): Attributes {
  const scrubbed = scrub(raw) as Record<string, unknown>;
  const out: Attributes = {};
  for (const [key, value] of Object.entries(scrubbed)) {
    if (value === undefined || value === null) continue;
    if (LANGFUSE_STRINGIFIED_KEYS.has(key)) {
      out[key] = typeof value === "string" ? value : JSON.stringify(value);
      continue;
    }
    if (key === "langfuse.observation.completion_start_time") {
      out[key] = typeof value === "number" ? new Date(value).toISOString() : String(value);
      continue;
    }
    if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
      out[key] = value as AttributeValue;
      continue;
    }
    out[key] = JSON.stringify(value);
  }
  if (out["langfuse.observation.type"] === undefined) {
    out["langfuse.observation.type"] = "span";
  }
  if (typeof out["session.id"] === "string" && out["langfuse.session.id"] === undefined) {
    out["langfuse.session.id"] = out["session.id"];
  }
  return out;
}

class CustomFetchTransport implements IExporterTransport {
  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: typeof fetch,
  ) {}

  async send(data: Uint8Array, timeoutMillis: number): Promise<ExportResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMillis);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: this.headers,
        body: new TextDecoder().decode(data),
        signal: controller.signal,
      });
      if (response.ok) return { status: "success" };
      const err = new Error(`Langfuse ingestion returned ${response.status}`);
      if (RETRYABLE_HTTP_STATUS.has(response.status)) {
        return { status: "retryable", error: err };
      }
      return { status: "failure", error: err };
    } catch (error) {
      return {
        status: "retryable",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  shutdown(): void {}
}

class LangfuseNormalizingSpanExporter implements SpanExporter {
  constructor(
    private readonly inner: SpanExporter,
    private readonly scrub: (value: unknown) => unknown,
  ) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const normalized: ReadableSpan[] = spans.map((span) =>
      Object.create(span, {
        attributes: {
          value: toLangfuseOtlpAttributes(span.attributes, this.scrub),
          enumerable: true,
        },
      }) as ReadableSpan,
    );
    this.inner.export(normalized, (result) => {
      if (result.error) {
        console.error("Langfuse OTLP export failed:", result.error);
      }
      resultCallback(result);
    });
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush ? this.inner.forceFlush() : Promise.resolve();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

export function createLangfuseOtlpExporter(options: {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  fetch?: typeof fetch;
  scrub: (value: unknown) => unknown;
}): SpanExporter {
  const url = `${options.baseUrl.replace(/\/$/, "")}/api/public/otel/v1/traces`;
  const headers = {
    Authorization: `Basic ${Buffer.from(`${options.publicKey}:${options.secretKey}`).toString("base64")}`,
    "Content-Type": "application/json",
    "x-langfuse-ingestion-version": "4",
  };
  if (options.fetch) {
    const shared = getSharedConfigurationDefaults();
    const metrics = new ExporterMetrics({
      componentType: "otlp_http_json_span_exporter",
      metricsHelper: TraceExporterMetricsHelper,
      url,
      meterProvider: undefined,
      responseAttributesFromError: () => ({}),
    });
    const delegate = createOtlpNetworkExportDelegate(
      shared,
      JsonTraceSerializer,
      metrics,
      new CustomFetchTransport(url, headers, options.fetch),
    );
    return new LangfuseNormalizingSpanExporter(new OTLPExporterBase(delegate), options.scrub);
  }
  return new LangfuseNormalizingSpanExporter(
    new OTLPTraceExporter({ url, headers }),
    options.scrub,
  );
}

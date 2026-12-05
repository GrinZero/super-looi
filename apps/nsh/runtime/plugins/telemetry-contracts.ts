export interface PluginTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceName?: string;
  readonly sessionId?: string;
}

export interface PluginSpanOptions {
  readonly type?: "span" | "tool" | "event" | "generation";
  readonly parent?: PluginTraceContext;
  readonly input?: unknown;
  readonly metadata?: Record<string, unknown>;
  readonly startTimeMs?: number;
}

export interface PluginSpanEndResult {
  readonly output?: unknown;
  readonly error?: unknown;
  readonly level?: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
  readonly statusMessage?: string;
  readonly metadata?: Record<string, unknown>;
  readonly endTimeMs?: number;
}

export interface PluginSpanHandle {
  readonly context: PluginTraceContext;
  setAttribute(key: string, value: unknown): void;
  end(result?: PluginSpanEndResult): void;
}

export interface PluginSubSpanInput {
  readonly name: string;
  readonly type?: "span" | "tool" | "event" | "generation";
  readonly parent?: PluginTraceContext;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly attributes?: Record<string, unknown>;
  readonly error?: unknown;
  readonly statusMessage?: string;
}

export interface PluginTelemetryCapability {
  readonly enabled: boolean;
  currentTraceContext(): PluginTraceContext | undefined;
  startSpan(name: string, options?: PluginSpanOptions): PluginSpanHandle;
  withSpan<T>(
    name: string,
    options: PluginSpanOptions | undefined,
    fn: (span: PluginSpanHandle) => Promise<T> | T,
  ): Promise<T>;
  injectHeaders(
    carrier?: Record<string, string>,
    context?: PluginTraceContext,
  ): Record<string, string>;
  recordSubSpan(input: PluginSubSpanInput): void;
}

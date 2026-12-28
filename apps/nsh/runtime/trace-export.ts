import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  MobileTaskTraceExport,
  TraceExportMeta,
  TraceExportPluginSummary,
  TraceExportSessionTranscript,
} from "@super-looi/orca-bridge-protocol";
import { PluginKernelError, extractPluginFailure } from "./plugins/errors.js";
import type { PluginSnapshot } from "./plugins/shared-types.js";

export type {
  MobileTaskTraceExport,
  TraceExportMeta,
  TraceExportPluginSummary,
  TraceExportSessionTranscript,
};

export type TaskTraceExportBundle = MobileTaskTraceExport;

/** Safe ceiling for mobile clipboard IPC; larger bundles direct the user to workspace file export without truncating data. */
export const MAX_CLIPBOARD_TRACE_BYTES = 512 * 1024;
/** Max length for any single string field inside an exported trace bundle before head+tail truncation. */
export const MAX_TRACE_STRING_CHARS = 8_192;
const TRACE_STRING_HEAD_CHARS = 6_000;
const TRACE_STRING_TAIL_CHARS = 1_000;
const MAX_TRACE_DATA_URI_CHARS = 512;
const MIN_DEDUP_SYSTEM_PROMPT_CHARS = 256;
const MIN_DEDUP_REQUEST_FIELD_CHARS = 512;
const REDUNDANT_LLM_REQUEST_KEYS = new Set(["messages", "input", "tools", "system", "instructions"]);

export type TraceClipboardExportResult =
  | {
      readonly ok: true;
      readonly json: string;
      readonly byteLength: number;
      readonly bundle: TaskTraceExportBundle;
    }
  | {
      readonly ok: false;
      readonly stage: string;
      readonly code: string;
      readonly reason: string;
      readonly byteLength?: number;
      readonly maxBytes?: number;
    };

export type TraceWorkspaceExportResult =
  | {
      readonly ok: true;
      readonly relativePath: string;
      readonly absolutePath: string;
      readonly byteLength: number;
      readonly exportedAt: string;
      readonly observationsCount: number;
      readonly transcriptStatus: TraceExportSessionTranscript["status"];
    }
  | {
      readonly ok: false;
      readonly stage: string;
      readonly code: string;
      readonly reason: string;
    };

export interface TaskTraceExporterOptions {
  readonly history: {
    details(id: string): Record<string, unknown>;
  };
  readonly getPlugins?: () => readonly PluginSnapshot[];
  readonly sessionsDirectory?: string;
  readonly workspaceRoot?: string;
  readonly getAppMeta?: () => {
    readonly version: string;
    readonly build: number;
    readonly platform: string;
  };
  readonly isClosed: () => boolean;
  readonly redactSecrets: (text: string) => string;
  readonly now?: () => Date;
}

const SECRET_KEY_NAMES = new Set([
  "authorization", "proxy-authorization", "x-api-key", "api-key", "api_key", "apikey",
  "access_token", "accesstoken", "refresh_token", "refreshtoken", "id_token", "idtoken",
  "client_secret", "clientsecret", "secret_key", "secretkey", "private_key", "privatekey",
  "password", "passwd", "cookie", "set-cookie", "secret", "token",
]);

function redactString(raw: string, redactSecrets: (text: string) => string): string {
  const scrubbed = redactSecrets(raw);
  return scrubbed.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
}

function redactUnknown(
  value: unknown,
  redactSecrets: (text: string) => string,
  visited = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value, redactSecrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return { type: "Uint8Array", byteLength: value.byteLength };
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, redactSecrets),
      ...(value.stack ? { stack: redactString(value.stack, redactSecrets) } : {}),
    };
  }
  if (visited.has(value)) return "[Circular]";
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : redactUnknown(item, redactSecrets, visited)));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (SECRET_KEY_NAMES.has(key.toLowerCase()) && typeof item === "string" && item.length > 0) {
        out[key] = "[redacted]";
      } else {
        out[key] = redactUnknown(item, redactSecrets, visited);
      }
    }
    return out;
  } finally {
    visited.delete(value);
  }
}

function sliceHeadSafe(raw: string, count: number): string {
  if (count >= raw.length) return raw;
  const code = raw.charCodeAt(count - 1);
  return code >= 0xd800 && code <= 0xdbff ? raw.slice(0, count - 1) : raw.slice(0, count);
}

function sliceTailSafe(raw: string, count: number): string {
  if (count >= raw.length) return raw;
  const start = raw.length - count;
  const code = raw.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff ? raw.slice(start + 1) : raw.slice(start);
}

function truncateTraceString(raw: string): string {
  if (raw.length > MAX_TRACE_DATA_URI_CHARS && /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i.test(raw)) {
    const prefixEnd = Math.min(raw.length, raw.indexOf(",") + 1 + 96);
    const prefix = sliceHeadSafe(raw, prefixEnd);
    const omitted = raw.length - prefix.length;
    return `${prefix}…[truncated base64 data-uri: ${omitted} chars omitted; originalChars=${raw.length}]`;
  }
  if (raw.length <= MAX_TRACE_STRING_CHARS) return raw;
  const head = sliceHeadSafe(raw, TRACE_STRING_HEAD_CHARS);
  const tail = sliceTailSafe(raw, TRACE_STRING_TAIL_CHARS);
  const omitted = raw.length - head.length - tail.length;
  return `${head}\n…[truncated ${omitted} chars; originalChars=${raw.length}]…\n${tail}`;
}

function truncateLargeStrings(value: unknown, visited = new WeakSet<object>()): unknown {
  if (typeof value === "string") return truncateTraceString(value);
  if (!value || typeof value !== "object") return value;
  if (visited.has(value)) return value;
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => truncateLargeStrings(item, visited));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = truncateLargeStrings(v, visited);
    }
    return out;
  } finally {
    visited.delete(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function slimLlmObservations(
  observations: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const seenSystemPrompts = new Map<string, string>();
  const seenTools = new Map<string, string>();
  let prevMessageFingerprints: string[] = [];
  let prevMessagesSpanId: string | undefined;

  return observations.map((obs, idx) => {
    const attrs = obs.attributes;
    if (!isPlainObject(attrs)) return obs;

    const isLlmGen = obs.name === "llm.chat" || obs.name === "cascaded.llm" || obs.type === "generation";
    if (!isLlmGen) return obs;

    const spanId = typeof obs.spanId === "string" && obs.spanId.trim() ? obs.spanId : `obs#${idx}`;
    const rawInput = attrs["langfuse.observation.input"];
    const rawRequest = attrs["langfuse.observation.metadata.request"];
    let nextAttrs: Record<string, unknown> | undefined;

    const ensureAttrs = () => {
      if (!nextAttrs) nextAttrs = { ...attrs };
      return nextAttrs;
    };

    const hasInputObj = isPlainObject(rawInput);
    if (hasInputObj) {
      let nextInput: Record<string, unknown> | undefined;
      const ensureInput = () => {
        if (!nextInput) nextInput = { ...rawInput };
        return nextInput;
      };

      if (typeof rawInput.systemPrompt === "string" && rawInput.systemPrompt.length >= MIN_DEDUP_SYSTEM_PROMPT_CHARS) {
        const refSpan = seenSystemPrompts.get(rawInput.systemPrompt);
        if (refSpan) {
          ensureInput().systemPrompt = {
            $dedup: "same_as_previous",
            refSpanId: refSpan,
            originalChars: rawInput.systemPrompt.length,
          };
        } else {
          seenSystemPrompts.set(rawInput.systemPrompt, spanId);
        }
      }

      if (Array.isArray(rawInput.tools) && rawInput.tools.length > 0) {
        const toolsKey = JSON.stringify(rawInput.tools);
        const refSpan = seenTools.get(toolsKey);
        if (refSpan) {
          ensureInput().tools = {
            $dedup: "same_as_previous",
            refSpanId: refSpan,
            count: rawInput.tools.length,
            originalChars: toolsKey.length,
          };
        } else {
          seenTools.set(toolsKey, spanId);
        }
      }

      if (Array.isArray(rawInput.messages) && rawInput.messages.length > 0) {
        const currFingerprints = rawInput.messages.map((m) => JSON.stringify(m));
        let prefixLen = 0;
        const maxPrefix = Math.min(prevMessageFingerprints.length, currFingerprints.length);
        while (prefixLen < maxPrefix && prevMessageFingerprints[prefixLen] === currFingerprints[prefixLen]) {
          prefixLen++;
        }
        const matchedSpan = prevMessagesSpanId;
        prevMessageFingerprints = currFingerprints;
        prevMessagesSpanId = spanId;

        if (prefixLen > 0 && matchedSpan) {
          ensureInput().messages = [
            {
              $dedup: "omitted_prefix_messages",
              refSpanId: matchedSpan,
              omittedCount: prefixLen,
              totalMessages: rawInput.messages.length,
            },
            ...rawInput.messages.slice(prefixLen),
          ];
        }
      }

      if (nextInput) {
        ensureAttrs()["langfuse.observation.input"] = nextInput;
      }
    }

    if (hasInputObj && isPlainObject(rawRequest)) {
      const hasInputKey = (requestKey: string): boolean => {
        if (requestKey === "tools") return rawInput.tools !== undefined;
        if (requestKey === "system" || requestKey === "instructions") {
          return (
            rawInput.systemPrompt !== undefined ||
            rawInput.system !== undefined ||
            rawInput.instructions !== undefined
          );
        }
        if (requestKey === "messages" || requestKey === "input") {
          return rawInput.messages !== undefined || rawInput.input !== undefined;
        }
        return false;
      };
      let nextRequest: Record<string, unknown> | undefined;
      for (const [key, val] of Object.entries(rawRequest)) {
        if (!REDUNDANT_LLM_REQUEST_KEYS.has(key) || !hasInputKey(key)) continue;
        const serializedLen = typeof val === "string" ? val.length : JSON.stringify(val)?.length ?? 0;
        if (serializedLen < MIN_DEDUP_REQUEST_FIELD_CHARS) continue;
        if (!nextRequest) nextRequest = { ...rawRequest };
        nextRequest[key] = {
          $dedup: "see_observation_input",
          originalChars: serializedLen,
          ...(Array.isArray(val) ? { count: val.length } : {}),
        };
      }
      if (nextRequest) {
        ensureAttrs()["langfuse.observation.metadata.request"] = nextRequest;
      }
    }

    return nextAttrs ? { ...obs, attributes: nextAttrs } : obs;
  });
}

function formatCompactArrayBlock(items: readonly unknown[], indent: string): string {
  if (items.length === 0) return "[]";
  const inner = `${indent}  `;
  return `[\n${items.map((item) => `${inner}${JSON.stringify(item) ?? "null"}`).join(",\n")}\n${indent}]`;
}

function formatShallowObjectBlock(obj: Record<string, unknown>, indent: string): string {
  const inner = `${indent}  `;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const serialized = JSON.stringify(v);
    if (serialized === undefined) continue;
    lines.push(`${inner}${JSON.stringify(k)}: ${serialized}`);
  }
  if (lines.length === 0) return "{}";
  return `{\n${lines.join(",\n")}\n${indent}}`;
}

/**
 * Formats a trace export bundle as valid JSON with shallow top-level structure and
 * one compact line per observation / transcript entry / plugin to avoid tens of thousands
 * of whitespace-heavy pretty-printed lines while keeping diffs and previews readable.
 */
export function formatTraceBundleJson(bundle: TaskTraceExportBundle): string {
  const transcript = bundle.sessionTranscript;
  const transcriptLines: string[] = [
    `    "status": ${JSON.stringify(transcript.status)}`,
    ...(transcript.sessionId !== undefined ? [`    "sessionId": ${JSON.stringify(transcript.sessionId)}`] : []),
    ...(transcript.sourcePath !== undefined ? [`    "sourcePath": ${JSON.stringify(transcript.sourcePath)}`] : []),
    `    "entries": ${formatCompactArrayBlock(transcript.entries, "    ")}`,
    ...(transcript.parseErrors !== undefined ? [`    "parseErrors": ${JSON.stringify(transcript.parseErrors)}`] : []),
    ...(transcript.stage !== undefined ? [`    "stage": ${JSON.stringify(transcript.stage)}`] : []),
    ...(transcript.code !== undefined ? [`    "code": ${JSON.stringify(transcript.code)}`] : []),
    ...(transcript.reason !== undefined ? [`    "reason": ${JSON.stringify(transcript.reason)}`] : []),
  ];

  return [
    "{",
    `  "schemaVersion": ${JSON.stringify(bundle.schemaVersion)},`,
    `  "meta": ${JSON.stringify(bundle.meta)},`,
    `  "task": ${formatShallowObjectBlock(bundle.task, "  ")},`,
    `  "observations": ${formatCompactArrayBlock(bundle.observations, "  ")},`,
    `  "sessionTranscript": {\n${transcriptLines.join(",\n")}\n  },`,
    `  "plugins": ${formatCompactArrayBlock(bundle.plugins, "  ")}`,
    "}",
  ].join("\n");
}

function summarizePlugins(
  snapshots: readonly PluginSnapshot[],
  redactSecrets: (text: string) => string,
): TraceExportPluginSummary[] {
  return snapshots.map((snap) => ({
    id: snap.id,
    name: snap.name,
    version: snap.version,
    category: snap.category,
    builtinCore: Boolean(snap.manifest?.builtinCore),
    installed: snap.installed !== false,
    enabled: Boolean(snap.enabled),
    lifecycle: snap.lifecycle,
    ready:
      snap.installed !== false &&
      Boolean(snap.enabled) &&
      snap.lifecycle === "active" &&
      (!snap.auth || snap.auth.state === "signed_in"),
    ...(snap.auth?.state ? { authState: snap.auth.state } : {}),
    dependencies: (snap.dependencies ?? []).map((dep) => ({
      service: dep.service,
      satisfied: dep.satisfied,
      optional: dep.optional,
      ...(dep.providerPluginId ? { providerPluginId: dep.providerPluginId } : {}),
      ...(dep.reason ? { reason: redactString(dep.reason, redactSecrets) } : {}),
    })),
    ...(snap.lastError
      ? {
          lastError: {
            stage: snap.lastError.stage,
            ...(snap.lastError.code !== undefined ? { code: snap.lastError.code } : {}),
            reason: redactString(snap.lastError.reason, redactSecrets),
          },
        }
      : {}),
  }));
}

function assertNotSymlink(targetPath: string, stage: string): void {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      throw new PluginKernelError({
        stage,
        code: "ERR_SYMLINK_DENIED",
        reason: `Symbolic link is forbidden: ${targetPath}`,
      });
    }
  } catch (error) {
    if (error instanceof PluginKernelError) throw error;
    const errno = error as NodeJS.ErrnoException;
    if (errno.code !== "ENOENT") {
      throw new PluginKernelError({
        stage,
        code: String(errno.code ?? "ERR_STAT_FAILED"),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function resolveSessionId(
  task: Record<string, unknown>,
  observations: ReadonlyArray<Record<string, unknown>>,
): string | undefined {
  if (typeof task.sessionId === "string" && task.sessionId.trim()) {
    return task.sessionId.trim();
  }
  for (const obs of observations) {
    const attrs = obs.attributes as Record<string, unknown> | undefined;
    const raw = attrs?.["session.id"] ?? attrs?.["langfuse.session.id"];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  return undefined;
}

function resolveTraceId(
  task: Record<string, unknown>,
  observations: ReadonlyArray<Record<string, unknown>>,
): string | undefined {
  const trace = task.trace as { traceId?: unknown } | undefined;
  if (typeof trace?.traceId === "string" && trace.traceId.trim()) {
    return trace.traceId.trim();
  }
  const firstObs = observations[0];
  return typeof firstObs?.traceId === "string" && firstObs.traceId.trim()
    ? firstObs.traceId.trim()
    : undefined;
}

function transcriptFailure(
  status: "missing" | "unavailable",
  stage: string,
  code: string,
  reason: string,
  extra?: {
    readonly sessionId?: string;
    readonly sourcePath?: string;
    readonly parseErrors?: TraceExportSessionTranscript["parseErrors"];
  },
): TraceExportSessionTranscript {
  return {
    status,
    ...(extra?.sessionId !== undefined ? { sessionId: extra.sessionId } : {}),
    ...(extra?.sourcePath !== undefined ? { sourcePath: extra.sourcePath } : {}),
    entries: [],
    ...(extra?.parseErrors !== undefined ? { parseErrors: extra.parseErrors } : {}),
    stage,
    code,
    reason,
  };
}

function readSessionTranscript(
  sessionsDirectory: string,
  sessionId: string | undefined,
  redactSecrets: (text: string) => string,
): TraceExportSessionTranscript {
  if (!sessionId) {
    return transcriptFailure("missing", "trace.export.transcript.resolve", "ERR_SESSION_ID_MISSING", "Task has no associated sessionId");
  }
  if (sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..") || sessionId.includes("\0")) {
    return transcriptFailure("unavailable", "trace.export.transcript.resolve", "ERR_INVALID_SESSION_ID", "Session ID contains forbidden path characters", { sessionId });
  }
  if (!fs.existsSync(sessionsDirectory)) {
    return transcriptFailure("missing", "trace.export.transcript.list", "ERR_SESSIONS_DIR_MISSING", `Sessions directory does not exist: ${sessionsDirectory}`, { sessionId });
  }

  let files: string[];
  try {
    assertNotSymlink(sessionsDirectory, "trace.export.transcript.list");
    files = fs.readdirSync(sessionsDirectory);
  } catch (error) {
    const failure = extractPluginFailure(error, "trace.export.transcript.list", "ERR_SESSIONS_LIST_FAILED");
    return transcriptFailure("unavailable", failure.stage, String(failure.code ?? "ERR_SESSIONS_LIST_FAILED"), redactString(failure.reason, redactSecrets), { sessionId });
  }

  const targetFile = files
    .filter((name) => name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`)
    .sort()
    .at(-1);
  if (!targetFile) {
    return transcriptFailure(
      "missing",
      "trace.export.transcript.resolve",
      "ERR_SESSION_FILE_NOT_FOUND",
      `No session transcript JSONL matching *_${sessionId}.jsonl in ${sessionsDirectory}`,
      { sessionId },
    );
  }

  const sourcePath = path.join(sessionsDirectory, targetFile);
  let rawText: string;
  try {
    assertNotSymlink(sourcePath, "trace.export.transcript.read");
    rawText = fs.readFileSync(sourcePath, "utf8");
  } catch (error) {
    const failure = extractPluginFailure(error, "trace.export.transcript.read", "ERR_SESSION_READ_FAILED");
    return transcriptFailure("unavailable", failure.stage, String(failure.code ?? "ERR_SESSION_READ_FAILED"), redactString(failure.reason, redactSecrets), { sessionId, sourcePath });
  }

  const entries: unknown[] = [];
  const parseErrors: Array<{ readonly line: number; readonly reason: string }> = [];
  const lines = rawText.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line) continue;
    try {
      entries.push(redactUnknown(JSON.parse(line), redactSecrets));
    } catch (error) {
      parseErrors.push({
        line: idx + 1,
        reason: redactString(error instanceof Error ? error.message : String(error), redactSecrets),
      });
    }
  }

  if (entries.length === 0 && parseErrors.length > 0) {
    return transcriptFailure(
      "unavailable",
      "trace.export.transcript.parse",
      "ERR_SESSION_PARSE_FAILED",
      `Failed to parse session transcript (${parseErrors.length} invalid line(s))`,
      { sessionId, sourcePath, parseErrors },
    );
  }

  return {
    status: "available",
    sessionId,
    sourcePath,
    entries,
    ...(parseErrors.length > 0 ? { parseErrors } : {}),
  };
}

/**
 * Aggregates and redacts a full diagnostic Session Trace bundle for a task
 * from SQLite task snapshots, `runtime_observations`, Pi JSONL transcripts, and plugin readiness state.
 */
export class TaskTraceExporter {
  private readonly sessionsDirectory: string;
  private readonly workspaceRoot: string;

  constructor(private readonly options: TaskTraceExporterOptions) {
    this.sessionsDirectory = options.sessionsDirectory ?? "/home/agent/sessions";
    this.workspaceRoot = options.workspaceRoot ?? "/workspace";
  }

  buildBundle(taskId: string): TaskTraceExportBundle {
    if (this.options.isClosed()) {
      throw new PluginKernelError({
        stage: "trace.export.task",
        code: "ERR_RUNTIME_CLOSED",
        reason: "MobileRuntime is closed",
      });
    }
    const trimmedId = typeof taskId === "string" ? taskId.trim() : "";
    if (!trimmedId) {
      throw new PluginKernelError({
        stage: "trace.export.task",
        code: "ERR_INVALID_TASK_ID",
        reason: "taskId must be a non-empty string",
      });
    }

    let rawDetails: Record<string, unknown>;
    try {
      rawDetails = this.options.history.details(trimmedId);
    } catch (error) {
      const failure = extractPluginFailure(error, "trace.export.task", "ERR_TASK_NOT_FOUND");
      throw new PluginKernelError({
        stage: "trace.export.task",
        code: String(failure.code ?? "ERR_TASK_NOT_FOUND"),
        reason: redactString(failure.reason, this.options.redactSecrets),
      });
    }

    const { observations: rawObs, ...taskWithoutObs } = rawDetails;
    const obsArray = Array.isArray(rawObs)
      ? rawObs.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      : [];

    const sessionId = resolveSessionId(taskWithoutObs, obsArray);
    const traceId = resolveTraceId(taskWithoutObs, obsArray);
    const redactedTask = truncateLargeStrings(
      redactUnknown(taskWithoutObs, this.options.redactSecrets),
    ) as Record<string, unknown>;
    const redactedObservations = obsArray.map(
      (obs) => redactUnknown(obs, this.options.redactSecrets) as Record<string, unknown>,
    );
    const slimObservations = slimLlmObservations(redactedObservations).map(
      (obs) => truncateLargeStrings(obs) as Record<string, unknown>,
    );
    const rawTranscript = readSessionTranscript(
      this.sessionsDirectory,
      sessionId,
      this.options.redactSecrets,
    );
    const sessionTranscript: TraceExportSessionTranscript = {
      ...rawTranscript,
      entries: rawTranscript.entries.map((entry) => truncateLargeStrings(entry)),
    };
    const plugins = summarizePlugins(
      this.options.getPlugins?.() ?? [],
      this.options.redactSecrets,
    );

    const appMeta = this.options.getAppMeta?.();
    const envBuild = Number(process.env.LOOI_APP_BUILD ?? "1");
    const meta: TraceExportMeta = {
      exportedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      version: appMeta?.version || (process.env.LOOI_APP_VERSION ?? "").trim() || "0.2.0",
      build: appMeta?.build ?? (Number.isInteger(envBuild) && envBuild >= 1 ? envBuild : 1),
      platform: appMeta?.platform || os.platform(),
      taskId: String(redactedTask.id ?? trimmedId),
      ...(traceId ? { traceId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    return {
      schemaVersion: 1,
      meta,
      task: redactedTask,
      observations: slimObservations,
      sessionTranscript,
      plugins,
    };
  }

  private serializeBundle(taskId: string): {
    readonly bundle: TaskTraceExportBundle;
    readonly json: string;
    readonly byteLength: number;
  } {
    const bundle = this.buildBundle(taskId);
    const json = formatTraceBundleJson(bundle);
    return { bundle, json, byteLength: new TextEncoder().encode(json).byteLength };
  }

  private exportError(
    error: unknown,
    defaultStage: string,
    defaultCode: string,
  ): { readonly ok: false; readonly stage: string; readonly code: string; readonly reason: string } {
    const failure = extractPluginFailure(error, defaultStage, defaultCode);
    return {
      ok: false,
      stage: failure.stage,
      code: String(failure.code ?? defaultCode),
      reason: redactString(failure.reason, this.options.redactSecrets),
    };
  }

  prepareClipboardExport(
    taskId: string,
    options?: { readonly maxBytes?: number },
  ): TraceClipboardExportResult {
    try {
      const { bundle, json, byteLength } = this.serializeBundle(taskId);
      const maxBytes = options?.maxBytes ?? MAX_CLIPBOARD_TRACE_BYTES;
      if (byteLength > maxBytes) {
        return {
          ok: false,
          stage: "trace.export.clipboard",
          code: "ERR_TRACE_CLIPBOARD_TOO_LARGE",
          reason: `Trace JSON (${byteLength} bytes) exceeds clipboard limit (${maxBytes} bytes); export to workspace file instead.`,
          byteLength,
          maxBytes,
        };
      }
      return { ok: true, json, byteLength, bundle };
    } catch (error) {
      return this.exportError(error, "trace.export.clipboard", "ERR_TRACE_EXPORT_FAILED");
    }
  }

  writeWorkspaceExport(taskId: string): TraceWorkspaceExportResult {
    try {
      const { bundle, json, byteLength } = this.serializeBundle(taskId);
      const safeTaskId =
        bundle.meta.taskId
          .replace(/[^a-zA-Z0-9._-]+/g, "_")
          .replace(/^[._]+|[._]+$/g, "")
          .slice(0, 64) || "task";
      const timestamp = bundle.meta.exportedAt.replace(/[:.]/g, "-");
      const fileName = `${safeTaskId}-${timestamp}.json`;
      const exportDir = path.join(this.workspaceRoot, ".looi-traces");
      const absolutePath = path.join(exportDir, fileName);

      assertNotSymlink(this.workspaceRoot, "trace.export.write");
      assertNotSymlink(exportDir, "trace.export.write");
      fs.mkdirSync(exportDir, { recursive: true });
      assertNotSymlink(absolutePath, "trace.export.write");
      fs.writeFileSync(absolutePath, json, "utf8");

      return {
        ok: true,
        relativePath: `.looi-traces/${fileName}`,
        absolutePath,
        byteLength,
        exportedAt: bundle.meta.exportedAt,
        observationsCount: bundle.observations.length,
        transcriptStatus: bundle.sessionTranscript.status,
      };
    } catch (error) {
      return this.exportError(error, "trace.export.write", "ERR_TRACE_WRITE_FAILED");
    }
  }
}

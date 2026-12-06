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
    const redactedTask = redactUnknown(taskWithoutObs, this.options.redactSecrets) as Record<string, unknown>;
    const redactedObservations = obsArray.map(
      (obs) => redactUnknown(obs, this.options.redactSecrets) as Record<string, unknown>,
    );
    const sessionTranscript = readSessionTranscript(
      this.sessionsDirectory,
      sessionId,
      this.options.redactSecrets,
    );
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
      observations: redactedObservations,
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
    const json = JSON.stringify(bundle, null, 2);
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

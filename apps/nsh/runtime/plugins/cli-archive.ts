import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { PluginKernelError, extractPluginFailure } from "./errors.js";
import type { CliDownloadProgress } from "./shared-types.js";

export type { CliDownloadProgress };

export interface DownloadStagedArchiveOptions {
  readonly url: string;
  readonly destination: string;
  readonly stage: string;
  readonly pluginId?: string;
  readonly expectedSha256?: string;
  readonly expectedSha512?: string;
  readonly redirect?: "follow" | "error";
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
  readonly onProgress?: (progress: CliDownloadProgress) => void;
}

export interface StagedArchiveResult {
  readonly bytes: number;
  readonly sha256?: string;
  readonly sha512?: string;
}

const FLUSH_THRESHOLD_BYTES = 512 * 1024;
const PROGRESS_THROTTLE_MS = 120;
const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function isAbortError(error: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return true;
  if (error instanceof PluginKernelError) return error.code === "ERR_ABORTED";
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function isRetryableError(error: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return false;
  if (error instanceof PluginKernelError) {
    if (error.code === "ERR_ARCHIVE_CHECKSUM") return true;
    if (typeof error.code === "number") return RETRYABLE_HTTP_STATUS.has(error.code);
    if (error.code === "ERR_ABORTED") return false;
    // Non-HTTP fetch/stream failures (e.g. connection reset, TLS blip, body truncated) are retryable.
    return typeof error.code === "string" && error.code.startsWith("ERR_ARCHIVE_");
  }
  return true;
}

function yieldToEventLoop(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, 0);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return yieldToEventLoop(signal);
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createAttemptSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let timeoutTriggered = false;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer =
    timeoutMs > 0 && !controller.signal.aborted
      ? setTimeout(() => {
          timeoutTriggered = true;
          controller.abort(new DOMException("Download timed out", "TimeoutError"));
        }, timeoutMs)
      : undefined;
  return {
    signal: controller.signal,
    timedOut: () => timeoutTriggered,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function removeFileQuietly(target: string): void {
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // Ignore cleanup noise after an interrupted download; caller preserves the primary error.
  }
}

/**
 * Streams a remote tarball/binary to a staged workspace file via the host's native `fetch()`,
 * buffering writes into single-fd chunks to keep the UI responsive, verifying optional SHA digests,
 * and retrying bounded transient failures while preserving exact stage/code/reason errors.
 */
export async function downloadStagedArchive(
  options: DownloadStagedArchiveOptions,
): Promise<StagedArchiveResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1_000);
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const fetcher = options.fetcher ?? globalThis.fetch;
  const expectedSha256 = options.expectedSha256?.trim().toLowerCase();
  const expectedSha512 = options.expectedSha512?.trim().toLowerCase();

  fs.mkdirSync(path.dirname(options.destination), { recursive: true });

  for (let attempt = 1; ; attempt++) {
    if (options.signal?.aborted) {
      throw new PluginKernelError({
        stage: options.stage,
        code: "ERR_ABORTED",
        pluginId: options.pluginId,
        reason: "Download aborted",
      });
    }

    const attemptCtrl = createAttemptSignal(options.signal, timeoutMs);
    let fd: number | undefined;
    try {
      const response = await fetcher(options.url, {
        signal: attemptCtrl.signal,
        redirect: options.redirect ?? "follow",
        headers: { "User-Agent": "Super-LOOI" },
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new PluginKernelError({
          stage: options.stage,
          code: response.status,
          pluginId: options.pluginId,
          reason: bodyText.trim() || response.statusText || `HTTP ${response.status}`,
        });
      }

      if (!response.body) {
        throw new PluginKernelError({
          stage: options.stage,
          code: "ERR_ARCHIVE_BODY",
          pluginId: options.pluginId,
          reason: "Server returned an empty archive response",
        });
      }

      const contentLengthHeader = response.headers.get("content-length");
      const parsedTotal = contentLengthHeader ? Number(contentLengthHeader) : NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined;

      let downloadedBytes = 0;
      let lastProgressAt = 0;
      const emitProgress = (phase: CliDownloadProgress["phase"], force = false) => {
        if (!options.onProgress) return;
        const now = Date.now();
        if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        options.onProgress({
          phase,
          downloadedBytes,
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          attempt,
          maxAttempts,
        });
      };

      emitProgress("downloading", true);

      fd = fs.openSync(options.destination, "w");
      const hash256 = expectedSha256 ? crypto.createHash("sha256") : undefined;
      const hash512 = expectedSha512 ? crypto.createHash("sha512") : undefined;

      const reader = response.body.getReader();
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;

      const MAX_BRIDGE_WRITE_BYTES = 8 * 1024 * 1024;
      const flushPending = () => {
        if (pendingBytes === 0 || fd === undefined) return;
        const combined = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
        for (let offset = 0; offset < combined.byteLength; offset += MAX_BRIDGE_WRITE_BYTES) {
          const end = Math.min(offset + MAX_BRIDGE_WRITE_BYTES, combined.byteLength);
          fs.writeFileSync(fd, combined.subarray(offset, end));
        }
        hash256?.update(combined);
        hash512?.update(combined);
        pending = [];
        pendingBytes = 0;
      };

      try {
        for (;;) {
          if (attemptCtrl.signal.aborted) {
            throw attemptCtrl.signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          const chunk = await reader.read();
          if (chunk.done) break;
          if (!chunk.value || chunk.value.byteLength === 0) continue;

          pending.push(chunk.value);
          pendingBytes += chunk.value.byteLength;
          downloadedBytes += chunk.value.byteLength;

          if (pendingBytes >= FLUSH_THRESHOLD_BYTES) {
            flushPending();
            emitProgress("downloading");
            await yieldToEventLoop(attemptCtrl.signal);
          } else {
            emitProgress("downloading");
          }
        }
        flushPending();
      } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }

      if (fd !== undefined) {
        fs.closeSync(fd);
        fd = undefined;
      }

      emitProgress("verifying", true);

      const sha256 = hash256?.digest("hex");
      const sha512 = hash512?.digest("hex");

      if (expectedSha256 && sha256 !== expectedSha256) {
        throw new PluginKernelError({
          stage: options.stage,
          code: "ERR_ARCHIVE_CHECKSUM",
          pluginId: options.pluginId,
          reason: `SHA-256 mismatch (expected ${expectedSha256}, got ${sha256 ?? "none"})`,
        });
      }
      if (expectedSha512 && sha512 !== expectedSha512) {
        throw new PluginKernelError({
          stage: options.stage,
          code: "ERR_ARCHIVE_CHECKSUM",
          pluginId: options.pluginId,
          reason: `SHA-512 mismatch (expected ${expectedSha512}, got ${sha512 ?? "none"})`,
        });
      }

      return { bytes: downloadedBytes, sha256, sha512 };
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error on cleanup path.
        }
        fd = undefined;
      }
      removeFileQuietly(options.destination);

      if (options.signal?.aborted) {
        throw new PluginKernelError({
          stage: options.stage,
          code: "ERR_ABORTED",
          pluginId: options.pluginId,
          reason: "Download aborted",
          cause: error,
        });
      }

      const wrapped =
        error instanceof PluginKernelError
          ? error
          : new PluginKernelError({
              stage: options.stage,
              code: attemptCtrl.timedOut()
                ? "ERR_ARCHIVE_TIMEOUT"
                : extractPluginFailure(error, options.stage, "ERR_ARCHIVE_DOWNLOAD").code ??
                  "ERR_ARCHIVE_DOWNLOAD",
              pluginId: options.pluginId,
              reason:
                attemptCtrl.timedOut()
                  ? `Download timed out after ${Math.round(timeoutMs / 1000)}s`
                  : extractPluginFailure(error, options.stage).reason,
              cause: error,
            });

      const shouldRetry =
        attempt < maxAttempts &&
        (isRetryableError(wrapped, options.signal) || (attemptCtrl.timedOut() && !isAbortError(error, options.signal)));
      if (!shouldRetry) {
        throw wrapped;
      }
      await sleepAbortable(retryDelayMs * attempt, options.signal);
    } finally {
      attemptCtrl.dispose();
    }
  }
}

export interface RunGuestScriptOptions {
  readonly script: string;
  readonly arg0: string;
  readonly args: readonly string[];
  readonly stage: string;
  readonly pluginId?: string;
  readonly guestRequiredCode: string;
  readonly abortedCode: string;
  readonly spawnErrorCode: string;
  readonly timeoutCode: string;
  readonly exitErrorCode: string;
  readonly timeoutReason: string;
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function runGuestScript(options: RunGuestScriptOptions): Promise<{ readonly stdout: string }> {
  if (options.signal?.aborted) {
    throw new PluginKernelError({
      stage: options.stage,
      code: options.abortedCode,
      pluginId: options.pluginId,
      reason: `${options.pluginId ?? "Plugin"} CLI sync aborted`,
    });
  }
  if (String(process.platform) !== "nsh") {
    throw new PluginKernelError({
      stage: options.stage,
      code: options.guestRequiredCode,
      pluginId: options.pluginId,
      reason: "App Linux guest required",
    });
  }
  return await new Promise<{ readonly stdout: string }>((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", options.script, options.arg0, ...options.args], {
      cwd: options.cwd ?? "/workspace",
      env: options.env ?? {},
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs ?? 600_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        new PluginKernelError({
          stage: options.stage,
          code:
            error.name === "AbortError" || options.signal?.aborted
              ? options.abortedCode
              : error.code ?? options.spawnErrorCode,
          pluginId: options.pluginId,
          reason: error.message,
        }),
      );
    });
    child.once("close", (code, exitSignal) => {
      if (code === 0 && !options.signal?.aborted) {
        resolve({ stdout });
        return;
      }
      if (options.signal?.aborted) {
        reject(
          new PluginKernelError({
            stage: options.stage,
            code: options.abortedCode,
            pluginId: options.pluginId,
            reason: `${options.pluginId ?? "Plugin"} CLI sync aborted`,
          }),
        );
        return;
      }
      const timedOut = (child as { timedOut?: boolean }).timedOut === true;
      reject(
        new PluginKernelError({
          stage: options.stage,
          code: timedOut ? options.timeoutCode : code ?? exitSignal ?? options.exitErrorCode,
          pluginId: options.pluginId,
          reason:
            stderr.trim() ||
            (timedOut ? options.timeoutReason : `Linux guest exited with ${exitSignal ?? code}`),
        }),
      );
    });
  });
}

export interface ProvisionStagedGuestCliOptions {
  readonly operation: "enable" | "disable" | "clear";
  readonly binaryPath: string;
  readonly downloadUrl: string;
  readonly expectedSha256: string;
  readonly archivePrefix: string;
  readonly archiveDirectory?: string;
  readonly script: string;
  readonly arg0: string;
  readonly stage: string;
  readonly pluginId: string;
  readonly guestRequiredCode: string;
  readonly abortedCode: string;
  readonly spawnErrorCode: string;
  readonly timeoutCode: string;
  readonly exitErrorCode: string;
  readonly timeoutReason: string;
  readonly env?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly onProgress?: (progress: CliDownloadProgress) => void;
}

export async function provisionHostStagedGuestCli(
  options: ProvisionStagedGuestCliOptions,
): Promise<{ readonly stdout: string }> {
  const execGuest = (stagedArchive: string) =>
    runGuestScript({
      script: options.script,
      arg0: options.arg0,
      args: [options.operation, stagedArchive],
      stage: options.stage,
      pluginId: options.pluginId,
      guestRequiredCode: options.guestRequiredCode,
      abortedCode: options.abortedCode,
      spawnErrorCode: options.spawnErrorCode,
      timeoutCode: options.timeoutCode,
      exitErrorCode: options.exitErrorCode,
      timeoutReason: options.timeoutReason,
      env: options.env,
      signal: options.signal,
    });

  if (options.operation !== "enable") {
    return execGuest("");
  }

  const probe = await runGuestScript({
    script: '[ -x "$1" ] && printf READY || printf MISSING',
    arg0: `${options.arg0}-probe`,
    args: [options.binaryPath],
    stage: options.stage,
    pluginId: options.pluginId,
    guestRequiredCode: options.guestRequiredCode,
    abortedCode: options.abortedCode,
    spawnErrorCode: options.spawnErrorCode,
    timeoutCode: options.timeoutCode,
    exitErrorCode: options.exitErrorCode,
    timeoutReason: options.timeoutReason,
    signal: options.signal,
  });

  if (probe.stdout.trim() === "READY") {
    options.onProgress?.({ phase: "extracting", downloadedBytes: 0, attempt: 1, maxAttempts: 1 });
    return execGuest("");
  }

  const archiveDir = options.archiveDirectory ?? "/workspace";
  const stagedArchive = path.join(archiveDir, `.looi-${options.archivePrefix}-${crypto.randomUUID()}.tgz`);
  await downloadStagedArchive({
    url: options.downloadUrl,
    destination: stagedArchive,
    stage: options.stage,
    pluginId: options.pluginId,
    expectedSha256: options.expectedSha256,
    signal: options.signal,
    maxAttempts: options.maxAttempts,
    retryDelayMs: options.retryDelayMs,
    onProgress: options.onProgress,
  });
  try {
    options.onProgress?.({ phase: "extracting", downloadedBytes: 0, attempt: 1, maxAttempts: 1 });
    return await execGuest(stagedArchive);
  } finally {
    removeFileQuietly(stagedArchive);
  }
}

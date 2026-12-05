import * as fs from "node:fs";
import * as path from "node:path";
import { Buffer } from "node:buffer";
import { PluginKernelError, extractPluginFailure } from "../plugins/errors.js";
import type { AppDownloadProgress } from "./types.js";

export interface DownloadApkOptions {
  readonly url: string;
  readonly destination: string;
  readonly expectedSize?: number;
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onProgress?: (progress: AppDownloadProgress) => void;
}

const PROGRESS_THROTTLE_MS = 100;
const FLUSH_THRESHOLD_BYTES = 512 * 1024;
const MAX_BRIDGE_WRITE_BYTES = 8 * 1024 * 1024;

function removeQuietly(target: string): void {
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // Cleanup errors must never mask the primary download or verification error.
  }
}

function assertValidApkFile(filePath: string, expectedSize: number | undefined, checkSize: boolean): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw new PluginKernelError({
      stage: "app.update.verify",
      code: "ERR_APK_MISSING",
      reason: `Downloaded APK is missing at ${filePath}`,
      cause: error,
    });
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new PluginKernelError({
      stage: "app.update.verify",
      code: "ERR_APK_EMPTY",
      reason: "Downloaded APK file is empty",
    });
  }
  if (checkSize && expectedSize && expectedSize > 0 && stat.size !== expectedSize) {
    throw new PluginKernelError({
      stage: "app.update.verify",
      code: "ERR_APK_SIZE_MISMATCH",
      reason: `APK byte size mismatch: expected ${expectedSize}, got ${stat.size}`,
    });
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const read = fs.readSync(fd, header, 0, 4, 0);
    if (
      read < 4 ||
      header[0] !== 0x50 ||
      header[1] !== 0x4b ||
      header[2] !== 0x03 ||
      header[3] !== 0x04
    ) {
      throw new PluginKernelError({
        stage: "app.update.verify",
        code: "ERR_APK_INVALID_ARCHIVE",
        reason: "Downloaded file does not have a valid APK/ZIP header",
      });
    }
  } finally {
    fs.closeSync(fd);
  }
  return stat.size;
}

/**
 * Streams an Android APK to an app-private cache destination via `.part` staging,
 * verifies non-empty ZIP/APK header & expected byte length, and removes `.part` on failure.
 */
export async function downloadAppApk(
  options: DownloadApkOptions,
): Promise<{ readonly path: string; readonly bytes: number }> {
  if (options.signal?.aborted) {
    throw new PluginKernelError({
      stage: "app.update.download",
      code: "ERR_ABORTED",
      reason: "APK download aborted",
    });
  }

  const fetcher = options.fetcher ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  const dir = path.dirname(options.destination);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${options.destination}.part`;
  removeQuietly(temp);

  const attemptCtrl = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => attemptCtrl.abort(options.signal?.reason);
  if (options.signal) {
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          attemptCtrl.abort(new DOMException("APK download timed out", "TimeoutError"));
        }, timeoutMs)
      : undefined;

  let fd: number | undefined;
  let contentEncoding = "";
  try {
    const response = await fetcher(options.url, {
      signal: attemptCtrl.signal,
      redirect: "follow",
      headers: { "User-Agent": "Super-LOOI" },
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new PluginKernelError({
        stage: "app.update.download",
        code: response.status,
        reason: text.trim() || response.statusText || `HTTP ${response.status}`,
      });
    }
    if (!response.body) {
      throw new PluginKernelError({
        stage: "app.update.download",
        code: "ERR_APK_EMPTY_BODY",
        reason: "Server returned an empty response body for APK",
      });
    }

    contentEncoding = response.headers.get("content-encoding")?.trim() ?? "";
    const contentLengthHeader = response.headers.get("content-length");
    const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    const totalBytes =
      Number.isFinite(parsedLength) && parsedLength > 0
        ? parsedLength
        : options.expectedSize && options.expectedSize > 0
          ? options.expectedSize
          : undefined;

    let downloadedBytes = 0;
    let lastProgressAt = 0;
    const emitProgress = (force = false) => {
      if (!options.onProgress) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
      lastProgressAt = now;
      const percent =
        totalBytes && totalBytes > 0
          ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
          : undefined;
      options.onProgress({
        downloadedBytes,
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(percent !== undefined ? { percent } : {}),
      });
    };

    emitProgress(true);
    fd = fs.openSync(temp, "w");
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;

    const flushPending = () => {
      if (pendingBytes === 0 || fd === undefined) return;
      const combined =
        pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
      for (let offset = 0; offset < combined.byteLength; offset += MAX_BRIDGE_WRITE_BYTES) {
        const end = Math.min(offset + MAX_BRIDGE_WRITE_BYTES, combined.byteLength);
        fs.writeFileSync(fd, combined.subarray(offset, end));
      }
      pending = [];
      pendingBytes = 0;
    };

    const reader = response.body.getReader();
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
          emitProgress(true);
          await new Promise((resolve) => setTimeout(resolve, 0));
        } else {
          emitProgress();
        }
      }
      flushPending();
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    fs.closeSync(fd);
    fd = undefined;
    emitProgress(true);

    const bytes = assertValidApkFile(temp, options.expectedSize, !contentEncoding);
    fs.renameSync(temp, options.destination);
    return { path: options.destination, bytes };
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup noise.
      }
    }
    removeQuietly(temp);

    if (options.signal?.aborted) {
      throw new PluginKernelError({
        stage: "app.update.download",
        code: "ERR_ABORTED",
        reason: "APK download cancelled",
        cause: error,
      });
    }
    if (error instanceof PluginKernelError) throw error;
    if (timedOut) {
      throw new PluginKernelError({
        stage: "app.update.download",
        code: "ERR_APK_TIMEOUT",
        reason: `APK download timed out after ${Math.round(timeoutMs / 1000)}s`,
        cause: error,
      });
    }
    const failure = extractPluginFailure(
      error,
      "app.update.download",
      "ERR_APK_DOWNLOAD",
    );
    throw new PluginKernelError({
      stage: failure.stage,
      code: failure.code ?? "ERR_APK_DOWNLOAD",
      reason: failure.reason,
      cause: error,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

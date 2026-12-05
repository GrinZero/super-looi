import type { VoiceAudioPort } from "../types.js";
import {
  CascadedModelError,
  type CascadedModelId,
  type ModelCardStatus,
  type ModelDownloadProgress,
  type ModelErrorStage,
  type ModelInstallState,
  type ModelManifest,
} from "./model-types.js";

export type NativeDownloaderAudio = VoiceAudioPort & {
  startModelDownload(requestJson: string): void;
  pollModelDownload(modelId: string): string;
  cancelModelDownload(modelId: string): void;
  inspectModelDir(requestJson: string): string;
  deleteModelDir(virtualDir: string): void;
};

interface NativeErrorPayload {
  stage?: unknown;
  code?: unknown;
  statusCode?: unknown;
  message?: unknown;
}

interface NativePollSnapshot {
  state?: unknown;
  downloadedBytes?: unknown;
  totalBytes?: unknown;
  currentFile?: unknown;
  downloadMs?: unknown;
  verifyMs?: unknown;
  download_ms?: unknown;
  verify_ms?: unknown;
  error?: NativeErrorPayload;
}

export interface NativeModelDownloadMetrics {
  readonly downloadMs?: number;
  readonly verifyMs?: number;
}

interface NativeInspectSnapshot {
  state?: unknown;
  installedBytes?: unknown;
  totalBytes?: unknown;
  missingBytes?: unknown;
  files?: Array<{ name?: unknown; size?: unknown; ready?: unknown; partBytes?: unknown }>;
  error?: NativeErrorPayload;
}

const POLL_INTERVAL_MS = 100;

export function hasNativeDownloader(audio: VoiceAudioPort | undefined): audio is NativeDownloaderAudio {
  return Boolean(
    audio &&
    typeof audio.startModelDownload === "function" &&
    typeof audio.pollModelDownload === "function" &&
    typeof audio.cancelModelDownload === "function" &&
    typeof audio.inspectModelDir === "function" &&
    typeof audio.deleteModelDir === "function",
  );
}

function normalizeStage(raw: unknown, fallback: ModelErrorStage = "model.download"): ModelErrorStage {
  if (raw === "model.disk_space" || raw === "model.download" || raw === "model.verify") return raw;
  return fallback;
}

function toCardError(
  raw: NativeErrorPayload | undefined,
  redact: (text: string) => string,
  fallbackStage: ModelErrorStage = "model.download",
  fallbackCode = "ERR_MODEL_DOWNLOAD",
): NonNullable<ModelCardStatus["lastError"]> {
  const statusCode = typeof raw?.statusCode === "number" ? raw.statusCode : undefined;
  return {
    stage: normalizeStage(raw?.stage, fallbackStage),
    code: typeof raw?.code === "string" && raw.code ? raw.code : fallbackCode,
    ...(statusCode !== undefined ? { statusCode } : {}),
    message: redact(typeof raw?.message === "string" && raw.message ? raw.message : "Model operation failed"),
  };
}

/** Converts Rust `stage:code:message` bridge errors into structured `CascadedModelError`. */
export function parseNativeBridgeError(
  error: unknown,
  fallbackStage: ModelErrorStage,
  fallbackCode: string,
  redact: (text: string) => string,
): CascadedModelError {
  if (error instanceof CascadedModelError) {
    return new CascadedModelError(error.stage, error.code, redact(error.message), {
      statusCode: error.statusCode,
      cause: error.cause,
    });
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const match = /^(model\.(?:disk_space|download|verify|inspect|delete)):([^:]+):(.*)$/s.exec(rawMessage.trim());
  if (match) {
    const stage = normalizeStage(match[1], fallbackStage);
    const code = match[2]?.trim() || fallbackCode;
    const message = redact(match[3]?.trim() || rawMessage);
    return new CascadedModelError(stage, code, message, { cause: error });
  }
  return new CascadedModelError(fallbackStage, fallbackCode, redact(rawMessage), { cause: error });
}

/** Queries native model directory status without transferring file payloads into JS. */
export function inspectNativeModelStatus(
  audio: NativeDownloaderAudio,
  modelId: CascadedModelId,
  manifest: ModelManifest,
  baseDir: string,
  finalDir: string,
  activeDownloading: boolean,
  storedLastError: ModelCardStatus["lastError"] | undefined,
  redact: (text: string) => string,
): ModelCardStatus {
  const reqJson = JSON.stringify({
    modelId,
    baseDir,
    files: manifest.files.map((asset) => ({ name: asset.filename, size: asset.bytes })),
  });
  const parsed = JSON.parse(audio.inspectModelDir(reqJson)) as NativeInspectSnapshot;
  const files = Array.isArray(parsed.files) && parsed.files.length > 0
    ? parsed.files.map((f) => ({
        filename: String(f.name ?? ""),
        bytes: Number(f.size ?? 0),
        ready: Boolean(f.ready),
        partBytes: Number(f.partBytes ?? 0),
      }))
    : manifest.files.map((asset) => ({ filename: asset.filename, bytes: asset.bytes, ready: false, partBytes: 0 }));

  const installedBytes = typeof parsed.installedBytes === "number"
    ? parsed.installedBytes
    : files.reduce((sum, f) => sum + (f.ready ? f.bytes : f.partBytes), 0);
  const totalBytes = typeof parsed.totalBytes === "number" && parsed.totalBytes > 0
    ? parsed.totalBytes
    : manifest.totalBytes;
  const missingBytes = typeof parsed.missingBytes === "number"
    ? parsed.missingBytes
    : Math.max(0, totalBytes - installedBytes);

  let state: ModelInstallState;
  switch (parsed.state) {
    case "verifying":
      state = "verifying";
      break;
    case "downloading":
      state = "downloading";
      break;
    case "ready":
      state = "ready";
      break;
    case "partial":
      state = activeDownloading ? "downloading" : "partial";
      break;
    case "not_installed":
      state = activeDownloading ? "downloading" : "not_installed";
      break;
    default:
      state = activeDownloading
        ? "downloading"
        : files.every((f) => f.ready) ? "ready" : installedBytes > 0 ? "partial" : "not_installed";
      break;
  }

  const lastError = parsed.error
    ? toCardError(parsed.error, redact)
    : state === "ready" ? undefined : storedLastError;

  return {
    modelId,
    label: manifest.label,
    state,
    dir: finalDir,
    installedBytes,
    totalBytes,
    missingBytes,
    files,
    ...(lastError ? { lastError } : {}),
  };
}

function waitPollDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Starts and polls a background native Rust streaming model download until completion, error, or cancel. */
export async function runNativeModelDownload(
  audio: NativeDownloaderAudio,
  modelId: CascadedModelId,
  manifest: ModelManifest,
  baseDir: string,
  signal: AbortSignal,
  onProgress: ((progress: ModelDownloadProgress) => void) | undefined,
  redact: (text: string) => string,
): Promise<NativeModelDownloadMetrics> {
  if (signal.aborted) {
    throw new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model download cancelled");
  }
  const reqJson = JSON.stringify({
    modelId,
    baseDir,
    files: manifest.files.map((asset) => ({
      name: asset.filename,
      size: asset.bytes,
      sha256: asset.sha256,
      urls: asset.fallbackUrl ? [asset.url, asset.fallbackUrl] : [asset.url],
    })),
  });
  try {
    audio.startModelDownload(reqJson);
  } catch (error) {
    throw parseNativeBridgeError(error, "model.download", "ERR_MODEL_DOWNLOAD", redact);
  }

  const cancelNative = () => {
    try { audio.cancelModelDownload(modelId); } catch {}
  };
  signal.addEventListener("abort", cancelNative, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        cancelNative();
        throw new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model download cancelled");
      }
      const snap = JSON.parse(audio.pollModelDownload(modelId)) as NativePollSnapshot;
      const totalBytes = typeof snap.totalBytes === "number" && snap.totalBytes > 0
        ? snap.totalBytes
        : manifest.totalBytes;
      const downloadedBytes = Math.min(totalBytes, Math.max(0, Number(snap.downloadedBytes ?? 0)));
      const file = typeof snap.currentFile === "string" ? snap.currentFile : "";
      const fileIndex = Math.max(0, manifest.files.findIndex((f) => f.filename === file));
      const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 1000) / 10) : 100;

      if (snap.state === "ready") {
        onProgress?.({
          modelId,
          state: "downloading",
          file,
          fileIndex,
          fileCount: manifest.files.length,
          downloadedBytes: totalBytes,
          totalBytes,
          percent: 100,
        });
        const downloadMs = Number(snap.downloadMs ?? snap.download_ms);
        const verifyMs = Number(snap.verifyMs ?? snap.verify_ms);
        return {
          ...(Number.isFinite(downloadMs) && downloadMs >= 0 ? { downloadMs } : {}),
          ...(Number.isFinite(verifyMs) && verifyMs >= 0 ? { verifyMs } : {}),
        };
      }
      if (snap.state === "error") {
        const err = toCardError(snap.error, redact);
        throw new CascadedModelError(err.stage, err.code, err.message, {
          ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
        });
      }
      if (snap.state === "cancelled" || snap.state === "idle") {
        throw new CascadedModelError(
          "model.download",
          typeof snap.error?.code === "string" && snap.error.code ? snap.error.code : "ERR_DOWNLOAD_CANCELLED",
          redact(typeof snap.error?.message === "string" && snap.error.message ? snap.error.message : "Model download cancelled"),
        );
      }
      if (snap.state === "downloading" || snap.state === "verifying") {
        onProgress?.({
          modelId,
          state: snap.state,
          file,
          fileIndex,
          fileCount: manifest.files.length,
          downloadedBytes,
          totalBytes,
          percent,
        });
      }
      await waitPollDelay(POLL_INTERVAL_MS, signal);
    }
  } finally {
    signal.removeEventListener("abort", cancelNative);
  }
}

export function deleteNativeModelDir(
  audio: NativeDownloaderAudio,
  virtualDir: string,
  redact: (text: string) => string,
): void {
  try {
    audio.deleteModelDir(virtualDir);
  } catch (error) {
    throw parseNativeBridgeError(error, "model.download", "ERR_MODEL_DELETE", redact);
  }
}

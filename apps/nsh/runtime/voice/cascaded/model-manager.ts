import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LangfuseTracer } from "@super-looi/runtime/telemetry";
import type { Writable } from "node:stream";
import type { VoiceAudioPort } from "../types.js";
import {
  CASCADED_MODEL_MANIFESTS,
  CascadedModelError,
  DEFAULT_STALL_TIMEOUT_MS,
  DISK_SPACE_MARGIN_BYTES,
  defaultRedact,
  type CascadedModelId,
  type DownloadModelOptions,
  type ModelAssetSpec,
  type ModelCardStatus,
  type ModelDownloadProgress,
  type ModelErrorStage,
  type ModelInstallState,
  type ModelManagerOptions,
  type ModelManifest,
  type StatFsResult,
} from "./model-types.js";
import {
  deleteNativeModelDir,
  hasNativeDownloader,
  inspectNativeModelStatus,
  runNativeModelDownload,
  type NativeModelDownloadMetrics,
} from "./native-model-downloader.js";

export {
  CASCADED_MODEL_MANIFESTS,
  CascadedModelError,
  DEFAULT_STALL_TIMEOUT_MS,
  DISK_SPACE_MARGIN_BYTES,
  type CascadedModelId,
  type DownloadModelOptions,
  type ModelAssetSpec,
  type ModelCardStatus,
  type ModelDownloadProgress,
  type ModelErrorStage,
  type ModelInstallState,
  type ModelManagerOptions,
  type ModelManifest,
  type StatFsResult,
};

interface ActiveDownload {
  readonly controller: AbortController;
  promise: Promise<void>;
  deleteRequested: boolean;
}

async function fileSizeIfExists(filePath: string): Promise<number | null> {
  try {
    const stats = await fsPromises.stat(filePath);
    return stats.isFile() ? stats.size : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}

function parseContentRangeStart(header: string | null): number | null {
  const match = header ? /^bytes\s+(\d+)-\d+\/(?:\d+|\*)$/i.exec(header.trim()) : null;
  return match ? Number(match[1]) : null;
}

function writeChunk(writer: Writable, chunk: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => { writer.off("drain", onDrain); reject(err); };
    const onDrain = () => { writer.off("error", onError); resolve(); };
    writer.once("error", onError);
    try {
      if (writer.write(chunk)) { writer.off("error", onError); resolve(); }
      else { writer.once("drain", onDrain); }
    } catch (err) { writer.off("error", onError); reject(err); }
  });
}

export function closeWriteStream(writer: Writable): Promise<void> {
  if (writer.errored) return Promise.reject(writer.errored);
  if (writer.closed || writer.writableFinished) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      writer.off("error", finish); writer.off("finish", onDone); writer.off("close", onDone);
      if (err) reject(err); else resolve();
    };
    const onDone = () => finish();
    writer.once("error", finish); writer.once("finish", onDone); writer.once("close", onDone);
    writer.end();
    if (!settled && (writer.closed || writer.writableFinished)) onDone();
  });
}

const formatMiB = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Manages independent download, Range resume, disk-space preflight, SHA-256 verification, and staging swap. */
export class CascadedModelManager {
  private readonly baseDir: string;
  private readonly audio?: VoiceAudioPort;
  private readonly diskSpaceMarginBytes: number;
  private readonly stallTimeoutMs: number;
  private readonly manifests: Record<CascadedModelId, ModelManifest>;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly statfsImpl: (path: string) => Promise<StatFsResult>;
  private readonly customRedact?: (value: string) => string;
  private readonly tracer?: LangfuseTracer;
  private readonly activeDownloads = new Map<CascadedModelId, ActiveDownload>();
  private readonly deleteQueues = new Map<CascadedModelId, Promise<void>>();
  private readonly lastErrors = new Map<CascadedModelId, ModelCardStatus["lastError"]>();

  constructor(options: ModelManagerOptions) {
    this.baseDir = options.baseDir;
    this.audio = options.audio;
    this.diskSpaceMarginBytes = options.diskSpaceMarginBytes ?? DISK_SPACE_MARGIN_BYTES;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.manifests = {
      sensevoice: options.manifests?.sensevoice ?? CASCADED_MODEL_MANIFESTS.sensevoice,
      "whisper-small": options.manifests?.["whisper-small"] ?? CASCADED_MODEL_MANIFESTS["whisper-small"],
      "whisper-turbo": options.manifests?.["whisper-turbo"] ?? CASCADED_MODEL_MANIFESTS["whisper-turbo"],
      zipformer: options.manifests?.zipformer ?? CASCADED_MODEL_MANIFESTS.zipformer,
    };
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.statfsImpl = options.statfs ?? ((target) =>
      typeof fsPromises.statfs === "function"
        ? fsPromises.statfs(target)
        : Promise.reject(Object.assign(new Error("statfs unavailable"), { code: "ERR_NOT_SUPPORTED" }))
    );
    this.customRedact = options.redactSecrets;
    this.tracer = options.tracer;
  }

  modelDir = (modelId: CascadedModelId) => join(this.baseDir, modelId);
  private stagingDir = (modelId: CascadedModelId) => join(this.baseDir, ".staging", modelId);
  private redactText = (text: string) => defaultRedact(text, this.customRedact);

  private wrapError(stage: ModelErrorStage, error: unknown, fallbackCode: string, statusCode?: number): CascadedModelError {
    if (error instanceof CascadedModelError) {
      return new CascadedModelError(error.stage, error.code, this.redactText(error.message), {
        statusCode: error.statusCode ?? statusCode,
        cause: error.cause instanceof Error ? this.redactText(error.cause.message) : error.cause,
      });
    }
    const e = error as (Error & { code?: unknown; statusCode?: unknown; status?: unknown }) | undefined;
    const code = typeof e?.code === "string" && e.code ? e.code : fallbackCode;
    const resolvedStatus = statusCode ?? (typeof e?.statusCode === "number" ? e.statusCode : typeof e?.status === "number" ? e.status : undefined);
    const rawMessage = error instanceof Error ? error.message : String(error);
    return new CascadedModelError(stage, code, this.redactText(rawMessage), {
      statusCode: resolvedStatus,
      cause: rawMessage ? this.redactText(rawMessage) : undefined,
    });
  }

  async status(modelId: CascadedModelId): Promise<ModelCardStatus> {
    const manifest = this.manifests[modelId];
    const finalDir = this.modelDir(modelId);
    if (hasNativeDownloader(this.audio)) {
      return inspectNativeModelStatus(
        this.audio,
        modelId,
        manifest,
        this.baseDir,
        finalDir,
        this.activeDownloads.has(modelId),
        this.lastErrors.get(modelId),
        this.redactText,
      );
    }
    const stageDir = this.stagingDir(modelId);
    const files = await Promise.all(
      manifest.files.map(async (asset) => {
        const ready = (await fileSizeIfExists(join(finalDir, asset.filename))) === asset.bytes;
        const partial = (await fileSizeIfExists(join(stageDir, asset.filename))) ?? (await fileSizeIfExists(join(stageDir, `${asset.filename}.part`))) ?? 0;
        return { filename: asset.filename, bytes: asset.bytes, ready, partBytes: ready ? 0 : Math.min(asset.bytes, partial) };
      }),
    );
    const installedBytes = files.reduce((sum, f) => sum + (f.ready ? f.bytes : f.partBytes), 0);
    const missingBytes = Math.max(0, manifest.totalBytes - installedBytes);
    const state: ModelInstallState = this.activeDownloads.has(modelId)
      ? "downloading"
      : files.every((f) => f.ready) ? "ready" : installedBytes > 0 ? "partial" : "not_installed";
    const lastError = this.lastErrors.get(modelId);
    return { modelId, label: manifest.label, state, dir: finalDir, installedBytes, totalBytes: manifest.totalBytes, missingBytes, files, ...(lastError ? { lastError } : {}) };
  }

  async listStatuses(): Promise<Record<CascadedModelId, ModelCardStatus>> {
    const [sensevoice, whisperSmall, whisperTurbo, zipformer] = await Promise.all([
      this.status("sensevoice"),
      this.status("whisper-small"),
      this.status("whisper-turbo"),
      this.status("zipformer"),
    ]);
    return {
      sensevoice,
      "whisper-small": whisperSmall,
      "whisper-turbo": whisperTurbo,
      zipformer,
    };
  }

  async download(modelId: CascadedModelId, options: DownloadModelOptions = {}): Promise<ModelCardStatus> {
    const pendingDelete = this.deleteQueues.get(modelId);
    if (pendingDelete) await pendingDelete;
    const existing = this.activeDownloads.get(modelId);
    if (existing) { await existing.promise; return this.status(modelId); }
    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason instanceof Error ? externalSignal.reason : new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model download cancelled"));
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort(); else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const span = this.tracer?.start("voice.model_download", "span", undefined, {
      "langfuse.observation.input": { modelId, totalBytes: this.manifests[modelId].totalBytes, native: hasNativeDownloader(this.audio) },
      "langfuse.observation.metadata.modelId": modelId,
    });
    const active: ActiveDownload = { controller, promise: Promise.resolve(), deleteRequested: false };
    active.promise = (hasNativeDownloader(this.audio)
      ? this.executeNativeDownload(modelId, this.audio, active, options.onProgress)
      : this.executeDownload(modelId, active, options.onProgress).then((): NativeModelDownloadMetrics => ({})))
      .then((metrics) => {
        const finishedAt = Date.now();
        if (metrics && (metrics.downloadMs !== undefined || metrics.verifyMs !== undefined) && span) {
          const dMs = metrics.downloadMs ?? 0;
          const vMs = metrics.verifyMs ?? 0;
          let cursor = finishedAt - (dMs + vMs);
          if (metrics.downloadMs !== undefined) {
            this.tracer?.recordSpan({ name: "voice.model_download.fetch", type: "span", parent: span.context, startTimeMs: cursor, endTimeMs: cursor + dMs, attributes: { "langfuse.observation.metadata.modelId": modelId, "langfuse.observation.metadata.durationMs": dMs } });
            cursor += dMs;
          }
          if (metrics.verifyMs !== undefined) {
            this.tracer?.recordSpan({ name: "voice.model_download.verify", type: "span", parent: span.context, startTimeMs: cursor, endTimeMs: cursor + vMs, attributes: { "langfuse.observation.metadata.modelId": modelId, "langfuse.observation.metadata.durationMs": vMs } });
          }
        }
        span?.end({
          "langfuse.observation.output": { status: "ready", modelId, ...metrics },
          ...(metrics?.downloadMs !== undefined ? { "langfuse.observation.metadata.downloadMs": metrics.downloadMs } : {}),
          ...(metrics?.verifyMs !== undefined ? { "langfuse.observation.metadata.verifyMs": metrics.verifyMs } : {}),
        }, finishedAt);
      })
      .catch((error) => {
        const wrapped = this.wrapError("model.download", error, "ERR_MODEL_DOWNLOAD");
        this.lastErrors.set(modelId, { stage: wrapped.stage, code: wrapped.code, ...(wrapped.statusCode !== undefined ? { statusCode: wrapped.statusCode } : {}), message: wrapped.message });
        span?.end({
          "langfuse.observation.level": "ERROR",
          "langfuse.observation.status_message": wrapped.message,
          "langfuse.observation.metadata.failureStage": wrapped.stage,
          "langfuse.observation.metadata.errorCode": wrapped.code,
        });
        throw wrapped;
      })
      .finally(() => { externalSignal?.removeEventListener("abort", onExternalAbort); if (this.activeDownloads.get(modelId) === active) this.activeDownloads.delete(modelId); });
    this.activeDownloads.set(modelId, active);
    await active.promise;
    return this.status(modelId);
  }

  async cancel(modelId: CascadedModelId): Promise<void> {
    const active = this.activeDownloads.get(modelId);
    if (hasNativeDownloader(this.audio)) {
      try { this.audio.cancelModelDownload(modelId); } catch {}
    }
    if (!active) return;
    active.controller.abort(new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model download cancelled"));
    await active.promise.catch(() => {});
  }

  async delete(modelId: CascadedModelId): Promise<void> {
    const previous = this.deleteQueues.get(modelId) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      const active = this.activeDownloads.get(modelId);
      if (active) {
        active.deleteRequested = true;
        active.controller.abort(new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model deleted"));
        await active.promise.catch(() => {});
      }
      if (hasNativeDownloader(this.audio)) {
        deleteNativeModelDir(this.audio, this.modelDir(modelId), this.redactText);
      } else {
        await fsPromises.rm(this.modelDir(modelId), { recursive: true, force: true });
        await fsPromises.rm(this.stagingDir(modelId), { recursive: true, force: true });
      }
      this.lastErrors.delete(modelId);
    });
    this.deleteQueues.set(modelId, task);
    try { await task; } finally { if (this.deleteQueues.get(modelId) === task) this.deleteQueues.delete(modelId); }
  }

  private async executeNativeDownload(
    modelId: CascadedModelId,
    audio: NonNullable<VoiceAudioPort> & {
      startModelDownload(requestJson: string): void;
      pollModelDownload(modelId: string): string;
      cancelModelDownload(modelId: string): void;
      inspectModelDir(requestJson: string): string;
      deleteModelDir(virtualDir: string): void;
    },
    active: ActiveDownload,
    onProgress?: (p: ModelDownloadProgress) => void,
  ) {
    this.lastErrors.delete(modelId);
    return await runNativeModelDownload(audio, modelId, this.manifests[modelId], this.baseDir, active.controller.signal, onProgress, this.redactText);
  }

  private async executeDownload(modelId: CascadedModelId, active: ActiveDownload, onProgress?: (p: ModelDownloadProgress) => void): Promise<void> {
    this.lastErrors.delete(modelId);
    const manifest = this.manifests[modelId];
    const finalDir = this.modelDir(modelId);
    const stageDir = this.stagingDir(modelId);
    const signal = active.controller.signal;
    await fsPromises.mkdir(this.baseDir, { recursive: true });
    await fsPromises.mkdir(stageDir, { recursive: true });

    const assetStates = await Promise.all(
      manifest.files.map(async (asset) => {
        for (const candidate of [join(finalDir, asset.filename), join(stageDir, asset.filename)]) {
          if ((await fileSizeIfExists(candidate)) === asset.bytes) {
            if ((await sha256File(candidate)) === asset.sha256.toLowerCase()) return { asset, alreadyInstalled: true, partBytes: asset.bytes };
            if (candidate.startsWith(stageDir)) await fsPromises.rm(candidate, { force: true });
          }
        }
        const partPath = join(stageDir, `${asset.filename}.part`);
        let partBytes = (await fileSizeIfExists(partPath)) ?? 0;
        if (partBytes > asset.bytes) { await fsPromises.rm(partPath, { force: true }); partBytes = 0; }
        return { asset, alreadyInstalled: false, partBytes };
      }),
    );

    const missingBytes = assetStates.reduce((sum, item) => sum + Math.max(0, item.asset.bytes - item.partBytes), 0);
    await this.checkDiskSpace(missingBytes);

    let completedBytes = assetStates.reduce((sum, item) => sum + item.partBytes, 0);
    const emitProgress = (file: string, fileIndex: number) => {
      if (!onProgress) return;
      const downloadedBytes = Math.min(manifest.totalBytes, completedBytes);
      const percent = manifest.totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / manifest.totalBytes) * 1000) / 10) : 100;
      onProgress({ modelId, file, fileIndex, fileCount: manifest.files.length, downloadedBytes, totalBytes: manifest.totalBytes, percent });
    };

    for (let index = 0; index < assetStates.length; index++) {
      this.throwIfAborted(signal, active);
      const { asset, alreadyInstalled, partBytes } = assetStates[index]!;
      const partPath = join(stageDir, `${asset.filename}.part`);
      const stagedPath = join(stageDir, asset.filename);

      if (alreadyInstalled) {
        const finalPath = join(finalDir, asset.filename);
        if ((await fileSizeIfExists(stagedPath)) === null && (await fileSizeIfExists(finalPath)) !== null) await fsPromises.copyFile(finalPath, stagedPath);
        emitProgress(asset.filename, index);
        continue;
      }

      await this.downloadAssetWithFallback(asset, partPath, partBytes, active, (d) => { completedBytes += d; emitProgress(asset.filename, index); }, (r) => { completedBytes -= r; });
      this.throwIfAborted(signal, active);
      await this.verifyAsset(asset, partPath);
      this.throwIfAborted(signal, active);
      await fsPromises.rename(partPath, stagedPath);
      emitProgress(asset.filename, index);
    }

    this.throwIfAborted(signal, active);
    await this.commitStagingSwap(modelId, stageDir, finalDir);
  }

  private async checkDiskSpace(missingBytes: number): Promise<void> {
    const requiredBytes = missingBytes + this.diskSpaceMarginBytes;
    let stats: StatFsResult;
    try { stats = await this.statfsImpl(this.baseDir); } catch (err) {
      if ((err as { code?: unknown } | undefined)?.code === "ERR_NOT_SUPPORTED") return;
      throw this.wrapError("model.disk_space", err, "ERR_DISK_SPACE_CHECK");
    }
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(availableBytes) || availableBytes < requiredBytes) {
      throw new CascadedModelError("model.disk_space", "ERR_INSUFFICIENT_DISK_SPACE", `Insufficient disk space: need ${formatMiB(requiredBytes)} (${formatMiB(missingBytes)} model + ${formatMiB(this.diskSpaceMarginBytes)} margin), available ${formatMiB(Math.max(0, availableBytes))}`);
    }
  }

  private async downloadAssetWithFallback(
    asset: ModelAssetSpec, partPath: string, initialBytes: number, active: ActiveDownload,
    onDelta: (deltaBytes: number) => void, onResetPart: (removedBytes: number) => void,
  ): Promise<void> {
    try {
      await this.downloadAssetFromUrl(asset, asset.url, partPath, initialBytes, active, onDelta, onResetPart);
    } catch (primaryError) {
      if (!asset.fallbackUrl || active.deleteRequested || active.controller.signal.aborted) throw primaryError;
      const resumedBytes = Math.min(asset.bytes, (await fileSizeIfExists(partPath)) ?? 0);
      await this.downloadAssetFromUrl(asset, asset.fallbackUrl, partPath, resumedBytes, active, onDelta, onResetPart);
    }
  }

  private async downloadAssetFromUrl(
    asset: ModelAssetSpec, url: string, partPath: string, initialBytes: number, active: ActiveDownload,
    onDelta: (deltaBytes: number) => void, onResetPart: (removedBytes: number) => void,
  ): Promise<void> {
    let existingBytes = initialBytes;
    if (existingBytes >= asset.bytes) return;
    const signal = active.controller.signal;
    const reqController = new AbortController();
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const stallErr = (cause?: unknown) => new CascadedModelError("model.download", "ERR_DOWNLOAD_STALL", `Download stalled for ${this.stallTimeoutMs} ms on ${asset.filename}`, { cause });
    const armStallTimer = () => {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => { stalled = true; reqController.abort(stallErr()); }, this.stallTimeoutMs);
    };
    const onOuterAbort = () => reqController.abort(signal.reason);
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener("abort", onOuterAbort, { once: true });

    let writer: Writable | undefined;
    try {
      await fsPromises.mkdir(dirname(partPath), { recursive: true });
      armStallTimer();
      const response = await this.fetchImpl(url, { headers: existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {}, signal: reqController.signal })
        .catch((error) => { if (stalled) throw stallErr(error); throw this.wrapError("model.download", error, "ERR_NETWORK_REQUEST"); });
      if (!response.ok) {
        throw new CascadedModelError("model.download", `HTTP_${response.status}`, `Failed to download ${asset.filename} from ${this.redactText(url)}: HTTP ${response.status}`, { statusCode: response.status });
      }
      let appendMode = false;
      if (existingBytes > 0) {
        if (response.status === 206) {
          const rangeStart = parseContentRangeStart(response.headers.get("content-range"));
          if (rangeStart !== null && rangeStart !== existingBytes) {
            throw new CascadedModelError("model.download", "ERR_RANGE_MISMATCH", `Expected Content-Range starting at ${existingBytes}, got ${rangeStart} for ${asset.filename}`, { statusCode: response.status });
          }
          appendMode = true;
        } else { onResetPart(existingBytes); existingBytes = 0; }
      }
      if (!response.body) throw new CascadedModelError("model.download", "ERR_EMPTY_BODY", `Empty response body while downloading ${asset.filename}`, { statusCode: response.status });

      writer = fs.createWriteStream(partPath, { flags: appendMode ? "a" : "w" });
      const reader = response.body.getReader();
      try {
        while (true) {
          this.throwIfAborted(signal, active);
          armStallTimer();
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            this.throwIfAborted(signal, active);
            await writeChunk(writer, value);
            onDelta(value.byteLength);
          }
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        if (stalled) throw stallErr(error);
        throw this.wrapError("model.download", error, "ERR_STREAM_READ");
      }
    } finally {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      signal.removeEventListener("abort", onOuterAbort);
      if (writer) await closeWriteStream(writer).catch(() => {});
    }
  }

  private async verifyAsset(asset: ModelAssetSpec, partPath: string): Promise<void> {
    const size = await fileSizeIfExists(partPath).catch((err) => { throw this.wrapError("model.verify", err, "ERR_VERIFY_STAT"); });
    if (size !== asset.bytes) {
      await fsPromises.rm(partPath, { force: true }).catch(() => {});
      throw new CascadedModelError("model.verify", "ERR_SIZE_MISMATCH", `Size mismatch for ${asset.filename}: expected ${asset.bytes} bytes, got ${size ?? 0}`);
    }
    const digest = await sha256File(partPath).catch(async (err) => {
      await fsPromises.rm(partPath, { force: true }).catch(() => {});
      throw this.wrapError("model.verify", err, "ERR_VERIFY_HASH");
    });
    if (digest !== asset.sha256.toLowerCase()) {
      await fsPromises.rm(partPath, { force: true }).catch(() => {});
      throw new CascadedModelError("model.verify", "ERR_CHECKSUM_MISMATCH", `SHA-256 mismatch for ${asset.filename}: expected ${asset.sha256}, got ${digest}`);
    }
  }

  private async commitStagingSwap(modelId: CascadedModelId, stageDir: string, finalDir: string): Promise<void> {
    if ((await fsPromises.stat(finalDir).catch(() => null)) === null) { await fsPromises.rename(stageDir, finalDir); return; }
    const backupDir = join(this.baseDir, ".staging", `${modelId}.backup-${Date.now()}`);
    await fsPromises.rm(backupDir, { recursive: true, force: true });
    await fsPromises.rename(finalDir, backupDir);
    try { await fsPromises.rename(stageDir, finalDir); } catch (error) {
      await fsPromises.rename(backupDir, finalDir).catch(() => {});
      throw this.wrapError("model.verify", error, "ERR_STAGING_SWAP");
    }
    await fsPromises.rm(backupDir, { recursive: true, force: true });
  }

  private throwIfAborted(signal: AbortSignal, active: ActiveDownload): void {
    if (active.deleteRequested) throw new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model deleted");
    if (!signal.aborted) return;
    if (signal.reason instanceof CascadedModelError) throw signal.reason;
    throw new CascadedModelError("model.download", "ERR_DOWNLOAD_CANCELLED", "Model download cancelled", { cause: signal.reason });
  }
}

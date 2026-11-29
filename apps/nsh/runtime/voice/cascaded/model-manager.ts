import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";

export type CascadedModelId = "sensevoice" | "zipformer";
export type ModelErrorStage = "model.disk_space" | "model.download" | "model.verify";
export type ModelInstallState = "not_installed" | "partial" | "downloading" | "ready";

export interface ModelAssetSpec {
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly url: string;
  readonly fallbackUrl?: string;
}

export interface ModelManifest {
  readonly id: CascadedModelId;
  readonly label: string;
  readonly totalBytes: number;
  readonly files: readonly ModelAssetSpec[];
}

export interface ModelCardStatus {
  readonly modelId: CascadedModelId;
  readonly label: string;
  readonly state: ModelInstallState;
  readonly dir: string;
  readonly installedBytes: number;
  readonly totalBytes: number;
  readonly missingBytes: number;
  readonly files: ReadonlyArray<{ readonly filename: string; readonly bytes: number; readonly ready: boolean; readonly partBytes: number }>;
  readonly lastError?: { readonly stage: ModelErrorStage; readonly code: string; readonly statusCode?: number; readonly message: string };
}

export interface ModelDownloadProgress {
  readonly modelId: CascadedModelId;
  readonly file: string;
  readonly fileIndex: number;
  readonly fileCount: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number;
}

export interface StatFsResult {
  readonly bavail: number | bigint;
  readonly bsize: number | bigint;
}

export interface ModelManagerOptions {
  readonly baseDir: string;
  readonly diskSpaceMarginBytes?: number;
  readonly stallTimeoutMs?: number;
  readonly manifests?: Partial<Record<CascadedModelId, ModelManifest>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly statfs?: (path: string) => Promise<StatFsResult>;
  readonly redactSecrets?: (value: string) => string;
}

export interface DownloadModelOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ModelDownloadProgress) => void;
}

export const DISK_SPACE_MARGIN_BYTES = 100 * 1024 * 1024;
export const DEFAULT_STALL_TIMEOUT_MS = 30_000;

const SV_BASE = "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca476";
const ZF_MS = "https://www.modelscope.cn/models/pkufool/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/d8cac598";
const ZF_HF = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/98590b7e";
const zf = (filename: string, bytes: number, sha256: string): ModelAssetSpec => ({
  filename, bytes, sha256, url: `${ZF_MS}/${filename}`, fallbackUrl: `${ZF_HF}/${filename}`,
});

export const CASCADED_MODEL_MANIFESTS: Readonly<Record<CascadedModelId, ModelManifest>> = {
  sensevoice: {
    id: "sensevoice",
    label: "SenseVoiceSmall INT8",
    totalBytes: 241_357_257,
    files: [
      { filename: "model.int8.onnx", bytes: 239_233_841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51", url: `${SV_BASE}/model.int8.onnx` },
      { filename: "tokens.txt", bytes: 315_894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc", url: `${SV_BASE}/tokens.txt` },
      { filename: "silero_vad.onnx", bytes: 1_807_522, sha256: "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28", url: "https://www.modelscope.cn/models/pengzhendong/silero-vad/resolve/370539c7/v4/silero_vad.onnx" },
    ],
  },
  zipformer: {
    id: "zipformer",
    label: "Streaming Zipformer Bilingual",
    totalBytes: 198_270_793,
    files: [
      zf("encoder-epoch-99-avg-1.int8.onnx", 181_895_032, "8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b"),
      zf("decoder-epoch-99-avg-1.int8.onnx", 13_091_040, "1a70c593d71e53f023f5f55b0b4cfff5055abb786ee3992e5f63dc2e273cc4fa"),
      zf("joiner-epoch-99-avg-1.int8.onnx", 3_228_404, "1ed689c5ed19dbaa725d9d9191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0"),
      zf("tokens.txt", 56_317, "a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3"),
    ],
  },
};

const SECRET_QUERY_RE = /([?&](?:token|key|api_key|apikey|secret|auth|sig|signature|password)=)[^&#\s]+/gi;
const BASIC_AUTH_URL_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi;

function defaultRedact(value: string, custom?: (text: string) => string): string {
  const out = value.replace(SECRET_QUERY_RE, "$1[redacted]").replace(BASIC_AUTH_URL_RE, "$1[redacted]:[redacted]@").replace(BEARER_RE, "$1[redacted]");
  return custom ? custom(out) : out;
}

export class CascadedModelError extends Error {
  readonly stage: ModelErrorStage;
  readonly code: string;
  readonly statusCode?: number;
  override readonly cause?: unknown;
  constructor(stage: ModelErrorStage, code: string, message: string, options?: { statusCode?: number; cause?: unknown }) {
    super(message);
    this.name = "CascadedModelError";
    this.stage = stage;
    this.code = code;
    this.statusCode = options?.statusCode;
    this.cause = options?.cause;
  }
}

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
  private readonly diskSpaceMarginBytes: number;
  private readonly stallTimeoutMs: number;
  private readonly manifests: Record<CascadedModelId, ModelManifest>;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly statfsImpl: (path: string) => Promise<StatFsResult>;
  private readonly customRedact?: (value: string) => string;
  private readonly activeDownloads = new Map<CascadedModelId, ActiveDownload>();
  private readonly deleteQueues = new Map<CascadedModelId, Promise<void>>();
  private readonly lastErrors = new Map<CascadedModelId, ModelCardStatus["lastError"]>();

  constructor(options: ModelManagerOptions) {
    this.baseDir = options.baseDir;
    this.diskSpaceMarginBytes = options.diskSpaceMarginBytes ?? DISK_SPACE_MARGIN_BYTES;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.manifests = {
      sensevoice: options.manifests?.sensevoice ?? CASCADED_MODEL_MANIFESTS.sensevoice,
      zipformer: options.manifests?.zipformer ?? CASCADED_MODEL_MANIFESTS.zipformer,
    };
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.statfsImpl = options.statfs ?? ((target) => fsPromises.statfs(target));
    this.customRedact = options.redactSecrets;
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
    const [sensevoice, zipformer] = await Promise.all([this.status("sensevoice"), this.status("zipformer")]);
    return { sensevoice, zipformer };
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
    const active: ActiveDownload = { controller, promise: Promise.resolve(), deleteRequested: false };
    active.promise = this.executeDownload(modelId, active, options.onProgress)
      .catch((error) => {
        const wrapped = this.wrapError("model.download", error, "ERR_MODEL_DOWNLOAD");
        this.lastErrors.set(modelId, { stage: wrapped.stage, code: wrapped.code, ...(wrapped.statusCode !== undefined ? { statusCode: wrapped.statusCode } : {}), message: wrapped.message });
        throw wrapped;
      })
      .finally(() => { externalSignal?.removeEventListener("abort", onExternalAbort); if (this.activeDownloads.get(modelId) === active) this.activeDownloads.delete(modelId); });
    this.activeDownloads.set(modelId, active);
    await active.promise;
    return this.status(modelId);
  }

  async cancel(modelId: CascadedModelId): Promise<void> {
    const active = this.activeDownloads.get(modelId);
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
      await fsPromises.rm(this.modelDir(modelId), { recursive: true, force: true });
      await fsPromises.rm(this.stagingDir(modelId), { recursive: true, force: true });
      this.lastErrors.delete(modelId);
    });
    this.deleteQueues.set(modelId, task);
    try { await task; } finally { if (this.deleteQueues.get(modelId) === task) this.deleteQueues.delete(modelId); }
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

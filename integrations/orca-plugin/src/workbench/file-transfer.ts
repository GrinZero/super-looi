import type { OrcaFrameApi } from "orca/frame";
import { DOWNLOAD_BYTES_LIMIT } from "./view-model.ts";

export interface DownloadProgress {
  readonly loadedBytes: number;
  readonly totalBytes: number;
}

export function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function downloadWorkspaceFile(
  api: OrcaFrameApi,
  options: {
    readonly path: string;
    readonly sizeBytes?: number;
    readonly cachedText?: string;
    readonly cachedComplete?: boolean;
    readonly signal?: AbortSignal;
    readonly onProgress?: (progress: DownloadProgress) => void;
  },
): Promise<{ status: "saved" | "cancelled" }> {
  if (!api.files?.saveAs) {
    throw new Error("[stage=workbench.download code=ERR_FILES_UNAVAILABLE] 当前宿主环境不支持 files.saveAs 导出");
  }
  const suggestedName = options.path.split("/").pop() || "download.bin";

  if (options.cachedText !== undefined && options.cachedComplete) {
    const encoded = new TextEncoder().encode(options.cachedText);
    options.onProgress?.({ loadedBytes: encoded.byteLength, totalBytes: encoded.byteLength });
    return api.files.saveAs({
      suggestedName,
      mimeType: options.path.endsWith(".md") ? "text/markdown" : "text/plain",
      data: options.cachedText,
    });
  }

  if (options.sizeBytes !== undefined && options.sizeBytes > DOWNLOAD_BYTES_LIMIT) {
    throw new Error(`[stage=workbench.download code=ERR_FILE_TOO_LARGE] 文件超过 64 MiB 单次下载上限`);
  }

  const chunkSize = 1_048_576;
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let totalBytes = options.sizeBytes ?? 0;

  while (true) {
    if (options.signal?.aborted) {
      return { status: "cancelled" };
    }
    let res;
    try {
      res = await api.plugin.request("mobile.workspace.readChunk", {
        path: options.path,
        offset,
        length: chunkSize,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("ERR_UNKNOWN_METHOD")) {
        throw new Error(
          "[stage=mobile.workspace.readChunk code=ERR_MOBILE_UPGRADE_REQUIRED] 当前连接的手机端尚未更新分片下载接口，请重启手机端应用后重试",
        );
      }
      throw error;
    }

    const bytes = decodeBase64Bytes(res.base64);
    totalBytes = res.totalBytes;
    if (bytes.byteLength > 0) {
      chunks.push(bytes);
      offset += bytes.byteLength;
    }
    options.onProgress?.({ loadedBytes: offset, totalBytes });
    if (res.eof || bytes.byteLength === 0) break;
  }

  if (options.signal?.aborted) {
    return { status: "cancelled" };
  }

  const assembled = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    assembled.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return api.files.saveAs({
    suggestedName,
    mimeType: "application/octet-stream",
    data: assembled.buffer,
  });
}

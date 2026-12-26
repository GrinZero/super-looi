import type { LangfuseTracer } from "@super-looi/runtime/telemetry";
import type { VoiceAudioPort } from "../types.js";

export type CascadedLocalAsrModelId = "sensevoice" | "whisper-small" | "whisper-turbo";
export type CascadedModelId = CascadedLocalAsrModelId | "zipformer";
export type ModelErrorStage = "model.disk_space" | "model.download" | "model.verify";
export type ModelInstallState = "not_installed" | "partial" | "downloading" | "verifying" | "ready";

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
  readonly state?: "downloading" | "verifying";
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
  readonly audio?: VoiceAudioPort;
  readonly diskSpaceMarginBytes?: number;
  readonly stallTimeoutMs?: number;
  readonly manifests?: Partial<Record<CascadedModelId, ModelManifest>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly statfs?: (path: string) => Promise<StatFsResult>;
  readonly redactSecrets?: (value: string) => string;
  readonly tracer?: LangfuseTracer;
}

export interface DownloadModelOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ModelDownloadProgress) => void;
}

export const DISK_SPACE_MARGIN_BYTES = 100 * 1024 * 1024;
export const DEFAULT_STALL_TIMEOUT_MS = 30_000;

const SV_BASE = "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca476";
const WS_HF = "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-small/resolve/8f3c18b358db4d1f2fc1eae49d75cd20989e4309";
const WT_HF = "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-turbo/resolve/2ca6ff69fc878651b770880507669577ac41c2ff";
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
  "whisper-small": {
    id: "whisper-small",
    label: "Whisper Small INT8",
    totalBytes: 375_485_327,
    files: [
      { filename: "encoder.int8.onnx", bytes: 112_442_483, sha256: "4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9", url: `${WS_HF}/small-encoder.int8.onnx` },
      { filename: "decoder.int8.onnx", bytes: 262_226_114, sha256: "acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee", url: `${WS_HF}/small-decoder.int8.onnx` },
      { filename: "tokens.txt", bytes: 816_730, sha256: "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126", url: `${WS_HF}/small-tokens.txt` },
    ],
  },
  "whisper-turbo": {
    id: "whisper-turbo",
    label: "Whisper Large-v3-Turbo INT8",
    totalBytes: 1_036_613_791,
    files: [
      { filename: "encoder.int8.onnx", bytes: 674_716_297, sha256: "b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b", url: `${WT_HF}/turbo-encoder.int8.onnx` },
      { filename: "decoder.int8.onnx", bytes: 361_080_764, sha256: "20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547", url: `${WT_HF}/turbo-decoder.int8.onnx` },
      { filename: "tokens.txt", bytes: 816_730, sha256: "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126", url: `${WT_HF}/turbo-tokens.txt` },
    ],
  },
  zipformer: {
    id: "zipformer",
    label: "Streaming Zipformer Bilingual",
    totalBytes: 198_270_793,
    files: [
      zf("encoder-epoch-99-avg-1.int8.onnx", 181_895_032, "8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b"),
      zf("decoder-epoch-99-avg-1.int8.onnx", 13_091_040, "1a70c593d71e53f023f5f55b0b4cfff5055abb786ee3992e5f63dc2e273cc4fa"),
      zf("joiner-epoch-99-avg-1.int8.onnx", 3_228_404, "1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0"),
      zf("tokens.txt", 56_317, "a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3"),
    ],
  },
};

const SECRET_QUERY_RE = /([?&](?:token|key|api_key|apikey|secret|auth|sig|signature|password)=)[^&#\s]+/gi;
const BASIC_AUTH_URL_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi;

export function defaultRedact(value: string, custom?: (text: string) => string): string {
  const out = value.replace(SECRET_QUERY_RE, "$1[redacted]").replace(BASIC_AUTH_URL_RE, "$1[redacted]:[redacted]@").replace(BEARER_RE, "$1[redacted]");
  return custom ? custom(out) : out;
}

/** Structured failure preserving the failing model stage, code, and HTTP status. */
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

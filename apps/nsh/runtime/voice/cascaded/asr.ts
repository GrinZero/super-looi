import type { CascadedVoiceConfig } from "../credentials.js";
import type { CascadedAudioEvent, VoiceAudioPort } from "../types.js";

export type CascadedAsrStage = "asr.local" | "asr.cloud";

export interface AsrPartialEvent {
  readonly text: string;
  readonly isEndpoint: boolean;
  readonly durationMs: number;
}

export interface AsrBackendOptions {
  readonly audio: VoiceAudioPort;
  readonly config: () => CascadedVoiceConfig;
  readonly fetch?: typeof globalThis.fetch;
  readonly redactSecrets?: (text: string) => string;
}

export class CascadedStageError extends Error {
  readonly stage: string;
  readonly code?: string;
  readonly statusCode?: number;
  override readonly cause?: unknown;

  constructor(
    stage: string,
    message: string,
    options?: {
      readonly code?: string;
      readonly statusCode?: number;
      readonly cause?: unknown;
    },
  ) {
    super(message);
    this.name = "CascadedStageError";
    this.stage = stage;
    this.code = options?.code;
    this.statusCode = options?.statusCode;
    this.cause = options?.cause;
  }
}

const DEFAULT_OPENAI_ASR_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_CLOUD_ASR_MODEL = "whisper-1";

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === "AbortError" || code === "ABORT_ERR";
}

/** Ensures raw PCM16LE audio is wrapped in a valid 44-byte RIFF/WAV header for multipart upload. */
export function ensureWavBytes(wavOrPcm: Uint8Array, sampleRate: number): Uint8Array {
  if (
    wavOrPcm.byteLength >= 12 &&
    wavOrPcm[0] === 0x52 && // R
    wavOrPcm[1] === 0x49 && // I
    wavOrPcm[2] === 0x46 && // F
    wavOrPcm[3] === 0x46 && // F
    wavOrPcm[8] === 0x57 && // W
    wavOrPcm[9] === 0x41 && // A
    wavOrPcm[10] === 0x56 && // V
    wavOrPcm[11] === 0x45 // E
  ) {
    return wavOrPcm;
  }

  const dataBytes = wavOrPcm.byteLength - (wavOrPcm.byteLength % 2);
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);

  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + dataBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, dataBytes, true);
  out.set(wavOrPcm.subarray(0, dataBytes), 44);
  return out;
}

function resolveCloudAsrUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim() || DEFAULT_OPENAI_ASR_BASE_URL;
  const normalized = trimmed.replace(/\/+$/, "");
  if (normalized.endsWith("/audio/transcriptions")) {
    return normalized;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      return `${normalized}/v1/audio/transcriptions`;
    }
  } catch {
    // Fall back to direct suffix append when caller supplies a non-standard URL string.
  }
  return `${normalized}/audio/transcriptions`;
}

function parseLocalAsrError(error: unknown, redact: (s: string) => string): CascadedStageError {
  if (error instanceof CascadedStageError) return error;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const explicit = /^asr\.local:([^:]+):(.*)$/.exec(rawMessage.trim());
  if (explicit) {
    return new CascadedStageError(
      "asr.local",
      redact(explicit[2]?.trim() || rawMessage),
      { code: explicit[1]?.trim() || "ERR_LOCAL_ASR", cause: error },
    );
  }
  const info = error && typeof error === "object" ? (error as { code?: unknown; stage?: unknown }) : undefined;
  const code = typeof info?.code === "string" && info.code ? info.code : "ERR_LOCAL_ASR";
  return new CascadedStageError("asr.local", redact(rawMessage), { code, cause: error });
}

function extractCloudErrorMeta(bodyText: string, status: number): { code: string; message: string } {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: unknown; code?: unknown; type?: unknown }; message?: unknown };
      const errObj = parsed.error;
      const code =
        (typeof errObj?.code === "string" && errObj.code) ||
        (typeof errObj?.type === "string" && errObj.type) ||
        `HTTP_${status}`;
      const message =
        (typeof errObj?.message === "string" && errObj.message) ||
        (typeof parsed.message === "string" && parsed.message) ||
        trimmed;
      return { code, message };
    } catch {
      return { code: `HTTP_${status}`, message: trimmed };
    }
  }
  return { code: `HTTP_${status}`, message: `Cloud ASR request failed with HTTP ${status}` };
}

/**
 * Unified ASR facade supporting offline SenseVoice via `VoiceAudioPort.transcribeLocal`,
 * OpenAI-compatible `/v1/audio/transcriptions` multipart upload, and streaming partial events.
 */
export class AsrBackend {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly partialListeners = new Set<(event: AsrPartialEvent) => void>();

  constructor(private readonly options: AsrBackendOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private redact(text: string, secret = ""): string {
    let out = secret ? text.replaceAll(secret, "[redacted]") : text;
    if (this.options.redactSecrets) out = this.options.redactSecrets(out);
    return out;
  }

  subscribePartials(listener: (event: AsrPartialEvent) => void): () => void {
    this.partialListeners.add(listener);
    return () => {
      this.partialListeners.delete(listener);
    };
  }

  prewarmLocal(): void {
    if (this.options.config().asrMode === "local") {
      this.options.audio.prewarmLocalAsr?.();
    }
  }

  ingestPartialEvent(event: CascadedAudioEvent): void {
    if (event.kind !== "streaming_partial") return;
    const payload: AsrPartialEvent = {
      text: event.text,
      isEndpoint: event.isEndpoint,
      durationMs: event.durationMs,
    };
    for (const listener of this.partialListeners) {
      try {
        listener(payload);
      } catch {
        // Isolate subscriber listener errors from the audio tick loop.
      }
    }
  }

  async transcribe(
    wavOrPcm: Uint8Array,
    sampleRate = 16000,
    options?: { readonly signal?: AbortSignal; readonly language?: string },
  ): Promise<string> {
    if (options?.signal?.aborted) {
      throw new CascadedStageError(
        this.options.config().asrMode === "cloud" ? "asr.cloud" : "asr.local",
        "ASR request aborted",
        { code: "ERR_ASR_ABORTED" },
      );
    }

    const cfg = this.options.config();
    if (cfg.asrMode === "cloud") {
      return this.transcribeCloud(wavOrPcm, sampleRate, cfg, options);
    }
    return this.transcribeLocal(wavOrPcm, sampleRate, options?.signal);
  }

  private async transcribeLocal(
    wavOrPcm: Uint8Array,
    sampleRate: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (typeof this.options.audio.transcribeLocal !== "function") {
      throw new CascadedStageError(
        "asr.local",
        "Native local ASR (transcribeLocal) is unavailable on VoiceAudioPort",
        { code: "ERR_LOCAL_ASR_UNAVAILABLE" },
      );
    }
    try {
      const text = await this.options.audio.transcribeLocal(wavOrPcm, sampleRate);
      if (signal?.aborted) {
        throw new CascadedStageError("asr.local", "Local ASR request aborted", {
          code: "ERR_ASR_ABORTED",
        });
      }
      return text.trim();
    } catch (error) {
      if (signal?.aborted) {
        throw new CascadedStageError("asr.local", "Local ASR request aborted", {
          code: "ERR_ASR_ABORTED",
          cause: error,
        });
      }
      throw parseLocalAsrError(error, (s) => this.redact(s));
    }
  }

  private async transcribeCloud(
    wavOrPcm: Uint8Array,
    sampleRate: number,
    cfg: CascadedVoiceConfig,
    options?: { readonly signal?: AbortSignal; readonly language?: string },
  ): Promise<string> {
    const apiKey = cfg.cloudAsrApiKey.trim();
    if (!apiKey) {
      throw new CascadedStageError(
        "asr.cloud",
        "Cloud ASR API key is not configured",
        { code: "ERR_CLOUD_ASR_UNCONFIGURED" },
      );
    }

    const url = resolveCloudAsrUrl(cfg.cloudAsrBaseUrl);
    const wavBytes = ensureWavBytes(wavOrPcm, sampleRate);
    const wavCopy = new Uint8Array(wavBytes.byteLength);
    wavCopy.set(wavBytes);

    const form = new FormData();
    form.append("file", new Blob([wavCopy], { type: "audio/wav" }), "utterance.wav");
    form.append("model", cfg.cloudAsrModel.trim() || DEFAULT_CLOUD_ASR_MODEL);
    if (options?.language) {
      const lang = options.language.split("-")[0]?.trim();
      if (lang) form.append("language", lang);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: options?.signal,
      });
    } catch (error) {
      if (isAbortError(error, options?.signal)) {
        throw new CascadedStageError("asr.cloud", "Cloud ASR request aborted", {
          code: "ERR_ASR_ABORTED",
          cause: error,
        });
      }
      const errObj = error as { code?: unknown; message?: unknown } | undefined;
      throw new CascadedStageError(
        "asr.cloud",
        this.redact(error instanceof Error ? error.message : String(error), apiKey),
        {
          code: typeof errObj?.code === "string" && errObj.code ? errObj.code : "ERR_CLOUD_ASR_NETWORK",
          cause: error,
        },
      );
    }

    const rawBody = await response.text().catch(() => "");
    if (!response.ok) {
      const meta = extractCloudErrorMeta(rawBody, response.status);
      throw new CascadedStageError(
        "asr.cloud",
        this.redact(meta.message, apiKey),
        { code: meta.code, statusCode: response.status },
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/plain") && !rawBody.trim().startsWith("{")) {
      return rawBody.trim();
    }
    try {
      const parsed = JSON.parse(rawBody) as { text?: unknown };
      if (typeof parsed.text !== "string") {
        throw new CascadedStageError(
          "asr.cloud",
          "Cloud ASR response missing string `text` field",
          { code: "ERR_CLOUD_ASR_INVALID_RESPONSE", statusCode: response.status },
        );
      }
      return parsed.text.trim();
    } catch (error) {
      if (error instanceof CascadedStageError) throw error;
      throw new CascadedStageError(
        "asr.cloud",
        `Cloud ASR returned invalid JSON (${this.redact(rawBody.slice(0, 200), apiKey)})`,
        { code: "ERR_CLOUD_ASR_INVALID_RESPONSE", statusCode: response.status, cause: error },
      );
    }
  }
}

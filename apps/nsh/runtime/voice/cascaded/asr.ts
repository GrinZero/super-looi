import type { CascadedVoiceConfig } from "../credentials.js";
import { composeTimeoutSignal } from "../timeout.js";
import type { CascadedAudioEvent, VoiceAudioPort } from "../types.js";

const ASR_TIMEOUT_MS = 25_000;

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

function writeUint32LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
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
  // RIFF + size + WAVEfmt 
  out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46;
  writeUint32LE(out, 4, 36 + dataBytes);
  out[8] = 0x57; out[9] = 0x41; out[10] = 0x56; out[11] = 0x45;
  out[12] = 0x66; out[13] = 0x6d; out[14] = 0x74; out[15] = 0x20;
  out[16] = 16; // PCM fmt chunk size
  out[20] = 1;  // PCM format = 1
  out[22] = 1;  // mono channels = 1
  writeUint32LE(out, 24, sampleRate);
  writeUint32LE(out, 28, sampleRate * 2); // byteRate = sampleRate * 1 * 2
  out[32] = 2;  // blockAlign = 2
  out[34] = 16; // bitsPerSample = 16
  // data + size
  out[36] = 0x64; out[37] = 0x61; out[38] = 0x74; out[39] = 0x61;
  writeUint32LE(out, 40, dataBytes);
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
    options?: { readonly signal?: AbortSignal; readonly language?: string; readonly utteranceId?: string },
  ): Promise<string> {
    if (options?.signal?.aborted) {
      if (options.utteranceId) this.options.audio.cancelLocalAsr?.(options.utteranceId);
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
    if (options?.utteranceId && typeof this.options.audio.awaitLocalAsr === "function") {
      return this.transcribeLocalDirect(options.utteranceId, options.signal);
    }
    return this.transcribeLocal(wavOrPcm, sampleRate, options?.signal);
  }

  private async transcribeLocalDirect(utteranceId: string, signal?: AbortSignal): Promise<string> {
    const awaitLocalAsr = this.options.audio.awaitLocalAsr;
    if (typeof awaitLocalAsr !== "function") {
      throw new CascadedStageError(
        "asr.local",
        "Native local ASR (awaitLocalAsr) is unavailable on VoiceAudioPort",
        { code: "ERR_LOCAL_ASR_UNAVAILABLE" },
      );
    }
    if (signal?.aborted) {
      this.options.audio.cancelLocalAsr?.(utteranceId);
      throw new CascadedStageError("asr.local", "Local ASR request aborted", {
        code: "ERR_ASR_ABORTED",
      });
    }
    const timeout = composeTimeoutSignal(ASR_TIMEOUT_MS, signal);
    let abortReject: ((err: Error) => void) | undefined;
    const onAbort = () => {
      this.options.audio.cancelLocalAsr?.(utteranceId);
      if (timeout.timedOut()) {
        abortReject?.(
          new CascadedStageError("asr.local", `Local ASR timed out after ${ASR_TIMEOUT_MS}ms`, {
            code: "ETIMEDOUT",
          }),
        );
      } else {
        abortReject?.(
          new CascadedStageError("asr.local", "Local ASR request aborted", {
            code: "ERR_ASR_ABORTED",
          }),
        );
      }
    };
    const abortPromise = new Promise<never>((_, reject) => {
      abortReject = reject;
      if (timeout.signal.aborted) onAbort();
      else timeout.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const localPromise = awaitLocalAsr(utteranceId);
      localPromise.catch(() => {});
      const text = await Promise.race([localPromise, abortPromise]);
      if (signal?.aborted) {
        throw new CascadedStageError("asr.local", "Local ASR request aborted", {
          code: "ERR_ASR_ABORTED",
        });
      }
      return text.trim();
    } catch (error) {
      if (error instanceof CascadedStageError) throw error;
      if (signal?.aborted) {
        throw new CascadedStageError("asr.local", "Local ASR request aborted", {
          code: "ERR_ASR_ABORTED",
          cause: error,
        });
      }
      throw parseLocalAsrError(error, (s) => this.redact(s));
    } finally {
      timeout.signal.removeEventListener("abort", onAbort);
      timeout.cleanup();
    }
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
    if (signal?.aborted) {
      throw new CascadedStageError("asr.local", "Local ASR request aborted", {
        code: "ERR_ASR_ABORTED",
      });
    }
    const timeout = composeTimeoutSignal(ASR_TIMEOUT_MS, signal);
    let abortReject: ((err: Error) => void) | undefined;
    const onAbort = () => {
      if (timeout.timedOut()) {
        abortReject?.(
          new CascadedStageError("asr.local", `Local ASR timed out after ${ASR_TIMEOUT_MS}ms`, {
            code: "ETIMEDOUT",
          }),
        );
      } else {
        abortReject?.(
          new CascadedStageError("asr.local", "Local ASR request aborted", {
            code: "ERR_ASR_ABORTED",
          }),
        );
      }
    };
    const abortPromise = new Promise<never>((_, reject) => {
      abortReject = reject;
      if (timeout.signal.aborted) onAbort();
      else timeout.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const localPromise = this.options.audio.transcribeLocal(wavOrPcm, sampleRate);
      localPromise.catch(() => {});
      const text = await Promise.race([localPromise, abortPromise]);
      if (signal?.aborted) {
        throw new CascadedStageError("asr.local", "Local ASR request aborted", {
          code: "ERR_ASR_ABORTED",
        });
      }
      return text.trim();
    } catch (error) {
      if (error instanceof CascadedStageError) throw error;
      if (signal?.aborted) {
        throw new CascadedStageError("asr.local", "Local ASR request aborted", {
          code: "ERR_ASR_ABORTED",
          cause: error,
        });
      }
      throw parseLocalAsrError(error, (s) => this.redact(s));
    } finally {
      timeout.signal.removeEventListener("abort", onAbort);
      timeout.cleanup();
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
    const blobPart: Uint8Array<ArrayBuffer> =
      wavBytes.buffer instanceof ArrayBuffer
        ? (wavBytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(wavBytes);

    const form = new FormData();
    form.append("file", new Blob([blobPart], { type: "audio/wav" }), "utterance.wav");
    form.append("model", cfg.cloudAsrModel.trim() || DEFAULT_CLOUD_ASR_MODEL);
    if (options?.language) {
      const lang = options.language.split("-")[0]?.trim();
      if (lang) form.append("language", lang);
    }

    const timeout = composeTimeoutSignal(ASR_TIMEOUT_MS, options?.signal);
    let response: Awaited<ReturnType<typeof globalThis.fetch>>;
    let rawBody = "";
    try {
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
          signal: timeout.signal,
        });
      } catch (error) {
        if (timeout.timedOut()) {
          throw new CascadedStageError("asr.cloud", `Cloud ASR request timed out after ${ASR_TIMEOUT_MS}ms`, {
            code: "ETIMEDOUT",
            cause: error,
          });
        }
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
      if (!response.ok) {
        rawBody = await response.text().catch(() => "");
      } else {
        try {
          rawBody = await response.text();
        } catch (error) {
          if (timeout.timedOut()) {
            throw new CascadedStageError("asr.cloud", `Cloud ASR response timed out after ${ASR_TIMEOUT_MS}ms`, {
              code: "ETIMEDOUT",
              cause: error,
            });
          }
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
      }
    } finally {
      timeout.cleanup();
    }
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

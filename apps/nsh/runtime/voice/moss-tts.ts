import { downsamplePcm48To24k } from "@super-looi/runtime/voice";
import { MOSS_DEFAULT_VOICE_ID } from "../../voice-defaults.js";
import { resamplePcm16LeMono } from "./cascaded/tts-audio.js";

export const MOSS_TTS_FALLBACK_MODEL = "moss-tts-2.0-flash-preview";
export const MOSS_TTS_STAGE = "tts.moss";

const DEFAULT_MOSS_TTS_URL = "https://api.mosi.cn/v1/audio/speech";
const DEFAULT_SAMPLE_RATE = 48_000;
const DEFAULT_CHANNELS = 2;
const TARGET_SAMPLE_RATE = 24_000;
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 15_000;

export class MossTtsError extends Error {
  readonly stage = MOSS_TTS_STAGE;
  readonly code: string;
  readonly statusCode?: number;

  constructor(
    message: string,
    options: { readonly code: string; readonly statusCode?: number; readonly cause?: unknown },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MossTtsError";
    this.code = options.code;
    this.statusCode = options.statusCode;
  }
}

export interface MossTtsStreamOptions {
  /** Realtime WebSocket URL (used to derive the matching HTTPS `/v1/audio/speech` endpoint). */
  readonly realtimeUrl?: string;
  readonly apiKey: string;
  readonly voiceId?: string;
  readonly model?: string;
  readonly text: string;
  readonly signal?: AbortSignal;
  readonly firstByteTimeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly redactSecrets?: (text: string) => string;
  readonly onPcm24kChunk: (pcm24k: Uint8Array) => void | Promise<void>;
}

export interface MossTtsStreamResult {
  readonly totalBytes: number;
  readonly sampleRate: number;
  readonly channels: number;
}

/** Derives the MOSS HTTP TTS endpoint from the configured realtime WebSocket URL. */
export function resolveMossTtsUrl(realtimeUrl?: string): string {
  const trimmed = realtimeUrl?.trim();
  if (!trimmed) return DEFAULT_MOSS_TTS_URL;
  try {
    const parsed = new URL(trimmed);
    const protocol =
      parsed.protocol === "ws:" || parsed.protocol === "http:" ? "http:" : "https:";
    return `${protocol}//${parsed.host}/v1/audio/speech`;
  } catch {
    return DEFAULT_MOSS_TTS_URL;
  }
}

function sanitize(raw: string, apiKey: string, redact?: (text: string) => string): string {
  let out = redact ? redact(raw) : raw;
  const trimmedKey = apiKey.trim();
  if (trimmedKey) out = out.split(trimmedKey).join("[redacted]");
  return out;
}

function parsePositiveIntHeader(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseHttpError(bodyText: string, status: number): { code: string; message: string } {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { code?: unknown; type?: unknown; message?: unknown };
        message?: unknown;
      };
      const errObj = parsed.error;
      const code =
        (typeof errObj?.code === "string" && errObj.code.trim()) ||
        (typeof errObj?.type === "string" && errObj.type.trim()) ||
        `HTTP_${status}`;
      const message =
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof parsed.message === "string" && parsed.message.trim()) ||
        trimmed;
      return { code, message };
    } catch {
      return { code: `HTTP_${status}`, message: trimmed };
    }
  }
  return { code: `HTTP_${status}`, message: `MOSS TTS request failed with HTTP ${status}` };
}

function downmixStereoInt16ToMono(stereo: Uint8Array): Uint8Array {
  const frames = stereo.byteLength >> 2;
  if (frames <= 0) return new Uint8Array(0);
  const out = new Uint8Array(frames * 2);
  const src = new DataView(stereo.buffer, stereo.byteOffset, frames * 4);
  const dst = new DataView(out.buffer);
  for (let i = 0; i < frames; i++) {
    const left = src.getInt16(i * 4, true);
    const right = src.getInt16(i * 4 + 2, true);
    dst.setInt16(i * 2, (left + right + 1) >> 1, true);
  }
  return out;
}

function convertChunkToPcm24kMono(
  alignedPcm: Uint8Array,
  sampleRate: number,
  channels: number,
): Uint8Array {
  if (alignedPcm.byteLength === 0) return alignedPcm;
  const mono = channels === 2 ? downmixStereoInt16ToMono(alignedPcm) : alignedPcm;
  if (sampleRate === TARGET_SAMPLE_RATE) return mono;
  if (sampleRate === 48_000) return downsamplePcm48To24k(mono);
  return resamplePcm16LeMono(mono, sampleRate, TARGET_SAMPLE_RATE);
}

/**
 * Streams 24 kHz mono PCM16LE from MOSS's `/v1/audio/speech` endpoint using the
 * same MOSS API key and `voice_id` UUID configured for MOSS Live.
 */
export async function synthesizeMossTtsStream(
  options: MossTtsStreamOptions,
): Promise<MossTtsStreamResult> {
  const text = options.text.trim();
  if (!text) {
    throw new MossTtsError("MOSS TTS text is empty", { code: "ERR_EMPTY_SPEECH" });
  }
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new MossTtsError("MOSS API key is missing", { code: "ERR_MOSS_KEY_MISSING" });
  }
  if (options.signal?.aborted) {
    throw new MossTtsError("MOSS TTS aborted", { code: "ERR_TTS_ABORTED" });
  }

  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const url = resolveMossTtsUrl(options.realtimeUrl);
  const voiceId = options.voiceId?.trim() || MOSS_DEFAULT_VOICE_ID;
  const model = options.model?.trim() || MOSS_TTS_FALLBACK_MODEL;

  const controller = new AbortController();
  let timedOut = false;
  const firstByteTimeoutMs = Math.max(
    1_000,
    options.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  );
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const armReadTimer = () => {
    clearFirstByteTimer();
    firstByteTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, firstByteTimeoutMs);
    (firstByteTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  };
  let firstByteTimer: ReturnType<typeof setTimeout> | undefined;
  const clearFirstByteTimer = () => {
    if (firstByteTimer) {
      clearTimeout(firstByteTimer);
      firstByteTimer = undefined;
    }
  };
  armReadTimer();

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          input: text,
          voice_id: voiceId,
          response_format: "pcm",
          stream: true,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new MossTtsError("MOSS TTS aborted", { code: "ERR_TTS_ABORTED", cause: error });
      }
      if (timedOut) {
        throw new MossTtsError(
          `MOSS TTS did not respond within ${firstByteTimeoutMs}ms`,
          { code: "ETIMEDOUT", cause: error },
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new MossTtsError(sanitize(message || "MOSS TTS network request failed", apiKey, options.redactSecrets), {
        code: "ERR_NETWORK",
        cause: error,
      });
    }

    if (!response.ok) {
      clearFirstByteTimer();
      let errorBody = "";
      try {
        errorBody = await response.text();
      } catch {
        // Preserve HTTP status even if reading the error body fails.
      }
      const meta = parseHttpError(errorBody, response.status);
      throw new MossTtsError(sanitize(meta.message, apiKey, options.redactSecrets), {
        code: meta.code,
        statusCode: response.status,
      });
    }

    const sampleRate = parsePositiveIntHeader(response.headers.get("x-sample-rate"), DEFAULT_SAMPLE_RATE);
    const channels = parsePositiveIntHeader(response.headers.get("x-channels"), DEFAULT_CHANNELS);
    if (channels !== 1 && channels !== 2) {
      throw new MossTtsError(`Unsupported MOSS TTS channel count: ${channels}`, {
        code: "ERR_UNSUPPORTED_AUDIO_FORMAT",
      });
    }
    const bitDepth = parsePositiveIntHeader(response.headers.get("x-bit-depth"), 16);
    if (bitDepth !== 16) {
      throw new MossTtsError(`Unsupported MOSS TTS bit depth: ${bitDepth}`, {
        code: "ERR_UNSUPPORTED_AUDIO_FORMAT",
      });
    }

    // Align slices to complete multi-channel sample frames (and 2-frame pairs for exact 48k -> 24k decimation).
    const frameAlignment = channels * 2 * (sampleRate === 48_000 ? 2 : 1);
    let carry = new Uint8Array(0);
    let totalBytes = 0;

    const emitRaw = async (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      let combined: Uint8Array;
      if (carry.byteLength > 0) {
        combined = new Uint8Array(carry.byteLength + chunk.byteLength);
        combined.set(carry, 0);
        combined.set(chunk, carry.byteLength);
      } else {
        combined = chunk;
      }
      const alignedLength = combined.byteLength - (combined.byteLength % frameAlignment);
      if (alignedLength > 0) {
        const pcm24k = convertChunkToPcm24kMono(
          combined.subarray(0, alignedLength),
          sampleRate,
          channels,
        );
        if (pcm24k.byteLength > 0) {
          totalBytes += pcm24k.byteLength;
          await options.onPcm24kChunk(pcm24k);
        }
      }
      carry = alignedLength < combined.byteLength ? combined.slice(alignedLength) : new Uint8Array(0);
    };

    if (response.body) {
      reader = response.body.getReader();
      while (true) {
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (error) {
          if (options.signal?.aborted) {
            throw new MossTtsError("MOSS TTS aborted", { code: "ERR_TTS_ABORTED", cause: error });
          }
          if (timedOut) {
            throw new MossTtsError(
              `MOSS TTS timed out waiting for audio after ${firstByteTimeoutMs}ms`,
              { code: "ETIMEDOUT", cause: error },
            );
          }
          const message = error instanceof Error ? error.message : String(error);
          throw new MossTtsError(sanitize(message || "MOSS TTS stream read failed", apiKey, options.redactSecrets), {
            code: "ERR_STREAM_READ",
            cause: error,
          });
        }
        if (step.done) break;
        if (step.value && step.value.byteLength > 0) {
          armReadTimer();
          if (options.signal?.aborted) {
            throw new MossTtsError("MOSS TTS aborted", { code: "ERR_TTS_ABORTED" });
          }
          await emitRaw(step.value);
        }
      }
    } else {
      const full = new Uint8Array(await response.arrayBuffer());
      clearFirstByteTimer();
      await emitRaw(full);
    }

    clearFirstByteTimer();
    if (options.signal?.aborted) {
      throw new MossTtsError("MOSS TTS aborted", { code: "ERR_TTS_ABORTED" });
    }
    if (totalBytes === 0) {
      throw new MossTtsError("MOSS TTS returned empty audio", { code: "ERR_EMPTY_TTS_AUDIO" });
    }
    return { totalBytes, sampleRate, channels };
  } finally {
    clearFirstByteTimer();
    options.signal?.removeEventListener("abort", onParentAbort);
    if (reader) {
      void reader.cancel().catch(() => {});
    }
  }
}

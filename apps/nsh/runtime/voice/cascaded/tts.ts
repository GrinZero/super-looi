import { MINIMAX_TTS_VOICES } from "../minimax-voices.js";
import { Buffer } from "node:buffer";
import type { Vault } from "../../vault.js";

export const VOICE_TTS_BASE_URLS: Readonly<Record<string, string>> = {
  openai: "https://api.openai.com/v1",
  "minimax-cn": "https://api.minimaxi.com/anthropic",
  minimax: "https://api.minimax.io/anthropic",
  xiaomi: "https://api.xiaomimimo.com/v1",
  "xiaomi-token-plan-cn": "https://token-plan-cn.xiaomimimo.com/v1",
  "xiaomi-token-plan-sgp": "https://token-plan-sgp.xiaomimimo.com/v1",
  "xiaomi-token-plan-ams": "https://token-plan-ams.xiaomimimo.com/v1",
};
import type { CascadedVoiceConfig, VoiceCredentialStore } from "../credentials.js";
import { composeTimeoutSignal, type ComposedTimeoutSignal } from "../timeout.js";
import type { VoiceAudioPort } from "../types.js";
import { CascadedStageError, isAbortError } from "./asr.js";

const TTS_REQUEST_TIMEOUT_MS = 25_000;
const TTS_BODY_TIMEOUT_MS = 25_000;
const SYSTEM_TTS_MIN_TIMEOUT_MS = 8_000;
const SYSTEM_TTS_MAX_TIMEOUT_MS = 45_000;
import { createTrailingSilencePcm24k, parseWavToPcm24k, resamplePcm16LeMono, SHORT_REPLY_MIN_MS, TtsSynthesisQueue } from "./tts-audio.js";

export { createTrailingSilencePcm24k, parseWavToPcm24k, resamplePcm16LeMono, SHORT_REPLY_MIN_MS, TtsSynthesisQueue };

export type TtsStage = "tts.local" | "tts.mimo" | "tts.minimax" | "tts.openai" | "tts.custom" | "tts.system";
export type ResolvedTtsChannel = "local" | "mimo" | "minimax" | "openai" | "custom" | "system";

export interface CascadedLocalTtsPort {
  isReady(): boolean;
  isPlaybackActive?(): boolean;
  voiceSignature?(): string;
  synthesizePcm24k(
    text: string,
    options: { readonly lang?: string; readonly signal: AbortSignal },
  ): Promise<
    | { readonly ok: true; readonly pcm24k: Uint8Array }
    | {
        readonly ok: false;
        readonly cancelled: boolean;
        readonly failure?: { readonly stage: string; readonly code: string; readonly reason: string };
      }
  >;
}

export interface TtsBackendOptions {
  readonly audio: VoiceAudioPort;
  readonly vault: Vault;
  readonly credentials: VoiceCredentialStore;
  readonly config: () => CascadedVoiceConfig;
  readonly localTts?: CascadedLocalTtsPort;
  readonly fetch?: typeof globalThis.fetch;
  readonly redactSecrets?: (text: string) => string;
}

export interface ResolvedTtsTarget {
  readonly channel: ResolvedTtsChannel;
  readonly stage: TtsStage;
  readonly canDuck: boolean;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly voiceId: string;
}

const MIMO_PRESET_IDS = new Set(["mimo_default", "default_zh", "default_en"]);
const OPENAI_PRESET_IDS = new Set([
  "marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse",
]);
const MINIMAX_VOICE_ID_SET = new Set<string>(MINIMAX_TTS_VOICES.map((voice) => voice.id));
const MINIMAX_DEFAULT_VOICE_ID = MINIMAX_TTS_VOICES[0].id;

const MIMO_PROVIDER_IDS = [
  "xiaomi",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "xiaomi-token-plan-ams",
] as const;
const MINIMAX_PROVIDER_IDS = ["minimax-cn", "minimax"] as const;

function resolveSpeechEndpoint(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return normalized.endsWith("/audio/speech") ? normalized : `${normalized}/audio/speech`;
}

function extractHttpErrorMeta(bodyText: string, status: number): { code: string; message: string } {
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
  return { code: `HTTP_${status}`, message: `TTS request failed with HTTP ${status}` };
}

function pickModelCredential(
  preferredProviderId: string | undefined,
  creds: Record<string, { type?: string; key?: string }>,
  providerIds: readonly string[],
): { baseUrl: string; apiKey: string } | undefined {
  if (preferredProviderId && providerIds.includes(preferredProviderId)) {
    const preferred = creds[preferredProviderId];
    const baseUrl = VOICE_TTS_BASE_URLS[preferredProviderId];
    if (baseUrl && preferred?.type === "api_key" && typeof preferred.key === "string" && preferred.key.trim()) {
      return { baseUrl, apiKey: preferred.key.trim() };
    }
  }
  for (const providerId of providerIds) {
    if (providerId === preferredProviderId) continue;
    const cred = creds[providerId];
    const baseUrl = VOICE_TTS_BASE_URLS[providerId];
    if (baseUrl && cred?.type === "api_key" && typeof cred.key === "string" && cred.key.trim()) {
      return { baseUrl, apiKey: cred.key.trim() };
    }
  }
  return undefined;
}

function resolveTtsModelCredentials(rawModel: string): {
  mimo?: { baseUrl: string; apiKey: string };
  minimax?: { baseUrl: string; apiKey: string };
} {
  if (!rawModel) return {};
  try {
    const modelVault = JSON.parse(rawModel) as {
      version?: number;
      tiers?: { main?: { providerId?: string } };
      credentials?: Record<string, { type?: string; key?: string }>;
    };
    if (modelVault.version !== 3) return {};
    const creds = modelVault.credentials ?? {};
    const preferred = modelVault.tiers?.main?.providerId;
    return {
      mimo: pickModelCredential(preferred, creds, MIMO_PROVIDER_IDS),
      minimax: pickModelCredential(preferred, creds, MINIMAX_PROVIDER_IDS),
    };
  } catch {
    // Ignore malformed vault JSON.
    return {};
  }
}

interface CachedTtsTargetEntry {
  readonly rawModel: string;
  readonly rawVoice: string;
  readonly ttsSource: CascadedVoiceConfig["ttsSource"];
  readonly ttsVoiceId: string;
  readonly ttsCustomBaseUrl: string;
  readonly ttsCustomApiKey: string;
  readonly ttsCustomModel: string;
  readonly localTtsReady: boolean;
  readonly localTtsVoiceSig: string;
  readonly target: ResolvedTtsTarget;
}

type FetchResponse = Awaited<ReturnType<typeof globalThis.fetch>>;

/**
 * Unified TTS synthesizer supporting Xiaomi MiMo WAV, OpenAI streaming PCM,
 * custom OpenAI-compatible endpoints, and zero-cost system TTS fallback.
 */
export class TtsBackend {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly systemWaiters = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
  private systemUtteranceSeq = 0;
  private cachedTarget?: CachedTtsTargetEntry;

  constructor(private readonly options: TtsBackendOptions) {
    this.fetchImpl =
      options.fetch ??
      (((...args: Parameters<typeof globalThis.fetch>) => {
        if (typeof globalThis.fetch !== "function") {
          return Promise.reject(new Error("Global fetch is unavailable in this runtime"));
        }
        return globalThis.fetch(...args);
      }) as typeof globalThis.fetch);
  }

  private redact(text: string, secret = ""): string {
    let out = secret ? text.replaceAll(secret, "[redacted]") : text;
    if (this.options.redactSecrets) out = this.options.redactSecrets(out);
    return out;
  }

  resolveTarget(): ResolvedTtsTarget {
    const cfg = this.options.config();
    const rawModel = this.options.vault.get("model");
    const rawVoice = this.options.vault.get("voice");
    const localTtsReady = Boolean(this.options.localTts?.isReady());
    const localTtsVoiceSig = this.options.localTts?.voiceSignature?.() ?? "";
    const cached = this.cachedTarget;
    if (
      cached &&
      cached.rawModel === rawModel &&
      cached.rawVoice === rawVoice &&
      cached.ttsSource === cfg.ttsSource &&
      cached.ttsVoiceId === cfg.ttsVoiceId &&
      cached.ttsCustomBaseUrl === cfg.ttsCustomBaseUrl &&
      cached.ttsCustomApiKey === cfg.ttsCustomApiKey &&
      cached.ttsCustomModel === cfg.ttsCustomModel &&
      cached.localTtsReady === localTtsReady &&
      cached.localTtsVoiceSig === localTtsVoiceSig
    ) {
      return cached.target;
    }

    const voiceId = cfg.ttsVoiceId.trim();
    const isMiniMaxPreset = MINIMAX_VOICE_ID_SET.has(voiceId);
    const needsModelCreds = cfg.ttsSource === "mimo" || cfg.ttsSource === "minimax" || cfg.ttsSource === "auto";
    const { mimo, minimax } = needsModelCreds ? resolveTtsModelCredentials(rawModel) : {};
    const openaiKey =
      cfg.ttsSource === "openai" || cfg.ttsSource === "auto"
        ? this.options.credentials.resolveApiKey("openai").trim()
        : "";
    const customUrl = cfg.ttsCustomBaseUrl.trim();

    const buildMimo = (): ResolvedTtsTarget => {
      if (!mimo) {
        throw new CascadedStageError("tts.mimo", "Xiaomi MiMo TTS API key is not configured", {
          code: "ERR_MIMO_TTS_UNCONFIGURED",
        });
      }
      const effectiveVoice = isMiniMaxPreset || OPENAI_PRESET_IDS.has(voiceId) ? "mimo_default" : voiceId || "mimo_default";
      return {
        channel: "mimo",
        stage: "tts.mimo",
        canDuck: true,
        baseUrl: mimo.baseUrl,
        apiKey: mimo.apiKey,
        model: "mimo-v2.5-tts",
        voiceId: effectiveVoice,
      };
    };

    const buildMiniMax = (): ResolvedTtsTarget => {
      if (!minimax) {
        throw new CascadedStageError("tts.minimax", "MiniMax API key is not configured", {
          code: "ERR_MINIMAX_TTS_UNCONFIGURED",
        });
      }
      return {
        channel: "minimax",
        stage: "tts.minimax",
        canDuck: true,
        baseUrl: new URL(minimax.baseUrl).origin,
        apiKey: minimax.apiKey,
        model: "speech-2.8-turbo",
        voiceId: !voiceId || MIMO_PRESET_IDS.has(voiceId) || OPENAI_PRESET_IDS.has(voiceId)
          ? MINIMAX_DEFAULT_VOICE_ID : voiceId,
      };
    };

    const buildOpenAi = (): ResolvedTtsTarget => {
      if (!openaiKey) {
        throw new CascadedStageError("tts.openai", "OpenAI TTS API key is not configured", {
          code: "ERR_OPENAI_TTS_UNCONFIGURED",
        });
      }
      const effectiveVoice = isMiniMaxPreset || MIMO_PRESET_IDS.has(voiceId) ? "alloy" : voiceId || "alloy";
      return {
        channel: "openai",
        stage: "tts.openai",
        canDuck: true,
        baseUrl: "https://api.openai.com/v1",
        apiKey: openaiKey,
        model: "gpt-4o-mini-tts",
        voiceId: effectiveVoice,
      };
    };

    const buildCustom = (): ResolvedTtsTarget => {
      if (!customUrl) {
        throw new CascadedStageError("tts.custom", "Custom TTS baseUrl is not configured", {
          code: "ERR_CUSTOM_TTS_UNCONFIGURED",
        });
      }
      return {
        channel: "custom",
        stage: "tts.custom",
        canDuck: true,
        baseUrl: customUrl,
        apiKey: cfg.ttsCustomApiKey.trim(),
        model: cfg.ttsCustomModel.trim() || "tts-1",
        voiceId: voiceId || "alloy",
      };
    };

    const buildLocal = (): ResolvedTtsTarget => {
      if (!localTtsReady) {
        throw new CascadedStageError("tts.local", "Local offline TTS pack is not installed or ready", {
          code: "ERR_LOCAL_TTS_UNCONFIGURED",
        });
      }
      return {
        channel: "local",
        stage: "tts.local",
        canDuck: true,
        baseUrl: "",
        apiKey: "",
        model: "local",
        voiceId: localTtsVoiceSig || voiceId,
      };
    };

    const buildSystem = (): ResolvedTtsTarget => ({
      channel: "system",
      stage: "tts.system",
      canDuck: false,
      baseUrl: "",
      apiKey: "",
      model: "system",
      voiceId,
    });

    let target: ResolvedTtsTarget;
    switch (cfg.ttsSource) {
      case "local": target = buildLocal(); break;
      case "mimo": target = buildMimo(); break;
      case "minimax": target = buildMiniMax(); break;
      case "openai": target = buildOpenAi(); break;
      case "custom": target = buildCustom(); break;
      case "system": target = buildSystem(); break;
      case "auto":
        if (mimo) target = buildMimo();
        else if (openaiKey) target = buildOpenAi();
        else if (minimax) target = buildMiniMax();
        else if (customUrl) target = buildCustom();
        else if (localTtsReady) target = buildLocal();
        else target = buildSystem();
        break;
    }

    this.cachedTarget = {
      rawModel,
      rawVoice,
      ttsSource: cfg.ttsSource,
      ttsVoiceId: cfg.ttsVoiceId,
      ttsCustomBaseUrl: cfg.ttsCustomBaseUrl,
      ttsCustomApiKey: cfg.ttsCustomApiKey,
      ttsCustomModel: cfg.ttsCustomModel,
      localTtsReady,
      localTtsVoiceSig,
      target,
    };
    return target;
  }

  get canDuck(): boolean {
    try {
      return this.resolveTarget().canDuck;
    } catch {
      return true;
    }
  }

  notifySystemTtsDone(utteranceId: string, cancelled: boolean): void {
    const waiter = this.systemWaiters.get(utteranceId);
    if (!waiter) return;
    this.systemWaiters.delete(utteranceId);
    if (cancelled) {
      waiter.reject(new CascadedStageError("tts.system", "System TTS cancelled", { code: "ERR_TTS_ABORTED" }));
    } else {
      waiter.resolve();
    }
  }

  stopSystemTts(): void {
    this.options.audio.stopSystemTts?.();
    for (const [id, waiter] of this.systemWaiters) {
      this.systemWaiters.delete(id);
      waiter.reject(new CascadedStageError("tts.system", "System TTS stopped", { code: "ERR_TTS_ABORTED" }));
    }
  }

  async synthesizeChunk(
    text: string,
    target: ResolvedTtsTarget,
    options: {
      readonly lang: string;
      readonly signal: AbortSignal;
      readonly onPcmChunk: (pcm24k: Uint8Array) => void;
      readonly onSystemUtterance?: (utteranceId: string, text: string) => void;
    },
  ): Promise<void> {
    if (options.signal.aborted) {
      throw new CascadedStageError(target.stage, "TTS aborted", { code: "ERR_TTS_ABORTED" });
    }
    if (target.channel === "local") return this.synthesizeLocal(text, target, options);
    if (target.channel === "minimax") return this.synthesizeMiniMax(text, target, options);
    if (target.channel === "mimo") return this.synthesizeMiMo(text, target, options);
    if (target.channel === "openai" || target.channel === "custom") {
      return this.synthesizeOpenAiCompatible(text, target, options);
    }
    return this.synthesizeSystem(text, options);
  }

  private async synthesizeLocal(
    text: string,
    target: ResolvedTtsTarget,
    options: { readonly lang: string; readonly signal: AbortSignal; readonly onPcmChunk: (pcm24k: Uint8Array) => void },
  ): Promise<void> {
    if (!this.options.localTts) {
      throw new CascadedStageError(target.stage, "Local offline TTS runtime is unavailable", {
        code: "ERR_LOCAL_TTS_UNAVAILABLE",
      });
    }
    let res: Awaited<ReturnType<CascadedLocalTtsPort["synthesizePcm24k"]>>;
    try {
      res = await this.options.localTts.synthesizePcm24k(text, {
        lang: options.lang,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof CascadedStageError) throw error;
      if (isAbortError(error) || options.signal.aborted) {
        throw new CascadedStageError(target.stage, "TTS aborted", { code: "ERR_TTS_ABORTED", cause: error });
      }
      const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "ERR_LOCAL_TTS_SYNTH_FAILED";
      const message = error instanceof Error ? error.message : String(error);
      throw new CascadedStageError(target.stage, this.redact(message), { code, cause: error });
    }
    if (options.signal.aborted || (!res.ok && res.cancelled)) {
      throw new CascadedStageError(target.stage, "TTS aborted", { code: "ERR_TTS_ABORTED" });
    }
    if (!res.ok) {
      const stagePrefix = res.failure?.stage ? `[${res.failure.stage}] ` : "";
      const detail = `${stagePrefix}${res.failure?.reason || "Local offline TTS synthesis failed"}`;
      throw new CascadedStageError(target.stage, this.redact(detail), {
        code: res.failure?.code || "ERR_LOCAL_TTS_SYNTH_FAILED",
        cause: res.failure,
      });
    }
    if (res.pcm24k.length > 0) {
      await options.onPcmChunk(res.pcm24k);
    }
  }

  private async synthesizeMiniMax(
    text: string,
    target: ResolvedTtsTarget,
    options: { readonly signal: AbortSignal; readonly onPcmChunk: (pcm24k: Uint8Array) => void },
  ): Promise<void> {
    const { response, timeout } = await this.performFetch(target.stage, `${target.baseUrl}/v1/t2a_v2`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.apiKey}` },
      body: JSON.stringify({
        model: target.model,
        text,
        voice_setting: { voice_id: target.voiceId },
        audio_setting: { format: "wav", sample_rate: 24000, channel: 1 },
        output_format: "hex",
      }),
      signal: options.signal,
    }, target.apiKey);
    let raw: string;
    try {
      timeout.resetTimer(TTS_BODY_TIMEOUT_MS);
      raw = await this.readText(target.stage, response, options.signal, timeout, target.apiKey);
    } finally {
      timeout.cleanup();
    }
    let payload: { base_resp?: { status_code: number; status_msg: string }; data?: { audio?: string } };
    try {
      payload = JSON.parse(raw);
    } catch (cause) {
      throw new CascadedStageError(target.stage, this.redact(raw || "MiniMax returned an empty response", target.apiKey), {
        code: response.ok ? "ERR_INVALID_TTS_RESPONSE" : `HTTP_${response.status}`, statusCode: response.status, cause,
      });
    }
    const status = payload?.base_resp;
    if (!response.ok || (status && status.status_code !== 0)) {
      const error = extractHttpErrorMeta(raw, response.status);
      throw new CascadedStageError(target.stage, this.redact(status?.status_msg || error.message, target.apiKey), {
        code: status ? String(status.status_code) : error.code, statusCode: response.status,
      });
    }
    const hex = payload?.data?.audio;
    if (!hex) throw new CascadedStageError(target.stage, "MiniMax response missing audio", { code: "ERR_INVALID_TTS_RESPONSE", statusCode: response.status });
    options.onPcmChunk(parseWavToPcm24k(Buffer.from(hex, "hex"), target.stage));
  }

  private async synthesizeMiMo(
    text: string,
    target: ResolvedTtsTarget,
    options: { readonly signal: AbortSignal; readonly onPcmChunk: (pcm24k: Uint8Array) => void },
  ): Promise<void> {
    const url = `${target.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const { response, timeout } = await this.performFetch(
      target.stage,
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.apiKey}` },
        body: JSON.stringify({
          model: target.model,
          messages: [{ role: "user", content: text }],
          audio: { format: "wav", voice: target.voiceId },
        }),
        signal: options.signal,
      },
      target.apiKey,
    );

    let rawText: string;
    try {
      timeout.resetTimer(TTS_BODY_TIMEOUT_MS);
      await this.ensureResponseOk(target.stage, response, target.apiKey);
      rawText = await this.readText(target.stage, response, options.signal, timeout, target.apiKey);
    } finally {
      timeout.cleanup();
    }

    let audioBase64 = "";
    try {
      const parsed = JSON.parse(rawText) as {
        choices?: Array<{ message?: { audio?: { data?: unknown } } }>;
        data?: unknown;
      };
      const candidate = parsed.choices?.[0]?.message?.audio?.data ?? parsed.data;
      if (typeof candidate === "string") audioBase64 = candidate.trim();
    } catch (error) {
      throw new CascadedStageError(target.stage, "MiMo TTS returned invalid JSON", {
        code: "ERR_INVALID_TTS_RESPONSE",
        statusCode: response.status,
        cause: error,
      });
    }
    if (!audioBase64) {
      throw new CascadedStageError(target.stage, "MiMo TTS response missing audio data", {
        code: "ERR_INVALID_TTS_RESPONSE",
        statusCode: response.status,
      });
    }
    const pcm24k = parseWavToPcm24k(Buffer.from(audioBase64, "base64"), target.stage);
    if (pcm24k.byteLength > 0) options.onPcmChunk(pcm24k);
  }

  private async synthesizeOpenAiCompatible(
    text: string,
    target: ResolvedTtsTarget,
    options: { readonly signal: AbortSignal; readonly onPcmChunk: (pcm24k: Uint8Array) => void },
  ): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
    const { response, timeout } = await this.performFetch(
      target.stage,
      resolveSpeechEndpoint(target.baseUrl),
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: target.model,
          input: text,
          voice: target.voiceId,
          response_format: "pcm",
        }),
        signal: options.signal,
      },
      target.apiKey,
    );

    try {
      timeout.resetTimer(TTS_BODY_TIMEOUT_MS);
      await this.ensureResponseOk(target.stage, response, target.apiKey);

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("audio/wav") || contentType.includes("audio/x-wav")) {
        const pcm24k = parseWavToPcm24k(
          await this.readArrayBuffer(target.stage, response, options.signal, timeout, target.apiKey),
          target.stage,
        );
        if (pcm24k.byteLength > 0) options.onPcmChunk(pcm24k);
        return;
      }

      if (!response.body) {
        const bytes = await this.readArrayBuffer(target.stage, response, options.signal, timeout, target.apiKey);
        if (bytes.byteLength >= 44 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF") {
          options.onPcmChunk(parseWavToPcm24k(bytes, target.stage));
        } else {
          const aligned = bytes.subarray(0, bytes.byteLength - (bytes.byteLength % 2));
          if (aligned.byteLength > 0) options.onPcmChunk(aligned);
        }
        return;
      }

      const reader = response.body.getReader();
      let carry: number | undefined;
      let sniffedWav = false;
      const wavChunks: Uint8Array[] = [];
      let checkedHeader = false;
      let rejectAbort: ((err: Error) => void) | undefined;
      const onStreamAbort = () => {
        void reader.cancel().catch(() => {});
        rejectAbort?.(
          timeout.timedOut()
            ? new CascadedStageError(target.stage, `TTS stream timed out after ${TTS_BODY_TIMEOUT_MS}ms`, {
                code: "ETIMEDOUT",
              })
            : new CascadedStageError(target.stage, "TTS stream aborted", { code: "ERR_TTS_ABORTED" }),
        );
      };
      const abortPromise = new Promise<never>((_, reject) => {
        rejectAbort = reject;
        if (timeout.signal.aborted) onStreamAbort();
        else timeout.signal.addEventListener("abort", onStreamAbort, { once: true });
      });
      abortPromise.catch(() => {});

      try {
        while (true) {
          timeout.resetTimer(TTS_BODY_TIMEOUT_MS);
          const readPromise = reader.read();
          readPromise.catch(() => {});
          const { done, value } = await Promise.race([readPromise, abortPromise]);
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (options.signal.aborted) {
            throw new CascadedStageError(target.stage, "TTS stream aborted", { code: "ERR_TTS_ABORTED" });
          }

          if (!checkedHeader && target.channel === "custom" && value.byteLength >= 4) {
            checkedHeader = true;
            if (value[0] === 0x52 && value[1] === 0x49 && value[2] === 0x46 && value[3] === 0x46) {
              sniffedWav = true;
            }
          } else {
            checkedHeader = true;
          }

          if (sniffedWav) {
            wavChunks.push(value);
            continue;
          }

          let combined: Uint8Array;
          if (carry !== undefined) {
            combined = new Uint8Array(1 + value.byteLength);
            combined[0] = carry;
            combined.set(value, 1);
            carry = undefined;
          } else {
            combined = value;
          }
          if (combined.byteLength % 2 === 1) {
            carry = combined[combined.byteLength - 1];
            combined = combined.subarray(0, combined.byteLength - 1);
          }
          if (combined.byteLength > 0) options.onPcmChunk(combined);
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        this.throwStreamError(target.stage, error, options.signal, target.apiKey, timeout);
      } finally {
        timeout.signal.removeEventListener("abort", onStreamAbort);
      }

      if (sniffedWav && wavChunks.length > 0) {
        const total = wavChunks.reduce((sum, c) => sum + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let pos = 0;
        for (const c of wavChunks) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        const pcm24k = parseWavToPcm24k(merged, target.stage);
        if (pcm24k.byteLength > 0) options.onPcmChunk(pcm24k);
      }
    } finally {
      timeout.cleanup();
    }
  }

  private async synthesizeSystem(
    text: string,
    options: {
      readonly lang: string;
      readonly signal: AbortSignal;
      readonly onSystemUtterance?: (utteranceId: string, text: string) => void;
    },
  ): Promise<void> {
    if (typeof this.options.audio.speakSystemTts !== "function") {
      throw new CascadedStageError("tts.system", "Native system TTS is unavailable on VoiceAudioPort", {
        code: "ERR_SYSTEM_TTS_UNAVAILABLE",
      });
    }
    const utteranceId = `sys_tts_${++this.systemUtteranceSeq}`;
    options.onSystemUtterance?.(utteranceId, text);

    const safetyTimeoutMs = Math.max(
      SYSTEM_TTS_MIN_TIMEOUT_MS,
      Math.min(SYSTEM_TTS_MAX_TIMEOUT_MS, text.length * 400 + 6_000),
    );

    await new Promise<void>((resolve, reject) => {
      let safetyTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (safetyTimer !== undefined) {
          clearTimeout(safetyTimer);
          safetyTimer = undefined;
        }
        options.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        this.systemWaiters.delete(utteranceId);
        this.options.audio.stopSystemTts?.();
        reject(new CascadedStageError("tts.system", "System TTS aborted", { code: "ERR_TTS_ABORTED" }));
      };
      if (options.signal.aborted) { onAbort(); return; }
      safetyTimer = setTimeout(() => {
        cleanup();
        if (!this.systemWaiters.delete(utteranceId)) return;
        this.options.audio.stopSystemTts?.();
        reject(
          new CascadedStageError(
            "tts.system",
            `System TTS did not finish within ${safetyTimeoutMs}ms`,
            { code: "ETIMEDOUT" },
          ),
        );
      }, safetyTimeoutMs);
      this.systemWaiters.set(utteranceId, {
        resolve: () => { cleanup(); resolve(); },
        reject: (err) => { cleanup(); reject(err); },
      });
      options.signal.addEventListener("abort", onAbort, { once: true });
      try {
        this.options.audio.speakSystemTts!(utteranceId, text, options.lang);
      } catch (error) {
        cleanup();
        this.systemWaiters.delete(utteranceId);
        reject(
          new CascadedStageError("tts.system", error instanceof Error ? error.message : String(error), {
            code: "ERR_SYSTEM_TTS_FAILED",
            cause: error,
          }),
        );
      }
    });
  }

  private async ensureResponseOk(stage: TtsStage, response: FetchResponse, secret: string): Promise<void> {
    if (response.ok) return;
    const rawText = await response.text().catch(() => "");
    const meta = extractHttpErrorMeta(rawText, response.status);
    throw new CascadedStageError(stage, this.redact(meta.message, secret), {
      code: meta.code,
      statusCode: response.status,
    });
  }

  private throwStreamError(
    stage: TtsStage,
    error: unknown,
    signal: AbortSignal,
    secret: string,
    timeout?: ComposedTimeoutSignal,
  ): never {
    if (timeout?.timedOut()) {
      throw new CascadedStageError(stage, `TTS response body timed out after ${TTS_BODY_TIMEOUT_MS}ms`, {
        code: "ETIMEDOUT",
        cause: error,
      });
    }
    if (isAbortError(error, signal)) {
      throw new CascadedStageError(stage, "TTS stream aborted", { code: "ERR_TTS_ABORTED", cause: error });
    }
    if (error instanceof CascadedStageError) throw error;
    throw new CascadedStageError(stage, this.redact(error instanceof Error ? error.message : String(error), secret), {
      code: "ERR_TTS_STREAM_READ",
      cause: error,
    });
  }

  private async raceBodyRead<T>(
    stage: TtsStage,
    work: Promise<T>,
    signal: AbortSignal,
    timeout: ComposedTimeoutSignal,
    secret: string,
  ): Promise<T> {
    work.catch(() => {});
    let rejectAbort: ((err: Error) => void) | undefined;
    const onAbort = () => {
      rejectAbort?.(
        timeout.timedOut()
          ? new CascadedStageError(stage, `TTS response body timed out after ${TTS_BODY_TIMEOUT_MS}ms`, {
              code: "ETIMEDOUT",
            })
          : new CascadedStageError(stage, "TTS stream aborted", { code: "ERR_TTS_ABORTED" }),
      );
    };
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
      if (timeout.signal.aborted) onAbort();
      else timeout.signal.addEventListener("abort", onAbort, { once: true });
    });
    abortPromise.catch(() => {});
    try {
      return await Promise.race([work, abortPromise]);
    } catch (error) {
      return this.throwStreamError(stage, error, signal, secret, timeout);
    } finally {
      timeout.signal.removeEventListener("abort", onAbort);
    }
  }

  private async readText(
    stage: TtsStage,
    response: FetchResponse,
    signal: AbortSignal,
    timeout: ComposedTimeoutSignal,
    secret: string,
  ): Promise<string> {
    return this.raceBodyRead(stage, response.text(), signal, timeout, secret);
  }

  private async readArrayBuffer(
    stage: TtsStage,
    response: FetchResponse,
    signal: AbortSignal,
    timeout: ComposedTimeoutSignal,
    secret: string,
  ): Promise<Uint8Array> {
    const buf = await this.raceBodyRead(stage, response.arrayBuffer(), signal, timeout, secret);
    return new Uint8Array(buf);
  }

  private async performFetch(
    stage: TtsStage,
    url: string,
    init: RequestInit,
    secret: string,
  ): Promise<{ response: FetchResponse; timeout: ComposedTimeoutSignal }> {
    const parentSignal = init.signal ?? undefined;
    const timeout = composeTimeoutSignal(TTS_REQUEST_TIMEOUT_MS, parentSignal);
    try {
      const response = await this.fetchImpl(url, { ...init, signal: timeout.signal });
      return { response, timeout };
    } catch (error) {
      timeout.cleanup();
      if (timeout.timedOut()) {
        throw new CascadedStageError(stage, `TTS request timed out after ${TTS_REQUEST_TIMEOUT_MS}ms`, {
          code: "ETIMEDOUT",
          cause: error,
        });
      }
      if (isAbortError(error, parentSignal)) {
        throw new CascadedStageError(stage, "TTS request aborted", { code: "ERR_TTS_ABORTED", cause: error });
      }
      const errObj = error as { code?: unknown } | undefined;
      throw new CascadedStageError(
        stage,
        this.redact(error instanceof Error ? error.message : String(error), secret),
        { code: typeof errObj?.code === "string" && errObj.code ? errObj.code : "ERR_TTS_NETWORK", cause: error },
      );
    }
  }
}

import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import type {
  ProactiveFailure,
  ProactiveSpeakOutcome,
  ProactiveSpeechEvidence,
} from "@super-looi/runtime/proactive";
import { enqueueLocalPcm } from "../local-tts.js";
import type { ResolvedTtsTarget, TtsBackend } from "./cascaded/tts.js";
import { createTrailingSilencePcm24k } from "./cascaded/tts-audio.js";
import type { VoiceCredentialStore } from "./credentials.js";
import { MossTtsError, MOSS_TTS_STAGE, synthesizeMossTtsStream } from "./moss-tts.js";
import type { RealtimeProtocolAdapter } from "./protocol.js";
import type { VoiceAudioPort } from "./types.js";

const EARCON_LEAD_MS = 140;
const DRAIN_POLL_MS = 25;
const MAX_DRAIN_WAIT_MS = 30_000;
const SAMPLE_RATE_24K = 24_000;

export type StandbyTtsRoute =
  | { readonly kind: "cascaded_tts"; readonly target: ResolvedTtsTarget }
  | { readonly kind: "openai_tts"; readonly target: ResolvedTtsTarget }
  | { readonly kind: "moss_tts"; readonly realtimeUrl: string; readonly apiKey: string; readonly voiceId: string };

export interface StandbyBroadcastContext {
  readonly providerId: string;
  readonly protocol?: RealtimeProtocolAdapter;
  readonly credentials: VoiceCredentialStore;
  readonly tts: TtsBackend;
  readonly audio: VoiceAudioPort;
  readonly language: ConversationLanguage;
  readonly fetch?: typeof globalThis.fetch;
  readonly redactSecrets?: (text: string) => string;
  readonly onAudioLevel?: (level: number) => void;
}

export interface StandbyBroadcastOutcome {
  readonly completed: boolean;
  readonly interruptedReason?: string;
  readonly error?: ProactiveFailure;
  readonly deliveryEvidence?: ProactiveSpeechEvidence;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function pcm16Level(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.byteLength / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
  const step = Math.max(1, Math.floor(samples / 160));
  let count = 0;
  for (let i = 0; i < samples; i += step) {
    const s = view.getInt16(i * 2, true) / 32768;
    sumSq += s * s;
    count++;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  return Math.min(1, rms * 3.2);
}

function extractTtsFailure(error: unknown, redact: (text: string) => string): ProactiveFailure {
  if (error instanceof MossTtsError) {
    return {
      stage: error.stage,
      code: error.code,
      reason: redact(error.message),
    };
  }
  if (error && typeof error === "object") {
    const info = error as {
      stage?: unknown;
      code?: unknown;
      statusCode?: unknown;
      reason?: unknown;
      message?: unknown;
    };
    const stage = typeof info.stage === "string" && info.stage ? info.stage : "voice.standby_tts";
    const code =
      typeof info.code === "string" || typeof info.code === "number"
        ? info.code
        : typeof info.statusCode === "number"
          ? info.statusCode
          : "ERR_STANDBY_TTS";
    const reason =
      typeof info.reason === "string" && info.reason
        ? info.reason
        : typeof info.message === "string" && info.message
          ? info.message
          : String(error);
    return { stage, code, reason: redact(reason) };
  }
  return {
    stage: "voice.standby_tts",
    code: "ERR_STANDBY_TTS",
    reason: redact(String(error)),
  };
}

/**
 * Resolves a zero-WebSocket standalone TTS route matching the user's configured
 * voice provider & voice ID. Returns `null` when the active provider has no
 * standalone HTTP/local TTS endpoint (e.g., Doubao realtime-only).
 */
export function resolveStandbyTtsRoute(ctx: StandbyBroadcastContext): StandbyTtsRoute | null {
  if (ctx.providerId === "cascaded") {
    try {
      const target = ctx.tts.resolveTarget();
      return { kind: "cascaded_tts", target };
    } catch {
      return null;
    }
  }
  if (ctx.providerId === "moss" && ctx.protocol) {
    const apiKey = ctx.credentials.resolveApiKey("moss").trim();
    if (!apiKey) return null;
    const realtimeUrl = ctx.protocol.connectTarget(apiKey).url;
    const voiceId = ctx.credentials.voiceIdFor("moss");
    return { kind: "moss_tts", realtimeUrl, apiKey, voiceId };
  }
  if (ctx.providerId === "openai") {
    const apiKey = ctx.credentials.resolveApiKey("openai").trim();
    if (!apiKey) return null;
    const voiceId = ctx.credentials.voiceIdFor("openai").trim() || "alloy";
    return {
      kind: "openai_tts",
      target: {
        channel: "openai",
        stage: "tts.openai",
        canDuck: true,
        baseUrl: "https://api.openai.com/v1",
        apiKey,
        model: "gpt-4o-mini-tts",
        voiceId,
      },
    };
  }
  return null;
}

/**
 * Streams a one-way proactive announcement directly through the standalone TTS
 * backend to `VoiceAudioPort` (playback-only, zero mic capture, zero Realtime WS).
 */
export async function playStandbyDirectTts(input: {
  readonly ctx: StandbyBroadcastContext;
  readonly route: StandbyTtsRoute;
  readonly spokenText: string;
  readonly signal: AbortSignal;
  readonly isOwner?: () => boolean;
}): Promise<StandbyBroadcastOutcome> {
  const { ctx, route, spokenText, signal } = input;
  const redact = ctx.redactSecrets ?? ((t) => t);
  const startedAt = Date.now();
  let pcmBytesEnqueued = 0;
  let audioChunks = 0;
  let firstAudioMs: number | undefined;
  let drainedMs: number | undefined;
  const makeEvidence = (extra?: Partial<ProactiveSpeechEvidence>): ProactiveSpeechEvidence => ({
    pcmBytesEnqueued,
    audioChunks,
    ...(firstAudioMs !== undefined ? { firstAudioMs } : {}),
    ...(drainedMs !== undefined ? { drainedMs } : {}),
    ...extra,
  });

  if (signal.aborted) {
    return {
      completed: false,
      interruptedReason: "speech_cancelled",
      deliveryEvidence: makeEvidence({ naturalDrain: false, interruptedReason: "speech_cancelled" }),
    };
  }

  let systemPollTimer: ReturnType<typeof setInterval> | undefined;
  let audioStarted = false;
  const stopSystemPoll = () => {
    if (systemPollTimer) {
      clearInterval(systemPollTimer);
      systemPollTimer = undefined;
    }
  };
  signal.addEventListener("abort", stopSystemPoll, { once: true });

  try {
    ctx.audio.start(false);
    audioStarted = true;
    ctx.audio.playWakeSoftCue?.();
    await sleepAbortable(EARCON_LEAD_MS, signal);
    if (signal.aborted) {
      return {
        completed: false,
        interruptedReason: "speech_cancelled",
        deliveryEvidence: makeEvidence({ naturalDrain: false, interruptedReason: "speech_cancelled" }),
      };
    }

    const pushPcm = (pcm24k: Uint8Array) => {
      if (signal.aborted || pcm24k.byteLength === 0) return;
      if (firstAudioMs === undefined) firstAudioMs = Date.now() - startedAt;
      pcmBytesEnqueued += pcm24k.byteLength;
      audioChunks += 1;
      ctx.audio.enqueue(pcm24k, SAMPLE_RATE_24K);
      ctx.onAudioLevel?.(pcm16Level(pcm24k));
    };

    if (route.kind === "moss_tts") {
      await synthesizeMossTtsStream({
        realtimeUrl: route.realtimeUrl,
        apiKey: route.apiKey,
        voiceId: route.voiceId,
        text: spokenText,
        signal,
        fetch: ctx.fetch,
        redactSecrets: redact,
        onPcm24kChunk: async (pcm24k) => {
          pushPcm(pcm24k);
        },
      });
    } else {
      if (route.target.channel === "system" && ctx.audio.drainCascadedEvents) {
        systemPollTimer = setInterval(() => {
          const events = ctx.audio.drainCascadedEvents?.() ?? [];
          for (const evt of events) {
            if (evt.kind === "system_tts_done" && evt.utteranceId) {
              ctx.tts.notifySystemTtsDone(evt.utteranceId, evt.cancelled);
            }
          }
        }, DRAIN_POLL_MS);
        (systemPollTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
      }
      await ctx.tts.synthesizeChunk(spokenText, route.target, {
        lang: ctx.language,
        signal,
        onPcmChunk: route.target.channel === "local" ? async (pcm) => {
          const failure = await enqueueLocalPcm(ctx.audio, pcm, () => signal.aborted, {
            onChunk: (chunk) => {
              if (chunk.byteLength > 0) {
                if (firstAudioMs === undefined) firstAudioMs = Date.now() - startedAt;
                pcmBytesEnqueued += chunk.byteLength;
                audioChunks += 1;
              }
              ctx.onAudioLevel?.(pcm16Level(chunk));
            },
          });
          if (failure && failure !== "cancelled") throw failure;
        } : pushPcm,
      });
    }

    if (signal.aborted) {
      return {
        completed: false,
        interruptedReason: "speech_cancelled",
        deliveryEvidence: makeEvidence({ naturalDrain: false, interruptedReason: "speech_cancelled" }),
      };
    }

    const isSystemTts = route.kind !== "moss_tts" && route.target.channel === "system";
    if (!isSystemTts) {
      ctx.audio.enqueue(createTrailingSilencePcm24k(120), SAMPLE_RATE_24K);
      const drainStart = Date.now();
      while (!signal.aborted) {
        const st = ctx.audio.status();
        if (st.queuedPlaybackMs <= 0) break;
        if (Date.now() - drainStart >= MAX_DRAIN_WAIT_MS) {
          return {
            completed: false,
            interruptedReason: "playback_drain_timeout",
            error: {
              stage: "voice.standby_tts.drain",
              code: "ERR_PLAYBACK_DRAIN_TIMEOUT",
              reason: "Audio playback queue did not drain within 30s",
            },
            deliveryEvidence: makeEvidence({
              naturalDrain: false,
              interruptedReason: "playback_drain_timeout",
            }),
          };
        }
        await sleepAbortable(DRAIN_POLL_MS, signal);
      }
      drainedMs = Date.now() - startedAt;
    }

    if (signal.aborted) {
      return {
        completed: false,
        interruptedReason: "speech_cancelled",
        deliveryEvidence: makeEvidence({ naturalDrain: false, interruptedReason: "speech_cancelled" }),
      };
    }
    const silentCompletion = !isSystemTts && pcmBytesEnqueued === 0;
    if (silentCompletion) {
      return {
        completed: false,
        interruptedReason: "empty_audio_stream",
        error: {
          stage: "voice.standby_tts",
          code: "ERR_TTS_EMPTY_AUDIO",
          reason: "Standby direct TTS produced 0 playable audio bytes",
        },
        deliveryEvidence: makeEvidence({
          naturalDrain: false,
          silentCompletion: true,
          interruptedReason: "empty_audio_stream",
        }),
      };
    }
    return {
      completed: true,
      deliveryEvidence: makeEvidence({
        naturalDrain: true,
        silentCompletion: false,
      }),
    };
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof MossTtsError && error.code === "ERR_TTS_ABORTED") ||
      (error && typeof error === "object" && (error as { code?: unknown }).code === "ERR_TTS_ABORTED")
    ) {
      return {
        completed: false,
        interruptedReason: "speech_cancelled",
        deliveryEvidence: makeEvidence({ naturalDrain: false, interruptedReason: "speech_cancelled" }),
      };
    }
    const failure = extractTtsFailure(error, redact);
    return {
      completed: false,
      interruptedReason: `${failure.stage}:${failure.code ?? "ERR"}`,
      error: failure,
      deliveryEvidence: makeEvidence({
        naturalDrain: false,
        interruptedReason: `${failure.stage}:${failure.code ?? "ERR"}`,
      }),
    };
  } finally {
    signal.removeEventListener("abort", stopSystemPoll);
    stopSystemPoll();
    const stillOwned = !input.isOwner || input.isOwner();
    if (stillOwned) {
      ctx.onAudioLevel?.(0);
      if (audioStarted && signal.aborted) {
        ctx.audio.clearPlayback();
        ctx.tts.stopSystemTts();
      }
    }
  }
}

function attachNoticeId(
  evidence: ProactiveSpeechEvidence | undefined,
  noticeId: string,
): ProactiveSpeechEvidence | undefined {
  return evidence ? { ...evidence, noticeId } : undefined;
}

/**
 * Shared production standby proactive TTS delivery orchestrator used identically by
 * `VoiceRuntime.announceProactive` and `voice-delegation-world`.
 *
 * On 0-byte empty audio (`ERR_TTS_EMPTY_AUDIO`):
 * 1. `cascaded` non-system routes fall back to on-device `system` TTS ONLY if `ctx.audio.speakSystemTts` is available.
 * 2. Providers with a realtime proactive protocol (`ctx.protocol?.supportsProactiveSpeech`, e.g. OpenAI / MOSS)
 *    fall back to `fallbackRealtimeSpeak` when provided.
 * 3. If fallback is unavailable or also fails, surfaces the real failure `error` and `deliveryEvidence` without
 *    ever faking `completed: true` or swallowing the fallback failure cause.
 */
export async function deliverStandbyProactiveTts(input: {
  readonly ctx: StandbyBroadcastContext;
  readonly route: StandbyTtsRoute;
  readonly noticeId: string;
  readonly spokenText: string;
  readonly signal: AbortSignal;
  readonly isOwner?: () => boolean;
  readonly beforeFallback?: () => void;
  readonly fallbackRealtimeSpeak?: () => Promise<StandbyBroadcastOutcome>;
}): Promise<ProactiveSpeakOutcome> {
  const primary = await playStandbyDirectTts({
    ctx: input.ctx,
    route: input.route,
    spokenText: input.spokenText,
    signal: input.signal,
    isOwner: input.isOwner,
  });

  if (primary.completed) {
    const evidence = attachNoticeId(primary.deliveryEvidence, input.noticeId);
    return {
      completed: true,
      channel: "standby_tts",
      ...(evidence ? { deliveryEvidence: evidence } : {}),
    };
  }

  const isEmptyAudio = primary.error?.code === "ERR_TTS_EMPTY_AUDIO";
  if (isEmptyAudio && !input.signal.aborted) {
    // Fallback A: cascaded non-system TTS -> on-device system TTS when supported by native audio port.
    if (
      input.route.kind === "cascaded_tts" &&
      input.route.target.channel !== "system" &&
      typeof input.ctx.audio.speakSystemTts === "function"
    ) {
      const systemOutcome = await playStandbyDirectTts({
        ctx: input.ctx,
        route: {
          kind: "cascaded_tts",
          target: {
            channel: "system",
            stage: "tts.system",
            canDuck: false,
            baseUrl: "",
            apiKey: "",
            model: "system",
            voiceId: "system",
          },
        },
        spokenText: input.spokenText,
        signal: input.signal,
        isOwner: input.isOwner,
      });
      const systemEvidence = attachNoticeId(
        systemOutcome.deliveryEvidence ?? {
          pcmBytesEnqueued: 0,
          audioChunks: 0,
          naturalDrain: false,
          silentCompletion: false,
          interruptedReason: systemOutcome.interruptedReason ?? "system_tts_fallback_failed",
        },
        input.noticeId,
      );
      if (systemOutcome.completed) {
        return {
          completed: true,
          channel: "standby_tts",
          ...(systemEvidence ? { deliveryEvidence: systemEvidence } : {}),
        };
      }
      const fallbackError: ProactiveFailure = systemOutcome.error ?? {
        stage: "voice.standby_tts.system_fallback",
        code: systemOutcome.interruptedReason ?? "ERR_SYSTEM_TTS_FALLBACK_FAILED",
        reason: `System TTS fallback failed after ERR_TTS_EMPTY_AUDIO (${systemOutcome.interruptedReason ?? "unknown"})`,
      };
      return {
        completed: false,
        channel: "standby_tts",
        interruptedReason: systemOutcome.interruptedReason ?? primary.interruptedReason,
        error: fallbackError,
        ...(systemEvidence ? { deliveryEvidence: systemEvidence } : {}),
      };
    }

    // Fallback B: realtime-capable provider (e.g. OpenAI / MOSS) -> muted_broadcast on realtime session.
    if (input.ctx.protocol?.supportsProactiveSpeech && input.fallbackRealtimeSpeak) {
      input.beforeFallback?.();
      const fb = await input.fallbackRealtimeSpeak();
      // Never reuse the primary empty-stream `deliveryEvidence` for the realtime fallback attempt.
      const fbEvidence = attachNoticeId(
        fb.deliveryEvidence ?? {
          pcmBytesEnqueued: 0,
          audioChunks: 0,
          naturalDrain: false,
          silentCompletion: false,
          interruptedReason: fb.interruptedReason ?? "fallback_broadcast_failed",
        },
        input.noticeId,
      );
      if (fb.completed) {
        return {
          completed: true,
          channel: "standby_muted_broadcast",
          ...(fbEvidence ? { deliveryEvidence: fbEvidence } : {}),
        };
      }
      const fallbackError: ProactiveFailure = fb.error ?? {
        stage: "voice.proactive.fallback",
        code: fb.interruptedReason ?? "ERR_FALLBACK_BROADCAST_FAILED",
        reason: `Realtime fallback broadcast failed after ERR_TTS_EMPTY_AUDIO (${fb.interruptedReason ?? "unknown"})`,
      };
      return {
        completed: false,
        channel: "standby_muted_broadcast",
        interruptedReason: fb.interruptedReason ?? primary.interruptedReason,
        error: fallbackError,
        ...(fbEvidence ? { deliveryEvidence: fbEvidence } : {}),
      };
    }
  }

  const primaryEvidence = attachNoticeId(primary.deliveryEvidence, input.noticeId);
  return {
    completed: false,
    channel: "standby_tts",
    ...(primary.interruptedReason ? { interruptedReason: primary.interruptedReason } : {}),
    ...(primary.error ? { error: primary.error } : {}),
    ...(primaryEvidence ? { deliveryEvidence: primaryEvidence } : {}),
  };
}

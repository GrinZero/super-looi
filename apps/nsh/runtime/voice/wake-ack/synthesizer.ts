import { Buffer } from "node:buffer";
import type { ConversationLanguage } from "@super-looi/runtime/agent/language";
import type { RealtimeProtocolAdapter } from "../protocol.js";
import type { VoiceSocket } from "../types.js";
import type { ResolvedTtsTarget, TtsBackend } from "../cascaded/tts.js";
import {
  trimAndValidateWakeAckPcm,
  wakeAckPhrases,
  type WakeAckVoiceKey,
} from "./catalog.js";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const PHRASE_TIMEOUT_MS = 8_000;
const POST_AUDIO_DONE_DRAIN_MS = 1_200;
const MAX_RAW_PCM_BYTES = 24_000 * 2 * 6; // Cap 6s raw audio per short phrase

export type WakeAckSynthesisTarget =
  | {
      readonly kind: "cascaded_cloud";
      readonly key: WakeAckVoiceKey;
      readonly tts: TtsBackend;
      readonly resolved: ResolvedTtsTarget;
      readonly redactSecrets?: (text: string) => string;
    }
  | {
      readonly kind: "realtime";
      readonly key: WakeAckVoiceKey;
      readonly createProtocol: () => RealtimeProtocolAdapter;
      readonly apiKey: string;
      readonly connect: (
        url: string,
        options: { headers: Record<string, string> },
      ) => Promise<VoiceSocket>;
      readonly fetch?: typeof globalThis.fetch;
      readonly redactSecrets?: (text: string) => string;
    }
  | {
      readonly kind: "system_tts";
      readonly key: WakeAckVoiceKey;
    };

export interface WakeAckSynthesisFailure {
  readonly stage: string;
  readonly code?: string;
  readonly reason: string;
}

export interface WakeAckSynthesisResult {
  readonly savedCount: number;
  readonly attemptedCount: number;
  readonly aborted: boolean;
  readonly failure?: WakeAckSynthesisFailure;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function sanitizeMessage(
  raw: string,
  secret?: string,
  redactSecrets?: (text: string) => string,
): string {
  let out = redactSecrets ? redactSecrets(raw) : raw;
  const trimmedSecret = secret?.trim();
  if (trimmedSecret) {
    out = out.split(trimmedSecret).join("[REDACTED]");
  }
  return out;
}

function errorDetail(
  error: unknown,
  defaultStage: string,
  secret?: string,
  redactSecrets?: (text: string) => string,
): WakeAckSynthesisFailure {
  if (error && typeof error === "object") {
    const record = error as { stage?: unknown; code?: unknown; message?: unknown };
    const message =
      typeof record.message === "string" && record.message
        ? record.message
        : String(error);
    return {
      stage: typeof record.stage === "string" && record.stage ? record.stage : defaultStage,
      ...(typeof record.code === "string" && record.code ? { code: record.code } : {}),
      reason: sanitizeMessage(message, secret, redactSecrets),
    };
  }
  return { stage: defaultStage, reason: sanitizeMessage(String(error), secret, redactSecrets) };
}

function realtimeAckInstructions(language: ConversationLanguage): string {
  return language === "en-US"
    ? "You are LOOI. When prompted with a short wake acknowledgement phrase, speak ONLY that exact phrase naturally and concisely in under one second. Do not add any extra words."
    : "你是 LOOI。收到简短唤醒应答词时，只用自然、轻快的语气原样念出该短语（控制在 1 秒内），不要补充任何额外内容。";
}

function raceWithAbortTimeout<T>(
  run: (resolve: (value: T) => void, reject: (error: unknown) => void, isSettled: () => boolean) => void,
  timeoutMs: number,
  stage: string,
  timeoutMessage: string,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error("Wake ack synthesis aborted"), { stage, code: "ERR_ABORTED" }));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () =>
      finish(() => reject(Object.assign(new Error("Wake ack synthesis aborted"), { stage, code: "ERR_ABORTED" })));
    const timer = setTimeout(
      () => finish(() => reject(Object.assign(new Error(timeoutMessage), { stage, code: "ETIMEDOUT" }))),
      timeoutMs,
    );
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    run(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
      () => settled,
    );
  });
}

function connectWithTimeout(
  connect: (url: string, options: { headers: Record<string, string> }) => Promise<VoiceSocket>,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<VoiceSocket> {
  return raceWithAbortTimeout(
    (resolve, reject, isSettled) => {
      void connect(url, { headers }).then(
        (sock) => {
          if (isSettled()) void sock.close().catch(() => {});
          else resolve(sock);
        },
        reject,
      );
    },
    timeoutMs,
    "wake_ack.realtime.connect",
    `Wake ack connect timed out after ${timeoutMs}ms`,
    signal,
  );
}

function readWithTimeout(
  socket: VoiceSocket,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string | Uint8Array | null> {
  return raceWithAbortTimeout(
    (resolve, reject) => {
      void socket.read().then(resolve, reject);
    },
    timeoutMs,
    "wake_ack.realtime.read",
    `Wake ack synthesis timed out after ${timeoutMs}ms`,
    signal,
  );
}

function parseRawSocketMessage(raw: string | Uint8Array): Record<string, unknown> | Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function writeFrame(socket: VoiceSocket, frame: unknown): Promise<void> {
  await socket.write(frame instanceof Uint8Array ? frame : JSON.stringify(frame));
}

/**
 * Synthesizes missing short wake acknowledgement clips using the exact active
 * voice provider and speaker, isolating background work from live sessions.
 */
export async function synthesizeMissingWakeAckClips(options: {
  readonly target: WakeAckSynthesisTarget;
  readonly missingIndices: readonly number[];
  readonly signal: AbortSignal;
  readonly onClip: (index: number, phrase: string, pcm24k: Uint8Array) => void;
}): Promise<WakeAckSynthesisResult> {
  const { target, missingIndices, signal, onClip } = options;
  if (target.kind === "system_tts" || missingIndices.length === 0) {
    return { savedCount: 0, attemptedCount: 0, aborted: signal.aborted };
  }
  const phrases = wakeAckPhrases(target.key.language);
  const items = missingIndices
    .filter((index) => index >= 0 && index < phrases.length)
    .map((index) => ({ index, phrase: phrases[index]! }));
  if (items.length === 0) {
    return { savedCount: 0, attemptedCount: 0, aborted: signal.aborted };
  }

  if (target.kind === "cascaded_cloud") {
    return synthesizeViaCascadedCloud(target, items, signal, onClip);
  }
  return synthesizeViaRealtime(target, items, signal, onClip);
}

async function synthesizeViaCascadedCloud(
  target: Extract<WakeAckSynthesisTarget, { kind: "cascaded_cloud" }>,
  items: ReadonlyArray<{ readonly index: number; readonly phrase: string }>,
  signal: AbortSignal,
  onClip: (index: number, phrase: string, pcm24k: Uint8Array) => void,
): Promise<WakeAckSynthesisResult> {
  let savedCount = 0;
  let attemptedCount = 0;
  let lastFailure: WakeAckSynthesisFailure | undefined;

  for (const item of items) {
    if (signal.aborted) {
      return { savedCount, attemptedCount, aborted: true, failure: lastFailure };
    }
    attemptedCount += 1;
    const chunks: Uint8Array[] = [];
    let collectedBytes = 0;
    const phraseController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => phraseController.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      phraseController.abort();
    }, PHRASE_TIMEOUT_MS);
    (timeout as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();

    try {
      await target.tts.synthesizeChunk(item.phrase, target.resolved, {
        lang: target.key.language,
        signal: phraseController.signal,
        onPcmChunk: (chunk) => {
          if (collectedBytes >= MAX_RAW_PCM_BYTES) return;
          const remaining = MAX_RAW_PCM_BYTES - collectedBytes;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          collectedBytes += slice.byteLength;
        },
      });
      if (signal.aborted) {
        return { savedCount, attemptedCount, aborted: true, failure: lastFailure };
      }
      const trimmed = trimAndValidateWakeAckPcm(concatChunks(chunks));
      if (trimmed) {
        onClip(item.index, item.phrase, trimmed);
        savedCount += 1;
      } else {
        lastFailure = {
          stage: target.resolved.stage,
          code: "ERR_WAKE_ACK_INVALID_AUDIO",
          reason: `Synthesized audio for "${item.phrase}" failed silence/duration validation`,
        };
      }
    } catch (error) {
      if (signal.aborted) {
        return { savedCount, attemptedCount, aborted: true, failure: lastFailure };
      }
      lastFailure = timedOut
        ? {
            stage: target.resolved.stage,
            code: "ETIMEDOUT",
            reason: `Cascaded wake ack TTS timed out after ${PHRASE_TIMEOUT_MS}ms`,
          }
        : errorDetail(error, target.resolved.stage, target.resolved.apiKey, target.redactSecrets);
      break;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onParentAbort);
    }
  }
  return {
    savedCount,
    attemptedCount,
    aborted: signal.aborted,
    ...(lastFailure ? { failure: lastFailure } : {}),
  };
}

async function synthesizeViaRealtime(
  target: Extract<WakeAckSynthesisTarget, { kind: "realtime" }>,
  items: ReadonlyArray<{ readonly index: number; readonly phrase: string }>,
  signal: AbortSignal,
  onClip: (index: number, phrase: string, pcm24k: Uint8Array) => void,
): Promise<WakeAckSynthesisResult> {
  const protocol = target.createProtocol();
  let socket: VoiceSocket | undefined;
  let savedCount = 0;
  let attemptedCount = 0;
  let lastFailure: WakeAckSynthesisFailure | undefined;

  const onAbortClose = () => {
    void socket?.close().catch(() => {});
  };
  signal.addEventListener("abort", onAbortClose, { once: true });

  try {
    const connTarget = protocol.connectTarget(target.apiKey);
    socket = await connectWithTimeout(
      target.connect,
      connTarget.url,
      connTarget.headers,
      HANDSHAKE_TIMEOUT_MS,
      signal,
    );
    if (signal.aborted) {
      return { savedCount, attemptedCount, aborted: true };
    }

    const handshakeFrames = protocol.createHandshakeMessages([], {
      voiceId: target.key.voiceId,
      instructions: realtimeAckInstructions(target.key.language),
      purpose: "preview",
    });
    for (const frame of handshakeFrames) {
      await writeFrame(socket, frame);
    }

    // Wait for `session_ready` while forwarding multi-step handshake responses (e.g. MOSS).
    let ready = false;
    while (!ready) {
      const raw = await readWithTimeout(socket, HANDSHAKE_TIMEOUT_MS, signal);
      if (raw === null) {
        throw Object.assign(new Error("Realtime socket closed before session_ready"), {
          stage: "wake_ack.realtime.handshake",
          code: "ERR_SOCKET_CLOSED",
        });
      }
      const parsed = parseRawSocketMessage(raw);
      if (!parsed) continue;
      const event = protocol.parseServerEvent(parsed);
      const kind: string = event.kind;
      if (kind === "session_attached" || kind === "handshake_step") {
        const followUps = (event as { followUpMessages?: unknown[] }).followUpMessages ?? [];
        for (const followUp of followUps) {
          await writeFrame(socket, followUp);
        }
      } else if (event.kind === "session_ready") {
        ready = true;
      } else if (event.kind === "error") {
        throw Object.assign(new Error(event.message), {
          stage: "wake_ack.realtime.handshake",
          ...(event.code ? { code: event.code } : {}),
        });
      } else if (kind === "session_closed") {
        throw Object.assign(new Error("Realtime session closed during handshake"), {
          stage: "wake_ack.realtime.handshake",
          code: "ERR_SESSION_CLOSED",
        });
      }
    }

    for (const item of items) {
      if (signal.aborted) {
        return { savedCount, attemptedCount, aborted: true, failure: lastFailure };
      }
      attemptedCount += 1;
      const frames = protocol.encodePreviewSpeech
        ? protocol.encodePreviewSpeech(item.phrase)
        : protocol.encodeProactiveSpeech({ spokenText: item.phrase, verbatim: true });
      if (frames.length === 0) continue;
      for (const frame of frames) {
        await writeFrame(socket, frame);
      }

      const chunks: Uint8Array[] = [];
      let collectedBytes = 0;
      let audioDone = false;
      let sessionClosed = false;
      let done = false;
      while (!done) {
        let raw: string | Uint8Array | null;
        try {
          raw = await readWithTimeout(
            socket,
            audioDone ? POST_AUDIO_DONE_DRAIN_MS : PHRASE_TIMEOUT_MS,
            signal,
          );
        } catch (error) {
          // If audio_done already arrived and the provider omits a trailing response_done,
          // treat the post-audio drain timeout as a clean turn boundary.
          const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
          if (audioDone && code === "ETIMEDOUT" && !signal.aborted) {
            break;
          }
          throw error;
        }
        if (raw === null) {
          if (audioDone && chunks.length > 0) {
            sessionClosed = true;
            break;
          }
          throw Object.assign(new Error("Realtime socket closed during wake ack synthesis"), {
            stage: "wake_ack.realtime.stream",
            code: "ERR_SOCKET_CLOSED",
          });
        }
        const parsed = parseRawSocketMessage(raw);
        if (!parsed) continue;
        const event = protocol.parseServerEvent(parsed);
        const kind: string = event.kind;
        if (event.kind === "audio_delta") {
          const bytes = event.pcmBytes ?? Buffer.from(event.pcmBase64, "base64");
          if (bytes.byteLength > 0 && collectedBytes < MAX_RAW_PCM_BYTES) {
            const remaining = MAX_RAW_PCM_BYTES - collectedBytes;
            const slice = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
            chunks.push(slice);
            collectedBytes += slice.byteLength;
          }
          if (event.responseId && event.chunkId) {
            const ack = protocol.encodePlaybackChunkCompleted?.({
              responseId: event.responseId,
              turnId: event.turnId ?? "",
              chunkId: event.chunkId,
            });
            if (ack) await writeFrame(socket, ack);
          }
        } else if (event.kind === "audio_done") {
          audioDone = true;
          if (event.responseId) {
            const ack = protocol.encodePlaybackCompleted?.({
              responseId: event.responseId,
              turnId: event.turnId ?? "",
            });
            if (ack) await writeFrame(socket, ack);
          }
        } else if (event.kind === "response_done" || event.kind === "response_cancelled") {
          done = true;
        } else if (event.kind === "error") {
          throw Object.assign(new Error(event.message), {
            stage: "wake_ack.realtime.stream",
            ...(event.code ? { code: event.code } : {}),
          });
        } else if (kind === "session_closed") {
          sessionClosed = true;
          done = true;
        }
      }

      const trimmed = trimAndValidateWakeAckPcm(concatChunks(chunks));
      if (trimmed) {
        onClip(item.index, item.phrase, trimmed);
        savedCount += 1;
      } else {
        lastFailure = {
          stage: "wake_ack.realtime.validate",
          code: "ERR_WAKE_ACK_INVALID_AUDIO",
          reason: `Realtime audio for "${item.phrase}" failed silence/duration validation`,
        };
      }
      if (sessionClosed) break;
    }
  } catch (error) {
    if (!signal.aborted) {
      lastFailure = errorDetail(error, "wake_ack.realtime", target.apiKey, target.redactSecrets);
    }
  } finally {
    signal.removeEventListener("abort", onAbortClose);
    if (socket) {
      const closeFrame = protocol.encodeSessionClose();
      if (closeFrame && !signal.aborted) {
        await writeFrame(socket, closeFrame).catch(() => {});
      }
      await socket.close().catch(() => {});
    }
  }

  return {
    savedCount,
    attemptedCount,
    aborted: signal.aborted,
    ...(lastFailure ? { failure: lastFailure } : {}),
  };
}

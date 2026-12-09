import { createHash } from "node:crypto";
import type { ConversationLanguage } from "@super-looi/runtime/agent/language";

export type WakeAckMode = "voice" | "chime" | "off";

export interface WakeAckVoiceKey {
  readonly providerId: string;
  readonly channel: string;
  readonly model: string;
  readonly voiceId: string;
  readonly baseUrl?: string;
  readonly language: ConversationLanguage;
}

export const WAKE_ACK_SAMPLE_RATE = 24_000;
const BYTES_PER_MS = 48; // 24 samples/ms * 2 bytes (PCM16LE mono)
const WINDOW_SAMPLES = 240; // 10 ms analysis window
const SILENCE_RMS_THRESHOLD = 260 / 32_768; // ~-42 dBFS
const MIN_OVERALL_RMS = 320 / 32_768;
const HEAD_PAD_SAMPLES = 240; // 10 ms natural onset margin
const TAIL_PAD_SAMPLES = 480; // 20 ms natural release margin
const FADE_IN_SAMPLES = 288; // 12 ms anti-click ramp
const FADE_OUT_SAMPLES = 480; // 20 ms anti-click ramp
const MIN_DURATION_MS = 110;
const MAX_DURATION_MS = 1_400;

const ZH_PHRASES = ["我在", "嗯？", "在呢"] as const;
const EN_PHRASES = ["I'm here.", "Yeah?", "Listening."] as const;

export function wakeAckPhrases(language: ConversationLanguage): readonly string[] {
  return language === "en-US" ? EN_PHRASES : ZH_PHRASES;
}

export function normalizeWakeAckMode(value: unknown): WakeAckMode {
  if (value === "voice" || value === "chime" || value === "off") return value;
  return "voice";
}

export function wakeAckCacheKey(key: WakeAckVoiceKey): string {
  const normalized = [
    "v1",
    key.providerId.trim().toLowerCase(),
    key.channel.trim().toLowerCase(),
    key.model.trim().toLowerCase(),
    key.voiceId.trim(),
    (key.baseUrl ?? "").trim().replace(/\/+$/, "").toLowerCase(),
    key.language,
  ].join("|");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function wakeAckCredentialFingerprint(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "";
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
}

/**
 * Validates and trims leading/trailing silence from a 24 kHz mono PCM16LE wake
 * acknowledgement clip, applying short anti-click fade ramps. Returns `null`
 * if the audio is empty, pure silence, too brief, or suspiciously long (e.g., a
 * realtime model rambling instead of delivering a crisp acknowledgement).
 */
export function trimAndValidateWakeAckPcm(rawPcm: Uint8Array): Uint8Array | null {
  if (rawPcm.byteLength < 4 || (rawPcm.byteLength & 1) !== 0) return null;
  const totalSamples = rawPcm.byteLength >> 1;
  const view = new DataView(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength);

  let firstActive = -1;
  let lastActive = -1;
  for (let start = 0; start < totalSamples; start += WINDOW_SAMPLES) {
    const end = Math.min(totalSamples, start + WINDOW_SAMPLES);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const sample = view.getInt16(i * 2, true) / 32_768;
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    if (rms >= SILENCE_RMS_THRESHOLD) {
      if (firstActive < 0) firstActive = start;
      lastActive = end;
    }
  }

  if (firstActive < 0 || lastActive <= firstActive) return null;

  const trimStart = Math.max(0, firstActive - HEAD_PAD_SAMPLES);
  const trimEnd = Math.min(totalSamples, lastActive + TAIL_PAD_SAMPLES);
  const trimmedSamples = trimEnd - trimStart;
  const durationMs = (trimmedSamples * 2) / BYTES_PER_MS;
  if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) return null;

  const out = new Uint8Array(trimmedSamples * 2);
  const outView = new DataView(out.buffer);
  const fadeInLen = Math.min(FADE_IN_SAMPLES, trimmedSamples >> 2);
  const fadeOutLen = Math.min(FADE_OUT_SAMPLES, trimmedSamples >> 2);

  let totalSumSq = 0;
  for (let i = 0; i < trimmedSamples; i++) {
    let sample = view.getInt16((trimStart + i) * 2, true);
    if (fadeInLen > 0 && i < fadeInLen) {
      sample = Math.round((sample * i) / fadeInLen);
    }
    const tailOffset = trimmedSamples - 1 - i;
    if (fadeOutLen > 0 && tailOffset < fadeOutLen) {
      sample = Math.round((sample * tailOffset) / fadeOutLen);
    }
    const clamped = Math.max(-32_768, Math.min(32_767, sample));
    outView.setInt16(i * 2, clamped, true);
    const norm = clamped / 32_768;
    totalSumSq += norm * norm;
  }

  const overallRms = Math.sqrt(totalSumSq / trimmedSamples);
  if (overallRms < MIN_OVERALL_RMS) return null;
  return out;
}

export function pcm24kDurationMs(pcm: Uint8Array): number {
  return Math.round(pcm.byteLength / BYTES_PER_MS);
}

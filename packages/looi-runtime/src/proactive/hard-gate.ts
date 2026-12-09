import type {
  ProactiveAction,
  ProactiveEvent,
  ProactiveHostState,
} from "./types.js";

const DEFAULT_DEDUPE_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_RATE_WINDOW_MS = 10 * 60_000;
const DEFAULT_GLOBAL_MAX_UNSOLICITED = 6;
const DEFAULT_SOURCE_MAX_UNSOLICITED = 3;
const DEFAULT_MAX_ORAL_CHARS = 120;

export interface HardGateConfig {
  readonly dedupeCooldownMs?: number;
  readonly rateWindowMs?: number;
  readonly globalMaxUnsolicited?: number;
  readonly sourceMaxUnsolicited?: number;
}

export interface HardGateState {
  readonly seenEventIds: Set<string>;
  readonly dedupeLastSentMs: Map<string, number>;
  readonly globalUnsolicitedTimestamps: number[];
  readonly sourceUnsolicitedTimestamps: Map<string, number[]>;
}

export type HardGateVerdict =
  | { readonly outcome: "fast_track_speak"; readonly reason: string; readonly coalesce: boolean }
  | { readonly outcome: "needs_judge"; readonly reason: string }
  | {
      readonly outcome: "terminal";
      readonly action: Extract<ProactiveAction, "silent_record" | "visual_only" | "os_notification">;
      readonly reason: string;
      readonly suppressedReason: string;
      readonly osSilent?: boolean;
    };

export function createHardGateState(): HardGateState {
  return {
    seenEventIds: new Set<string>(),
    dedupeLastSentMs: new Map<string, number>(),
    globalUnsolicitedTimestamps: [],
    sourceUnsolicitedTimestamps: new Map<string, number[]>(),
  };
}

/** Converts Markdown/technical strings into concise, natural plain text suitable for TTS. */
export function toOralPlainText(raw: string, maxChars = DEFAULT_MAX_ORAL_CHARS): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, " ")
    .replace(/\|/g, "，")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/(?<=[A-Za-z0-9])_+(?=[A-Za-z0-9])/g, " ")
    .replace(/[*_~]+/g, "")
    .replace(/[，,]{2,}/g, "，")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars);
  const boundary = Math.max(
    slice.lastIndexOf("。"),
    slice.lastIndexOf("！"),
    slice.lastIndexOf("？"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("; "),
    slice.lastIndexOf("；"),
    slice.lastIndexOf("，"),
  );
  return (boundary >= Math.floor(maxChars * 0.45) ? slice.slice(0, boundary + 1) : slice).trim();
}

function pruneWindow(timestamps: number[], cutoffMs: number): void {
  while (timestamps.length > 0 && timestamps[0]! < cutoffMs) {
    timestamps.shift();
  }
}

export function isUnsolicitedEvent(event: ProactiveEvent): boolean {
  return (
    event.contract !== "user_explicit" &&
    event.contract !== "user_delegated" &&
    event.category !== "approval_needed" &&
    event.urgencyHint !== "critical"
  );
}

/** Records a spoken unsolicited event so cooldown and token-bucket rate limits stay accurate. */
export function recordSpokenDelivery(
  gateState: HardGateState,
  event: ProactiveEvent,
  nowMs: number,
  config: HardGateConfig = {},
): void {
  if (event.dedupeKey) {
    gateState.dedupeLastSentMs.set(event.dedupeKey, nowMs);
    if (gateState.dedupeLastSentMs.size > 256) {
      const oldestKey = gateState.dedupeLastSentMs.keys().next().value;
      if (oldestKey !== undefined) gateState.dedupeLastSentMs.delete(oldestKey);
    }
  }
  if (!isUnsolicitedEvent(event)) return;
  const windowMs = config.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const cutoff = nowMs - windowMs;
  pruneWindow(gateState.globalUnsolicitedTimestamps, cutoff);
  gateState.globalUnsolicitedTimestamps.push(nowMs);
  const perSource = gateState.sourceUnsolicitedTimestamps.get(event.source) ?? [];
  pruneWindow(perSource, cutoff);
  perSource.push(nowMs);
  gateState.sourceUnsolicitedTimestamps.set(event.source, perSource);
}

/**
 * Layer 0 deterministic hard gates (0ms, 0 LLM cost).
 * Protects quiet hours, exclusive stages, background lifecycle, dedupe cooldowns,
 * and fast-tracks explicit user contracts without risking LLM mis-suppression.
 */
export function evaluateHardGate(
  event: ProactiveEvent,
  host: ProactiveHostState,
  gateState: HardGateState,
  nowMs: number,
  config: HardGateConfig = {},
): HardGateVerdict {
  const effectiveText = (event.spokenCandidate || event.rawSummary || event.title).trim();
  if (!effectiveText) {
    return {
      outcome: "terminal",
      action: "silent_record",
      reason: "Event payload is empty",
      suppressedReason: "empty_content",
    };
  }

  if (event.urgencyHint === "silent") {
    return {
      outcome: "terminal",
      action: "silent_record",
      reason: "Event explicitly marked silent",
      suppressedReason: "urgency_silent",
    };
  }

  if (event.expiresAtMs !== undefined && nowMs > event.expiresAtMs) {
    return {
      outcome: "terminal",
      action: "silent_record",
      reason: "Event expired before delivery",
      suppressedReason: "expired",
    };
  }

  if (gateState.seenEventIds.has(event.id)) {
    return {
      outcome: "terminal",
      action: "silent_record",
      reason: `Duplicate event id "${event.id}"`,
      suppressedReason: "duplicate_event_id",
    };
  }
  if (gateState.seenEventIds.size >= 512) {
    const oldest = gateState.seenEventIds.values().next().value;
    if (oldest !== undefined) gateState.seenEventIds.delete(oldest);
  }
  gateState.seenEventIds.add(event.id);

  const isCritical = event.urgencyHint === "critical";
  const isGuaranteedContract =
    event.contract === "user_explicit" ||
    event.contract === "user_delegated" ||
    event.category === "approval_needed";

  if (event.dedupeKey && !isCritical && event.contract !== "user_explicit") {
    const cooldownMs = config.dedupeCooldownMs ?? DEFAULT_DEDUPE_COOLDOWN_MS;
    const lastSent = gateState.dedupeLastSentMs.get(event.dedupeKey);
    if (lastSent !== undefined && nowMs - lastSent < cooldownMs) {
      return {
        outcome: "terminal",
        action: "silent_record",
        reason: `Suppressed duplicate dedupeKey "${event.dedupeKey}" within cooldown`,
        suppressedReason: "dedupe_cooldown",
      };
    }
  }

  if (!host.foregroundActive) {
    if (!isGuaranteedContract && !isCritical && event.urgencyHint === "low") {
      return {
        outcome: "terminal",
        action: "silent_record",
        reason: "Low-urgency event while app is in background",
        suppressedReason: "background_low_urgency",
      };
    }
    return {
      outcome: "terminal",
      action: "os_notification",
      reason: "App is in background; routed to OS notification",
      suppressedReason: "app_background",
      osSilent: host.isQuietHoursNow && !isCritical,
    };
  }

  if (host.isQuietHoursNow && !isCritical) {
    return {
      outcome: "terminal",
      action: "visual_only",
      reason: "Global quiet hours active; downgraded to visual notice",
      suppressedReason: "quiet_hours_suppressed",
    };
  }

  if (
    host.exclusiveStagePluginId &&
    !isCritical &&
    event.source !== `plugin:${host.exclusiveStagePluginId}`
  ) {
    return {
      outcome: "terminal",
      action: "visual_only",
      reason: `Exclusive stage "${host.exclusiveStagePluginId}" is active; downgraded to visual notice`,
      suppressedReason: "exclusive_stage_active",
    };
  }

  if (host.voicePurpose === "preview" && !isCritical) {
    return {
      outcome: "terminal",
      action: "visual_only",
      reason: "Voice preview is active; downgraded to visual notice",
      suppressedReason: "voice_preview_active",
    };
  }

  if (isUnsolicitedEvent(event)) {
    const windowMs = config.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    const cutoff = nowMs - windowMs;
    pruneWindow(gateState.globalUnsolicitedTimestamps, cutoff);
    const perSource = gateState.sourceUnsolicitedTimestamps.get(event.source) ?? [];
    pruneWindow(perSource, cutoff);
    const globalLimit = config.globalMaxUnsolicited ?? DEFAULT_GLOBAL_MAX_UNSOLICITED;
    const sourceLimit = config.sourceMaxUnsolicited ?? DEFAULT_SOURCE_MAX_UNSOLICITED;
    if (
      gateState.globalUnsolicitedTimestamps.length >= globalLimit ||
      perSource.length >= sourceLimit
    ) {
      return {
        outcome: "terminal",
        action: "visual_only",
        reason: "Unsolicited speech rate limit reached; downgraded to visual notice",
        suppressedReason: "rate_limited",
      };
    }
  }

  if (isGuaranteedContract || isCritical) {
    return {
      outcome: "fast_track_speak",
      reason: isCritical
        ? "Critical urgency fast-track"
        : event.category === "approval_needed"
          ? "Approval interaction fast-track"
          : `Explicit contract (${event.contract}) fast-track`,
      coalesce: false,
    };
  }

  return {
    outcome: "needs_judge",
    reason: `Contract "${event.contract}" requires semantic salience evaluation`,
  };
}

import type { VoiceConversationMessage, VoiceState } from "../runtime/voice/types.js";

export interface VoiceTranscriptEntry {
  readonly key: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly live: boolean;
}

export interface TranscriptScrollMetrics {
  readonly offset: { readonly y: number };
  readonly size: { readonly height: number };
  readonly contentSize: { readonly height: number };
}

export interface TranscriptPinState {
  readonly pinnedToBottom: boolean;
  readonly lastScrollY: number;
}

const ACTIVE_VOICE_PHASES = new Set<VoiceState["phase"]>([
  "connecting",
  "listening",
  "speaking",
]);

/** Returns true when a live non-preview voice conversation is currently active. */
export function isVoiceConversationActive(state?: Pick<VoiceState, "phase" | "purpose">): boolean {
  if (!state) return false;
  return state.purpose !== "preview" && ACTIVE_VOICE_PHASES.has(state.phase);
}

/** VoiceStagePane shows 2-line live subtitles only during an active non-preview conversation. */
export function shouldShowVoiceStageSubtitles(
  state?: Pick<VoiceState, "phase" | "purpose" | "userTranscript" | "transcript">,
): boolean {
  if (!isVoiceConversationActive(state)) return false;
  return Boolean(state?.userTranscript?.trim() || state?.transcript?.trim());
}

/**
 * Merges retained committed voice turns with the active turn's live partial
 * `userTranscript` and `transcript` at the bottom without duplicating already
 * committed tail turns.
 */
export function buildVoiceTranscriptEntries(
  messages: readonly VoiceConversationMessage[],
  state?: Pick<VoiceState, "phase" | "purpose" | "userTranscript" | "transcript">,
): VoiceTranscriptEntry[] {
  const entries: VoiceTranscriptEntry[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const content = message?.content?.trim();
    if (!content) continue;
    entries.push({
      key: `turn-${i}-${message.role}`,
      role: message.role,
      content,
      live: false,
    });
  }

  if (!isVoiceConversationActive(state)) {
    return entries;
  }

  const liveUser = state?.userTranscript?.trim() ?? "";
  const liveAssistant = state?.transcript?.trim() ?? "";
  if (!liveUser && !liveAssistant) {
    return entries;
  }

  const last = entries[entries.length - 1];
  const prev = entries[entries.length - 2];

  const userAlreadyCommitted =
    Boolean(liveUser) &&
    ((last?.role === "user" && last.content === liveUser) ||
      (last?.role === "assistant" && prev?.role === "user" && prev.content === liveUser));

  const assistantAlreadyCommitted =
    Boolean(liveAssistant) && last?.role === "assistant" && last.content === liveAssistant;

  if (liveUser && !userAlreadyCommitted) {
    entries.push({
      key: "live-user",
      role: "user",
      content: liveUser,
      live: true,
    });
  }

  if (liveAssistant && !assistantAlreadyCommitted) {
    entries.push({
      key: "live-assistant",
      role: "assistant",
      content: liveAssistant,
      live: true,
    });
  }

  return entries;
}

/** Formats multi-turn voice transcript entries into a clean clipboard string. */
export function formatVoiceTranscriptForCopy(
  entries: readonly Pick<VoiceTranscriptEntry, "role" | "content">[],
  labels: { readonly user: string; readonly assistant: string },
): string {
  return entries
    .map((entry) => {
      const prefix = entry.role === "user" ? labels.user : labels.assistant;
      return `${prefix}${entry.content}`;
    })
    .join("\n\n");
}

/**
 * Tracks whether the transcript scroll view should stay pinned to the bottom.
 * Unpins only when the user scrolls upward away from the bottom edge, and
 * re-pins automatically when within `thresholdPt` of the bottom.
 */
export function nextTranscriptPinState(
  previous: TranscriptPinState,
  event: TranscriptScrollMetrics,
  thresholdPt = 24,
): TranscriptPinState {
  const limit = Math.max(0, event.contentSize.height - event.size.height);
  const y = Math.min(limit, Math.max(0, event.offset.y));
  const distanceFromBottom = Math.max(0, limit - y);

  if (distanceFromBottom <= thresholdPt) {
    return { pinnedToBottom: true, lastScrollY: y };
  }
  if (y < previous.lastScrollY - 2) {
    return { pinnedToBottom: false, lastScrollY: y };
  }
  return { pinnedToBottom: previous.pinnedToBottom, lastScrollY: y };
}

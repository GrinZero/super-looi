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

export const RESPONSE_COPY_FEEDBACK_MS = 2000;

export type ResponseCopyFeedbackState =
  | { readonly kind: "none"; readonly seq: number }
  | { readonly kind: "all"; readonly seq: number }
  | { readonly kind: "turn"; readonly turnKey: string; readonly seq: number };

export const INITIAL_COPY_FEEDBACK_STATE: ResponseCopyFeedbackState = {
  kind: "none",
  seq: 0,
};

export interface ResponsePanelModeSnapshot {
  readonly open: boolean;
  readonly showingTranscript: boolean;
}

/** Returns true only when panel visibility or transcript/reply display mode changes. */
export function shouldResetCopyFeedback(
  previous: ResponsePanelModeSnapshot,
  next: ResponsePanelModeSnapshot,
): boolean {
  return (
    !next.open ||
    previous.open !== next.open ||
    previous.showingTranscript !== next.showingTranscript
  );
}

/** Marks the full-response / copy-all action as copied and bumps seq to restart the auto-clear timer. */
export function markCopyAllFeedback(
  previous: ResponseCopyFeedbackState,
): ResponseCopyFeedbackState {
  return { kind: "all", seq: previous.seq + 1 };
}

/** Marks a specific transcript turn as copied and bumps seq to restart the auto-clear timer. */
export function markCopyTurnFeedback(
  previous: ResponseCopyFeedbackState,
  turnKey: string,
): ResponseCopyFeedbackState {
  return { kind: "turn", turnKey, seq: previous.seq + 1 };
}

/** Clears active copy confirmation while preserving seq monotonicity. */
export function clearCopyFeedback(
  previous: ResponseCopyFeedbackState,
): ResponseCopyFeedbackState {
  if (previous.kind === "none") return previous;
  return { kind: "none", seq: previous.seq };
}

export function isAllCopied(state: ResponseCopyFeedbackState): boolean {
  return state.kind === "all";
}

export function isTurnCopied(state: ResponseCopyFeedbackState, turnKey: string): boolean {
  return state.kind === "turn" && state.turnKey === turnKey;
}

/**
 * Re-pins the transcript scroll view to the bottom while clamping `lastScrollY`
 * to the current scroll position so intermediate animated `scrollTo` frames
 * moving downward toward `targetY` do not trigger upward-scroll unpinning.
 */
export function repinTranscriptState(
  previous: TranscriptPinState,
  targetY: number,
): TranscriptPinState {
  return {
    pinnedToBottom: true,
    lastScrollY: Math.min(previous.lastScrollY, Math.max(0, targetY)),
  };
}

/** Shows the footer "Back to bottom" button only in scrollable voice transcript mode when unpinned. */
export function shouldShowBackToBottom(params: {
  readonly showingTranscript: boolean;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly pinState: TranscriptPinState;
}): boolean {
  return (
    params.showingTranscript &&
    params.viewportHeight > 0 &&
    params.contentHeight > params.viewportHeight &&
    !params.pinState.pinnedToBottom
  );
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

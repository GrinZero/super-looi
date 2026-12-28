import type { VoiceState } from "./runtime/voice/types.js";
import type { NotifyOptions } from "./store-toast.js";

/**
 * Options for voice failure notifications: explicit error tone (translated
 * `@looi:` payloads carry no `[stage]` diagnostic prefix) and global scope so
 * the toast survives ordinary tab switches while the user may still be reading.
 */
export const VOICE_ERROR_NOTIFY_OPTIONS: NotifyOptions = {
  tone: "error",
  scope: "global",
};

/**
 * A voice error counts as a fresh occurrence — worth a new notification — when
 * the error text changes or the runtime bumps `errorSeq` for a repeated
 * identical failure. String-equality alone swallows repeated identical errors.
 */
export function isFreshVoiceError(previous: Pick<VoiceState, "error" | "errorSeq">, next: Pick<VoiceState, "error" | "errorSeq">): boolean {
  if (!next.error) return false;
  return next.error !== previous.error || next.errorSeq !== previous.errorSeq;
}

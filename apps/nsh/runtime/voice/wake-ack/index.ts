export {
  WAKE_ACK_SAMPLE_RATE,
  normalizeWakeAckMode,
  pcm24kDurationMs,
  trimAndValidateWakeAckPcm,
  wakeAckCacheKey,
  wakeAckCredentialFingerprint,
  wakeAckPhrases,
  type WakeAckMode,
  type WakeAckVoiceKey,
} from "./catalog.js";
export { WakeAckStore, type WakeAckCachedClip } from "./store.js";
export {
  synthesizeMissingWakeAckClips,
  type WakeAckSynthesisFailure,
  type WakeAckSynthesisResult,
  type WakeAckSynthesisTarget,
} from "./synthesizer.js";
export {
  WakeAckController,
  type WakeAckArmContext,
  type WakeAckControllerOptions,
  type WakeAckProfile,
  type WakeAckTelemetryEvent,
} from "./controller.js";

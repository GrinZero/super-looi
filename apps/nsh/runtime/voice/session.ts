import type { PluginVoiceTool } from "../plugins/contracts.js";
import type { VoiceProactiveNotice, VoiceState } from "./types.js";

export type VoiceSessionPurpose = "conversation" | "preview";

export type VoiceSessionStatePatch = Partial<
  Pick<
    VoiceState,
    | "phase"
    | "muted"
    | "transcript"
    | "userTranscript"
    | "purpose"
    | "activeVoiceId"
    | "error"
  >
>;

/**
 * Unified foreground voice session contract shared by Realtime (`LiveVoiceSession`)
 * and Cascaded (`CascadedVoiceSession`) pipelines.
 */
export interface VoiceSession {
  registeredTools(): import("@super-looi/runtime/agent/tool-inventory").ToolDetails[];
  readonly isDisposed: boolean;
  readonly sessionPurpose: VoiceSessionPurpose;
  readonly isMuted: boolean;

  open(): Promise<void>;
  dispose(
    mode: "graceful" | "immediate",
    reason?: string,
    failure?: import("@super-looi/runtime/proactive").ProactiveFailure,
  ): void;
  mute(value: boolean): void;
  interrupt(trigger?: "manual" | "server_vad"): void;
  enqueueNotice(notice: VoiceProactiveNotice): void;
  cancelNotice(notice: VoiceProactiveNotice): void;
  takePendingNotices(): VoiceProactiveNotice[];
  updateContextNote(note: string, syncImmediately?: boolean): void;
  refreshAmbientContext?(syncImmediately?: boolean): void;
  updatePluginContext(note: string, syncImmediately?: boolean): void;
  updatePluginVoiceTools(
    pluginTools: readonly PluginVoiceTool[],
    syncImmediately?: boolean,
  ): void;
  holdIdleFor(durationMs: number): void;
}

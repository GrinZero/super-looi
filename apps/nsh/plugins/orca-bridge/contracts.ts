import type {
  DisconnectReason,
  EmbodiedCameraPermission,
  EmbodiedWebRtcConnectionState,
  MacHostSnapshot,
  MacTaskNotification,
  MacTaskStatus,
} from "@super-looi/orca-bridge-protocol";

export type OrcaBridgeConnectionState =
  | "unpaired"
  | "connecting"
  | "connected"
  | "backgrounded"
  | "reconnecting"
  | "disconnected"
  | "error";

export interface OrcaBridgeAuditEntry {
  readonly id: string;
  readonly direction: "mobile_to_mac" | "mac_to_mobile";
  readonly method: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly timestamp: number;
  readonly stage?: string;
  readonly code?: string;
}

export type NotificationMode = "smart" | "silent" | "off";

/** Legacy values accepted when normalizing persisted settings or older commands. */
export type LegacyNotificationMode = NotificationMode | "both" | "screen" | "voice";

export interface NotificationSettings {
  readonly mode: NotificationMode;
}

export const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  mode: "smart",
};

export function normalizeNotificationMode(raw: unknown): NotificationMode {
  switch (raw) {
    case "smart":
    case "both":
    case "voice":
      return "smart";
    case "silent":
    case "screen":
      return "silent";
    case "off":
      return "off";
    default:
      return DEFAULT_NOTIFICATIONS.mode;
  }
}

export function normalizeNotificationSettings(raw: unknown): NotificationSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_NOTIFICATIONS;
  const record = raw as { mode?: unknown };
  return { mode: normalizeNotificationMode(record.mode) };
}

export function countTaskStatuses(tasks: readonly MacTaskNotification[]) {
  const counts = { completed: 0, failed: 0, needs_input: 0 };
  for (const task of tasks) counts[task.status]++;
  return counts;
}

export function primaryTaskStatus(tasks: readonly MacTaskNotification[]): MacTaskStatus {
  const counts = countTaskStatuses(tasks);
  if (counts.failed > 0) return "failed";
  if (counts.needs_input > 0) return "needs_input";
  return "completed";
}

export type TaskDecisionAction = "speak_now" | "visual_only" | "silent_log";

export type TaskDecisionSource =
  | "decision_api"
  | "proactive_fallback"
  | "quiet_hours"
  | "user_silent"
  | "manual_speak";

export interface TaskDecisionError {
  readonly stage: string;
  readonly code?: string | number;
  readonly reason: string;
}

export interface TaskBannerDecision {
  readonly source: TaskDecisionSource;
  readonly action: TaskDecisionAction;
  readonly model?: string;
  readonly confidence?: number;
  readonly followUpExpected: boolean;
  readonly reason: string;
  readonly decidedAt: number;
  readonly latencyMs?: number;
  readonly error?: TaskDecisionError;
}

export type TaskSpeechPhase =
  | "idle"
  | "evaluating"
  | "speaking"
  | "spoken"
  | "skipped"
  | "failed";

export interface TaskBanner {
  readonly id: string;
  readonly tasks: readonly MacTaskNotification[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly speechPhase: TaskSpeechPhase;
  readonly spokenText?: string;
  readonly speechError?: string;
  readonly decision?: TaskBannerDecision;
}

export interface OrcaBridgePluginState {
  readonly notifications: NotificationSettings;
  readonly taskBanner?: TaskBanner;
  readonly connectionState: OrcaBridgeConnectionState;
  readonly paired: boolean;
  readonly macHost?: string;
  readonly macPort?: number;
  readonly macId?: string;
  readonly macName?: string;
  readonly mobileDeviceId: string;
  readonly rttMs: number | null;
  readonly trustPairedMacL2: boolean;
  readonly embodiedModeActive: boolean;
  readonly embodiedCameraPermission: EmbodiedCameraPermission;
  readonly embodiedStreaming: boolean;
  readonly embodiedWebRtcState: EmbodiedWebRtcConnectionState;
  readonly embodiedFacing: "front" | "back";
  readonly embodiedAudioReceive: boolean;
  readonly embodiedAudioSend: boolean;
  readonly embodiedDataChannelOpen: boolean;
  readonly embodiedServoActive: boolean;
  readonly embodiedLastAction?: string;
  readonly disconnectReason?: DisconnectReason;
  readonly lastHostSnapshot?: MacHostSnapshot;
  readonly auditLogs: readonly OrcaBridgeAuditEntry[];
}

export type OrcaBridgePluginCommand =
  | { readonly type: "set_notifications"; readonly patch: { readonly mode?: LegacyNotificationMode } }
  | { readonly type: "dismiss_task_banner" }
  | { readonly type: "speak_task_banner" }
  | { readonly type: "stop_task_speech" }
  | { readonly type: "pair_with_code"; readonly code: string }
  | { readonly type: "update_target"; readonly host: string; readonly port?: number }
  | { readonly type: "reconnect" }
  | { readonly type: "disconnect" }
  | { readonly type: "unpair" }
  | { readonly type: "set_trust_l2"; readonly trust: boolean }
  | { readonly type: "set_embodied_mode"; readonly active: boolean }
  | { readonly type: "embodied_emergency_stop" };

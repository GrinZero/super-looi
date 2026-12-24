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

export type NotificationMode = "both" | "screen" | "voice" | "off";

export interface NotificationSettings extends Readonly<Record<MacTaskStatus, boolean>> {
  readonly mode: NotificationMode;
}

export const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  mode: "screen",
  completed: true,
  failed: true,
  needs_input: true,
};

export const TASK_LABELS = {
  completed: "orcaTaskCompleted",
  failed: "orcaTaskFailed",
  needs_input: "orcaTaskNeedsInput",
} as const;

export function countTaskStatuses(tasks: readonly MacTaskNotification[]) {
  const counts = { completed: 0, failed: 0, needs_input: 0 };
  for (const task of tasks) counts[task.status]++;
  return counts;
}

export interface TaskBanner {
  readonly tasks: readonly MacTaskNotification[];
  readonly expiresAt: number;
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
  | { readonly type: "set_notifications"; readonly patch: Partial<NotificationSettings> }
  | { readonly type: "pair_with_code"; readonly code: string }
  | { readonly type: "update_target"; readonly host: string; readonly port?: number }
  | { readonly type: "reconnect" }
  | { readonly type: "disconnect" }
  | { readonly type: "unpair" }
  | { readonly type: "set_trust_l2"; readonly trust: boolean }
  | { readonly type: "set_embodied_mode"; readonly active: boolean }
  | { readonly type: "embodied_emergency_stop" };

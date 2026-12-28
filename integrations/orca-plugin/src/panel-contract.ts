import type { PhoneRequest, PhoneStatus } from "./generated/protocol.js";
import type {
  BridgeError,
  DisconnectReason,
  MacAuditEntry,
  MobileBodyPulseParams,
  MobileBodyPulseResult,
  MobileBodyServoDriveParams,
  MobileBodyServoDriveResult,
  MobileBodyStopResult,
  MobileCameraCaptureParams,
  MobileCameraFrameResult,
  MobileCancelTaskResult,
  MobileEmbodiedChangedEvent,
  MobileEmbodiedStatus,
  MobileMemoryListResult,
  MobileMemoryReadResult,
  MobileMemorySearchResult,
  MobileMotionHeadingParams,
  MobileMotionHeadingResult,
  MobileOverviewSnapshot,
  MobileScheduleCreateInput,
  MobileScheduleCreateResult,
  MobileScheduleDeleteResult,
  MobileScheduleRunNowResult,
  MobileScheduleRunsListResult,
  MobileScheduleSetEnabledResult,
  MobileSchedulesSnapshot,
  MobileScheduleSyncResult,
  MobileScheduleUpdatePatch,
  MobileScheduleUpdateResult,
  MobileTaskDetail,
  MobileTasksPage,
  MobileTaskTraceExport,
  MobileWebRtcAnswerResult,
  MobileWebRtcCloseParams,
  MobileWebRtcIceEvent,
  MobileWebRtcIceParams,
  MobileWebRtcIceResult,
  MobileWebRtcOfferParams,
  MobileWebRtcReconfigureParams,
  MobileWebRtcState,
  MobileWebRtcStateEvent,
  MobileWorkspaceChunkResult,
  MobileWorkspaceListResult,
  MobileWorkspaceReadResult,
} from "./generated/protocol.js";

export type BridgeConnectionStatus =
  | "unpaired"
  | "waiting"
  | "connected"
  | "backgrounded"
  | "reconnecting"
  | "error";

export interface ActivePairingInfo {
  readonly code: string;
  readonly qrDataUrl: string;
  readonly host: string;
  readonly port: number;
  readonly macId: string;
  readonly deviceName: string;
  readonly expiresAt: number;
}

export interface PairedDeviceMeta {
  readonly mobileDeviceId: string;
  readonly mobileDeviceName: string;
  readonly platform: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number;
}

export type HostAddressKind = "lan" | "tailscale" | "vpn" | "other";

export interface HostAddressCandidate {
  readonly address: string;
  readonly interfaceName: string;
  readonly kind: HostAddressKind;
  readonly recommended?: boolean;
}

export interface BridgePanelSnapshot {
  readonly status: BridgeConnectionStatus;
  readonly listeningPort: number;
  readonly bindHost: string;
  readonly advertisedHost: string;
  readonly advertisedHostMode: "auto" | "manual";
  readonly availableHosts: readonly HostAddressCandidate[];
  readonly allowRemoteControl: boolean;
  readonly rttMs: number | null;
  readonly disconnectReason?: DisconnectReason;
  readonly lastError?: BridgeError;
  readonly pairedDevice?: PairedDeviceMeta;
  readonly pairing?: ActivePairingInfo;
  readonly auditLogs: readonly MacAuditEntry[];
}

export type WorkbenchPanelTab = "overview" | "embodied" | "tasks" | "schedules" | "memory" | "workspace" | "phone";

export interface WorkbenchOpenResult {
  readonly opened: true;
  readonly reused: boolean;
  readonly url: string;
  readonly authUrl: string;
}

export interface WorkbenchServerInfo {
  readonly url: string;
  readonly authUrl: string;
  readonly cliEntryPath?: string;
}

declare module "orca" {
  interface PluginRequests {
    "workbench.open": {
      input: { tab?: WorkbenchPanelTab } | undefined;
      output: WorkbenchOpenResult;
    };
    "workbench.info": {
      output: WorkbenchServerInfo;
    };
    "bridge.state": {
      output: BridgePanelSnapshot;
    };
    "bridge.startPairing": {
      input: { ttlSeconds?: number; host?: string } | undefined;
      output: BridgePanelSnapshot;
    };
    "bridge.setAdvertisedHost": {
      input: { host: string | null };
      output: BridgePanelSnapshot;
    };
    "bridge.disconnect": {
      output: BridgePanelSnapshot;
    };
    "bridge.unpair": {
      output: BridgePanelSnapshot;
    };
    "mobile.phone.run": { input: PhoneRequest; output: PhoneStatus };
    "mobile.phone.schedule": { input: PhoneRequest; output: PhoneStatus };
    "mobile.phone.status": { input: { mobileDeviceId: string }; output: PhoneStatus };
    "mobile.phone.cancel": { input: Pick<PhoneRequest, "mobileDeviceId" | "taskId" | "runId">; output: PhoneStatus };
    "mobile.overview.get": {
      output: MobileOverviewSnapshot;
    };
    "mobile.tasks.list": {
      input: { offset?: number; limit?: number } | undefined;
      output: MobileTasksPage;
    };
    "mobile.tasks.get": {
      input: { taskId: string };
      output: MobileTaskDetail;
    };
    "mobile.tasks.exportTrace": {
      input: { taskId: string };
      output: MobileTaskTraceExport;
    };
    "mobile.tasks.cancel": {
      input: { taskId: string };
      output: MobileCancelTaskResult;
    };
    "mobile.memory.list": {
      input: { dir?: string } | undefined;
      output: MobileMemoryListResult;
    };
    "mobile.memory.read": {
      input: { path: string };
      output: MobileMemoryReadResult;
    };
    "mobile.memory.search": {
      input: { query: string; limit?: number };
      output: MobileMemorySearchResult;
    };
    "mobile.workspace.list": {
      input: { dir?: string; maxEntries?: number } | undefined;
      output: MobileWorkspaceListResult;
    };
    "mobile.workspace.read": {
      input: { path: string; maxBytes?: number };
      output: MobileWorkspaceReadResult;
    };
    "mobile.workspace.readChunk": {
      input: { path: string; offset?: number; length?: number; mode?: "raw" | "preview" };
      output: MobileWorkspaceChunkResult;
    };
    "mobile.schedules.snapshot": {
      output: MobileSchedulesSnapshot;
    };
    "mobile.schedules.runs.list": {
      input: { ruleId?: string; limit?: number } | undefined;
      output: MobileScheduleRunsListResult;
    };
    "mobile.schedules.create": {
      input: MobileScheduleCreateInput;
      output: MobileScheduleCreateResult;
    };
    "mobile.schedules.update": {
      input: { ruleId: string; patch: MobileScheduleUpdatePatch };
      output: MobileScheduleUpdateResult;
    };
    "mobile.schedules.setEnabled": {
      input: { ruleId: string; enabled: boolean };
      output: MobileScheduleSetEnabledResult;
    };
    "mobile.schedules.runNow": {
      input: { ruleId: string };
      output: MobileScheduleRunNowResult;
    };
    "mobile.schedules.delete": {
      input: { ruleId: string };
      output: MobileScheduleDeleteResult;
    };
    "mobile.schedules.sync": {
      output: MobileScheduleSyncResult;
    };
    "mobile.embodied.status": {
      output: MobileEmbodiedStatus;
    };
    "mobile.camera.capture": {
      input: MobileCameraCaptureParams | undefined;
      output: MobileCameraFrameResult;
    };
    "mobile.webrtc.offer": {
      input: MobileWebRtcOfferParams;
      output: MobileWebRtcAnswerResult;
    };
    "mobile.webrtc.ice": {
      input: MobileWebRtcIceParams;
      output: MobileWebRtcIceResult;
    };
    "mobile.webrtc.reconfigure": {
      input: MobileWebRtcReconfigureParams;
      output: MobileWebRtcState;
    };
    "mobile.webrtc.close": {
      input: MobileWebRtcCloseParams | undefined;
      output: MobileWebRtcState;
    };
    "mobile.body.pulse": {
      input: MobileBodyPulseParams;
      output: MobileBodyPulseResult;
    };
    "mobile.body.servo.drive": {
      input: MobileBodyServoDriveParams;
      output: MobileBodyServoDriveResult;
    };
    "mobile.body.stop": {
      output: MobileBodyStopResult;
    };
    "mobile.motion.heading": {
      input: MobileMotionHeadingParams | undefined;
      output: MobileMotionHeadingResult;
    };
  }

  interface PluginPanelEvents {
    "bridge.state.changed": BridgePanelSnapshot;
    "mobile.tasks.changed": { updatedAt: number; historyChanged?: boolean };
    "mobile.phone.changed": { updatedAt: number };
    "mobile.schedules.changed": { kind?: string; ruleId?: string; runId?: string; updatedAt: number };
    "mobile.embodied.changed": MobileEmbodiedChangedEvent;
    "mobile.webrtc.ice": MobileWebRtcIceEvent;
    "mobile.webrtc.state": MobileWebRtcStateEvent;
    "workbench.navigate": { tab: WorkbenchPanelTab };
  }
}

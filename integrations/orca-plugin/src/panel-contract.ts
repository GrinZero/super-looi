import type {
  BridgeError,
  DisconnectReason,
  MacAuditEntry,
  MobileCancelTaskResult,
  MobileMemoryListResult,
  MobileMemoryReadResult,
  MobileMemorySearchResult,
  MobileOverviewSnapshot,
  MobileTaskDetail,
  MobileTasksPage,
  MobileTaskTraceExport,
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

export type WorkbenchPanelTab = "overview" | "tasks" | "memory" | "workspace";

export interface WorkbenchOpenResult {
  readonly opened: true;
  readonly reused: boolean;
  readonly url: string;
  readonly authUrl: string;
}

export interface WorkbenchServerInfo {
  readonly url: string;
  readonly authUrl: string;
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
      input: { path: string };
      output: MobileWorkspaceReadResult;
    };
    "mobile.workspace.readChunk": {
      input: { path: string; offset?: number; length?: number };
      output: MobileWorkspaceChunkResult;
    };
  }

  interface PluginPanelEvents {
    "bridge.state.changed": BridgePanelSnapshot;
    "mobile.tasks.changed": { updatedAt: number; historyChanged?: boolean };
    "workbench.navigate": { tab: WorkbenchPanelTab };
  }
}

import type {
  EmbodiedCameraDimension,
  EmbodiedCameraFacing,
  EmbodiedTeleopTelemetryMessage,
  EmbodiedWebRtcConnectionState,
  MobileEmbodiedStatus,
  MobileMemoryEntry,
  MobileMemoryReadResult,
  MobileMemorySearchHit,
  MobileOverviewSnapshot,
  MobileScheduleRunRecord,
  MobileSchedulesSnapshot,
  MobileTaskDetail,
  MobileTasksPage,
  MobileWorkspaceEntry,
  MobileWorkspaceReadResult,
} from "../generated/protocol.js";
import type { BridgePanelSnapshot, WorkbenchServerInfo } from "../panel-contract.js";
import type {
  ScheduleFormDraft,
  ScheduleRuleFilterId,
  ScheduleRunFilterId,
  ScheduleViewMode,
} from "./schedule-helpers.ts";
import type { AuditFilterId, TaskFilterId } from "./view-model.ts";
import type { WebRtcClientStats } from "./webrtc-client.ts";

export type SurfaceMode = "workbench" | "sidebar";
export type WorkbenchTabId = "overview" | "embodied" | "tasks" | "schedules" | "memory" | "workspace" | "phone";

export interface EditorTypographyState {
  readonly cssFontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
}

export interface BinaryInspectorInfo {
  readonly path: string;
  readonly sizeBytes?: number;
  readonly code: string;
  readonly reason: string;
}

export interface DownloadStatusState {
  readonly path: string;
  readonly loadedBytes: number;
  readonly totalBytes: number;
  readonly status: "downloading" | "saved" | "cancelled" | "error";
  readonly error?: string;
}

export interface WorkbenchState {
  readonly surface: SurfaceMode;
  readonly colorScheme: "light" | "dark";
  readonly editorTypography: EditorTypographyState | null;
  readonly activeTab: WorkbenchTabId;
  readonly snapshot: BridgePanelSnapshot | null;
  readonly overview: MobileOverviewSnapshot | null;
  readonly embodiedStatus: MobileEmbodiedStatus | null;
  readonly embodiedServerInfo: WorkbenchServerInfo | null;
  readonly embodiedSnapshotDataUrl: string | null;
  readonly embodiedSnapshotMeta: { readonly width: number; readonly height: number; readonly seq: number; readonly hfovDeg?: number } | null;
  readonly embodiedFacing: EmbodiedCameraFacing;
  readonly embodiedDimension: EmbodiedCameraDimension;
  readonly embodiedFps: number;
  readonly embodiedWebRtcState: EmbodiedWebRtcConnectionState;
  readonly embodiedWebRtcReason: string | null;
  readonly embodiedWebRtcStats: WebRtcClientStats | null;
  readonly embodiedWebRtcDataChannelOpen: boolean;
  readonly embodiedWebRtcTelemetry: EmbodiedTeleopTelemetryMessage | null;
  readonly embodiedSpeakerMuted: boolean;
  readonly embodiedTalkbackMode: "off" | "ptt" | "toggle";
  readonly embodiedTalkbackActive: boolean;
  readonly embodiedAudioError: string | null;
  readonly embodiedControlMode: "hold" | "step";
  readonly embodiedDriveSpeed: number;
  readonly embodiedTurnSpeed: number;
  readonly embodiedStepMs: number;
  readonly embodiedActiveDrive: { readonly speed: number; readonly turn: number } | null;
  readonly embodiedKeyboardEnabled: boolean;
  readonly embodiedLoading: boolean;
  readonly tasksPage: MobileTasksPage | null;
  readonly tasksOffset: number;
  readonly taskFilter: TaskFilterId;
  readonly taskSearchQuery: string;
  readonly selectedTaskId: string | null;
  readonly selectedTaskDetail: MobileTaskDetail | null;
  readonly phone?: import("../generated/protocol.js").PhoneStatus;
  readonly schedulesSnapshot: MobileSchedulesSnapshot | null;
  readonly scheduleViewMode: ScheduleViewMode;
  readonly scheduleRuleFilter: ScheduleRuleFilterId;
  readonly scheduleRunFilter: ScheduleRunFilterId;
  readonly scheduleSearchQuery: string;
  readonly selectedScheduleRuleId: string | null;
  readonly selectedRuleRuns: readonly MobileScheduleRunRecord[] | null;
  readonly selectedRulePrecheckCode: string | null;
  readonly scheduleDeleteConfirmId: string | null;
  readonly scheduleFormDraft: ScheduleFormDraft | null;
  readonly scheduleFormError: string | null;
  readonly scheduleFormSubmitting: boolean;
  readonly schedulesLoading: boolean;
  readonly memoryEntries: Record<string, readonly MobileMemoryEntry[]>;
  readonly memoryExpanded: readonly string[];
  readonly selectedMemoryPath: string | null;
  readonly selectedMemoryDoc: MobileMemoryReadResult | null;
  readonly memorySearchQuery: string;
  readonly memorySearchHits: readonly MobileMemorySearchHit[] | null;
  readonly workspaceEntries: Record<string, readonly MobileWorkspaceEntry[]>;
  readonly workspaceExpanded: readonly string[];
  readonly workspaceFilter: string;
  readonly selectedWorkspacePath: string | null;
  readonly selectedWorkspaceMeta: MobileWorkspaceEntry | null;
  readonly selectedWorkspaceDoc: MobileWorkspaceReadResult | null;
  readonly workspacePreviewOffset: number;
  readonly workspacePreviewCanLoadMore: boolean;
  readonly workspacePreviewLoadingMore: boolean;
  readonly workspaceFileLoading: boolean;
  readonly workspaceDocVersion: number;
  readonly workspaceBinaryInfo: BinaryInspectorInfo | null;
  readonly workspaceWordWrap: boolean;
  readonly workspaceMarkdownMode: "preview" | "source";
  readonly workspaceJsonMode: "source" | "summary";
  readonly auditFilter: AuditFilterId;
  readonly pairingModalOpen: boolean;
  readonly unpairConfirming: boolean;
  readonly customHostEditing: boolean;
  readonly customHostDraft: string;
  readonly sidebarDetailOpen: boolean;
  readonly downloadState: DownloadStatusState | null;
  readonly busy: boolean;
  readonly tasksLoading: boolean;
  readonly memoryLoading: boolean;
  readonly workspaceLoading: boolean;
  readonly error: string | null;
  readonly copiedAt: number | null;
  readonly copiedKey: string | null;
}

export const SIDEBAR_TAB_STORAGE_KEY = "superLooiSidebarTab";
export const TASKS_PAGE_LIMIT = 20;

export function formatErr(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseTabId(raw: unknown): WorkbenchTabId | null {
  return raw === "overview" ||
    raw === "embodied" ||
    raw === "tasks" ||
    raw === "phone" ||
    raw === "schedules" ||
    raw === "memory" ||
    raw === "workspace"
    ? raw
    : null;
}

export function createInitialWorkbenchState(options?: {
  surface?: SurfaceMode;
  initialTab?: WorkbenchTabId;
}): WorkbenchState {
  return {
    surface: options?.surface ?? "workbench",
    colorScheme: "dark",
    editorTypography: null,
    activeTab: options?.initialTab ?? "overview",
    snapshot: null,
    overview: null,
    embodiedStatus: null,
    embodiedServerInfo: null,
    embodiedSnapshotDataUrl: null,
    embodiedSnapshotMeta: null,
    embodiedFacing: "front",
    embodiedDimension: 1280,
    embodiedFps: 30,
    embodiedWebRtcState: "idle",
    embodiedWebRtcReason: null,
    embodiedWebRtcStats: null,
    embodiedWebRtcDataChannelOpen: false,
    embodiedWebRtcTelemetry: null,
    embodiedSpeakerMuted: false,
    embodiedTalkbackMode: "off",
    embodiedTalkbackActive: false,
    embodiedAudioError: null,
    embodiedControlMode: "hold",
    embodiedDriveSpeed: 42,
    embodiedTurnSpeed: 42,
    embodiedStepMs: 350,
    embodiedActiveDrive: null,
    embodiedKeyboardEnabled: true,
    embodiedLoading: false,
    tasksPage: null,
    tasksOffset: 0,
    taskFilter: "all",
    taskSearchQuery: "",
    selectedTaskId: null,
    selectedTaskDetail: null,
    schedulesSnapshot: null,
    scheduleViewMode: "rules",
    scheduleRuleFilter: "all",
    scheduleRunFilter: "all",
    scheduleSearchQuery: "",
    selectedScheduleRuleId: null,
    selectedRuleRuns: null,
    selectedRulePrecheckCode: null,
    scheduleDeleteConfirmId: null,
    scheduleFormDraft: null,
    scheduleFormError: null,
    scheduleFormSubmitting: false,
    schedulesLoading: false,
    memoryEntries: {},
    memoryExpanded: [],
    selectedMemoryPath: null,
    selectedMemoryDoc: null,
    memorySearchQuery: "",
    memorySearchHits: null,
    workspaceEntries: {},
    workspaceExpanded: [],
    workspaceFilter: "",
    selectedWorkspacePath: null,
    selectedWorkspaceMeta: null,
    selectedWorkspaceDoc: null,
    workspacePreviewOffset: 0,
    workspacePreviewCanLoadMore: false,
    workspacePreviewLoadingMore: false,
    workspaceFileLoading: false,
    workspaceDocVersion: 0,
    workspaceBinaryInfo: null,
    workspaceWordWrap: true,
    workspaceMarkdownMode: "preview",
    workspaceJsonMode: "source",
    auditFilter: "all",
    pairingModalOpen: false,
    unpairConfirming: false,
    customHostEditing: false,
    customHostDraft: "",
    sidebarDetailOpen: false,
    downloadState: null,
    busy: false,
    tasksLoading: false,
    memoryLoading: false,
    workspaceLoading: false,
    error: null,
    copiedAt: null,
    copiedKey: null,
  };
}

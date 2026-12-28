import type { MobileEmbodiedMethod } from "./embodied-messages.js";
import type { BridgeError, DisconnectReason } from "./errors.js";
import type { MobileSchedulesOverviewStats } from "./schedule-messages.js";

export type MacRiskTier = "L1" | "L2";

export type MacL1Method =
  | "mac.project.list"
  | "mac.workspace.list"
  | "mac.workspace.readContext"
  | "mac.terminal.list"
  | "mac.terminal.read"
  | "mac.agents.list"
  | "mac.cli.status"
  | "mac.cli.worktree.show"
  | "mac.cli.worktree.ps"
  | "mac.cli.ports"
  | "mac.cli.agent.installed"
  | "mac.cli.agent.list";

export type MacL2Method =
  | "mac.workspace.open"
  | "mac.agent.launch"
  | "mac.agent.resume"
  | "mac.cli.agent.send";

export type MacControlMethod = MacL1Method | MacL2Method;

export const MAC_METHOD_RISK: Readonly<Record<MacControlMethod, MacRiskTier>> = {
  "mac.project.list": "L1",
  "mac.workspace.list": "L1",
  "mac.workspace.readContext": "L1",
  "mac.terminal.list": "L1",
  "mac.terminal.read": "L1",
  "mac.agents.list": "L1",
  "mac.cli.status": "L1",
  "mac.cli.worktree.show": "L1",
  "mac.cli.worktree.ps": "L1",
  "mac.cli.ports": "L1",
  "mac.cli.agent.installed": "L1",
  "mac.cli.agent.list": "L1",
  "mac.workspace.open": "L2",
  "mac.agent.launch": "L2",
  "mac.agent.resume": "L2",
  "mac.cli.agent.send": "L2",
};

export const FORBIDDEN_MAC_METHODS: ReadonlySet<string> = new Set([
  "mac.exec",
  "orca_exec",
  "mac.terminal.create",
  "mac.terminal.sendText",
  "mac.terminal.close",
  "mac.automation.create",
  "mac.automation.update",
  "mac.automation.delete",
  "mac.worktree.rm",
  "mac.workspace.cleanup",
  "mac.project.setup_delete",
  "mac.computer",
  "mac.browser",
  "mac.account",
  "mac.plugin.manage",
  "mac.environment.rm",
  "mac.serve",
  "mac.orchestration.reset",
]);

export type PhoneGoal =
  | { kind: "timer"; minutes: number }
  | { kind: "rain"; city: string };

export interface PhoneRequest {
  mobileDeviceId: string;
  taskId: string;
  runId: string;
  goal: PhoneGoal;
  app?: string;
  display: "foreground" | "virtual";
  schedule?: { daily: string } | { once: number };
}

export interface PhoneRecord {
  taskId: string;
  runId: string;
  title: string;
  state: "authorizing" | "scheduled" | "running" | "waiting" | "succeeded" | "cancelled" | "failed" | "unsupported" | "outcome_unknown";
  updatedAt: number;
  nextAt?: number;
  result?: string;
  error?: { stage: string; code: string; reason: string };
}

export interface PhoneStatus {
  enabled: boolean;
  foreground: boolean;
  virtual: boolean;
  reason?: string;
  records: PhoneRecord[];
}

export type MobileManagementMethod =
  | "mobile.phone.run"
  | "mobile.phone.schedule"
  | "mobile.phone.status"
  | "mobile.phone.cancel"
  | "mobile.overview.get"
  | "mobile.tasks.list"
  | "mobile.tasks.get"
  | "mobile.tasks.exportTrace"
  | "mobile.tasks.cancel"
  | "mobile.memory.list"
  | "mobile.memory.read"
  | "mobile.memory.search"
  | "mobile.workspace.list"
  | "mobile.workspace.read"
  | "mobile.workspace.readChunk"
  | "mobile.schedules.snapshot"
  | "mobile.schedules.runs.list"
  | "mobile.schedules.create"
  | "mobile.schedules.update"
  | "mobile.schedules.setEnabled"
  | "mobile.schedules.runNow"
  | "mobile.schedules.delete"
  | "mobile.schedules.sync";

export const MOBILE_MANAGEMENT_METHODS: ReadonlySet<string> = new Set<MobileManagementMethod>([
  "mobile.phone.run",
  "mobile.phone.schedule",
  "mobile.phone.status",
  "mobile.phone.cancel",
  "mobile.overview.get",
  "mobile.tasks.list",
  "mobile.tasks.get",
  "mobile.tasks.exportTrace",
  "mobile.tasks.cancel",
  "mobile.memory.list",
  "mobile.memory.read",
  "mobile.memory.search",
  "mobile.workspace.list",
  "mobile.workspace.read",
  "mobile.workspace.readChunk",
  "mobile.schedules.snapshot",
  "mobile.schedules.runs.list",
  "mobile.schedules.create",
  "mobile.schedules.update",
  "mobile.schedules.setEnabled",
  "mobile.schedules.runNow",
  "mobile.schedules.delete",
  "mobile.schedules.sync",
]);

export type BridgeMethod = MacControlMethod | MobileManagementMethod | MobileEmbodiedMethod;

export interface PairHelloPayload {
  readonly kind: "pair_hello";
  readonly protocolVersion: 1;
  readonly pairToken: string;
  readonly mobileDeviceId: string;
  readonly mobileDeviceName: string;
  readonly platform: string;
  readonly sentAt: number;
}

export interface PairAckPayload {
  readonly kind: "pair_ack";
  readonly protocolVersion: 1;
  readonly macId: string;
  readonly deviceName: string;
  readonly deviceKeyB64: string;
  readonly pairedAt: number;
}

export interface AuthHelloPayload {
  readonly kind: "auth_hello";
  readonly protocolVersion: 1;
  readonly mobileDeviceId: string;
  readonly mobileDeviceName: string;
  readonly sentAt: number;
}

export interface AuthAckPayload {
  readonly kind: "auth_ack";
  readonly protocolVersion: 1;
  readonly macId: string;
  readonly deviceName: string;
  readonly acceptedAt: number;
}

export interface AuthErrorFrame {
  readonly v: 1;
  readonly phase: "auth_error";
  readonly error: BridgeError;
}

export interface BridgeRequestEnvelope {
  readonly kind: "request";
  readonly id: string;
  readonly method: BridgeMethod;
  readonly params?: Record<string, unknown>;
  readonly sentAt: number;
}

export interface BridgeResponseEnvelope {
  readonly kind: "response";
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: BridgeError;
  readonly sentAt: number;
}

export type MacTaskStatus = "completed" | "failed" | "needs_input";

export type MacTaskNotification = {
  readonly taskId: string;
  readonly title: string;
  readonly status: MacTaskStatus;
  readonly summary: string;
  readonly timestamp: number;
};

export type BridgeEventName =
  | "mac.host.snapshot"
  | "mac.workspace.created"
  | "mac.workspace.removed"
  | "mac.workspace.changed"
  | "mac.agent.status.changed"
  | "mac.task.notification"
  | "mobile.tasks.changed"
  | "mobile.overview.changed"
  | "mobile.schedules.changed"
  | "mobile.phone.changed"
  | "mobile.webrtc.ice"
  | "mobile.webrtc.state"
  | "mobile.embodied.changed";

export interface BridgeEventEnvelope {
  readonly kind: "event";
  readonly event: BridgeEventName;
  readonly payload: Record<string, unknown>;
  readonly sentAt: number;
}

export interface BridgeHeartbeatEnvelope {
  readonly kind: "heartbeat";
  readonly role: "ping" | "pong";
  readonly id: string;
  readonly sentAt: number;
}

export interface BridgeDisconnectEnvelope {
  readonly kind: "disconnect";
  readonly reason: DisconnectReason;
  readonly sentAt: number;
}

export type BridgeEnvelope =
  | BridgeRequestEnvelope
  | BridgeResponseEnvelope
  | BridgeEventEnvelope
  | BridgeHeartbeatEnvelope
  | BridgeDisconnectEnvelope;

export interface MacHostSnapshot {
  readonly focusedWorkspace: {
    readonly workspaceId?: string;
    readonly branch: string;
    readonly displayName: string;
    readonly terminals: ReadonlyArray<{ readonly id: string; readonly title?: string }>;
  } | null;
  readonly agents: ReadonlyArray<{
    readonly terminalId: string | null;
    readonly title: string | null;
    readonly agent: string | null;
    readonly state: string;
    readonly sessionId?: string | null;
  }>;
  readonly updatedAt: number;
}

export interface MacAuditEntry {
  readonly id: string;
  readonly method: string;
  readonly risk: MacRiskTier | "DENIED";
  readonly ok: boolean;
  readonly summary: string;
  readonly timestamp: number;
  readonly errorCode?: string;
}

export interface MobileOverviewSnapshot {
  readonly deviceName: string;
  readonly approvalMode: "ask" | "local_auto" | "yolo";
  readonly activeConversationId: string;
  readonly lanes: {
    readonly foregroundBusy: boolean;
    readonly foregroundTaskId?: string;
    readonly activePluginTasks: number;
    readonly activeScheduleRunId?: string;
  };
  readonly tasksTotal: number;
  readonly schedules?: MobileSchedulesOverviewStats;
  readonly memoryScopeNote: string;
  readonly updatedAt: number;
}

export interface MobileTaskSummary {
  readonly id: string;
  readonly kind: "agent" | "voice_tool";
  readonly state: string;
  readonly prompt: string;
  readonly updatedAt: number;
  readonly voiceToolName?: string;
  readonly lane?: string;
  readonly errorReason?: string;
}

export interface MobileTasksPage {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly MobileTaskSummary[];
}

export interface MobileTaskDetail extends MobileTaskSummary {
  readonly sessionId?: string;
  readonly stepsCount: number;
  readonly observationsCount: number;
  readonly recentSteps: ReadonlyArray<{
    readonly summary: string;
    readonly toolName?: string;
    readonly status?: string;
  }>;
  readonly errorStage?: string;
  readonly errorCode?: string;
}

export interface TraceExportMeta {
  readonly exportedAt: string;
  readonly version: string;
  readonly build: number;
  readonly platform: string;
  readonly taskId: string;
  readonly traceId?: string;
  readonly sessionId?: string;
}

export interface TraceExportSessionTranscript {
  readonly status: "available" | "missing" | "unavailable";
  readonly sessionId?: string;
  readonly sourcePath?: string;
  readonly entries: readonly unknown[];
  readonly parseErrors?: ReadonlyArray<{
    readonly line: number;
    readonly reason: string;
  }>;
  readonly stage?: string;
  readonly code?: string;
  readonly reason?: string;
}

export interface TraceExportPluginSummary {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly category: string;
  readonly builtinCore: boolean;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly lifecycle: string;
  readonly ready: boolean;
  readonly authState?: string;
  readonly dependencies: ReadonlyArray<{
    readonly service: string;
    readonly satisfied: boolean;
    readonly optional: boolean;
    readonly providerPluginId?: string;
    readonly reason?: string;
  }>;
  readonly lastError?: {
    readonly stage: string;
    readonly code?: string | number;
    readonly reason: string;
  };
}

export interface MobileTaskTraceExport {
  readonly schemaVersion: 1;
  readonly meta: TraceExportMeta;
  readonly task: Record<string, unknown>;
  readonly observations: ReadonlyArray<Record<string, unknown>>;
  readonly sessionTranscript: TraceExportSessionTranscript;
  readonly plugins: readonly TraceExportPluginSummary[];
}

export interface MobileCancelTaskResult {
  readonly taskId: string;
  readonly state: string;
  readonly confirmed: boolean;
  readonly runtimeExited: boolean;
}

export interface MobileMemoryEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "dir";
  readonly sizeBytes?: number;
  readonly updatedAtMs?: number;
}

export interface MobileMemoryListResult {
  readonly dir: string;
  readonly entries: readonly MobileMemoryEntry[];
  readonly scopeNote: string;
}

export interface MobileMemoryReadResult {
  readonly path: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly sizeBytes: number;
  readonly updatedAtMs: number;
  readonly scopeNote: string;
}

export interface MobileMemorySearchHit {
  readonly path: string;
  readonly line: number;
  readonly snippet: string;
}

export interface MobileMemorySearchResult {
  readonly query: string;
  readonly hits: readonly MobileMemorySearchHit[];
  readonly scopeNote: string;
}

export interface MobileWorkspaceEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "dir";
  readonly sizeBytes?: number;
  readonly updatedAtMs?: number;
  readonly protectedSystemDir?: boolean;
  readonly protectionLabel?: string;
}

export interface MobileWorkspaceListResult {
  readonly dir: string;
  readonly entries: readonly MobileWorkspaceEntry[];
  readonly truncated: boolean;
  readonly protectionNotice?: string;
}

export interface MobileWorkspaceReadResult {
  readonly path: string;
  readonly content: string;
  readonly sizeBytes: number;
  /** Number of raw file bytes consumed by this inline preview (UTF-8 boundary aligned). */
  readonly previewBytes?: number;
  readonly truncated: boolean;
  readonly protectedSystemDir: boolean;
  readonly protectionLabel?: string;
}

export interface MobileWorkspaceChunkResult {
  readonly path: string;
  readonly offset: number;
  /** Raw file bytes consumed from `offset` (UTF-8 boundary aligned in preview mode). */
  readonly length: number;
  readonly totalBytes: number;
  readonly eof: boolean;
  readonly base64: string;
  /** True when the chunk payload has been redacted for inline text preview. */
  readonly redacted?: boolean;
  readonly protectedSystemDir: boolean;
  readonly protectionLabel?: string;
}

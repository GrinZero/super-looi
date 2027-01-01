import os from "node:os";
import path from "node:path";
import type {
  MobileCancelTaskResult,
  MobileMemoryListResult,
  MobileMemoryReadResult,
  MobileMemorySearchResult,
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
  MobileTaskSummary,
  MobileTasksPage,
  MobileTaskTraceExport,
  MobileWorkspaceChunkResult,
  MobileWorkspaceListResult,
  MobileWorkspaceReadResult,
} from "@super-looi/orca-bridge-protocol";
import type { AgentStopResult } from "@super-looi/runtime/agent";
import {
  MEMORY_SCOPE_NOTE,
  PROTECTED_SCHEDULES_LABEL,
  listMemoryDir,
  listWorkspaceDir,
  readMemoryDoc,
  readWorkspaceChunkDoc,
  readWorkspaceDoc,
  searchMemoryDocs,
} from "./management-fs.js";
import type {
  EffectScope,
  PluginManagementCapability,
  PluginManifest,
  RemoteManagementOrigin,
} from "./plugins/contracts.js";
import { PluginKernelError } from "./plugins/errors.js";
import type { PluginSnapshot } from "./plugins/shared-types.js";
import { TaskTraceExporter } from "./trace-export.js";

import {
  buildSchedulesOverviewStats,
  buildSchedulesSnapshot,
  createScheduleRuleFromSource,
  deleteScheduleRuleFromSource,
  listScheduleRunsFromSource,
  runScheduleRuleNowFromSource,
  setScheduleRuleEnabledFromSource,
  syncSchedulesFromSource,
  updateScheduleRuleFromSource,
  type ManagementScheduleSource,
} from "./management-schedules.js";
export type { ManagementScheduleSource };

export { MEMORY_SCOPE_NOTE, PROTECTED_SCHEDULES_LABEL };
const OFFICIAL_MANAGEMENT_PLUGIN_ID = "orca-bridge";

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

export interface ManagementAgentSource {
  defaultApprovalMode(): "ask" | "local_auto" | "yolo";
  activeConversationId(): string;
  isForegroundBusy(): boolean;
  activeForegroundTaskId(): string | undefined;
  activePluginTaskCount(): number;
  cancelTask(taskId: string, reason?: string): Promise<AgentStopResult>;
  readonly history: {
    page(
      offset?: number,
      limit?: number,
      filter?: { readonly query?: string; readonly status?: string },
    ): {
      total: number;
      offset: number;
      limit: number;
      items: Array<Record<string, unknown>>;
    };
    details(id: string): Record<string, unknown>;
    subscribe(listener: (historyChanged: boolean) => void): () => void;
  };
}

export interface MobileManagementFacadeOptions {
  readonly agent: ManagementAgentSource;
  readonly schedule: ManagementScheduleSource;
  readonly traceExporter?: Pick<TaskTraceExporter, "buildBundle">;
  readonly getPlugins?: () => readonly PluginSnapshot[];
  readonly workspaceRoot?: string;
  readonly stateDirectory?: string;
  readonly deviceName?: string;
  readonly isClosed: () => boolean;
  readonly redactSecrets: (text: string) => string;
  readonly onRemoteAction?: (entry: {
    readonly action: string;
    readonly targetId: string;
    readonly origin: RemoteManagementOrigin;
  }) => void;
}

/**
 * Controlled management facade over MobileRuntime:
 * exposes read-only overview/memory/workspace views and remote task cancellation with explicit audit origin.
 * Never exposes Vault secrets or raw SQLite handles.
 */
export class MobileManagementFacade {
  private readonly workspaceRoot: string;
  private readonly memoryRoot: string;
  private readonly deviceName: string;
  private readonly traceExporter: Pick<TaskTraceExporter, "buildBundle">;

  constructor(private readonly options: MobileManagementFacadeOptions) {
    this.workspaceRoot = options.workspaceRoot ?? "/workspace";
    this.memoryRoot = path.join(options.stateDirectory ?? "/home/agent", "memory");
    this.deviceName = options.deviceName ?? (os.hostname() || "Super LOOI");
    this.traceExporter =
      options.traceExporter ??
      new TaskTraceExporter({
        history: options.agent.history,
        getPlugins: options.getPlugins,
        sessionsDirectory: path.join(options.stateDirectory ?? "/home/agent", "sessions"),
        workspaceRoot: this.workspaceRoot,
        isClosed: options.isClosed,
        redactSecrets: options.redactSecrets,
      });
  }

  private assertOpen(stage: string): void {
    if (this.options.isClosed()) {
      throw new PluginKernelError({ stage, code: "ERR_RUNTIME_CLOSED", reason: "MobileRuntime is closed" });
    }
  }

  async getOverview(): Promise<MobileOverviewSnapshot> {
    this.assertOpen("management.overview.get");
    const page = this.options.agent.history.page(0, 1);
    const activeSchedule = this.options.schedule.snapshotSync().rules.find((r) => typeof r.activeRunId === "string" && r.activeRunId);
    return {
      deviceName: this.deviceName,
      approvalMode: this.options.agent.defaultApprovalMode(),
      activeConversationId: this.options.agent.activeConversationId(),
      lanes: {
        foregroundBusy: this.options.agent.isForegroundBusy(),
        ...(this.options.agent.activeForegroundTaskId() ? { foregroundTaskId: this.options.agent.activeForegroundTaskId() } : {}),
        activePluginTasks: this.options.agent.activePluginTaskCount(),
        ...(activeSchedule?.activeRunId ? { activeScheduleRunId: activeSchedule.activeRunId } : {}),
      },
      tasksTotal: page.total,
      schedules: buildSchedulesOverviewStats(this.options.schedule),
      memoryScopeNote: MEMORY_SCOPE_NOTE,
      updatedAt: Date.now(),
    };
  }

  async listTasks(
    options: {
      readonly offset?: number;
      readonly limit?: number;
      readonly query?: string;
      readonly status?: string;
    } = {},
  ): Promise<MobileTasksPage> {
    this.assertOpen("management.tasks.list");
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
    const filter =
      options.query !== undefined || options.status !== undefined
        ? { query: options.query, status: options.status }
        : undefined;
    const rawPage = this.options.agent.history.page(offset, limit, filter);
    const items: MobileTaskSummary[] = rawPage.items.map((item) => {
      const failure = item.failure as { reason?: string } | undefined;
      const errMsg = typeof item.error === "string" ? item.error : failure?.reason;
      const voiceToolName = typeof item.voiceToolName === "string" ? item.voiceToolName : undefined;
      return {
        id: String(item.id ?? ""),
        kind: voiceToolName ? "voice_tool" : "agent",
        state: String(item.state ?? "unknown"),
        prompt: this.options.redactSecrets(String(item.prompt ?? "")).slice(0, 1000),
        updatedAt: parseTimestampMs(item.updatedAt),
        ...(voiceToolName ? { voiceToolName } : {}),
        ...(typeof item.lane === "string" ? { lane: item.lane } : {}),
        ...(errMsg ? { errorReason: this.options.redactSecrets(errMsg).slice(0, 1000) } : {}),
      };
    });
    return { total: rawPage.total, offset: rawPage.offset, limit: rawPage.limit, items };
  }

  async getTask(taskId: string): Promise<MobileTaskDetail> {
    this.assertOpen("management.tasks.get");
    let raw: Record<string, unknown>;
    try {
      raw = this.options.agent.history.details(taskId);
    } catch (error) {
      throw new PluginKernelError({
        stage: "management.tasks.get",
        code: "ERR_TASK_NOT_FOUND",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    const steps = Array.isArray(raw.steps) ? raw.steps : [];
    const observations = Array.isArray(raw.observations) ? raw.observations : [];
    const failure = raw.failure as { stage?: string; code?: string | number; reason?: string } | undefined;
    const errorReason = failure?.reason ?? (typeof raw.error === "string" ? raw.error : undefined);
    const voiceToolName = typeof raw.voiceToolName === "string" ? raw.voiceToolName : undefined;
    return {
      id: String(raw.id ?? taskId),
      kind: voiceToolName ? "voice_tool" : "agent",
      state: String(raw.state ?? "unknown"),
      prompt: this.options.redactSecrets(String(raw.prompt ?? "")).slice(0, 16_000),
      updatedAt: parseTimestampMs(raw.updatedAt),
      ...(voiceToolName ? { voiceToolName } : {}),
      ...(typeof raw.lane === "string" ? { lane: raw.lane } : {}),
      ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
      stepsCount: steps.length,
      observationsCount: observations.length,
      recentSteps: steps.slice(-50).map((s) => {
        const rec = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
        return {
          summary: this.options.redactSecrets(String(rec.summary ?? rec.type ?? "step")).slice(0, 1000),
          ...(typeof rec.toolName === "string" ? { toolName: rec.toolName } : {}),
          ...(typeof rec.status === "string" ? { status: rec.status } : {}),
        };
      }),
      ...(failure?.stage ? { errorStage: failure.stage } : {}),
      ...(failure?.code !== undefined ? { errorCode: String(failure.code) } : {}),
      ...(errorReason ? { errorReason: this.options.redactSecrets(errorReason).slice(0, 1000) } : {}),
    };
  }

  async exportTaskTrace(taskId: string): Promise<MobileTaskTraceExport> {
    this.assertOpen("management.tasks.exportTrace");
    return this.traceExporter.buildBundle(taskId);
  }

  assertRemoteOrigin(stage: string, origin: RemoteManagementOrigin): void {
    if (
      !origin ||
      origin.kind !== "remote_management" ||
      origin.pluginId !== OFFICIAL_MANAGEMENT_PLUGIN_ID ||
      !origin.actorId.trim() ||
      !origin.sessionId.trim()
    ) {
      throw new PluginKernelError({
        stage,
        code: "ERR_INVALID_REMOTE_ORIGIN",
        reason: `${stage} requires a valid RemoteManagementOrigin audit context`,
      });
    }
  }

  async cancelTask(taskId: string, origin: RemoteManagementOrigin): Promise<MobileCancelTaskResult> {
    this.assertOpen("management.tasks.cancel");
    this.assertRemoteOrigin("management.tasks.cancel", origin);
    this.options.onRemoteAction?.({ action: "cancel_task", targetId: taskId, origin });
    const originTag = origin.actorId?.trim() || origin.pluginId;
    const cancelReason = origin.reason?.trim()
      ? `Cancelled via remote management (${originTag}): ${origin.reason.trim()}`
      : `Cancelled via remote management (${originTag})`;
    const stopped = await this.options.agent.cancelTask(taskId, cancelReason);
    return { taskId, state: stopped.state, confirmed: stopped.confirmed, runtimeExited: stopped.runtimeExited };
  }

  async listMemory(dir = "."): Promise<MobileMemoryListResult> {
    this.assertOpen("management.memory.list");
    return listMemoryDir(this.memoryRoot, dir);
  }

  async readMemory(relativePath: string): Promise<MobileMemoryReadResult> {
    this.assertOpen("management.memory.read");
    return readMemoryDoc(this.memoryRoot, relativePath, this.options.redactSecrets);
  }

  async searchMemory(query: string, limit = 20): Promise<MobileMemorySearchResult> {
    this.assertOpen("management.memory.search");
    return searchMemoryDocs(this.memoryRoot, query, limit, this.options.redactSecrets);
  }

  async listWorkspace(dir = ".", maxEntries = 500): Promise<MobileWorkspaceListResult> {
    this.assertOpen("management.workspace.list");
    return listWorkspaceDir(this.workspaceRoot, dir, maxEntries);
  }

  async readWorkspaceFile(relativePath: string, maxBytes?: number): Promise<MobileWorkspaceReadResult> {
    this.assertOpen("management.workspace.read");
    return readWorkspaceDoc(this.workspaceRoot, relativePath, this.options.redactSecrets, maxBytes);
  }

  async readWorkspaceChunk(
    relativePath: string,
    offset = 0,
    length = 1_048_576,
    mode: "raw" | "preview" = "raw",
  ): Promise<MobileWorkspaceChunkResult> {
    this.assertOpen("management.workspace.readChunk");
    return readWorkspaceChunkDoc(this.workspaceRoot, relativePath, offset, length, {
      mode,
      redactSecrets: mode === "preview" ? this.options.redactSecrets : undefined,
    });
  }

  async getSchedulesSnapshot(): Promise<MobileSchedulesSnapshot> {
    this.assertOpen("management.schedules.snapshot");
    return buildSchedulesSnapshot(this.options.schedule, this.options.redactSecrets);
  }

  async listScheduleRuns(
    options: { readonly ruleId?: string; readonly limit?: number } = {},
  ): Promise<MobileScheduleRunsListResult> {
    this.assertOpen("management.schedules.runs.list");
    return listScheduleRunsFromSource(this.options.schedule, this.options.redactSecrets, options);
  }

  async createScheduleRule(
    input: MobileScheduleCreateInput,
    origin: RemoteManagementOrigin,
  ): Promise<MobileScheduleCreateResult> {
    this.assertOpen("management.schedules.create");
    this.assertRemoteOrigin("management.schedules.create", origin);
    const result = createScheduleRuleFromSource(this.options.schedule, input, this.options.redactSecrets);
    this.options.onRemoteAction?.({ action: "create_schedule_rule", targetId: result.rule.id, origin });
    return result;
  }

  async updateScheduleRule(
    ruleId: string,
    patch: MobileScheduleUpdatePatch,
    origin: RemoteManagementOrigin,
  ): Promise<MobileScheduleUpdateResult> {
    this.assertOpen("management.schedules.update");
    this.assertRemoteOrigin("management.schedules.update", origin);
    const result = updateScheduleRuleFromSource(this.options.schedule, ruleId, patch, this.options.redactSecrets);
    this.options.onRemoteAction?.({ action: "update_schedule_rule", targetId: ruleId, origin });
    return result;
  }

  async setScheduleRuleEnabled(
    ruleId: string,
    enabled: boolean,
    origin: RemoteManagementOrigin,
  ): Promise<MobileScheduleSetEnabledResult> {
    this.assertOpen("management.schedules.setEnabled");
    this.assertRemoteOrigin("management.schedules.setEnabled", origin);
    const result = setScheduleRuleEnabledFromSource(
      this.options.schedule,
      ruleId,
      enabled,
      this.options.redactSecrets,
    );
    this.options.onRemoteAction?.({
      action: enabled ? "enable_schedule_rule" : "disable_schedule_rule",
      targetId: ruleId,
      origin,
    });
    return result;
  }

  async runScheduleRuleNow(ruleId: string, origin: RemoteManagementOrigin): Promise<MobileScheduleRunNowResult> {
    this.assertOpen("management.schedules.runNow");
    this.assertRemoteOrigin("management.schedules.runNow", origin);
    this.options.onRemoteAction?.({ action: "run_schedule_rule", targetId: ruleId, origin });
    return runScheduleRuleNowFromSource(this.options.schedule, ruleId, this.options.redactSecrets);
  }

  async deleteScheduleRule(ruleId: string, origin: RemoteManagementOrigin): Promise<MobileScheduleDeleteResult> {
    this.assertOpen("management.schedules.delete");
    this.assertRemoteOrigin("management.schedules.delete", origin);
    this.options.onRemoteAction?.({ action: "delete_schedule_rule", targetId: ruleId, origin });
    return deleteScheduleRuleFromSource(this.options.schedule, ruleId, this.options.redactSecrets);
  }

  async syncSchedules(origin: RemoteManagementOrigin): Promise<MobileScheduleSyncResult> {
    this.assertOpen("management.schedules.sync");
    this.assertRemoteOrigin("management.schedules.sync", origin);
    this.options.onRemoteAction?.({ action: "sync_schedules", targetId: "schedules", origin });
    return syncSchedulesFromSource(this.options.schedule, this.options.redactSecrets);
  }

  subscribeTasks(
    listener: (event: { readonly historyChanged: boolean; readonly updatedAt: number }) => void,
    scope?: EffectScope,
  ): () => void {
    const unsub = this.options.agent.history.subscribe((historyChanged) => {
      listener({ historyChanged, updatedAt: Date.now() });
    });
    const detach = scope?.onDispose(unsub);
    return () => {
      detach?.();
      unsub();
    };
  }

  subscribeSchedules(
    listener: (event: {
      readonly kind: string;
      readonly ruleId?: string;
      readonly runId?: string;
      readonly updatedAt: number;
    }) => void,
    scope?: EffectScope,
  ): () => void {
    if (!this.options.schedule.subscribeActivity) {
      return () => {};
    }
    const unsub = this.options.schedule.subscribeActivity((evt) => {
      listener({
        kind: evt.kind,
        ...(evt.ruleId ? { ruleId: evt.ruleId } : {}),
        ...(evt.runId ? { runId: evt.runId } : {}),
        updatedAt: Date.now(),
      });
    });
    const detach = scope?.onDispose(unsub);
    return () => {
      detach?.();
      unsub();
    };
  }
}

export function createManagementCapability(
  manifest: PluginManifest,
  scope: EffectScope,
  getFacade: () => MobileManagementFacade | undefined,
  phone?: import("./phone/controller.js").PhoneController,
): PluginManagementCapability | undefined {
  if (
    manifest.id !== OFFICIAL_MANAGEMENT_PLUGIN_ID ||
    manifest.author.verified !== true ||
    !manifest.permissions.includes("host.management")
  ) {
    return undefined;
  }
  const requireFacade = (stage: string): MobileManagementFacade => {
    if (!scope.active) {
      throw new PluginKernelError({
        stage,
        code: "ERR_PLUGIN_SCOPE_DISPOSED",
        pluginId: manifest.id,
        reason: `Plugin scope for "${manifest.id}" is disposed`,
      });
    }
    const facade = getFacade();
    if (!facade) {
      throw new PluginKernelError({
        stage,
        code: "ERR_MANAGEMENT_UNAVAILABLE",
        pluginId: manifest.id,
        reason: "MobileManagementFacade is not initialized",
      });
    }
    return facade;
  };

  return {
    phone: async (method, params, origin) => {
      requireFacade(method).assertRemoteOrigin(method, origin);
      if (!phone) throw new PluginKernelError({ stage: method, code: "ERR_PHONE_UNAVAILABLE", reason: "Phone control unavailable" });
      return phone.remote(method, params, origin.actorId);
    },
    revokePhone: (actorId) => {
      requireFacade("phone.revoke");
      phone?.revoke(actorId);
    },
    subscribePhone: (listener) => {
      requireFacade("management.subscribePhone");
      if (phone) scope.onDispose(phone.subscribe(listener));
    },
    getOverview: async () => requireFacade("management.overview.get").getOverview(),
    listTasks: async (opts) => requireFacade("management.tasks.list").listTasks(opts),
    getTask: async (taskId) => requireFacade("management.tasks.get").getTask(taskId),
    exportTaskTrace: async (taskId) => requireFacade("management.tasks.exportTrace").exportTaskTrace(taskId),
    cancelTask: async (taskId, origin) => requireFacade("management.tasks.cancel").cancelTask(taskId, origin),
    listMemory: async (dir) => requireFacade("management.memory.list").listMemory(dir),
    readMemory: async (rel) => requireFacade("management.memory.read").readMemory(rel),
    searchMemory: async (query, limit) => requireFacade("management.memory.search").searchMemory(query, limit),
    listWorkspace: async (dir, max) => requireFacade("management.workspace.list").listWorkspace(dir, max),
    readWorkspaceFile: async (rel, maxBytes) =>
      requireFacade("management.workspace.read").readWorkspaceFile(rel, maxBytes),
    readWorkspaceChunk: async (rel, offset, length, mode) =>
      requireFacade("management.workspace.readChunk").readWorkspaceChunk(rel, offset, length, mode),
    getSchedulesSnapshot: async () => requireFacade("management.schedules.snapshot").getSchedulesSnapshot(),
    listScheduleRuns: async (opts) => requireFacade("management.schedules.runs.list").listScheduleRuns(opts),
    createScheduleRule: async (input, origin) =>
      requireFacade("management.schedules.create").createScheduleRule(input, origin),
    updateScheduleRule: async (ruleId, patch, origin) =>
      requireFacade("management.schedules.update").updateScheduleRule(ruleId, patch, origin),
    setScheduleRuleEnabled: async (ruleId, enabled, origin) =>
      requireFacade("management.schedules.setEnabled").setScheduleRuleEnabled(ruleId, enabled, origin),
    runScheduleRuleNow: async (ruleId, origin) =>
      requireFacade("management.schedules.runNow").runScheduleRuleNow(ruleId, origin),
    deleteScheduleRule: async (ruleId, origin) =>
      requireFacade("management.schedules.delete").deleteScheduleRule(ruleId, origin),
    syncSchedules: async (origin) => requireFacade("management.schedules.sync").syncSchedules(origin),
    subscribeTasks: (listener, targetScope = scope) =>
      requireFacade("management.subscribeTasks").subscribeTasks(listener, targetScope),
    subscribeSchedules: (listener, targetScope = scope) =>
      requireFacade("management.subscribeSchedules").subscribeSchedules(listener, targetScope),
  };
}

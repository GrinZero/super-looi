import os from "node:os";
import path from "node:path";
import type {
  MobileCancelTaskResult,
  MobileMemoryListResult,
  MobileMemoryReadResult,
  MobileMemorySearchResult,
  MobileOverviewSnapshot,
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
  cancelTask(taskId: string): Promise<AgentStopResult>;
  readonly history: {
    page(offset?: number, limit?: number): {
      total: number;
      offset: number;
      limit: number;
      items: Array<Record<string, unknown>>;
    };
    details(id: string): Record<string, unknown>;
    subscribe(listener: (historyChanged: boolean) => void): () => void;
  };
}

export interface ManagementScheduleSource {
  snapshotSync(): {
    rules: ReadonlyArray<{ readonly activeRunId?: string }>;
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
      memoryScopeNote: MEMORY_SCOPE_NOTE,
      updatedAt: Date.now(),
    };
  }

  async listTasks(options: { readonly offset?: number; readonly limit?: number } = {}): Promise<MobileTasksPage> {
    this.assertOpen("management.tasks.list");
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
    const rawPage = this.options.agent.history.page(offset, limit);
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

  async cancelTask(taskId: string, origin: RemoteManagementOrigin): Promise<MobileCancelTaskResult> {
    this.assertOpen("management.tasks.cancel");
    if (
      !origin ||
      origin.kind !== "remote_management" ||
      origin.pluginId !== OFFICIAL_MANAGEMENT_PLUGIN_ID ||
      !origin.actorId.trim() ||
      !origin.sessionId.trim()
    ) {
      throw new PluginKernelError({
        stage: "management.tasks.cancel",
        code: "ERR_INVALID_REMOTE_ORIGIN",
        reason: "cancelTask requires a valid RemoteManagementOrigin audit context",
      });
    }
    this.options.onRemoteAction?.({ action: "cancel_task", targetId: taskId, origin });
    const stopped = await this.options.agent.cancelTask(taskId);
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

  async readWorkspaceFile(relativePath: string): Promise<MobileWorkspaceReadResult> {
    this.assertOpen("management.workspace.read");
    return readWorkspaceDoc(this.workspaceRoot, relativePath, this.options.redactSecrets);
  }

  async readWorkspaceChunk(
    relativePath: string,
    offset = 0,
    length = 1_048_576,
  ): Promise<MobileWorkspaceChunkResult> {
    this.assertOpen("management.workspace.readChunk");
    return readWorkspaceChunkDoc(this.workspaceRoot, relativePath, offset, length);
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
}

export function createManagementCapability(
  manifest: PluginManifest,
  scope: EffectScope,
  getFacade: () => MobileManagementFacade | undefined,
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
    getOverview: async () => requireFacade("management.overview.get").getOverview(),
    listTasks: async (opts) => requireFacade("management.tasks.list").listTasks(opts),
    getTask: async (taskId) => requireFacade("management.tasks.get").getTask(taskId),
    exportTaskTrace: async (taskId) => requireFacade("management.tasks.exportTrace").exportTaskTrace(taskId),
    cancelTask: async (taskId, origin) => requireFacade("management.tasks.cancel").cancelTask(taskId, origin),
    listMemory: async (dir) => requireFacade("management.memory.list").listMemory(dir),
    readMemory: async (rel) => requireFacade("management.memory.read").readMemory(rel),
    searchMemory: async (query, limit) => requireFacade("management.memory.search").searchMemory(query, limit),
    listWorkspace: async (dir, max) => requireFacade("management.workspace.list").listWorkspace(dir, max),
    readWorkspaceFile: async (rel) => requireFacade("management.workspace.read").readWorkspaceFile(rel),
    readWorkspaceChunk: async (rel, offset, length) =>
      requireFacade("management.workspace.readChunk").readWorkspaceChunk(rel, offset, length),
    subscribeTasks: (listener, targetScope = scope) =>
      requireFacade("management.subscribeTasks").subscribeTasks(listener, targetScope),
  };
}

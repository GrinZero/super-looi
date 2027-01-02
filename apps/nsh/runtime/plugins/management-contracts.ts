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
  MobileTasksPage,
  MobileTaskTraceExport,
  MobileWorkspaceChunkResult,
  MobileWorkspaceListResult,
  MobileWorkspaceReadResult,
} from "@super-looi/orca-bridge-protocol";
import type { Dispose, EffectScope } from "./contracts.js";
import type { RemoteManagementOrigin } from "./shared-types.js";

export interface PluginManagementCapability {
  phone?(method: string, params: Record<string, unknown>, origin: RemoteManagementOrigin): Promise<unknown>;
  revokePhone?(actorId: string): void;
  subscribePhone?(listener: (actorId: string, updatedAt: number) => void): void;
  getOverview(): Promise<MobileOverviewSnapshot>;
  listTasks(options?: {
    readonly offset?: number;
    readonly limit?: number;
    readonly query?: string;
    readonly status?: string;
  }): Promise<MobileTasksPage>;
  getTask(taskId: string): Promise<MobileTaskDetail>;
  exportTaskTrace(taskId: string): Promise<MobileTaskTraceExport>;
  cancelTask(taskId: string, origin: RemoteManagementOrigin): Promise<MobileCancelTaskResult>;
  listMemory(dir?: string): Promise<MobileMemoryListResult>;
  readMemory(relativePath: string): Promise<MobileMemoryReadResult>;
  searchMemory(query: string, limit?: number): Promise<MobileMemorySearchResult>;
  listWorkspace(dir?: string, maxEntries?: number): Promise<MobileWorkspaceListResult>;
  readWorkspaceFile(relativePath: string, maxBytes?: number): Promise<MobileWorkspaceReadResult>;
  readWorkspaceChunk(
    relativePath: string,
    offset?: number,
    length?: number,
    mode?: "raw" | "preview",
  ): Promise<MobileWorkspaceChunkResult>;
  getSchedulesSnapshot(): Promise<MobileSchedulesSnapshot>;
  listScheduleRuns(options?: { readonly ruleId?: string; readonly limit?: number }): Promise<MobileScheduleRunsListResult>;
  createScheduleRule(
    input: MobileScheduleCreateInput,
    origin: RemoteManagementOrigin,
  ): Promise<MobileScheduleCreateResult>;
  updateScheduleRule(
    ruleId: string,
    patch: MobileScheduleUpdatePatch,
    origin: RemoteManagementOrigin,
  ): Promise<MobileScheduleUpdateResult>;
  setScheduleRuleEnabled(
    ruleId: string,
    enabled: boolean,
    origin: RemoteManagementOrigin,
  ): Promise<MobileScheduleSetEnabledResult>;
  runScheduleRuleNow(ruleId: string, origin: RemoteManagementOrigin): Promise<MobileScheduleRunNowResult>;
  deleteScheduleRule(ruleId: string, origin: RemoteManagementOrigin): Promise<MobileScheduleDeleteResult>;
  syncSchedules(origin: RemoteManagementOrigin): Promise<MobileScheduleSyncResult>;
  subscribeTasks(
    listener: (event: { readonly historyChanged: boolean; readonly updatedAt: number }) => void,
    scope?: EffectScope,
  ): Dispose;
  subscribeSchedules(
    listener: (event: {
      readonly kind: string;
      readonly ruleId?: string;
      readonly runId?: string;
      readonly updatedAt: number;
    }) => void,
    scope?: EffectScope,
  ): Dispose;
}

import type {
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
} from "@super-looi/orca-bridge-protocol";
import type { Dispose, EffectScope } from "./contracts.js";
import type { RemoteManagementOrigin } from "./shared-types.js";

export interface PluginManagementCapability {
  getOverview(): Promise<MobileOverviewSnapshot>;
  listTasks(options?: { readonly offset?: number; readonly limit?: number }): Promise<MobileTasksPage>;
  getTask(taskId: string): Promise<MobileTaskDetail>;
  exportTaskTrace(taskId: string): Promise<MobileTaskTraceExport>;
  cancelTask(taskId: string, origin: RemoteManagementOrigin): Promise<MobileCancelTaskResult>;
  listMemory(dir?: string): Promise<MobileMemoryListResult>;
  readMemory(relativePath: string): Promise<MobileMemoryReadResult>;
  searchMemory(query: string, limit?: number): Promise<MobileMemorySearchResult>;
  listWorkspace(dir?: string, maxEntries?: number): Promise<MobileWorkspaceListResult>;
  readWorkspaceFile(relativePath: string): Promise<MobileWorkspaceReadResult>;
  readWorkspaceChunk(relativePath: string, offset?: number, length?: number): Promise<MobileWorkspaceChunkResult>;
  subscribeTasks(
    listener: (event: { readonly historyChanged: boolean; readonly updatedAt: number }) => void,
    scope?: EffectScope,
  ): Dispose;
}

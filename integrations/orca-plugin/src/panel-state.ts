import { atom, plugin, read, set } from "orca";
import type {
  MobileMemoryEntry,
  MobileMemoryReadResult,
  MobileMemorySearchHit,
  MobileOverviewSnapshot,
  MobileTaskDetail,
  MobileTasksPage,
  MobileWorkspaceEntry,
  MobileWorkspaceReadResult,
} from "./generated/protocol.js";
import type { BridgePanelSnapshot } from "./panel-contract.js";

export type PanelTabId = "overview" | "tasks" | "memory" | "workspace";

export const activeTabAtom = atom<PanelTabId>("superLooiTab", "overview");
export const bridgeSnapshotAtom = atom<BridgePanelSnapshot | null>(null);
export const panelErrorAtom = atom<string | null>(null);
export const bridgeBusyAtom = atom<boolean>(false);

export const overviewAtom = atom<MobileOverviewSnapshot | null>(null);
export const tasksPageAtom = atom<MobileTasksPage | null>(null);
export const tasksOffsetAtom = atom<number>(0);
export const selectedTaskIdAtom = atom<string | null>(null);
export const selectedTaskDetailAtom = atom<MobileTaskDetail | null>(null);
export const tasksLoadingAtom = atom<boolean>(false);

export const memoryEntriesAtom = atom<Record<string, readonly MobileMemoryEntry[]>>({});
export const memoryExpandedAtom = atom<readonly string[]>([]);
export const selectedMemoryPathAtom = atom<string | null>(null);
export const selectedMemoryDocAtom = atom<MobileMemoryReadResult | null>(null);
export const memorySearchQueryAtom = atom<string>("");
export const memorySearchHitsAtom = atom<readonly MobileMemorySearchHit[] | null>(null);
export const memoryLoadingAtom = atom<boolean>(false);

export const workspaceEntriesAtom = atom<Record<string, readonly MobileWorkspaceEntry[]>>({});
export const workspaceExpandedAtom = atom<readonly string[]>([]);
export const selectedWorkspacePathAtom = atom<string | null>(null);
export const selectedWorkspaceDocAtom = atom<MobileWorkspaceReadResult | null>(null);
export const workspaceLoadingAtom = atom<boolean>(false);

function formatErr(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function refreshBridgeState(): Promise<void> {
  try {
    const snap = await plugin.request("bridge.state");
    set(bridgeSnapshotAtom, snap);
    if (snap.status === "connected") {
      await loadOverview();
    }
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  }
}

export async function startPairingAction(): Promise<void> {
  set(bridgeBusyAtom, true);
  set(panelErrorAtom, null);
  try {
    const snap = await plugin.request("bridge.startPairing", {});
    set(bridgeSnapshotAtom, snap);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(bridgeBusyAtom, false);
  }
}

export async function disconnectAction(): Promise<void> {
  set(bridgeBusyAtom, true);
  try {
    const snap = await plugin.request("bridge.disconnect");
    set(bridgeSnapshotAtom, snap);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(bridgeBusyAtom, false);
  }
}

export async function unpairAction(): Promise<void> {
  set(bridgeBusyAtom, true);
  try {
    const snap = await plugin.request("bridge.unpair");
    set(bridgeSnapshotAtom, snap);
    set(overviewAtom, null);
    set(tasksPageAtom, null);
    set(selectedTaskDetailAtom, null);
    set(memoryEntriesAtom, {});
    set(selectedMemoryDocAtom, null);
    set(workspaceEntriesAtom, {});
    set(selectedWorkspaceDocAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(bridgeBusyAtom, false);
  }
}

export async function loadOverview(): Promise<void> {
  try {
    const overview = await plugin.request("mobile.overview.get");
    set(overviewAtom, overview);
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  }
}

export async function loadTasksPage(offset = read(tasksOffsetAtom)): Promise<void> {
  set(tasksLoadingAtom, true);
  try {
    const page = await plugin.request("mobile.tasks.list", { offset, limit: 10 });
    set(tasksOffsetAtom, page.offset);
    set(tasksPageAtom, page);
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(tasksLoadingAtom, false);
  }
}

export async function selectTask(taskId: string): Promise<void> {
  set(selectedTaskIdAtom, taskId);
  set(tasksLoadingAtom, true);
  try {
    const detail = await plugin.request("mobile.tasks.get", { taskId });
    set(selectedTaskDetailAtom, detail);
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(tasksLoadingAtom, false);
  }
}

export async function cancelTaskAction(taskId: string): Promise<void> {
  set(tasksLoadingAtom, true);
  try {
    await plugin.request("mobile.tasks.cancel", { taskId });
    await Promise.all([loadTasksPage(read(tasksOffsetAtom)), selectTask(taskId)]);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(tasksLoadingAtom, false);
  }
}

export async function loadMemoryDir(dir = "."): Promise<void> {
  set(memoryLoadingAtom, true);
  try {
    const res = await plugin.request("mobile.memory.list", { dir });
    set(memoryEntriesAtom, { ...read(memoryEntriesAtom), [res.dir]: res.entries });
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(memoryLoadingAtom, false);
  }
}

export async function openMemoryFile(filePath: string): Promise<void> {
  set(selectedMemoryPathAtom, filePath);
  set(memoryLoadingAtom, true);
  try {
    const doc = await plugin.request("mobile.memory.read", { path: filePath });
    set(selectedMemoryDocAtom, doc);
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(memoryLoadingAtom, false);
  }
}

export async function searchMemoryAction(query: string): Promise<void> {
  const trimmed = query.trim();
  set(memorySearchQueryAtom, query);
  if (!trimmed) {
    set(memorySearchHitsAtom, null);
    return;
  }
  set(memoryLoadingAtom, true);
  try {
    const res = await plugin.request("mobile.memory.search", { query: trimmed, limit: 20 });
    set(memorySearchHitsAtom, res.hits);
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(memoryLoadingAtom, false);
  }
}

export async function loadWorkspaceDir(dir = "."): Promise<void> {
  set(workspaceLoadingAtom, true);
  try {
    const res = await plugin.request("mobile.workspace.list", { dir, maxEntries: 120 });
    set(workspaceEntriesAtom, { ...read(workspaceEntriesAtom), [res.dir]: res.entries });
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(workspaceLoadingAtom, false);
  }
}

export async function openWorkspaceFile(filePath: string): Promise<void> {
  set(selectedWorkspacePathAtom, filePath);
  set(workspaceLoadingAtom, true);
  try {
    const doc = await plugin.request("mobile.workspace.read", { path: filePath });
    set(selectedWorkspaceDocAtom, doc);
    set(panelErrorAtom, null);
  } catch (error) {
    set(panelErrorAtom, formatErr(error));
  } finally {
    set(workspaceLoadingAtom, false);
  }
}

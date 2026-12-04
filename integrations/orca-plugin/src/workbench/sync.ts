import type { EditorSession, FrameTheme, OrcaFrameApi } from "orca/frame";

type Disposable = { dispose(): void };
import type {
  MobileMemoryEntry,
  MobileMemoryReadResult,
  MobileMemorySearchHit,
  MobileOverviewSnapshot,
  MobileTaskDetail,
  MobileTasksPage,
  MobileWorkspaceEntry,
  MobileWorkspaceReadResult,
} from "../generated/protocol.js";
import type { BridgePanelSnapshot } from "../panel-contract.js";
import "../panel-contract.js";

export type WorkbenchTabId = "overview" | "tasks" | "memory" | "workspace";

export interface WorkbenchDocumentMeta {
  readonly kind: string;
  readonly version: number;
  readonly rawText: string;
}

export interface WorkbenchState {
  readonly docMeta: WorkbenchDocumentMeta;
  readonly docVersion: number;
  readonly docReadOnly: boolean;
  readonly colorScheme: "light" | "dark";
  readonly activeTab: WorkbenchTabId;
  readonly snapshot: BridgePanelSnapshot | null;
  readonly overview: MobileOverviewSnapshot | null;
  readonly tasksPage: MobileTasksPage | null;
  readonly tasksOffset: number;
  readonly selectedTaskId: string | null;
  readonly selectedTaskDetail: MobileTaskDetail | null;
  readonly memoryEntries: Record<string, readonly MobileMemoryEntry[]>;
  readonly memoryExpanded: readonly string[];
  readonly selectedMemoryPath: string | null;
  readonly selectedMemoryDoc: MobileMemoryReadResult | null;
  readonly memorySearchQuery: string;
  readonly memorySearchHits: readonly MobileMemorySearchHit[] | null;
  readonly workspaceEntries: Record<string, readonly MobileWorkspaceEntry[]>;
  readonly workspaceExpanded: readonly string[];
  readonly selectedWorkspacePath: string | null;
  readonly selectedWorkspaceDoc: MobileWorkspaceReadResult | null;
  readonly busy: boolean;
  readonly tasksLoading: boolean;
  readonly memoryLoading: boolean;
  readonly workspaceLoading: boolean;
  readonly error: string | null;
  readonly copiedAt: number | null;
}

function decodeDocumentText(rawText: string): WorkbenchDocumentMeta {
  try {
    const parsed = JSON.parse(rawText) as { kind?: unknown; version?: unknown };
    return {
      kind: typeof parsed.kind === "string" ? parsed.kind : "super-looi-workbench",
      version: typeof parsed.version === "number" ? parsed.version : 1,
      rawText,
    };
  } catch {
    return { kind: "super-looi-workbench", version: 1, rawText };
  }
}

function formatErr(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WorkbenchController {
  private state: WorkbenchState = {
    docMeta: { kind: "super-looi-workbench", version: 1, rawText: "" },
    docVersion: 0,
    docReadOnly: false,
    colorScheme: "dark",
    activeTab: "overview",
    snapshot: null,
    overview: null,
    tasksPage: null,
    tasksOffset: 0,
    selectedTaskId: null,
    selectedTaskDetail: null,
    memoryEntries: {},
    memoryExpanded: [],
    selectedMemoryPath: null,
    selectedMemoryDoc: null,
    memorySearchQuery: "",
    memorySearchHits: null,
    workspaceEntries: {},
    workspaceExpanded: [],
    selectedWorkspacePath: null,
    selectedWorkspaceDoc: null,
    busy: false,
    tasksLoading: false,
    memoryLoading: false,
    workspaceLoading: false,
    error: null,
    copiedAt: null,
  };

  private readonly listeners = new Set<(state: WorkbenchState) => void>();
  private readonly disposables: Disposable[] = [];
  private docSession: EditorSession<WorkbenchDocumentMeta> | null = null;
  private disposed = false;

  constructor(private readonly api: OrcaFrameApi) {}

  getState(): WorkbenchState {
    return this.state;
  }

  subscribe(listener: (state: WorkbenchState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private patch(partial: Partial<WorkbenchState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) listener(this.state);
  }

  async init(options?: { initialColorScheme?: "light" | "dark" }): Promise<void> {
    if (options?.initialColorScheme) {
      this.patch({ colorScheme: options.initialColorScheme });
    }

    this.disposables.push(
      this.api.on("theme", (payload: FrameTheme) => {
        this.patch({ colorScheme: payload.colorScheme });
      }),
    );

    if (this.api.document) {
      try {
        // Hydrate document metadata cleanly without mutating or marking the tab dirty.
        const session = await this.api.document.session<WorkbenchDocumentMeta>({
          decode: (content) => decodeDocumentText(content.kind === "text" ? content.text : ""),
          encode: (meta) => ({
            kind: "text",
            text: meta.rawText || JSON.stringify({ kind: meta.kind, version: meta.version }, null, 2),
          }),
        });
        this.docSession = session;
        this.patch({
          docMeta: session.value,
          docReadOnly: session.readOnly,
        });
        this.disposables.push(
          session.onReplace((nextMeta) => {
            this.patch({ docMeta: nextMeta, docVersion: this.state.docVersion + 1 });
          }),
        );
      } catch (error) {
        this.patch({ error: formatErr(error) });
      }
    }

    this.disposables.push(
      this.api.plugin.on("bridge.state.changed", (snapshot) => {
        const prev = this.state.snapshot?.status;
        this.patch({ snapshot });
        if (snapshot.status === "connected" && prev !== "connected") {
          void this.loadActiveTabData();
        }
      }),
    );

    this.disposables.push(
      this.api.plugin.on("mobile.tasks.changed", () => {
        if (this.state.snapshot?.status !== "connected") return;
        if (this.state.activeTab === "tasks" || this.state.tasksPage) {
          void this.loadTasksPage(this.state.tasksOffset);
        }
        if (this.state.activeTab === "overview") {
          void this.loadOverview();
        }
      }),
    );

    await this.refreshBridgeState();
    await this.loadActiveTabData();
  }

  setTab(tab: WorkbenchTabId): void {
    if (this.state.activeTab === tab) return;
    this.patch({ activeTab: tab });
    void this.loadActiveTabData();
  }

  markCopied(): void {
    this.patch({ copiedAt: Date.now() });
  }

  async loadActiveTabData(): Promise<void> {
    if (this.state.snapshot?.status !== "connected") return;
    switch (this.state.activeTab) {
      case "overview":
        if (!this.state.overview) await this.loadOverview();
        break;
      case "tasks":
        if (!this.state.tasksPage) await this.loadTasksPage(this.state.tasksOffset);
        break;
      case "memory":
        if (!this.state.memoryEntries["."]) await this.loadMemoryDir(".");
        break;
      case "workspace":
        if (!this.state.workspaceEntries["."]) await this.loadWorkspaceDir(".");
        break;
    }
  }

  async refreshBridgeState(): Promise<void> {
    try {
      const snapshot = await this.api.plugin.request("bridge.state");
      this.patch({ snapshot, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  async refreshCurrent(): Promise<void> {
    await this.refreshBridgeState();
    if (this.state.snapshot?.status !== "connected") return;
    switch (this.state.activeTab) {
      case "overview":
        await this.loadOverview();
        break;
      case "tasks":
        await this.loadTasksPage(this.state.tasksOffset);
        if (this.state.selectedTaskId) await this.selectTask(this.state.selectedTaskId);
        break;
      case "memory":
        await this.loadMemoryDir(".");
        if (this.state.selectedMemoryPath) await this.openMemoryFile(this.state.selectedMemoryPath);
        break;
      case "workspace":
        await this.loadWorkspaceDir(".");
        if (this.state.selectedWorkspacePath) await this.openWorkspaceFile(this.state.selectedWorkspacePath);
        break;
    }
  }

  async startPairing(): Promise<void> {
    this.patch({ busy: true, error: null });
    try {
      const snapshot = await this.api.plugin.request("bridge.startPairing", {});
      this.patch({ snapshot });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ busy: false });
    }
  }

  async disconnect(): Promise<void> {
    this.patch({ busy: true });
    try {
      const snapshot = await this.api.plugin.request("bridge.disconnect");
      this.patch({ snapshot, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ busy: false });
    }
  }

  async unpair(): Promise<void> {
    this.patch({ busy: true });
    try {
      const snapshot = await this.api.plugin.request("bridge.unpair");
      this.patch({
        snapshot,
        overview: null,
        tasksPage: null,
        selectedTaskId: null,
        selectedTaskDetail: null,
        memoryEntries: {},
        memoryExpanded: [],
        selectedMemoryPath: null,
        selectedMemoryDoc: null,
        memorySearchHits: null,
        workspaceEntries: {},
        workspaceExpanded: [],
        selectedWorkspacePath: null,
        selectedWorkspaceDoc: null,
        error: null,
      });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ busy: false });
    }
  }

  async loadOverview(): Promise<void> {
    try {
      const overview = await this.api.plugin.request("mobile.overview.get");
      this.patch({ overview, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    }
  }

  async loadTasksPage(offset = this.state.tasksOffset): Promise<void> {
    this.patch({ tasksLoading: true });
    try {
      const page = await this.api.plugin.request("mobile.tasks.list", { offset, limit: 10 });
      this.patch({ tasksPage: page, tasksOffset: page.offset, error: null });
      if (!this.state.selectedTaskId && page.items[0]) {
        await this.selectTask(page.items[0].id);
      }
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ tasksLoading: false });
    }
  }

  async selectTask(taskId: string): Promise<void> {
    this.patch({ selectedTaskId: taskId, tasksLoading: true });
    try {
      const detail = await this.api.plugin.request("mobile.tasks.get", { taskId });
      this.patch({ selectedTaskDetail: detail, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ tasksLoading: false });
    }
  }

  async cancelTask(taskId: string): Promise<void> {
    this.patch({ tasksLoading: true });
    try {
      await this.api.plugin.request("mobile.tasks.cancel", { taskId });
      await Promise.all([this.loadTasksPage(this.state.tasksOffset), this.selectTask(taskId)]);
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ tasksLoading: false });
    }
  }

  setMemorySearchQuery(query: string): void {
    this.patch({ memorySearchQuery: query });
    if (!query.trim()) {
      this.patch({ memorySearchHits: null });
    }
  }

  async searchMemory(query = this.state.memorySearchQuery): Promise<void> {
    const trimmed = query.trim();
    this.patch({ memorySearchQuery: query });
    if (!trimmed) {
      this.patch({ memorySearchHits: null });
      return;
    }
    this.patch({ memoryLoading: true });
    try {
      const res = await this.api.plugin.request("mobile.memory.search", { query: trimmed, limit: 25 });
      this.patch({ memorySearchHits: res.hits, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ memoryLoading: false });
    }
  }

  async loadMemoryDir(dir = "."): Promise<void> {
    this.patch({ memoryLoading: true });
    try {
      const res = await this.api.plugin.request("mobile.memory.list", { dir });
      this.patch({
        memoryEntries: { ...this.state.memoryEntries, [res.dir]: res.entries },
        error: null,
      });
      if (dir === "." && !this.state.selectedMemoryPath) {
        const indexFile = res.entries.find((e) => e.path === "memory.md");
        if (indexFile) await this.openMemoryFile(indexFile.path);
      }
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ memoryLoading: false });
    }
  }

  async toggleMemoryDir(dirPath: string): Promise<void> {
    const isOpen = this.state.memoryExpanded.includes(dirPath);
    if (isOpen) {
      this.patch({ memoryExpanded: this.state.memoryExpanded.filter((p) => p !== dirPath) });
      return;
    }
    this.patch({ memoryExpanded: [...this.state.memoryExpanded, dirPath] });
    if (!this.state.memoryEntries[dirPath]) await this.loadMemoryDir(dirPath);
  }

  async openMemoryFile(filePath: string): Promise<void> {
    this.patch({ selectedMemoryPath: filePath, memoryLoading: true });
    try {
      const doc = await this.api.plugin.request("mobile.memory.read", { path: filePath });
      this.patch({ selectedMemoryDoc: doc, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ memoryLoading: false });
    }
  }

  async loadWorkspaceDir(dir = "."): Promise<void> {
    this.patch({ workspaceLoading: true });
    try {
      const res = await this.api.plugin.request("mobile.workspace.list", { dir, maxEntries: 150 });
      this.patch({
        workspaceEntries: { ...this.state.workspaceEntries, [res.dir]: res.entries },
        error: null,
      });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ workspaceLoading: false });
    }
  }

  async toggleWorkspaceDir(dirPath: string): Promise<void> {
    const isOpen = this.state.workspaceExpanded.includes(dirPath);
    if (isOpen) {
      this.patch({ workspaceExpanded: this.state.workspaceExpanded.filter((p) => p !== dirPath) });
      return;
    }
    this.patch({ workspaceExpanded: [...this.state.workspaceExpanded, dirPath] });
    if (!this.state.workspaceEntries[dirPath]) await this.loadWorkspaceDir(dirPath);
  }

  async openWorkspaceFile(filePath: string): Promise<void> {
    this.patch({ selectedWorkspacePath: filePath, workspaceLoading: true });
    try {
      const doc = await this.api.plugin.request("mobile.workspace.read", { path: filePath });
      this.patch({ selectedWorkspaceDoc: doc, error: null });
    } catch (error) {
      this.patch({ error: formatErr(error) });
    } finally {
      this.patch({ workspaceLoading: false });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.docSession?.dispose();
    this.docSession = null;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.listeners.clear();
  }
}

export function createWorkbenchController(api: OrcaFrameApi): WorkbenchController {
  return new WorkbenchController(api);
}

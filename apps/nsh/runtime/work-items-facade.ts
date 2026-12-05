import type { UserActionRef } from "@super-looi/contracts";
import {
  WorkItemError,
  type CreateWorkItemInput,
  type UpdateWorkItemInput,
  type WorkItem,
  type WorkItemChangeEvent,
  type WorkItemFilter,
  type WorkItemStore,
  type WorkItemSummary,
} from "@super-looi/runtime/work-items";
import type { PluginController } from "./plugins/controller.js";
import type { UiActionGuard } from "./vault.js";

export interface WorkItemsFacade {
  list(filter?: WorkItemFilter): WorkItemSummary[];
  get(id: string): WorkItem | undefined;
  subscribe(listener: (event: WorkItemChangeEvent) => void): () => void;
  create(input: CreateWorkItemInput, action: UserActionRef): WorkItem;
  update(id: string, patch: UpdateWorkItemInput, action: UserActionRef): WorkItem;
  toggleCriterion(id: string, criterionId: string, done: boolean, action: UserActionRef, evidence?: string): WorkItem;
  addCriterion(id: string, text: string, action: UserActionRef): WorkItem;
  addNote(id: string, text: string, action: UserActionRef): WorkItem;
  delete(id: string, action: UserActionRef): boolean;
  refreshCloudStatus(id: string, action: UserActionRef): Promise<WorkItem>;
}

/** Exposes guarded Work Item CRUD and read-only Codex Cloud status refresh for the UI store. */
export function createWorkItemsFacade(options: {
  store: WorkItemStore;
  plugins: PluginController;
  assertUiAction: UiActionGuard;
}): WorkItemsFacade {
  const { store, plugins, assertUiAction } = options;

  return {
    list: (filter) => store.list(filter),
    get: (id) => store.get(id),
    subscribe: (listener) => store.subscribe(listener),
    create: (input, action) => {
      assertUiAction(action);
      return store.create(input);
    },
    update: (id, patch, action) => {
      assertUiAction(action);
      return store.update(id, patch);
    },
    toggleCriterion: (id, criterionId, done, action, evidence) => {
      assertUiAction(action);
      return store.toggleCriterion(id, criterionId, done, evidence);
    },
    addCriterion: (id, text, action) => {
      assertUiAction(action);
      const trimmed = text.trim();
      if (!trimmed) {
        throw new WorkItemError({
          stage: "work_item.validate",
          code: "ERR_INVALID_ARGUMENT",
          reason: "Criterion text must not be empty",
        });
      }
      const current = store.get(id);
      if (!current) {
        throw new WorkItemError({
          stage: "work_item.lookup",
          code: "ERR_WORK_ITEM_NOT_FOUND",
          reason: `Work item not found: ${id}`,
        });
      }
      return store.update(id, {
        acceptanceCriteria: [...current.acceptanceCriteria, { text: trimmed, done: false }],
        activityKind: "user_note",
        activitySummary: `新增完成标准：${trimmed}`,
      });
    },
    addNote: (id, text, action) => {
      assertUiAction(action);
      return store.addActivity(id, { kind: "user_note", summary: text });
    },
    delete: (id, action) => {
      assertUiAction(action);
      return store.delete(id);
    },
    async refreshCloudStatus(id, action) {
      assertUiAction(action);
      const item = store.get(id);
      if (!item) {
        throw new WorkItemError({
          stage: "work_item.lookup",
          code: "ERR_WORK_ITEM_NOT_FOUND",
          reason: `Work item not found: ${id}`,
        });
      }
      const cloudRef = [...item.sessions].reverse().find((ref) => ref.kind === "codex_cloud");
      if (!cloudRef) {
        throw new WorkItemError({
          stage: "work_item.cloud_refresh",
          code: "ERR_WORK_ITEM_NO_CLOUD_SESSION",
          reason: "This work item does not have a linked Codex Cloud thread yet",
        });
      }
      const checkOnlyTools = plugins.contribution({
        taskId: `work_item_refresh_${id}`,
        workspaceRoot: "/workspace",
        approvalMode: "local_auto",
        commandTimeoutMs: 60_000,
        scheduleExecutionPolicy: "check_only",
      }).tools;
      const statusTool = checkOnlyTools.find((tool) => tool.name === "codex_cloud_status");
      if (!statusTool) {
        throw new WorkItemError({
          stage: "work_item.cloud_refresh",
          code: "ERR_CODEX_PLUGIN_UNAVAILABLE",
          reason: "Codex plugin is not installed or enabled",
        });
      }
      const raw = await statusTool.execute(`refresh_${id}`, { taskId: cloudRef.id });
      const details = (raw.details ?? {}) as {
        statusText?: string;
        failure?: { stage?: string; code?: string | number; reason?: string };
      };
      if (raw.isError || !details.statusText) {
        throw new WorkItemError({
          stage: details.failure?.stage ?? "cloud.status",
          code: String(details.failure?.code ?? "ERR_CODEX_CLOUD_STATUS"),
          reason: details.failure?.reason ?? "Failed to read Codex Cloud status",
        });
      }

      let summary = `云端状态已刷新（${cloudRef.id.slice(0, 12)}）`;
      let detail = details.statusText;
      try {
        const parsed = JSON.parse(details.statusText) as {
          status?: string;
          messages?: string[];
          error?: unknown;
        };
        if (parsed.status) {
          const latestMsg = Array.isArray(parsed.messages) && parsed.messages.length > 0
            ? String(parsed.messages.at(-1)).trim().slice(0, 160)
            : undefined;
          summary = `云端线程状态：${parsed.status}${latestMsg ? ` · ${latestMsg}` : ""}`;
        }
      } catch {
        summary = `云端线程状态：${details.statusText.slice(0, 140)}`;
      }
      return store.addActivity(id, {
        kind: "cloud_turn",
        summary,
        detail,
        sessionRef: {
          kind: "codex_cloud",
          id: cloudRef.id,
          ...(cloudRef.label ? { label: cloudRef.label } : {}),
        },
      });
    },
  };
}

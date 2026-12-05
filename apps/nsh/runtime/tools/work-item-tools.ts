import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
  WorkItemError,
  type WorkItemActivityKind,
  type WorkItemFilter,
  type WorkItemSessionKind,
  type WorkItemState,
  type WorkItemStore,
} from "@super-looi/runtime/work-items";

const VALID_FILTERS = new Set<WorkItemFilter>(["all", "active", "needs_user", "done"]);
const VALID_ACTIONS = new Set([
  "create",
  "update",
  "add_activity",
  "link_session",
  "toggle_criterion",
]);
const CHECK_ONLY_ALLOWED_STATES = new Set<WorkItemState>([
  "waiting_cloud",
  "needs_user",
  "done",
]);
const VALID_ACTIVITY_KINDS = new Set<WorkItemActivityKind>([
  "created",
  "state_changed",
  "agent_action",
  "cloud_turn",
  "user_note",
  "verification",
]);
const VALID_SESSION_KINDS = new Set<WorkItemSessionKind>([
  "main_chat",
  "agent_run",
  "codex_cloud",
  "agy_cloud",
  "codex_local",
  "schedule_rule",
]);

const listParams = obj({
  id: opt(str({ description: "Specific work item ID to fetch full details, criteria, linked sessions, and activity log" })),
  filter: opt(str({ description: "Filter list: all | active | needs_user | done (default: all)" })),
});

const sessionRefSchema = obj({
  kind: str({ description: "Session kind: main_chat | agent_run | codex_cloud | agy_cloud | codex_local | schedule_rule" }),
  id: str({ description: "Session, run, or remote cloud thread ID" }),
  label: opt(str({ description: "Human-readable short label" })),
  provider: opt(str({ description: "Optional provider identifier" })),
  environmentId: opt(str({ description: "Cloud environment ID if applicable" })),
  environmentName: opt(str({ description: "Cloud environment name if applicable" })),
  url: opt(str({ description: "Optional deep link or web URL" })),
});

const manageParams = obj({
  action: str({ description: "Action: create | update | add_activity | link_session | toggle_criterion" }),
  id: opt(str({ description: "Work item ID (required for all actions except create)" })),
  title: opt(str({ description: "Work item title" })),
  state: opt(str({ description: "Target state: todo | in_progress | waiting_cloud | needs_user | done | cancelled" })),
  summary: opt(str({ description: "Concise latest progress summary" })),
  nextAction: opt(str({ description: "Concrete next step to advance this work item" })),
  blocker: opt(str({ description: "What decision or input is needed from the user when state is needs_user" })),
  acceptanceCriteria: opt(arr(str({ description: "Acceptance criterion text" }), { description: "List of completion criteria" })),
  criterionId: opt(str({ description: "Criterion ID to toggle" })),
  done: opt(bool({ description: "Completion status for toggle_criterion" })),
  evidence: opt(str({ description: "Verification evidence for the criterion" })),
  session: opt(sessionRefSchema),
  activityKind: opt(str({ description: "Activity kind: agent_action | cloud_turn | user_note | verification" })),
  activitySummary: opt(str({ description: "Short summary of what the agent did or observed" })),
  activityDetail: opt(str({ description: "Optional fuller detail for the activity entry" })),
  stateReason: opt(str({ description: "Reason for state transition" })),
});

const jsonResult = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
  isError,
});

function formatErrorResult(error: unknown, defaultStage: string) {
  if (error instanceof WorkItemError) {
    return jsonResult({ error: { stage: error.stage, code: error.code, reason: error.message } }, true);
  }
  const message = error instanceof Error ? error.message : String(error);
  return jsonResult({ error: { stage: defaultStage, code: "ERR_WORK_ITEM", reason: message } }, true);
}

function parseActivityKind(raw: unknown): WorkItemActivityKind | undefined {
  if (raw === undefined) return undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || !VALID_ACTIVITY_KINDS.has(trimmed as WorkItemActivityKind)) {
    throw new WorkItemError({
      stage: "work_item.validate",
      code: "ERR_INVALID_ARGUMENT",
      reason: `Invalid activityKind: ${String(raw)}`,
    });
  }
  return trimmed as WorkItemActivityKind;
}

function parseSessionInput(raw: unknown) {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  const kind = typeof candidate.kind === "string" ? candidate.kind.trim() : "";
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (!VALID_SESSION_KINDS.has(kind as WorkItemSessionKind) || !id) {
    throw new WorkItemError({
      stage: "work_item.validate",
      code: "ERR_INVALID_ARGUMENT",
      reason: `Invalid session reference: kind=${String(candidate.kind)}, id=${String(candidate.id)}`,
    });
  }
  return {
    kind: kind as WorkItemSessionKind,
    id,
    ...(typeof candidate.label === "string" && candidate.label.trim() ? { label: candidate.label.trim() } : {}),
    ...(typeof candidate.provider === "string" && candidate.provider.trim() ? { provider: candidate.provider.trim() } : {}),
    ...(typeof candidate.environmentId === "string" && candidate.environmentId.trim()
      ? { environmentId: candidate.environmentId.trim() }
      : {}),
    ...(typeof candidate.environmentName === "string" && candidate.environmentName.trim()
      ? { environmentName: candidate.environmentName.trim() }
      : {}),
    ...(typeof candidate.url === "string" && candidate.url.trim() ? { url: candidate.url.trim() } : {}),
  };
}

export interface WorkItemToolsHost {
  workItems: WorkItemStore;
  taskId: string;
  sessionId?: string;
  checkOnly?: boolean;
}

/** Exposes `list_work_items` and `manage_work_item` tools to foreground, background, and check-only schedule turns. */
export function createWorkItemTools(host: WorkItemToolsHost): AgentTool<any>[] {
  const listTool: AgentTool<typeof listParams> = {
    name: "list_work_items",
    label: "List Work Items",
    description:
      "Read-only lookup for persistent Work Items (title, state, linked sessions, acceptance criteria, and agent activity log). Pass id for full details, or filter for summaries.",
    parameters: listParams,
    executionMode: "sequential",
    execute: async (_callId, params) => {
      try {
        const id = typeof params.id === "string" ? params.id.trim() : "";
        if (id) {
          const item = host.workItems.get(id);
          if (!item) {
            return jsonResult(
              { error: { stage: "work_item.lookup", code: "ERR_WORK_ITEM_NOT_FOUND", reason: `Work item not found: ${id}` } },
              true,
            );
          }
          return jsonResult({ item });
        }
        const rawFilter = typeof params.filter === "string" ? params.filter.trim() : "all";
        if (!VALID_FILTERS.has(rawFilter as WorkItemFilter)) {
          return jsonResult(
            {
              error: {
                stage: "work_item.validate",
                code: "ERR_INVALID_ARGUMENT",
                reason: `Invalid filter: ${rawFilter}. Expected all | active | needs_user | done`,
              },
            },
            true,
          );
        }
        const items = host.workItems.list(rawFilter as WorkItemFilter);
        return jsonResult({ items, total: items.length });
      } catch (error) {
        return formatErrorResult(error, "work_item.list");
      }
    },
  };

  const manageTool: AgentTool<typeof manageParams> = {
    name: "manage_work_item",
    label: "Manage Work Item",
    description:
      "Create or advance a persistent Work Item with Title+State, Linked Sessions (including Codex Cloud threadId), Acceptance Criteria, and Activity summaries.",
    parameters: manageParams,
    executionMode: "sequential",
    execute: async (_callId, params) => {
      try {
        const action = typeof params.action === "string" ? params.action.trim() : "";
        if (!VALID_ACTIONS.has(action)) {
          throw new WorkItemError({
            stage: "work_item.validate",
            code: "ERR_INVALID_ARGUMENT",
            reason: `Unsupported work item action: ${action}`,
          });
        }

        if (host.checkOnly) {
          if (action !== "add_activity" && action !== "update") {
            throw new WorkItemError({
              stage: "work_item.policy",
              code: "ERR_WORK_ITEM_CHECK_ONLY_DENIED",
              reason: `Action "${action}" is denied under check_only schedule policy; use add_activity or status update`,
            });
          }
          if (action === "update") {
            if (params.title !== undefined || params.acceptanceCriteria !== undefined || params.session !== undefined) {
              throw new WorkItemError({
                stage: "work_item.policy",
                code: "ERR_WORK_ITEM_CHECK_ONLY_DENIED",
                reason: "check_only updates may only update state, summary, nextAction, blocker, or activity",
              });
            }
            if (params.state !== undefined && !CHECK_ONLY_ALLOWED_STATES.has(params.state as WorkItemState)) {
              throw new WorkItemError({
                stage: "work_item.policy",
                code: "ERR_WORK_ITEM_CHECK_ONLY_DENIED",
                reason: `check_only state update must be waiting_cloud, needs_user, or done; got ${params.state}`,
              });
            }
          }
        }

        const id = typeof params.id === "string" ? params.id.trim() : "";
        if (action === "create") {
          const initialSessions = [] as Array<Omit<NonNullable<ReturnType<typeof parseSessionInput>>, never>>;
          if (host.sessionId?.trim()) {
            initialSessions.push({ kind: "main_chat", id: host.sessionId.trim(), label: "主对话" });
          }
          if (host.taskId.trim()) {
            initialSessions.push({ kind: "agent_run", id: host.taskId.trim(), label: params.title?.trim() || "发起会话" });
          }
          const explicitSession = parseSessionInput(params.session);
          if (explicitSession) initialSessions.push(explicitSession);

          const item = host.workItems.create({
            title: params.title ?? "",
            ...(params.state ? { state: params.state as WorkItemState } : { state: "in_progress" }),
            ...(params.summary ? { summary: params.summary } : {}),
            ...(params.nextAction ? { nextAction: params.nextAction } : {}),
            ...(params.blocker ? { blocker: params.blocker } : {}),
            ...(params.acceptanceCriteria ? { acceptanceCriteria: params.acceptanceCriteria } : {}),
            ...(params.activitySummary ? { initialActivitySummary: params.activitySummary } : {}),
            sessions: initialSessions,
          });
          return jsonResult({ item });
        }

        if (!id) {
          throw new WorkItemError({
            stage: "work_item.validate",
            code: "ERR_INVALID_ARGUMENT",
            reason: `id is required for action "${action}"`,
          });
        }

        if (action === "add_activity") {
          const kind = parseActivityKind(params.activityKind) ?? "agent_action";
          const session = parseSessionInput(params.session);
          const item = host.workItems.addActivity(id, {
            kind,
            summary: params.activitySummary ?? "",
            ...(params.activityDetail ? { detail: params.activityDetail } : {}),
            ...(session ? { sessionRef: { kind: session.kind, id: session.id, ...(session.label ? { label: session.label } : {}) } } : {}),
          });
          return jsonResult({ item });
        }

        if (action === "link_session") {
          const session = parseSessionInput(params.session);
          if (!session) {
            throw new WorkItemError({
              stage: "work_item.validate",
              code: "ERR_INVALID_ARGUMENT",
              reason: "session is required for link_session",
            });
          }
          const item = host.workItems.linkSession(id, session);
          return jsonResult({ item });
        }

        if (action === "toggle_criterion") {
          const criterionId = typeof params.criterionId === "string" ? params.criterionId.trim() : "";
          if (!criterionId || typeof params.done !== "boolean") {
            throw new WorkItemError({
              stage: "work_item.validate",
              code: "ERR_INVALID_ARGUMENT",
              reason: "criterionId and done (boolean) are required for toggle_criterion",
            });
          }
          const item = host.workItems.toggleCriterion(id, criterionId, params.done, params.evidence);
          return jsonResult({ item });
        }

        // action === "update"
        const activityKind = parseActivityKind(params.activityKind);
        const extraSession = parseSessionInput(params.session);
        let item = host.workItems.update(id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.state !== undefined ? { state: params.state as WorkItemState } : {}),
          ...(params.summary !== undefined ? { summary: params.summary } : {}),
          ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {}),
          ...(params.blocker !== undefined ? { blocker: params.blocker } : {}),
          ...(params.acceptanceCriteria !== undefined ? { acceptanceCriteria: params.acceptanceCriteria } : {}),
          ...(params.activitySummary !== undefined ? { activitySummary: params.activitySummary } : {}),
          ...(params.activityDetail !== undefined ? { activityDetail: params.activityDetail } : {}),
          ...(activityKind ? { activityKind } : {}),
          ...(params.stateReason !== undefined ? { stateReason: params.stateReason } : {}),
        });
        if (extraSession) {
          item = host.workItems.linkSession(id, extraSession);
        }
        return jsonResult({ item });
      } catch (error) {
        return formatErrorResult(error, "work_item.manage");
      }
    },
  };

  return [listTool, manageTool];
}

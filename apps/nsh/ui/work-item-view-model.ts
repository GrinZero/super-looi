import {
  allowedWorkItemStates,
  type WorkItem,
  type WorkItemActivityKind,
  type WorkItemFilter,
  type WorkItemSessionKind,
  type WorkItemState,
  type WorkItemSummary,
} from "../generated/looi-ui-shared.js";

export { allowedWorkItemStates };

export interface WorkItemCounts {
  total: number;
  active: number;
  needsUser: number;
  done: number;
}

export function isActiveState(state: WorkItemState): boolean {
  return state === "todo" || state === "in_progress" || state === "waiting_cloud" || state === "needs_user";
}

export function computeWorkItemCounts(items: readonly WorkItemSummary[]): WorkItemCounts {
  let active = 0;
  let needsUser = 0;
  let done = 0;
  for (const item of items) {
    if (item.state === "needs_user") needsUser += 1;
    if (isActiveState(item.state)) active += 1;
    else done += 1;
  }
  return { total: items.length, active, needsUser, done };
}

export function filterWorkItems(
  items: readonly WorkItemSummary[],
  filter: WorkItemFilter,
): WorkItemSummary[] {
  if (filter === "active") return items.filter((item) => isActiveState(item.state));
  if (filter === "needs_user") return items.filter((item) => item.state === "needs_user");
  if (filter === "done") return items.filter((item) => !isActiveState(item.state));
  return [...items];
}

export function workItemStateMeta(state: WorkItemState): {
  labelKey:
    | "workItemStateTodo"
    | "workItemStateInProgress"
    | "workItemStateWaitingCloud"
    | "workItemStateNeedsUser"
    | "workItemStateDone"
    | "workItemStateCancelled";
  dotClass: string;
  textClass: string;
} {
  switch (state) {
    case "in_progress":
      return { labelKey: "workItemStateInProgress", dotClass: "bg-verified", textClass: "text-foreground" };
    case "waiting_cloud":
      return { labelKey: "workItemStateWaitingCloud", dotClass: "bg-primary", textClass: "text-foreground" };
    case "needs_user":
      return { labelKey: "workItemStateNeedsUser", dotClass: "bg-warning", textClass: "text-warning" };
    case "done":
      return { labelKey: "workItemStateDone", dotClass: "bg-verified", textClass: "text-muted-foreground" };
    case "cancelled":
      return { labelKey: "workItemStateCancelled", dotClass: "bg-subtle-text", textClass: "text-muted-foreground" };
    case "todo":
    default:
      return { labelKey: "workItemStateTodo", dotClass: "bg-subtle-text", textClass: "text-muted-foreground" };
  }
}

export function workItemSessionKindLabelKey(kind: WorkItemSessionKind) {
  switch (kind) {
    case "main_chat":
      return "workItemSessionKindMainChat" as const;
    case "agent_run":
      return "workItemSessionKindAgentRun" as const;
    case "codex_cloud":
      return "workItemSessionKindCodexCloud" as const;
    case "agy_cloud":
      return "workItemSessionKindAgyCloud" as const;
    case "codex_local":
      return "workItemSessionKindCodexLocal" as const;
    case "schedule_rule":
      return "workItemSessionKindScheduleRule" as const;
  }
}

export function workItemActivityKindLabelKey(kind: WorkItemActivityKind) {
  switch (kind) {
    case "created":
      return "workItemActivityCreated" as const;
    case "state_changed":
      return "workItemActivityStateChanged" as const;
    case "cloud_turn":
      return "workItemActivityCloudTurn" as const;
    case "user_note":
      return "workItemActivityUserNote" as const;
    case "verification":
      return "workItemActivityVerification" as const;
    case "agent_action":
    default:
      return "workItemActivityAgentAction" as const;
  }
}

export function shortSessionId(id: string): string {
  const trimmed = id.trim();
  return trimmed.length > 18 ? `${trimmed.slice(0, 14)}…` : trimmed;
}

/** Builds a self-contained foreground advance prompt carrying work item ID, remaining criteria, and linked cloud threads. */
export function buildWorkItemAdvancePrompt(
  item: WorkItem,
  userInstruction?: string,
  locale: "zh-CN" | "en-US" = "zh-CN",
): string {
  const isEn = locale === "en-US";
  const remaining = item.acceptanceCriteria.filter((c) => !c.done);
  const cloudThreads = item.sessions.filter(
    (s) => s.kind === "codex_cloud" || s.kind === "agy_cloud" || s.kind === "codex_local",
  );
  const lines = [
    isEn
      ? `Please advance work item [${item.id}]: ${item.title} (current state: ${item.state}).`
      : `请推进任务清单 [${item.id}]：${item.title}（当前状态：${item.state}）。`,
  ];
  if (cloudThreads.length > 0) {
    const joined = cloudThreads
      .map((s) => `${s.kind} threadId=${s.id}${s.environmentName ? ` (env=${s.environmentName})` : s.environmentId ? ` (env=${s.environmentId})` : ""}`)
      .join(isEn ? "; " : "；");
    lines.push(
      isEn
        ? `Linked sessions: ${joined}. Prefer resuming via threadId rather than starting duplicate threads.`
        : `已关联会话：${joined}。如需继续执行请优先使用 threadId 续聊，勿重复新建。`,
    );
  }
  if (remaining.length > 0) {
    const criteriaJoined = remaining.map((c) => `[${c.id}] ${c.text}`).join(isEn ? "; " : "；");
    lines.push(
      isEn
        ? `Remaining acceptance criteria: ${criteriaJoined}`
        : `尚未完成的验收标准：${criteriaJoined}`,
    );
  }
  if (item.blocker) {
    lines.push(isEn ? `Previous blocker: ${item.blocker}` : `先前阻塞项：${item.blocker}`);
  }
  const instruction = userInstruction?.trim();
  lines.push(
    instruction
      ? isEn
        ? `Additional user guidance: ${instruction}`
        : `用户补充指令：${instruction}`
      : isEn
        ? "Advance this work item toward completion and update its state, criteria, linked sessions, and activity log via manage_work_item."
        : "请检查当前进展并继续推进，完成后使用 manage_work_item 同步最新状态、勾选已达成的标准并记录活动摘要。",
  );
  return lines.join("\n");
}

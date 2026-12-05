import {
  WorkItemError,
  type WorkItemCriterion,
  type WorkItemState,
  type WorkItemSummary,
} from "./types.js";

export const WORK_ITEM_STATES: readonly WorkItemState[] = [
  "todo",
  "in_progress",
  "waiting_cloud",
  "needs_user",
  "done",
  "cancelled",
] as const;

export const ALLOWED_WORK_ITEM_TRANSITIONS: Record<WorkItemState, readonly WorkItemState[]> = {
  todo: ["in_progress", "waiting_cloud", "needs_user", "done", "cancelled"],
  in_progress: ["todo", "waiting_cloud", "needs_user", "done", "cancelled"],
  waiting_cloud: ["in_progress", "needs_user", "done", "cancelled"],
  needs_user: ["in_progress", "waiting_cloud", "done", "cancelled"],
  done: ["in_progress"],
  cancelled: ["in_progress", "todo"],
};

export function allowedWorkItemStates(current: WorkItemState): WorkItemState[] {
  return [current, ...ALLOWED_WORK_ITEM_TRANSITIONS[current]];
}

const ACTIVE_PRIORITY: Record<WorkItemState, number> = {
  needs_user: 0,
  in_progress: 1,
  waiting_cloud: 2,
  todo: 3,
  done: 4,
  cancelled: 5,
};

export function isValidWorkItemState(value: unknown): value is WorkItemState {
  return typeof value === "string" && (WORK_ITEM_STATES as readonly string[]).includes(value);
}

export function isWorkItemActive(state: WorkItemState): boolean {
  return state === "todo" || state === "in_progress" || state === "waiting_cloud" || state === "needs_user";
}

export function assertValidTransition(from: WorkItemState, to: WorkItemState): void {
  if (from === to) return;
  const allowed = ALLOWED_WORK_ITEM_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new WorkItemError({
      stage: "work_item.transition",
      code: "ERR_INVALID_WORK_ITEM_TRANSITION",
      reason: `Cannot transition work item from "${from}" to "${to}"`,
    });
  }
}

export function computeCriteriaProgress(criteria: readonly WorkItemCriterion[]): {
  done: number;
  total: number;
} {
  let done = 0;
  for (const item of criteria) {
    if (item.done) done += 1;
  }
  return { done, total: criteria.length };
}

export function compareWorkItemOrder(a: Pick<WorkItemSummary, "state" | "updatedAt">, b: Pick<WorkItemSummary, "state" | "updatedAt">): number {
  const rankDiff = ACTIVE_PRIORITY[a.state] - ACTIVE_PRIORITY[b.state];
  if (rankDiff !== 0) return rankDiff;
  return b.updatedAt.localeCompare(a.updatedAt);
}

/** Builds a bounded context block injected before each foreground turn so active goals survive restarts. */
export function formatWorkItemsContextBlock(items: readonly WorkItemSummary[], maxItems = 8): string {
  const active = items
    .filter((item) => isWorkItemActive(item.state))
    .slice()
    .sort(compareWorkItemOrder)
    .slice(0, Math.max(1, maxItems));
  if (active.length === 0) return "";

  const lines = [
    "[Active Work Items — track progress, resume linked cloud sessions, and close criteria]",
  ];
  for (const item of active) {
    const header = `- [${item.id}] (${item.state}) ${item.title} [${item.criteriaDone}/${item.criteriaTotal}]`;
    const details: string[] = [];
    const cloudRefs = item.sessions.filter(
      (s) => s.kind === "codex_cloud" || s.kind === "agy_cloud" || s.kind === "codex_local",
    );
    if (cloudRefs.length > 0) {
      details.push(
        `sessions: ${cloudRefs
          .map((s) => `${s.kind}:${s.id}${s.environmentName ? `@${s.environmentName}` : s.environmentId ? `@${s.environmentId}` : ""}`)
          .join(", ")}`,
      );
    }
    const remaining = item.acceptanceCriteria.filter((c) => !c.done).slice(0, 3);
    if (remaining.length > 0) {
      details.push(`remaining: ${remaining.map((c) => c.text).join("; ")}`);
    }
    if (item.blocker) details.push(`blocker: ${item.blocker}`);
    if (item.nextAction) details.push(`next: ${item.nextAction}`);
    if (item.latestActivitySummary) details.push(`latest: ${item.latestActivitySummary}`);
    lines.push(details.length > 0 ? `${header}\n  ${details.join(" | ")}` : header);
  }
  return lines.join("\n");
}

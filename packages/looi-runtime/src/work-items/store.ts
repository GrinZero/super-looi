import { randomUUID } from "node:crypto";
import {
  assertValidTransition,
  compareWorkItemOrder,
  formatWorkItemsContextBlock,
  isValidWorkItemState,
} from "./state-machine.js";
import {
  WorkItemError,
  type AddWorkItemActivityInput,
  type CreateWorkItemInput,
  type UpdateWorkItemInput,
  type WorkItem,
  type WorkItemActivity,
  type WorkItemChangeEvent,
  type WorkItemCriterion,
  type WorkItemFilter,
  type WorkItemPersistence,
  type WorkItemRecord,
  type WorkItemSessionRef,
  type WorkItemState,
  type WorkItemSummary,
} from "./types.js";

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/;

function normalizeCriteria(
  input: CreateWorkItemInput["acceptanceCriteria"],
): WorkItemCriterion[] {
  if (!input || input.length === 0) return [];
  const out: WorkItemCriterion[] = [];
  for (const entry of input) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (!text) continue;
      out.push({ id: `crit_${randomUUID().slice(0, 8)}`, text, done: false });
    } else if (entry && typeof entry.text === "string") {
      const text = entry.text.trim();
      if (!text) continue;
      out.push({
        id: entry.id?.trim() || `crit_${randomUUID().slice(0, 8)}`,
        text,
        done: Boolean(entry.done),
        ...(entry.evidence?.trim() ? { evidence: entry.evidence.trim() } : {}),
      });
    }
  }
  return out;
}

function mergeSessionRef(
  existing: readonly WorkItemSessionRef[],
  incoming: Omit<WorkItemSessionRef, "linkedAt"> & { linkedAt?: string },
  fallbackTime: string,
): { sessions: WorkItemSessionRef[]; added: boolean } {
  const id = incoming.id.trim();
  if (!id) {
    throw new WorkItemError({
      stage: "work_item.validate",
      code: "ERR_INVALID_ARGUMENT",
      reason: "Session reference id must not be empty",
    });
  }
  const normalized: WorkItemSessionRef = {
    kind: incoming.kind,
    id,
    ...(incoming.label?.trim() ? { label: incoming.label.trim() } : {}),
    ...(incoming.provider?.trim() ? { provider: incoming.provider.trim() } : {}),
    ...(incoming.environmentId?.trim() ? { environmentId: incoming.environmentId.trim() } : {}),
    ...(incoming.environmentName?.trim() ? { environmentName: incoming.environmentName.trim() } : {}),
    ...(incoming.url?.trim() ? { url: incoming.url.trim() } : {}),
    linkedAt: incoming.linkedAt || fallbackTime,
  };
  const next = [...existing];
  const index = next.findIndex((item) => item.kind === normalized.kind && item.id === normalized.id);
  if (index >= 0) {
    const prev = next[index]!;
    next[index] = {
      ...prev,
      ...normalized,
      linkedAt: prev.linkedAt,
    };
    return { sessions: next, added: false };
  }
  next.push(normalized);
  return { sessions: next, added: true };
}

function toRecord(item: WorkItem): WorkItemRecord {
  return {
    id: item.id,
    title: item.title,
    state: item.state,
    acceptanceCriteria: item.acceptanceCriteria,
    sessions: item.sessions,
    ...(item.summary !== undefined ? { summary: item.summary } : {}),
    ...(item.nextAction !== undefined ? { nextAction: item.nextAction } : {}),
    ...(item.blocker !== undefined ? { blocker: item.blocker } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.completedAt !== undefined ? { completedAt: item.completedAt } : {}),
  };
}

/** Owns lifecycle transitions, acceptance criteria, linked sessions, and activity logs for Work Items. */
export class WorkItemStore {
  private readonly listeners = new Set<(event: WorkItemChangeEvent) => void>();
  private readonly now: () => Date;

  constructor(
    private readonly persistence: WorkItemPersistence,
    options?: { now?: () => Date },
  ) {
    this.now = options?.now ?? (() => new Date());
  }

  subscribe(listener: (event: WorkItemChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: WorkItemChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  list(filter: WorkItemFilter = "all"): WorkItemSummary[] {
    return this.persistence.listSummaries(filter).slice().sort(compareWorkItemOrder);
  }

  get(id: string): WorkItem | undefined {
    if (!VALID_ID_RE.test(id)) return undefined;
    return this.persistence.get(id);
  }

  contextSummary(maxItems = 8): string {
    return formatWorkItemsContextBlock(this.list("active"), maxItems);
  }

  create(input: CreateWorkItemInput): WorkItem {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) {
      throw new WorkItemError({
        stage: "work_item.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: "Work item title must not be empty",
      });
    }
    const id = input.id?.trim() || `wi_${randomUUID()}`;
    if (!VALID_ID_RE.test(id)) {
      throw new WorkItemError({
        stage: "work_item.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: "Work item id contains invalid characters",
      });
    }
    if (this.persistence.get(id)) {
      throw new WorkItemError({
        stage: "work_item.create",
        code: "ERR_WORK_ITEM_EXISTS",
        reason: `Work item already exists: ${id}`,
      });
    }
    const state: WorkItemState = input.state ?? "todo";
    if (!isValidWorkItemState(state)) {
      throw new WorkItemError({
        stage: "work_item.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: `Invalid work item state: ${String(state)}`,
      });
    }

    const nowIso = this.now().toISOString();
    let sessions: WorkItemSessionRef[] = [];
    for (const ref of input.sessions ?? []) {
      sessions = mergeSessionRef(sessions, ref, nowIso).sessions;
    }
    const record: WorkItemRecord = {
      id,
      title,
      state,
      acceptanceCriteria: normalizeCriteria(input.acceptanceCriteria),
      sessions,
      ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
      ...(input.nextAction?.trim() ? { nextAction: input.nextAction.trim() } : {}),
      ...(input.blocker?.trim() ? { blocker: input.blocker.trim() } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(state === "done" ? { completedAt: nowIso } : {}),
    };
    const initialActivity: WorkItemActivity = {
      id: `act_${randomUUID()}`,
      workItemId: id,
      kind: "created",
      summary: input.initialActivitySummary?.trim() || `创建任务清单：${title}`,
      createdAt: nowIso,
    };
    this.persistence.saveItem(record, [initialActivity]);
    this.emit({ kind: "created", workItemId: id });
    return this.persistence.get(id)!;
  }

  update(id: string, patch: UpdateWorkItemInput): WorkItem {
    const current = this.require(id);
    const nowIso = this.now().toISOString();
    const nextState = patch.state ?? current.state;
    if (!isValidWorkItemState(nextState)) {
      throw new WorkItemError({
        stage: "work_item.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: `Invalid work item state: ${String(nextState)}`,
      });
    }
    assertValidTransition(current.state, nextState);

    const nextTitle = patch.title !== undefined ? patch.title.trim() : current.title;
    if (!nextTitle) {
      throw new WorkItemError({
        stage: "work_item.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: "Work item title must not be empty",
      });
    }

    const summary = patch.summary === null ? undefined : patch.summary !== undefined ? patch.summary.trim() || undefined : current.summary;
    const nextAction = patch.nextAction === null ? undefined : patch.nextAction !== undefined ? patch.nextAction.trim() || undefined : current.nextAction;
    const blocker =
      patch.blocker === null
        ? undefined
        : patch.blocker !== undefined
          ? patch.blocker.trim() || undefined
          : nextState !== current.state && nextState !== "needs_user"
            ? undefined
            : current.blocker;

    const completedAt =
      nextState === "done"
        ? current.completedAt ?? nowIso
        : nextState === "in_progress" || nextState === "todo" || nextState === "waiting_cloud" || nextState === "needs_user"
          ? undefined
          : current.completedAt;

    const record: WorkItemRecord = {
      id: current.id,
      title: nextTitle,
      state: nextState,
      acceptanceCriteria:
        patch.acceptanceCriteria !== undefined ? normalizeCriteria(patch.acceptanceCriteria) : current.acceptanceCriteria,
      sessions: current.sessions,
      ...(summary !== undefined ? { summary } : {}),
      ...(nextAction !== undefined ? { nextAction } : {}),
      ...(blocker !== undefined ? { blocker } : {}),
      createdAt: current.createdAt,
      updatedAt: nowIso,
      ...(completedAt !== undefined ? { completedAt } : {}),
    };

    const appended: WorkItemActivity[] = [];
    if (nextState !== current.state) {
      const reasonSuffix = patch.stateReason?.trim() ? `（${patch.stateReason.trim()}）` : "";
      appended.push({
        id: `act_${randomUUID()}`,
        workItemId: id,
        kind: "state_changed",
        summary: `状态从 ${current.state} 变更为 ${nextState}${reasonSuffix}`,
        createdAt: nowIso,
      });
    }
    if (patch.activitySummary?.trim()) {
      appended.push({
        id: `act_${randomUUID()}`,
        workItemId: id,
        kind: patch.activityKind ?? "agent_action",
        summary: patch.activitySummary.trim(),
        ...(patch.activityDetail?.trim() ? { detail: patch.activityDetail.trim() } : {}),
        createdAt: nowIso,
      });
    }

    this.persistence.saveItem(record, appended);
    this.emit({ kind: "updated", workItemId: id });
    return this.persistence.get(id)!;
  }

  toggleCriterion(id: string, criterionId: string, done: boolean, evidence?: string): WorkItem {
    const current = this.require(id);
    const index = current.acceptanceCriteria.findIndex((c) => c.id === criterionId);
    if (index < 0) {
      throw new WorkItemError({
        stage: "work_item.criterion",
        code: "ERR_CRITERION_NOT_FOUND",
        reason: `Criterion not found: ${criterionId}`,
      });
    }
    const nowIso = this.now().toISOString();
    const target = current.acceptanceCriteria[index]!;
    const updatedCriteria = [...current.acceptanceCriteria];
    updatedCriteria[index] = {
      ...target,
      done,
      ...(evidence?.trim() ? { evidence: evidence.trim() } : target.evidence ? { evidence: target.evidence } : {}),
    };

    const activity: WorkItemActivity = {
      id: `act_${randomUUID()}`,
      workItemId: id,
      kind: "verification",
      summary: `${done ? "已完成标准" : "重新打开标准"}：${target.text}`,
      ...(evidence?.trim() ? { detail: evidence.trim() } : {}),
      createdAt: nowIso,
    };

    this.persistence.saveItem(
      {
        ...toRecord(current),
        acceptanceCriteria: updatedCriteria,
        updatedAt: nowIso,
      },
      [activity],
    );
    this.emit({ kind: "updated", workItemId: id });
    return this.persistence.get(id)!;
  }

  linkSession(
    id: string,
    ref: Omit<WorkItemSessionRef, "linkedAt"> & { linkedAt?: string },
    recordActivity = true,
  ): WorkItem {
    const current = this.require(id);
    const nowIso = this.now().toISOString();
    const { sessions, added } = mergeSessionRef(current.sessions, ref, nowIso);
    const activity: WorkItemActivity[] =
      added && recordActivity
        ? [
            {
              id: `act_${randomUUID()}`,
              workItemId: id,
              kind: "agent_action",
              summary: `关联会话 ${ref.kind}: ${ref.label?.trim() || ref.id}`,
              sessionRef: {
                kind: ref.kind,
                id: ref.id.trim(),
                ...(ref.label?.trim() ? { label: ref.label.trim() } : {}),
              },
              createdAt: nowIso,
            },
          ]
        : [];
    this.persistence.saveItem({ ...toRecord(current), sessions, updatedAt: nowIso }, activity);
    this.emit({ kind: "updated", workItemId: id });
    return this.persistence.get(id)!;
  }

  addActivity(id: string, input: AddWorkItemActivityInput): WorkItem {
    this.require(id);
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary) {
      throw new WorkItemError({
        stage: "work_item.validate",
        code: "ERR_INVALID_ARGUMENT",
        reason: "Activity summary must not be empty",
      });
    }
    const nowIso = this.now().toISOString();
    const activity: WorkItemActivity = {
      id: `act_${randomUUID()}`,
      workItemId: id,
      kind: input.kind,
      summary,
      ...(input.detail?.trim() ? { detail: input.detail.trim() } : {}),
      ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
      createdAt: nowIso,
    };
    this.persistence.appendActivity(activity, nowIso);
    this.emit({ kind: "activity_added", workItemId: id });
    return this.persistence.get(id)!;
  }

  delete(id: string): boolean {
    if (!VALID_ID_RE.test(id)) return false;
    const removed = this.persistence.delete(id);
    if (removed) {
      this.emit({ kind: "deleted", workItemId: id });
    }
    return removed;
  }

  private require(id: string): WorkItem {
    const found = this.get(id);
    if (!found) {
      throw new WorkItemError({
        stage: "work_item.lookup",
        code: "ERR_WORK_ITEM_NOT_FOUND",
        reason: `Work item not found: ${id}`,
      });
    }
    return found;
  }
}

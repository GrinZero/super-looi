export type WorkItemState =
  | "todo"
  | "in_progress"
  | "waiting_cloud"
  | "needs_user"
  | "done"
  | "cancelled";

export type WorkItemFilter = "all" | "active" | "needs_user" | "done";

export interface WorkItemCriterion {
  id: string;
  text: string;
  done: boolean;
  evidence?: string;
}

export type WorkItemSessionKind =
  | "main_chat"
  | "agent_run"
  | "codex_cloud"
  | "agy_cloud"
  | "codex_local"
  | "schedule_rule";

export interface WorkItemSessionRef {
  kind: WorkItemSessionKind;
  id: string;
  label?: string;
  provider?: string;
  environmentId?: string;
  environmentName?: string;
  url?: string;
  linkedAt: string;
}

export type WorkItemActivityKind =
  | "created"
  | "state_changed"
  | "agent_action"
  | "cloud_turn"
  | "user_note"
  | "verification";

export interface WorkItemActivity {
  id: string;
  workItemId: string;
  kind: WorkItemActivityKind;
  summary: string;
  detail?: string;
  sessionRef?: Pick<WorkItemSessionRef, "kind" | "id" | "label">;
  createdAt: string;
}

export interface WorkItem {
  id: string;
  title: string;
  state: WorkItemState;
  acceptanceCriteria: WorkItemCriterion[];
  sessions: WorkItemSessionRef[];
  activities: WorkItemActivity[];
  summary?: string;
  nextAction?: string;
  blocker?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface WorkItemSummary {
  id: string;
  title: string;
  state: WorkItemState;
  criteriaDone: number;
  criteriaTotal: number;
  acceptanceCriteria: WorkItemCriterion[];
  sessions: WorkItemSessionRef[];
  latestActivitySummary?: string;
  summary?: string;
  nextAction?: string;
  blocker?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface CreateWorkItemInput {
  id?: string;
  title: string;
  state?: WorkItemState;
  acceptanceCriteria?: Array<string | { id?: string; text: string; done?: boolean; evidence?: string }>;
  sessions?: Array<Omit<WorkItemSessionRef, "linkedAt"> & { linkedAt?: string }>;
  summary?: string;
  nextAction?: string;
  blocker?: string;
  initialActivitySummary?: string;
}

export interface UpdateWorkItemInput {
  title?: string;
  state?: WorkItemState;
  acceptanceCriteria?: Array<string | { id?: string; text: string; done?: boolean; evidence?: string }>;
  summary?: string | null;
  nextAction?: string | null;
  blocker?: string | null;
  activitySummary?: string;
  activityDetail?: string;
  activityKind?: WorkItemActivityKind;
  stateReason?: string;
}

export interface AddWorkItemActivityInput {
  kind: WorkItemActivityKind;
  summary: string;
  detail?: string;
  sessionRef?: Pick<WorkItemSessionRef, "kind" | "id" | "label">;
}

export interface WorkItemRecord {
  id: string;
  title: string;
  state: WorkItemState;
  acceptanceCriteria: WorkItemCriterion[];
  sessions: WorkItemSessionRef[];
  summary?: string;
  nextAction?: string;
  blocker?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface WorkItemPersistence {
  listSummaries(filter?: WorkItemFilter): WorkItemSummary[];
  get(id: string): WorkItem | undefined;
  saveItem(record: WorkItemRecord, activitiesToAppend?: readonly WorkItemActivity[]): void;
  appendActivity(activity: WorkItemActivity, updatedAt: string): void;
  delete(id: string): boolean;
}

export interface WorkItemChangeEvent {
  kind: "created" | "updated" | "deleted" | "activity_added";
  workItemId: string;
}

export class WorkItemError extends Error {
  readonly stage: string;
  readonly code: string;

  constructor(options: { stage: string; code: string; reason: string }) {
    super(options.reason);
    this.name = "WorkItemError";
    this.stage = options.stage;
    this.code = options.code;
  }
}

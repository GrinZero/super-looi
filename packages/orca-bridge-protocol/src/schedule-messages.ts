export interface MobileScheduleFailure {
  readonly stage: string;
  readonly code?: string | number;
  readonly reason: string;
}

export interface MobileScheduleToolFailure {
  readonly callId: string;
  readonly toolName: string;
  readonly stage: string;
  readonly code?: string | number;
  readonly reason: string;
}

export type MobileScheduleTrigger =
  | { readonly kind: "once"; readonly runAt: string }
  | { readonly kind: "interval"; readonly everySeconds: number }
  | { readonly kind: "cron"; readonly expr: string };

export type MobileScheduleOrigin = "user" | "agent_inferred";
export type MobileScheduleExecutionPolicy = "check_only" | "authorized_action";
export type MobileSchedulePrecheckRuntime = "python3" | "sh";
export type MobileSchedulePrecheckOutcome = "matched" | "unmatched" | "error";

export interface MobileSchedulePrecheck {
  readonly kind: "script";
  readonly entry: string;
  readonly runtime?: MobileSchedulePrecheckRuntime;
  readonly timeoutSeconds?: number;
  readonly description?: string;
}

export interface MobileSchedulePrecheckRuntimeState {
  readonly lastCheckedAt?: string;
  readonly lastTriggeredAt?: string;
  readonly lastOutcome?: MobileSchedulePrecheckOutcome;
  readonly lastSummary?: string;
  readonly consecutiveUnmatched: number;
  readonly consecutiveErrors: number;
  readonly lastError?: MobileScheduleFailure;
}

export interface MobileSchedulePrecheckRunMeta {
  readonly outcome: MobileSchedulePrecheckOutcome;
  readonly entry: string;
  readonly runtime: MobileSchedulePrecheckRuntime;
  readonly durationMs: number;
  readonly summary?: string;
  readonly context?: unknown;
}

export interface MobileScheduleManifestError {
  readonly ruleId: string;
  readonly dirPath: string;
  readonly error: MobileScheduleFailure;
}

export type MobileScheduleRuleState =
  | "active"
  | "running"
  | "paused"
  | "completed"
  | "expired"
  | "cancelled"
  | "unconfirmed";

export type MobileScheduleRunTriggerReason =
  | "scheduled"
  | "misfire_catchup"
  | "manual_now";

export type MobileScheduleRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "awaiting_user"
  | "result_unconfirmed"
  | "missed"
  | "skipped"
  | "precheck_unmatched";

export type MobileScheduleReportSource = "schedule_report" | "fallback_answer";
export type MobileScheduleImportance = "silent" | "notify";

export interface MobileScheduleChain {
  readonly rootRuleId: string;
  readonly followUpCount: number;
  readonly maxFollowUps: number;
}

export interface MobileScheduleRule {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly origin: MobileScheduleOrigin;
  readonly dedupeKey?: string;
  readonly trigger: MobileScheduleTrigger;
  readonly executionPolicy: MobileScheduleExecutionPolicy;
  readonly enabled: boolean;
  readonly state: MobileScheduleRuleState;
  readonly activeRunId?: string;
  readonly nextRunAt: string | null;
  readonly lastRunAt?: string;
  readonly lastRunId?: string;
  readonly sourceSessionId?: string;
  readonly sourceTaskId?: string;
  readonly chain: MobileScheduleChain;
  readonly misfireGraceSeconds: number;
  readonly expiresAt?: string;
  readonly precheck?: MobileSchedulePrecheck;
  readonly stopOnMatch?: boolean;
  readonly precheckState?: MobileSchedulePrecheckRuntimeState;
  readonly definitionHash?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MobileScheduleRunRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly ruleTitle: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly triggerReason: MobileScheduleRunTriggerReason;
  readonly scheduledFor: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly status: MobileScheduleRunStatus;
  readonly sideEffectDispatched: boolean;
  readonly reportSource?: MobileScheduleReportSource;
  readonly importance?: MobileScheduleImportance;
  readonly summary?: string;
  readonly error?: MobileScheduleFailure;
  readonly toolFailures?: readonly MobileScheduleToolFailure[];
  readonly followUpRuleId?: string;
  readonly precheck?: MobileSchedulePrecheckRunMeta;
}

export interface MobileQuietHoursWindow {
  readonly id: string;
  readonly label?: string;
  readonly startMinute: number;
  readonly endMinute: number;
  readonly daysOfWeek?: readonly number[];
  readonly enabled: boolean;
}

export interface MobileScheduleSettings {
  readonly autoFollowUpEnabled: boolean;
  readonly maxActiveInferredRules: number;
  readonly quietHoursEnabled: boolean;
  readonly quietHours: readonly MobileQuietHoursWindow[];
}

export interface MobileSchedulesOverviewStats {
  readonly total: number;
  readonly active: number;
  readonly running: number;
  readonly isQuietNow: boolean;
}

export interface MobileSchedulesSnapshot {
  readonly rules: readonly MobileScheduleRule[];
  readonly recentRuns: readonly MobileScheduleRunRecord[];
  readonly settings: MobileScheduleSettings;
  readonly isQuietNow: boolean;
  readonly loadErrors: readonly MobileScheduleManifestError[];
  readonly schedulesDir?: string;
  readonly updatedAt: number;
}

export interface MobileScheduleRunsListResult {
  readonly ruleId?: string;
  readonly runs: readonly MobileScheduleRunRecord[];
}

export interface MobileScheduleCreateInput {
  readonly id?: string;
  readonly title: string;
  readonly prompt: string;
  readonly trigger: MobileScheduleTrigger;
  readonly executionPolicy?: MobileScheduleExecutionPolicy;
  readonly enabled?: boolean;
  readonly dedupeKey?: string;
  readonly misfireGraceSeconds?: number;
  readonly maxFollowUps?: number;
  readonly expiresAt?: string;
  readonly precheck?: MobileSchedulePrecheck;
  readonly precheckScript?: string;
  readonly stopOnMatch?: boolean;
}

export interface MobileScheduleCreateResult {
  readonly rule: MobileScheduleRule;
  readonly merged: boolean;
  readonly workspaceRuleDir?: string;
}

export interface MobileScheduleUpdatePatch {
  readonly title?: string;
  readonly prompt?: string;
  readonly trigger?: MobileScheduleTrigger;
  readonly executionPolicy?: MobileScheduleExecutionPolicy;
  readonly enabled?: boolean;
  readonly dedupeKey?: string | null;
  readonly misfireGraceSeconds?: number;
  readonly maxFollowUps?: number;
  readonly expiresAt?: string | null;
  readonly precheck?: MobileSchedulePrecheck | null;
  readonly precheckScript?: string;
  readonly stopOnMatch?: boolean;
}

export interface MobileScheduleUpdateResult {
  readonly rule: MobileScheduleRule;
}

export interface MobileScheduleSetEnabledResult {
  readonly rule: MobileScheduleRule;
}

export interface MobileScheduleRunNowResult {
  readonly run: MobileScheduleRunRecord;
}

export interface MobileScheduleDeleteResult {
  readonly ruleId: string;
  readonly deleted: boolean;
}

export interface MobileScheduleSyncResult {
  readonly synced: number;
  readonly removed: number;
  readonly errors: readonly MobileScheduleManifestError[];
}

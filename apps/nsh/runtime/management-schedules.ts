import path from "node:path";
import type {
  MobileScheduleCreateInput,
  MobileScheduleCreateResult,
  MobileScheduleDeleteResult,
  MobileScheduleFailure,
  MobileScheduleManifestError,
  MobileScheduleRule,
  MobileScheduleRunNowResult,
  MobileScheduleRunRecord,
  MobileScheduleRunsListResult,
  MobileScheduleSetEnabledResult,
  MobileScheduleSettings,
  MobileSchedulesOverviewStats,
  MobileSchedulesSnapshot,
  MobileScheduleSyncResult,
  MobileScheduleUpdatePatch,
  MobileScheduleUpdateResult,
} from "@super-looi/orca-bridge-protocol";
import type {
  CreateScheduleRuleInput,
  ScheduleManifestError,
  ScheduleRule,
  ScheduleRunRecord,
  ScheduleSettings,
  UpdateScheduleRuleInput,
} from "@super-looi/runtime/schedule";
import { PluginKernelError } from "./plugins/errors.js";

export interface ManagementScheduleActivityEvent {
  readonly kind: string;
  readonly ruleId?: string;
  readonly runId?: string;
}

export interface ManagementScheduleSource {
  readonly schedulesDir?: string;
  snapshotSync(): {
    rules: ReadonlyArray<Partial<ScheduleRule> & { readonly activeRunId?: string }>;
    recentRuns?: readonly ScheduleRunRecord[];
    settings?: ScheduleSettings;
    isQuietNow?: boolean;
    loadErrors?: readonly ScheduleManifestError[];
    schedulesDir?: string;
  };
  listRuns?(ruleId?: string, limit?: number): ScheduleRunRecord[];
  createRule?(input: CreateScheduleRuleInput): { rule: ScheduleRule; merged: boolean };
  updateRule?(id: string, patch: UpdateScheduleRuleInput): ScheduleRule;
  setRuleEnabled?(id: string, enabled: boolean): ScheduleRule;
  deleteRule?(id: string): Promise<boolean>;
  runRuleNow?(id: string): Promise<ScheduleRunRecord>;
  syncFromDisk?(): {
    synced: number;
    removed: number;
    errors: ScheduleManifestError[];
  };
  subscribeActivity?(listener: (event: ManagementScheduleActivityEvent) => void): () => void;
}

const DEFAULT_SETTINGS: MobileScheduleSettings = {
  autoFollowUpEnabled: true,
  maxActiveInferredRules: 8,
  quietHoursEnabled: false,
  quietHours: [],
};

function redactFailure(
  failure: { stage?: string; code?: string | number; reason?: string },
  redact: (s: string) => string,
  fallbackStage: string,
): MobileScheduleFailure {
  return {
    stage: failure.stage || fallbackStage,
    ...(failure.code !== undefined ? { code: failure.code } : {}),
    reason: redact(String(failure.reason ?? "")).slice(0, 2000),
  };
}

export function sanitizeScheduleRule(
  rule: ScheduleRule,
  redact: (s: string) => string,
): MobileScheduleRule {
  return {
    id: rule.id,
    title: redact(rule.title).slice(0, 300),
    prompt: redact(rule.prompt).slice(0, 32_768),
    origin: rule.origin,
    ...(rule.dedupeKey ? { dedupeKey: rule.dedupeKey } : {}),
    trigger: rule.trigger,
    executionPolicy: rule.executionPolicy,
    enabled: rule.enabled,
    state: rule.state,
    ...(rule.activeRunId ? { activeRunId: rule.activeRunId } : {}),
    nextRunAt: rule.nextRunAt,
    ...(rule.lastRunAt ? { lastRunAt: rule.lastRunAt } : {}),
    ...(rule.lastRunId ? { lastRunId: rule.lastRunId } : {}),
    ...(rule.sourceSessionId ? { sourceSessionId: rule.sourceSessionId } : {}),
    ...(rule.sourceTaskId ? { sourceTaskId: rule.sourceTaskId } : {}),
    chain: rule.chain,
    misfireGraceSeconds: rule.misfireGraceSeconds,
    ...(rule.expiresAt ? { expiresAt: rule.expiresAt } : {}),
    ...(rule.precheck
      ? {
          precheck: {
            kind: rule.precheck.kind,
            entry: rule.precheck.entry,
            ...(rule.precheck.runtime ? { runtime: rule.precheck.runtime } : {}),
            ...(rule.precheck.timeoutSeconds !== undefined ? { timeoutSeconds: rule.precheck.timeoutSeconds } : {}),
            ...(rule.precheck.description ? { description: redact(rule.precheck.description).slice(0, 512) } : {}),
          },
        }
      : {}),
    ...(rule.stopOnMatch ? { stopOnMatch: true } : {}),
    ...(rule.precheckState
      ? {
          precheckState: {
            ...(rule.precheckState.lastCheckedAt ? { lastCheckedAt: rule.precheckState.lastCheckedAt } : {}),
            ...(rule.precheckState.lastTriggeredAt ? { lastTriggeredAt: rule.precheckState.lastTriggeredAt } : {}),
            ...(rule.precheckState.lastOutcome ? { lastOutcome: rule.precheckState.lastOutcome } : {}),
            ...(rule.precheckState.lastSummary
              ? { lastSummary: redact(rule.precheckState.lastSummary).slice(0, 1000) }
              : {}),
            consecutiveUnmatched: rule.precheckState.consecutiveUnmatched,
            consecutiveErrors: rule.precheckState.consecutiveErrors,
            ...(rule.precheckState.lastError
              ? { lastError: redactFailure(rule.precheckState.lastError, redact, "schedule.precheck") }
              : {}),
          },
        }
      : {}),
    ...(rule.definitionHash ? { definitionHash: rule.definitionHash } : {}),
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

export function sanitizeScheduleRun(
  run: ScheduleRunRecord,
  redact: (s: string) => string,
): MobileScheduleRunRecord {
  return {
    id: run.id,
    ruleId: run.ruleId,
    ruleTitle: redact(run.ruleTitle).slice(0, 300),
    ...(run.taskId ? { taskId: run.taskId } : {}),
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    triggerReason: run.triggerReason,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    status: run.status,
    sideEffectDispatched: run.sideEffectDispatched,
    ...(run.reportSource ? { reportSource: run.reportSource } : {}),
    ...(run.importance ? { importance: run.importance } : {}),
    ...(run.summary ? { summary: redact(run.summary).slice(0, 2000) } : {}),
    ...(run.error ? { error: redactFailure(run.error, redact, "schedule.run") } : {}),
    ...(run.toolFailures && run.toolFailures.length > 0
      ? {
          toolFailures: run.toolFailures.map((tf) => ({
            callId: tf.callId,
            toolName: tf.toolName,
            stage: tf.stage,
            ...(tf.code !== undefined ? { code: tf.code } : {}),
            reason: redact(tf.reason).slice(0, 1000),
          })),
        }
      : {}),
    ...(run.followUpRuleId ? { followUpRuleId: run.followUpRuleId } : {}),
    ...(run.precheck
      ? {
          precheck: {
            outcome: run.precheck.outcome,
            entry: run.precheck.entry,
            runtime: run.precheck.runtime,
            durationMs: run.precheck.durationMs,
            ...(run.precheck.summary ? { summary: redact(run.precheck.summary).slice(0, 1000) } : {}),
          },
        }
      : {}),
  };
}

function sanitizeManifestErrors(
  errors: readonly ScheduleManifestError[] | undefined,
  redact: (s: string) => string,
): readonly MobileScheduleManifestError[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((item) => ({
    ruleId: item.ruleId,
    dirPath: item.dirPath,
    error: redactFailure(item.error, redact, "schedule.manifest.parse"),
  }));
}

export function wrapScheduleError(
  error: unknown,
  fallbackStage: string,
  fallbackCode: string,
  redact: (s: string) => string,
): PluginKernelError {
  if (error instanceof PluginKernelError) return error;
  const obj = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const stage = typeof obj?.stage === "string" && obj.stage ? obj.stage : fallbackStage;
  const rawCode = obj?.code;
  const code =
    typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : fallbackCode;
  const rawReason =
    typeof obj?.reason === "string" && obj.reason
      ? obj.reason
      : error instanceof Error
        ? error.message
        : String(error);
  return new PluginKernelError({
    stage,
    code,
    reason: redact(rawReason),
  });
}

export function buildSchedulesOverviewStats(schedule: ManagementScheduleSource): MobileSchedulesOverviewStats {
  const snap = schedule.snapshotSync();
  let active = 0;
  let running = 0;
  for (const r of snap.rules) {
    if (r.state === "running" || (typeof r.activeRunId === "string" && r.activeRunId)) {
      running += 1;
      active += 1;
    } else if (r.state === "active" && r.enabled !== false) {
      active += 1;
    }
  }
  return {
    total: snap.rules.length,
    active,
    running,
    isQuietNow: Boolean(snap.isQuietNow),
  };
}

export function buildSchedulesSnapshot(
  schedule: ManagementScheduleSource,
  redact: (s: string) => string,
): MobileSchedulesSnapshot {
  const snap = schedule.snapshotSync();
  const rules = snap.rules
    .filter((r): r is ScheduleRule => typeof r.id === "string" && typeof r.title === "string")
    .map((r) => sanitizeScheduleRule(r, redact));
  const recentRuns = (snap.recentRuns ?? []).map((run) => sanitizeScheduleRun(run, redact));
  const settings = snap.settings ?? DEFAULT_SETTINGS;
  const schedulesDir = snap.schedulesDir ?? schedule.schedulesDir;
  return {
    rules,
    recentRuns,
    settings,
    isQuietNow: Boolean(snap.isQuietNow),
    loadErrors: sanitizeManifestErrors(snap.loadErrors, redact),
    ...(schedulesDir ? { schedulesDir } : {}),
    updatedAt: Date.now(),
  };
}

export function listScheduleRunsFromSource(
  schedule: ManagementScheduleSource,
  redact: (s: string) => string,
  options: { readonly ruleId?: string; readonly limit?: number } = {},
): MobileScheduleRunsListResult {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 40)));
  if (schedule.listRuns) {
    const runs = schedule.listRuns(options.ruleId, limit).map((run) => sanitizeScheduleRun(run, redact));
    return { ...(options.ruleId ? { ruleId: options.ruleId } : {}), runs };
  }
  const snap = schedule.snapshotSync();
  const filtered = (snap.recentRuns ?? [])
    .filter((run) => !options.ruleId || run.ruleId === options.ruleId)
    .slice(0, limit)
    .map((run) => sanitizeScheduleRun(run, redact));
  return { ...(options.ruleId ? { ruleId: options.ruleId } : {}), runs: filtered };
}

export function createScheduleRuleFromSource(
  schedule: ManagementScheduleSource,
  input: MobileScheduleCreateInput,
  redact: (s: string) => string,
): MobileScheduleCreateResult {
  if (!schedule.createRule) {
    throw new PluginKernelError({
      stage: "management.schedules.create",
      code: "ERR_SCHEDULES_UNAVAILABLE",
      reason: "Schedule runtime does not support createRule",
    });
  }
  try {
    const createInput: CreateScheduleRuleInput = {
      ...(input.id ? { id: input.id } : {}),
      title: input.title,
      prompt: input.prompt,
      origin: "user",
      trigger: input.trigger,
      ...(input.executionPolicy ? { executionPolicy: input.executionPolicy } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.misfireGraceSeconds !== undefined ? { misfireGraceSeconds: input.misfireGraceSeconds } : {}),
      ...(input.maxFollowUps !== undefined ? { maxFollowUps: input.maxFollowUps } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.precheck ? { precheck: input.precheck } : {}),
      ...(input.precheckScript !== undefined ? { precheckScript: input.precheckScript } : {}),
      ...(input.stopOnMatch !== undefined ? { stopOnMatch: input.stopOnMatch } : {}),
    };
    const { rule, merged } = schedule.createRule(createInput);
    const schedulesDir = schedule.schedulesDir ?? schedule.snapshotSync().schedulesDir;
    return {
      rule: sanitizeScheduleRule(rule, redact),
      merged,
      ...(schedulesDir ? { workspaceRuleDir: path.posix.join("schedules", rule.id) } : {}),
    };
  } catch (error) {
    throw wrapScheduleError(error, "management.schedules.create", "ERR_SCHEDULE_CREATE_FAILED", redact);
  }
}

export function updateScheduleRuleFromSource(
  schedule: ManagementScheduleSource,
  ruleId: string,
  patch: MobileScheduleUpdatePatch,
  redact: (s: string) => string,
): MobileScheduleUpdateResult {
  if (!schedule.updateRule) {
    throw new PluginKernelError({
      stage: "management.schedules.update",
      code: "ERR_SCHEDULES_UNAVAILABLE",
      reason: "Schedule runtime does not support updateRule",
    });
  }
  try {
    const rule = schedule.updateRule(ruleId, patch as UpdateScheduleRuleInput);
    return { rule: sanitizeScheduleRule(rule, redact) };
  } catch (error) {
    throw wrapScheduleError(error, "management.schedules.update", "ERR_SCHEDULE_UPDATE_FAILED", redact);
  }
}

export function setScheduleRuleEnabledFromSource(
  schedule: ManagementScheduleSource,
  ruleId: string,
  enabled: boolean,
  redact: (s: string) => string,
): MobileScheduleSetEnabledResult {
  if (!schedule.setRuleEnabled) {
    throw new PluginKernelError({
      stage: "management.schedules.setEnabled",
      code: "ERR_SCHEDULES_UNAVAILABLE",
      reason: "Schedule runtime does not support setRuleEnabled",
    });
  }
  try {
    const rule = schedule.setRuleEnabled(ruleId, enabled);
    return { rule: sanitizeScheduleRule(rule, redact) };
  } catch (error) {
    throw wrapScheduleError(error, "management.schedules.setEnabled", "ERR_SCHEDULE_TOGGLE_FAILED", redact);
  }
}

export async function runScheduleRuleNowFromSource(
  schedule: ManagementScheduleSource,
  ruleId: string,
  redact: (s: string) => string,
): Promise<MobileScheduleRunNowResult> {
  if (!schedule.runRuleNow) {
    throw new PluginKernelError({
      stage: "management.schedules.runNow",
      code: "ERR_SCHEDULES_UNAVAILABLE",
      reason: "Schedule runtime does not support runRuleNow",
    });
  }
  try {
    const run = await schedule.runRuleNow(ruleId);
    return { run: sanitizeScheduleRun(run, redact) };
  } catch (error) {
    throw wrapScheduleError(error, "management.schedules.runNow", "ERR_SCHEDULE_RUN_FAILED", redact);
  }
}

export async function deleteScheduleRuleFromSource(
  schedule: ManagementScheduleSource,
  ruleId: string,
  redact: (s: string) => string,
): Promise<MobileScheduleDeleteResult> {
  if (!schedule.deleteRule) {
    throw new PluginKernelError({
      stage: "management.schedules.delete",
      code: "ERR_SCHEDULES_UNAVAILABLE",
      reason: "Schedule runtime does not support deleteRule",
    });
  }
  try {
    const deleted = await schedule.deleteRule(ruleId);
    return { ruleId, deleted };
  } catch (error) {
    throw wrapScheduleError(error, "management.schedules.delete", "ERR_SCHEDULE_DELETE_FAILED", redact);
  }
}

export function syncSchedulesFromSource(
  schedule: ManagementScheduleSource,
  redact: (s: string) => string,
): MobileScheduleSyncResult {
  if (!schedule.syncFromDisk) {
    throw new PluginKernelError({
      stage: "management.schedules.sync",
      code: "ERR_SCHEDULES_UNAVAILABLE",
      reason: "Schedule runtime does not support syncFromDisk",
    });
  }
  try {
    const result = schedule.syncFromDisk();
    return {
      synced: result.synced,
      removed: result.removed,
      errors: sanitizeManifestErrors(result.errors, redact),
    };
  } catch (error) {
    throw wrapScheduleError(error, "management.schedules.sync", "ERR_SCHEDULE_SYNC_FAILED", redact);
  }
}

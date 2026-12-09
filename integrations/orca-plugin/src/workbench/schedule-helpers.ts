import type {
  MobileQuietHoursWindow,
  MobileScheduleCreateInput,
  MobileScheduleExecutionPolicy,
  MobileScheduleRule,
  MobileScheduleRunRecord,
  MobileScheduleRunStatus,
  MobileScheduleRunTriggerReason,
  MobileScheduleTrigger,
  MobileScheduleUpdatePatch,
} from "../generated/protocol.js";

export type ScheduleViewMode = "rules" | "runs";
export type ScheduleRuleFilterId = "all" | "active" | "paused" | "other";
export type ScheduleRunFilterId = "all" | "succeeded" | "failed" | "other";

export interface ScheduleFormDraft {
  readonly mode: "create" | "edit";
  readonly editingRuleId?: string;
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly triggerKind: "interval" | "cron" | "once";
  readonly intervalMinutes: string;
  readonly cronExpr: string;
  readonly onceRunAt: string;
  readonly executionPolicy: MobileScheduleExecutionPolicy;
  readonly enabled: boolean;
  readonly stopOnMatch: boolean;
  readonly precheckEnabled: boolean;
  readonly precheckEntry: string;
  readonly precheckRuntime: "python3" | "sh";
  readonly precheckTimeout: string;
  readonly precheckDescription: string;
  readonly precheckScript: string;
}

function formatLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function createEmptyScheduleFormDraft(): ScheduleFormDraft {
  const defaultOnce = formatLocalDateTimeInput(Date.now() + 30 * 60_000);
  return {
    mode: "create",
    id: "",
    title: "",
    prompt: "",
    triggerKind: "interval",
    intervalMinutes: "15",
    cronExpr: "0 9 * * *",
    onceRunAt: defaultOnce,
    executionPolicy: "check_only",
    enabled: true,
    stopOnMatch: false,
    precheckEnabled: false,
    precheckEntry: "precheck.py",
    precheckRuntime: "python3",
    precheckTimeout: "30",
    precheckDescription: "",
    precheckScript: "",
  };
}

export function createEditScheduleFormDraft(rule: MobileScheduleRule, precheckScript = ""): ScheduleFormDraft {
  const base = createEmptyScheduleFormDraft();
  const triggerKind = rule.trigger.kind;
  return {
    ...base,
    mode: "edit",
    editingRuleId: rule.id,
    id: rule.id,
    title: rule.title,
    prompt: rule.prompt,
    triggerKind,
    intervalMinutes:
      rule.trigger.kind === "interval" ? String(Math.max(1, Math.round(rule.trigger.everySeconds / 60))) : base.intervalMinutes,
    cronExpr: rule.trigger.kind === "cron" ? rule.trigger.expr : base.cronExpr,
    onceRunAt:
      rule.trigger.kind === "once"
        ? (Number.isFinite(Date.parse(rule.trigger.runAt))
            ? formatLocalDateTimeInput(Date.parse(rule.trigger.runAt))
            : rule.trigger.runAt)
        : base.onceRunAt,
    executionPolicy: rule.executionPolicy,
    enabled: rule.enabled,
    stopOnMatch: Boolean(rule.stopOnMatch),
    precheckEnabled: Boolean(rule.precheck),
    precheckEntry: rule.precheck?.entry ?? base.precheckEntry,
    precheckRuntime: rule.precheck?.runtime ?? base.precheckRuntime,
    precheckTimeout: String(rule.precheck?.timeoutSeconds ?? 30),
    precheckDescription: rule.precheck?.description ?? "",
    precheckScript,
  };
}

export function buildTriggerFromDraft(draft: ScheduleFormDraft): MobileScheduleTrigger {
  if (draft.triggerKind === "interval") {
    const mins = Number(draft.intervalMinutes);
    if (!Number.isFinite(mins) || mins < 1) {
      throw new Error("间隔分钟数必须为 >= 1 的数字");
    }
    return { kind: "interval", everySeconds: Math.round(mins * 60) };
  }
  if (draft.triggerKind === "cron") {
    const expr = draft.cronExpr.trim();
    if (!expr) throw new Error("请输入 Cron 表达式（例如 0 9 * * *）");
    return { kind: "cron", expr };
  }
  const raw = draft.onceRunAt.trim();
  const ms = Date.parse(raw);
  if (!raw || !Number.isFinite(ms)) {
    throw new Error("请输入有效的单次触发时间（ISO 或 YYYY-MM-DD HH:mm）");
  }
  return { kind: "once", runAt: new Date(ms).toISOString() };
}

export function buildCreateInputFromDraft(draft: ScheduleFormDraft): MobileScheduleCreateInput {
  const title = draft.title.trim();
  const prompt = draft.prompt.trim();
  if (!title) throw new Error("请填写自动化规则标题");
  if (!prompt) throw new Error("请填写规则执行指令 (Prompt)");
  const trigger = buildTriggerFromDraft(draft);
  const precheck = draft.precheckEnabled
    ? {
        kind: "script" as const,
        entry: draft.precheckEntry.trim() || "precheck.py",
        runtime: draft.precheckRuntime,
        timeoutSeconds: Math.max(1, Math.min(60, Math.round(Number(draft.precheckTimeout) || 30))),
        ...(draft.precheckDescription.trim() ? { description: draft.precheckDescription.trim() } : {}),
      }
    : undefined;
  return {
    ...(draft.id.trim() ? { id: draft.id.trim() } : {}),
    title,
    prompt,
    trigger,
    executionPolicy: draft.executionPolicy,
    enabled: draft.enabled,
    stopOnMatch: draft.stopOnMatch,
    ...(precheck ? { precheck } : {}),
    ...(precheck && draft.precheckScript.trim() ? { precheckScript: draft.precheckScript } : {}),
  };
}

export function buildUpdatePatchFromDraft(draft: ScheduleFormDraft): MobileScheduleUpdatePatch {
  const title = draft.title.trim();
  const prompt = draft.prompt.trim();
  if (!title) throw new Error("请填写自动化规则标题");
  if (!prompt) throw new Error("请填写规则执行指令 (Prompt)");
  const trigger = buildTriggerFromDraft(draft);
  const precheck = draft.precheckEnabled
    ? {
        kind: "script" as const,
        entry: draft.precheckEntry.trim() || "precheck.py",
        runtime: draft.precheckRuntime,
        timeoutSeconds: Math.max(1, Math.min(60, Math.round(Number(draft.precheckTimeout) || 30))),
        ...(draft.precheckDescription.trim() ? { description: draft.precheckDescription.trim() } : {}),
      }
    : null;
  return {
    title,
    prompt,
    trigger,
    executionPolicy: draft.executionPolicy,
    enabled: draft.enabled,
    stopOnMatch: draft.stopOnMatch,
    precheck,
    ...(precheck && draft.precheckScript.trim() ? { precheckScript: draft.precheckScript } : {}),
  };
}

export function formatRuleState(rule: Pick<MobileScheduleRule, "state" | "enabled">): {
  label: string;
  tone: "accent" | "success" | "danger" | "warning" | "neutral";
  live: boolean;
} {
  switch (rule.state) {
    case "running":
      return { label: "运行中", tone: "accent", live: true };
    case "active":
      return rule.enabled
        ? { label: "已启用", tone: "success", live: false }
        : { label: "已暂停", tone: "neutral", live: false };
    case "paused":
      return { label: "已暂停", tone: "neutral", live: false };
    case "completed":
      return { label: "已完成", tone: "success", live: false };
    case "expired":
      return { label: "已过期", tone: "warning", live: false };
    case "cancelled":
      return { label: "已取消", tone: "warning", live: false };
    case "unconfirmed":
      return { label: "待确认", tone: "warning", live: false };
  }
}

export function formatRunStatus(status: MobileScheduleRunStatus): {
  label: string;
  tone: "accent" | "success" | "danger" | "warning" | "neutral";
} {
  switch (status) {
    case "running":
      return { label: "运行中", tone: "accent" };
    case "succeeded":
      return { label: "成功", tone: "success" };
    case "failed":
      return { label: "失败", tone: "danger" };
    case "awaiting_user":
      return { label: "待用户交互", tone: "warning" };
    case "result_unconfirmed":
      return { label: "结果待确认", tone: "warning" };
    case "missed":
      return { label: "已错过", tone: "warning" };
    case "skipped":
      return { label: "已跳过", tone: "neutral" };
    case "precheck_unmatched":
      return { label: "预检未命中", tone: "neutral" };
  }
}

export function formatRunReason(reason: MobileScheduleRunTriggerReason): string {
  switch (reason) {
    case "scheduled":
      return "定时触发";
    case "misfire_catchup":
      return "补跑触发";
    case "manual_now":
      return "手动触发";
  }
}

export function formatScheduleTrigger(trigger: MobileScheduleTrigger): string {
  if (trigger.kind === "once") {
    const ms = Date.parse(trigger.runAt);
    return `单次 · ${Number.isFinite(ms) ? new Date(ms).toLocaleString() : trigger.runAt}`;
  }
  if (trigger.kind === "interval") {
    if (trigger.everySeconds >= 3600 && trigger.everySeconds % 3600 === 0) {
      return `每 ${trigger.everySeconds / 3600} 小时`;
    }
    if (trigger.everySeconds >= 60 && trigger.everySeconds % 60 === 0) {
      return `每 ${trigger.everySeconds / 60} 分钟`;
    }
    return `每 ${trigger.everySeconds} 秒`;
  }
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(trigger.expr.trim());
  if (daily) {
    const mm = String(Number(daily[1])).padStart(2, "0");
    const hh = String(Number(daily[2])).padStart(2, "0");
    return `每日 ${hh}:${mm}`;
  }
  return `Cron · ${trigger.expr}`;
}

export function formatExecutionPolicy(policy: MobileScheduleExecutionPolicy): string {
  return policy === "authorized_action" ? "授权动作 (authorized_action)" : "只读检查 (check_only)";
}

export function formatQuietWindow(win: MobileQuietHoursWindow): string {
  const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const range = win.endMinute < win.startMinute ? `${fmt(win.startMinute)} ~ 次日 ${fmt(win.endMinute)}` : `${fmt(win.startMinute)} ~ ${fmt(win.endMinute)}`;
  return win.label ? `${win.label} (${range})` : range;
}

export function formatDurationMs(startedAt: string, finishedAt?: string): string {
  const s = Date.parse(startedAt);
  const f = finishedAt ? Date.parse(finishedAt) : NaN;
  if (!Number.isFinite(s) || !Number.isFinite(f) || f < s) return "—";
  const ms = f - s;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function filterScheduleRules(
  rules: readonly MobileScheduleRule[],
  filter: ScheduleRuleFilterId,
  query = "",
): readonly MobileScheduleRule[] {
  const q = query.trim().toLowerCase();
  return rules.filter((rule) => {
    if (filter === "active" && !(rule.state === "running" || (rule.state === "active" && rule.enabled))) {
      return false;
    }
    if (filter === "paused" && !(rule.state === "paused" || (rule.state === "active" && !rule.enabled))) {
      return false;
    }
    if (filter === "other" && (rule.state === "active" || rule.state === "paused" || rule.state === "running")) {
      return false;
    }
    if (!q) return true;
    const hay = `${rule.id} ${rule.title} ${rule.prompt} ${formatScheduleTrigger(rule.trigger)}`.toLowerCase();
    return hay.includes(q);
  });
}

export function filterScheduleRuns(
  runs: readonly MobileScheduleRunRecord[],
  filter: ScheduleRunFilterId,
  query = "",
): readonly MobileScheduleRunRecord[] {
  const q = query.trim().toLowerCase();
  return runs.filter((run) => {
    if (filter === "succeeded" && run.status !== "succeeded") return false;
    if (filter === "failed" && run.status !== "failed") return false;
    if (filter === "other" && (run.status === "succeeded" || run.status === "failed")) return false;
    if (!q) return true;
    const hay = `${run.id} ${run.ruleId} ${run.ruleTitle} ${run.summary ?? ""} ${run.error?.reason ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
}

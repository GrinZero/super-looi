import type {
  QuietHoursWindow,
  ScheduleFailure,
  ScheduleRule,
  ScheduleRunRecord,
  ScheduleTrigger,
} from "../../generated/looi-ui-shared.js";
import { formatDate, t, translateMessage } from "../../i18n";

export type TriggerKindOption = "once" | "interval" | "daily" | "cron";

export const DAY_KEYS = [
  "daySun",
  "dayMon",
  "dayTue",
  "dayWed",
  "dayThu",
  "dayFri",
  "daySat",
] as const;

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatMinuteClock(totalMinutes: number): string {
  const clamped = ((Math.trunc(totalMinutes) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

export function parseMinuteClock(raw: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  return hour * 60 + minute;
}

export function formatLocalDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function parseLocalDateTimeInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] ? Number(match[6]) : 0;
    const date = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day &&
      date.getHours() === hour &&
      date.getMinutes() === minute
    ) {
      return date.toISOString();
    }
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function formatTriggerSummary(trigger: ScheduleTrigger): string {
  if (trigger.kind === "once") {
    return t("scheduleTriggerOnce", { time: formatDate(trigger.runAt) });
  }
  if (trigger.kind === "interval") {
    if (trigger.everySeconds >= 60 && trigger.everySeconds % 60 === 0) {
      return t("scheduleTriggerIntervalMin", { minutes: trigger.everySeconds / 60 });
    }
    return t("scheduleTriggerIntervalSec", { seconds: trigger.everySeconds });
  }
  const dailyMatch = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(trigger.expr.trim());
  if (dailyMatch) {
    const min = Number(dailyMatch[1]);
    const hour = Number(dailyMatch[2]);
    if (min >= 0 && min <= 59 && hour >= 0 && hour <= 23) {
      return t("scheduleTriggerDaily", { time: formatMinuteClock(hour * 60 + min) });
    }
  }
  return t("scheduleTriggerCron", { expr: trigger.expr });
}

export function formatFailureLine(err: ScheduleFailure): string {
  const codePart = err.code !== undefined ? ` code=${String(err.code)}` : "";
  if (err.stage.startsWith("schedule.precheck")) {
    return `[stage=${err.stage}${codePart}] ${t("schedulePrecheckErrorUserText")}`;
  }
  return `[stage=${err.stage}${codePart}] ${err.reason}`;
}

export function extractInlineError(err: unknown): string {
  if (err && typeof err === "object") {
    const info = err as { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown };
    const stage = typeof info.stage === "string" && info.stage ? info.stage : undefined;
    const code =
      typeof info.code === "string" || typeof info.code === "number"
        ? ` code=${String(info.code)}`
        : "";
    const rawReason =
      typeof info.reason === "string" && info.reason
        ? info.reason
        : err instanceof Error
          ? err.message
          : String(err);
    const reason = translateMessage(rawReason);
    if (stage) return `[stage=${stage}${code}] ${reason}`;
    if (code) return `[${code.trim()}] ${reason}`;
    return reason;
  }
  return translateMessage(err instanceof Error ? err.message : String(err));
}

export function ruleStatusDotClass(rule: ScheduleRule): string {
  if (rule.state === "running") return "w-2 h-2 rounded-full bg-verified";
  if (rule.state === "active" && rule.enabled) return "w-2 h-2 rounded-full bg-verified";
  if (rule.state === "unconfirmed" || rule.state === "expired") {
    return "w-2 h-2 rounded-full bg-warning";
  }
  return "w-2 h-2 rounded-full bg-subtle-text";
}

export function ruleStatusLabel(rule: ScheduleRule): string {
  switch (rule.state) {
    case "running":
      return t("scheduleStateRunning");
    case "active":
      return rule.enabled ? t("scheduleStateActive") : t("scheduleStatePaused");
    case "paused":
      return t("scheduleStatePaused");
    case "completed":
      return t("scheduleStateCompleted");
    case "expired":
      return t("scheduleStateExpired");
    case "cancelled":
      return t("scheduleStateCancelled");
    case "unconfirmed":
      return t("scheduleStateUnconfirmed");
  }
}

export function canToggleRuleEnabled(rule: ScheduleRule): boolean {
  return rule.state === "active" || rule.state === "paused";
}

export function runStatusDotClass(status: ScheduleRunRecord["status"]): string {
  if (status === "succeeded" || status === "running") return "w-2 h-2 rounded-full bg-verified";
  if (status === "failed") return "w-2 h-2 rounded-full bg-destructive";
  if (status === "result_unconfirmed" || status === "awaiting_user" || status === "missed") {
    return "w-2 h-2 rounded-full bg-warning";
  }
  return "w-2 h-2 rounded-full bg-subtle-text";
}

export function runStatusLabel(status: ScheduleRunRecord["status"]): string {
  switch (status) {
    case "running":
      return t("scheduleRunRunning");
    case "succeeded":
      return t("scheduleRunSucceeded");
    case "failed":
      return t("scheduleRunFailed");
    case "awaiting_user":
      return t("scheduleRunAwaitingUser");
    case "result_unconfirmed":
      return t("scheduleRunUnconfirmed");
    case "missed":
      return t("scheduleRunMissed");
    case "skipped":
      return t("scheduleRunSkipped");
    case "precheck_unmatched":
      return t("scheduleRunPrecheckUnmatched");
  }
}

export function runReasonLabel(reason: ScheduleRunRecord["triggerReason"]): string {
  switch (reason) {
    case "scheduled":
      return t("scheduleReasonScheduled");
    case "misfire_catchup":
      return t("scheduleReasonCatchup");
    case "manual_now":
      return t("scheduleReasonManual");
  }
}

export function formatQuietRange(win: QuietHoursWindow): string {
  const start = formatMinuteClock(win.startMinute);
  const end = formatMinuteClock(win.endMinute);
  if (win.endMinute < win.startMinute) {
    return t("quietNextDayTime", { start, end });
  }
  return t("quietSameDayTime", { start, end });
}

export function formatDaysLabel(days?: number[]): string {
  if (!days || days.length === 0 || days.length >= 7) return t("quietEveryDay");
  const normalized = Array.from(new Set(days.map((d) => (d === 7 ? 0 : d)))).sort((a, b) => a - b);
  if (normalized.length === 7) return t("quietEveryDay");
  if (normalized.length === 5 && [1, 2, 3, 4, 5].every((d, i) => normalized[i] === d)) {
    return t("quietWeekdaysOnly");
  }
  if (normalized.length === 2 && normalized[0] === 0 && normalized[1] === 6) {
    return t("quietWeekendOnly");
  }
  return normalized.map((d) => t(DAY_KEYS[d] ?? "daySun")).join(" / ");
}

export function permissionStatusLabel(status: string): string {
  switch (status) {
    case "granted":
      return t("schedulePermGranted");
    case "denied":
      return t("schedulePermDenied");
    case "undetermined":
      return t("schedulePermUndetermined");
    default:
      return t("schedulePermUnavailable");
  }
}

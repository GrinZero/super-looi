import type {
  CalDavPresetId,
  CalendarEvent,
  CalendarPluginState,
  CalendarRsvpStatus,
  CalendarSourceKind,
  CalendarSourceStatus,
  MeetingPlatform,
} from "../contracts";
import { meetingPlatformLabel } from "../runtime/meeting-link";

export { meetingPlatformLabel };
export type { MeetingPlatform };

export type CalendarLocale = "zh-CN" | "en-US";

export const CALDAV_UI_PRESETS: readonly {
  readonly id: CalDavPresetId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly defaultUrl: string;
}[] = [
  { id: "icloud", labelZh: "iCloud", labelEn: "iCloud", defaultUrl: "https://caldav.icloud.com" },
  { id: "qq", labelZh: "QQ 邮箱", labelEn: "QQ Mail", defaultUrl: "https://dav.qq.com" },
  { id: "netease163", labelZh: "网易 163", labelEn: "NetEase 163", defaultUrl: "https://caldav.163.com" },
  { id: "fastmail", labelZh: "Fastmail", labelEn: "Fastmail", defaultUrl: "https://caldav.fastmail.com" },
  { id: "nextcloud", labelZh: "Nextcloud", labelEn: "Nextcloud", defaultUrl: "https://cloud.example.com/remote.php/dav" },
  { id: "custom", labelZh: "自定义 CalDAV", labelEn: "Custom CalDAV", defaultUrl: "" },
];

export function textByLocale(locale: CalendarLocale, zh: string, en: string): string {
  return locale === "en-US" ? en : zh;
}

export function providerLabel(kind: CalendarSourceKind, locale: CalendarLocale): string {
  switch (kind) {
    case "system": return textByLocale(locale, "系统日历", "System");
    case "google": return "Google Calendar";
    case "feishu": return textByLocale(locale, "飞书日历", "Feishu");
    case "caldav": return "CalDAV";
    case "ics": return textByLocale(locale, "ICS 订阅", "ICS Feed");
  }
}

export function statusLabel(status: CalendarSourceStatus, locale: CalendarLocale): string {
  switch (status) {
    case "connected": return textByLocale(locale, "已连接", "Connected");
    case "authorizing": return textByLocale(locale, "授权中", "Authorizing");
    case "reauth_required": return textByLocale(locale, "待授权", "Auth Required");
    case "permission_required": return textByLocale(locale, "待授权限", "Permission Needed");
    case "unavailable": return textByLocale(locale, "不可用", "Unavailable");
    case "error": return textByLocale(locale, "同步异常", "Error");
    case "disabled": return textByLocale(locale, "已停用", "Disabled");
  }
}

export function statusDotClass(status: CalendarSourceStatus): string {
  switch (status) {
    case "connected": return "bg-verified";
    case "authorizing":
    case "reauth_required":
    case "permission_required":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    case "unavailable":
    case "disabled":
    default:
      return "bg-subtle-text";
  }
}

export function stageProviderAccentClass(provider: CalendarSourceKind): {
  readonly box: string;
  readonly text: string;
} {
  switch (provider) {
    case "system":
      return { box: "bg-stage-amber-bg border-stage-amber-border", text: "text-stage-pill-fg" };
    case "google":
      return { box: "bg-stage-mist-bg border-stage-mist-border", text: "text-stage-pill-fg" };
    case "feishu":
      return { box: "bg-stage-sage-bg border-stage-sage-border", text: "text-stage-pill-fg" };
    case "caldav":
      return { box: "bg-stage-rose-bg border-stage-rose-border", text: "text-stage-pill-fg" };
    case "ics":
    default:
      return { box: "bg-stage-pill-bg border-stage-pill-border", text: "text-stage-pill-muted" };
  }
}

export function rsvpLabel(status: CalendarRsvpStatus, locale: CalendarLocale): string {
  switch (status) {
    case "accepted": return textByLocale(locale, "已接受", "Accepted");
    case "declined": return textByLocale(locale, "已拒绝", "Declined");
    case "tentative": return textByLocale(locale, "待定", "Tentative");
    case "needs_action":
    default:
      return textByLocale(locale, "未回复", "Pending");
  }
}

export function formatEventTimeRange(ev: Pick<CalendarEvent, "allDay" | "startMs" | "endMs">, locale: CalendarLocale): string {
  if (ev.allDay) {
    return textByLocale(locale, "全天", "All-day");
  }
  const opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
  const s = new Date(ev.startMs).toLocaleTimeString([], opts);
  const e = new Date(ev.endMs).toLocaleTimeString([], opts);
  return `${s} – ${e}`;
}

export function formatDateHeading(ms: number, locale: CalendarLocale): string {
  const d = new Date(ms);
  const today = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const datePart = `${d.getMonth() + 1}/${d.getDate()}`;
  const weekday = d.toLocaleDateString(locale === "en-US" ? "en-US" : "zh-CN", { weekday: "short" });
  if (sameDay(d, today)) return `${textByLocale(locale, "今天", "Today")} · ${datePart} ${weekday}`;
  if (sameDay(d, tomorrow)) return `${textByLocale(locale, "明天", "Tomorrow")} · ${datePart} ${weekday}`;
  return `${datePart} ${weekday}`;
}

export function formatCountdown(startMs: number, nowMs: number, locale: CalendarLocale): string {
  const diffMin = Math.round((startMs - nowMs) / 60_000);
  if (diffMin <= 0) return textByLocale(locale, "进行中", "Now");
  if (diffMin < 60) return textByLocale(locale, `${diffMin} 分钟后`, `In ${diffMin}m`);
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) {
    return mins > 0
      ? textByLocale(locale, `${hours} 小时 ${mins} 分后`, `In ${hours}h ${mins}m`)
      : textByLocale(locale, `${hours} 小时后`, `In ${hours}h`);
  }
  const days = Math.floor(hours / 24);
  return textByLocale(locale, `${days} 天后`, `In ${days}d`);
}

export function readCalendarState(raw: CalendarPluginState | undefined): CalendarPluginState {
  if (raw && Array.isArray(raw.sources)) return raw;
  return {
    sources: [],
    calendars: [],
    events: [],
    sourceErrors: [],
    syncing: false,
    systemPermission: "unavailable",
    feishuConnectorAvailable: false,
    reminder: { enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false },
    stage: { open: false, viewMode: "today", selectedDateIso: "" },
  };
}

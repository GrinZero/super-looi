import type {
  CalendarEvent,
  CalendarInfo,
  CalendarSourceConfigInput,
  CalendarSourceFailure,
  CalendarSourceKind,
  CalendarSourceStatus,
  CalendarSourceSummary,
  FreeBusyReport,
  FreeBusySlot,
} from "../contracts.js";
import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import { caldavCalendarProvider } from "./providers/caldav.js";
import { feishuCalendarProvider } from "./providers/feishu.js";
import { googleCalendarProvider } from "./providers/google.js";
import { icsCalendarProvider } from "./providers/ics.js";
import { systemCalendarProvider } from "./providers/system.js";
import {
  makeCalendarError,
  readSecretJson,
  secretKey,
  type CalendarProvider,
  type CalendarProviderContext,
  type StoredCalendarSource,
} from "./providers/types.js";

export const CALENDAR_PROVIDERS: Record<CalendarSourceKind, CalendarProvider> = {
  system: systemCalendarProvider,
  google: googleCalendarProvider,
  feishu: feishuCalendarProvider,
  caldav: caldavCalendarProvider,
  ics: icsCalendarProvider,
};

export function buildStoredSource(
  id: string,
  input: CalendarSourceConfigInput,
  existing: StoredCalendarSource | undefined,
  secrets: PluginContext<any>["secrets"],
): StoredCalendarSource {
  if (input.provider === "system") {
    return {
      id,
      provider: "system",
      label: input.label?.trim() || "系统日历",
      enabled: input.enabled ?? existing?.enabled ?? true,
    };
  }
  if (input.provider === "google") {
    const clientChanged = existing && existing.googleClientId !== input.clientId.trim();
    if (clientChanged) secrets?.delete(secretKey(id, "google_token"));
    if (input.clientSecret !== undefined) {
      if (input.clientSecret.trim()) secrets?.set(secretKey(id, "google_client_secret"), input.clientSecret.trim());
      else secrets?.delete(secretKey(id, "google_client_secret"));
    }
    return {
      ...(existing ?? {}),
      id,
      provider: "google",
      label: input.label?.trim() || "Google Calendar",
      enabled: input.enabled ?? existing?.enabled ?? true,
      googleClientId: input.clientId.trim(),
      ...(clientChanged ? { accountLabel: undefined } : {}),
    };
  }
  if (input.provider === "feishu") {
    const identityChanged =
      existing &&
      (existing.feishuAuthMode !== input.authMode ||
        existing.feishuDomain !== input.domain ||
        (existing.feishuAppId ?? "") !== (input.appId?.trim() ?? ""));
    if (identityChanged) secrets?.delete(secretKey(id, "feishu_user_token"));
    if (input.appSecret !== undefined) {
      if (input.appSecret.trim()) secrets?.set(secretKey(id, "feishu_app_secret"), input.appSecret.trim());
      else secrets?.delete(secretKey(id, "feishu_app_secret"));
    }
    return {
      ...(existing ?? {}),
      id,
      provider: "feishu",
      label: input.label?.trim() || "飞书日历",
      enabled: input.enabled ?? existing?.enabled ?? true,
      feishuAuthMode: input.authMode,
      ...(input.domain ? { feishuDomain: input.domain } : { feishuDomain: undefined }),
      ...(input.appId !== undefined ? { feishuAppId: input.appId.trim() } : { feishuAppId: undefined }),
      ...(identityChanged ? { accountLabel: undefined } : {}),
    };
  }
  if (input.provider === "caldav") {
    const endpointChanged =
      existing &&
      (existing.caldavServerUrl !== input.serverUrl.trim() ||
        existing.caldavUsername !== input.username.trim());
    if (input.password?.trim()) secrets?.set(secretKey(id, "caldav_password"), input.password.trim());
    return {
      ...(existing ?? {}),
      id,
      provider: "caldav",
      label: input.label?.trim() || `${input.preset === "custom" ? "CalDAV" : input.preset} 日历`,
      enabled: input.enabled ?? existing?.enabled ?? true,
      caldavPreset: input.preset,
      caldavServerUrl: input.serverUrl.trim(),
      caldavUsername: input.username.trim(),
      ...(endpointChanged ? { caldavHomeUrl: undefined, accountLabel: undefined } : {}),
    };
  }
  const urlChanged = existing && existing.icsUrl !== input.url.trim();
  return {
    ...(existing ?? {}),
    id,
    provider: "ics",
    label: input.label?.trim() || "ICS 订阅",
    enabled: input.enabled ?? existing?.enabled ?? true,
    icsUrl: input.url.trim(),
    ...(urlChanged ? { icsEtag: undefined, icsLastModified: undefined, accountLabel: undefined } : {}),
  };
}

export function deriveStatusFromError(source: StoredCalendarSource, code: string | number | undefined): CalendarSourceStatus {
  if (!source.enabled) return "disabled";
  if (code === "ERR_SYSTEM_CALENDAR_UNAVAILABLE") return "unavailable";
  if (code === "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED" || code === "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED") {
    return "permission_required";
  }
  if (code === "ERR_CALENDAR_REAUTH_REQUIRED" || code === 401) return "reauth_required";
  return "error";
}

export function projectSourceSummaries(
  sources: readonly StoredCalendarSource[],
  statusMap: ReadonlyMap<string, { status: CalendarSourceStatus; lastSyncAt?: string; lastError?: CalendarSourceSummary["lastError"] }>,
  pctx: CalendarProviderContext,
  cachedCalendars: readonly CalendarInfo[] = [],
): CalendarSourceSummary[] {
  const ctx = pctx.pluginCtx;
  const secrets = ctx.secrets;
  const initialStatus = (source: StoredCalendarSource): CalendarSourceStatus => {
    if (!source.enabled) return "disabled";
    if (source.provider === "system") {
      const perm = ctx.calendar?.permissionStatus() ?? "unavailable";
      if (perm === "unavailable") return "unavailable";
      return perm === "granted" || perm === "write_only" || perm === "read_only" ? "connected" : "permission_required";
    }
    if (source.provider === "google") {
      return readSecretJson(pctx, source.id, "google_token") ? "connected" : "reauth_required";
    }
    if (source.provider === "feishu") {
      return readSecretJson(pctx, source.id, "feishu_user_token") ? "connected" : "reauth_required";
    }
    return "connected";
  };

  return sources.map((src) => {
    const st = statusMap.get(src.id);
    const sourceCals = cachedCalendars.filter((c) => c.sourceId === src.id);
    const readOnly = src.provider === "ics" || (sourceCals.length > 0 && sourceCals.every((c) => c.readOnly));
    return {
      id: src.id,
      provider: src.provider,
      label: src.label,
      enabled: src.enabled,
      status: src.enabled ? (st?.status ?? initialStatus(src)) : "disabled",
      ...(src.accountLabel ? { accountLabel: src.accountLabel } : {}),
      readOnly,
      ...(st?.lastSyncAt ? { lastSyncAt: st.lastSyncAt } : {}),
      ...(st?.lastError ? { lastError: st.lastError } : {}),
      ...(src.googleClientId ? { googleClientId: src.googleClientId } : {}),
      ...(src.provider === "google" ? { googleHasClientSecret: Boolean(secrets?.get(secretKey(src.id, "google_client_secret"))) } : {}),
      ...(src.feishuAuthMode ? { feishuAuthMode: src.feishuAuthMode } : {}),
      ...(src.feishuDomain ? { feishuDomain: src.feishuDomain } : {}),
      ...(src.feishuAppId ? { feishuAppId: src.feishuAppId } : {}),
      ...(src.provider === "feishu" ? { feishuHasAppSecret: Boolean(secrets?.get(secretKey(src.id, "feishu_app_secret"))) } : {}),
      ...(src.caldavPreset ? { caldavPreset: src.caldavPreset } : {}),
      ...(src.caldavServerUrl ? { caldavServerUrl: src.caldavServerUrl } : {}),
      ...(src.caldavUsername ? { caldavUsername: src.caldavUsername } : {}),
      ...(src.provider === "caldav" ? { caldavHasPassword: Boolean(secrets?.get(secretKey(src.id, "caldav_password"))) } : {}),
      ...(src.icsUrl ? { icsUrl: src.icsUrl } : {}),
    };
  });
}

export function computeFreeBusyReport(
  events: readonly CalendarEvent[],
  sourceErrors: readonly CalendarSourceFailure[],
  startMs: number,
  endMs: number,
  minSlotMinutes = 30,
): FreeBusyReport {
  const minMs = Math.max(5, minSlotMinutes) * 60_000;
  const busyRaw = events
    .filter((e) => e.status !== "cancelled" && !e.allDay)
    .map((e) => ({
      startMs: Math.max(startMs, e.startMs),
      endMs: Math.min(endMs, e.endMs),
      title: e.title,
      sourceId: e.sourceId,
      calendarTitle: e.calendarTitle,
    }))
    .filter((b) => b.endMs > b.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const freeSlots: FreeBusySlot[] = [];
  let cursor = startMs;
  for (const b of busyRaw) {
    if (b.startMs - cursor >= minMs) {
      freeSlots.push({
        startMs: cursor,
        endMs: b.startMs,
        durationMinutes: Math.floor((b.startMs - cursor) / 60_000),
      });
    }
    if (b.endMs > cursor) cursor = b.endMs;
  }
  if (endMs - cursor >= minMs) {
    freeSlots.push({
      startMs: cursor,
      endMs,
      durationMinutes: Math.floor((endMs - cursor) / 60_000),
    });
  }
  return { rangeStartMs: startMs, rangeEndMs: endMs, busy: busyRaw, freeSlots, sourceErrors };
}

export function chooseWritableCalendar(
  calendars: readonly CalendarInfo[],
  defaultTarget: { sourceId: string; calendarId: string } | undefined,
  explicit: { sourceId?: string; calendarId?: string },
): CalendarInfo {
  const stage = "calendar.hub.resolveWriteTarget";
  const writable = calendars.filter((c) => !c.readOnly && c.enabled);
  let chosen: CalendarInfo | undefined;
  if (explicit.sourceId || explicit.calendarId) {
    chosen = calendars.find(
      (c) =>
        (!explicit.sourceId || c.sourceId === explicit.sourceId) &&
        (!explicit.calendarId || c.calendarId === explicit.calendarId),
    );
    if (chosen?.readOnly) {
      throw makeCalendarError(stage, "ERR_CALENDAR_READ_ONLY", `Calendar "${chosen.title}" is read-only`);
    }
  } else if (defaultTarget) {
    chosen = writable.find(
      (c) => c.sourceId === defaultTarget.sourceId && c.calendarId === defaultTarget.calendarId,
    );
  }
  if (!chosen) chosen = writable.find((c) => c.isPrimary) ?? writable[0];
  if (!chosen) {
    throw makeCalendarError(stage, "ERR_CALENDAR_NO_WRITABLE_TARGET", "No writable calendar available");
  }
  return chosen;
}

import type { CalendarEvent, CalendarInfo } from "../../contracts.js";
import { parseICalEvents } from "../ical.js";
import { enrichEventMeetingLink } from "../meeting-link.js";
import {
  buildCalendarKey,
  buildEventKey,
  makeCalendarError,
  providerFetch,
  type CalendarProvider,
  type CalendarProviderContext,
  type StoredCalendarSource,
} from "./types.js";

const cachedBodyBySource = new Map<string, string>();

export function normalizeIcsUrl(rawUrl: string | undefined, stage: string): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    throw makeCalendarError(stage, "ERR_ICS_MISSING_URL", "ICS subscription URL is required");
  }
  const normalized = trimmed.replace(/^webcals?:\/\//i, "https://");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw makeCalendarError(stage, "ERR_ICS_INVALID_URL", `Invalid ICS subscription URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:") {
    throw makeCalendarError(stage, "ERR_ICS_HTTPS_REQUIRED", "ICS subscription URL must use https:// or webcal://");
  }
  return parsed.toString();
}

export function clearIcsCache(sourceId?: string): void {
  if (sourceId) cachedBodyBySource.delete(sourceId);
  else cachedBodyBySource.clear();
}

async function fetchIcsText(source: StoredCalendarSource, pctx: CalendarProviderContext): Promise<string> {
  const stage = "calendar.ics.fetch";
  const url = normalizeIcsUrl(source.icsUrl, stage);
  const headers: Record<string, string> = { accept: "text/calendar, text/plain, */*" };
  if (cachedBodyBySource.has(source.id)) {
    if (source.icsEtag) headers["if-none-match"] = source.icsEtag;
    if (source.icsLastModified) headers["if-modified-since"] = source.icsLastModified;
  }
  const response = await providerFetch(stage, pctx.fetcher, url, { method: "GET", headers });
  if (response.status === 304) {
    const cached = cachedBodyBySource.get(source.id);
    if (cached !== undefined) return cached;
  }
  if (!response.ok) {
    throw makeCalendarError(
      stage,
      response.status,
      `Failed to fetch ICS subscription (HTTP ${response.status})`,
    );
  }
  const text = await response.text();
  cachedBodyBySource.set(source.id, text);
  const etag = response.headers.get("etag") ?? undefined;
  const lastModified = response.headers.get("last-modified") ?? undefined;
  if (etag !== source.icsEtag || lastModified !== source.icsLastModified) {
    pctx.updateSourceMeta(source.id, {
      ...(etag ? { icsEtag: etag } : {}),
      ...(lastModified ? { icsLastModified: lastModified } : {}),
    });
  }
  return text;
}

export const icsCalendarProvider: CalendarProvider = {
  kind: "ics",

  async testConnection(source, pctx) {
    const text = await fetchIcsText(source, pctx);
    if (!/BEGIN:VCALENDAR/i.test(text)) {
      throw makeCalendarError(
        "calendar.ics.test",
        "ERR_ICS_INVALID_FORMAT",
        "Response does not look like an iCalendar (VCALENDAR) feed",
      );
    }
    return {
      accountLabel: normalizeIcsUrl(source.icsUrl, "calendar.ics.test").replace(/^https?:\/\//i, "").split("/")[0],
      readOnly: true,
    };
  },

  async listCalendars(source, _pctx): Promise<CalendarInfo[]> {
    const url = normalizeIcsUrl(source.icsUrl, "calendar.ics.listCalendars");
    return [
      {
        key: buildCalendarKey(source.id, "feed"),
        sourceId: source.id,
        provider: "ics",
        calendarId: "feed",
        title: source.label,
        accountLabel: url.replace(/^https?:\/\//i, "").split("/")[0],
        readOnly: true,
        enabled: true,
      },
    ];
  },

  async listEvents(source, calendars, query, pctx): Promise<CalendarEvent[]> {
    const cal = calendars[0];
    if (!cal) return [];
    const icsText = await fetchIcsText(source, pctx);
    const parsed = parseICalEvents(icsText, query.startMs, query.endMs);
    return parsed.map((ev): CalendarEvent => enrichEventMeetingLink({
      key: buildEventKey(source.id, cal.calendarId, ev.uid, ev.startMs),
      sourceId: source.id,
      provider: "ics",
      calendarId: cal.calendarId,
      calendarTitle: cal.title,
      eventId: ev.uid,
      title: ev.summary,
      ...(ev.description ? { description: ev.description } : {}),
      ...(ev.location ? { location: ev.location } : {}),
      startMs: ev.startMs,
      endMs: ev.endMs,
      allDay: ev.allDay,
      ...(ev.startDate ? { startDate: ev.startDate } : {}),
      ...(ev.endDate ? { endDate: ev.endDate } : {}),
      ...(ev.timeZone ? { timeZone: ev.timeZone } : {}),
      ...(ev.url ? { url: ev.url } : {}),
      ...(ev.status ? { status: ev.status } : {}),
      ...(ev.organizer ? { organizer: ev.organizer } : {}),
      ...(ev.attendees ? { attendees: ev.attendees } : {}),
      canEdit: false,
      canRsvp: false,
    }, ev.conferenceUrl));
  },
};

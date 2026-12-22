import { randomUUID } from "node:crypto";
import type {
  CalDavPresetId,
  CalendarAttendee,
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarInfo,
} from "../../contracts.js";
import { excludeICalOccurrence, parseICalEvents, patchICalResource, serializeVEvent } from "../ical.js";
import { enrichEventMeetingLink } from "../meeting-link.js";
import {
  CALDAV_PROPFIND_CALENDARS,
  CALDAV_PROPFIND_HOME,
  CALDAV_PROPFIND_PRINCIPAL,
  buildCalDavQueryReport,
  parseCalDavMultiStatus,
} from "../xml.js";
import {
  buildCalendarKey,
  buildEventKey,
  makeCalendarError,
  providerFetch,
  secretKey,
  type CalendarProvider,
  type CalendarProviderContext,
  type StoredCalendarSource,
} from "./types.js";

export const CALDAV_PRESETS: Readonly<
  Record<CalDavPresetId, { readonly label: string; readonly defaultUrl: string }>
> = {
  icloud: { label: "iCloud", defaultUrl: "https://caldav.icloud.com" },
  nextcloud: { label: "Nextcloud", defaultUrl: "https://cloud.example.com/remote.php/dav" },
  fastmail: { label: "Fastmail", defaultUrl: "https://caldav.fastmail.com" },
  qq: { label: "QQ 邮箱", defaultUrl: "https://dav.qq.com" },
  netease163: { label: "网易邮箱", defaultUrl: "https://caldav.163.com" },
  custom: { label: "自定义 CalDAV", defaultUrl: "" },
};

function resolveCalDavAuth(source: StoredCalendarSource, pctx: CalendarProviderContext, stage: string): string {
  const username = source.caldavUsername?.trim() ?? "";
  const password = pctx.pluginCtx.secrets?.get(secretKey(source.id, "caldav_password")) ?? "";
  if (!username || !password) {
    throw makeCalendarError(
      stage,
      "ERR_CALDAV_UNCONFIGURED",
      "CalDAV username and app-specific password are required",
    );
  }
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function resolveAbsoluteUrl(baseUrl: string, href: string): string {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

function buildIfMatchHeader(etag?: string): string | undefined {
  const trimmed = etag?.trim();
  if (!trimmed || /^W\//i.test(trimmed)) return undefined;
  return `"${trimmed.replace(/^"+|"+$/g, "")}"`;
}

function normalizeEtagValue(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return /^W\//i.test(trimmed) ? trimmed : trimmed.replace(/^"+|"+$/g, "");
}

function ensureHttpsCalDavBase(rawUrl: string | undefined, stage: string): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    throw makeCalendarError(stage, "ERR_CALDAV_MISSING_URL", "CalDAV server URL is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw makeCalendarError(stage, "ERR_CALDAV_INVALID_URL", `Invalid CalDAV URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:") {
    throw makeCalendarError(stage, "ERR_CALDAV_HTTPS_REQUIRED", "CalDAV server URL must use https://");
  }
  return parsed.toString();
}

async function davRequest(
  stage: string,
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  method: string,
  url: string,
  options: {
    readonly depth?: "0" | "1";
    readonly contentType?: string;
    readonly body?: string;
    readonly extraHeaders?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; text: string }> {
  const auth = resolveCalDavAuth(source, pctx, stage);
  const response = await providerFetch(stage, pctx.fetcher, url, {
    method,
    headers: {
      authorization: auth,
      ...(options.depth ? { Depth: options.depth } : {}),
      ...(options.contentType ? { "content-type": options.contentType } : {}),
      ...(options.extraHeaders ?? {}),
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
  const text = await response.text().catch(() => "");
  if (response.status === 401 || response.status === 403) {
    throw makeCalendarError(
      stage,
      response.status === 401 ? "ERR_CALENDAR_REAUTH_REQUIRED" : 403,
      `CalDAV authentication rejected (HTTP ${response.status})`,
    );
  }
  if (response.status === 412) {
    throw makeCalendarError(
      stage,
      "ERR_CALDAV_ETAG_CONFLICT",
      "CalDAV resource modified on server (HTTP 412 ETag mismatch)",
    );
  }
  if (!response.ok && response.status !== 207) {
    throw makeCalendarError(
      stage,
      response.status,
      text.slice(0, 200) || `CalDAV HTTP ${response.status}`,
    );
  }
  return { status: response.status, headers: response.headers, text };
}

async function discoverCalendarHomeUrl(
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  forceRediscover = false,
): Promise<string> {
  const stage = "calendar.caldav.discover";
  if (!forceRediscover && source.caldavHomeUrl?.trim()) {
    return source.caldavHomeUrl.trim();
  }
  const serverUrl = ensureHttpsCalDavBase(source.caldavServerUrl, stage);

  // Try direct PROPFIND on provided URL first, then .well-known/caldav if needed.
  const candidates = [serverUrl];
  const parsed = new URL(serverUrl);
  if (parsed.pathname === "/" || parsed.pathname === "") {
    candidates.push(new URL("/.well-known/caldav", parsed.origin).toString());
  }

  let principalUrl = serverUrl;
  let lastError: unknown;
  for (const probeUrl of candidates) {
    try {
      const res = await davRequest(stage, source, pctx, "PROPFIND", probeUrl, {
        depth: "0",
        contentType: "application/xml; charset=utf-8",
        body: CALDAV_PROPFIND_PRINCIPAL,
      });
      const entries = parseCalDavMultiStatus(res.text);
      const foundCalendar = entries.some((e) => e.isCalendar);
      if (foundCalendar) {
        pctx.updateSourceMeta(source.id, { caldavHomeUrl: probeUrl });
        return probeUrl;
      }
      const principalHref = entries.find((e) => e.principalHref)?.principalHref;
      if (principalHref) {
        principalUrl = resolveAbsoluteUrl(probeUrl, principalHref);
        break;
      }
    } catch (error) {
      lastError = error;
    }
  }

  if (principalUrl === serverUrl && lastError) {
    // Attempt calendar-home-set directly from serverUrl before surfacing discovery failure.
    try {
      const homeRes = await davRequest(stage, source, pctx, "PROPFIND", serverUrl, {
        depth: "0",
        contentType: "application/xml; charset=utf-8",
        body: CALDAV_PROPFIND_HOME,
      });
      const homeHref = parseCalDavMultiStatus(homeRes.text).find((e) => e.calendarHomeHref)?.calendarHomeHref;
      if (homeHref) {
        const homeUrl = resolveAbsoluteUrl(serverUrl, homeHref);
        pctx.updateSourceMeta(source.id, { caldavHomeUrl: homeUrl });
        return homeUrl;
      }
    } catch {
      throw lastError;
    }
  }

  const homeRes = await davRequest(stage, source, pctx, "PROPFIND", principalUrl, {
    depth: "0",
    contentType: "application/xml; charset=utf-8",
    body: CALDAV_PROPFIND_HOME,
  });
  const homeHref = parseCalDavMultiStatus(homeRes.text).find((e) => e.calendarHomeHref)?.calendarHomeHref;
  const homeUrl = homeHref ? resolveAbsoluteUrl(principalUrl, homeHref) : principalUrl;
  pctx.updateSourceMeta(source.id, { caldavHomeUrl: homeUrl });
  return homeUrl;
}

export const caldavCalendarProvider: CalendarProvider = {
  kind: "caldav",

  async testConnection(source, pctx) {
    const cals = await this.listCalendars(source, pctx);
    return {
      ...(source.caldavUsername ? { accountLabel: source.caldavUsername } : {}),
      readOnly: cals.every((c) => c.readOnly),
    };
  },

  async listCalendars(source, pctx) {
    const stage = "calendar.caldav.listCalendars";
    const homeUrl = await discoverCalendarHomeUrl(source, pctx);
    const res = await davRequest(stage, source, pctx, "PROPFIND", homeUrl, {
      depth: "1",
      contentType: "application/xml; charset=utf-8",
      body: CALDAV_PROPFIND_CALENDARS,
    });
    const entries = parseCalDavMultiStatus(res.text).filter((e) => e.isCalendar && e.supportsEvents);
    return entries.map((entry, idx): CalendarInfo => {
      const calUrl = resolveAbsoluteUrl(homeUrl, entry.href);
      return {
        key: buildCalendarKey(source.id, calUrl),
        sourceId: source.id,
        provider: "caldav",
        calendarId: calUrl,
        title: entry.displayName || `日历 ${idx + 1}`,
        ...(source.caldavUsername ? { accountLabel: source.caldavUsername } : {}),
        ...(entry.color ? { color: entry.color } : {}),
        readOnly: entry.readOnly,
        ...(idx === 0 ? { isPrimary: true } : {}),
        enabled: true,
      };
    });
  },

  async listEvents(source, calendars, query, pctx) {
    const stage = "calendar.caldav.listEvents";
    const reportXml = buildCalDavQueryReport(query.startMs, query.endMs);
    const batches = await Promise.all(
      calendars.map(async (cal) => {
        const res = await davRequest(stage, source, pctx, "REPORT", cal.calendarId, {
          depth: "1",
          contentType: "application/xml; charset=utf-8",
          body: reportXml,
        });
        const items = parseCalDavMultiStatus(res.text);
        const events: CalendarEvent[] = [];
        for (const item of items) {
          if (!item.calendarData) continue;
          const rawHref = resolveAbsoluteUrl(cal.calendarId, item.href);
          const parsedList = parseICalEvents(item.calendarData, query.startMs, query.endMs);
          const selfEmail = source.caldavUsername?.trim().toLowerCase();
          for (const ev of parsedList) {
            const attendees: CalendarAttendee[] | undefined = ev.attendees?.map((a) => {
              const isSelf = Boolean(selfEmail && a.email && a.email.trim().toLowerCase() === selfEmail);
              return isSelf ? { ...a, isSelf: true } : a;
            });
            const myRsvp = attendees?.find((a) => a.isSelf)?.status;
            events.push(enrichEventMeetingLink({
              key: buildEventKey(source.id, cal.calendarId, ev.uid, ev.startMs),
              sourceId: source.id,
              provider: "caldav",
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
              ...(attendees ? { attendees } : {}),
              ...(myRsvp ? { myRsvp } : {}),
              canEdit: !cal.readOnly,
              canRsvp: false,
              ...(ev.isRecurring ? { isRecurring: true } : {}),
              ...(ev.occurrenceStartMs !== undefined ? { occurrenceStartMs: ev.occurrenceStartMs } : {}),
              ...(normalizeEtagValue(item.etag) ? { etag: normalizeEtagValue(item.etag) } : {}),
              rawHref,
            }, ev.conferenceUrl));
          }
        }
        return events;
      }),
    );
    return batches.flat();
  },

  async createEvent(source, calendar, input: CalendarEventInput, pctx) {
    const stage = "calendar.caldav.createEvent";
    const uid = `${randomUUID()}@superlooi`;
    const base = calendar.calendarId.endsWith("/") ? calendar.calendarId : `${calendar.calendarId}/`;
    const targetUrl = `${base}${encodeURIComponent(uid)}.ics`;
    const ics = serializeVEvent({
      uid,
      title: input.title,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay,
      description: input.description,
      location: input.location,
      nowMs: pctx.now(),
    });
    const res = await davRequest(stage, source, pctx, "PUT", targetUrl, {
      contentType: "text/calendar; charset=utf-8",
      body: ics,
      extraHeaders: { "If-None-Match": "*" },
    });
    const etag = normalizeEtagValue(res.headers.get("etag"));
    return {
      key: buildEventKey(source.id, calendar.calendarId, uid, input.startMs),
      sourceId: source.id,
      provider: "caldav",
      calendarId: calendar.calendarId,
      calendarTitle: calendar.title,
      eventId: uid,
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      ...(input.location ? { location: input.location } : {}),
      startMs: input.startMs,
      endMs: Math.max(input.endMs, input.startMs),
      allDay: Boolean(input.allDay),
      canEdit: true,
      canRsvp: false,
      ...(etag ? { etag } : {}),
      rawHref: targetUrl,
    };
  },

  async updateEvent(source, calendar, event, patch: CalendarEventPatch, pctx) {
    const stage = "calendar.caldav.updateEvent";
    const targetUrl =
      event.rawHref ??
      `${calendar.calendarId.endsWith("/") ? calendar.calendarId : `${calendar.calendarId}/`}${encodeURIComponent(event.eventId)}.ics`;
    const existing = await davRequest(stage, source, pctx, "GET", targetUrl);
    const freshEtag = normalizeEtagValue(existing.headers.get("etag")) ?? event.etag;
    const startMs = patch.startMs ?? event.startMs;
    const endMs = patch.endMs ?? event.endMs;
    const allDay = patch.allDay ?? event.allDay;
    const title = patch.title ?? event.title;
    const description = patch.description ?? event.description;
    const location = patch.location ?? event.location;
    const ics = patchICalResource(existing.text, {
      uid: event.eventId,
      occurrenceStartMs: event.occurrenceStartMs ?? (event.isRecurring ? event.startMs : undefined),
      isRecurring: event.isRecurring,
      title,
      startMs,
      endMs,
      allDay,
      description,
      location,
      nowMs: pctx.now(),
    });
    const ifMatch = buildIfMatchHeader(freshEtag);
    const res = await davRequest(stage, source, pctx, "PUT", targetUrl, {
      contentType: "text/calendar; charset=utf-8",
      body: ics,
      ...(ifMatch ? { extraHeaders: { "If-Match": ifMatch } } : {}),
    });
    const etag = normalizeEtagValue(res.headers.get("etag")) ?? freshEtag;
    return {
      ...event,
      key: buildEventKey(source.id, calendar.calendarId, event.eventId, startMs),
      title,
      description,
      location,
      startMs,
      endMs,
      allDay,
      ...(etag ? { etag } : {}),
      rawHref: targetUrl,
    };
  },

  async deleteEvent(source, calendar, event, pctx) {
    const stage = "calendar.caldav.deleteEvent";
    const targetUrl =
      event.rawHref ??
      `${calendar.calendarId.endsWith("/") ? calendar.calendarId : `${calendar.calendarId}/`}${encodeURIComponent(event.eventId)}.ics`;
    if (event.isRecurring) {
      const existing = await davRequest(stage, source, pctx, "GET", targetUrl);
      const freshEtag = normalizeEtagValue(existing.headers.get("etag")) ?? event.etag;
      const result = excludeICalOccurrence(
        existing.text,
        event.eventId,
        event.occurrenceStartMs ?? event.startMs,
        event.allDay,
      );
      const ifMatch = buildIfMatchHeader(freshEtag);
      if (result.action === "put") {
        await davRequest(stage, source, pctx, "PUT", targetUrl, {
          contentType: "text/calendar; charset=utf-8",
          body: result.ics,
          ...(ifMatch ? { extraHeaders: { "If-Match": ifMatch } } : {}),
        });
        return;
      }
      await davRequest(stage, source, pctx, "DELETE", targetUrl, {
        ...(ifMatch ? { extraHeaders: { "If-Match": ifMatch } } : {}),
      });
      return;
    }
    const ifMatch = buildIfMatchHeader(event.etag);
    await davRequest(stage, source, pctx, "DELETE", targetUrl, {
      ...(ifMatch ? { extraHeaders: { "If-Match": ifMatch } } : {}),
    });
  },
};

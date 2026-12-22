import type {
  CalendarAttendee,
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarInfo,
  CalendarRsvpStatus,
} from "../../contracts.js";
import { enrichEventMeetingLink } from "../meeting-link.js";
import {
  buildCalendarKey,
  buildEventKey,
  formatIsoDateOnly,
  makeCalendarError,
  providerFetch,
  readSecretJson,
  secretKey,
  writeSecretJson,
  type CalendarProvider,
  type CalendarProviderContext,
  type StoredCalendarSource,
} from "./types.js";

const GOOGLE_API_BASE = "https://www.googleapis.com/calendar/v3";
const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_SCOPES = "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.email";

export interface GoogleOAuthToken {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
  readonly email?: string;
}

export function buildGoogleAuthorizeUrl(params: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
}): string {
  const qs = new URLSearchParams({
    client_id: params.clientId.trim(),
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPES,
    access_type: "offline",
    prompt: "consent",
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${qs.toString()}`;
}

function parseGoogleDateTime(val?: { dateTime?: string; date?: string; timeZone?: string }): {
  ms: number;
  allDay: boolean;
  dateIso?: string;
  timeZone?: string;
} {
  if (val?.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(val.date);
    const ms = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0).getTime() : Date.parse(val.date);
    return { ms, allDay: true, dateIso: val.date, ...(val.timeZone ? { timeZone: val.timeZone } : {}) };
  }
  const ms = val?.dateTime ? Date.parse(val.dateTime) : 0;
  return { ms: Number.isFinite(ms) ? ms : 0, allDay: false, ...(val?.timeZone ? { timeZone: val.timeZone } : {}) };
}

function mapGoogleRsvp(status?: string): CalendarRsvpStatus | undefined {
  switch (status) {
    case "accepted": return "accepted";
    case "declined": return "declined";
    case "tentative": return "tentative";
    case "needsAction": return "needs_action";
    default: return undefined;
  }
}

function toGoogleRsvp(status: CalendarRsvpStatus): string {
  return status === "needs_action" ? "needsAction" : status;
}

async function fetchGoogleUserEmail(
  accessToken: string,
  pctx: CalendarProviderContext,
): Promise<string | undefined> {
  try {
    const res = await pctx.fetcher("https://www.googleapis.com/oauth2/v2/userinfo", {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { email?: string };
    return data.email?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function exchangeGoogleOAuthCode(
  source: StoredCalendarSource,
  input: { readonly code: string; readonly redirectUri: string; readonly codeVerifier: string },
  pctx: CalendarProviderContext,
): Promise<GoogleOAuthToken> {
  const stage = "calendar.google.oauth_exchange";
  const clientId = source.googleClientId?.trim();
  if (!clientId) {
    throw makeCalendarError(stage, "ERR_GOOGLE_MISSING_CLIENT_ID", "Google OAuth Client ID is required");
  }
  const clientSecret = pctx.pluginCtx.secrets?.get(secretKey(source.id, "google_client_secret"))?.trim();
  const body = new URLSearchParams({
    client_id: clientId,
    code: input.code.trim(),
    code_verifier: input.codeVerifier,
    grant_type: "authorization_code",
    redirect_uri: input.redirectUri,
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const response = await providerFetch(stage, pctx.fetcher, GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof parsed.access_token !== "string") {
    throw makeCalendarError(
      stage,
      typeof parsed.error === "string" ? parsed.error : response.status,
      String(parsed.error_description ?? parsed.error ?? `Google OAuth failed (${response.status})`),
    );
  }
  const expiresIn = typeof parsed.expires_in === "number" ? parsed.expires_in : 3600;
  const email = await fetchGoogleUserEmail(parsed.access_token, pctx);
  const token: GoogleOAuthToken = {
    accessToken: parsed.access_token,
    ...(typeof parsed.refresh_token === "string" ? { refreshToken: parsed.refresh_token } : {}),
    expiresAtMs: pctx.now() + expiresIn * 1000,
    ...(email ? { email } : {}),
  };
  writeSecretJson(pctx, source.id, "google_token", token);
  if (email) pctx.updateSourceMeta(source.id, { accountLabel: email });
  return token;
}

async function getGoogleAccessToken(
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  forceRefresh = false,
): Promise<string> {
  const stage = "calendar.google.token";
  const cached = readSecretJson<GoogleOAuthToken>(pctx, source.id, "google_token");
  if (!cached) {
    throw makeCalendarError(
      stage,
      "ERR_CALENDAR_REAUTH_REQUIRED",
      "Google Calendar is not authorized yet",
    );
  }
  if (!forceRefresh && cached.expiresAtMs - pctx.now() > 120_000) {
    return cached.accessToken;
  }
  if (!cached.refreshToken) {
    if (!forceRefresh && cached.expiresAtMs > pctx.now()) return cached.accessToken;
    throw makeCalendarError(
      stage,
      "ERR_CALENDAR_REAUTH_REQUIRED",
      "Google refresh token missing; please re-authorize",
    );
  }
  const clientId = source.googleClientId?.trim();
  if (!clientId) {
    throw makeCalendarError(stage, "ERR_GOOGLE_MISSING_CLIENT_ID", "Google Client ID is missing");
  }
  const clientSecret = pctx.pluginCtx.secrets?.get(secretKey(source.id, "google_client_secret"))?.trim();
  const body = new URLSearchParams({
    client_id: clientId,
    refresh_token: cached.refreshToken,
    grant_type: "refresh_token",
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const response = await providerFetch(stage, pctx.fetcher, GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof parsed.access_token !== "string") {
    const isRevoked = response.status === 401 || parsed.error === "invalid_grant";
    throw makeCalendarError(
      stage,
      isRevoked
        ? "ERR_CALENDAR_REAUTH_REQUIRED"
        : (typeof parsed.error === "string" ? parsed.error : response.status),
      String(parsed.error_description ?? parsed.error ?? `Google token refresh failed (${response.status})`),
    );
  }
  const expiresIn = typeof parsed.expires_in === "number" ? parsed.expires_in : 3600;
  const updated: GoogleOAuthToken = {
    accessToken: parsed.access_token,
    refreshToken: typeof parsed.refresh_token === "string" ? parsed.refresh_token : cached.refreshToken,
    expiresAtMs: pctx.now() + expiresIn * 1000,
    ...(cached.email ? { email: cached.email } : {}),
  };
  writeSecretJson(pctx, source.id, "google_token", updated);
  return updated.accessToken;
}

async function googleRequest<T>(
  stage: string,
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getGoogleAccessToken(source, pctx, attempt > 0);
    const response = await providerFetch(stage, pctx.fetcher, `${GOOGLE_API_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 401 && attempt === 0) continue;
    if (response.status === 204) return undefined as T;
    const text = await response.text().catch(() => "");
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {}
    }
    if (!response.ok) {
      const gErr = parsed.error as { message?: string; status?: string } | undefined;
      throw makeCalendarError(
        stage,
        response.status === 401 ? "ERR_CALENDAR_REAUTH_REQUIRED" : response.status,
        gErr?.message || text.slice(0, 200) || `Google Calendar HTTP ${response.status}`,
      );
    }
    return parsed as T;
  }
  throw makeCalendarError(stage, "ERR_CALENDAR_REAUTH_REQUIRED", "Google authorization retry exhausted");
}

function mapGoogleEvent(
  source: StoredCalendarSource,
  calendar: CalendarInfo,
  item: Record<string, any>,
): CalendarEvent {
  const start = parseGoogleDateTime(item.start);
  const end = parseGoogleDateTime(item.end);
  const attendees: CalendarAttendee[] = Array.isArray(item.attendees)
    ? item.attendees.map((a: Record<string, any>) => ({
        ...(typeof a.displayName === "string" ? { name: a.displayName } : {}),
        ...(typeof a.email === "string" ? { email: a.email } : {}),
        ...(mapGoogleRsvp(a.responseStatus) ? { status: mapGoogleRsvp(a.responseStatus) } : {}),
        ...(a.self === true ? { isSelf: true } : {}),
      }))
    : [];
  const selfAttendee = attendees.find((a) => a.isSelf);
  const videoEntry = Array.isArray(item.conferenceData?.entryPoints)
    ? item.conferenceData.entryPoints.find(
        (ep: Record<string, any>) => ep?.entryPointType === "video" && typeof ep.uri === "string" && ep.uri.trim(),
      )
    : undefined;
  const explicitConferenceUrl =
    (typeof item.hangoutLink === "string" && item.hangoutLink.trim()) ||
    (typeof videoEntry?.uri === "string" ? videoEntry.uri.trim() : undefined) ||
    undefined;
  return enrichEventMeetingLink({
    key: buildEventKey(source.id, calendar.calendarId, String(item.id), start.ms),
    sourceId: source.id,
    provider: "google",
    calendarId: calendar.calendarId,
    calendarTitle: calendar.title,
    eventId: String(item.id),
    title: String(item.summary || "(无标题)"),
    ...(typeof item.description === "string" && item.description ? { description: item.description } : {}),
    ...(typeof item.location === "string" && item.location ? { location: item.location } : {}),
    startMs: start.ms,
    endMs: Math.max(start.ms, end.ms),
    allDay: start.allDay,
    ...(start.dateIso ? { startDate: start.dateIso } : {}),
    ...(end.dateIso ? { endDate: end.dateIso } : {}),
    ...(start.timeZone ? { timeZone: start.timeZone } : {}),
    ...(typeof item.htmlLink === "string" ? { url: item.htmlLink } : {}),
    ...(item.status === "tentative" || item.status === "cancelled"
      ? { status: item.status }
      : { status: "confirmed" }),
    ...(item.organizer?.displayName || item.organizer?.email
      ? { organizer: String(item.organizer.displayName ?? item.organizer.email) }
      : {}),
    ...(attendees.length > 0 ? { attendees } : {}),
    ...(selfAttendee?.status ? { myRsvp: selfAttendee.status } : {}),
    canEdit: !calendar.readOnly,
    canRsvp: Boolean(selfAttendee),
    ...(typeof item.etag === "string" ? { etag: item.etag } : {}),
  }, explicitConferenceUrl);
}

function toGoogleEventPayload(input: {
  readonly title?: string;
  readonly description?: string;
  readonly location?: string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly allDay?: boolean;
  readonly timeZone?: string;
  readonly attendees?: readonly string[];
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (input.title !== undefined) payload.summary = input.title;
  if (input.description !== undefined) payload.description = input.description;
  if (input.location !== undefined) payload.location = input.location;
  if (input.startMs !== undefined && input.endMs !== undefined) {
    if (input.allDay) {
      const s = new Date(input.startMs);
      const startMid = new Date(s.getFullYear(), s.getMonth(), s.getDate()).getTime();
      const e = new Date(input.endMs);
      const hasTime = e.getHours() > 0 || e.getMinutes() > 0 || e.getSeconds() > 0;
      const eMid = new Date(e.getFullYear(), e.getMonth(), e.getDate() + (hasTime ? 1 : 0)).getTime();
      const endDateMs = Math.max(eMid, startMid + 86_400_000);
      payload.start = { date: formatIsoDateOnly(startMid) };
      payload.end = { date: formatIsoDateOnly(endDateMs) };
    } else {
      payload.start = {
        dateTime: new Date(input.startMs).toISOString(),
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      };
      payload.end = {
        dateTime: new Date(Math.max(input.endMs, input.startMs)).toISOString(),
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      };
    }
  }
  if (input.attendees?.length) {
    payload.attendees = input.attendees.map((email) => ({ email }));
  }
  return payload;
}

export const googleCalendarProvider: CalendarProvider = {
  kind: "google",

  async testConnection(source, pctx) {
    const cals = await this.listCalendars(source, pctx);
    const token = readSecretJson<GoogleOAuthToken>(pctx, source.id, "google_token");
    return {
      ...(token?.email ? { accountLabel: token.email } : {}),
      readOnly: cals.every((c) => c.readOnly),
    };
  },

  async listCalendars(source, pctx) {
    const allItems: Array<Record<string, any>> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const qp = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
      const res = await googleRequest<{ items?: Array<Record<string, any>>; nextPageToken?: string }>(
        "calendar.google.listCalendars",
        source,
        pctx,
        "GET",
        `/users/me/calendarList${qp}`,
      );
      if (res.items?.length) allItems.push(...res.items);
      if (!res.nextPageToken) break;
      pageToken = res.nextPageToken;
    }
    return allItems.map((item): CalendarInfo => {
      const accessRole = String(item.accessRole ?? "reader");
      const readOnly = accessRole !== "owner" && accessRole !== "writer";
      return {
        key: buildCalendarKey(source.id, String(item.id)),
        sourceId: source.id,
        provider: "google",
        calendarId: String(item.id),
        title: String(item.summaryOverride || item.summary || item.id),
        ...(typeof item.backgroundColor === "string" ? { color: item.backgroundColor } : {}),
        readOnly,
        ...(item.primary ? { isPrimary: true } : {}),
        enabled: item.selected !== false,
      };
    });
  },

  async listEvents(source, calendars, query, pctx) {
    const timeMin = encodeURIComponent(new Date(query.startMs).toISOString());
    const timeMax = encodeURIComponent(new Date(query.endMs).toISOString());
    const batches = await Promise.all(
      calendars.map(async (cal) => {
        const rawItems: Array<Record<string, any>> = [];
        let pageToken: string | undefined;
        for (let page = 0; page < 20; page++) {
          const qp = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
          const res = await googleRequest<{ items?: Array<Record<string, any>>; nextPageToken?: string }>(
            "calendar.google.listEvents",
            source,
            pctx,
            "GET",
            `/calendars/${encodeURIComponent(cal.calendarId)}/events?singleEvents=true&orderBy=startTime&timeMin=${timeMin}&timeMax=${timeMax}&maxResults=250${qp}`,
          );
          if (res.items?.length) rawItems.push(...res.items);
          if (!res.nextPageToken) break;
          pageToken = res.nextPageToken;
        }
        return rawItems
          .filter((item) => item.status !== "cancelled")
          .map((item) => mapGoogleEvent(source, cal, item));
      }),
    );
    return batches.flat();
  },

  async createEvent(source, calendar, input: CalendarEventInput, pctx) {
    const created = await googleRequest<Record<string, any>>(
      "calendar.google.createEvent",
      source,
      pctx,
      "POST",
      `/calendars/${encodeURIComponent(calendar.calendarId)}/events`,
      toGoogleEventPayload(input),
    );
    return mapGoogleEvent(source, calendar, created);
  },

  async updateEvent(source, calendar, event, patch: CalendarEventPatch, pctx) {
    const updated = await googleRequest<Record<string, any>>(
      "calendar.google.updateEvent",
      source,
      pctx,
      "PATCH",
      `/calendars/${encodeURIComponent(calendar.calendarId)}/events/${encodeURIComponent(event.eventId)}`,
      toGoogleEventPayload({
        ...patch,
        startMs: patch.startMs ?? event.startMs,
        endMs: patch.endMs ?? event.endMs,
        allDay: patch.allDay ?? event.allDay,
      }),
    );
    return mapGoogleEvent(source, calendar, updated);
  },

  async deleteEvent(source, calendar, event, pctx) {
    await googleRequest<void>(
      "calendar.google.deleteEvent",
      source,
      pctx,
      "DELETE",
      `/calendars/${encodeURIComponent(calendar.calendarId)}/events/${encodeURIComponent(event.eventId)}`,
    );
  },

  async rsvpEvent(source, calendar, event, status, pctx) {
    const stage = "calendar.google.rsvpEvent";
    const eventPath = `/calendars/${encodeURIComponent(calendar.calendarId)}/events/${encodeURIComponent(event.eventId)}`;
    const full = await googleRequest<Record<string, any>>(stage, source, pctx, "GET", eventPath);
    const rawAttendees = Array.isArray(full.attendees) ? (full.attendees as Array<Record<string, any>>) : [];
    const hasSelf = rawAttendees.some((a) => a.self === true);
    if (!hasSelf) {
      throw makeCalendarError(stage, "ERR_CALENDAR_RSVP_NOT_ATTENDEE", "Current Google account is not an attendee on this event");
    }
    const attendees = rawAttendees.map((a) =>
      a.self === true ? { ...a, responseStatus: toGoogleRsvp(status) } : { ...a },
    );
    const updated = await googleRequest<Record<string, any>>(
      stage,
      source,
      pctx,
      "PATCH",
      eventPath,
      { attendees },
    );
    return mapGoogleEvent(source, calendar, updated);
  },
};

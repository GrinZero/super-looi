import {
  exchangeFeishuUserOAuthCode,
  refreshFeishuUserOAuthToken,
} from "../../../feishu/runtime/user-oauth.js";
import type {
  CalendarAttendee,
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarInfo,
  CalendarRsvpStatus,
  FeishuCalendarDomain,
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

const TOKEN_INVALID_CODES = new Set([99991663, 99991661, 99991668, 99991677]);
const FEISHU_CALENDAR_SCOPES = "calendar:calendar calendar:calendar.event:read calendar:calendar.event:create calendar:calendar.event:update calendar:calendar.event:delete calendar:calendar.event:reply offline_access";

export interface FeishuCalendarUserToken {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
  readonly accountName?: string;
  readonly openId?: string;
}

function resolveFeishuBaseUrl(domain: FeishuCalendarDomain): string {
  return domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

function resolveAccountsOrigin(domain: FeishuCalendarDomain): string {
  return domain === "lark" ? "https://accounts.larksuite.com" : "https://accounts.feishu.cn";
}

export function resolveFeishuSourceApp(
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  stage: string,
): { readonly mode: "feishu_plugin" | "standalone"; readonly domain: FeishuCalendarDomain; readonly appId: string } {
  const mode = source.feishuAuthMode ?? "feishu_plugin";
  if (mode === "feishu_plugin") {
    const connector = pctx.getFeishuConnector();
    const identity = connector?.getAppIdentity?.();
    if (!connector || !identity?.configured || !identity.appId) {
      throw makeCalendarError(
        stage,
        "ERR_FEISHU_CONNECTOR_UNAVAILABLE",
        "Feishu Connector app credentials are not configured; switch to standalone mode or bind Feishu Connector first",
      );
    }
    return { mode, domain: identity.domain, appId: identity.appId };
  }
  const appId = source.feishuAppId?.trim();
  const appSecret = pctx.pluginCtx.secrets?.get(secretKey(source.id, "feishu_app_secret"))?.trim();
  if (!appId || !appSecret) {
    throw makeCalendarError(
      stage,
      "ERR_FEISHU_STANDALONE_UNCONFIGURED",
      "Standalone Feishu App ID and App Secret are required",
    );
  }
  return { mode, domain: source.feishuDomain ?? "feishu", appId };
}

export function buildFeishuAuthorizeUrl(
  source: StoredCalendarSource,
  params: { readonly redirectUri: string; readonly state: string; readonly codeChallenge: string },
  pctx: CalendarProviderContext,
): string {
  const resolved = resolveFeishuSourceApp(source, pctx, "calendar.feishu.oauth_begin");
  const qs = new URLSearchParams({
    client_id: resolved.appId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: FEISHU_CALENDAR_SCOPES,
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${resolveAccountsOrigin(resolved.domain)}/open-apis/authen/v1/authorize?${qs.toString()}`;
}

export async function exchangeFeishuCalendarCode(
  source: StoredCalendarSource,
  input: { readonly code: string; readonly redirectUri: string; readonly codeVerifier: string },
  pctx: CalendarProviderContext,
): Promise<FeishuCalendarUserToken> {
  const stage = "calendar.feishu.oauth_exchange";
  const resolved = resolveFeishuSourceApp(source, pctx, stage);
  let result;
  if (resolved.mode === "feishu_plugin") {
    const connector = pctx.getFeishuConnector()!;
    if (!connector.exchangeUserOAuthCode) {
      throw makeCalendarError(stage, "ERR_FEISHU_CONNECTOR_OUTDATED", "Feishu Connector does not support user OAuth delegation");
    }
    result = await connector.exchangeUserOAuthCode(input);
  } else {
    const appSecret = pctx.pluginCtx.secrets?.get(secretKey(source.id, "feishu_app_secret"))?.trim() ?? "";
    result = await exchangeFeishuUserOAuthCode(
      { domain: resolved.domain, appId: resolved.appId, appSecret, fetcher: pctx.fetcher, now: pctx.now },
      input,
    );
  }
  const token: FeishuCalendarUserToken = {
    accessToken: result.accessToken,
    ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
    expiresAtMs: result.expiresAtMs,
    ...(result.accountName ? { accountName: result.accountName } : {}),
    ...(result.openId ? { openId: result.openId } : {}),
  };
  writeSecretJson(pctx, source.id, "feishu_user_token", token);
  if (token.accountName) pctx.updateSourceMeta(source.id, { accountLabel: token.accountName });
  return token;
}

async function getFeishuUserToken(
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  forceRefresh = false,
): Promise<{ token: string; domain: FeishuCalendarDomain }> {
  const stage = "calendar.feishu.token";
  const resolved = resolveFeishuSourceApp(source, pctx, stage);
  const cached = readSecretJson<FeishuCalendarUserToken>(pctx, source.id, "feishu_user_token");
  if (!cached) {
    throw makeCalendarError(stage, "ERR_CALENDAR_REAUTH_REQUIRED", "Feishu Calendar user authorization is required");
  }
  if (!forceRefresh && cached.expiresAtMs - pctx.now() > 120_000) {
    return { token: cached.accessToken, domain: resolved.domain };
  }
  if (!cached.refreshToken) {
    if (!forceRefresh && cached.expiresAtMs > pctx.now()) {
      return { token: cached.accessToken, domain: resolved.domain };
    }
    throw makeCalendarError(stage, "ERR_CALENDAR_REAUTH_REQUIRED", "Feishu refresh token missing; please re-authorize");
  }
  let refreshed;
  if (resolved.mode === "feishu_plugin") {
    const connector = pctx.getFeishuConnector();
    if (!connector?.refreshUserOAuthToken) {
      throw makeCalendarError(
        stage,
        "ERR_FEISHU_CONNECTOR_OUTDATED",
        "Feishu Connector does not support user OAuth refresh",
      );
    }
    refreshed = await connector.refreshUserOAuthToken(cached.refreshToken);
  } else {
    const appSecret = pctx.pluginCtx.secrets?.get(secretKey(source.id, "feishu_app_secret"))?.trim() ?? "";
    refreshed = await refreshFeishuUserOAuthToken(
      {
        domain: resolved.domain,
        appId: resolved.appId,
        appSecret,
        fetcher: pctx.fetcher,
        now: pctx.now,
      },
      cached.refreshToken,
    );
  }
  const next: FeishuCalendarUserToken = {
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? cached.refreshToken,
    expiresAtMs: refreshed.expiresAtMs,
    ...(cached.accountName ? { accountName: cached.accountName } : {}),
    ...(cached.openId ? { openId: cached.openId } : {}),
  };
  writeSecretJson(pctx, source.id, "feishu_user_token", next);
  return { token: next.accessToken, domain: resolved.domain };
}

async function feishuCalendarRequest<T>(
  stage: string,
  source: StoredCalendarSource,
  pctx: CalendarProviderContext,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { token, domain } = await getFeishuUserToken(source, pctx, attempt > 0);
    const baseUrl = resolveFeishuBaseUrl(domain);
    const response = await providerFetch(stage, pctx.fetcher, `${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text().catch(() => "");
    let envelope: { code?: number; msg?: string; data?: T } = {};
    if (text) {
      try {
        envelope = JSON.parse(text) as { code?: number; msg?: string; data?: T };
      } catch {}
    }
    const apiCode = typeof envelope.code === "number" ? envelope.code : undefined;
    if (attempt === 0 && (response.status === 401 || (apiCode !== undefined && TOKEN_INVALID_CODES.has(apiCode)))) {
      continue;
    }
    if (!response.ok || (apiCode !== undefined && apiCode !== 0)) {
      throw makeCalendarError(
        stage,
        apiCode ?? response.status,
        envelope.msg || text.slice(0, 200) || `Feishu Calendar HTTP ${response.status}`,
      );
    }
    return (envelope.data ?? {}) as T;
  }
  throw makeCalendarError(stage, "ERR_CALENDAR_REAUTH_REQUIRED", "Feishu Calendar authorization retry exhausted");
}

function parseFeishuTimeInfo(info?: { timestamp?: string; date?: string; timezone?: string }): {
  ms: number;
  allDay: boolean;
  dateIso?: string;
  timeZone?: string;
} {
  if (info?.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(info.date);
    const ms = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0).getTime() : Date.parse(info.date);
    return { ms, allDay: true, dateIso: info.date, ...(info.timezone ? { timeZone: info.timezone } : {}) };
  }
  const sec = Number(info?.timestamp ?? 0);
  return { ms: Number.isFinite(sec) ? sec * 1000 : 0, allDay: false, ...(info?.timezone ? { timeZone: info.timezone } : {}) };
}

function mapFeishuRsvp(raw?: string): CalendarRsvpStatus | undefined {
  switch (raw) {
    case "accept": return "accepted";
    case "decline": return "declined";
    case "tentative": return "tentative";
    case "needs_action": return "needs_action";
    default: return undefined;
  }
}

function mapFeishuEvent(
  source: StoredCalendarSource,
  calendar: CalendarInfo,
  item: Record<string, any>,
  selfOpenId?: string,
): CalendarEvent {
  const start = parseFeishuTimeInfo(item.start_time);
  const end = parseFeishuTimeInfo(item.end_time);
  const attendees: CalendarAttendee[] = Array.isArray(item.attendees)
    ? item.attendees.map((a: Record<string, any>) => {
        const isSelf =
          a.is_self === true ||
          Boolean(selfOpenId && typeof a.user_id === "string" && a.user_id === selfOpenId);
        return {
          ...(typeof a.display_name === "string" ? { name: a.display_name } : {}),
          ...(mapFeishuRsvp(a.rsvp_status) ? { status: mapFeishuRsvp(a.rsvp_status) } : {}),
          ...(isSelf ? { isSelf: true } : {}),
        };
      })
    : [];
  const selfRsvp =
    mapFeishuRsvp(item.self_rsvp_status) ??
    attendees.find((a) => a.isSelf)?.status;
  const vchatUrl =
    typeof item.vchat?.meeting_url === "string" && item.vchat.meeting_url.trim()
      ? item.vchat.meeting_url.trim()
      : undefined;
  return enrichEventMeetingLink({
    key: buildEventKey(source.id, calendar.calendarId, String(item.event_id), start.ms),
    sourceId: source.id,
    provider: "feishu",
    calendarId: calendar.calendarId,
    calendarTitle: calendar.title,
    eventId: String(item.event_id),
    title: String(item.summary || "(无标题)"),
    ...(typeof item.description === "string" && item.description ? { description: item.description } : {}),
    ...(typeof item.location?.name === "string" && item.location.name ? { location: item.location.name } : {}),
    startMs: start.ms,
    endMs: Math.max(start.ms, end.ms),
    allDay: start.allDay,
    ...(start.dateIso ? { startDate: start.dateIso } : {}),
    ...(end.dateIso ? { endDate: end.dateIso } : {}),
    ...(start.timeZone ? { timeZone: start.timeZone } : {}),
    ...(typeof item.app_link === "string" ? { url: item.app_link } : {}),
    ...(item.status === "tentative" || item.status === "cancelled"
      ? { status: item.status }
      : { status: "confirmed" }),
    ...(attendees.length > 0 ? { attendees } : {}),
    ...(selfRsvp ? { myRsvp: selfRsvp } : {}),
    canEdit: !calendar.readOnly,
    canRsvp: true,
  }, vchatUrl);
}

function toFeishuEventBody(input: {
  readonly title?: string;
  readonly description?: string;
  readonly location?: string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly allDay?: boolean;
  readonly timeZone?: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (input.title !== undefined) body.summary = input.title;
  if (input.description !== undefined) body.description = input.description;
  if (input.location !== undefined) body.location = { name: input.location };
  if (input.startMs !== undefined && input.endMs !== undefined) {
    if (input.allDay) {
      const s = new Date(input.startMs);
      const startMid = new Date(s.getFullYear(), s.getMonth(), s.getDate()).getTime();
      const e = new Date(input.endMs);
      const hasTime = e.getHours() > 0 || e.getMinutes() > 0 || e.getSeconds() > 0;
      const eMid = new Date(e.getFullYear(), e.getMonth(), e.getDate() + (hasTime ? 1 : 0)).getTime();
      const endExclusiveMs = Math.max(eMid, startMid + 86_400_000);
      body.start_time = { date: formatIsoDateOnly(startMid) };
      body.end_time = { date: formatIsoDateOnly(endExclusiveMs) };
    } else {
      body.start_time = {
        timestamp: String(Math.floor(input.startMs / 1000)),
        ...(input.timeZone ? { timezone: input.timeZone } : {}),
      };
      body.end_time = {
        timestamp: String(Math.floor(Math.max(input.endMs, input.startMs) / 1000)),
        ...(input.timeZone ? { timezone: input.timeZone } : {}),
      };
    }
  }
  return body;
}

export const feishuCalendarProvider: CalendarProvider = {
  kind: "feishu",

  async testConnection(source, pctx) {
    const cals = await this.listCalendars(source, pctx);
    const token = readSecretJson<FeishuCalendarUserToken>(pctx, source.id, "feishu_user_token");
    return {
      ...(token?.accountName ? { accountLabel: token.accountName } : {}),
      readOnly: cals.every((c) => c.readOnly),
    };
  },

  async listCalendars(source, pctx) {
    const allItems: Array<Record<string, any>> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const qp = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : "";
      const data = await feishuCalendarRequest<{
        calendar_list?: Array<Record<string, any>>;
        has_more?: boolean;
        page_token?: string;
      }>(
        "calendar.feishu.listCalendars",
        source,
        pctx,
        "GET",
        `/open-apis/calendar/v4/calendars?page_size=50${qp}`,
      );
      if (data.calendar_list?.length) allItems.push(...data.calendar_list);
      if (!data.has_more || !data.page_token) break;
      pageToken = data.page_token;
    }
    return allItems.map((item): CalendarInfo => {
      const role = String(item.role ?? "reader");
      const readOnly = role !== "owner" && role !== "writer";
      return {
        key: buildCalendarKey(source.id, String(item.calendar_id)),
        sourceId: source.id,
        provider: "feishu",
        calendarId: String(item.calendar_id),
        title: String(item.summary || (item.type === "primary" ? "飞书主日历" : item.calendar_id)),
        readOnly,
        ...(item.type === "primary" ? { isPrimary: true } : {}),
        enabled: true,
      };
    });
  },

  async listEvents(source, calendars, query, pctx) {
    const startSec = Math.floor(query.startMs / 1000);
    const endSec = Math.max(startSec + 1, Math.ceil(query.endMs / 1000));
    const CHUNK_SEC = 39 * 86_400;
    const selfOpenId = readSecretJson<FeishuCalendarUserToken>(pctx, source.id, "feishu_user_token")?.openId;
    const batches = await Promise.all(
      calendars.map(async (cal) => {
        const seen = new Map<string, CalendarEvent>();
        for (let cStart = startSec; cStart < endSec; cStart += CHUNK_SEC) {
          const cEnd = Math.min(endSec, cStart + CHUNK_SEC);
          let pageToken: string | undefined;
          for (let page = 0; page < 20; page++) {
            const qp = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : "";
            const data = await feishuCalendarRequest<{
              items?: Array<Record<string, any>>;
              has_more?: boolean;
              page_token?: string;
            }>(
              "calendar.feishu.listEvents",
              source,
              pctx,
              "GET",
              `/open-apis/calendar/v4/calendars/${encodeURIComponent(cal.calendarId)}/events/instance_view?start_time=${cStart}&end_time=${cEnd}&page_size=100${qp}`,
            );
            for (const item of data.items ?? []) {
              if (item.status === "cancelled") continue;
              const mapped = mapFeishuEvent(source, cal, item, selfOpenId);
              seen.set(mapped.key, mapped);
            }
            if (!data.has_more || !data.page_token) break;
            pageToken = data.page_token;
          }
        }
        return Array.from(seen.values());
      }),
    );
    return batches.flat();
  },

  async createEvent(source, calendar, input: CalendarEventInput, pctx) {
    const data = await feishuCalendarRequest<{ event?: Record<string, any> }>(
      "calendar.feishu.createEvent",
      source,
      pctx,
      "POST",
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendar.calendarId)}/events`,
      toFeishuEventBody(input),
    );
    return mapFeishuEvent(source, calendar, data.event ?? {});
  },

  async updateEvent(source, calendar, event, patch: CalendarEventPatch, pctx) {
    const data = await feishuCalendarRequest<{ event?: Record<string, any> }>(
      "calendar.feishu.updateEvent",
      source,
      pctx,
      "PATCH",
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendar.calendarId)}/events/${encodeURIComponent(event.eventId)}`,
      toFeishuEventBody({
        ...patch,
        startMs: patch.startMs ?? event.startMs,
        endMs: patch.endMs ?? event.endMs,
        allDay: patch.allDay ?? event.allDay,
      }),
    );
    return mapFeishuEvent(source, calendar, data.event ?? {});
  },

  async deleteEvent(source, calendar, event, pctx) {
    await feishuCalendarRequest<Record<string, unknown>>(
      "calendar.feishu.deleteEvent",
      source,
      pctx,
      "DELETE",
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendar.calendarId)}/events/${encodeURIComponent(event.eventId)}`,
    );
  },

  async rsvpEvent(source, calendar, event, status, pctx) {
    const reply = status === "accepted" ? "accept" : status === "declined" ? "decline" : "tentative";
    await feishuCalendarRequest<Record<string, unknown>>(
      "calendar.feishu.rsvpEvent",
      source,
      pctx,
      "POST",
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendar.calendarId)}/events/${encodeURIComponent(event.eventId)}/reply`,
      { rsvp_status: reply },
    );
    return { ...event, myRsvp: status };
  },
};

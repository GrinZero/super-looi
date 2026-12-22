/**
 * Deterministic meeting link extraction, strict safety validation, platform
 * labeling, and URL normalization for calendar events across all providers.
 */
import type { CalendarEvent, MeetingPlatform } from "../contracts.js";

export interface ExtractedMeetingLink {
  readonly meetingUrl: string;
  readonly meetingPlatform: MeetingPlatform;
}

const PLATFORM_LABELS: Readonly<Record<MeetingPlatform, { readonly zh: string; readonly en: string }>> = {
  zoom: { zh: "Zoom", en: "Zoom" },
  google_meet: { zh: "Google Meet", en: "Google Meet" },
  teams: { zh: "Teams", en: "Teams" },
  feishu: { zh: "飞书会议", en: "Feishu VC" },
  tencent_meeting: { zh: "腾讯会议", en: "Tencent Meeting" },
  dingtalk: { zh: "钉钉会议", en: "DingTalk" },
  webex: { zh: "Webex", en: "Webex" },
  whereby: { zh: "Whereby", en: "Whereby" },
  jitsi: { zh: "Jitsi", en: "Jitsi" },
  other: { zh: "线上会议", en: "Online Meeting" },
};

export function meetingPlatformLabel(platform: MeetingPlatform, locale: "zh-CN" | "en-US"): string {
  const entry = PLATFORM_LABELS[platform];
  return locale === "en-US" ? entry.en : entry.zh;
}

const HTML_ENTITY_DECODE: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

function decodeBasicEntities(raw: string): string {
  return raw.replace(/&(amp|lt|gt|quot|#39);/gi, (m) => HTML_ENTITY_DECODE[m.toLowerCase()] ?? m);
}

/** Strips trailing punctuation, unmatched closing brackets, and HTML/markdown wrappers. */
export function cleanCandidateUrl(raw: string): string {
  let url = decodeBasicEntities(raw).trim();
  url = url.replace(/^[<("'`[\u300c\u300e\uff08\u3010]+/, "");
  while (url.length > 0) {
    const tail = url[url.length - 1]!;
    if (/[.,;:!?'">`\]\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001\u300d\u300f\uff09\u3011]/.test(tail)) {
      url = url.slice(0, -1);
      continue;
    }
    if (tail === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url.trim();
}

function isNonMeetingCalendarPage(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host === "calendar.google.com") return true;
  if (host === "applink.feishu.cn" || host === "applink.larksuite.com") return true;
  if ((host === "www.feishu.cn" || host === "feishu.cn" || host === "www.larksuite.com") && path.includes("/calendar")) {
    return true;
  }
  if ((host === "outlook.office.com" || host === "outlook.live.com" || host === "outlook.office365.com") && path.startsWith("/calendar")) {
    return true;
  }
  if (host === "www.icloud.com" && path.startsWith("/calendar")) return true;
  if (host === "caldav.icloud.com" || host.endsWith(".googleusercontent.com")) return true;
  return false;
}

/**
 * Strictly validates that a URL is HTTPS, has no embedded userinfo credentials,
 * and targets a recognized trusted meeting platform (never `http://`, userinfo
 * spoofing like `https://meet.google.com@evil.example/`, or unknown domains).
 */
export function parseSafeMeetingUrl(rawUrl: string | undefined): {
  readonly url: URL;
  readonly normalizedHref: string;
  readonly platform: Exclude<MeetingPlatform, "other">;
} | undefined {
  if (!rawUrl) return undefined;
  const cleaned = cleanCandidateUrl(rawUrl);
  if (!cleaned) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (isNonMeetingCalendarPage(parsed)) return undefined;

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  let platform: Exclude<MeetingPlatform, "other"> | undefined;

  if (host === "zoom.us" || host.endsWith(".zoom.us") || host === "zoom.com.cn" || host.endsWith(".zoom.com.cn")) {
    if (path.startsWith("/j/") || path.startsWith("/w/") || path.startsWith("/s/") || path.startsWith("/my/")) {
      platform = "zoom";
    }
  } else if (host === "meet.google.com" && path.length > 1) {
    platform = "google_meet";
  } else if (
    (host === "teams.microsoft.com" || host === "teams.live.com") &&
    (path.includes("/l/meetup-join") || path.startsWith("/meet/"))
  ) {
    platform = "teams";
  } else if (host === "vc.feishu.cn" || host === "vc.larksuite.com") {
    platform = "feishu";
  } else if (
    host === "meeting.tencent.com" ||
    host === "voovmeeting.com" ||
    host.endsWith(".voovmeeting.com")
  ) {
    platform = "tencent_meeting";
  } else if (host === "meeting.dingtalk.com" || host === "shanhui.dingtalk.com") {
    platform = "dingtalk";
  } else if (host.endsWith(".webex.com") || host === "webex.com") {
    if (path.includes("/meet/") || path.includes("/join/") || path.includes("/wbxmjs/") || path.includes("/mct/") || path.includes("/sc/")) {
      platform = "webex";
    }
  } else if (host === "whereby.com" && path.length > 1) {
    platform = "whereby";
  } else if (host === "meet.jit.si" && path.length > 1) {
    platform = "jitsi";
  }

  if (!platform) return undefined;
  return { url: parsed, normalizedHref: parsed.toString(), platform };
}

/** UI-side safety guard before passing any meeting link to `openUrl`. */
export function safeMeetingJoinUrl(rawUrl: string | undefined): string | undefined {
  return parseSafeMeetingUrl(rawUrl)?.normalizedHref;
}

export function classifyMeetingPlatform(rawUrl: string): Exclude<MeetingPlatform, "other"> | undefined {
  return parseSafeMeetingUrl(rawUrl)?.platform;
}

const URL_SCAN_REGEX = /https?:\/\/[^\s<>"'\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u300d\u300f\uff09\u3011]+/gi;

function extractFromText(text: string | undefined): ExtractedMeetingLink | undefined {
  if (!text) return undefined;
  const decoded = decodeBasicEntities(text);
  const matches = decoded.match(URL_SCAN_REGEX);
  if (!matches) return undefined;

  for (const raw of matches) {
    const safe = parseSafeMeetingUrl(raw);
    if (safe) {
      return { meetingUrl: safe.normalizedHref, meetingPlatform: safe.platform };
    }
  }
  return undefined;
}

/**
 * Extracts the best verified join URL in priority order:
 * 1. Explicit conference field (Google `hangoutLink`/`conferenceData`, Feishu `vchat.meeting_url`, CalDAV `X-GOOGLE-CONFERENCE`)
 * 2. Event `url` field (ignoring ordinary calendar web links like `htmlLink` / `app_link`)
 * 3. Event `location`
 * 4. Event `description`
 *
 * Only HTTPS, credential-free URLs matching recognized trusted meeting platforms are accepted.
 */
export function extractMeetingLink(input: {
  readonly explicitUrl?: string;
  readonly url?: string;
  readonly location?: string;
  readonly description?: string;
}): ExtractedMeetingLink | undefined {
  return (
    extractFromText(input.explicitUrl) ??
    extractFromText(input.url) ??
    extractFromText(input.location) ??
    extractFromText(input.description)
  );
}

const IDENTITY_QUERY_KEYS = new Set([
  "id",
  "meetingid",
  "meeting_id",
  "meetingcode",
  "meeting_code",
  "confid",
  "conf_id",
  "mtid",
  "room",
  "roomid",
  "room_id",
  "code",
  "session",
  "joinid",
  "p",
]);

/**
 * Normalizes a verified meeting URL for deterministic cross-source reminder deduplication.
 * Preserves meeting-identifying query parameters (e.g. `meetingId`, `confId`, `MTID`, `id`)
 * while dropping tracking/UI noise (`utm_*`, `from`, `ref`, `lang`, `open_in`, etc.) so
 * distinct meetings sharing a path are never erroneously merged.
 */
export function normalizeMeetingUrlForDedupe(rawUrl: string): string {
  const safe = parseSafeMeetingUrl(rawUrl);
  if (!safe) return cleanCandidateUrl(rawUrl).toLowerCase();
  const parsed = safe.url;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  const kept: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const kl = k.toLowerCase();
    if (IDENTITY_QUERY_KEYS.has(kl)) {
      kept.push([kl, v.trim().toLowerCase()]);
    }
  }
  if (kept.length === 0) return `${host}${path}`;
  kept.sort((a, b) => (a[0] !== b[0] ? a[0].localeCompare(b[0]) : a[1].localeCompare(b[1])));
  const qs = kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `${host}${path}?${qs}`;
}

/** Returns a shallow copy of a `CalendarEvent` enriched with a verified `meetingUrl` / `meetingPlatform`. */
export function enrichEventMeetingLink(event: CalendarEvent, explicitConferenceUrl?: string): CalendarEvent {
  if (event.meetingUrl && event.meetingPlatform) {
    const verified = parseSafeMeetingUrl(event.meetingUrl);
    if (verified) {
      if (verified.normalizedHref === event.meetingUrl && verified.platform === event.meetingPlatform) {
        return event;
      }
      return { ...event, meetingUrl: verified.normalizedHref, meetingPlatform: verified.platform };
    }
    const { meetingUrl: _u, meetingPlatform: _p, ...rest } = event;
    const reextracted = extractMeetingLink({
      explicitUrl: explicitConferenceUrl,
      url: event.url,
      location: event.location,
      description: event.description,
    });
    return reextracted ? { ...rest, ...reextracted } : rest;
  }
  const extracted = extractMeetingLink({
    explicitUrl: explicitConferenceUrl ?? event.meetingUrl,
    url: event.url,
    location: event.location,
    description: event.description,
  });
  if (!extracted) return event;
  return {
    ...event,
    meetingUrl: extracted.meetingUrl,
    meetingPlatform: extracted.meetingPlatform,
  };
}

/** Determines whether an event is a meeting (for `meetingsOnly` reminder filtering). */
export function isMeetingEvent(event: CalendarEvent): boolean {
  if (parseSafeMeetingUrl(event.meetingUrl)) return true;
  const attendees = event.attendees ?? [];
  if (attendees.some((a) => !a.isSelf)) return true;
  const hint = `${event.title}\n${event.location ?? ""}`;
  return /(?:会议室|腾讯会议|飞书会议|钉钉会议|zoom|teams|google meet|webex|standup|sync|review|1:1|1v1|面试|周会|评审|例会|站会|对齐)/i.test(hint);
}

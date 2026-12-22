/**
 * Zero-dependency QuickJS-safe RFC 5545 iCalendar parser and recurrence expander.
 */
import { expandRRuleOccurrences, makeRRuleTimeAdapter, tzOffsetMsAt } from "./ical-rrule.js";
export { escapeICalText, excludeICalOccurrence, patchICalResource, serializeVEvent } from "./ical-serialize.js";

export interface ParsedICalAttendee {
  readonly name?: string;
  readonly email?: string;
  readonly status?: "accepted" | "declined" | "tentative" | "needs_action";
}

export interface ParsedICalEvent {
  readonly uid: string;
  readonly summary: string;
  readonly description?: string;
  readonly location?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly startDate?: string;
  readonly endDate?: string;
  readonly timeZone?: string;
  readonly url?: string;
  readonly conferenceUrl?: string;
  readonly status?: "confirmed" | "tentative" | "cancelled";
  readonly organizer?: string;
  readonly attendees?: readonly ParsedICalAttendee[];
  readonly isRecurring?: boolean;
  readonly occurrenceStartMs?: number;
}

interface RawVEvent {
  uid: string;
  summary: string;
  description?: string;
  location?: string;
  dtstart?: { raw: string; params: Record<string, string> };
  dtend?: { raw: string; params: Record<string, string> };
  durationMs?: number;
  rrule?: string;
  exdates: Array<{ raw: string; params: Record<string, string> }>;
  recurrenceId?: { raw: string; params: Record<string, string> };
  url?: string;
  conferenceUrl?: string;
  status?: "confirmed" | "tentative" | "cancelled";
  organizer?: string;
  attendees: ParsedICalAttendee[];
}

const WINDOWS_TO_IANA_TZ: Record<string, string> = {
  "China Standard Time": "Asia/Shanghai",
  "Taipei Standard Time": "Asia/Taipei",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Singapore Standard Time": "Asia/Singapore",
  "Korea Standard Time": "Asia/Seoul",
  "India Standard Time": "Asia/Kolkata",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central European Standard Time": "Europe/Warsaw",
  "Romance Standard Time": "Europe/Paris",
  "Russian Standard Time": "Europe/Moscow",
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver",
  "Pacific Standard Time": "America/Los_Angeles",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "UTC": "UTC",
};

export function unfoldICalLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const unfolded: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  return unfolded;
}

export function unescapeICalText(value: string): string {
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function parseContentLine(line: string): {
  name: string;
  params: Record<string, string>;
  value: string;
} | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) return null;

  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const parts: string[] = [];
  let start = 0;
  inQuotes = false;
  for (let i = 0; i <= left.length; i++) {
    const ch = i === left.length ? ";" : left[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ";" && !inQuotes) {
      parts.push(left.slice(start, i));
      start = i + 1;
    }
  }
  const name = (parts[0] ?? "").trim().toUpperCase();
  if (!name) return null;
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    const pName = seg.slice(0, eq).trim().toUpperCase();
    let pVal = seg.slice(eq + 1).trim();
    if (pVal.startsWith('"') && pVal.endsWith('"') && pVal.length >= 2) {
      pVal = pVal.slice(1, -1);
    }
    params[pName] = pVal;
  }
  return { name, params, value };
}

function resolveIanaTimeZone(tzid?: string): string | undefined {
  if (!tzid) return undefined;
  const cleaned = tzid.replace(/^\/+/, "").trim();
  return WINDOWS_TO_IANA_TZ[cleaned] ?? cleaned;
}

function formatDateIso(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseICalDateTime(
  rawValue: string,
  params: Record<string, string> = {},
  vtimezoneOffsets: ReadonlyMap<string, number> = new Map(),
): { ms: number; allDay: boolean; dateIso?: string; timeZone?: string } {
  const value = rawValue.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (dateOnly || params.VALUE?.toUpperCase() === "DATE") {
    const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value);
    if (m) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      return {
        ms: new Date(y, mo - 1, d, 0, 0, 0, 0).getTime(),
        allDay: true,
        dateIso: formatDateIso(y, mo, d),
      };
    }
  }

  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(value);
  if (!dt) {
    const parsed = Date.parse(value);
    return { ms: Number.isFinite(parsed) ? parsed : 0, allDay: false };
  }

  const y = Number(dt[1]), mo = Number(dt[2]), d = Number(dt[3]);
  const h = Number(dt[4]), mi = Number(dt[5]), s = Number(dt[6]);
  const isUtc = dt[7]?.toUpperCase() === "Z";
  if (isUtc) {
    return { ms: Date.UTC(y, mo - 1, d, h, mi, s), allDay: false, timeZone: "UTC" };
  }

  const tzid = params.TZID;
  const resolvedTz = resolveIanaTimeZone(tzid);
  if (resolvedTz) {
    const guess = Date.UTC(y, mo - 1, d, h, mi, s);
    const off1 = tzOffsetMsAt(guess, resolvedTz);
    if (off1 !== undefined) {
      const off2 = tzOffsetMsAt(guess - off1, resolvedTz);
      return { ms: guess - (off2 ?? off1), allDay: false, timeZone: resolvedTz };
    }
    const fixedOffset = vtimezoneOffsets.get(tzid ?? "") ?? vtimezoneOffsets.get(resolvedTz);
    if (fixedOffset !== undefined) {
      return { ms: guess - fixedOffset, allDay: false, timeZone: resolvedTz };
    }
  }

  return {
    ms: new Date(y, mo - 1, d, h, mi, s, 0).getTime(),
    allDay: false,
    ...(resolvedTz ? { timeZone: resolvedTz } : {}),
  };
}

function parseICalDurationMs(raw: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(raw.trim());
  if (!m) return 3_600_000;
  const sign = m[1] === "-" ? -1 : 1;
  const weeks = Number(m[2] ?? 0);
  const days = Number(m[3] ?? 0);
  const hours = Number(m[4] ?? 0);
  const mins = Number(m[5] ?? 0);
  const secs = Number(m[6] ?? 0);
  return sign * (((weeks * 7 + days) * 86400 + hours * 3600 + mins * 60 + secs) * 1000);
}

function parseVTimezoneOffsetMs(raw: string): number {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(raw.trim());
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 3600 + Number(m[3]) * 60) * 1000;
}

function mapPartStat(raw?: string): ParsedICalAttendee["status"] | undefined {
  switch (raw?.toUpperCase()) {
    case "ACCEPTED": return "accepted";
    case "DECLINED": return "declined";
    case "TENTATIVE": return "tentative";
    case "NEEDS-ACTION": return "needs_action";
    default: return undefined;
  }
}

export function parseICalEvents(
  icsText: string,
  rangeStartMs: number,
  rangeEndMs: number,
): ParsedICalEvent[] {
  const lines = unfoldICalLines(icsText);
  const vtzOffsets = new Map<string, number>();
  const rawEvents: RawVEvent[] = [];

  const stack: string[] = [];
  let curTzId: string | undefined;
  let curEvent: RawVEvent | null = null;

  for (const line of lines) {
    const parsed = parseContentLine(line);
    if (!parsed) continue;
    const { name, params, value } = parsed;

    if (name === "BEGIN") {
      const block = value.trim().toUpperCase();
      stack.push(block);
      if (block === "VEVENT") {
        curEvent = { uid: "", summary: "(无标题)", exdates: [], attendees: [] };
      } else if (block === "VTIMEZONE") {
        curTzId = undefined;
      }
      continue;
    }

    if (name === "END") {
      const block = value.trim().toUpperCase();
      if (block === "VEVENT" && curEvent) {
        rawEvents.push(curEvent);
        curEvent = null;
      }
      stack.pop();
      continue;
    }

    const top = stack[stack.length - 1];
    if (stack.includes("VTIMEZONE") && !stack.includes("VEVENT")) {
      if (name === "TZID") curTzId = value.trim();
      else if (name === "TZOFFSETTO" && curTzId) vtzOffsets.set(curTzId, parseVTimezoneOffsetMs(value));
      continue;
    }

    if (top !== "VEVENT" || !curEvent) continue;
    if (name === "UID") curEvent.uid = value.trim();
    else if (name === "SUMMARY") curEvent.summary = unescapeICalText(value.trim()) || "(无标题)";
    else if (name === "DESCRIPTION") curEvent.description = unescapeICalText(value);
    else if (name === "LOCATION") curEvent.location = unescapeICalText(value.trim());
    else if (name === "DTSTART") curEvent.dtstart = { raw: value.trim(), params };
    else if (name === "DTEND") curEvent.dtend = { raw: value.trim(), params };
    else if (name === "DURATION") curEvent.durationMs = parseICalDurationMs(value);
    else if (name === "RRULE") curEvent.rrule = value.trim();
    else if (name === "EXDATE") {
      for (const item of value.split(",")) {
        if (item.trim()) curEvent.exdates.push({ raw: item.trim(), params });
      }
    } else if (name === "RECURRENCE-ID") curEvent.recurrenceId = { raw: value.trim(), params };
    else if (name === "URL") curEvent.url = value.trim();
    else if (name === "X-GOOGLE-CONFERENCE" || name === "CONFERENCE") {
      if (!curEvent.conferenceUrl && value.trim()) curEvent.conferenceUrl = value.trim();
    } else if (name === "STATUS") {
      const st = value.trim().toUpperCase();
      curEvent.status = st === "TENTATIVE" ? "tentative" : st === "CANCELLED" ? "cancelled" : "confirmed";
    } else if (name === "ORGANIZER") {
      curEvent.organizer = params.CN ? unescapeICalText(params.CN) : value.replace(/^mailto:/i, "").trim();
    } else if (name === "ATTENDEE") {
      const email = value.replace(/^mailto:/i, "").trim();
      curEvent.attendees.push({
        ...(params.CN ? { name: unescapeICalText(params.CN) } : {}),
        ...(email ? { email } : {}),
        ...(mapPartStat(params.PARTSTAT) ? { status: mapPartStat(params.PARTSTAT) } : {}),
      });
    }
  }

  const overrides = new Map<string, { event: RawVEvent; recMs: number }>();
  const masters: RawVEvent[] = [];
  for (const ev of rawEvents) {
    if (ev.recurrenceId && ev.uid) {
      const recMs = parseICalDateTime(ev.recurrenceId.raw, ev.recurrenceId.params, vtzOffsets).ms;
      overrides.set(`${ev.uid}:${recMs}`, { event: ev, recMs });
    } else {
      masters.push(ev);
    }
  }

  const out: ParsedICalEvent[] = [];
  const emitEvent = (
    ev: RawVEvent,
    startMs: number,
    endMs: number,
    allDay: boolean,
    timeZone?: string,
    startDate?: string,
    endDate?: string,
    extra?: { isRecurring?: boolean; occurrenceStartMs?: number },
  ) => {
    if (ev.status === "cancelled") return;
    if (endMs > startMs ? (endMs <= rangeStartMs || startMs >= rangeEndMs) : (startMs < rangeStartMs || startMs >= rangeEndMs)) return;
    out.push({
      uid: ev.uid || `${startMs}`,
      summary: ev.summary,
      ...(ev.description ? { description: ev.description } : {}),
      ...(ev.location ? { location: ev.location } : {}),
      startMs,
      endMs,
      allDay,
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      ...(timeZone ? { timeZone } : {}),
      ...(ev.url ? { url: ev.url } : {}),
      ...(ev.conferenceUrl ? { conferenceUrl: ev.conferenceUrl } : {}),
      ...(ev.status ? { status: ev.status } : {}),
      ...(ev.organizer ? { organizer: ev.organizer } : {}),
      ...(ev.attendees.length > 0 ? { attendees: ev.attendees } : {}),
      ...(extra?.isRecurring ? { isRecurring: true } : {}),
      ...(extra?.occurrenceStartMs !== undefined ? { occurrenceStartMs: extra.occurrenceStartMs } : {}),
    });
  };

  const consumedOverrides = new Set<string>();
  for (const ev of masters) {
    if (!ev.dtstart) continue;
    const startParsed = parseICalDateTime(ev.dtstart.raw, ev.dtstart.params, vtzOffsets);
    const endParsed = ev.dtend ? parseICalDateTime(ev.dtend.raw, ev.dtend.params, vtzOffsets) : undefined;
    const defaultDur = startParsed.allDay ? 86_400_000 : 3_600_000;
    const durationMs = endParsed ? Math.max(0, endParsed.ms - startParsed.ms) : (ev.durationMs ?? defaultDur);

    if (!ev.rrule) {
      emitEvent(ev, startParsed.ms, startParsed.ms + durationMs, startParsed.allDay, startParsed.timeZone, startParsed.dateIso, endParsed?.dateIso);
      continue;
    }

    const exSet = new Set(ev.exdates.map((ex) => parseICalDateTime(ex.raw, ex.params, vtzOffsets).ms));
    const adapter = makeRRuleTimeAdapter(startParsed.allDay, startParsed.timeZone, ev.dtstart.params.TZID, vtzOffsets);
    const parseUntil = (raw: string): number => {
      const m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw.trim());
      if (m) {
        const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
        return adapter ? adapter.toMs(y, mo, d, 23, 59, 59) + 999 : new Date(y, mo - 1, d, 23, 59, 59, 999).getTime();
      }
      return parseICalDateTime(raw, startParsed.timeZone ? { TZID: startParsed.timeZone } : {}, vtzOffsets).ms;
    };
    const occStarts = expandRRuleOccurrences(
      startParsed.ms,
      startParsed.allDay,
      ev.rrule,
      rangeStartMs,
      rangeEndMs,
      durationMs,
      exSet,
      parseUntil,
      adapter,
    );
    for (const occStart of occStarts) {
      const ovKey = ev.uid ? `${ev.uid}:${occStart}` : undefined;
      const entry = ovKey ? overrides.get(ovKey) : undefined;
      if (entry) {
        consumedOverrides.add(ovKey!);
        const override = entry.event;
        if (override.status === "cancelled") continue;
        if (override.dtstart) {
          const oStart = parseICalDateTime(override.dtstart.raw, override.dtstart.params, vtzOffsets);
          const oEnd = override.dtend ? parseICalDateTime(override.dtend.raw, override.dtend.params, vtzOffsets) : undefined;
          const oDur = oEnd ? Math.max(0, oEnd.ms - oStart.ms) : (override.durationMs ?? durationMs);
          emitEvent(override, oStart.ms, oStart.ms + oDur, oStart.allDay, oStart.timeZone, oStart.dateIso, oEnd?.dateIso, {
            isRecurring: true,
            occurrenceStartMs: occStart,
          });
        }
      } else {
        const d = new Date(occStart);
        const occEnd = new Date(occStart + durationMs);
        emitEvent(
          ev,
          occStart,
          occStart + durationMs,
          startParsed.allDay,
          startParsed.timeZone,
          startParsed.allDay ? formatDateIso(d.getFullYear(), d.getMonth() + 1, d.getDate()) : undefined,
          startParsed.allDay ? formatDateIso(occEnd.getFullYear(), occEnd.getMonth() + 1, occEnd.getDate()) : undefined,
          { isRecurring: true, occurrenceStartMs: occStart },
        );
      }
    }
  }

  for (const [ovKey, { event: ov, recMs }] of overrides) {
    if (consumedOverrides.has(ovKey) || ov.status === "cancelled" || !ov.dtstart) continue;
    const oStart = parseICalDateTime(ov.dtstart.raw, ov.dtstart.params, vtzOffsets);
    const oEnd = ov.dtend ? parseICalDateTime(ov.dtend.raw, ov.dtend.params, vtzOffsets) : undefined;
    const oDur = oEnd ? Math.max(0, oEnd.ms - oStart.ms) : (ov.durationMs ?? (oStart.allDay ? 86_400_000 : 3_600_000));
    emitEvent(ov, oStart.ms, oStart.ms + oDur, oStart.allDay, oStart.timeZone, oStart.dateIso, oEnd?.dateIso, {
      isRecurring: true,
      occurrenceStartMs: recMs,
    });
  }

  return out;
}

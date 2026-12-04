/** Zero-dependency RFC 5545 RRULE occurrence expander. */

const WEEKDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const MAX_RRULE_INSTANCES = 1000;
const MAX_RRULE_ITERATIONS = 5000;

function parseByDaySpec(token: string): { nth?: number; day: number } | null {
  const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(token.trim());
  if (!m) return null;
  const day = WEEKDAY_MAP[m[2]!.toUpperCase()];
  if (day === undefined) return null;
  return { ...(m[1] ? { nth: Number(m[1]) } : {}), day };
}

export interface ZonedDateParts {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number; // 1..31
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekday: number; // 0=SU..6=SA
}

export interface RRuleTimeAdapter {
  fromMs(ms: number): ZonedDateParts;
  toMs(year: number, month: number, day: number, hour: number, minute: number, second: number): number;
}

export function tzOffsetMsAt(utcGuessMs: number, timeZone: string): number | undefined {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = dtf.formatToParts(new Date(utcGuessMs));
    const map: Record<string, number> = {};
    for (const part of parts) {
      if (part.type !== "literal") map[part.type] = Number(part.value);
    }
    const hour = map.hour === 24 ? 0 : (map.hour ?? 0);
    const asUtc = Date.UTC(
      map.year ?? 1970,
      (map.month ?? 1) - 1,
      map.day ?? 1,
      hour,
      map.minute ?? 0,
      map.second ?? 0,
    );
    return asUtc - utcGuessMs;
  } catch {
    return undefined;
  }
}

export function makeRRuleTimeAdapter(
  allDay: boolean,
  resolvedTz?: string,
  rawTzid?: string,
  vtzOffsets?: ReadonlyMap<string, number>,
): RRuleTimeAdapter | undefined {
  if (allDay) return undefined;
  if (resolvedTz === "UTC") {
    return {
      fromMs: (ms) => {
        const d = new Date(ms);
        return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), weekday: d.getUTCDay() };
      },
      toMs: (y, mo, d, h, mi, s) => Date.UTC(y, mo - 1, d, h, mi, s),
    };
  }
  if (resolvedTz && tzOffsetMsAt(0, resolvedTz) !== undefined) {
    return {
      fromMs: (ms) => {
        const off = tzOffsetMsAt(ms, resolvedTz) ?? 0;
        const u = new Date(ms + off);
        return { year: u.getUTCFullYear(), month: u.getUTCMonth() + 1, day: u.getUTCDate(), hour: u.getUTCHours(), minute: u.getUTCMinutes(), second: u.getUTCSeconds(), weekday: u.getUTCDay() };
      },
      toMs: (y, mo, d, h, mi, s) => {
        const guess = Date.UTC(y, mo - 1, d, h, mi, s);
        const off1 = tzOffsetMsAt(guess, resolvedTz) ?? 0;
        const off2 = tzOffsetMsAt(guess - off1, resolvedTz);
        return guess - (off2 ?? off1);
      },
    };
  }
  const fixed = vtzOffsets?.get(rawTzid ?? "") ?? vtzOffsets?.get(resolvedTz ?? "");
  if (fixed !== undefined) {
    return {
      fromMs: (ms) => {
        const u = new Date(ms + fixed);
        return { year: u.getUTCFullYear(), month: u.getUTCMonth() + 1, day: u.getUTCDate(), hour: u.getUTCHours(), minute: u.getUTCMinutes(), second: u.getUTCSeconds(), weekday: u.getUTCDay() };
      },
      toMs: (y, mo, d, h, mi, s) => Date.UTC(y, mo - 1, d, h, mi, s) - fixed,
    };
  }
  return undefined;
}

const LOCAL_TIME_ADAPTER: RRuleTimeAdapter = {
  fromMs(ms) {
    const d = new Date(ms);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      weekday: d.getDay(),
    };
  },
  toMs(year, month, day, hour, minute, second) {
    return new Date(year, month - 1, day, hour, minute, second, 0).getTime();
  },
};

function expandStepDate(baseYear: number, baseMonth: number, baseDay: number): { year: number; month: number; day: number; weekday: number } {
  const u = new Date(Date.UTC(baseYear, baseMonth - 1, baseDay));
  return {
    year: u.getUTCFullYear(),
    month: u.getUTCMonth() + 1,
    day: u.getUTCDate(),
    weekday: u.getUTCDay(),
  };
}

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function expandRRuleOccurrences(
  baseStartMs: number,
  allDay: boolean,
  rruleRaw: string,
  rangeStartMs: number,
  rangeEndMs: number,
  durationMs: number,
  exdateSet: ReadonlySet<number>,
  parseDateFn: (raw: string) => number,
  tzAdapter: RRuleTimeAdapter = LOCAL_TIME_ADAPTER,
): number[] {
  const fields: Record<string, string> = {};
  for (const part of rruleRaw.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) fields[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
  }
  const freq = fields.FREQ?.toUpperCase();
  if (!freq) return [baseStartMs];
  const interval = Math.max(1, Number(fields.INTERVAL ?? 1) || 1);
  const count = fields.COUNT
    ? Math.min(MAX_RRULE_INSTANCES, Math.max(1, Number(fields.COUNT) || 1))
    : undefined;
  const untilMs = fields.UNTIL ? parseDateFn(fields.UNTIL) : undefined;
  const effectiveEnd = untilMs !== undefined ? Math.min(rangeEndMs, untilMs) : rangeEndMs;

  const byDay = fields.BYDAY
    ? fields.BYDAY.split(",").map(parseByDaySpec).filter((x): x is NonNullable<typeof x> => Boolean(x))
    : undefined;
  const byMonthDay = fields.BYMONTHDAY
    ? fields.BYMONTHDAY.split(",").map(Number).filter(Number.isFinite)
    : undefined;
  const byMonth = fields.BYMONTH
    ? fields.BYMONTH.split(",").map(Number).filter(Number.isFinite)
    : undefined;

  const base = tzAdapter.fromMs(baseStartMs);
  const bh = allDay ? 0 : base.hour;
  const bmi = allDay ? 0 : base.minute;
  const bs = allDay ? 0 : base.second;
  const results: number[] = [];
  let emitted = 0;

  const overlapsRange = (candidateMs: number): boolean => {
    const candEnd = candidateMs + durationMs;
    if (candEnd > candidateMs) {
      return candEnd > rangeStartMs && candidateMs < rangeEndMs;
    }
    return candidateMs >= rangeStartMs && candidateMs < rangeEndMs;
  };

  const tryPush = (candidateMs: number): boolean => {
    if (candidateMs < baseStartMs) return true;
    if (untilMs !== undefined && candidateMs > untilMs) return false;
    if (count !== undefined && emitted >= count) return false;
    emitted++;
    if (!exdateSet.has(candidateMs) && overlapsRange(candidateMs) && candidateMs <= effectiveEnd) {
      results.push(candidateMs);
    }
    return emitted < MAX_RRULE_INSTANCES && candidateMs <= effectiveEnd;
  };

  const monthByDayCandidates = (year: number, month: number): number[] => {
    const dim = daysInUtcMonth(year, month);
    const candidates: number[] = [];
    if (byDay?.length) {
      for (const spec of byDay) {
        const matching: number[] = [];
        for (let dayNum = 1; dayNum <= dim; dayNum++) {
          if (new Date(Date.UTC(year, month - 1, dayNum)).getUTCDay() === spec.day) {
            matching.push(tzAdapter.toMs(year, month, dayNum, bh, bmi, bs));
          }
        }
        if (spec.nth === undefined) candidates.push(...matching);
        else if (spec.nth > 0 && matching[spec.nth - 1] !== undefined) candidates.push(matching[spec.nth - 1]!);
        else if (spec.nth < 0 && matching[matching.length + spec.nth] !== undefined) {
          candidates.push(matching[matching.length + spec.nth]!);
        }
      }
    } else {
      const doms = byMonthDay?.length ? byMonthDay : [base.day];
      for (const dom of doms) {
        const actual = dom < 0 ? dim + 1 + dom : dom;
        if (actual >= 1 && actual <= dim) {
          candidates.push(tzAdapter.toMs(year, month, actual, bh, bmi, bs));
        }
      }
    }
    return candidates.sort((a, b) => a - b);
  };

  let step = 0;
  while (step < MAX_RRULE_ITERATIONS) {
    if (freq === "DAILY") {
      const d = expandStepDate(base.year, base.month, base.day + step * interval);
      if (!tryPush(tzAdapter.toMs(d.year, d.month, d.day, bh, bmi, bs))) break;
    } else if (freq === "WEEKLY") {
      const anchor = expandStepDate(base.year, base.month, base.day - base.weekday + step * interval * 7);
      const targetDays = byDay?.length ? byDay.map((x) => x.day).sort((a, b) => a - b) : [base.weekday];
      let keepGoing = true;
      for (const wd of targetDays) {
        const d = expandStepDate(anchor.year, anchor.month, anchor.day + wd);
        if (!tryPush(tzAdapter.toMs(d.year, d.month, d.day, bh, bmi, bs))) {
          keepGoing = false;
          break;
        }
      }
      if (!keepGoing) break;
    } else if (freq === "MONTHLY") {
      const ym = new Date(Date.UTC(base.year, base.month - 1 + step * interval, 1));
      const y = ym.getUTCFullYear();
      const mo = ym.getUTCMonth() + 1;
      let keepGoing = true;
      for (const c of monthByDayCandidates(y, mo)) {
        if (!tryPush(c)) {
          keepGoing = false;
          break;
        }
      }
      if (
        !keepGoing &&
        (emitted >= MAX_RRULE_INSTANCES || count !== undefined || untilMs !== undefined || ym.getTime() > effectiveEnd)
      ) {
        break;
      }
    } else if (freq === "YEARLY") {
      const year = base.year + step * interval;
      const months = byMonth?.length ? [...byMonth].sort((a, b) => a - b) : [base.month];
      let keepGoing = true;
      for (const mo of months) {
        for (const c of monthByDayCandidates(year, mo)) {
          if (!tryPush(c)) {
            keepGoing = false;
            break;
          }
        }
        if (!keepGoing) break;
      }
      if (
        !keepGoing &&
        (emitted >= MAX_RRULE_INSTANCES || count !== undefined || untilMs !== undefined || Date.UTC(year, 0, 1) > effectiveEnd)
      ) {
        break;
      }
    } else {
      tryPush(baseStartMs);
      break;
    }
    step++;
  }
  return results;
}

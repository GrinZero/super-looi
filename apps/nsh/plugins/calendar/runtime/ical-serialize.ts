/** Zero-dependency RFC 5545 VEVENT serializer for CalDAV PUT operations. */

export function escapeICalText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function foldLine(line: string): string {
  if (line.length <= 75) return line;
  const chunks: string[] = [line.slice(0, 75)];
  for (let i = 75; i < line.length; i += 74) {
    chunks.push(` ${line.slice(i, i + 74)}`);
  }
  return chunks.join("\r\n");
}

function formatUtcStamp(ms: number): string {
  const d = new Date(ms);
  return (
    String(d.getUTCFullYear()).padStart(4, "0") +
    String(d.getUTCMonth() + 1).padStart(2, "0") +
    String(d.getUTCDate()).padStart(2, "0") +
    "T" +
    String(d.getUTCHours()).padStart(2, "0") +
    String(d.getUTCMinutes()).padStart(2, "0") +
    String(d.getUTCSeconds()).padStart(2, "0") +
    "Z"
  );
}

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  return (
    String(d.getFullYear()).padStart(4, "0") +
    String(d.getMonth() + 1).padStart(2, "0") +
    String(d.getDate()).padStart(2, "0")
  );
}

export function serializeVEvent(input: {
  readonly uid: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay?: boolean;
  readonly description?: string;
  readonly location?: string;
  readonly nowMs?: number;
}): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Super LOOI//Calendar Hub//EN",
    "BEGIN:VEVENT",
    `UID:${input.uid}`,
    `DTSTAMP:${formatUtcStamp(input.nowMs ?? Date.now())}`,
  ];
  if (input.allDay) {
    const startStr = formatLocalDate(input.startMs);
    const endMs = Math.max(input.endMs, input.startMs + 86_400_000);
    lines.push(`DTSTART;VALUE=DATE:${startStr}`);
    lines.push(`DTEND;VALUE=DATE:${formatLocalDate(endMs)}`);
  } else {
    lines.push(`DTSTART:${formatUtcStamp(input.startMs)}`);
    lines.push(`DTEND:${formatUtcStamp(Math.max(input.endMs, input.startMs))}`);
  }
  lines.push(`SUMMARY:${escapeICalText(input.title)}`);
  if (input.description) lines.push(`DESCRIPTION:${escapeICalText(input.description)}`);
  if (input.location) lines.push(`LOCATION:${escapeICalText(input.location)}`);
  lines.push("END:VEVENT", "END:VCALENDAR", "");
  return lines.map(foldLine).join("\r\n");
}

function unfoldLines(icsText: string): string[] {
  return icsText
    .replace(/\r\n[ \t]/g, "")
    .replace(/\n[ \t]/g, "")
    .split(/\r\n|\n/)
    .filter((l) => l.length > 0);
}

function propKey(line: string): string {
  const m = /^([A-Za-z0-9-]+)(?:[;:])/.exec(line);
  return m ? m[1]!.toUpperCase() : "";
}

function propValue(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') inQuotes = !inQuotes;
    else if (line[i] === ":" && !inQuotes) return line.slice(i + 1).trim();
  }
  return "";
}

function splitTopVEvents(lines: readonly string[]): {
  header: string[];
  vevents: string[][];
} {
  const header: string[] = [];
  const vevents: string[][] = [];
  let inEvent = false;
  let current: string[] = [];
  let depth = 0;

  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === "BEGIN:VCALENDAR" || upper === "END:VCALENDAR") {
      if (upper === "BEGIN:VCALENDAR" && !header.some((l) => l.toUpperCase() === "BEGIN:VCALENDAR")) {
        header.push(line);
      }
      continue;
    }
    if (upper === "BEGIN:VEVENT" && !inEvent) {
      inEvent = true;
      depth = 1;
      current = [line];
      continue;
    }
    if (inEvent) {
      current.push(line);
      if (upper.startsWith("BEGIN:")) depth++;
      else if (upper.startsWith("END:")) {
        depth--;
        if (depth === 0 && upper === "END:VEVENT") {
          vevents.push(current);
          inEvent = false;
        }
      }
    } else {
      header.push(line);
    }
  }
  if (!header.some((l) => l.toUpperCase() === "BEGIN:VCALENDAR")) header.unshift("BEGIN:VCALENDAR");
  return { header, vevents };
}

function formatDateRangeLines(input: {
  startMs: number;
  endMs: number;
  allDay?: boolean;
}): { dtstart: string; dtend: string } {
  if (input.allDay) {
    const endMs = Math.max(input.endMs, input.startMs + 86_400_000);
    return {
      dtstart: `DTSTART;VALUE=DATE:${formatLocalDate(input.startMs)}`,
      dtend: `DTEND;VALUE=DATE:${formatLocalDate(endMs)}`,
    };
  }
  return {
    dtstart: `DTSTART:${formatUtcStamp(input.startMs)}`,
    dtend: `DTEND:${formatUtcStamp(Math.max(input.endMs, input.startMs))}`,
  };
}

function patchSingleVEventLines(
  veventLines: readonly string[],
  input: {
    title: string;
    startMs: number;
    endMs: number;
    allDay?: boolean;
    description?: string;
    location?: string;
    nowMs: number;
  },
): string[] {
  const replaced = new Set(["DTSTAMP", "DTSTART", "DTEND", "DURATION", "SUMMARY", "DESCRIPTION", "LOCATION"]);
  const preserved: string[] = [];
  let alarmDepth = 0;
  for (const line of veventLines) {
    const u = line.trim().toUpperCase();
    if (u === "BEGIN:VEVENT" || u === "END:VEVENT") continue;
    if (u === "BEGIN:VALARM") alarmDepth++;
    if (alarmDepth > 0 || !replaced.has(propKey(line))) {
      preserved.push(line);
    }
    if (u === "END:VALARM" && alarmDepth > 0) alarmDepth--;
  }
  const { dtstart, dtend } = formatDateRangeLines(input);
  const out = [
    "BEGIN:VEVENT",
    `DTSTAMP:${formatUtcStamp(input.nowMs)}`,
    dtstart,
    dtend,
    `SUMMARY:${escapeICalText(input.title)}`,
    ...(input.description !== undefined ? [`DESCRIPTION:${escapeICalText(input.description)}`] : []),
    ...(input.location !== undefined ? [`LOCATION:${escapeICalText(input.location)}`] : []),
    ...preserved,
    "END:VEVENT",
  ];
  return out;
}

function formatRecurrenceStamp(ms: number, allDay?: boolean): string {
  return allDay ? `RECURRENCE-ID;VALUE=DATE:${formatLocalDate(ms)}` : `RECURRENCE-ID:${formatUtcStamp(ms)}`;
}

/** Patch an existing CalDAV `.ics` resource in-place while preserving ATTENDEE, VALARM, VTIMEZONE, and RRULE series. */
export function patchICalResource(
  existingIcs: string,
  input: {
    readonly uid: string;
    readonly occurrenceStartMs?: number;
    readonly isRecurring?: boolean;
    readonly title: string;
    readonly startMs: number;
    readonly endMs: number;
    readonly allDay?: boolean;
    readonly description?: string;
    readonly location?: string;
    readonly nowMs?: number;
  },
): string {
  const nowMs = input.nowMs ?? Date.now();
  const { header, vevents } = splitTopVEvents(unfoldLines(existingIcs));
  const masterIdx = vevents.findIndex(
    (lines) =>
      lines.some((l) => propKey(l) === "UID" && propValue(l) === input.uid) &&
      !lines.some((l) => propKey(l) === "RECURRENCE-ID"),
  );
  if (masterIdx < 0) return serializeVEvent(input);

  const masterLines = vevents[masterIdx]!;
  const hasRRule = masterLines.some((l) => propKey(l) === "RRULE") || Boolean(input.isRecurring);
  if (!hasRRule || input.occurrenceStartMs === undefined) {
    const nextEvents = vevents.map((lines, i) =>
      i === masterIdx ? patchSingleVEventLines(lines, { ...input, nowMs }) : [...lines],
    );
    return [...header, ...nextEvents.flat(), "END:VCALENDAR", ""].map(foldLine).join("\r\n");
  }

  const targetRecLine = formatRecurrenceStamp(input.occurrenceStartMs, input.allDay);
  const recValue = propValue(targetRecLine);
  const overrideIdx = vevents.findIndex(
    (lines) =>
      lines.some((l) => propKey(l) === "UID" && propValue(l) === input.uid) &&
      lines.some((l) => propKey(l) === "RECURRENCE-ID" && propValue(l) === recValue),
  );
  const nextEvents = vevents.map((l) => [...l]);
  if (overrideIdx >= 0) {
    nextEvents[overrideIdx] = patchSingleVEventLines(nextEvents[overrideIdx]!, { ...input, nowMs });
  } else {
    const template = patchSingleVEventLines(masterLines.filter((l) => propKey(l) !== "RRULE" && propKey(l) !== "EXDATE"), {
      ...input,
      nowMs,
    });
    template.splice(template.length - 1, 0, targetRecLine);
    nextEvents.push(template);
  }
  return [...header, ...nextEvents.flat(), "END:VCALENDAR", ""].map(foldLine).join("\r\n");
}

/** Exclude one occurrence of a recurring CalDAV event using `EXDATE` instead of deleting the entire series. */
export function excludeICalOccurrence(
  existingIcs: string,
  uid: string,
  occurrenceStartMs: number,
  allDay?: boolean,
): { readonly action: "delete" } | { readonly action: "put"; readonly ics: string } {
  const { header, vevents } = splitTopVEvents(unfoldLines(existingIcs));
  const masterIdx = vevents.findIndex(
    (lines) =>
      lines.some((l) => propKey(l) === "UID" && propValue(l) === uid) &&
      !lines.some((l) => propKey(l) === "RECURRENCE-ID"),
  );
  const hasSeries = masterIdx >= 0 && vevents[masterIdx]!.some((l) => propKey(l) === "RRULE");
  if (!hasSeries) return { action: "delete" };

  const exLine = allDay
    ? `EXDATE;VALUE=DATE:${formatLocalDate(occurrenceStartMs)}`
    : `EXDATE:${formatUtcStamp(occurrenceStartMs)}`;
  const exVal = propValue(exLine);
  const nextEvents: string[][] = [];
  for (let i = 0; i < vevents.length; i++) {
    const block = [...vevents[i]!];
    if (i === masterIdx) {
      if (!block.some((l) => propKey(l) === "EXDATE" && propValue(l).includes(exVal))) {
        block.splice(block.length - 1, 0, exLine);
      }
      nextEvents.push(block);
    } else {
      const isMatchingOverride =
        block.some((l) => propKey(l) === "UID" && propValue(l) === uid) &&
        block.some((l) => propKey(l) === "RECURRENCE-ID" && propValue(l) === exVal);
      if (!isMatchingOverride) nextEvents.push(block);
    }
  }
  const ics = [...header, ...nextEvents.flat(), "END:VCALENDAR", ""].map(foldLine).join("\r\n");
  return { action: "put", ics };
}

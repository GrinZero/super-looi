import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { bool, compile, num, obj, oneOf, opt, str, type CoercingValidator } from "@earendil-works/pi-schema";
import type { PluginContext, PluginTaskContext } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginVoiceTool, ToolCallBailResult } from "../../../runtime/plugins/shared-types.js";
import type { CalendarEvent, CalendarHubService, CalendarRsvpStatus } from "../contracts.js";
import type { CalendarHub } from "./hub.js";
import { makeCalendarError } from "./providers/types.js";

const CALENDAR_SKILL_MD = `---
name: calendar
description: Query, check availability, create, update, RSVP, and display the full-screen stage view across System, Google, Feishu, CalDAV, and ICS calendars.
---
Use calendar tools instead of bash/network probes when handling user schedule requests:
- Read tools: \`calendar_list_calendars\`, \`calendar_list_events\`, \`calendar_get_event\`, \`calendar_check_availability\`, \`calendar_open_stage\`.
- Write tools: \`calendar_create_event\`, \`calendar_update_event\`, \`calendar_delete_event\`, \`calendar_rsvp_event\`.
Always interpret relative dates ("今天", "明天", "下周二") against the current local clock and convert to explicit ISO-8601 timestamps with local offset.
When \`sourceErrors\` is non-empty in a read response, mention which calendar source failed and preserve its code/reason instead of claiming the user is completely free.
`;

export function writeCalendarSkillFile(ctx: PluginContext<any>): string {
  const dir = path.join(ctx.paths.dataDir, "skills", "calendar");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  fs.writeFileSync(filePath, CALENDAR_SKILL_MD, "utf8");
  return filePath;
}

const WRITE_TOOL_NAMES = new Set([
  "calendar_create_event",
  "calendar_update_event",
  "calendar_delete_event",
  "calendar_rsvp_event",
]);

export function evaluateCalendarToolGuard(call: {
  readonly toolName: string;
  readonly approvalMode: string;
  readonly arguments: Record<string, unknown>;
  readonly scheduleExecutionPolicy?: "check_only" | "authorized_action";
}): ToolCallBailResult {
  if (!call.toolName.startsWith("calendar_")) return undefined;
  if (!WRITE_TOOL_NAMES.has(call.toolName)) return { decision: "allow" };
  if (call.scheduleExecutionPolicy === "check_only") {
    return {
      decision: "deny",
      stage: "calendar.policy",
      code: "ERR_CALENDAR_CHECK_ONLY_DENIED",
      reason: `${call.toolName} is denied under check_only schedule policy`,
    };
  }
  if (call.approvalMode === "ask") {
    return {
      decision: "ask",
      promptPayload: { operation: call.toolName, ...call.arguments },
    };
  }
  return { decision: "allow" };
}

function parseTimeArg(raw: string | undefined, fallbackMs: number, stage: string, fieldName = "timestamp"): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallbackMs;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw makeCalendarError(stage, "ERR_CALENDAR_INVALID_TIME", `Invalid ISO timestamp for ${fieldName}: ${trimmed}`);
  }
  return parsed;
}

function defaultDayBounds(nowMs: number, days = 1): { startMs: number; endMs: number } {
  const d = new Date(nowMs);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  return { startMs: start, endMs: start + days * 86_400_000 - 1 };
}

function summarizeEventsForAi(events: readonly CalendarEvent[]) {
  return events.map((e) => ({
    key: e.key,
    title: e.title,
    start: new Date(e.startMs).toISOString(),
    end: new Date(e.endMs).toISOString(),
    allDay: e.allDay,
    calendar: e.calendarTitle,
    provider: e.provider,
    ...(e.location ? { location: e.location } : {}),
    canEdit: e.canEdit,
    canRsvp: e.canRsvp,
    ...(e.myRsvp ? { myRsvp: e.myRsvp } : {}),
  }));
}

export function formatCalendarContextSlice(events: readonly CalendarEvent[], nowMs: number): string {
  const endMs = nowMs + 24 * 3_600_000;
  const upcoming = events
    .filter((e) => e.status !== "cancelled" && (e.endMs > e.startMs ? e.endMs > nowMs && e.startMs < endMs : e.startMs >= nowMs && e.startMs < endMs))
    .slice(0, 5);
  if (upcoming.length === 0) return "Upcoming 24h calendar: no scheduled events.";
  const lines = upcoming.map((e) => {
    const time = e.allDay
      ? "All-day"
      : `${new Date(e.startMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    return `${time} ${e.title}`;
  });
  const text = `Upcoming 24h calendar (${upcoming.length}): ${lines.join("; ")}`;
  return text.slice(0, 400);
}

const listEventsParams = obj({
  startIso: opt(str({ description: "Range start ISO-8601 timestamp (defaults to start of today)" })),
  endIso: opt(str({ description: "Range end ISO-8601 timestamp (defaults to +7 days)" })),
  keyword: opt(str({ description: "Optional title/location/description filter" })),
  forceRefresh: opt(bool({ description: "Bypass 60s cache and sync from providers" })),
});

const availabilityParams = obj({
  startIso: str({ description: "Window start ISO-8601 timestamp" }),
  endIso: str({ description: "Window end ISO-8601 timestamp" }),
  minSlotMinutes: opt(num({ description: "Minimum free slot minutes (default 30)" })),
});

const createEventParams = obj({
  title: str({ description: "Event title" }),
  startIso: str({ description: "Event start ISO-8601 timestamp" }),
  endIso: opt(str({ description: "Event end ISO-8601 timestamp (defaults to +60m)" })),
  allDay: opt(bool({ description: "Whether this is an all-day event" })),
  location: opt(str({ description: "Event location" })),
  description: opt(str({ description: "Event notes or agenda" })),
  targetSourceId: opt(str({ description: "Optional source ID" })),
  targetCalendarId: opt(str({ description: "Optional calendar ID" })),
});

const updateEventParams = obj({
  eventKey: str({ description: "Exact event key returned by calendar_list_events" }),
  title: opt(str({ description: "Updated title" })),
  startIso: opt(str({ description: "Updated start ISO-8601 timestamp" })),
  endIso: opt(str({ description: "Updated end ISO-8601 timestamp" })),
  location: opt(str({ description: "Updated location" })),
  description: opt(str({ description: "Updated description" })),
});

const keyOnlyParams = obj({
  eventKey: str({ description: "Exact event key returned by calendar_list_events" }),
});

const rsvpParams = obj({
  eventKey: str({ description: "Exact event key returned by calendar_list_events" }),
  status: oneOf(["accepted", "declined", "tentative"]),
});

const openStageParams = obj({
  viewMode: opt(str({ description: "today | week" })),
  selectedDateIso: opt(str({ description: "YYYY-MM-DD" })),
});

const emptyParams = obj({});

const listEventsValidator = compile(listEventsParams, { coerce: true });
const availabilityValidator = compile(availabilityParams, { coerce: true });
const createEventValidator = compile(createEventParams, { coerce: true });
const openStageValidator = compile(openStageParams, { coerce: true });

function validateArgs<T>(validator: CoercingValidator<T>, raw: unknown, stage: string): T {
  const res = validator.parse(raw ?? {});
  if (!res.ok) {
    const detail = res.errors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ");
    throw new PluginKernelError({
      stage,
      code: "ERR_CALENDAR_INVALID_ARGUMENT",
      pluginId: "calendar",
      reason: `Invalid tool arguments: ${detail}`,
    });
  }
  return res.value;
}

export function createCalendarTools(
  hub: CalendarHubService & Pick<CalendarHub, "getCachedSnapshot" | "getEventByKey">,
  callbacks: {
    readonly now: () => number;
    readonly onDataMutated: () => Promise<void>;
    readonly onOpenStage: (opts: { viewMode?: "today" | "week"; selectedDateIso?: string }) => void;
  },
): {
  readonly voiceTools: readonly PluginVoiceTool[];
  readonly buildTaskTools: (taskCtx: PluginTaskContext) => readonly AgentTool<any>[];
} {
  const execListEvents = async (args: {
    startIso?: string;
    endIso?: string;
    keyword?: string;
    forceRefresh?: boolean;
  }) => {
    const bounds = defaultDayBounds(callbacks.now(), 7);
    const startMs = parseTimeArg(args.startIso, bounds.startMs, "calendar.tool.list_events", "startIso");
    const endMs = parseTimeArg(args.endIso, bounds.endMs, "calendar.tool.list_events", "endIso");
    const res = await hub.listEvents({
      startMs,
      endMs: Math.max(startMs, endMs),
      keyword: args.keyword,
      forceRefresh: args.forceRefresh,
    });
    return {
      count: res.events.length,
      events: summarizeEventsForAi(res.events),
      sourceErrors: res.sourceErrors,
      syncedAt: res.syncedAt,
    };
  };

  const execAvailability = async (args: { startIso: string; endIso: string; minSlotMinutes?: number }) => {
    const nowMs = callbacks.now();
    const startMs = parseTimeArg(args.startIso, nowMs, "calendar.tool.check_availability", "startIso");
    const endMs = Math.max(
      startMs + 60_000,
      parseTimeArg(args.endIso, startMs + 8 * 3_600_000, "calendar.tool.check_availability", "endIso"),
    );
    const report = await hub.checkAvailability({
      startMs,
      endMs,
      minSlotMinutes: args.minSlotMinutes,
    });
    return {
      busy: report.busy.map((b) => ({
        title: b.title,
        calendar: b.calendarTitle,
        start: new Date(b.startMs).toISOString(),
        end: new Date(b.endMs).toISOString(),
      })),
      freeSlots: report.freeSlots.map((s) => ({
        start: new Date(s.startMs).toISOString(),
        end: new Date(s.endMs).toISOString(),
        durationMinutes: s.durationMinutes,
      })),
      sourceErrors: report.sourceErrors,
    };
  };

  const execCreate = async (args: {
    title: string;
    startIso: string;
    endIso?: string;
    allDay?: boolean;
    location?: string;
    description?: string;
    targetSourceId?: string;
    targetCalendarId?: string;
  }) => {
    const startMs = parseTimeArg(args.startIso, callbacks.now(), "calendar.tool.create_event", "startIso");
    const defaultEnd = args.allDay ? startMs + 86_400_000 : startMs + 3_600_000;
    const endMs = parseTimeArg(args.endIso, defaultEnd, "calendar.tool.create_event", "endIso");
    const created = await hub.createEvent({
      title: args.title,
      startMs,
      endMs,
      allDay: args.allDay,
      location: args.location,
      description: args.description,
      targetSourceId: args.targetSourceId,
      targetCalendarId: args.targetCalendarId,
    });
    await callbacks.onDataMutated();
    return { created: summarizeEventsForAi([created])[0] };
  };

  const execOpenStage = async (args: { viewMode?: string; selectedDateIso?: string }) => {
    const viewMode = args.viewMode === "week" ? "week" : args.viewMode === "today" ? "today" : undefined;
    callbacks.onOpenStage({
      ...(viewMode ? { viewMode } : {}),
      ...(args.selectedDateIso ? { selectedDateIso: args.selectedDateIso } : {}),
    });
    return { opened: true, viewMode: viewMode ?? "today" };
  };

  const voiceTools: PluginVoiceTool[] = [
    {
      name: "calendar_list_events",
      description: "Query user's aggregated calendar events across System, Google, Feishu, CalDAV, and ICS sources.",
      parametersJsonSchema: listEventsParams,
      execute: async (raw) => execListEvents(validateArgs(listEventsValidator, raw, "calendar.voice.list_events") as any),
    },
    {
      name: "calendar_check_availability",
      description: "Check busy conflicts and free time slots across all enabled calendars.",
      parametersJsonSchema: availabilityParams,
      execute: async (raw) => execAvailability(validateArgs(availabilityValidator, raw, "calendar.voice.check_availability") as any),
    },
    {
      name: "calendar_create_event",
      description: "Create a new calendar event on the default or specified writable calendar.",
      parametersJsonSchema: createEventParams,
      execute: async (raw) => execCreate(validateArgs(createEventValidator, raw, "calendar.voice.create_event") as any),
    },
    {
      name: "calendar_open_stage",
      description: "Open the full-screen Stage calendar agenda view on the device display.",
      parametersJsonSchema: openStageParams,
      execute: async (raw) => execOpenStage(validateArgs(openStageValidator, raw, "calendar.voice.open_stage") as any),
    },
  ];

  const jsonResult = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: value,
  });

  const buildTaskTools = (_taskCtx: PluginTaskContext): readonly AgentTool<any>[] => [
    {
      name: "calendar_list_calendars",
      label: "List Calendars",
      description: "List all calendars across configured sources with readOnly and enabled status.",
      parameters: emptyParams,
      execute: async () => jsonResult(await hub.listCalendars()),
    },
    {
      name: "calendar_list_events",
      label: "List Calendar Events",
      description: "Query events across all enabled calendars within a time range.",
      parameters: listEventsParams,
      execute: async (_id, params) => jsonResult(await execListEvents(params as any)),
    },
    {
      name: "calendar_get_event",
      label: "Get Calendar Event",
      description: "Get full details (attendees, description, RSVP status) for a cached eventKey.",
      parameters: keyOnlyParams,
      execute: async (_id, params) => {
        const key = (params as { eventKey: string }).eventKey;
        const found = hub.getEventByKey(key);
        if (!found) {
          throw makeCalendarError("calendar.tool.get_event", "ERR_CALENDAR_EVENT_NOT_FOUND", `Event not found in cache: ${key}`);
        }
        return jsonResult(found);
      },
    },
    {
      name: "calendar_check_availability",
      label: "Check Calendar Availability",
      description: "Compute busy blocks and free time slots across all enabled calendars.",
      parameters: availabilityParams,
      execute: async (_id, params) => jsonResult(await execAvailability(params as any)),
    },
    {
      name: "calendar_create_event",
      label: "Create Calendar Event",
      description: "Create a new calendar event.",
      parameters: createEventParams,
      execute: async (_id, params) => jsonResult(await execCreate(params as any)),
    },
    {
      name: "calendar_update_event",
      label: "Update Calendar Event",
      description: "Update an existing editable calendar event.",
      parameters: updateEventParams,
      execute: async (_id, params) => {
        const p = params as { eventKey: string; title?: string; startIso?: string; endIso?: string; location?: string; description?: string };
        const updated = await hub.updateEvent(p.eventKey, {
          ...(p.title !== undefined ? { title: p.title } : {}),
          ...(p.location !== undefined ? { location: p.location } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.startIso?.trim() ? { startMs: parseTimeArg(p.startIso, 0, "calendar.tool.update_event", "startIso") } : {}),
          ...(p.endIso?.trim() ? { endMs: parseTimeArg(p.endIso, 0, "calendar.tool.update_event", "endIso") } : {}),
        });
        await callbacks.onDataMutated();
        return jsonResult(updated);
      },
    },
    {
      name: "calendar_delete_event",
      label: "Delete Calendar Event",
      description: "Delete an editable calendar event by eventKey.",
      parameters: keyOnlyParams,
      execute: async (_id, params) => {
        const { eventKey } = params as { eventKey: string };
        await hub.deleteEvent(eventKey);
        await callbacks.onDataMutated();
        return jsonResult({ deleted: true, eventKey });
      },
    },
    {
      name: "calendar_rsvp_event",
      label: "RSVP Calendar Event",
      description: "Reply to an invitation (accepted, declined, or tentative).",
      parameters: rsvpParams,
      execute: async (_id, params) => {
        const p = params as { eventKey: string; status: CalendarRsvpStatus };
        const updated = await hub.rsvpEvent(p.eventKey, p.status);
        await callbacks.onDataMutated();
        return jsonResult(updated);
      },
    },
    {
      name: "calendar_open_stage",
      label: "Open Calendar Stage",
      description: "Open the full-screen calendar stage view on the screen.",
      parameters: openStageParams,
      execute: async (_id, params) => jsonResult(await execOpenStage(params as any)),
    },
  ];

  return { voiceTools, buildTaskTools };
}

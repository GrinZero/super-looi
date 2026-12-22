import type { PluginSystemCalendarCapability } from "../../../../runtime/plugins/contracts.js";
import type {
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarInfo,
} from "../../contracts.js";
import { enrichEventMeetingLink } from "../meeting-link.js";
import {
  buildCalendarKey,
  buildEventKey,
  formatIsoDateOnly,
  makeCalendarError,
  type CalendarProvider,
  type CalendarProviderContext,
  type StoredCalendarSource,
} from "./types.js";

function requireSystemCap(
  pctx: CalendarProviderContext,
  stage: string,
  requireWrite = false,
): PluginSystemCalendarCapability {
  const cap = pctx.pluginCtx.calendar;
  if (!cap) {
    throw makeCalendarError(
      stage,
      "ERR_SYSTEM_CALENDAR_UNAVAILABLE",
      "System calendar capability is not available on this host",
    );
  }
  const perm = cap.permissionStatus();
  if (perm === "unavailable") {
    throw makeCalendarError(
      stage,
      "ERR_SYSTEM_CALENDAR_UNAVAILABLE",
      "System calendar is only available on iOS and Android devices",
    );
  }
  if (perm === "denied" || perm === "undetermined") {
    throw makeCalendarError(
      stage,
      "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED",
      perm === "denied"
        ? "System calendar permission denied; enable access in OS settings"
        : "System calendar permission has not been granted yet",
    );
  }
  if (requireWrite && perm === "read_only") {
    throw makeCalendarError(
      stage,
      "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED",
      "System calendar write permission is denied; enable write access in OS settings",
    );
  }
  if (!requireWrite && perm === "write_only") {
    throw makeCalendarError(
      stage,
      "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED",
      "System calendar read permission is required; only write-only permission is granted",
    );
  }
  return cap;
}

export const systemCalendarProvider: CalendarProvider = {
  kind: "system",

  async testConnection(_source, pctx) {
    const cap = requireSystemCap(pctx, "calendar.system.test");
    const cals = await cap.listCalendars();
    const writable = cals.some((c) => !c.readOnly);
    return {
      accountLabel: `${cals.length} 个系统日历`,
      readOnly: !writable,
    };
  },

  async listCalendars(source, pctx) {
    const cap = requireSystemCap(pctx, "calendar.system.listCalendars");
    const rows = await cap.listCalendars();
    return rows.map((cal) => ({
      key: buildCalendarKey(source.id, cal.id),
      sourceId: source.id,
      provider: "system",
      calendarId: cal.id,
      title: cal.title,
      ...(cal.accountName ? { accountLabel: cal.accountName } : {}),
      ...(cal.color ? { color: cal.color } : {}),
      readOnly: cal.readOnly,
      ...(cal.isPrimary ? { isPrimary: true } : {}),
      enabled: true,
    }));
  },

  async listEvents(source, calendars, query, pctx) {
    if (calendars.length === 0) return [];
    const cap = requireSystemCap(pctx, "calendar.system.listEvents");
    const calMap = new Map(calendars.map((c) => [c.calendarId, c]));
    const rows = await cap.listEvents({
      startMs: query.startMs,
      endMs: query.endMs,
      calendarIds: calendars.map((c) => c.calendarId),
    });

    return rows.map((ev): CalendarEvent => {
      const cal = calMap.get(ev.calendarId);
      const occStart = ev.occurrenceStartMs ?? ev.startMs;
      const attendees = ev.attendees;
      const selfFromAttendees = attendees?.find((a) => a.isSelf)?.status;
      const myRsvp = ev.myRsvp ?? selfFromAttendees;
      return enrichEventMeetingLink({
        key: buildEventKey(source.id, ev.calendarId, ev.id, occStart),
        sourceId: source.id,
        provider: "system",
        calendarId: ev.calendarId,
        calendarTitle: cal?.title ?? "系统日历",
        eventId: ev.id,
        title: ev.title,
        ...(ev.description ? { description: ev.description } : {}),
        ...(ev.location ? { location: ev.location } : {}),
        startMs: ev.startMs,
        endMs: ev.endMs,
        allDay: ev.allDay,
        ...(ev.allDay ? { startDate: formatIsoDateOnly(ev.startMs), endDate: formatIsoDateOnly(ev.endMs) } : {}),
        ...(ev.timeZone ? { timeZone: ev.timeZone } : {}),
        ...(ev.url ? { url: ev.url } : {}),
        ...(ev.status ? { status: ev.status } : {}),
        ...(ev.organizer ? { organizer: ev.organizer } : {}),
        ...(attendees ? { attendees } : {}),
        ...(myRsvp ? { myRsvp } : {}),
        canEdit: !(cal?.readOnly ?? false),
        canRsvp: false,
      });
    });
  },

  async createEvent(source, calendar, input: CalendarEventInput, pctx) {
    const cap = requireSystemCap(pctx, "calendar.system.createEvent", true);
    const created = await cap.createEvent({
      calendarId: calendar.calendarId,
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      ...(input.location ? { location: input.location } : {}),
      startMs: input.startMs,
      endMs: input.endMs,
      ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
    });
    return {
      key: buildEventKey(source.id, created.calendarId, created.id, created.startMs),
      sourceId: source.id,
      provider: "system",
      calendarId: created.calendarId,
      calendarTitle: calendar.title,
      eventId: created.id,
      title: created.title,
      ...(created.description ? { description: created.description } : {}),
      ...(created.location ? { location: created.location } : {}),
      startMs: created.startMs,
      endMs: created.endMs,
      allDay: created.allDay,
      ...(created.timeZone ? { timeZone: created.timeZone } : {}),
      canEdit: true,
      canRsvp: false,
    };
  },

  async updateEvent(source, calendar, event, patch: CalendarEventPatch, pctx) {
    const cap = requireSystemCap(pctx, "calendar.system.updateEvent", true);
    const updated = await cap.updateEvent(event.eventId, {
      calendarId: calendar.calendarId,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.location !== undefined ? { location: patch.location } : {}),
      ...(patch.startMs !== undefined ? { startMs: patch.startMs } : {}),
      ...(patch.endMs !== undefined ? { endMs: patch.endMs } : {}),
      ...(patch.allDay !== undefined ? { allDay: patch.allDay } : {}),
      ...(patch.timeZone !== undefined ? { timeZone: patch.timeZone } : {}),
    });
    return {
      ...event,
      key: buildEventKey(source.id, updated.calendarId, updated.id, updated.startMs),
      title: updated.title,
      description: updated.description,
      location: updated.location,
      startMs: updated.startMs,
      endMs: updated.endMs,
      allDay: updated.allDay,
      timeZone: updated.timeZone,
    };
  },

  async deleteEvent(_source, calendar, event, pctx) {
    const cap = requireSystemCap(pctx, "calendar.system.deleteEvent", true);
    await cap.deleteEvent(event.eventId, calendar.calendarId);
  },
};

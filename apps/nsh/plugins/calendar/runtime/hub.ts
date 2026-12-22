import { randomUUID } from "node:crypto";
import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type { FeishuConnectorService } from "../../feishu/contracts.js";
import type {
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarHubService,
  CalendarInfo,
  CalendarReminderConfig,
  CalendarRsvpStatus,
  CalendarSourceConfigInput,
  CalendarSourceFailure,
  CalendarSourceStatus,
  CalendarSourceSummary,
  FreeBusyReport,
} from "../contracts.js";
import {
  buildStoredSource,
  CALENDAR_PROVIDERS,
  chooseWritableCalendar,
  computeFreeBusyReport,
  deriveStatusFromError,
  projectSourceSummaries,
} from "./hub-helpers.js";
import { clearIcsCache } from "./providers/ics.js";
import { enrichEventMeetingLink } from "./meeting-link.js";
import {
  deleteSourceSecrets,
  makeCalendarError,
  type CalendarProvider,
  type CalendarProviderContext,
  type StoredCalendarSource,
} from "./providers/types.js";

const STORAGE_KEYS = {
  sources: "calendar.sources.v1",
  disabledCalendars: "calendar.disabledCalendars.v1",
  defaultWriteTarget: "calendar.defaultWriteTarget.v1",
  reminder: "calendar.reminder.v1",
} as const;

const CACHE_TTL_MS = 60_000;

interface SyncSnapshot {
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
  readonly syncedAtMs: number;
  readonly calendars: readonly CalendarInfo[];
  readonly events: readonly CalendarEvent[];
  readonly sourceErrors: readonly CalendarSourceFailure[];
  readonly rawSourceErrors: readonly CalendarSourceFailure[];
}

interface SourceSyncCache {
  readonly calendars: readonly CalendarInfo[];
  readonly events: readonly CalendarEvent[];
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
  readonly syncedAtMs: number;
}

const REVOKED_OR_UNAVAILABLE_CODES = new Set([
  "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED",
  "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED",
  "ERR_SYSTEM_CALENDAR_UNAVAILABLE",
]);

function isRevokedOrUnavailable(code: string | number | undefined): boolean {
  return typeof code === "string" && REVOKED_OR_UNAVAILABLE_CODES.has(code);
}

function sameEventOccurrence(ev: CalendarEvent, target: CalendarEvent): boolean {
  if (ev.key === target.key) return true;
  if (
    ev.sourceId !== target.sourceId ||
    ev.calendarId !== target.calendarId ||
    ev.eventId !== target.eventId
  ) {
    return false;
  }
  if (target.occurrenceStartMs !== undefined && ev.occurrenceStartMs !== undefined) {
    return ev.occurrenceStartMs === target.occurrenceStartMs;
  }
  return ev.startMs === target.startMs && ev.endMs === target.endMs;
}

function refreshUpdatedMeetingLink(previous: CalendarEvent, returned: CalendarEvent): CalendarEvent {
  // Providers such as system/caldav spread the previous event object on update,
  // which can retain a stale derived meetingUrl when description/location/url changed.
  const inheritsStaleFields = returned.provider === "system" || returned.provider === "caldav";
  const fieldsChanged =
    returned.url !== previous.url ||
    returned.location !== previous.location ||
    returned.description !== previous.description;
  if (inheritsStaleFields && fieldsChanged && previous.meetingUrl && returned.meetingUrl === previous.meetingUrl) {
    const { meetingUrl: _u, meetingPlatform: _p, ...stripped } = returned;
    return enrichEventMeetingLink(stripped);
  }
  return enrichEventMeetingLink(returned);
}

function calendarKeyOf(sourceId: string, calendarId: string): string {
  return `${sourceId}::${encodeURIComponent(calendarId)}`;
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aEnd > bStart && aStart < bEnd;
}

export class CalendarHub implements CalendarHubService {
  private sources: StoredCalendarSource[] = [];
  private disabledCalendars = new Set<string>();
  private defaultWriteTarget?: { sourceId: string; calendarId: string };
  private reminder: CalendarReminderConfig = { enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false };
  private sourceStatus = new Map<
    string,
    { status: CalendarSourceStatus; lastSyncAt?: string; lastError?: CalendarSourceSummary["lastError"] }
  >();
  private lastSuccessfulBySource = new Map<string, SourceSyncCache>();
  private cachedCalendars: CalendarInfo[] = [];
  private cachedEvents: CalendarEvent[] = [];
  private cachedErrors: CalendarSourceFailure[] = [];
  private knownEventsByKey = new Map<string, CalendarEvent>();
  private lastSyncSnapshot?: SyncSnapshot;
  private feishuConnector?: FeishuConnectorService;

  constructor(
    private readonly ctx: PluginContext<any>,
    private readonly options: {
      readonly fetcher?: typeof fetch;
      readonly now?: () => number;
    } = {},
  ) {
    this.loadFromStorage();
  }

  get fetcher(): typeof fetch {
    return this.options.fetcher ?? fetch;
  }

  get now(): () => number {
    return this.options.now ?? Date.now;
  }

  setFeishuConnector(connector: FeishuConnectorService | undefined): void {
    this.feishuConnector = connector;
  }

  getFeishuConnector(): FeishuConnectorService | undefined {
    return this.feishuConnector;
  }

  providerContext(): CalendarProviderContext {
    return {
      pluginCtx: this.ctx,
      fetcher: this.fetcher,
      now: this.now,
      getFeishuConnector: () => this.feishuConnector,
      updateSourceMeta: (sourceId, patch) => {
        const idx = this.sources.findIndex((s) => s.id === sourceId);
        if (idx >= 0) {
          this.sources[idx] = { ...this.sources[idx]!, ...patch };
          this.persistSources();
        }
      },
    };
  }

  private loadFromStorage(): void {
    const rawSources = this.ctx.storage.get<StoredCalendarSource[]>(STORAGE_KEYS.sources);
    if (Array.isArray(rawSources)) {
      this.sources = rawSources;
    } else if (this.ctx.calendar && this.ctx.calendar.permissionStatus() !== "unavailable") {
      this.sources = [{ id: "system-default", provider: "system", label: "系统日历", enabled: true }];
      this.persistSources();
    }
    const disabled = this.ctx.storage.get<string[]>(STORAGE_KEYS.disabledCalendars);
    if (Array.isArray(disabled)) this.disabledCalendars = new Set(disabled);
    const target = this.ctx.storage.get<{ sourceId: string; calendarId: string }>(STORAGE_KEYS.defaultWriteTarget);
    if (target?.sourceId && target?.calendarId) this.defaultWriteTarget = target;
    const rem = this.ctx.storage.get<CalendarReminderConfig>(STORAGE_KEYS.reminder);
    if (rem && typeof rem.enabled === "boolean") {
      this.reminder = {
        enabled: rem.enabled,
        leadMinutes: rem.leadMinutes,
        includeAllDay: Boolean(rem.includeAllDay),
        meetingsOnly: Boolean(rem.meetingsOnly),
      };
    }
  }

  private persistSources(): void {
    this.ctx.storage.set(STORAGE_KEYS.sources, this.sources);
  }

  getReminderConfig(): CalendarReminderConfig {
    return this.reminder;
  }

  saveReminderConfig(config: CalendarReminderConfig): CalendarReminderConfig {
    this.reminder = config;
    this.ctx.storage.set(STORAGE_KEYS.reminder, config);
    return this.reminder;
  }

  getDefaultWriteTarget(): { sourceId: string; calendarId: string } | undefined {
    return this.defaultWriteTarget;
  }

  setDefaultWriteTarget(sourceId: string, calendarId: string): void {
    this.defaultWriteTarget = { sourceId, calendarId };
    this.ctx.storage.set(STORAGE_KEYS.defaultWriteTarget, this.defaultWriteTarget);
  }

  getSource(sourceId: string): StoredCalendarSource | undefined {
    return this.sources.find((s) => s.id === sourceId);
  }

  private recordKnownEvents(events: readonly CalendarEvent[]): void {
    for (const ev of events) {
      if (this.knownEventsByKey.has(ev.key)) this.knownEventsByKey.delete(ev.key);
      this.knownEventsByKey.set(ev.key, ev);
    }
    while (this.knownEventsByKey.size > 1000) {
      const oldestKey = this.knownEventsByKey.keys().next().value;
      if (oldestKey === undefined) break;
      this.knownEventsByKey.delete(oldestKey);
    }
  }

  private clearSourceKnownEvents(sourceId: string): void {
    for (const [k, ev] of this.knownEventsByKey) {
      if (ev.sourceId === sourceId) this.knownEventsByKey.delete(k);
    }
  }

  getEventByKey(eventKey: string): CalendarEvent | undefined {
    return this.cachedEvents.find((e) => e.key === eventKey) ?? this.knownEventsByKey.get(eventKey);
  }

  invalidateCache(): void {
    this.lastSyncSnapshot = undefined;
  }

  upsertSource(input: CalendarSourceConfigInput): StoredCalendarSource {
    const existing = input.id ? this.sources.find((s) => s.id === input.id) : undefined;
    const id = existing?.id ?? (input.provider === "system" ? "system-default" : `${input.provider}-${randomUUID().slice(0, 8)}`);
    if (input.provider === "ics") clearIcsCache(id);
    if (existing) {
      this.clearSourceKnownEvents(existing.id);
      this.lastSuccessfulBySource.delete(existing.id);
      this.sourceStatus.delete(existing.id);
    }
    const next = buildStoredSource(id, input, existing, this.ctx.secrets);
    const idx = this.sources.findIndex((s) => s.id === id);
    if (idx >= 0) this.sources[idx] = next;
    else this.sources.push(next);
    this.persistSources();
    this.invalidateCache();
    return next;
  }

  toggleSource(sourceId: string, enabled: boolean): void {
    const idx = this.sources.findIndex((s) => s.id === sourceId);
    if (idx < 0) return;
    this.sources[idx] = { ...this.sources[idx]!, enabled };
    if (!enabled) {
      this.lastSuccessfulBySource.delete(sourceId);
      this.clearSourceKnownEvents(sourceId);
    }
    this.persistSources();
    this.invalidateCache();
  }

  removeSource(sourceId: string): void {
    this.sources = this.sources.filter((s) => s.id !== sourceId);
    this.sourceStatus.delete(sourceId);
    this.lastSuccessfulBySource.delete(sourceId);
    this.clearSourceKnownEvents(sourceId);
    clearIcsCache(sourceId);
    deleteSourceSecrets(this.providerContext(), sourceId);
    if (this.defaultWriteTarget?.sourceId === sourceId) {
      this.defaultWriteTarget = undefined;
      this.ctx.storage.delete(STORAGE_KEYS.defaultWriteTarget);
    }
    this.persistSources();
    this.invalidateCache();
  }

  toggleCalendar(calendarKey: string, enabled: boolean): void {
    if (enabled) {
      this.disabledCalendars.delete(calendarKey);
    } else {
      this.disabledCalendars.add(calendarKey);
      for (const [sourceId, entry] of this.lastSuccessfulBySource) {
        const filteredEvents = entry.events.filter((ev) => calendarKeyOf(ev.sourceId, ev.calendarId) !== calendarKey);
        if (filteredEvents.length !== entry.events.length) {
          this.lastSuccessfulBySource.set(sourceId, { ...entry, events: filteredEvents });
        }
      }
    }
    this.ctx.storage.set(STORAGE_KEYS.disabledCalendars, Array.from(this.disabledCalendars));
    this.invalidateCache();
  }

  getSourceSummaries(): CalendarSourceSummary[] {
    return projectSourceSummaries(this.sources, this.sourceStatus, this.providerContext(), this.cachedCalendars);
  }

  getCachedSnapshot(): {
    calendars: readonly CalendarInfo[];
    events: readonly CalendarEvent[];
    sourceErrors: readonly CalendarSourceFailure[];
    lastSyncAt?: string;
  } {
    return {
      calendars: this.cachedCalendars,
      events: this.cachedEvents,
      sourceErrors: this.cachedErrors,
      ...(this.lastSyncSnapshot ? { lastSyncAt: new Date(this.lastSyncSnapshot.syncedAtMs).toISOString() } : {}),
    };
  }

  private removeEventFromCaches(target: CalendarEvent): void {
    const matches = (ev: CalendarEvent): boolean => sameEventOccurrence(ev, target);

    const prev = this.lastSuccessfulBySource.get(target.sourceId);
    if (prev) {
      const nextEvents = prev.events.filter((ev) => !matches(ev));
      if (nextEvents.length !== prev.events.length) {
        this.lastSuccessfulBySource.set(target.sourceId, { ...prev, events: nextEvents });
      }
    }
    this.cachedEvents = this.cachedEvents.filter((ev) => !matches(ev));
    for (const [k, ev] of this.knownEventsByKey) {
      if (matches(ev)) this.knownEventsByKey.delete(k);
    }
  }

  private upsertEventInCaches(updated: CalendarEvent, previous?: CalendarEvent): void {
    const normalized = previous ? refreshUpdatedMeetingLink(previous, updated) : enrichEventMeetingLink(updated);
    const ref = previous ?? normalized;
    const matches = (ev: CalendarEvent): boolean =>
      ev.key === normalized.key || sameEventOccurrence(ev, ref);
    const sortEvents = (list: CalendarEvent[]): CalendarEvent[] =>
      list.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : Number(b.allDay) - Number(a.allDay)));
    const overlaps = (ev: CalendarEvent, startMs: number, endMs: number): boolean =>
      ev.endMs > ev.startMs ? ev.endMs > startMs && ev.startMs < endMs : ev.startMs >= startMs && ev.startMs < endMs;

    const prev = this.lastSuccessfulBySource.get(normalized.sourceId);
    if (prev) {
      const filtered = prev.events.filter((ev) => !matches(ev));
      if (overlaps(normalized, prev.rangeStartMs, prev.rangeEndMs)) {
        filtered.push(normalized);
      }
      this.lastSuccessfulBySource.set(normalized.sourceId, {
        ...prev,
        events: sortEvents(filtered),
      });
    }

    const snap = this.lastSyncSnapshot;
    if (snap) {
      const nextCached = this.cachedEvents.filter((ev) => !matches(ev));
      if (overlaps(normalized, snap.rangeStartMs, snap.rangeEndMs)) {
        nextCached.push(normalized);
      }
      this.cachedEvents = sortEvents(nextCached);
    } else if (this.cachedEvents.some(matches)) {
      this.cachedEvents = sortEvents([...this.cachedEvents.filter((ev) => !matches(ev)), normalized]);
    }

    if (previous && previous.key !== normalized.key) {
      this.knownEventsByKey.delete(previous.key);
    }
    this.recordKnownEvents([normalized]);
  }

  async listCalendars(options?: {
    readonly suppressSystemPermissionError?: boolean;
    readonly useFallbackCache?: boolean;
  }): Promise<{
    readonly calendars: readonly CalendarInfo[];
    readonly sourceErrors: readonly CalendarSourceFailure[];
    readonly suppressedSystemErrors?: readonly CalendarSourceFailure[];
  }> {
    const pctx = this.providerContext();
    const enabledSources = this.sources.filter((s) => s.enabled);
    const settled = await Promise.allSettled(
      enabledSources.map(async (src) => {
        const list = await CALENDAR_PROVIDERS[src.provider].listCalendars(src, pctx);
        return list.map((cal) => ({ ...cal, enabled: !this.disabledCalendars.has(cal.key) }));
      }),
    );
    const calendars: CalendarInfo[] = [];
    const sourceErrors: CalendarSourceFailure[] = [];
    const suppressedSystemErrors: CalendarSourceFailure[] = [];
    const nowIso = new Date(this.now()).toISOString();
    settled.forEach((res, idx) => {
      const src = enabledSources[idx]!;
      if (res.status === "fulfilled") {
        calendars.push(...res.value);
        this.sourceStatus.set(src.id, { status: "connected", lastSyncAt: nowIso });
      } else {
        const failure = extractPluginFailure(res.reason, `calendar.${src.provider}.listCalendars`, "ERR_CALENDAR_SYNC");
        const entry: CalendarSourceFailure = {
          sourceId: src.id,
          sourceName: src.label,
          provider: src.provider,
          ...failure,
        };
        const isUnrequestedSystemPermission =
          options?.suppressSystemPermissionError === true &&
          src.provider === "system" &&
          (failure.code === "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED" ||
            failure.code === "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED");
        if (isUnrequestedSystemPermission || isRevokedOrUnavailable(failure.code)) {
          this.lastSuccessfulBySource.delete(src.id);
          this.clearSourceKnownEvents(src.id);
        }
        if (isUnrequestedSystemPermission) {
          this.sourceStatus.set(src.id, { status: "permission_required" });
          suppressedSystemErrors.push(entry);
        } else {
          const prev = options?.useFallbackCache ? this.lastSuccessfulBySource.get(src.id) : undefined;
          this.sourceStatus.set(src.id, {
            status: deriveStatusFromError(src, failure.code),
            lastError: failure,
            ...(prev ? { lastSyncAt: new Date(prev.syncedAtMs).toISOString() } : {}),
          });
          sourceErrors.push(entry);
          if (prev) {
            calendars.push(...prev.calendars.map((cal) => ({ ...cal, enabled: !this.disabledCalendars.has(cal.key) })));
          }
        }
      }
    });
    this.cachedCalendars = calendars;
    return {
      calendars,
      sourceErrors,
      ...(suppressedSystemErrors.length > 0 ? { suppressedSystemErrors } : {}),
    };
  }

  async listEvents(query: {
    readonly startMs: number;
    readonly endMs: number;
    readonly keyword?: string;
    readonly calendarKeys?: readonly string[];
    readonly forceRefresh?: boolean;
    readonly updateSnapshot?: boolean;
    readonly updateFallbackCache?: boolean;
  }): Promise<{
    readonly events: readonly CalendarEvent[];
    readonly sourceErrors: readonly CalendarSourceFailure[];
    readonly syncedAt: string;
  }> {
    const nowMs = this.now();
    const snap = this.lastSyncSnapshot;
    const cacheValid =
      !query.forceRefresh &&
      !query.updateSnapshot &&
      snap &&
      nowMs - snap.syncedAtMs < CACHE_TTL_MS &&
      query.startMs >= snap.rangeStartMs &&
      query.endMs <= snap.rangeEndMs;

    let allEvents: readonly CalendarEvent[];
    let sourceErrors: readonly CalendarSourceFailure[];
    let syncedAtMs: number;

    if (cacheValid && snap) {
      allEvents = snap.events;
      sourceErrors = snap.rawSourceErrors;
      syncedAtMs = snap.syncedAtMs;
    } else {
      const useFallbackCache = query.updateFallbackCache === true;
      const pctx = this.providerContext();
      const { calendars, sourceErrors: calErrors, suppressedSystemErrors = [] } = await this.listCalendars({
        suppressSystemPermissionError: Boolean(query.updateSnapshot),
        useFallbackCache,
      });
      const blockedSourceIds = new Set([
        ...calErrors.map((e) => e.sourceId),
        ...suppressedSystemErrors.map((e) => e.sourceId),
      ]);
      const enabledSources = this.sources.filter((s) => s.enabled && !blockedSourceIds.has(s.id));
      const settled = await Promise.allSettled(
        enabledSources.map(async (src) => {
          const activeCals = calendars.filter((c) => c.sourceId === src.id && c.enabled);
          if (activeCals.length === 0) return [] as CalendarEvent[];
          return CALENDAR_PROVIDERS[src.provider].listEvents(
            src,
            activeCals,
            { startMs: query.startMs, endMs: query.endMs },
            pctx,
          );
        }),
      );
      const collected: CalendarEvent[] = [];
      const eventErrors: CalendarSourceFailure[] = [...calErrors];
      const syncIso = new Date(nowMs).toISOString();
      const mergedCalendars: CalendarInfo[] = [...calendars];

      // Preserve rolling fallback events ONLY for explicit rolling snapshot syncs so
      // ad-hoc queries (e.g. checkAvailability for two weeks out) never clobber or mix
      // with the rolling reminder cache.
      if (useFallbackCache) {
        for (const calErr of calErrors) {
          if (isRevokedOrUnavailable(calErr.code)) continue;
          const prev = this.lastSuccessfulBySource.get(calErr.sourceId);
          if (prev && rangesOverlap(prev.rangeStartMs, prev.rangeEndMs, query.startMs, query.endMs)) {
            collected.push(
              ...prev.events.filter((ev) => !this.disabledCalendars.has(calendarKeyOf(ev.sourceId, ev.calendarId))),
            );
          }
        }
      }

      settled.forEach((res, idx) => {
        const src = enabledSources[idx]!;
        const sourceCalendars = calendars.filter((c) => c.sourceId === src.id);
        if (res.status === "fulfilled") {
          collected.push(...res.value);
          if (useFallbackCache) {
            this.lastSuccessfulBySource.set(src.id, {
              calendars: sourceCalendars,
              events: res.value,
              rangeStartMs: query.startMs,
              rangeEndMs: query.endMs,
              syncedAtMs: nowMs,
            });
          }
          this.sourceStatus.set(src.id, { status: "connected", lastSyncAt: syncIso });
        } else {
          const failure = extractPluginFailure(res.reason, `calendar.${src.provider}.listEvents`, "ERR_CALENDAR_SYNC");
          if (isRevokedOrUnavailable(failure.code)) {
            this.lastSuccessfulBySource.delete(src.id);
            this.clearSourceKnownEvents(src.id);
            this.sourceStatus.set(src.id, { status: deriveStatusFromError(src, failure.code), lastError: failure });
          } else {
            const prev = useFallbackCache ? this.lastSuccessfulBySource.get(src.id) : undefined;
            this.sourceStatus.set(src.id, {
              status: deriveStatusFromError(src, failure.code),
              lastError: failure,
              ...(prev ? { lastSyncAt: new Date(prev.syncedAtMs).toISOString() } : {}),
            });
            if (prev && rangesOverlap(prev.rangeStartMs, prev.rangeEndMs, query.startMs, query.endMs)) {
              collected.push(
                ...prev.events.filter((ev) => !this.disabledCalendars.has(calendarKeyOf(ev.sourceId, ev.calendarId))),
              );
              if (!mergedCalendars.some((c) => c.sourceId === src.id)) {
                mergedCalendars.push(
                  ...prev.calendars.map((cal) => ({ ...cal, enabled: !this.disabledCalendars.has(cal.key) })),
                );
              }
            }
          }
          eventErrors.push({ sourceId: src.id, sourceName: src.label, provider: src.provider, ...failure });
        }
      });
      collected.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : Number(b.allDay) - Number(a.allDay)));
      this.recordKnownEvents(collected);
      this.cachedCalendars = mergedCalendars;
      const rawErrors: CalendarSourceFailure[] = [...eventErrors, ...suppressedSystemErrors];
      if (query.updateSnapshot || !this.lastSyncSnapshot) {
        this.cachedEvents = collected;
        this.cachedErrors = eventErrors;
        this.lastSyncSnapshot = {
          rangeStartMs: query.startMs,
          rangeEndMs: query.endMs,
          syncedAtMs: nowMs,
          calendars: mergedCalendars,
          events: collected,
          sourceErrors: eventErrors,
          rawSourceErrors: rawErrors,
        };
      }
      allEvents = collected;
      sourceErrors = query.updateSnapshot ? eventErrors : rawErrors;
      syncedAtMs = nowMs;
    }

    const keyFilter = query.calendarKeys?.length ? new Set(query.calendarKeys) : undefined;
    const kw = query.keyword?.trim().toLowerCase();
    const filtered = allEvents.filter((ev) => {
      if (ev.endMs > ev.startMs ? (ev.endMs <= query.startMs || ev.startMs >= query.endMs) : (ev.startMs < query.startMs || ev.startMs >= query.endMs)) {
        return false;
      }
      if (keyFilter && !keyFilter.has(`${ev.sourceId}::${encodeURIComponent(ev.calendarId)}`)) return false;
      if (kw) {
        const hay = `${ev.title}\n${ev.description ?? ""}\n${ev.location ?? ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    return { events: filtered, sourceErrors, syncedAt: new Date(syncedAtMs).toISOString() };
  }

  async checkAvailability(query: {
    readonly startMs: number;
    readonly endMs: number;
    readonly minSlotMinutes?: number;
  }): Promise<FreeBusyReport> {
    const { events, sourceErrors } = await this.listEvents({ startMs: query.startMs, endMs: query.endMs });
    return computeFreeBusyReport(events, sourceErrors, query.startMs, query.endMs, query.minSlotMinutes);
  }

  async createEvent(input: CalendarEventInput): Promise<CalendarEvent> {
    const stage = "calendar.hub.createEvent";
    const { calendars } =
      this.cachedCalendars.length > 0 ? { calendars: this.cachedCalendars } : await this.listCalendars();
    const chosen = chooseWritableCalendar(calendars, this.defaultWriteTarget, {
      sourceId: input.targetSourceId,
      calendarId: input.targetCalendarId,
    });
    const source = this.getSource(chosen.sourceId);
    if (!source) throw makeCalendarError(stage, "ERR_CALENDAR_SOURCE_NOT_FOUND", `Source ${chosen.sourceId} missing`);
    const provider = CALENDAR_PROVIDERS[source.provider];
    if (!provider.createEvent) {
      throw makeCalendarError(stage, "ERR_CALENDAR_READ_ONLY", `Provider ${source.provider} does not support writing`);
    }
    const created = enrichEventMeetingLink(await provider.createEvent(source, chosen, input, this.providerContext()));
    this.upsertEventInCaches(created);
    this.invalidateCache();
    return created;
  }

  private resolveEventTarget(eventKey: string, stage: string): {
    event: CalendarEvent;
    source: StoredCalendarSource;
    calendar: CalendarInfo;
    provider: CalendarProvider;
  } {
    const event = this.getEventByKey(eventKey);
    if (!event) throw makeCalendarError(stage, "ERR_CALENDAR_EVENT_NOT_FOUND", `Event not found: ${eventKey}`);
    const source = this.getSource(event.sourceId);
    if (!source) throw makeCalendarError(stage, "ERR_CALENDAR_SOURCE_NOT_FOUND", `Source missing: ${event.sourceId}`);
    const calendar = this.cachedCalendars.find(
      (c) => c.sourceId === event.sourceId && c.calendarId === event.calendarId,
    ) ?? {
      key: `${event.sourceId}::${encodeURIComponent(event.calendarId)}`,
      sourceId: event.sourceId,
      provider: event.provider,
      calendarId: event.calendarId,
      title: event.calendarTitle,
      readOnly: !event.canEdit,
      enabled: true,
    };
    return { event, source, calendar, provider: CALENDAR_PROVIDERS[source.provider] };
  }

  async updateEvent(eventKey: string, patch: CalendarEventPatch): Promise<CalendarEvent> {
    const stage = "calendar.hub.updateEvent";
    const { event, source, calendar, provider } = this.resolveEventTarget(eventKey, stage);
    if (!provider.updateEvent || !event.canEdit) {
      throw makeCalendarError(stage, "ERR_CALENDAR_READ_ONLY", "Target event or calendar is read-only");
    }
    const updated = refreshUpdatedMeetingLink(
      event,
      await provider.updateEvent(source, calendar, event, patch, this.providerContext()),
    );
    this.upsertEventInCaches(updated, event);
    this.invalidateCache();
    return updated;
  }

  async deleteEvent(eventKey: string): Promise<void> {
    const stage = "calendar.hub.deleteEvent";
    const { event, source, calendar, provider } = this.resolveEventTarget(eventKey, stage);
    if (!provider.deleteEvent || !event.canEdit) {
      throw makeCalendarError(stage, "ERR_CALENDAR_READ_ONLY", "Target event or calendar is read-only");
    }
    await provider.deleteEvent(source, calendar, event, this.providerContext());
    this.removeEventFromCaches(event);
    this.invalidateCache();
  }

  async rsvpEvent(eventKey: string, status: CalendarRsvpStatus): Promise<CalendarEvent> {
    const stage = "calendar.hub.rsvpEvent";
    const { event, source, calendar, provider } = this.resolveEventTarget(eventKey, stage);
    if (!provider.rsvpEvent) {
      throw makeCalendarError(stage, "ERR_CALENDAR_RSVP_UNSUPPORTED", `RSVP not supported for ${source.provider}`);
    }
    const updated = enrichEventMeetingLink(await provider.rsvpEvent(source, calendar, event, status, this.providerContext()));
    this.upsertEventInCaches(updated, event);
    this.invalidateCache();
    return updated;
  }
}

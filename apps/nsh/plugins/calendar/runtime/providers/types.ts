import type { PluginContext } from "../../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../../runtime/plugins/errors.js";
import type { FeishuConnectorService } from "../../../feishu/contracts.js";
import type {
  CalDavPresetId,
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarInfo,
  CalendarRsvpStatus,
  CalendarSourceKind,
  FeishuCalendarAuthMode,
  FeishuCalendarDomain,
} from "../../contracts.js";

export interface StoredCalendarSource {
  readonly id: string;
  readonly provider: CalendarSourceKind;
  readonly label: string;
  readonly enabled: boolean;
  readonly accountLabel?: string;
  readonly googleClientId?: string;
  readonly feishuAuthMode?: FeishuCalendarAuthMode;
  readonly feishuDomain?: FeishuCalendarDomain;
  readonly feishuAppId?: string;
  readonly caldavPreset?: CalDavPresetId;
  readonly caldavServerUrl?: string;
  readonly caldavUsername?: string;
  readonly caldavHomeUrl?: string;
  readonly icsUrl?: string;
  readonly icsEtag?: string;
  readonly icsLastModified?: string;
}

export interface CalendarProviderContext {
  readonly pluginCtx: PluginContext<any>;
  readonly fetcher: typeof fetch;
  readonly now: () => number;
  readonly getFeishuConnector: () => FeishuConnectorService | undefined;
  readonly updateSourceMeta: (
    sourceId: string,
    patch: Partial<StoredCalendarSource>,
  ) => void;
}

export interface CalendarProvider {
  readonly kind: CalendarSourceKind;
  testConnection(source: StoredCalendarSource, pctx: CalendarProviderContext): Promise<{
    readonly accountLabel?: string;
    readonly readOnly: boolean;
  }>;
  listCalendars(source: StoredCalendarSource, pctx: CalendarProviderContext): Promise<CalendarInfo[]>;
  listEvents(
    source: StoredCalendarSource,
    calendars: readonly CalendarInfo[],
    query: { readonly startMs: number; readonly endMs: number },
    pctx: CalendarProviderContext,
  ): Promise<CalendarEvent[]>;
  createEvent?(
    source: StoredCalendarSource,
    calendar: CalendarInfo,
    input: CalendarEventInput,
    pctx: CalendarProviderContext,
  ): Promise<CalendarEvent>;
  updateEvent?(
    source: StoredCalendarSource,
    calendar: CalendarInfo,
    event: CalendarEvent,
    patch: CalendarEventPatch,
    pctx: CalendarProviderContext,
  ): Promise<CalendarEvent>;
  deleteEvent?(
    source: StoredCalendarSource,
    calendar: CalendarInfo,
    event: CalendarEvent,
    pctx: CalendarProviderContext,
  ): Promise<void>;
  rsvpEvent?(
    source: StoredCalendarSource,
    calendar: CalendarInfo,
    event: CalendarEvent,
    status: CalendarRsvpStatus,
    pctx: CalendarProviderContext,
  ): Promise<CalendarEvent>;
}

export function makeCalendarError(
  stage: string,
  code: string | number,
  reason: string,
  cause?: unknown,
): PluginKernelError {
  return new PluginKernelError({
    stage,
    code,
    pluginId: "calendar",
    reason,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export function buildCalendarKey(sourceId: string, calendarId: string): string {
  return `${sourceId}::${encodeURIComponent(calendarId)}`;
}

export function buildEventKey(sourceId: string, calendarId: string, eventId: string, startMs: number): string {
  return `${sourceId}::${encodeURIComponent(calendarId)}::${encodeURIComponent(eventId)}::${startMs}`;
}

export function formatIsoDateOnly(ms: number): string {
  const d = new Date(ms);
  return (
    String(d.getFullYear()).padStart(4, "0") +
    "-" +
    String(d.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(d.getDate()).padStart(2, "0")
  );
}

export async function providerFetch(
  stage: string,
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  networkErrorCode = "ERR_CALENDAR_NETWORK",
): Promise<Response> {
  try {
    return await fetcher(url, init);
  } catch (error) {
    throw makeCalendarError(
      stage,
      networkErrorCode,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

export function secretKey(sourceId: string, field: string): string {
  const safeId = sourceId.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeField = field.replace(/[^A-Za-z0-9._-]/g, "_");
  return `src_${safeId}_${safeField}`;
}

export function readSecretJson<T>(pctx: CalendarProviderContext, sourceId: string, field: string): T | undefined {
  const raw = pctx.pluginCtx.secrets?.get(secretKey(sourceId, field));
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function writeSecretJson(
  pctx: CalendarProviderContext,
  sourceId: string,
  field: string,
  value: unknown,
): void {
  pctx.pluginCtx.secrets?.set(secretKey(sourceId, field), JSON.stringify(value));
}

export function deleteSourceSecrets(pctx: CalendarProviderContext, sourceId: string): void {
  const secrets = pctx.pluginCtx.secrets;
  if (!secrets) return;
  const prefix = `src_${sourceId.replace(/[^A-Za-z0-9._-]/g, "_")}_`;
  for (const key of secrets.keys()) {
    if (key.startsWith(prefix)) secrets.delete(key);
  }
}

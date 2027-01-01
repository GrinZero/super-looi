import type { EffectScope, PluginManifest, PluginSystemCalendarCapability } from "./plugins/contracts.js";
import { PluginKernelError } from "./plugins/errors.js";
import type {
  NativeSystemCalendarPort,
  SystemCalendarEvent,
  SystemCalendarEventInput,
  SystemCalendarEventPatch,
  SystemCalendarEventsQuery,
  SystemCalendarInfo,
  SystemCalendarPermissionStatus,
} from "./plugins/shared-types.js";

/** Structural contract matching `CalendarHost` from `"super-looi/native"`. */
export interface NativeSystemCalendarHost {
  permissionStatus(): string;
  requestPermission(): Promise<string>;
  openSettings?(): Promise<boolean>;
  listCalendars(): Promise<string>;
  listEvents(queryJson: string): Promise<string>;
  createEvent(inputJson: string): Promise<string>;
  updateEvent(eventId: string, patchJson: string): Promise<string>;
  deleteEvent(eventId: string, calendarId: string): Promise<void>;
  setObserving?(enabled: boolean): void;
  takeChangeCount?(): number;
}

const VALID_PERMISSIONS: ReadonlySet<string> = new Set([
  "granted",
  "write_only",
  "read_only",
  "denied",
  "undetermined",
  "unavailable",
]);

function normalizePermissionStatus(raw: string): SystemCalendarPermissionStatus {
  const trimmed = raw.trim();
  return VALID_PERMISSIONS.has(trimmed) ? (trimmed as SystemCalendarPermissionStatus) : "unavailable";
}

function parseStageCodeError(
  error: unknown,
  fallbackStage: string,
  fallbackCode: string,
  pluginId?: string,
): PluginKernelError {
  if (error instanceof PluginKernelError) return error;
  const raw = error instanceof Error ? error.message : String(error ?? fallbackCode);
  const match = /^\[stage=([^\]\s]+)\s+code=([^\]]+)\]\s*(.*)$/.exec(raw.trim());
  if (match) {
    return new PluginKernelError({
      stage: match[1]!,
      code: match[2]!,
      ...(pluginId ? { pluginId } : {}),
      reason: match[3] || match[2]!,
      cause: error,
    });
  }
  return new PluginKernelError({
    stage: fallbackStage,
    code: fallbackCode,
    ...(pluginId ? { pluginId } : {}),
    reason: raw || fallbackCode,
    cause: error,
  });
}

function parseJsonResponse<T>(raw: string, stage: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new PluginKernelError({
      stage,
      code: "ERR_SYSTEM_CALENDAR_INVALID_JSON",
      reason: error instanceof Error ? error.message : "Invalid JSON returned from native CalendarHost",
      cause: error,
    });
  }
}

/** Adapts the Rust `CalendarHost` JSON bridge into `NativeSystemCalendarPort`. */
export function createNativeSystemCalendarPort(host: NativeSystemCalendarHost): NativeSystemCalendarPort {
  return {
    permissionStatus: () => normalizePermissionStatus(host.permissionStatus()),
    requestPermission: async () => normalizePermissionStatus(await host.requestPermission()),
    ...(host.openSettings ? { openSettings: () => host.openSettings!() } : {}),
    listCalendars: async () =>
      parseJsonResponse<SystemCalendarInfo[]>(await host.listCalendars(), "calendar.native.listCalendars"),
    listEvents: async (query) =>
      parseJsonResponse<SystemCalendarEvent[]>(
        await host.listEvents(JSON.stringify(query)),
        "calendar.native.listEvents",
      ),
    createEvent: async (input) =>
      parseJsonResponse<SystemCalendarEvent>(
        await host.createEvent(JSON.stringify(input)),
        "calendar.native.createEvent",
      ),
    updateEvent: async (eventId, patch) =>
      parseJsonResponse<SystemCalendarEvent>(
        await host.updateEvent(eventId, JSON.stringify(patch)),
        "calendar.native.updateEvent",
      ),
    deleteEvent: async (eventId, calendarId = "") => {
      await host.deleteEvent(eventId, calendarId);
    },
    ...(host.setObserving ? { setObserving: (enabled: boolean) => host.setObserving!(enabled) } : {}),
    ...(host.takeChangeCount ? { takeChangeCount: () => host.takeChangeCount!() } : {}),
  };
}

/** Mediates the optional mobile OS calendar bridge (`EventKit` / `CalendarContract`) for plugins. */
export class SystemCalendarBroker {
  private port: NativeSystemCalendarPort | null = null;
  private portStoreUnsub: (() => void) | null = null;
  private readonly changeListeners = new Set<() => void>();
  private closed = false;

  attachNativePort(port: NativeSystemCalendarPort | null): void {
    if (this.closed) return;
    if (this.portStoreUnsub) {
      try { this.portStoreUnsub(); } catch {}
      this.portStoreUnsub = null;
    }
    if (this.port?.setObserving && this.changeListeners.size > 0) {
      try { this.port.setObserving(false); } catch {}
    }
    this.port = port;
    if (port?.onStoreChanged) {
      this.portStoreUnsub = port.onStoreChanged(() => this.notifyChanged());
    }
    if (port?.setObserving && this.changeListeners.size > 0) {
      try { port.setObserving(true); } catch {}
    }
  }

  onStoreChanged(listener: () => void): () => void {
    if (this.closed) return () => {};
    const wasEmpty = this.changeListeners.size === 0;
    this.changeListeners.add(listener);
    if (wasEmpty && this.port?.setObserving) {
      try { this.port.setObserving(true); } catch {}
    }
    return () => {
      if (!this.changeListeners.delete(listener)) return;
      if (this.changeListeners.size === 0 && this.port?.setObserving) {
        try { this.port.setObserving(false); } catch {}
      }
    };
  }

  notifyChanged(): void {
    if (this.closed || this.changeListeners.size === 0) return;
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener();
      } catch {
        // Isolate subscriber exceptions so change fan-out continues cleanly.
      }
    }
  }

  hasChangeListeners(): boolean {
    return !this.closed && this.changeListeners.size > 0;
  }

  permissionStatus(): SystemCalendarPermissionStatus {
    if (this.closed || !this.port) return "unavailable";
    try {
      return this.port.permissionStatus();
    } catch {
      return "unavailable";
    }
  }

  private requirePort(stage: string, pluginId: string): NativeSystemCalendarPort {
    if (this.closed || !this.port) {
      throw new PluginKernelError({
        stage,
        code: "ERR_SYSTEM_CALENDAR_UNAVAILABLE",
        pluginId,
        reason: "Native system calendar bridge is not available on this platform",
      });
    }
    return this.port;
  }

  async requestPermission(pluginId: string): Promise<SystemCalendarPermissionStatus> {
    if (this.closed || !this.port) return "unavailable";
    try {
      return await this.port.requestPermission();
    } catch (error) {
      throw parseStageCodeError(
        error,
        "calendar.system.requestPermission",
        "ERR_SYSTEM_CALENDAR_PERMISSION",
        pluginId,
      );
    }
  }

  async openSettings(): Promise<boolean> {
    if (this.closed || !this.port?.openSettings) return false;
    return await this.port.openSettings();
  }

  async listCalendars(pluginId: string): Promise<readonly SystemCalendarInfo[]> {
    const port = this.requirePort("calendar.system.listCalendars", pluginId);
    try {
      return await port.listCalendars();
    } catch (error) {
      throw parseStageCodeError(
        error,
        "calendar.system.listCalendars",
        "ERR_SYSTEM_CALENDAR_LIST_CALENDARS",
        pluginId,
      );
    }
  }

  async listEvents(
    pluginId: string,
    query: SystemCalendarEventsQuery,
  ): Promise<readonly SystemCalendarEvent[]> {
    const port = this.requirePort("calendar.system.listEvents", pluginId);
    try {
      return await port.listEvents(query);
    } catch (error) {
      throw parseStageCodeError(
        error,
        "calendar.system.listEvents",
        "ERR_SYSTEM_CALENDAR_LIST_EVENTS",
        pluginId,
      );
    }
  }

  async createEvent(
    pluginId: string,
    input: SystemCalendarEventInput,
  ): Promise<SystemCalendarEvent> {
    const port = this.requirePort("calendar.system.createEvent", pluginId);
    try {
      return await port.createEvent(input);
    } catch (error) {
      throw parseStageCodeError(
        error,
        "calendar.system.createEvent",
        "ERR_SYSTEM_CALENDAR_CREATE_EVENT",
        pluginId,
      );
    }
  }

  async updateEvent(
    pluginId: string,
    eventId: string,
    patch: SystemCalendarEventPatch,
  ): Promise<SystemCalendarEvent> {
    const port = this.requirePort("calendar.system.updateEvent", pluginId);
    try {
      return await port.updateEvent(eventId, patch);
    } catch (error) {
      throw parseStageCodeError(
        error,
        "calendar.system.updateEvent",
        "ERR_SYSTEM_CALENDAR_UPDATE_EVENT",
        pluginId,
      );
    }
  }

  async deleteEvent(pluginId: string, eventId: string, calendarId?: string): Promise<void> {
    const port = this.requirePort("calendar.system.deleteEvent", pluginId);
    try {
      await port.deleteEvent(eventId, calendarId);
    } catch (error) {
      throw parseStageCodeError(
        error,
        "calendar.system.deleteEvent",
        "ERR_SYSTEM_CALENDAR_DELETE_EVENT",
        pluginId,
      );
    }
  }

  close(): void {
    this.closed = true;
    if (this.portStoreUnsub) {
      try { this.portStoreUnsub(); } catch {}
      this.portStoreUnsub = null;
    }
    if (this.port?.setObserving) {
      try { this.port.setObserving(false); } catch {}
    }
    this.changeListeners.clear();
    this.port = null;
  }
}

function assertScopeActive(scope: EffectScope, pluginId: string, stage: string): void {
  if (!scope.active) {
    throw new PluginKernelError({
      stage,
      code: "ERR_PLUGIN_SCOPE_DISPOSED",
      pluginId,
      reason: `EffectScope "${scope.id}" is already disposed`,
    });
  }
}

export function createSystemCalendarCapability(
  manifest: PluginManifest,
  scope: EffectScope,
  broker: SystemCalendarBroker,
): PluginSystemCalendarCapability | undefined {
  if (!manifest.permissions.includes("calendar.system")) {
    return undefined;
  }
  const pluginId = manifest.id;
  return {
    permissionStatus: () => (scope.active ? broker.permissionStatus() : "unavailable"),
    requestPermission: async () => {
      assertScopeActive(scope, pluginId, "calendar.system.requestPermission");
      return broker.requestPermission(pluginId);
    },
    openSettings: async () => {
      assertScopeActive(scope, pluginId, "calendar.system.openSettings");
      return broker.openSettings();
    },
    listCalendars: async () => {
      assertScopeActive(scope, pluginId, "calendar.system.listCalendars");
      return broker.listCalendars(pluginId);
    },
    listEvents: async (query) => {
      assertScopeActive(scope, pluginId, "calendar.system.listEvents");
      return broker.listEvents(pluginId, query);
    },
    createEvent: async (input) => {
      assertScopeActive(scope, pluginId, "calendar.system.createEvent");
      return broker.createEvent(pluginId, input);
    },
    updateEvent: async (eventId, patch) => {
      assertScopeActive(scope, pluginId, "calendar.system.updateEvent");
      return broker.updateEvent(pluginId, eventId, patch);
    },
    deleteEvent: async (eventId, calendarId) => {
      assertScopeActive(scope, pluginId, "calendar.system.deleteEvent");
      return broker.deleteEvent(pluginId, eventId, calendarId);
    },
    onStoreChanged: (listener, targetScope) => {
      const unsub = broker.onStoreChanged(listener);
      const dispose = (targetScope ?? scope).onDispose(unsub);
      return () => {
        unsub();
        dispose();
      };
    },
  };
}

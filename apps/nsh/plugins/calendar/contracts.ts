export type CalendarSourceKind = "system" | "google" | "feishu" | "caldav" | "ics";

export type CalDavPresetId = "icloud" | "nextcloud" | "fastmail" | "qq" | "netease163" | "custom";

export type FeishuCalendarDomain = "feishu" | "lark";
export type FeishuCalendarAuthMode = "feishu_plugin" | "standalone";
export type CalendarRsvpStatus = "accepted" | "declined" | "tentative" | "needs_action";
export type MeetingPlatform =
  | "zoom"
  | "google_meet"
  | "teams"
  | "feishu"
  | "tencent_meeting"
  | "dingtalk"
  | "webex"
  | "whereby"
  | "jitsi"
  | "other";

export type CalendarSourceStatus =
  | "connected"
  | "authorizing"
  | "reauth_required"
  | "permission_required"
  | "unavailable"
  | "error"
  | "disabled";

export interface CalendarSourceFailure {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly provider: CalendarSourceKind;
  readonly stage: string;
  readonly code?: string | number;
  readonly reason: string;
}

export interface CalendarInfo {
  readonly key: string;
  readonly sourceId: string;
  readonly provider: CalendarSourceKind;
  readonly calendarId: string;
  readonly title: string;
  readonly accountLabel?: string;
  readonly color?: string;
  readonly readOnly: boolean;
  readonly isPrimary?: boolean;
  readonly enabled: boolean;
}

export interface CalendarAttendee {
  readonly name?: string;
  readonly email?: string;
  readonly status?: CalendarRsvpStatus;
  readonly isSelf?: boolean;
}

export interface CalendarEvent {
  readonly key: string;
  readonly sourceId: string;
  readonly provider: CalendarSourceKind;
  readonly calendarId: string;
  readonly calendarTitle: string;
  readonly eventId: string;
  readonly title: string;
  readonly description?: string;
  readonly location?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly startDate?: string;
  readonly endDate?: string;
  readonly timeZone?: string;
  readonly url?: string;
  readonly meetingUrl?: string;
  readonly meetingPlatform?: MeetingPlatform;
  readonly status?: "confirmed" | "tentative" | "cancelled";
  readonly organizer?: string;
  readonly attendees?: readonly CalendarAttendee[];
  readonly myRsvp?: CalendarRsvpStatus;
  readonly canEdit: boolean;
  readonly canRsvp: boolean;
  readonly isRecurring?: boolean;
  readonly occurrenceStartMs?: number;
  readonly etag?: string;
  readonly rawHref?: string;
}

export interface CalendarEventInput {
  readonly targetSourceId?: string;
  readonly targetCalendarId?: string;
  readonly title: string;
  readonly description?: string;
  readonly location?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay?: boolean;
  readonly timeZone?: string;
  readonly attendees?: readonly string[];
}

export interface CalendarEventPatch {
  readonly title?: string;
  readonly description?: string;
  readonly location?: string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly allDay?: boolean;
  readonly timeZone?: string;
}

export interface FreeBusySlot {
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMinutes: number;
}

export interface FreeBusyReport {
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
  readonly busy: ReadonlyArray<{
    readonly startMs: number;
    readonly endMs: number;
    readonly title: string;
    readonly sourceId: string;
    readonly calendarTitle: string;
  }>;
  readonly freeSlots: readonly FreeBusySlot[];
  readonly sourceErrors: readonly CalendarSourceFailure[];
}

export interface CalendarSourceSummary {
  readonly id: string;
  readonly provider: CalendarSourceKind;
  readonly label: string;
  readonly enabled: boolean;
  readonly status: CalendarSourceStatus;
  readonly accountLabel?: string;
  readonly readOnly: boolean;
  readonly lastSyncAt?: string;
  readonly lastError?: {
    readonly stage: string;
    readonly code?: string | number;
    readonly reason: string;
  };
  readonly googleClientId?: string;
  readonly googleHasClientSecret?: boolean;
  readonly feishuAuthMode?: FeishuCalendarAuthMode;
  readonly feishuDomain?: FeishuCalendarDomain;
  readonly feishuAppId?: string;
  readonly feishuHasAppSecret?: boolean;
  readonly caldavPreset?: CalDavPresetId;
  readonly caldavServerUrl?: string;
  readonly caldavUsername?: string;
  readonly caldavHasPassword?: boolean;
  readonly icsUrl?: string;
}

export interface CalendarReminderConfig {
  readonly enabled: boolean;
  readonly leadMinutes: 5 | 10 | 15 | 30;
  readonly includeAllDay: boolean;
  readonly meetingsOnly?: boolean;
}

export type CalendarReminderDeliveryState = "delivered" | "retrying" | "expired" | "skipped";

export interface CalendarReminderRecord {
  readonly eventKey: string;
  readonly title: string;
  readonly startMs: number;
  readonly firedAt: string;
  readonly state?: CalendarReminderDeliveryState;
  readonly attempt?: number;
  readonly nextRetryAt?: string;
  readonly spokenText?: string;
  readonly meetingUrl?: string;
  readonly meetingPlatform?: MeetingPlatform;
  readonly skippedReason?: "quiet_hours" | "disabled" | "speak_interrupted" | "os_notification_failed" | "error" | "expired" | "declined";
  readonly errorReason?: string;
}

export interface CalendarActiveReminderCard {
  readonly eventKey: string;
  readonly dedupeKey: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly calendarTitle: string;
  readonly provider: CalendarSourceKind;
  readonly location?: string;
  readonly meetingUrl?: string;
  readonly meetingPlatform?: MeetingPlatform;
  readonly shownAtMs: number;
  readonly expiresAtMs: number;
  readonly quietHours?: boolean;
}

export interface CalendarOAuthSessionState {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly provider: "google" | "feishu";
  readonly authorizeUrl: string;
  readonly redirectUri: string;
  readonly status: "pending" | "exchanging" | "succeeded" | "cancelled" | "error";
  readonly loopbackActive: boolean;
  readonly error?: {
    readonly stage: string;
    readonly code?: string | number;
    readonly reason: string;
  };
}

export interface CalendarStageState {
  readonly open: boolean;
  readonly viewMode: "today" | "week";
  readonly selectedDateIso: string;
  readonly selectedEventKey?: string;
}

export interface CalendarPluginState {
  readonly sources: readonly CalendarSourceSummary[];
  readonly calendars: readonly CalendarInfo[];
  readonly defaultWriteTarget?: {
    readonly sourceId: string;
    readonly calendarId: string;
  };
  readonly events: readonly CalendarEvent[];
  readonly sourceErrors: readonly CalendarSourceFailure[];
  readonly lastSyncAt?: string;
  readonly syncing: boolean;
  readonly systemPermission: "granted" | "write_only" | "read_only" | "denied" | "undetermined" | "unavailable";
  readonly feishuConnectorAvailable: boolean;
  readonly feishuConnectorAppId?: string;
  readonly feishuConnectorDomain?: FeishuCalendarDomain;
  readonly reminder: CalendarReminderConfig;
  readonly lastReminder?: CalendarReminderRecord;
  readonly activeReminderCard?: CalendarActiveReminderCard;
  readonly oauthSession?: CalendarOAuthSessionState;
  readonly stage: CalendarStageState;
}

export type CalendarSourceConfigInput =
  | { readonly provider: "system"; readonly id?: string; readonly label?: string; readonly enabled?: boolean }
  | {
      readonly provider: "google";
      readonly id?: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly clientId: string;
      readonly clientSecret?: string;
    }
  | {
      readonly provider: "feishu";
      readonly id?: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly authMode: FeishuCalendarAuthMode;
      readonly domain?: FeishuCalendarDomain;
      readonly appId?: string;
      readonly appSecret?: string;
    }
  | {
      readonly provider: "caldav";
      readonly id?: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly preset: CalDavPresetId;
      readonly serverUrl: string;
      readonly username: string;
      readonly password?: string;
    }
  | {
      readonly provider: "ics";
      readonly id?: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly url: string;
    };

export type CalendarPluginCommand =
  | { readonly type: "sync_now"; readonly force?: boolean }
  | { readonly type: "request_system_permission" }
  | { readonly type: "upsert_source"; readonly source: CalendarSourceConfigInput }
  | { readonly type: "toggle_source"; readonly sourceId: string; readonly enabled: boolean }
  | { readonly type: "remove_source"; readonly sourceId: string }
  | { readonly type: "begin_oauth"; readonly sourceId: string }
  | { readonly type: "submit_oauth_callback"; readonly sessionId: string; readonly rawInput: string }
  | { readonly type: "cancel_oauth" }
  | { readonly type: "toggle_calendar"; readonly calendarKey: string; readonly enabled: boolean }
  | { readonly type: "set_default_write_calendar"; readonly sourceId: string; readonly calendarId: string }
  | { readonly type: "create_event"; readonly input: CalendarEventInput }
  | { readonly type: "update_event"; readonly eventKey: string; readonly patch: CalendarEventPatch }
  | { readonly type: "delete_event"; readonly eventKey: string }
  | { readonly type: "rsvp_event"; readonly eventKey: string; readonly status: CalendarRsvpStatus }
  | { readonly type: "save_reminder"; readonly reminder: CalendarReminderConfig }
  | { readonly type: "dismiss_reminder_card"; readonly dedupeKey?: string }
  | {
      readonly type: "open_stage";
      readonly viewMode?: "today" | "week";
      readonly selectedDateIso?: string;
      readonly selectedEventKey?: string;
    }
  | { readonly type: "close_stage" }
  | {
      readonly type: "update_stage";
      readonly viewMode?: "today" | "week";
      readonly selectedDateIso?: string;
      readonly selectedEventKey?: string | null;
    };

export interface CalendarHubService {
  listCalendars(): Promise<{
    readonly calendars: readonly CalendarInfo[];
    readonly sourceErrors: readonly CalendarSourceFailure[];
  }>;
  listEvents(query: {
    readonly startMs: number;
    readonly endMs: number;
    readonly keyword?: string;
    readonly calendarKeys?: readonly string[];
    readonly forceRefresh?: boolean;
  }): Promise<{
    readonly events: readonly CalendarEvent[];
    readonly sourceErrors: readonly CalendarSourceFailure[];
    readonly syncedAt: string;
  }>;
  checkAvailability(query: {
    readonly startMs: number;
    readonly endMs: number;
    readonly minSlotMinutes?: number;
  }): Promise<FreeBusyReport>;
  createEvent(input: CalendarEventInput): Promise<CalendarEvent>;
  updateEvent(eventKey: string, patch: CalendarEventPatch): Promise<CalendarEvent>;
  deleteEvent(eventKey: string): Promise<void>;
  rsvpEvent(eventKey: string, status: CalendarRsvpStatus): Promise<CalendarEvent>;
}

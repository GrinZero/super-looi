import { randomUUID } from "node:crypto";
import type {
  Dispose,
  PluginContext,
  PluginContextSlice,
  PluginDefinition,
  PluginRuntime,
  PluginStorage,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import { FEISHU_CONNECTOR_SERVICE_ID } from "../../feishu/manifest.js";
import type { FeishuConnectorService } from "../../feishu/contracts.js";
import type {
  CalendarActiveReminderCard,
  CalendarPluginCommand,
  CalendarPluginState,
  CalendarStageState,
} from "../contracts.js";
import { CALENDAR_HUB_SERVICE_ID, CALENDAR_PLUGIN_ID, calendarManifest } from "../manifest.js";
import { CalendarHub } from "./hub.js";
import { startOAuthLoopbackSession, type PendingOAuthSession } from "./oauth-loopback.js";
import { buildFeishuAuthorizeUrl, exchangeFeishuCalendarCode } from "./providers/feishu.js";
import { buildGoogleAuthorizeUrl, exchangeGoogleOAuthCode } from "./providers/google.js";
import { buildReminderCard, CalendarReminderScheduler, selectReminderCandidates } from "./reminder.js";
import {
  createCalendarTools,
  evaluateCalendarToolGuard,
  formatCalendarContextSlice,
  writeCalendarSkillFile,
} from "./tools.js";

export const DEFAULT_AUTO_REFRESH_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_STORE_CHANGE_DEBOUNCE_MS = 1_500;

export interface CalendarPluginOptions {
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly autoRefreshIntervalMs?: number;
  readonly storeChangeDebounceMs?: number;
  readonly reminderRetryBackoffMs?: number;
  readonly reminderMaxRetryAttempts?: number;
}

function todayDateIso(nowMs: number): string {
  const d = new Date(nowMs);
  return (
    String(d.getFullYear()).padStart(4, "0") +
    "-" +
    String(d.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(d.getDate()).padStart(2, "0")
  );
}

export function defaultSyncWindow(nowMs: number): { startMs: number; endMs: number } {
  const d = new Date(nowMs);
  const startMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  return { startMs, endMs: startMs + 7 * 86_400_000 - 1 };
}

function initialCalendarState(storage: PluginStorage): CalendarPluginState {
  const savedReminder = storage.get<CalendarPluginState["reminder"]>("calendar.reminder.v1");
  return {
    sources: [],
    calendars: [],
    events: [],
    sourceErrors: [],
    syncing: false,
    systemPermission: "unavailable",
    feishuConnectorAvailable: false,
    reminder: savedReminder
      ? {
          enabled: savedReminder.enabled,
          leadMinutes: savedReminder.leadMinutes,
          includeAllDay: Boolean(savedReminder.includeAllDay),
          meetingsOnly: Boolean(savedReminder.meetingsOnly),
        }
      : { enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false },
    stage: {
      open: false,
      viewMode: "today",
      selectedDateIso: todayDateIso(Date.now()),
    },
  };
}

export class CalendarPlugin implements PluginRuntime<CalendarPluginCommand, CalendarPluginState> {
  private readonly hub: CalendarHub;
  private readonly reminder: CalendarReminderScheduler;
  private readonly now: () => number;
  private readonly autoRefreshIntervalMs: number;
  private readonly storeChangeDebounceMs: number;
  private readonly dismissedCardKeys = new Set<string>();
  private stageLeaseDispose?: Dispose;
  private contextSlice?: PluginContextSlice;
  private pendingOAuth?: PendingOAuthSession;
  private syncInFlight?: Promise<void>;
  private pendingForceSync = false;
  private syncGeneration = 0;
  private foregroundActive = true;
  private autoRefreshTimer?: ReturnType<typeof setInterval>;
  private storeChangeTimer?: ReturnType<typeof setTimeout>;
  private cardExpiryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ctx: PluginContext<CalendarPluginState>,
    options: CalendarPluginOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.autoRefreshIntervalMs = options.autoRefreshIntervalMs ?? DEFAULT_AUTO_REFRESH_INTERVAL_MS;
    this.storeChangeDebounceMs = options.storeChangeDebounceMs ?? DEFAULT_STORE_CHANGE_DEBOUNCE_MS;
    this.hub = new CalendarHub(ctx, options);
    this.reminder = new CalendarReminderScheduler(ctx, {
      now: this.now,
      getConfig: () => this.hub.getReminderConfig(),
      getEvents: () => this.hub.getCachedSnapshot().events,
      isForeground: () => this.foregroundActive,
      isExclusiveStage: () => Boolean(this.ctx.getState().stage.open),
      retryBackoffMs: options.reminderRetryBackoffMs,
      maxRetryAttempts: options.reminderMaxRetryAttempts,
      onRecord: (record) => {
        this.ctx.setState((prev) => ({ ...prev, lastReminder: record }));
      },
      onShowCard: (card) => {
        if (!this.foregroundActive) return;
        if (this.dismissedCardKeys.has(card.dedupeKey)) return;
        this.showActiveReminderCard(card);
      },
      onAttentionCue: () => {
        if (!this.foregroundActive || !this.ctx.bodyAttention) return;
        void this.ctx.bodyAttention.performCue("gentle_nod").catch(() => {});
      },
    });
  }

  private clearTimers(): void {
    this.stopAutoRefreshTimer();
    if (this.storeChangeTimer) {
      clearTimeout(this.storeChangeTimer);
      this.storeChangeTimer = undefined;
    }
    if (this.cardExpiryTimer) {
      clearTimeout(this.cardExpiryTimer);
      this.cardExpiryTimer = undefined;
    }
  }

  private startAutoRefreshTimer(): void {
    this.stopAutoRefreshTimer();
    if (!this.foregroundActive || !this.ctx.scope.active || this.autoRefreshIntervalMs <= 0) return;
    this.autoRefreshTimer = setInterval(() => {
      if (!this.foregroundActive || !this.ctx.scope.active) return;
      void this.syncNow(true).catch(() => {});
    }, this.autoRefreshIntervalMs);
  }

  private stopAutoRefreshTimer(): void {
    if (this.autoRefreshTimer) {
      clearInterval(this.autoRefreshTimer);
      this.autoRefreshTimer = undefined;
    }
  }

  private scheduleStoreChangeSync(): void {
    if (!this.ctx.scope.active) return;
    if (this.storeChangeTimer) clearTimeout(this.storeChangeTimer);
    this.storeChangeTimer = setTimeout(() => {
      this.storeChangeTimer = undefined;
      if (!this.ctx.scope.active) return;
      void this.syncNow(true).catch(() => {});
    }, this.storeChangeDebounceMs);
  }

  private showActiveReminderCard(card: CalendarActiveReminderCard): void {
    if (this.cardExpiryTimer) {
      clearTimeout(this.cardExpiryTimer);
      this.cardExpiryTimer = undefined;
    }
    this.ctx.setState((prev) => ({ ...prev, activeReminderCard: card }));
    const remainingMs = Math.max(0, card.expiresAtMs - this.now());
    this.cardExpiryTimer = setTimeout(() => {
      this.cardExpiryTimer = undefined;
      this.clearActiveReminderCard(card.dedupeKey);
    }, remainingMs);
  }

  private clearActiveReminderCard(matchDedupeKey?: string): void {
    const current = this.ctx.getState().activeReminderCard;
    if (!current) return;
    if (matchDedupeKey && current.dedupeKey !== matchDedupeKey) return;
    if (this.cardExpiryTimer) {
      clearTimeout(this.cardExpiryTimer);
      this.cardExpiryTimer = undefined;
    }
    this.ctx.setState((prev) => ({ ...prev, activeReminderCard: undefined }));
  }

  private reconcileActiveReminderCard(): void {
    const card = this.ctx.getState().activeReminderCard;
    if (!card) return;
    const nowMs = this.now();
    const config = this.hub.getReminderConfig();
    if (!this.foregroundActive || nowMs >= card.expiresAtMs || !config.enabled || this.ctx.getState().stage.open) {
      this.clearActiveReminderCard(card.dedupeKey);
      return;
    }
    const candidates = selectReminderCandidates(this.hub.getCachedSnapshot().events, config);
    const matched = candidates.find(
      (c) =>
        c.dedupeKey === card.dedupeKey ||
        c.aliasKeys.includes(card.dedupeKey) ||
        c.aliasKeys.some((k) => k.startsWith(`${card.eventKey}:`)) ||
        c.event.key === card.eventKey,
    );
    if (!matched) {
      this.clearActiveReminderCard(card.dedupeKey);
      return;
    }
    const leadMs = config.leadMinutes * 60_000;
    if (matched.event.startMs <= nowMs || matched.event.startMs - leadMs > nowMs) {
      this.clearActiveReminderCard(card.dedupeKey);
      return;
    }
    const nextCard = buildReminderCard(matched, nowMs, Boolean(card.quietHours), card.shownAtMs);
    const changed =
      nextCard.eventKey !== card.eventKey ||
      nextCard.dedupeKey !== card.dedupeKey ||
      nextCard.title !== card.title ||
      nextCard.startMs !== card.startMs ||
      nextCard.endMs !== card.endMs ||
      nextCard.allDay !== card.allDay ||
      nextCard.calendarTitle !== card.calendarTitle ||
      nextCard.provider !== card.provider ||
      nextCard.location !== card.location ||
      nextCard.meetingUrl !== card.meetingUrl ||
      nextCard.meetingPlatform !== card.meetingPlatform ||
      nextCard.expiresAtMs !== card.expiresAtMs;
    if (changed) {
      this.showActiveReminderCard(nextCard);
    }
  }

  private projectState(extra: Partial<CalendarPluginState> = {}): CalendarPluginState {
    const cached = this.hub.getCachedSnapshot();
    const feishu = this.hub.getFeishuConnector();
    const feishuIdentity = feishu?.getAppIdentity?.();
    const perm = this.ctx.calendar?.permissionStatus() ?? "unavailable";
    let nextSnapshot!: CalendarPluginState;
    this.ctx.setState((prev) => {
      nextSnapshot = {
        ...prev,
        sources: this.hub.getSourceSummaries(),
        calendars: cached.calendars,
        defaultWriteTarget: this.hub.getDefaultWriteTarget(),
        events: cached.events,
        sourceErrors: cached.sourceErrors,
        ...(cached.lastSyncAt ? { lastSyncAt: cached.lastSyncAt } : {}),
        systemPermission: perm,
        feishuConnectorAvailable: Boolean(feishuIdentity?.configured),
        feishuConnectorAppId: feishuIdentity?.appId || undefined,
        feishuConnectorDomain: feishuIdentity?.domain,
        reminder: this.hub.getReminderConfig(),
        ...extra,
      };
      return nextSnapshot;
    });
    return nextSnapshot;
  }

  private updateContextSlice(): void {
    const summary = formatCalendarContextSlice(this.hub.getCachedSnapshot().events, this.now());
    this.contextSlice?.updateSummary(summary);
  }

  async syncNow(force = false): Promise<CalendarPluginState> {
    if (this.syncInFlight) {
      if (force) this.pendingForceSync = true;
      await this.syncInFlight.catch(() => {});
      if (force && this.syncInFlight) {
        await this.syncInFlight.catch(() => {});
      }
      return this.ctx.getState();
    }

    const runLoop = async (initialForce: boolean) => {
      let currentForce = initialForce;
      do {
        this.pendingForceSync = false;
        const gen = ++this.syncGeneration;
        this.projectState({ syncing: true });
        try {
          const { startMs, endMs } = defaultSyncWindow(this.now());
          await this.hub.listEvents({
            startMs,
            endMs,
            forceRefresh: currentForce,
            updateSnapshot: true,
            updateFallbackCache: true,
          });
          const latestEvents = this.hub.getCachedSnapshot().events;
          this.updateContextSlice();
          this.reminder.reconcile(latestEvents);
          this.reconcileActiveReminderCard();
          this.reminder.arm();
        } finally {
          if (gen === this.syncGeneration && !this.pendingForceSync) {
            this.projectState({ syncing: false });
          }
        }
        currentForce = true;
      } while (this.pendingForceSync && this.ctx.scope.active);
    };

    const run = runLoop(force);
    this.syncInFlight = run;
    try {
      await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = undefined;
      this.projectState({ syncing: false });
    }
    return this.ctx.getState();
  }

  private applyStagePresentation(stageState: CalendarStageState): void {
    this.stageLeaseDispose?.();
    this.stageLeaseDispose = undefined;
    if (stageState.open && this.ctx.stage) {
      this.stageLeaseDispose = this.ctx.stage.usePresentation(
        {
          active: true,
          facePosture: { kind: "split_left", widthRatio: 0.30 },
          drawerDetent: stageState.selectedEventKey ? "medium" : "closed",
          capsulePlacement: "top_bar",
          allowUserSwipeCollapse: true,
          hideDefaultDock: true,
        },
        this.ctx.scope,
      );
    }
    this.ctx.setState((prev) => ({ ...prev, stage: stageState }));
  }

  private openStage(opts: {
    viewMode?: "today" | "week";
    selectedDateIso?: string;
    selectedEventKey?: string;
  } = {}): CalendarPluginState {
    const prev = this.ctx.getState().stage;
    const selectedEventKey = opts.selectedEventKey ?? prev.selectedEventKey;
    const next: CalendarStageState = {
      open: true,
      viewMode: opts.viewMode ?? prev.viewMode,
      selectedDateIso: opts.selectedDateIso ?? prev.selectedDateIso ?? todayDateIso(this.now()),
      ...(selectedEventKey ? { selectedEventKey } : {}),
    };
    this.clearActiveReminderCard();
    this.applyStagePresentation(next);
    return this.ctx.getState();
  }

  private closeStage(): CalendarPluginState {
    const prev = this.ctx.getState().stage;
    this.applyStagePresentation({
      ...prev,
      open: false,
      selectedEventKey: undefined,
    });
    return this.ctx.getState();
  }

  async start(): Promise<void> {
    this.ctx.services.provide(CALENDAR_HUB_SERVICE_ID, this.hub, this.ctx.scope);

    this.ctx.services.whenAvailable<FeishuConnectorService>(
      FEISHU_CONNECTOR_SERVICE_ID,
      (svc, depScope) => {
        this.hub.setFeishuConnector(svc);
        this.projectState();
        const unsub = svc.onAppIdentityChanged?.(() => {
          this.projectState();
        });
        depScope.onDispose(() => {
          unsub?.();
          this.hub.setFeishuConnector(undefined);
          this.projectState();
        });
      },
      this.ctx.scope,
    );

    if (this.ctx.ai) {
      const skillPath = writeCalendarSkillFile(this.ctx);
      this.contextSlice = this.ctx.ai.useContextSlice(
        { summary: "Upcoming 24h calendar: syncing...", priority: 60 },
        this.ctx.scope,
      );
      const { voiceTools, buildTaskTools } = createCalendarTools(this.hub, {
        now: this.now,
        onDataMutated: async () => {
          await this.syncNow(true);
        },
        onOpenStage: (opts) => {
          this.openStage(opts);
        },
      });
      this.ctx.ai.useContribution(
        { skillPaths: [skillPath], voiceTools, taskTools: buildTaskTools },
        this.ctx.scope,
      );
      this.ctx.ai.interceptToolCall((call) => evaluateCalendarToolGuard(call), this.ctx.scope);
    }

    this.ctx.stage?.onHostExit(() => {
      this.closeStage();
    }, this.ctx.scope);

    this.ctx.calendar?.onStoreChanged?.(() => {
      this.scheduleStoreChangeSync();
    }, this.ctx.scope);

    this.ctx.onAppForegroundChange((active) => {
      this.foregroundActive = active;
      if (active) {
        this.startAutoRefreshTimer();
        void this.syncNow(false);
      } else {
        this.stopAutoRefreshTimer();
        this.clearActiveReminderCard();
      }
    }, this.ctx.scope);

    this.ctx.scope.onDispose(async () => {
      this.clearTimers();
      await this.pendingOAuth?.cancel().catch(() => {});
      this.pendingOAuth = undefined;
      this.reminder.stop();
    });

    this.projectState();
    this.startAutoRefreshTimer();
    await this.syncNow(false);
  }

  async stop(): Promise<void> {
    this.clearTimers();
    await this.pendingOAuth?.cancel().catch(() => {});
    this.pendingOAuth = undefined;
    this.reminder.stop();
    this.stageLeaseDispose?.();
    this.stageLeaseDispose = undefined;
  }

  private async beginOAuth(sourceId: string): Promise<CalendarPluginState> {
    const source = this.hub.getSource(sourceId);
    if (!source || (source.provider !== "google" && source.provider !== "feishu")) {
      throw new PluginKernelError({
        stage: "calendar.oauth.begin",
        code: "ERR_CALENDAR_OAUTH_INVALID_SOURCE",
        pluginId: CALENDAR_PLUGIN_ID,
        reason: `Source ${sourceId} does not use OAuth`,
      });
    }
    await this.pendingOAuth?.cancel().catch(() => {});
    const sessionId = randomUUID();
    const pctx = this.hub.providerContext();
    const provider = source.provider;
    const session = await startOAuthLoopbackSession(this.ctx, {
      sessionId,
      sourceId,
      provider,
      buildAuthorizeUrl: (params) => {
        if (provider === "google") {
          if (!source.googleClientId?.trim()) {
            throw new PluginKernelError({
              stage: "calendar.oauth.begin",
              code: "ERR_GOOGLE_MISSING_CLIENT_ID",
              pluginId: CALENDAR_PLUGIN_ID,
              reason: "Google OAuth Client ID is required",
            });
          }
          return buildGoogleAuthorizeUrl({ clientId: source.googleClientId, ...params });
        }
        return buildFeishuAuthorizeUrl(source, params, pctx);
      },
    });
    this.pendingOAuth = session;
    this.projectState({
      oauthSession: {
        sessionId: session.sessionId,
        sourceId,
        provider,
        authorizeUrl: session.authorizeUrl,
        redirectUri: session.redirectUri,
        status: "pending",
        loopbackActive: session.loopbackActive,
      },
    });
    void this.finishOAuthWait(session);
    return this.ctx.getState();
  }

  private async finishOAuthWait(session: PendingOAuthSession): Promise<void> {
    try {
      const payload = await session.waitForCallback();
      if (this.pendingOAuth?.sessionId !== session.sessionId) return;
      this.projectState({
        oauthSession: {
          sessionId: session.sessionId,
          sourceId: session.sourceId,
          provider: session.provider,
          authorizeUrl: session.authorizeUrl,
          redirectUri: session.redirectUri,
          status: "exchanging",
          loopbackActive: session.loopbackActive,
        },
      });
      const source = this.hub.getSource(session.sourceId);
      if (!source) throw new Error("Calendar source removed before OAuth completed");
      const pctx = this.hub.providerContext();
      if (session.provider === "google") {
        await exchangeGoogleOAuthCode(
          source,
          { code: payload.code, redirectUri: session.redirectUri, codeVerifier: session.codeVerifier },
          pctx,
        );
      } else {
        await exchangeFeishuCalendarCode(
          source,
          { code: payload.code, redirectUri: session.redirectUri, codeVerifier: session.codeVerifier },
          pctx,
        );
      }
      if (this.pendingOAuth?.sessionId === session.sessionId) this.pendingOAuth = undefined;
      this.projectState({
        oauthSession: {
          sessionId: session.sessionId,
          sourceId: session.sourceId,
          provider: session.provider,
          authorizeUrl: session.authorizeUrl,
          redirectUri: session.redirectUri,
          status: "succeeded",
          loopbackActive: false,
        },
      });
      await this.syncNow(true);
    } catch (error) {
      if (this.pendingOAuth?.sessionId === session.sessionId) this.pendingOAuth = undefined;
      const failure = extractPluginFailure(error, "calendar.oauth.exchange", "ERR_CALENDAR_OAUTH_FAILED");
      this.projectState({
        oauthSession: {
          sessionId: session.sessionId,
          sourceId: session.sourceId,
          provider: session.provider,
          authorizeUrl: session.authorizeUrl,
          redirectUri: session.redirectUri,
          status: failure.code === "ERR_CALENDAR_OAUTH_CANCELLED" ? "cancelled" : "error",
          loopbackActive: false,
          error: failure,
        },
      });
    }
  }

  async handleCommand(command: CalendarPluginCommand): Promise<CalendarPluginState> {
    switch (command.type) {
      case "sync_now":
        return this.syncNow(command.force ?? true);
      case "request_system_permission": {
        if (this.ctx.calendar?.permissionStatus() === "denied") {
          await this.ctx.calendar.openSettings?.();
        } else {
          await this.ctx.calendar?.requestPermission();
        }
        return this.syncNow(true);
      }
      case "upsert_source": {
        this.hub.upsertSource(command.source);
        return this.syncNow(true);
      }
      case "toggle_source": {
        this.hub.toggleSource(command.sourceId, command.enabled);
        return this.syncNow(true);
      }
      case "remove_source": {
        let clearedOAuth = false;
        if (this.pendingOAuth?.sourceId === command.sourceId) {
          await this.pendingOAuth.cancel().catch(() => {});
          this.pendingOAuth = undefined;
          clearedOAuth = true;
        }
        this.hub.removeSource(command.sourceId);
        if (clearedOAuth) this.projectState({ oauthSession: undefined });
        return this.syncNow(true);
      }
      case "begin_oauth":
        return this.beginOAuth(command.sourceId);
      case "submit_oauth_callback": {
        if (!this.pendingOAuth || this.pendingOAuth.sessionId !== command.sessionId) {
          throw new PluginKernelError({
            stage: "calendar.oauth.submit",
            code: "ERR_CALENDAR_OAUTH_NO_SESSION",
            pluginId: CALENDAR_PLUGIN_ID,
            reason: "No active OAuth session",
          });
        }
        this.pendingOAuth.submitManualInput(command.rawInput);
        await new Promise((r) => setTimeout(r, 10));
        return this.ctx.getState();
      }
      case "cancel_oauth": {
        await this.pendingOAuth?.cancel().catch(() => {});
        this.pendingOAuth = undefined;
        return this.projectState({ oauthSession: undefined });
      }
      case "toggle_calendar": {
        this.hub.toggleCalendar(command.calendarKey, command.enabled);
        return this.syncNow(true);
      }
      case "set_default_write_calendar": {
        this.hub.setDefaultWriteTarget(command.sourceId, command.calendarId);
        return this.projectState();
      }
      case "create_event": {
        await this.hub.createEvent(command.input);
        return this.syncNow(true);
      }
      case "update_event": {
        await this.hub.updateEvent(command.eventKey, command.patch);
        return this.syncNow(true);
      }
      case "delete_event": {
        await this.hub.deleteEvent(command.eventKey);
        const stage = this.ctx.getState().stage;
        if (stage.selectedEventKey === command.eventKey) {
          this.applyStagePresentation({ ...stage, selectedEventKey: undefined });
        }
        return this.syncNow(true);
      }
      case "rsvp_event": {
        await this.hub.rsvpEvent(command.eventKey, command.status);
        return this.syncNow(true);
      }
      case "save_reminder": {
        this.hub.saveReminderConfig(command.reminder);
        this.reminder.reconcile(this.hub.getCachedSnapshot().events);
        this.reconcileActiveReminderCard();
        this.reminder.arm();
        return this.projectState();
      }
      case "dismiss_reminder_card": {
        const key = command.dedupeKey ?? this.ctx.getState().activeReminderCard?.dedupeKey;
        if (key) this.dismissedCardKeys.add(key);
        this.clearActiveReminderCard(command.dedupeKey);
        return this.ctx.getState();
      }
      case "open_stage":
        return this.openStage({
          viewMode: command.viewMode,
          selectedDateIso: command.selectedDateIso,
          selectedEventKey: command.selectedEventKey,
        });
      case "close_stage":
        return this.closeStage();
      case "update_stage": {
        const prev = this.ctx.getState().stage;
        const next: CalendarStageState = {
          ...prev,
          ...(command.viewMode !== undefined ? { viewMode: command.viewMode } : {}),
          ...(command.selectedDateIso !== undefined ? { selectedDateIso: command.selectedDateIso } : {}),
          ...(command.selectedEventKey === null
            ? { selectedEventKey: undefined }
            : command.selectedEventKey !== undefined
              ? { selectedEventKey: command.selectedEventKey }
              : {}),
        };
        this.applyStagePresentation(next);
        return this.ctx.getState();
      }
    }
  }
}

export function calendarDefinition(
  options: CalendarPluginOptions = {},
): PluginDefinition<CalendarPluginState, CalendarPluginCommand> {
  return {
    manifest: calendarManifest,
    initialState: initialCalendarState,
    create: (context) => new CalendarPlugin(context, options),
  };
}

export default calendarDefinition;

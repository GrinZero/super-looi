import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type { CalendarEvent, CalendarReminderConfig, CalendarReminderRecord } from "../contracts.js";

const FIRED_STORAGE_KEY = "calendar.remindersFired.v1";
const MAX_TIMER_STEP_MS = 60_000;
const DEDUPE_RETENTION_MS = 48 * 3_600_000;

export class CalendarReminderScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private fired = new Map<string, number>();
  private stopped = false;
  private checking = false;

  constructor(
    private readonly ctx: PluginContext<any>,
    private readonly deps: {
      readonly now: () => number;
      readonly getConfig: () => CalendarReminderConfig;
      readonly getEvents: () => readonly CalendarEvent[];
      readonly onRecord: (record: CalendarReminderRecord) => void;
    },
  ) {
    const saved = ctx.storage.get<Record<string, number>>(FIRED_STORAGE_KEY);
    if (saved && typeof saved === "object") {
      for (const [k, ts] of Object.entries(saved)) {
        if (typeof ts === "number") this.fired.set(k, ts);
      }
      this.pruneFired();
    }
    ctx.scope.onDispose(() => {
      this.stop();
    });
  }

  private pruneFired(): void {
    const cutoff = this.deps.now() - DEDUPE_RETENTION_MS;
    let changed = false;
    for (const [k, ts] of this.fired.entries()) {
      if (ts < cutoff) {
        this.fired.delete(k);
        changed = true;
      }
    }
    if (changed) this.persistFired();
  }

  private persistFired(): void {
    this.ctx.storage.set(FIRED_STORAGE_KEY, Object.fromEntries(this.fired.entries()));
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  arm(): void {
    if (this.stopped || !this.ctx.scope.active) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const config = this.deps.getConfig();
    if (!config.enabled) return;

    const nowMs = this.deps.now();
    const leadMs = config.leadMinutes * 60_000;
    let nextDelay = MAX_TIMER_STEP_MS;

    for (const ev of this.deps.getEvents()) {
      if (ev.status === "cancelled") continue;
      if (ev.allDay && !config.includeAllDay) continue;
      const fireAt = ev.startMs - leadMs;
      const dedupeKey = `${ev.key}:${ev.startMs}:${config.leadMinutes}`;
      if (this.fired.has(dedupeKey)) continue;
      if (ev.startMs <= nowMs) continue;
      const wait = Math.max(0, fireAt - nowMs);
      if (wait < nextDelay) nextDelay = wait;
    }

    this.timer = setTimeout(() => {
      void this.tick();
    }, nextDelay);
  }

  async tick(): Promise<void> {
    if (this.stopped || !this.ctx.scope.active || this.checking) return;
    this.checking = true;
    try {
      const config = this.deps.getConfig();
      if (!config.enabled) return;

      const nowMs = this.deps.now();
      const leadMs = config.leadMinutes * 60_000;

      for (const ev of this.deps.getEvents()) {
        if (this.stopped || !this.ctx.scope.active) break;
        if (ev.status === "cancelled") continue;
        if (ev.allDay && !config.includeAllDay) continue;
        if (ev.startMs <= nowMs) continue;

        const fireAt = ev.startMs - leadMs;
        if (fireAt > nowMs) continue;

        const dedupeKey = `${ev.key}:${ev.startMs}:${config.leadMinutes}`;
        if (this.fired.has(dedupeKey)) continue;
        this.fired.set(dedupeKey, nowMs);
        this.persistFired();

        const minsLeft = Math.max(1, Math.round((ev.startMs - nowMs) / 60_000));
        const locationNote = ev.location ? `，地点在${ev.location}` : "";
        const spokenText = `${minsLeft}分钟后有日程：${ev.title}${locationNote}。`;

        if (this.ctx.ai?.isQuietHoursNow()) {
          this.deps.onRecord({
            eventKey: ev.key,
            title: ev.title,
            startMs: ev.startMs,
            firedAt: new Date(nowMs).toISOString(),
            spokenText,
            skippedReason: "quiet_hours",
          });
          continue;
        }

        if (!this.ctx.ai?.speak) continue;
        try {
          const receipt = await this.ctx.ai.speak({
            spokenText,
            contextNote: `Upcoming calendar event (${ev.calendarTitle}): ${ev.title} at ${new Date(ev.startMs).toLocaleTimeString()}`,
            delivery: "when_idle",
            respectQuietHours: true,
          });
          this.deps.onRecord({
            eventKey: ev.key,
            title: ev.title,
            startMs: ev.startMs,
            firedAt: new Date(nowMs).toISOString(),
            spokenText,
            ...(receipt.completed ? {} : { skippedReason: "speak_interrupted" }),
          });
        } catch (error) {
          const failure = extractPluginFailure(error, "calendar.reminder.speak", "ERR_CALENDAR_REMINDER_SPEAK");
          this.deps.onRecord({
            eventKey: ev.key,
            title: ev.title,
            startMs: ev.startMs,
            firedAt: new Date(nowMs).toISOString(),
            spokenText,
            skippedReason: "error",
            errorReason: `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`,
          });
        }
      }
    } finally {
      this.checking = false;
      this.arm();
    }
  }
}

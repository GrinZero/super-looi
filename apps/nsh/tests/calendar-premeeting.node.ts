import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { dispatchTerminalDelivery } from "../../../packages/looi-runtime/src/proactive/delivery.js";
import type { ProactiveDeliveryPort } from "../../../packages/looi-runtime/src/proactive/types.js";
import type {
  CalendarActiveReminderCard,
  CalendarEvent,
  CalendarPluginState,
  CalendarReminderRecord,
} from "../plugins/calendar/contracts.js";
import { calendarManifest } from "../plugins/calendar/manifest.js";
import { parseICalEvents } from "../plugins/calendar/runtime/ical.js";
import { calendarDefinition } from "../plugins/calendar/runtime/index.js";
import {
  cleanCandidateUrl,
  enrichEventMeetingLink,
  extractMeetingLink,
  isMeetingEvent,
  normalizeMeetingUrlForDedupe,
  parseSafeMeetingUrl,
  safeMeetingJoinUrl,
} from "../plugins/calendar/runtime/meeting-link.js";
import { CalendarHub } from "../plugins/calendar/runtime/hub.js";
import { secretKey } from "../plugins/calendar/runtime/providers/types.js";
import { canMountFloatingBanner } from "../ui/stage/floating-banner-guard.js";
import {
  CalendarReminderScheduler,
  selectReminderCandidates,
} from "../plugins/calendar/runtime/reminder.js";
import { BodyRuntime } from "../runtime/body.js";
import { createBodyAttentionCapability } from "../runtime/plugins/embodied-drivers.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type {
  NativeSystemCalendarPort,
  PluginManifest,
  SystemCalendarEvent,
} from "../runtime/plugins/shared-types.js";
import {
  SystemCalendarBroker,
  createSystemCalendarCapability,
} from "../runtime/system-calendar.js";
import type { Vault } from "../runtime/vault.js";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMemoryVault(): Vault {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? "",
    set: (k, v) => { map.set(k, v); },
    remove: (k) => { map.delete(k); },
  };
}

function makeStorage() {
  const map = new Map<string, unknown>();
  return {
    get: <T,>(k: string) => map.get(k) as T | undefined,
    set: (k: string, v: unknown) => { map.set(k, v); },
    delete: (k: string) => { map.delete(k); },
    keys: () => Array.from(map.keys()),
  };
}

function makeEvent(overrides: Partial<CalendarEvent> & { key: string; title: string; startMs: number }): CalendarEvent {
  return {
    sourceId: "src-1",
    provider: "system",
    calendarId: "cal-1",
    calendarTitle: "主日历",
    eventId: overrides.key,
    endMs: overrides.startMs + 3_600_000,
    allDay: false,
    canEdit: true,
    canRsvp: false,
    ...overrides,
  };
}

test("meeting-link extracts mainstream platforms, cleans trailing punctuation, and ignores calendar web links", () => {
  const cases: Array<{ input: Parameters<typeof extractMeetingLink>[0]; url: string; platform: string }> = [
    {
      input: { description: "Join Zoom: (https://us02web.zoom.us/j/123456789?pwd=abc)。" },
      url: "https://us02web.zoom.us/j/123456789?pwd=abc",
      platform: "zoom",
    },
    {
      input: { location: "<https://meet.google.com/abc-defg-hij>," },
      url: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
    },
    {
      input: { description: "Teams 链接：https://teams.microsoft.com/l/meetup-join/19%3ameeting_123/0?context=%7b%7d；请准时" },
      url: "https://teams.microsoft.com/l/meetup-join/19%3ameeting_123/0?context=%7b%7d",
      platform: "teams",
    },
    {
      input: { description: "飞书视频会议 https://vc.feishu.cn/j/987654321！" },
      url: "https://vc.feishu.cn/j/987654321",
      platform: "feishu",
    },
    {
      input: { description: "Lark https://vc.larksuite.com/j/112233445）" },
      url: "https://vc.larksuite.com/j/112233445",
      platform: "feishu",
    },
    {
      input: { location: "https://meeting.tencent.com/dm/AbCdEf123456" },
      url: "https://meeting.tencent.com/dm/AbCdEf123456",
      platform: "tencent_meeting",
    },
    {
      input: { description: "钉钉：https://meeting.dingtalk.com/j/xyz789" },
      url: "https://meeting.dingtalk.com/j/xyz789",
      platform: "dingtalk",
    },
    {
      input: { description: "Webex: https://acme.webex.com/meet/alice" },
      url: "https://acme.webex.com/meet/alice",
      platform: "webex",
    },
    {
      input: { description: "Whereby https://whereby.com/team-sync." },
      url: "https://whereby.com/team-sync",
      platform: "whereby",
    },
    {
      input: { description: "Jitsi https://meet.jit.si/super-looi-room?a=1&amp;b=2" },
      url: "https://meet.jit.si/super-looi-room?a=1&b=2",
      platform: "jitsi",
    },
  ];

  for (const c of cases) {
    const res = extractMeetingLink(c.input);
    assert.ok(res, `expected link for ${c.platform}`);
    assert.equal(res.meetingUrl, c.url);
    assert.equal(res.meetingPlatform, c.platform);
  }

  // Balanced parens in URL are preserved; trailing extra ')' stripped
  assert.equal(
    cleanCandidateUrl("https://example.com/room(v2))。"),
    "https://example.com/room(v2)",
  );

  // Ordinary calendar web links must NOT be treated as join links
  assert.equal(
    extractMeetingLink({
      url: "https://calendar.google.com/calendar/event?eid=abc123",
      description: "详情见 https://applink.feishu.cn/client/calendar/event/detail?id=1",
    }),
    undefined,
  );
  assert.equal(
    extractMeetingLink({ url: "https://outlook.office.com/calendar/item/123" }),
    undefined,
  );
  assert.equal(
    extractMeetingLink({ url: "https://www.icloud.com/calendar/event/abc" }),
    undefined,
  );

  // Explicit conference link beats url/location/description
  const prio = extractMeetingLink({
    explicitUrl: "https://meet.google.com/aaa-bbbb-ccc",
    location: "https://us02web.zoom.us/j/999",
    description: "https://meeting.tencent.com/dm/zzz",
  });
  assert.equal(prio?.meetingPlatform, "google_meet");

  // iCal X-GOOGLE-CONFERENCE parsing
  const nowMs = Date.UTC(2026, 11, 22, 2, 0, 0);
  const parsed = parseICalEvents(
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:ical-conf-1",
      "DTSTART:20261222T030000Z",
      "DTEND:20261222T040000Z",
      "SUMMARY:Architecture Sync",
      "X-GOOGLE-CONFERENCE:https://meet.google.com/xyz-uvwx-rst",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
    nowMs,
    nowMs + 86_400_000,
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.conferenceUrl, "https://meet.google.com/xyz-uvwx-rst");
});

test("selectReminderCandidates filters declined/all-day/non-meeting events and deduplicates cross-source meetings picking richest event", () => {
  const base = Date.UTC(2026, 11, 22, 6, 0, 0);
  const events: CalendarEvent[] = [
    makeEvent({ key: "cancelled", title: "Cancelled Sync", startMs: base, status: "cancelled" }),
    makeEvent({ key: "declined", title: "Declined Sync", startMs: base, myRsvp: "declined" }),
    makeEvent({ key: "allday", title: "公司周年庆", startMs: base, allDay: true }),
    makeEvent({ key: "personal", title: "理发", startMs: base }),
    // Same meeting in System (sparse) and Feishu (rich with meetingUrl & attendees), 90s skew
    makeEvent({
      key: "sys-dup",
      provider: "system",
      sourceId: "sys",
      title: "产品周会",
      startMs: base,
    }),
    enrichEventMeetingLink(
      makeEvent({
        key: "fs-dup",
        provider: "feishu",
        sourceId: "feishu",
        title: "产品周会",
        startMs: base + 90_000,
        location: "3F-B2",
        attendees: [{ name: "Alice", isSelf: false }, { name: "Me", isSelf: true }],
        description: "入会：https://vc.feishu.cn/j/555666777",
      }),
    ),
    // Different titles across sources, same normalized meetingUrl -> deduplicated!
    enrichEventMeetingLink(
      makeEvent({
        key: "g-url-dup",
        provider: "google",
        sourceId: "google",
        title: "Weekly Design Review",
        startMs: base + 3_600_000,
        description: "https://us02web.zoom.us/j/888999000",
      }),
    ),
    enrichEventMeetingLink(
      makeEvent({
        key: "sys-url-dup",
        provider: "system",
        sourceId: "sys",
        title: "设计评审（副本）",
        startMs: base + 3_600_000,
        location: "https://us02web.zoom.us/j/888999000/",
        attendees: [{ name: "Bob", isSelf: false }],
      }),
    ),
  ];

  // meetingsOnly = false, includeAllDay = false
  const allNonAllDay = selectReminderCandidates(events, {
    enabled: true,
    leadMinutes: 10,
    includeAllDay: false,
    meetingsOnly: false,
  });
  assert.deepEqual(
    allNonAllDay.map((c) => c.event.key).sort(),
    ["fs-dup", "personal", "sys-url-dup"],
  );
  // Richer Feishu event chosen over sparse System event
  const weekly = allNonAllDay.find((c) => c.event.key === "fs-dup")!;
  assert.equal(weekly.event.meetingPlatform, "feishu");
  assert.ok(weekly.aliasKeys.some((k) => k.startsWith("sys-dup:")));

  // meetingsOnly = true filters out personal haircut
  const meetingsOnly = selectReminderCandidates(events, {
    enabled: true,
    leadMinutes: 10,
    includeAllDay: false,
    meetingsOnly: true,
  });
  assert.deepEqual(
    meetingsOnly.map((c) => c.event.key).sort(),
    ["fs-dup", "sys-url-dup"],
  );
  assert.equal(isMeetingEvent(events.find((e) => e.key === "personal")!), false);

  // includeAllDay = true includes all-day event when meetingsOnly = false
  const withAllDay = selectReminderCandidates(events, {
    enabled: true,
    leadMinutes: 10,
    includeAllDay: true,
    meetingsOnly: false,
  });
  assert.ok(withAllDay.some((c) => c.event.key === "allday"));
});

test("Proactive dispatchTerminalDelivery reports failure when postOsNotification returns false", async () => {
  const delivery: ProactiveDeliveryPort = {
    speak: async () => ({ completed: false, channel: "none" }),
    recordContext: () => {},
    showVisual: () => {},
    postOsNotification: async () => false,
  };
  const result = await dispatchTerminalDelivery({
    delivery,
    event: {
      id: "cal-test-1",
      source: "plugin:calendar",
      category: "reminder",
      contract: "user_explicit",
      title: "Standup",
      rawSummary: "10 分钟后开始",
    },
    action: "os_notification",
    reason: "App in background",
    suppressedReason: "app_background",
    startedAtMs: 1000,
    nowMs: 1005,
    gateStage: "hard_gate",
    osSilent: false,
    redact: (t) => t,
  });
  assert.equal(result.channel, "none");
  assert.equal(result.error?.code, "ERR_OS_NOTIFICATION_UNAVAILABLE");
});

test("CalendarReminderScheduler state machine: retries transient failures with capped backoff, persists delivered, handles quiet hours and expiry", async () => {
  const storage = makeStorage();
  const scope = createEffectScope("rem-test");
  let nowMs = Date.UTC(2026, 11, 22, 5, 52, 0);
  const startMs = nowMs + 8 * 60_000;
  let events: CalendarEvent[] = [
    enrichEventMeetingLink(
      makeEvent({
        key: "ev-retry",
        title: "周会",
        startMs,
        description: "https://meet.google.com/aaa-bbbb-ccc",
      }),
    ),
  ];
  let quiet = false;
  let foreground = true;
  const records: CalendarReminderRecord[] = [];
  const cards: CalendarActiveReminderCard[] = [];
  const cues: string[] = [];
  const seenProposalIds: string[] = [];
  let proposalBehavior: "fail_os" | "throw" | "speak_ok" | "visual_ok" = "fail_os";

  const ctx: any = {
    scope,
    storage,
    ai: {
      isQuietHoursNow: () => quiet,
      proposeAnnouncement: async (p: any) => {
        seenProposalIds.push(p.id);
        if (proposalBehavior === "throw") throw new Error("TTS engine offline");
        if (proposalBehavior === "fail_os") {
          return {
            action: "os_notification",
            spoken: false,
            channel: "none",
            followUpExpected: false,
            reason: "Native notification bridge returned false",
            error: { stage: "proactive.os_notification", code: "ERR_OS_NOTIFICATION_UNAVAILABLE", reason: "false" },
          };
        }
        if (proposalBehavior === "visual_ok") {
          return {
            action: "visual_only",
            spoken: false,
            channel: "visual_only",
            followUpExpected: false,
            reason: "Quiet hours",
            suppressedReason: "quiet_hours_suppressed",
          };
        }
        return {
          action: "speak_now",
          spoken: true,
          channel: "standby_tts",
          followUpExpected: false,
          reason: "ok",
        };
      },
    },
  };

  const scheduler = new CalendarReminderScheduler(ctx, {
    now: () => nowMs,
    getConfig: () => ({ enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false }),
    getEvents: () => events,
    isForeground: () => foreground,
    isExclusiveStage: () => false,
    retryBackoffMs: 60_000,
    maxRetryAttempts: 3,
    onRecord: (r) => records.push(r),
    onShowCard: (c) => cards.push(c),
    onAttentionCue: (e) => cues.push(e.key),
  });

  try {
    // Attempt 1: os_notification failed -> retrying (not permanently delivered!)
    foreground = false;
    await scheduler.tick();
    assert.equal(records.at(-1)?.state, "retrying");
    assert.equal(records.at(-1)?.attempt, 1);
    assert.equal(records.at(-1)?.skippedReason, "os_notification_failed");
    assert.equal(cards.length, 0);

    // Within backoff -> does not fire again
    nowMs += 30_000;
    await scheduler.tick();
    assert.equal(seenProposalIds.length, 1);

    // After backoff -> attempt 2 uses distinct event id (_a2) and throws -> still retrying
    nowMs += 35_000;
    proposalBehavior = "throw";
    foreground = true;
    await scheduler.tick();
    assert.equal(seenProposalIds.length, 2);
    assert.notEqual(seenProposalIds[0], seenProposalIds[1]);
    assert.equal(records.at(-1)?.state, "retrying");
    assert.equal(records.at(-1)?.attempt, 2);
    assert.equal(cards.length, 1);
    assert.equal(cues.length, 1);

    // After backoff -> attempt 3 succeeds -> delivered & persisted (never fires again)
    nowMs += 65_000;
    proposalBehavior = "speak_ok";
    await scheduler.tick();
    assert.equal(records.at(-1)?.state, "delivered");
    assert.equal(records.at(-1)?.attempt, 3);
    nowMs += 65_000;
    await scheduler.tick();
    assert.equal(seenProposalIds.length, 3);

    // Quiet hours visual downgrade marks delivered (no retry spam) & suppresses attention cue
    const qStart = nowMs + 5 * 60_000;
    events = [makeEvent({ key: "ev-quiet", title: "深夜对齐", startMs: qStart })];
    quiet = true;
    proposalBehavior = "visual_ok";
    const cuesBeforeQuiet = cues.length;
    await scheduler.tick();
    assert.equal(records.at(-1)?.state, "delivered");
    assert.equal(records.at(-1)?.skippedReason, "quiet_hours");
    assert.equal(cards.at(-1)?.quietHours, true);
    assert.equal(cues.length, cuesBeforeQuiet);
    nowMs += 65_000;
    await scheduler.tick();
    assert.equal(seenProposalIds.length, 4);

    // Capped retry stops after maxRetryAttempts
    quiet = false;
    const capStart = nowMs + 9 * 60_000;
    events = [makeEvent({ key: "ev-cap", title: "永远失败", startMs: capStart })];
    proposalBehavior = "throw";
    await scheduler.tick();
    assert.equal(records.at(-1)?.state, "retrying");
    nowMs += 61_000;
    await scheduler.tick();
    assert.equal(records.at(-1)?.state, "retrying");
    nowMs += 61_000;
    await scheduler.tick();
    assert.equal(records.at(-1)?.state, "skipped");
    assert.equal(records.at(-1)?.attempt, 3);
    nowMs += 120_000;
    await scheduler.tick();
    assert.equal(seenProposalIds.length, 7);

    // Expired event never triggers
    events = [makeEvent({ key: "ev-exp", title: "已过期会议", startMs: nowMs - 1_000 })];
    await scheduler.tick();
    assert.equal(seenProposalIds.length, 7);
  } finally {
    scheduler.stop();
    await scope.dispose();
  }
});

test("CalendarPlugin handles rolling auto-refresh and foreground pause/resume", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cal-auto-"));
  const db = new DatabaseSync(":memory:");
  let listEventsCalls = 0;
  const port: NativeSystemCalendarPort = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    listCalendars: async () => [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }],
    listEvents: async () => {
      listEventsCalls++;
      return [];
    },
    createEvent: async () => { throw new Error("unused"); },
    updateEvent: async () => { throw new Error("unused"); },
    deleteEvent: async () => {},
  };
  const calBroker = new SystemCalendarBroker();
  calBroker.attachNativePort(port);
  const host = new PluginHost(
    db,
    [calendarDefinition({ now: () => Date.UTC(2026, 11, 22, 5, 52, 0), autoRefreshIntervalMs: 60 })],
    {
      resolvePluginPaths: (id) => ({ dataDir: path.join(root, id, "data"), cacheDir: path.join(root, id, "cache") }),
      createSystemCalendarCapability: (m, s) => createSystemCalendarCapability(m, s, calBroker),
    },
  );
  await host.startAll();
  try {
    const beforeAuto = listEventsCalls;
    await wait(160);
    assert.ok(listEventsCalls > beforeAuto, "auto-refresh should run in foreground");

    host.setForegroundActive(false);
    const countWhileBg = listEventsCalls;
    await wait(160);
    assert.equal(listEventsCalls, countWhileBg, "auto-refresh must pause in background");

    host.setForegroundActive(true);
    await wait(30);
    assert.ok(listEventsCalls > countWhileBg, "foreground resume should trigger immediate sync");
  } finally {
    await host.close();
    calBroker.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CalendarPlugin handles coalesced sync, debounced store change, and card lifecycle", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cal-enh-"));
  const db = new DatabaseSync(":memory:");
  let nowMs = Date.UTC(2026, 11, 22, 5, 52, 0);
  let listEventsCalls = 0;
  let releaseSlowSync: (() => void) | undefined;
  let blockNextSync = false;
  let storeChangedListener: (() => void) | undefined;
  let observingFlag = false;
  let systemEvents: SystemCalendarEvent[] = [
    {
      id: "e1",
      calendarId: "c1",
      title: "会前卡片测试",
      description: "https://us02web.zoom.us/j/123123123",
      startMs: nowMs + 8 * 60_000,
      endMs: nowMs + 68 * 60_000,
      allDay: false,
    },
  ];

  const port: NativeSystemCalendarPort = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    listCalendars: async () => [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }],
    listEvents: async () => {
      listEventsCalls++;
      if (blockNextSync) {
        blockNextSync = false;
        await new Promise<void>((resolve) => { releaseSlowSync = resolve; });
      }
      return systemEvents;
    },
    createEvent: async () => { throw new Error("unused"); },
    updateEvent: async () => { throw new Error("unused"); },
    deleteEvent: async () => {},
    setObserving: (enabled) => { observingFlag = enabled; },
    onStoreChanged: (listener) => {
      storeChangedListener = listener;
      return () => { storeChangedListener = undefined; };
    },
  };

  const calBroker = new SystemCalendarBroker();
  calBroker.attachNativePort(port);

  const host = new PluginHost(
    db,
    [
      calendarDefinition({
        now: () => nowMs,
        autoRefreshIntervalMs: 60_000,
        storeChangeDebounceMs: 40,
      }),
    ],
    {
      resolvePluginPaths: (id) => ({ dataDir: path.join(root, id, "data"), cacheDir: path.join(root, id, "cache") }),
      createSystemCalendarCapability: (m, s) => createSystemCalendarCapability(m, s, calBroker),
      aiBridge: {
        isQuietHoursNow: () => false,
        speak: async () => ({ completed: true }),
      },
    },
  );

  await host.startAll();
  try {
    assert.equal(observingFlag, true);
    await wait(25);
    let st = host.snapshot("calendar").state as CalendarPluginState;
    assert.ok(st.activeReminderCard, "pre-meeting card should appear when foreground reminder fires");
    assert.equal(st.activeReminderCard?.meetingPlatform, "zoom");

    // Debounced store change coalesces rapid burst into a single sync and cancels removed event's card
    const beforeChange = listEventsCalls;
    systemEvents = [];
    storeChangedListener?.();
    storeChangedListener?.();
    storeChangedListener?.();
    await wait(20);
    assert.equal(listEventsCalls, beforeChange, "should wait for debounce");
    await wait(60);
    assert.equal(listEventsCalls, beforeChange + 1, "burst should coalesce into 1 sync");
    st = host.snapshot("calendar").state as CalendarPluginState;
    assert.equal(st.activeReminderCard, undefined);

    // Background hides active card
    systemEvents = [
      {
        id: "e1b",
        calendarId: "c1",
        title: "切后台自动收起",
        startMs: nowMs + 8 * 60_000,
        endMs: nowMs + 68 * 60_000,
        allDay: false,
      },
    ];
    await host.sendCommand("calendar", { type: "sync_now", force: true });
    await wait(25);
    assert.ok((host.snapshot("calendar").state as CalendarPluginState).activeReminderCard);
    host.setForegroundActive(false);
    assert.equal((host.snapshot("calendar").state as CalendarPluginState).activeReminderCard, undefined);
    host.setForegroundActive(true);
    await wait(25);

    // Coalescing concurrent syncNow calls: force=false shares in-flight; force=true queues 1 follow-up
    blockNextSync = true;
    const baseCalls = listEventsCalls;
    const p1 = host.sendCommand("calendar", { type: "sync_now", force: false });
    await wait(15);
    const p2 = host.sendCommand("calendar", { type: "sync_now", force: false });
    const p3 = host.sendCommand("calendar", { type: "sync_now", force: true });
    assert.equal(listEventsCalls, baseCalls + 1, "in-flight sync should prevent concurrent upstream storm");
    releaseSlowSync?.();
    await Promise.all([p1, p2, p3]);
    assert.equal(listEventsCalls, baseCalls + 2, "queued force sync should run exactly once after in-flight finishes");

    // New event triggers card -> dismiss prevents re-showing -> open_stage focuses selectedEventKey
    systemEvents = [
      {
        id: "e2",
        calendarId: "c1",
        title: "飞书评审会",
        description: "https://vc.feishu.cn/j/444555666",
        startMs: nowMs + 7 * 60_000,
        endMs: nowMs + 67 * 60_000,
        allDay: false,
      },
    ];
    await host.sendCommand("calendar", { type: "sync_now", force: true });
    await wait(25);
    st = host.snapshot("calendar").state as CalendarPluginState;
    assert.ok(st.activeReminderCard);
    const cardKey = st.activeReminderCard!.dedupeKey;
    const evKey = st.activeReminderCard!.eventKey;
    await host.sendCommand("calendar", { type: "dismiss_reminder_card", dedupeKey: cardKey });
    assert.equal((host.snapshot("calendar").state as CalendarPluginState).activeReminderCard, undefined);

    await host.sendCommand("calendar", { type: "open_stage", viewMode: "today", selectedEventKey: evKey });
    st = host.snapshot("calendar").state as CalendarPluginState;
    assert.equal(st.stage.open, true);
    assert.equal(st.stage.selectedEventKey, evKey);
  } finally {
    await host.close();
    calBroker.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("calendarManifest uses least-privilege body.attention and gracefully degrades when disconnected/quiet/stage-busy", async () => {
  assert.ok(calendarManifest.permissions.includes("body.attention"));
  assert.equal(calendarManifest.permissions.includes("body.motion"), false);

  const scope = createEffectScope("attn-test");
  const vault = makeMemoryVault();
  const body = new BodyRuntime({ vault, assertUiAction: () => {} });

  try {
    // Plugin without permission gets undefined
    const noPermManifest: PluginManifest = {
      ...calendarManifest,
      id: "no-perm",
      permissions: ["calendar.system"],
    };
    assert.equal(createBodyAttentionCapability(noPermManifest, scope, body), undefined);

    // Disconnected body degrades silently
    let quiet = false;
    let exclusive = false;
    const cap = createBodyAttentionCapability(calendarManifest, scope, body, {
      isQuietHoursNow: () => quiet,
      hasExclusiveStage: () => exclusive,
    })!;
    assert.equal(cap.isAvailable(), false);
    assert.deepEqual(await cap.performCue("gentle_nod"), { performed: false, reason: "body_disconnected" });

    // Connected simulation body performs gentle_nod and restores head angle
    await body.configure({ mode: "simulation" });
    await body.connect("sim-looi-dock");
    body.setSimulatedDock(true);
    const beforeDeg = body.status().headDegrees;
    assert.equal(cap.isAvailable(), true);
    const cueRes = await cap.performCue("gentle_nod");
    assert.equal(cueRes.performed, true);
    assert.equal(body.status().headDegrees, beforeDeg);

    // Quiet hours blocks cue gracefully
    quiet = true;
    assert.equal(cap.isAvailable(), false);
    assert.deepEqual(await cap.performCue("gentle_nod"), { performed: false, reason: "quiet_hours" });

    // Exclusive stage blocks cue gracefully
    quiet = false;
    exclusive = true;
    assert.equal(cap.isAvailable(), false);
    assert.deepEqual(await cap.performCue("gentle_nod"), { performed: false, reason: "exclusive_stage" });
  } finally {
    await scope.dispose();
    body.close();
  }
});

test("Round 2 P1.1: meeting URL rejects http, userinfo spoofing, and unknown domains; preserves identifying query params", () => {
  // Reject plaintext http, userinfo spoofing, and unknown/other domains
  assert.equal(parseSafeMeetingUrl("http://us02web.zoom.us/j/123456"), undefined);
  assert.equal(parseSafeMeetingUrl("https://meet.google.com@evil.example/abc-defg-hij"), undefined);
  assert.equal(parseSafeMeetingUrl("https://user:pass@us02web.zoom.us/j/123456"), undefined);
  assert.equal(parseSafeMeetingUrl("https://fake-zoom.evil.example/j/123456"), undefined);
  assert.equal(safeMeetingJoinUrl("https://random-conference.example.com/room/1"), undefined);

  // ICS CONFERENCE with unsafe URLs yields no meetingUrl
  assert.equal(
    extractMeetingLink({
      explicitUrl: "https://meet.google.com@evil.example/room",
      url: "http://us02web.zoom.us/j/111",
      location: "https://untrusted.example.org/meet",
    }),
    undefined,
  );
  // enrichEventMeetingLink strips tampered/invalid pre-populated meetingUrl
  const stripped = enrichEventMeetingLink(
    makeEvent({
      key: "evil",
      title: "Unsafe Link",
      startMs: Date.UTC(2026, 11, 22, 6, 0, 0),
      meetingUrl: "https://meet.google.com@evil.example/abc",
      meetingPlatform: "other",
    }),
  );
  assert.equal(stripped.meetingUrl, undefined);
  assert.equal(stripped.meetingPlatform, undefined);

  // Preserves meeting-identifying query params while ignoring tracking params
  const m1 = normalizeMeetingUrlForDedupe("https://teams.microsoft.com/l/meetup-join/room?meetingId=111&utm_source=email");
  const m2 = normalizeMeetingUrlForDedupe("https://teams.microsoft.com/l/meetup-join/room?meetingId=222&utm_source=slack");
  const m1Dup = normalizeMeetingUrlForDedupe("https://teams.microsoft.com/l/meetup-join/room?meetingId=111&from=app");
  assert.notEqual(m1, m2);
  assert.equal(m1, m1Dup);

  const w1 = normalizeMeetingUrlForDedupe("https://acme.webex.com/wbxmjs/joinservice/sites/acme/meeting/download?MTID=aaa&ref=1");
  const w2 = normalizeMeetingUrlForDedupe("https://acme.webex.com/wbxmjs/joinservice/sites/acme/meeting/download?MTID=bbb&ref=2");
  assert.notEqual(w1, w2);
});

test("Round 2 P1.2: BodyRuntime blocks attention cue in background and cancels delayed restore on new head control", async () => {
  const scope = createEffectScope("attn-r2");
  const vault = makeMemoryVault();
  const body = new BodyRuntime({ vault, assertUiAction: () => {} });
  try {
    await body.configure({ mode: "simulation" });
    await body.connect("sim-looi-dock");
    body.setSimulatedDock(true);
    const cap = createBodyAttentionCapability(calendarManifest, scope, body)!;

    // Background blocks cue
    body.setForegroundActive(false);
    assert.equal(cap.isAvailable(), false);
    assert.deepEqual(await cap.performCue("gentle_nod"), { performed: false, reason: "app_background" });

    // Foreground cue interrupted by user control keeps 70° instead of restoring to 55°
    body.setForegroundActive(true);
    await body.control({ action: "head_set", headDegrees: 55 });
    const cuePromise = body.performAttentionCue("gentle_nod", {
      holder: "plugin:calendar",
      restoreDelayMs: 250,
    });
    for (let i = 0; i < 40 && body.status().headDegrees === 55; i++) {
      await wait(15);
    }
    assert.notEqual(body.status().headDegrees, 55, "cue should have nodded away from 55°");
    await body.control({ action: "head_set", headDegrees: 70 });
    const cueRes = await cuePromise;
    assert.equal(cueRes.performed, false);
    assert.ok(cueRes.reason === "restore_cancelled" || cueRes.reason === "cue_cancelled");
    await wait(280);
    assert.equal(body.status().headDegrees, 70);

    // Background transition mid-cue also cancels pending restore promptly
    const bgCuePromise = body.performAttentionCue("gentle_nod", {
      holder: "plugin:calendar",
      restoreDelayMs: 500,
    });
    for (let i = 0; i < 40 && body.status().headDegrees === 70; i++) {
      await wait(15);
    }
    const noddedDeg = body.status().headDegrees;
    body.setForegroundActive(false);
    const bgRes = await bgCuePromise;
    assert.equal(bgRes.performed, false);
    assert.ok(bgRes.reason === "restore_cancelled" || bgRes.reason === "cue_cancelled");
    await wait(100);
    assert.equal(body.status().headDegrees, noddedDeg);
  } finally {
    await scope.dispose();
    body.close();
  }
});

test("Round 2 P1.3: canMountFloatingBanner enforces stage.ui permission, active lifecycle, and exclusive stage", () => {
  const base = {
    pluginId: "calendar",
    enabled: true,
    lifecycle: "active",
    permissions: ["stage.ui"],
    activeStage: null,
  };
  assert.equal(canMountFloatingBanner(base), true);
  assert.equal(canMountFloatingBanner({ ...base, enabled: false }), false);
  assert.equal(canMountFloatingBanner({ ...base, lifecycle: "stopped" }), false);
  assert.equal(canMountFloatingBanner({ ...base, lifecycle: "starting" }), false);
  assert.equal(canMountFloatingBanner({ ...base, permissions: ["calendar.system"] }), false);
  assert.equal(
    canMountFloatingBanner({
      ...base,
      activeStage: {
        pluginId: "werewolf",
        presentation: { active: true, title: "Werewolf" } as any,
      },
    }),
    false,
  );
  assert.equal(
    canMountFloatingBanner({
      ...base,
      activeStage: {
        pluginId: "calendar",
        presentation: { active: true, title: "Calendar" } as any,
      },
    }),
    true,
  );
});

test("Round 2 P1.4 & P1.5: same-source non-dedupe, group-before-declined, and cross-source alias backfill", async () => {
  const base = Date.UTC(2026, 11, 22, 6, 0, 0);
  const config = { enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false };

  // P1.4: Same-source events with identical title & startMs in different rooms stay separate
  const sameSourceA = makeEvent({ key: "s1-r1", sourceId: "sys", title: "1:1", startMs: base, location: "Room A" });
  const sameSourceB = makeEvent({ key: "s1-r2", sourceId: "sys", title: "1:1", startMs: base, location: "Room B" });
  const sameSourceCands = selectReminderCandidates([sameSourceA, sameSourceB], config);
  assert.equal(sameSourceCands.length, 2);

  // P1.5 scenario 2: Cross-source group where copy A is declined and copy B has no RSVP suppresses whole group
  const crossDeclined = enrichEventMeetingLink(
    makeEvent({
      key: "fs-dec",
      sourceId: "feishu",
      provider: "feishu",
      title: "季度复盘",
      startMs: base,
      myRsvp: "declined",
      description: "https://vc.feishu.cn/j/111222333",
    }),
  );
  const crossNoRsvp = enrichEventMeetingLink(
    makeEvent({
      key: "sys-norsvp",
      sourceId: "sys",
      provider: "system",
      title: "季度复盘",
      startMs: base + 60_000,
      description: "https://vc.feishu.cn/j/111222333",
    }),
  );
  assert.equal(selectReminderCandidates([crossDeclined, crossNoRsvp], config).length, 0);

  // P1.4 + P1.5 delivered isolation: delivering same-source 1:1 A does NOT suppress same-source 1:1 B;
  // delivering cross-source copy A and later syncing copy B (90s skew) backfills B so removing A never re-triggers B.
  const storage = makeStorage();
  const scope = createEffectScope("rem-r2-dedupe");
  const nowMs = base - 5 * 60_000;
  let events: CalendarEvent[] = [sameSourceA, sameSourceB];
  const spoken: string[] = [];
  const ctx: any = {
    scope,
    storage,
    ai: {
      isQuietHoursNow: () => false,
      proposeAnnouncement: async (p: any) => {
        spoken.push(p.title + "@" + p.id);
        return { action: "speak_now", spoken: true, channel: "standby_tts", followUpExpected: false, reason: "ok" };
      },
    },
  };
  const scheduler = new CalendarReminderScheduler(ctx, {
    now: () => nowMs,
    getConfig: () => config,
    getEvents: () => events,
    isForeground: () => true,
    onRecord: () => {},
  });
  try {
    await scheduler.tick();
    assert.equal(spoken.length, 2, "both same-source 1:1 events must trigger separately");

    // Cross-source copy A delivered alone
    const copyA = enrichEventMeetingLink(
      makeEvent({
        key: "x-a",
        sourceId: "src-a",
        provider: "google",
        title: "Cross Sync",
        startMs: base,
        description: "https://meet.google.com/aaa-bbbb-ccc",
      }),
    );
    const copyB = enrichEventMeetingLink(
      makeEvent({
        key: "x-b",
        sourceId: "src-b",
        provider: "system",
        title: "Cross Sync Copy",
        startMs: base + 90_000,
        description: "https://meet.google.com/aaa-bbbb-ccc",
      }),
    );
    events = [copyA];
    scheduler.reconcile(events);
    await scheduler.tick();
    assert.equal(spoken.length, 3);

    // Copy B arrives alongside A (90s skew) -> skipped and backfilled
    events = [copyA, copyB];
    scheduler.reconcile(events);
    await scheduler.tick();
    assert.equal(spoken.length, 3);

    // Copy A disappears -> Copy B must remain suppressed (even across restart from storage!)
    events = [copyB];
    const scope2 = createEffectScope("rem-r2-dedupe-2");
    const scheduler2 = new CalendarReminderScheduler(
      { ...ctx, scope: scope2 },
      { now: () => nowMs, getConfig: () => config, getEvents: () => events, onRecord: () => {} },
    );
    try {
      await scheduler2.tick();
      assert.equal(spoken.length, 3, "copy B alias must survive removal of copy A and restart");
    } finally {
      scheduler2.stop();
      await scope2.dispose();
    }
  } finally {
    scheduler.stop();
    await scope.dispose();
  }
});

test("Round 2 P1.6: async snapshot change aborts stale batch without delivering cancelled event or writing stale retry", async () => {
  const storage = makeStorage();
  const scope = createEffectScope("rem-r2-race");
  const nowMs = Date.UTC(2026, 11, 22, 5, 55, 0);
  const ev1 = makeEvent({ key: "race-1", title: "First", startMs: nowMs + 5 * 60_000 });
  const ev2 = makeEvent({ key: "race-2", title: "Second Cancelled", startMs: nowMs + 6 * 60_000 });
  let events: CalendarEvent[] = [ev1, ev2];
  let releaseFirst!: () => void;
  const proposedTitles: string[] = [];
  const records: CalendarReminderRecord[] = [];
  const shownCards: CalendarActiveReminderCard[] = [];

  const ctx: any = {
    scope,
    storage,
    ai: {
      isQuietHoursNow: () => false,
      proposeAnnouncement: async (p: any) => {
        proposedTitles.push(p.title);
        if (p.title === "First") {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return { action: "speak_now", spoken: false, channel: "none", followUpExpected: false, reason: "transient" };
        }
        return { action: "speak_now", spoken: true, channel: "standby_tts", followUpExpected: false, reason: "ok" };
      },
    },
  };
  const scheduler = new CalendarReminderScheduler(ctx, {
    now: () => nowMs,
    getConfig: () => ({ enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false }),
    getEvents: () => events,
    isForeground: () => true,
    onRecord: (r) => records.push(r),
    onShowCard: (c) => shownCards.push(c),
  });
  try {
    const tickPromise = scheduler.tick();
    await wait(15);
    assert.deepEqual(proposedTitles, ["First"]);
    // Cancel both events mid-await
    events = [];
    scheduler.reconcile(events);
    releaseFirst();
    await tickPromise;

    assert.deepEqual(proposedTitles, ["First"], "stale batch must not proceed to cancelled Second event");
    assert.equal(records.some((r) => r.eventKey === "race-1" && r.state === "retrying"), false);
    assert.equal(shownCards.some((c) => c.eventKey === "race-2"), false);
  } finally {
    scheduler.stop();
    await scope.dispose();
  }
});

test("Round 2 P1.7: active reminder card refreshes title/location/meetingUrl/eventKey in place without re-speaking", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cal-live-card-"));
  const db = new DatabaseSync(":memory:");
  const nowMs = Date.UTC(2026, 11, 22, 5, 52, 0);
  let speakCount = 0;
  let sysEvents: SystemCalendarEvent[] = [
    {
      id: "live-1",
      calendarId: "c1",
      title: "产品对齐",
      location: "3F-A",
      description: "https://us02web.zoom.us/j/123123123",
      startMs: nowMs + 8 * 60_000,
      endMs: nowMs + 68 * 60_000,
      allDay: false,
    },
  ];
  const port: NativeSystemCalendarPort = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    listCalendars: async () => [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }],
    listEvents: async () => sysEvents,
    createEvent: async () => { throw new Error("unused"); },
    updateEvent: async () => { throw new Error("unused"); },
    deleteEvent: async () => {},
  };
  const calBroker = new SystemCalendarBroker();
  calBroker.attachNativePort(port);
  const host = new PluginHost(
    db,
    [calendarDefinition({ now: () => nowMs, autoRefreshIntervalMs: 60_000 })],
    {
      resolvePluginPaths: (id) => ({ dataDir: path.join(root, id, "data"), cacheDir: path.join(root, id, "cache") }),
      createSystemCalendarCapability: (m, s) => createSystemCalendarCapability(m, s, calBroker),
      aiBridge: {
        isQuietHoursNow: () => false,
        speak: async () => {
          speakCount++;
          return { completed: true };
        },
      },
    },
  );
  await host.startAll();
  try {
    await wait(30);
    const initial = (host.snapshot("calendar").state as CalendarPluginState).activeReminderCard!;
    assert.equal(initial.meetingUrl, "https://us02web.zoom.us/j/123123123");
    assert.equal(speakCount, 1);

    // Update meeting link, title, and location on the same event
    sysEvents = [
      {
        id: "live-1",
        calendarId: "c1",
        title: "产品对齐（改链接）",
        location: "5F-VIP",
        description: "https://vc.feishu.cn/j/456456456",
        startMs: nowMs + 8 * 60_000,
        endMs: nowMs + 68 * 60_000,
        allDay: false,
      },
    ];
    await host.sendCommand("calendar", { type: "sync_now", force: true });
    await wait(30);
    const updated = (host.snapshot("calendar").state as CalendarPluginState).activeReminderCard!;
    assert.equal(updated.title, "产品对齐（改链接）");
    assert.equal(updated.location, "5F-VIP");
    assert.equal(updated.meetingUrl, "https://vc.feishu.cn/j/456456456");
    assert.equal(updated.meetingPlatform, "feishu");
    assert.equal(updated.shownAtMs, initial.shownAtMs);
    assert.equal(speakCount, 1, "live card refresh must not re-speak");
  } finally {
    await host.close();
    calBroker.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Round 2 P1.8: CalendarHub preserves cached events on transient single-source failure and clears on empty success, disable, remove, or permission revocation", async () => {
  const scope = createEffectScope("hub-r2-cache");
  const storage = makeStorage();
  let nowMs = Date.UTC(2026, 11, 22, 5, 0, 0);
  let perm: "granted" | "denied" = "granted";
  let mode: "ok" | "transient_err" | "empty_ok" | "revoked" = "ok";
  const ctx: any = {
    scope,
    storage,
    secrets: { get: () => undefined, set: () => {}, delete: () => {}, keys: () => [] },
    calendar: {
      permissionStatus: () => perm,
      requestPermission: async () => perm,
      listCalendars: async () => {
        if (perm === "denied" || mode === "revoked") {
          throw { stage: "calendar.system.listCalendars", code: "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED", reason: "denied" };
        }
        return [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }];
      },
      listEvents: async () => {
        if (mode === "transient_err") throw new Error("network blip");
        if (mode === "revoked") {
          throw { stage: "calendar.system.listEvents", code: "ERR_SYSTEM_CALENDAR_PERMISSION_DENIED", reason: "denied" };
        }
        if (mode === "empty_ok") return [];
        return [
          {
            id: "keep-1",
            calendarId: "c1",
            title: "重要周会",
            startMs: nowMs + 3_600_000,
            endMs: nowMs + 7_200_000,
            allDay: false,
          },
        ];
      },
      createEvent: async () => { throw new Error("unused"); },
      updateEvent: async () => { throw new Error("unused"); },
      deleteEvent: async () => {},
    },
  };
  const hub = new CalendarHub(ctx, { now: () => nowMs });
  try {
    const q = {
      startMs: nowMs,
      endMs: nowMs + 86_400_000,
      forceRefresh: true,
      updateSnapshot: true,
      updateFallbackCache: true,
    };
    // 1. Initial success populates cache
    const r1 = await hub.listEvents(q);
    assert.equal(r1.events.length, 1);
    assert.equal(r1.sourceErrors.length, 0);

    // 2. Transient failure preserves cached events AND exposes sourceErrors
    mode = "transient_err";
    const r2 = await hub.listEvents(q);
    assert.equal(r2.events.length, 1, "transient failure must retain cached events");
    assert.equal(r2.events[0]?.title, "重要周会");
    assert.equal(r2.sourceErrors.length, 1, "sourceErrors must still surface failure");

    // 3. Explicit empty success clears cache
    mode = "empty_ok";
    const r3 = await hub.listEvents(q);
    assert.equal(r3.events.length, 0, "explicit empty list must clear cache");
    assert.equal(r3.sourceErrors.length, 0);

    // 4. Permission revocation clears cache
    mode = "ok";
    assert.equal((await hub.listEvents(q)).events.length, 1);
    mode = "revoked";
    perm = "denied";
    const r4 = await hub.listEvents({ ...q, updateSnapshot: false });
    assert.equal(r4.events.length, 0, "revoked permission must clear cached events");

    // 5. Disable source clears cache
    perm = "granted";
    mode = "ok";
    assert.equal((await hub.listEvents(q)).events.length, 1);
    hub.toggleSource("system-default", false);
    const r5 = await hub.listEvents(q);
    assert.equal(r5.events.length, 0, "disabling source must clear cached events");

    // 6. Remove source clears cache
    hub.toggleSource("system-default", true);
    assert.equal((await hub.listEvents(q)).events.length, 1);
    hub.removeSource("system-default");
    const r6 = await hub.listEvents(q);
    assert.equal(r6.events.length, 0, "removing source must clear cached events");
  } finally {
    await scope.dispose();
  }
});

test("Round 3 P1-1: order-independent conflict-free cross-source clustering and location-safe xsrc aliases", async () => {
  const base = Date.UTC(2026, 11, 22, 6, 0, 0);
  const config = { enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false };

  const googleRed = makeEvent({
    key: "g-red",
    sourceId: "google",
    provider: "google",
    title: "1:1",
    location: "红室",
    startMs: base,
  });
  const googleBlue = makeEvent({
    key: "g-blue",
    sourceId: "google",
    provider: "google",
    title: "1:1",
    location: "蓝室",
    startMs: base,
  });
  const sysRed = makeEvent({
    key: "s-red",
    sourceId: "sys",
    provider: "system",
    title: "1:1",
    location: "红室",
    startMs: base,
  });

  // Order independence: B/A/C and A/C/B both produce exactly 2 groups ({A,B} and {C})
  const bac = selectReminderCandidates([sysRed, googleRed, googleBlue], config);
  const acb = selectReminderCandidates([googleRed, googleBlue, sysRed], config);
  assert.equal(bac.length, 2, "B/A/C must NOT collapse red and blue rooms into 1 group");
  assert.equal(acb.length, 2, "A/C/B must produce 2 groups");
  assert.deepEqual(
    bac.map((c) => c.event.key).sort(),
    acb.map((c) => c.event.key).sort(),
  );

  // Declining sysRed (B) suppresses only red room {A, B}; blue room C remains
  const sysRedDeclined = { ...sysRed, myRsvp: "declined" as const };
  const afterDeclineBAC = selectReminderCandidates([sysRedDeclined, googleRed, googleBlue], config);
  const afterDeclineACB = selectReminderCandidates([googleRed, googleBlue, sysRedDeclined], config);
  assert.deepEqual(afterDeclineBAC.map((c) => c.event.key), ["g-blue"]);
  assert.deepEqual(afterDeclineACB.map((c) => c.event.key), ["g-blue"]);

  // Ambiguous locationless mirror B_noloc must NOT merge into either red or blue room
  const sysNoLoc = makeEvent({
    key: "s-noloc",
    sourceId: "sys",
    provider: "system",
    title: "1:1",
    startMs: base,
  });
  const ambiguous = selectReminderCandidates([sysNoLoc, googleRed, googleBlue], config);
  assert.equal(ambiguous.length, 3, "ambiguous locationless mirror must stay separate");
  assert.equal(
    selectReminderCandidates([{ ...sysNoLoc, myRsvp: "declined" as const }, googleRed, googleBlue], config).length,
    2,
    "declined ambiguous locationless mirror must not suppress either red or blue room",
  );

  // Historical xsrc alias: delivering red room {A,B} must NOT suppress blue room C later;
  // delivering locationless B alone must NOT swallow red/blue rooms arriving later.
  const storage = makeStorage();
  const scope = createEffectScope("rem-r3-xsrc");
  const nowMs = base - 5 * 60_000;
  let events: CalendarEvent[] = [sysRed, googleRed];
  const spoken: string[] = [];
  const ctx: any = {
    scope,
    storage,
    ai: {
      isQuietHoursNow: () => false,
      proposeAnnouncement: async (p: any) => {
        spoken.push(p.title + "@" + p.id);
        return { action: "speak_now", spoken: true, channel: "standby_tts", followUpExpected: false, reason: "ok" };
      },
    },
  };
  const scheduler = new CalendarReminderScheduler(ctx, {
    now: () => nowMs,
    getConfig: () => config,
    getEvents: () => events,
    isForeground: () => true,
    onRecord: () => {},
  });
  try {
    await scheduler.tick();
    assert.equal(spoken.length, 1, "red room pair triggers once");

    // Now blue room C appears alone (red pair gone) -> must NOT be swallowed by red room xsrc alias
    events = [googleBlue];
    scheduler.reconcile(events);
    await scheduler.tick();
    assert.equal(spoken.length, 2, "blue room must still trigger after red room delivery");

    // Locationless mirror alone delivered first, then colliding red+blue arrive
    const s2 = makeStorage();
    const scope2 = createEffectScope("rem-r3-xsrc-2");
    const spoken2: string[] = [];
    let events2: CalendarEvent[] = [sysNoLoc];
    const sched2 = new CalendarReminderScheduler(
      {
        scope: scope2,
        storage: s2,
        ai: {
          isQuietHoursNow: () => false,
          proposeAnnouncement: async (p: any) => {
            spoken2.push(p.id);
            return { action: "speak_now", spoken: true, channel: "standby_tts", followUpExpected: false, reason: "ok" };
          },
        },
      } as any,
      { now: () => nowMs, getConfig: () => config, getEvents: () => events2, isForeground: () => true, onRecord: () => {} },
    );
    try {
      await sched2.tick();
      assert.equal(spoken2.length, 1);
      events2 = [googleRed, googleBlue];
      sched2.reconcile(events2);
      await sched2.tick();
      assert.equal(spoken2.length, 3, "neither red nor blue room may be swallowed by locationless historical xsrc alias");
    } finally {
      sched2.stop();
      await scope2.dispose();
    }
  } finally {
    scheduler.stop();
    await scope.dispose();
  }
});

test("Round 3 P1-2: ad-hoc checkAvailability query never clobbers rolling reminder fallback cache", async () => {
  const scope = createEffectScope("hub-r3-isolate");
  const storage = makeStorage();
  const nowMs = Date.UTC(2026, 11, 22, 5, 0, 0);
  const soonStart = nowMs + 11 * 60_000;
  let failReads = false;

  const ctx: any = {
    scope,
    storage,
    secrets: { get: () => undefined, set: () => {}, delete: () => {}, keys: () => [] },
    calendar: {
      permissionStatus: () => "granted",
      requestPermission: async () => "granted",
      listCalendars: async () => [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }],
      listEvents: async (query: { startMs: number; endMs: number }) => {
        if (failReads) throw new Error("temporary network timeout");
        if (soonStart >= query.startMs && soonStart < query.endMs) {
          return [
            {
              id: "soon-11m",
              calendarId: "c1",
              title: "11分钟后会议",
              startMs: soonStart,
              endMs: soonStart + 30 * 60_000,
              allDay: false,
            },
          ];
        }
        return [];
      },
      createEvent: async () => { throw new Error("unused"); },
      updateEvent: async () => { throw new Error("unused"); },
      deleteEvent: async () => {},
    },
  };
  const hub = new CalendarHub(ctx, { now: () => nowMs });
  try {
    // 1. Rolling 7-day sync captures soon-11m
    const rollingQuery = {
      startMs: nowMs,
      endMs: nowMs + 7 * 86_400_000,
      forceRefresh: true,
      updateSnapshot: true,
      updateFallbackCache: true,
    };
    const r1 = await hub.listEvents(rollingQuery);
    assert.equal(r1.events.length, 1);

    // 2. Ad-hoc availability query two weeks out returns []
    const twoWeeks = nowMs + 14 * 86_400_000;
    const avail = await hub.checkAvailability({ startMs: twoWeeks, endMs: twoWeeks + 86_400_000 });
    assert.equal(avail.busy.length, 0);

    // 3. Next rolling sync encounters transient failure -> must still fall back to soon-11m
    failReads = true;
    const r2 = await hub.listEvents(rollingQuery);
    assert.equal(r2.sourceErrors.length, 1);
    assert.equal(r2.events.length, 1, "ad-hoc availability query must not wipe rolling fallback cache");
    assert.equal(r2.events[0]?.eventId, "soon-11m");
  } finally {
    await scope.dispose();
  }
});

test("Round 3 P1-3: delete/update/rsvp/create immediately reconcile fallback cache before transient sync failure", async () => {
  const scope = createEffectScope("hub-r3-write-through");
  const storage = makeStorage();
  const secretsMap = new Map<string, string>();
  const secrets = {
    get: (k: string) => secretsMap.get(k),
    set: (k: string, v: string) => { secretsMap.set(k, v); },
    delete: (k: string) => { secretsMap.delete(k); },
    keys: () => Array.from(secretsMap.keys()),
  };
  const nowMs = Date.UTC(2026, 11, 22, 5, 0, 0);
  let failReads = false;

  const sysRows = new Map<string, SystemCalendarEvent>([
    [
      "sys-del",
      {
        id: "sys-del",
        calendarId: "c1",
        title: "待删除会议",
        startMs: nowMs + 10 * 60_000,
        endMs: nowMs + 40 * 60_000,
        allDay: false,
      },
    ],
    [
      "sys-upd",
      {
        id: "sys-upd",
        calendarId: "c1",
        title: "原标题会议",
        startMs: nowMs + 20 * 60_000,
        endMs: nowMs + 50 * 60_000,
        allDay: false,
      },
    ],
  ]);

  let googleSelfStatus = "needsAction";
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/users/me/calendarList")) {
      if (failReads) throw new Error("google temporary failure");
      return new Response(JSON.stringify({ items: [{ id: "primary", summary: "Google 主历", primary: true, accessRole: "owner" }] }), { status: 200 });
    }
    if (url.includes("/calendars/primary/events/g-rsvp")) {
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const self = (body.attendees ?? []).find((a: any) => a.self);
        if (self?.responseStatus) googleSelfStatus = self.responseStatus;
      }
      return new Response(
        JSON.stringify({
          id: "g-rsvp",
          summary: "Google RSVP 会议",
          start: { dateTime: new Date(nowMs + 15 * 60_000).toISOString() },
          end: { dateTime: new Date(nowMs + 45 * 60_000).toISOString() },
          attendees: [{ email: "me@example.com", self: true, responseStatus: googleSelfStatus }],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/calendars/primary/events")) {
      if (failReads) throw new Error("google temporary failure");
      return new Response(
        JSON.stringify({
          items: [
            {
              id: "g-rsvp",
              summary: "Google RSVP 会议",
              start: { dateTime: new Date(nowMs + 15 * 60_000).toISOString() },
              end: { dateTime: new Date(nowMs + 45 * 60_000).toISOString() },
              attendees: [{ email: "me@example.com", self: true, responseStatus: googleSelfStatus }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const ctx: any = {
    scope,
    storage,
    secrets,
    calendar: {
      permissionStatus: () => "granted",
      requestPermission: async () => "granted",
      listCalendars: async () => [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }],
      listEvents: async () => {
        if (failReads) throw new Error("system temporary failure");
        return Array.from(sysRows.values());
      },
      createEvent: async (input: any) => {
        const ev: SystemCalendarEvent = {
          id: "sys-created",
          calendarId: input.calendarId,
          title: input.title,
          startMs: input.startMs,
          endMs: input.endMs,
          allDay: Boolean(input.allDay),
        };
        sysRows.set(ev.id, ev);
        return ev;
      },
      updateEvent: async (id: string, patch: any) => {
        const cur = sysRows.get(id)!;
        const next: SystemCalendarEvent = { ...cur, ...patch };
        sysRows.set(id, next);
        return next;
      },
      deleteEvent: async (id: string) => {
        sysRows.delete(id);
      },
    },
  };

  const hub = new CalendarHub(ctx, { now: () => nowMs, fetcher });
  try {
    const googleSrc = hub.upsertSource({
      provider: "google",
      label: "Google",
      enabled: true,
      clientId: "test-client-id",
    });
    secrets.set(
      secretKey(googleSrc.id, "google_token"),
      JSON.stringify({ accessToken: "tok", expiresAtMs: nowMs + 3_600_000 }),
    );

    const rollingQuery = {
      startMs: nowMs,
      endMs: nowMs + 7 * 86_400_000,
      forceRefresh: true,
      updateSnapshot: true,
      updateFallbackCache: true,
    };
    const r1 = await hub.listEvents(rollingQuery);
    assert.equal(r1.events.length, 3);

    const delKey = r1.events.find((e) => e.eventId === "sys-del")!.key;
    const updKey = r1.events.find((e) => e.eventId === "sys-upd")!.key;
    const rsvpKey = r1.events.find((e) => e.sourceId === googleSrc.id && e.eventId === "g-rsvp")!.key;

    // Confirmed mutations followed immediately by transient sync failure
    await hub.deleteEvent(delKey);
    const rescheduledStart = nowMs + 3 * 3_600_000;
    await hub.updateEvent(updKey, {
      title: "改期后标题",
      startMs: rescheduledStart,
      endMs: rescheduledStart + 30 * 60_000,
    });
    await hub.rsvpEvent(rsvpKey, "declined");
    await hub.createEvent({
      title: "新建会议",
      startMs: nowMs + 60 * 60_000,
      endMs: nowMs + 90 * 60_000,
      allDay: false,
      targetSourceId: "system-default",
      targetCalendarId: "c1",
    });

    failReads = true;
    const r2 = await hub.listEvents(rollingQuery);
    assert.ok(r2.sourceErrors.length >= 1, "transient failures must still be reported");
    assert.equal(r2.events.some((e) => e.eventId === "sys-del"), false, "deleted event must never resurrect");
    const upd = r2.events.find((e) => e.eventId === "sys-upd")!;
    assert.equal(upd.title, "改期后标题");
    assert.equal(upd.startMs, rescheduledStart);
    const declined = r2.events.find((e) => e.eventId === "g-rsvp")!;
    assert.equal(declined.myRsvp, "declined", "declined RSVP must stick across transient failure");
    assert.equal(r2.events.some((e) => e.eventId === "sys-created"), true, "created event stays visible");
  } finally {
    await scope.dispose();
  }
});

test("Round 4 final polish: dual-source red/blue rooms trigger independently, single recurring instance delete preserves today, and updateEvent refreshes derived meetingUrl", async () => {
  // 1. Both Google and System mirror BOTH red-room (A/B) and blue-room (C/D) 1:1s
  const base = Date.UTC(2026, 11, 22, 6, 0, 0);
  const config = { enabled: true, leadMinutes: 10, includeAllDay: false, meetingsOnly: false };
  const gRed = makeEvent({ key: "g-red-4", sourceId: "google", provider: "google", title: "1:1", location: "红室", startMs: base });
  const sRed = makeEvent({ key: "s-red-4", sourceId: "sys", provider: "system", title: "1:1", location: "红室", startMs: base });
  const gBlue = makeEvent({ key: "g-blue-4", sourceId: "google", provider: "google", title: "1:1", location: "蓝室", startMs: base });
  const sBlue = makeEvent({ key: "s-blue-4", sourceId: "sys", provider: "system", title: "1:1", location: "蓝室", startMs: base });
  const cands = selectReminderCandidates([gRed, sRed, gBlue, sBlue], config);
  assert.equal(cands.length, 2);
  assert.notEqual(cands[0]!.dedupeKey, cands[1]!.dedupeKey, "red and blue groups must have distinct dedupeKeys");

  const storage = makeStorage();
  const remScope = createEffectScope("rem-r4-dual");
  const spoken: string[] = [];
  const sched = new CalendarReminderScheduler(
    {
      scope: remScope,
      storage,
      ai: {
        isQuietHoursNow: () => false,
        proposeAnnouncement: async (p: any) => {
          spoken.push(p.dedupeKey);
          return { action: "speak_now", spoken: true, channel: "standby_tts", followUpExpected: false, reason: "ok" };
        },
      },
    } as any,
    {
      now: () => base - 5 * 60_000,
      getConfig: () => config,
      getEvents: () => [gRed, sRed, gBlue, sBlue],
      isForeground: () => true,
      onRecord: () => {},
    },
  );
  try {
    await sched.tick();
    assert.equal(spoken.length, 2, "both red-room (A/B) and blue-room (C/D) pairs must remind independently");
  } finally {
    sched.stop();
    await remScope.dispose();
  }

  // 2. Recurring series sharing one eventId: deleting ONLY tomorrow keeps today's 11m-away instance;
  // 3. updateEvent changing Zoom link in description (/j/123 -> /j/456) refreshes derived meetingUrl even if next sync fails.
  const hubScope = createEffectScope("hub-r4-polish");
  const hubStorage = makeStorage();
  const nowMs = Date.UTC(2026, 11, 22, 5, 0, 0);
  const todayStart = nowMs + 11 * 60_000;
  const tomorrowStart = todayStart + 86_400_000;
  let failReads = false;
  let sysEvents: SystemCalendarEvent[] = [
    {
      id: "uid-daily",
      calendarId: "c1",
      title: "每日例会",
      startMs: todayStart,
      endMs: todayStart + 30 * 60_000,
      allDay: false,
    },
    {
      id: "uid-daily",
      calendarId: "c1",
      title: "每日例会",
      startMs: tomorrowStart,
      endMs: tomorrowStart + 30 * 60_000,
      allDay: false,
    },
    {
      id: "sys-zoom",
      calendarId: "c1",
      title: "Zoom 评审",
      description: "https://us02web.zoom.us/j/123123123",
      startMs: nowMs + 25 * 60_000,
      endMs: nowMs + 55 * 60_000,
      allDay: false,
    },
  ];
  const hub = new CalendarHub(
    {
      scope: hubScope,
      storage: hubStorage,
      secrets: { get: () => undefined, set: () => {}, delete: () => {}, keys: () => [] },
      calendar: {
        permissionStatus: () => "granted",
        requestPermission: async () => "granted",
        listCalendars: async () => [{ id: "c1", title: "本地", readOnly: false, isPrimary: true }],
        listEvents: async () => {
          if (failReads) throw new Error("transient outage");
          return sysEvents;
        },
        createEvent: async () => { throw new Error("unused"); },
        updateEvent: async (id: string, patch: any) => {
          const cur = sysEvents.find((e) => e.id === id)!;
          const next = { ...cur, ...patch };
          sysEvents = sysEvents.map((e) => (e.id === id ? next : e));
          return next;
        },
        deleteEvent: async () => {},
      },
    } as any,
    { now: () => nowMs },
  );
  try {
    const q = {
      startMs: nowMs,
      endMs: nowMs + 7 * 86_400_000,
      forceRefresh: true,
      updateSnapshot: true,
      updateFallbackCache: true,
    };
    const r1 = await hub.listEvents(q);
    assert.equal(r1.events.length, 3);
    const tomorrowEv = r1.events.find((e) => e.eventId === "uid-daily" && e.startMs === tomorrowStart)!;
    const zoomEv = r1.events.find((e) => e.eventId === "sys-zoom")!;
    assert.equal(zoomEv.meetingUrl, "https://us02web.zoom.us/j/123123123");

    await hub.deleteEvent(tomorrowEv.key);
    const updRes = await hub.updateEvent(zoomEv.key, {
      description: "新链接 https://us02web.zoom.us/j/456456456",
    });
    assert.equal(updRes.meetingUrl, "https://us02web.zoom.us/j/456456456");

    failReads = true;
    const r2 = await hub.listEvents(q);
    assert.equal(r2.sourceErrors.length, 1);
    assert.equal(
      r2.events.some((e) => e.eventId === "uid-daily" && e.startMs === todayStart),
      true,
      "deleting tomorrow's occurrence must preserve today's occurrence",
    );
    assert.equal(
      r2.events.some((e) => e.eventId === "uid-daily" && e.startMs === tomorrowStart),
      false,
      "deleted tomorrow occurrence must stay removed",
    );
    const zoomAfter = r2.events.find((e) => e.eventId === "sys-zoom")!;
    assert.equal(
      zoomAfter.meetingUrl,
      "https://us02web.zoom.us/j/456456456",
      "fallback cache must expose freshly re-extracted meetingUrl, not stale /j/123",
    );
  } finally {
    await hubScope.dispose();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  excludeICalOccurrence,
  parseICalDateTime,
  parseICalEvents,
  patchICalResource,
  serializeVEvent,
} from "../plugins/calendar/runtime/ical.js";
import { parseManualOAuthInput } from "../plugins/calendar/runtime/oauth-loopback.js";
import { CalendarReminderScheduler } from "../plugins/calendar/runtime/reminder.js";
import { parseCalDavMultiStatus } from "../plugins/calendar/runtime/xml.js";
import { exchangeFeishuUserOAuthCode } from "../plugins/feishu/runtime/user-oauth.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { PluginKernelError } from "../runtime/plugins/errors.js";

test("ical parses folding, Windows & zero-offset TZIDs, all-day, RRULE + EXDATE + RECURRENCE-ID, and serializes", () => {
  const london = parseICalDateTime("20260115T090000", { TZID: "Europe/London" });
  assert.equal(london.timeZone, "Europe/London");
  assert.equal(london.ms, Date.UTC(2026, 0, 15, 9, 0, 0));

  const china = parseICalDateTime("20260115T100000", { TZID: "China Standard Time" });
  assert.equal(china.timeZone, "Asia/Shanghai");
  assert.equal(china.ms, Date.UTC(2026, 0, 15, 2, 0, 0));

  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:standup-1",
    "DTSTART;TZID=UTC:20261201T090000",
    "DTEND;TZID=UTC:20261201T093000",
    "RRULE:FREQ=DAILY;COUNT=4",
    "EXDATE;TZID=UTC:20261202T090000",
    "SUMMARY:Daily ",
    " Standup\\, Team",
    "LOCATION:Room\\; A",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:standup-1",
    "RECURRENCE-ID;TZID=UTC:20261203T090000",
    "DTSTART;TZID=UTC:20261203T110000",
    "DTEND;TZID=UTC:20261203T113000",
    "SUMMARY:Moved Standup",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:holiday-1",
    "DTSTART;VALUE=DATE:20261204",
    "DTEND;VALUE=DATE:20261205",
    "SUMMARY:Company Day",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:monthly-ord",
    "DTSTART;TZID=UTC:20261201T140000",
    "DTEND;TZID=UTC:20261201T150000",
    "RRULE:FREQ=MONTHLY;BYDAY=2MO;COUNT=1",
    "SUMMARY:Second Monday",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const start = Date.UTC(2026, 11, 1, 0, 0, 0);
  const end = Date.UTC(2026, 11, 20, 23, 59, 59);
  const events = parseICalEvents(ics, start, end);

  const standups = events.filter((e) => e.uid === "standup-1").sort((a, b) => a.startMs - b.startMs);
  assert.equal(standups.length, 3);
  assert.equal(standups[0]?.summary, "Daily Standup, Team");
  assert.equal(standups[0]?.location, "Room; A");
  assert.equal(standups[1]?.summary, "Moved Standup");
  assert.equal(standups[1]?.startMs, Date.UTC(2026, 11, 3, 11, 0, 0));

  const holiday = events.find((e) => e.uid === "holiday-1");
  assert.equal(holiday?.allDay, true);
  assert.equal(holiday?.startDate, "2026-12-04");

  const monthly = events.find((e) => e.uid === "monthly-ord");
  assert.equal(monthly?.startMs, Date.UTC(2026, 11, 14, 14, 0, 0));

  const roundTrip = serializeVEvent({
    uid: "rt-1",
    title: "Sync, Team; Planning",
    startMs: Date.UTC(2026, 11, 5, 10, 0, 0),
    endMs: Date.UTC(2026, 11, 5, 11, 0, 0),
    description: "Line 1\nLine 2",
  });
  const reparsed = parseICalEvents(roundTrip, start, end);
  assert.equal(reparsed.length, 1);
  assert.equal(reparsed[0]?.summary, "Sync, Team; Planning");
  assert.equal(reparsed[0]?.description, "Line 1\nLine 2");
});

test("xml parser extracts CalDAV principal, calendar-home-set, calendar metadata, and multistatus events", () => {
  const multistatus = `<?xml version="1.0" encoding="utf-8"?>
  <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://apple.com/ns/ical/">
    <D:response>
      <D:href>/dav/calendars/user/work/</D:href>
      <D:propstat>
        <D:prop>
          <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
          <D:displayname>Work Cal</D:displayname>
          <CS:calendar-color>#16A34A</CS:calendar-color>
          <D:current-user-privilege-set><D:privilege><D:write/></D:privilege></D:current-user-privilege-set>
          <D:getetag>"etag-99"</D:getetag>
          <C:calendar-data><![CDATA[BEGIN:VCALENDAR
BEGIN:VEVENT
UID:cdav-1
DTSTART:20261204T100000Z
DTEND:20261204T110000Z
SUMMARY:CalDAV Event
END:VEVENT
END:VCALENDAR]]></C:calendar-data>
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
    </D:response>
  </D:multistatus>`;

  const entries = parseCalDavMultiStatus(multistatus);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.isCalendar, true);
  assert.equal(entries[0]?.supportsEvents, true);
  assert.equal(entries[0]?.readOnly, false);
  assert.equal(entries[0]?.displayName, "Work Cal");
  assert.equal(entries[0]?.etag, '"etag-99"');
  assert.ok(entries[0]?.calendarData?.includes("CalDAV Event"));

  const parsedCb = parseManualOAuthInput("http://127.0.0.1:45123/oauth/callback?code=c_123&state=st_1", "st_1");
  assert.equal(parsedCb.code, "c_123");
  assert.throws(
    () => parseManualOAuthInput("http://127.0.0.1/oauth/callback?code=c&state=wrong", "st_1"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_CALENDAR_OAUTH_STATE_MISMATCH",
  );
  assert.throws(
    () => parseManualOAuthInput("http://127.0.0.1/oauth/callback?code=c_no_state", "st_1"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_CALENDAR_OAUTH_STATE_MISMATCH",
  );
});

test("ical & xml edge fixes: half-open bounds, orphan/cancelled overrides, TZID DST, UNTIL, CDATA, VTODO, CalDAV patch/EXDATE, Feishu 200 HTML", async () => {
  // 1. Half-open yesterday all-day exclusion + orphan RECURRENCE-ID + STATUS:CANCELLED without DTSTART + date-only UNTIL + YEARLY BYDAY
  const edgeIcs = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:yest",
    "DTSTART;VALUE=DATE:20261130",
    "DTEND;VALUE=DATE:20261201",
    "SUMMARY:Yesterday All-Day",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:daily-until",
    "DTSTART;TZID=UTC:20261201T140000",
    "DTEND;TZID=UTC:20261201T150000",
    "RRULE:FREQ=DAILY;UNTIL=20261203",
    "EXDATE;TZID=America/New_York:20261202T090000",
    "SUMMARY:Afternoon Sync",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:daily-until",
    "RECURRENCE-ID;TZID=UTC:20261201T140000",
    "STATUS:CANCELLED",
    "SUMMARY:Cancelled Day 1",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:orphan-det",
    "RECURRENCE-ID;TZID=UTC:20261202T100000",
    "DTSTART;TZID=UTC:20261202T100000",
    "DTEND;TZID=UTC:20261202T110000",
    "SUMMARY:Detached Override",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:thx",
    "DTSTART;TZID=UTC:20251127T120000",
    "DTEND;TZID=UTC:20251127T130000",
    "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2",
    "SUMMARY:Thanksgiving",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const dec1Local = new Date(2026, 11, 1, 0, 0, 0, 0).getTime();
  const dec1Utc = Date.UTC(2026, 11, 1, 0, 0, 0);
  const dec4Utc = Date.UTC(2026, 11, 4, 0, 0, 0);
  const edgeRes = parseICalEvents(edgeIcs, Math.min(dec1Local, dec1Utc), dec4Utc);
  assert.equal(edgeRes.some((e) => e.uid === "yest"), false);
  // Dec 1 cancelled without DTSTART, Dec 2 excluded by America/New_York 09:00 (=14:00 UTC), Dec 3 included via date-only UNTIL
  const dailyHits = edgeRes.filter((e) => e.uid === "daily-until");
  assert.equal(dailyHits.length, 1);
  assert.equal(dailyHits[0]?.startMs, Date.UTC(2026, 11, 3, 14, 0, 0));
  assert.equal(edgeRes.some((e) => e.uid === "orphan-det" && e.summary === "Detached Override"), true);

  const novRes = parseICalEvents(edgeIcs, Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1));
  assert.equal(novRes.find((e) => e.uid === "thx")?.startMs, Date.UTC(2026, 10, 26, 12, 0, 0));

  // 2. Patch preserves VALARM + ATTENDEE and excludes recurring occurrence via EXDATE
  const richIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:patch-me",
    "DTSTART:20261201T090000Z",
    "DTEND:20261201T100000Z",
    "ATTENDEE;CN=Alice:mailto:alice@example.com",
    "SUMMARY:Original",
    "BEGIN:VALARM",
    "TRIGGER:-PT15M",
    "ACTION:DISPLAY",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const patched = patchICalResource(richIcs, {
    uid: "patch-me",
    title: "Updated",
    startMs: Date.UTC(2026, 11, 1, 9, 0, 0),
    endMs: Date.UTC(2026, 11, 1, 10, 0, 0),
  });
  assert.ok(patched.includes("SUMMARY:Updated"));
  assert.ok(patched.includes("ATTENDEE;CN=Alice:mailto:alice@example.com"));
  assert.ok(patched.includes("BEGIN:VALARM"));

  const seriesIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:rec-1",
    "DTSTART:20261201T090000Z",
    "DTEND:20261201T100000Z",
    "RRULE:FREQ=DAILY;COUNT=3",
    "SUMMARY:Series",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const excluded = excludeICalOccurrence(seriesIcs, "rec-1", Date.UTC(2026, 11, 2, 9, 0, 0), false);
  assert.equal(excluded.action, "put");
  if (excluded.action === "put") {
    assert.ok(excluded.ics.includes("EXDATE:20261202T090000Z"));
  }

  // 3. XML CDATA preservation, HTTP/2 200 status, weak ETag, VTODO-only filtering
  const vtodoAndCdataXml = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
    <d:response><d:href>/reminders/</d:href><d:propstat><d:prop>
      <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
      <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
    </d:prop><d:status>HTTP/2 200</d:status></d:propstat></d:response>
    <d:response><d:href>/ev/a.ics</d:href><d:propstat><d:prop>
      <d:getetag>W/"wk-1"</d:getetag>
      <c:calendar-data><![CDATA[SUMMARY:Q&amp;A &lt;Draft&gt;]]></c:calendar-data>
    </d:prop><d:status>HTTP/2 200</d:status></d:propstat></d:response>
  </d:multistatus>`;
  const parsedXml = parseCalDavMultiStatus(vtodoAndCdataXml);
  assert.equal(parsedXml[0]?.supportsEvents, false);
  assert.equal(parsedXml[1]?.etag, 'W/"wk-1"');
  assert.equal(parsedXml[1]?.calendarData, "SUMMARY:Q&amp;A &lt;Draft&gt;");

  // 4. Feishu HTTP 200 HTML error uses ERR_FEISHU_INVALID_JSON and redacts appSecret
  await assert.rejects(
    exchangeFeishuUserOAuthCode(
      {
        domain: "feishu",
        appId: "cli_x",
        appSecret: "sec_must_redact",
        fetcher: async () => new Response("<html>sec_must_redact gateway</html>", { status: 200 }),
      },
      { code: "abc", redirectUri: "http://127.0.0.1/cb" },
    ),
    (err: unknown) =>
      err instanceof PluginKernelError &&
      err.code === "ERR_FEISHU_INVALID_JSON" &&
      !err.message.includes("sec_must_redact"),
  );

  // 5. Reminder respects Quiet Hours and preserves PluginKernelError stage/code on speak failure
  const nowMs = Date.UTC(2026, 11, 4, 9, 0, 0);
  const qScope = createEffectScope("plugin:cal-q", "cal-q");
  const records: any[] = [];
  const remStorage = new Map<string, unknown>();
  let quiet = true;
  let spokenCount = 0;
  const evs = [{
    key: "k1", sourceId: "s1", provider: "google" as const, calendarId: "c1", calendarTitle: "Work",
    eventId: "e1", title: "Standup", startMs: nowMs + 5 * 60_000, endMs: nowMs + 30 * 60_000,
    allDay: false, canEdit: true, canRsvp: false,
  }, {
    key: "k2", sourceId: "s1", provider: "google" as const, calendarId: "c1", calendarTitle: "Work",
    eventId: "e2", title: "Fail Speak", startMs: nowMs + 6 * 60_000, endMs: nowMs + 30 * 60_000,
    allDay: false, canEdit: true, canRsvp: false,
  }];
  const scheduler = new CalendarReminderScheduler(
    {
      scope: qScope,
      storage: {
        get: (k: string) => remStorage.get(k),
        set: (k: string, v: unknown) => { remStorage.set(k, v); },
        delete: (k: string) => { remStorage.delete(k); },
        entries: () => Object.fromEntries(remStorage.entries()),
      },
      ai: {
        isQuietHoursNow: () => quiet,
        speak: async () => {
          spokenCount++;
          throw new PluginKernelError({ stage: "voice.tts", code: "ERR_TTS_DOWN", reason: "TTS offline" });
        },
      },
    } as any,
    { now: () => nowMs, getConfig: () => ({ enabled: true, leadMinutes: 10, includeAllDay: false }), getEvents: () => evs, onRecord: (r) => records.push(r) },
  );
  await scheduler.tick();
  assert.equal(spokenCount, 0);
  assert.ok(records.some((r) => r.skippedReason === "quiet_hours"));
  quiet = false;
  remStorage.clear();
  const s2 = new CalendarReminderScheduler(
    {
      scope: qScope,
      storage: {
        get: (k: string) => remStorage.get(k),
        set: (k: string, v: unknown) => { remStorage.set(k, v); },
        delete: (k: string) => { remStorage.delete(k); },
        entries: () => Object.fromEntries(remStorage.entries()),
      },
      ai: {
        isQuietHoursNow: () => false,
        speak: async () => {
          throw new PluginKernelError({ stage: "voice.tts", code: "ERR_TTS_DOWN", reason: "TTS offline" });
        },
      },
    } as any,
    { now: () => nowMs, getConfig: () => ({ enabled: true, leadMinutes: 10, includeAllDay: false }), getEvents: () => [evs[1]!], onRecord: (r) => records.push(r) },
  );
  await s2.tick();
  assert.ok(records.some((r) => r.errorReason?.includes("stage=voice.tts code=ERR_TTS_DOWN")));
  await qScope.dispose();
});

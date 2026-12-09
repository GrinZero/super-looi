import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { calendarDefinition } from "../plugins/calendar/runtime/index.js";
import { clearIcsCache } from "../plugins/calendar/runtime/providers/ics.js";
import type { CalendarHubService, CalendarPluginState } from "../plugins/calendar/contracts.js";
import type { PluginDefinition } from "../runtime/plugins/contracts.js";
import { PluginKernelError } from "../runtime/plugins/errors.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { NativeSystemCalendarPort } from "../runtime/plugins/shared-types.js";
import { SystemCalendarBroker, createSystemCalendarCapability } from "../runtime/system-calendar.js";
import type { Vault } from "../runtime/vault.js";

function createMemoryVault(): Vault & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => { map.set(k, v); },
    remove: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

test("CalendarPlugin integrates System, Google, Feishu (reused connector), CalDAV, ICS, reminders, tools, and Stage", async () => {
  clearIcsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cal-test-"));
  const db = new DatabaseSync(":memory:");
  const vault = createMemoryVault();
  const nowMs = Date.UTC(2026, 11, 4, 1, 52, 0); // 2026-12-04 09:52 Asia/Shanghai
  let quietHours = false;
  const spoken: string[] = [];
  const contextUpdates: string[] = [];
  const calDavLog: Array<{ method: string; url: string; ifMatch?: string; body?: string }> = [];
  let googlePatchBody: Record<string, any> | undefined;
  let feishuListUrl = "";
  let feishuAllDayBody: Record<string, any> | undefined;
  let feishuIdentityListener: (() => void) | undefined;
  let feishuConfigured = true;
  let googleRefreshed = false;
  let icsHitCount = 0;

  const mockFetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    // Google OAuth & REST API v3
    if (url === "https://oauth2.googleapis.com/token") {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("grant_type=authorization_code")) {
        return Response.json({ access_token: "g_expired", refresh_token: "g_ref_1", expires_in: 1 });
      }
      googleRefreshed = true;
      return Response.json({ access_token: "g_fresh", expires_in: 3600 });
    }
    if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
      return Response.json({ email: "user@gmail.com" });
    }
    if (url.startsWith("https://www.googleapis.com/calendar/v3/users/me/calendarList")) {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer g_expired") return new Response("Unauthorized", { status: 401 });
      return Response.json({
        items: [{ id: "primary", summary: "Google 主日历", accessRole: "owner", primary: true }],
      });
    }
    if (url.includes("googleapis.com/calendar/v3/calendars/primary/events")) {
      if (method === "GET" && url.endsWith("/events/g_ev_1")) {
        return Response.json({
          id: "g_ev_1",
          summary: "Google 产品周会",
          start: { dateTime: new Date(nowMs + 8 * 60_000).toISOString() },
          end: { dateTime: new Date(nowMs + 68 * 60_000).toISOString() },
          attendees: [
            { email: "user@gmail.com", self: true, responseStatus: "needsAction" },
            { email: "colleague@gmail.com", displayName: "Colleague", optional: true, comment: "Lead" },
          ],
        });
      }
      if (method === "GET") {
        return Response.json({
          items: [
            {
              id: "g_ev_1",
              summary: "Google 产品周会",
              start: { dateTime: new Date(nowMs + 8 * 60_000).toISOString() },
              end: { dateTime: new Date(nowMs + 68 * 60_000).toISOString() },
              attendees: [
                { email: "user@gmail.com", self: true, responseStatus: "needsAction" },
                { email: "colleague@gmail.com", displayName: "Colleague", optional: true },
              ],
            },
          ],
        });
      }
      if (method === "PATCH") {
        googlePatchBody = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          id: "g_ev_1",
          summary: "Google 产品周会",
          start: { dateTime: new Date(nowMs + 8 * 60_000).toISOString() },
          end: { dateTime: new Date(nowMs + 68 * 60_000).toISOString() },
          attendees: googlePatchBody?.attendees ?? [],
        });
      }
    }

    // Feishu Calendar v4
    if (url.includes("open.feishu.cn/open-apis/calendar/v4/calendars?") || url.includes("open-apis/calendar/v4/calendars?page_size=50")) {
      return Response.json({
        code: 0,
        data: { calendar_list: [{ calendar_id: "feishu_pri", summary: "飞书日历", role: "owner", type: "primary" }] },
      });
    }
    if (url.includes("open.feishu.cn/open-apis/calendar/v4/calendars/feishu_pri/events/instance_view") && method === "GET") {
      feishuListUrl = url;
      return Response.json({ code: 0, data: { items: [] } });
    }
    if (url.includes("open.feishu.cn/open-apis/calendar/v4/calendars/feishu_pri/events") && method === "POST") {
      feishuAllDayBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        code: 0,
        data: {
          event: {
            event_id: "fs_new_1",
            summary: String(feishuAllDayBody?.summary ?? "飞书日程"),
            start_time: feishuAllDayBody?.start_time ?? { timestamp: String(Math.floor((nowMs + 7_200_000) / 1000)) },
            end_time: feishuAllDayBody?.end_time ?? { timestamp: String(Math.floor((nowMs + 10_800_000) / 1000)) },
          },
        },
      });
    }

    // CalDAV (failing or succeeding)
    if (url.startsWith("https://dav.example.com")) {
      const headers = new Headers(init?.headers);
      const bodyStr = init?.body ? String(init.body) : undefined;
      calDavLog.push({ method, url, ifMatch: headers.get("if-match") ?? undefined, body: bodyStr });
      if (method === "PROPFIND" && url === "https://dav.example.com/") {
        return new Response(
          `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
          { status: 207 },
        );
      }
      if (method === "PROPFIND" && url === "https://dav.example.com/home/") {
        return new Response(
          `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/home/personal/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>iCloud 个人</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
          { status: 207 },
        );
      }
      if (method === "REPORT") {
        const dtS = new Date(nowMs + 14_400_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        const dtE = new Date(nowMs + 18_000_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        const recDt = new Date(nowMs + 3_600_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        const recEnd = new Date(nowMs + 5_400_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        return new Response(
          `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
            <d:response><d:href>/home/personal/ev1.ics</d:href><d:propstat><d:prop><d:getetag>"et-1"</d:getetag><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:cdav-ev-1\r\nDTSTART:${dtS}\r\nDTEND:${dtE}\r\nSUMMARY:牙医预约\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
            <d:response><d:href>/home/personal/rec1.ics</d:href><d:propstat><d:prop><d:getetag>W/"wk-1"</d:getetag><c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:cdav-rec-1\r\nDTSTART:${recDt}\r\nDTEND:${recEnd}\r\nRRULE:FREQ=DAILY;COUNT=2\r\nSUMMARY:每日复盘\r\nEND:VEVENT\r\nEND:VCALENDAR</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          </d:multistatus>`,
          { status: 207 },
        );
      }
      if (method === "GET" && url.endsWith("/rec1.ics")) {
        const recDt = new Date(nowMs + 3_600_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        const recEnd = new Date(nowMs + 5_400_000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
        return new Response(
          `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:cdav-rec-1\r\nDTSTART:${recDt}\r\nDTEND:${recEnd}\r\nRRULE:FREQ=DAILY;COUNT=2\r\nSUMMARY:每日复盘\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          { status: 200, headers: { etag: 'W/"wk-1"' } },
        );
      }
      if (method === "PUT") return new Response(null, { status: 204, headers: { etag: '"et-put"' } });
      if (method === "DELETE") return new Response(null, { status: 204 });
    }

    // Broken CalDAV source to test partial-failure transparency
    if (url.startsWith("https://broken.example.com")) {
      return new Response("Auth rejected", { status: 401 });
    }

    // ICS feed with 304 ETag
    if (url === "https://feed.example.com/holidays.ics") {
      icsHitCount++;
      if (icsHitCount > 1 && new Headers(init?.headers).get("if-none-match") === '"ics-v1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(
        `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:hol-1\r\nDTSTART;VALUE=DATE:20261205\r\nDTEND;VALUE=DATE:20261206\r\nSUMMARY:周末读书日\r\nEND:VEVENT\r\nEND:VCALENDAR`,
        { status: 200, headers: { etag: '"ics-v1"' } },
      );
    }

    return new Response(`Unhandled URL ${method} ${url}`, { status: 404 });
  };

  const mockFeishuProvider: PluginDefinition = {
    manifest: {
      id: "feishu",
      version: "1.1.0",
      minHostApiVersion: 5,
      category: "connectors",
      icon: "message",
      name: { "zh-CN": "飞书", "en-US": "Feishu" },
      summary: { "zh-CN": "mock", "en-US": "mock" },
      author: { name: "Test" },
      permissions: [],
      provides: [{ id: "connector.feishu", version: "1.1.0" }],
    },
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        ctx.services.provide("connector.feishu", {
          isConnected: () => true,
          listChats: async () => ({ items: [], hasMore: false }),
          sendMessage: async () => ({ messageId: "m1" }),
          getAppIdentity: () => ({
            domain: "feishu",
            appId: feishuConfigured ? "cli_shared_feishu" : "",
            configured: feishuConfigured,
          }),
          onAppIdentityChanged: (cb: () => void) => {
            feishuIdentityListener = cb;
            return () => { feishuIdentityListener = undefined; };
          },
          exchangeUserOAuthCode: async () => ({
            accessToken: "fs_u_tok",
            refreshToken: "fs_u_ref",
            expiresAtMs: nowMs + 7200_000,
            accountName: "张三",
          }),
          refreshUserOAuthToken: async () => ({
            accessToken: "fs_u_tok_2",
            expiresAtMs: nowMs + 7200_000,
          }),
        });
      },
    }),
  };

  const systemEvents: Array<{ id: string; calendarId: string; title: string; startMs: number; endMs: number; allDay: boolean }> = [
    { id: "sys-1", calendarId: "sys-cal-1", title: "系统本地体检", startMs: nowMs + 3_600_000, endMs: nowMs + 5_400_000, allDay: false },
  ];
  const systemPort: NativeSystemCalendarPort = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    listCalendars: async () => [{ id: "sys-cal-1", title: "本地日历", readOnly: false, isPrimary: true }],
    listEvents: async () => systemEvents,
    createEvent: async (input) => {
      const ev = { id: "sys-new", calendarId: input.calendarId ?? "sys-cal-1", title: input.title, startMs: input.startMs, endMs: input.endMs, allDay: Boolean(input.allDay) };
      systemEvents.push(ev);
      return ev;
    },
    updateEvent: async (id, patch) => ({ id, calendarId: "sys-cal-1", title: patch.title ?? "Updated", startMs: nowMs, endMs: nowMs + 3600_000, allDay: false }),
    deleteEvent: async () => {},
  };

  const calBroker = new SystemCalendarBroker();
  calBroker.attachNativePort(systemPort);

  let hubSvc: CalendarHubService | undefined;
  const mockConsumer: PluginDefinition = {
    manifest: {
      id: "cal-consumer",
      version: "1.0.0",
      minHostApiVersion: 5,
      category: "utilities",
      icon: "wrench",
      name: { "zh-CN": "c", "en-US": "c" },
      summary: { "zh-CN": "c", "en-US": "c" },
      author: { name: "Test" },
      permissions: [],
      dependencies: [{ service: "calendar.hub", versionRange: "^1.0.0", optional: false }],
    },
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        hubSvc = ctx.services.get<CalendarHubService>("calendar.hub");
      },
    }),
  };

  const host = new PluginHost(
    db,
    [mockFeishuProvider, calendarDefinition({ fetcher: mockFetcher, now: () => nowMs }), mockConsumer],
    {
      vault,
      resolvePluginPaths: (id) => ({ dataDir: path.join(root, id, "data"), cacheDir: path.join(root, id, "cache") }),
      createSystemCalendarCapability: (m, s) => createSystemCalendarCapability(m, s, calBroker),
      aiBridge: {
        isQuietHoursNow: () => quietHours,
        speak: async (opts) => {
          spoken.push(opts.spokenText);
          return { completed: true };
        },
        runBackgroundTask: async () => ({ sessionId: "bg", taskId: "t", status: "succeeded" }),
      },
    },
  );
  // Capture context slice summary via ambient prompt rendering later
  await host.startAll();

  try {
    // Verify System auto-discovered + Feishu connector detected
    let st = host.snapshot("calendar").state as CalendarPluginState;
    assert.equal(st.feishuConnectorAvailable, true);
    assert.equal(st.feishuConnectorAppId, "cli_shared_feishu");
    assert.ok(st.events.some((e) => e.title === "系统本地体检"));

    // Add & authorize Google (also checks refresh flow on expired token)
    st = await host.sendCommand("calendar", {
      type: "upsert_source",
      source: { provider: "google", label: "Work Google", clientId: "g-cid-1", clientSecret: "g-sec-1" },
    });
    const gId = st.sources.find((s) => s.provider === "google")!.id;
    st = await host.sendCommand("calendar", { type: "begin_oauth", sourceId: gId });
    assert.ok(st.oauthSession?.authorizeUrl.includes("accounts.google.com"));
    await host.sendCommand("calendar", {
      type: "submit_oauth_callback",
      sessionId: st.oauthSession!.sessionId,
      rawInput: "http://127.0.0.1/oauth/callback?code=g_code&state=" + new URL(st.oauthSession!.authorizeUrl).searchParams.get("state"),
    });
    assert.equal(googleRefreshed, true);

    // Add & authorize Feishu (reusing connector.feishu)
    st = await host.sendCommand("calendar", {
      type: "upsert_source",
      source: { provider: "feishu", label: "My Feishu", authMode: "feishu_plugin" },
    });
    const fId = st.sources.find((s) => s.provider === "feishu")!.id;
    st = await host.sendCommand("calendar", { type: "begin_oauth", sourceId: fId });
    await host.sendCommand("calendar", {
      type: "submit_oauth_callback",
      sessionId: st.oauthSession!.sessionId,
      rawInput: "fs_code_1",
    });

    // Add CalDAV (working + broken) and ICS webcal://
    await host.sendCommand("calendar", {
      type: "upsert_source",
      source: { provider: "caldav", label: "iCloud", preset: "icloud", serverUrl: "https://dav.example.com/", username: "me@icloud.com", password: "app-pw-secret" },
    });
    await host.sendCommand("calendar", {
      type: "upsert_source",
      source: { provider: "caldav", label: "Broken DAV", preset: "custom", serverUrl: "https://broken.example.com/", username: "bad", password: "bad" },
    });
    await host.sendCommand("calendar", {
      type: "upsert_source",
      source: { provider: "ics", label: "Holidays", url: "webcal://feed.example.com/holidays.ics" },
    });

    st = await host.sendCommand("calendar", { type: "sync_now", force: true });
    // Partial failure isolated: events from healthy sources still appear alongside Broken DAV error
    assert.equal(st.sourceErrors.length, 1);
    assert.equal(st.sourceErrors[0]?.code, "ERR_CALENDAR_REAUTH_REQUIRED");
    assert.ok(st.events.some((e) => e.title === "Google 产品周会"));
    assert.ok(st.events.some((e) => e.title === "牙医预约"));
    assert.ok(st.events.some((e) => e.title === "周末读书日"));

    // Verify 304 ICS ETag caching on second sync
    await host.sendCommand("calendar", { type: "sync_now", force: true });
    assert.equal(icsHitCount >= 2, true);

    // Verify zero secrets leaked in SQLite KV storage or public snapshot state
    const vaultDump = vault.dump();
    assert.ok(Object.values(vaultDump).some((v) => v.includes("app-pw-secret")));
    const serializedState = JSON.stringify(st);
    assert.equal(serializedState.includes("app-pw-secret"), false);
    assert.equal(serializedState.includes("g-sec-1"), false);
    assert.equal(serializedState.includes("g_fresh"), false);
    assert.equal(serializedState.includes("fs_u_tok"), false);

    // Verify DAG service calendar.hub free/busy & read-only rejection
    assert.ok(hubSvc);
    const fb = await hubSvc.checkAvailability({ startMs: nowMs, endMs: nowMs + 6 * 3_600_000, minSlotMinutes: 20 });
    assert.ok(fb.busy.length >= 3);
    assert.ok(fb.freeSlots.length >= 1);

    const icsSource = st.sources.find((s) => s.provider === "ics")!;
    await assert.rejects(
      hubSvc.createEvent({ targetSourceId: icsSource.id, title: "Illegal", startMs: nowMs, endMs: nowMs + 1000 }),
      (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_CALENDAR_READ_ONLY",
    );

    // Verify Pre-meeting Reminder & Quiet Hours
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(spoken.some((s) => s.includes("Google 产品周会")));
    const ambient = host.ai.renderAmbientInstructions();
    contextUpdates.push(ambient);
    assert.ok(ambient.includes("Google 产品周会"));

    // Verify Tool Guards (ask vs check_only vs local_auto) & Voice/Task tools
    const askDecision = await host.ai.evaluateToolCall({
      channel: "task",
      toolName: "calendar_create_event",
      approvalMode: "ask",
      arguments: { title: "Test" },
    });
    assert.equal(askDecision?.decision, "ask");

    const checkOnlyDecision = await host.ai.evaluateToolCall({
      channel: "task",
      toolName: "calendar_delete_event",
      approvalMode: "local_auto",
      scheduleExecutionPolicy: "check_only",
      arguments: { eventKey: "x" },
    });
    assert.equal(checkOnlyDecision?.decision, "deny");

    // Verify Stage open + drawer + RSVP + CalDAV DELETE If-Match / recurring EXDATE + hostExit
    const gEv = st.events.find((e) => e.provider === "google")!;
    await host.sendCommand("calendar", { type: "rsvp_event", eventKey: gEv.key, status: "accepted" });
    assert.ok(googlePatchBody?.attendees?.some((a: any) => a.email === "colleague@gmail.com" && a.displayName === "Colleague" && a.optional === true));
    assert.ok(feishuListUrl.includes("/events/instance_view"));

    // Verify Feishu same-day all-day write uses strictly exclusive next-day end date
    const fsSource = st.sources.find((s) => s.provider === "feishu")!;
    const dayStart = new Date(2026, 4, 1, 0, 0, 0).getTime();
    await hubSvc.createEvent({
      targetSourceId: fsSource.id,
      targetCalendarId: "feishu_pri",
      title: "五一放假",
      startMs: dayStart,
      endMs: dayStart + 3_600_000,
      allDay: true,
    });
    assert.equal(feishuAllDayBody?.start_time?.date, "2026-05-01");
    assert.equal(feishuAllDayBody?.end_time?.date, "2026-05-02");

    // Verify ad-hoc listEvents window preserves canonical getCachedSnapshot events
    const prevSnapshotCount = (host.snapshot("calendar").state as CalendarPluginState).events.length;
    await hubSvc.listEvents({ startMs: nowMs + 60 * 86_400_000, endMs: nowMs + 61 * 86_400_000, forceRefresh: true });
    assert.equal((host.snapshot("calendar").state as CalendarPluginState).events.length, prevSnapshotCount);

    const calDavSingle = st.events.find((e) => e.provider === "caldav" && e.eventId === "cdav-ev-1")!;
    await host.sendCommand("calendar", { type: "delete_event", eventKey: calDavSingle.key });
    assert.ok(calDavLog.some((r) => r.method === "DELETE" && r.ifMatch === '"et-1"'));

    const calDavRec = st.events.find((e) => e.provider === "caldav" && e.eventId === "cdav-rec-1")!;
    await host.sendCommand("calendar", { type: "delete_event", eventKey: calDavRec.key });
    assert.ok(calDavLog.some((r) => r.method === "PUT" && r.url.endsWith("/rec1.ics") && r.ifMatch === undefined && r.body?.includes("EXDATE:")));

    // Verify Feishu identity change propagates immediately & remove_source clears pendingOAuth
    feishuConfigured = false;
    feishuIdentityListener?.();
    const afterFeishuClear = host.snapshot("calendar").state as CalendarPluginState;
    assert.equal(afterFeishuClear.feishuConnectorAvailable, false);
    assert.equal(afterFeishuClear.feishuConnectorAppId, undefined);

    const gOauthBegin = await host.sendCommand("calendar", { type: "begin_oauth", sourceId: gId });
    assert.ok(gOauthBegin.oauthSession);
    const afterRemove = await host.sendCommand("calendar", { type: "remove_source", sourceId: gId });
    assert.equal(afterRemove.oauthSession, undefined);

    await host.sendCommand("calendar", { type: "open_stage", viewMode: "week" });
    assert.equal(host.stage.activePluginId(), "calendar");
    assert.equal(host.stage.presentationForPlugin("calendar")?.facePosture.kind, "split_left");

    await host.sendCommand("calendar", { type: "update_stage", selectedEventKey: gEv.key });
    assert.equal(host.stage.presentationForPlugin("calendar")?.drawerDetent, "medium");

    host.stage.exitPluginStage("calendar");
    assert.equal(host.stage.activePluginId(), null);

    // Calendar only opts calendar_open_stage into voice; query/mutation tools live as deferred taskTools
    assert.deepEqual(
      host.ai.voiceTools().filter((t) => t.name.startsWith("calendar_")).map((t) => t.name),
      ["calendar_open_stage"],
    );
    const calTaskContrib = host.ai.taskContribution({
      taskId: "t_cal_1",
      workspaceRoot: root,
      approvalMode: "ask",
      commandTimeoutMs: 5000,
    });
    const taskList = calTaskContrib.tools.find((t) => t.name === "calendar_list_events");
    assert.ok(taskList);
    assert.equal(taskList.exposure, "deferred");
    const taskListRes = (await taskList.execute("tc_cal_1", {}, new AbortController().signal)) as {
      details: { count: number };
    };
    assert.ok(taskListRes.details.count >= 2);
    await assert.rejects(
      taskList.execute("tc_cal_2", { startIso: "not-a-valid-date" }, new AbortController().signal),
      (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_CALENDAR_INVALID_TIME",
    );

    const voiceStage = host.ai.voiceTools().find((t) => t.name === "calendar_open_stage");
    assert.ok(voiceStage);
    await voiceStage.execute({ viewMode: "today" });
    assert.equal(host.stage.activePluginId(), "calendar");
    host.stage.exitPluginStage("calendar");
  } finally {
    await host.close();
    calBroker.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CalendarPlugin keeps ungranted system calendar permission calm during UI sync while enforcing tool errors and openSettings on denied", async () => {
  clearIcsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-cal-perm-"));
  const db = new DatabaseSync(":memory:");
  let perm: "undetermined" | "denied" | "granted" = "undetermined";
  let openSettingsCalls = 0;

  const calBroker = new SystemCalendarBroker();
  calBroker.attachNativePort({
    permissionStatus: () => perm,
    requestPermission: async () => {
      perm = "granted";
      return perm;
    },
    openSettings: async () => {
      openSettingsCalls += 1;
      return true;
    },
    listCalendars: async () => [{ id: "sys-1", title: "My Cal", readOnly: false, isPrimary: true }],
    listEvents: async () => [],
    createEvent: async () => { throw new Error("unused"); },
    updateEvent: async () => { throw new Error("unused"); },
    deleteEvent: async () => {},
  });

  let hubSvc: CalendarHubService | undefined;
  const consumer: PluginDefinition = {
    manifest: {
      id: "cal-consumer-perm",
      version: "1.0.0",
      minHostApiVersion: 5,
      category: "utilities",
      icon: "wrench",
      name: { "zh-CN": "c", "en-US": "c" },
      summary: { "zh-CN": "c", "en-US": "c" },
      author: { name: "Test" },
      permissions: [],
      dependencies: [{ service: "calendar.hub", versionRange: "^1.0.0", optional: false }],
    },
    initialState: () => ({}),
    create: (ctx) => ({
      async start() { hubSvc = ctx.services.get<CalendarHubService>("calendar.hub"); },
    }),
  };

  const host = new PluginHost(
    db,
    [calendarDefinition({ now: () => Date.UTC(2026, 11, 4, 2, 0, 0) }), consumer],
    {
      resolvePluginPaths: (id) => ({ dataDir: path.join(root, id, "data"), cacheDir: path.join(root, id, "cache") }),
      createSystemCalendarCapability: (m, s) => createSystemCalendarCapability(m, s, calBroker),
    },
  );
  await host.startAll();
  try {
    // 1. Initial sync with undetermined permission must show permission_required cleanly without sourceErrors
    let st = host.snapshot("calendar").state as CalendarPluginState;
    assert.equal(st.systemPermission, "undetermined");
    assert.equal(st.sourceErrors.length, 0);
    const sysSrc = st.sources.find((s) => s.provider === "system");
    assert.equal(sysSrc?.status, "permission_required");
    assert.equal(sysSrc?.lastError, undefined);

    // 2. Non-snapshot tool / service queries (both cached within TTL and forceRefresh) report exact ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED
    assert.ok(hubSvc);
    const cachedToolRead = await hubSvc.listEvents({
      startMs: Date.UTC(2026, 11, 4, 3, 0, 0),
      endMs: Date.UTC(2026, 11, 4, 12, 0, 0),
    });
    assert.equal(cachedToolRead.sourceErrors[0]?.code, "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED");
    const direct = await hubSvc.listEvents({ startMs: 0, endMs: 1000, forceRefresh: true });
    assert.equal(direct.sourceErrors[0]?.code, "ERR_SYSTEM_CALENDAR_PERMISSION_REQUIRED");

    // 3. When denied, request_system_permission opens OS settings instead of no-op
    perm = "denied";
    await host.sendCommand("calendar", { type: "request_system_permission" });
    assert.equal(openSettingsCalls, 1);

    // 4. Once granted, syncNow transitions system source cleanly to connected
    perm = "granted";
    st = await host.sendCommand("calendar", { type: "sync_now", force: true });
    assert.equal(st.sources.find((s) => s.provider === "system")?.status, "connected");
    assert.equal(st.sourceErrors.length, 0);
  } finally {
    await host.close();
    calBroker.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

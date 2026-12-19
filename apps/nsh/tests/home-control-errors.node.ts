import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HomeRuntime } from "../runtime/home.js";
import { createHomeTools } from "../runtime/tools/home-tools.js";
import { createVoiceHomeTools, VoiceHomeReferences } from "../runtime/voice/tools/home.js";

for (const stage of ["write", "readback"] as const) {
  test(`home tools preserve ${stage} HTTP failure through the runtime and SQLite evidence`, async () => {
    let writes = 0;
    const now = new Date().toISOString();
    const state = { entity_id: "light.hall", state: "off", attributes: {
      friendly_name: "大厅台灯", brightness: 1, supported_color_modes: ["brightness"],
    }, last_changed: now, last_updated: now };
    const slots = new Map<string, string>();
    const home = new HomeRuntime({
      vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
      registry: async () => new Map([["light.hall", { device_id: "lamp", device_name: "大厅台灯", room: "大厅" }]]),
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/services/")) {
          writes++;
          return stage === "write" ? new Response("fixture-token", { status: 403 }) : new Response("[]");
        }
        if (writes && stage === "readback") return new Response("fixture-token", { status: 503 });
        return new Response(JSON.stringify(url.endsWith("/states") ? [state] : state));
      },
    });
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT, evidence TEXT NOT NULL)");
    try {
      await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token" });
      const connection = await home.connect();
      const tool = createHomeTools({ home, database: db, getActiveTaskId: () => "task-lamp" }).find(tool => tool.name === "control_home_device")!;
      const result = await tool.execute(`call-${stage}`, {
        entity_id: "light.hall", connectionId: connection.connectionId, service: "turn_on", brightness: 255,
      });
      const outcome = JSON.parse(result.content.find(item => item.type === "text")!.text);
      assert.equal(outcome.receipt.reason_code, stage === "write" ? "ha_http_403" : "ha_http_503");
      assert.equal(outcome.receipt.diagnostics.stage, stage);
      assert.equal(outcome.receipt.diagnostics.write_acknowledged, stage === "readback");
      assert.equal(writes, 1);
      if (stage === "write") assert.match(outcome.instruction, /指令写入未确认成功/);
      const saved = JSON.parse(String(db.prepare("SELECT evidence FROM home_action_evidence").get()!.evidence));
      assert.deepEqual(saved.receipt, outcome.receipt);
      assert.ok(!JSON.stringify(saved).includes("fixture-token"));
    } finally { home.close(); db.close(); }
  });
}

test("voice controls the named lamp or the exact selected candidate", async () => {
  const now = new Date().toISOString();
  const states = [
    { entity_id: "light.hall", state: "on", attributes: { friendly_name: "台灯 · 开关" }, last_changed: now, last_updated: now },
    { entity_id: "select.hall_mode", state: "warm", attributes: { friendly_name: "台灯 · 模式" }, last_changed: now, last_updated: now },
    { entity_id: "light.study", state: "on", attributes: { friendly_name: "台灯" }, last_changed: now, last_updated: now },
  ];
  const metadata = new Map([
    ["light.hall", { device_id: "hall-lamp", device_name: "台灯", room: "测试的家 大厅" }],
    ["select.hall_mode", { device_id: "hall-lamp", device_name: "台灯", room: "测试的家 大厅" }],
    ["light.study", { device_id: "study-lamp", device_name: "台灯", room: "书房" }],
  ]);
  const writes: string[] = [];
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
    vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
    registry: async () => metadata,
    fetch: async (input, options) => {
      const url = String(input);
      if (url.includes("/services/")) {
        const id = JSON.parse(String(options?.body)).entity_id as string;
        writes.push(id);
        const state = states.find(state => state.entity_id === id)!;
        state.state = url.endsWith("/turn_off") ? "off" : "on";
        return Response.json([]);
      }
      return Response.json(url.endsWith("/states") ? states : states.find(state => url.endsWith(`/${state.entity_id}`)));
    },
  });
  try {
    await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token" });
    const references = new VoiceHomeReferences();
    const [, control] = createVoiceHomeTools(home, "conversation", references);
    const direct = await control.execute({ target: { name: "台灯", room: "大厅" }, service: "turn_off" }, "named");
    assert.ok("receipt" in direct);
    assert.equal(direct.receipt.status, "verified");
    assert.deepEqual(writes, ["light.hall"]);
    const fullName = await control.execute({ target: { name: "大厅的台灯" }, service: "turn_off" }, "named-with-room");
    assert.ok("receipt" in fullName);
    assert.equal(fullName.receipt.outcome, "noop");
    assert.deepEqual(writes, ["light.hall"]);

    const choice = await control.execute({ target: { name: "台灯" }, service: "turn_off" }, "ambiguous");
    assert.ok("candidates" in choice);
    assert.deepEqual(choice.candidates.map(device => [device.room, device.ref]), [["测试的家 大厅", "d1"], ["书房", "d2"]]);
    assert.deepEqual(writes, ["light.hall"]);

    const [list, rebuiltControl] = createVoiceHomeTools(home, "conversation", references);
    const listed = await list.execute({ query: "台灯" });
    assert.ok("devices" in listed);
    assert.equal(listed.devices.find(device => device.domain === "light" && device.room === "书房")?.ref, "d2");
    const selected = await rebuiltControl.execute({ target: { ref: "d2" }, service: "turn_off" }, "selected");
    assert.ok("receipt" in selected);
    assert.equal(selected.receipt.status, "verified");
    assert.deepEqual(writes, ["light.hall", "light.study"]);

    await home.connect();
    await assert.rejects(
      rebuiltControl.execute({ target: { ref: "d2" }, service: "turn_on" }, "stale"),
      { code: "home_connection_changed", stage: "home.target_resolution" },
    );
    const next = await rebuiltControl.execute({ target: { name: "台灯" }, service: "turn_on" }, "new-connection");
    assert.ok("candidates" in next);
    assert.notEqual(next.candidates[1]?.ref, "d2");
    assert.deepEqual(writes, ["light.hall", "light.study"]);

    await home.configure({ mode: "external_ha", enabledSources: { external_ha: true, simulation: true } });
    const simulated = await list.execute({ query: "大厅空调" });
    assert.equal(simulated.simulation, false);
    assert.ok(simulated.devices.length);
    assert.ok(simulated.devices.every(device => device.simulation));
  } finally {
    home.close();
  }
});

test("connection and multi-source read failures retain upstream details without hiding healthy devices", async () => {
  let fail = true;
  const slots = new Map<string, string>(), cache = new Map<string, string>();
  const now = new Date().toISOString();
  const state = { entity_id: "light.hall", state: "off", attributes: { friendly_name: "大厅台灯" }, last_changed: now, last_updated: now };
  const home = new HomeRuntime({
    vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
    cache: { get: key => cache.get(key) ?? null, set: (key, value) => { cache.set(key, value); }, remove: key => { cache.delete(key); } },
    registry: async () => new Map([["light.hall", { device_id: "lamp", device_name: "大厅台灯" }]]),
    fetch: async () => fail ? new Response("fixture-token", { status: 503 }) : new Response(JSON.stringify([state])),
  });
  try {
    await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token" });
    const unavailable = await home.list();
    assert.equal(unavailable.error, "ha_http_503");
    assert.match(JSON.stringify(unavailable.diagnostics), /"http_status":503/);
    fail = false;
    await home.connect();
    await home.dashboard();
    fail = true;
    await home.dashboard();
    const single = JSON.parse(cache.get("dashboard-v1")!);
    assert.equal(single.records[0].snapshot.attributes.read_error.http_status, 503);
    assert.equal(home.connection().sources?.external_ha.error, "ha_http_503");
    fail = false;
    await home.dashboard();
    assert.equal(home.connection().sources?.external_ha.error, null);
    fail = true;
    await home.configure({ mode: "external_ha", enabledSources: { external_ha: true, simulation: true, direct_miot: false } });
    const partial = await home.connect();
    assert.equal(partial.sources?.external_ha.error, "ha_http_503");
    assert.match(JSON.stringify(partial.sources?.external_ha.diagnostics), /"http_status":503/);
    fail = false;
    await home.connect();
    await home.dashboard();
    fail = true;
    const dashboard = await home.dashboard();
    const saved = JSON.parse(cache.get("dashboard-v1")!);
    const lamps = saved.records.filter((record: { entity_id: string }) => record.entity_id === "light.hall");
    assert.equal(lamps.length, 1);
    assert.equal(lamps[0].snapshot.attributes.read_error.http_status, 503);
    assert.ok(dashboard.totalAppliances > 1);
    assert.equal(home.connection().sources?.external_ha.error, "ha_http_503");
    fail = false;
    await home.dashboard();
    assert.equal(home.connection().sources?.external_ha.error, null);
  } finally { home.close(); }
});

test("an old source read cannot overwrite a newer connection's status", async () => {
  let hold = false;
  let finish!: (value: Response) => void, started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const now = new Date().toISOString();
  const state = { entity_id: "light.hall", state: "off", attributes: { friendly_name: "大厅台灯" }, last_changed: now, last_updated: now };
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
    vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
    registry: async () => new Map([["light.hall", { device_id: "lamp", device_name: "大厅台灯" }]]),
    fetch: async () => hold ? new Promise<Response>(resolve => { finish = resolve; started(); }) : new Response(JSON.stringify([state])),
  });
  try {
    await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token", enabledSources: { external_ha: true, simulation: true } });
    await home.connect();
    hold = true;
    const old = home.dashboard();
    await pending;
    hold = false;
    await home.connect();
    finish(new Response("old request failed", { status: 503 }));
    await assert.rejects(old, /home_connection_changed/);
    assert.equal(home.connection().sources?.external_ha.healthy, true);
    assert.equal(home.connection().sources?.external_ha.error, null);
  } finally { home.close(); }
});

test("[BUG-P1-01] legacy single-device control paths block guard_cloud and forbidden targets without controlId", async () => {
  const now = new Date().toISOString();
  const states = [
    { entity_id: "switch.router_plug", state: "on", attributes: { friendly_name: "路由插座" }, last_changed: now, last_updated: now },
    { entity_id: "switch.pc_plug", state: "on", attributes: { friendly_name: "电脑" }, last_changed: now, last_updated: now },
    { entity_id: "switch.fridge_plug", state: "on", attributes: { friendly_name: "冰箱" }, last_changed: now, last_updated: now },
    { entity_id: "switch.water_valve", state: "on", attributes: { friendly_name: "水阀" }, last_changed: now, last_updated: now },
    { entity_id: "switch.hall_camera", state: "on", attributes: { friendly_name: "监控" }, last_changed: now, last_updated: now },
    { entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "门锁" }, last_changed: now, last_updated: now },
  ];
  const metadata = new Map([
    ["switch.router_plug", { device_id: "dev_router", device_name: "路由插座", room: "大厅", power_control: true }],
    ["switch.pc_plug", { device_id: "dev_pc", device_name: "电脑", room: "大厅", power_control: true }],
    ["switch.fridge_plug", { device_id: "dev_fridge", device_name: "冰箱", room: "天台", power_control: true }],
    ["switch.water_valve", { device_id: "dev_valve", device_name: "水阀", room: "天台", power_control: true }],
    ["switch.hall_camera", { device_id: "dev_cam", device_name: "监控", room: "大厅", power_control: true }],
    ["lock.front_door", { device_id: "dev_lock", device_name: "门锁", room: "天台" }],
  ]);
  const writes: Array<{ entity_id: string; service: string }> = [];
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
    vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
    registry: async () => metadata,
    fetch: async (input, options) => {
      const url = String(input);
      if (url.includes("/api/services/")) {
        const service = url.split("/").at(-1) ?? "";
        const entityId = JSON.parse(String(options?.body ?? "{}")).entity_id as string;
        writes.push({ entity_id: entityId, service });
        const snap = states.find(s => s.entity_id === entityId);
        if (snap) snap.state = service === "turn_off" ? "off" : "on";
        return Response.json([]);
      }
      if (url.endsWith("/api/states")) return Response.json(states);
      const entityId = decodeURIComponent(url.split("/api/states/")[1] ?? "");
      const found = states.find(s => s.entity_id === entityId);
      return found ? Response.json(found) : new Response("Not Found", { status: 404 });
    },
  });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT, evidence TEXT NOT NULL)");

  try {
    await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token" });
    const conn = await home.connect();
    await home.dashboard("zh-CN");

    const refs = new VoiceHomeReferences();
    const [voiceList, voiceCtrl] = createVoiceHomeTools(home, "voice-risk-test", refs);
    const listed = await voiceList.execute({});
    const refByName = new Map(listed.devices.map((d: { name: string; ref: string }) => [d.name, d.ref]));

    const piTool = createHomeTools({ home, database: db, getActiveTaskId: () => "task-risk" }).find(t => t.name === "control_home_device")!;

    // 1. Voice legacy target.name, target.ref, and entity_id WITHOUT controlId must block guard_cloud & forbidden
    for (const name of ["路由插座", "电脑", "冰箱", "水阀", "监控"] as const) {
      await assert.rejects(
        voiceCtrl.execute({ target: { name }, service: "turn_off" }, `voice-name-${name}`),
        { code: "home_control_requires_confirmation", stage: "home.risk_guard" },
      );

      const refRes = await voiceCtrl.execute(
        { target: { ref: refByName.get(name)! }, service: "turn_off" },
        `voice-ref-${name}`,
      ) as { ok?: boolean; code?: string; stage?: string };
      assert.equal(refRes.ok, false);
      assert.equal(refRes.code, "home_control_requires_confirmation");
      assert.equal(refRes.stage, "home.risk_guard");

      const entityId = states.find(s => s.attributes.friendly_name === name)!.entity_id;
      const eidRes = await voiceCtrl.execute(
        { entity_id: entityId, service: "turn_off" },
        `voice-eid-${name}`,
      ) as { ok?: boolean; code?: string; stage?: string };
      assert.equal(eidRes.ok, false);
      assert.equal(eidRes.code, "home_control_requires_confirmation");
      assert.equal(eidRes.stage, "home.risk_guard");
    }

    // Forbidden lock blocked across name, ref, and entity_id even with confirm_high_risk=true
    await assert.rejects(
      voiceCtrl.execute({ target: { name: "门锁" }, service: "turn_on", confirm_high_risk: true }, "voice-lock-name"),
      { code: "home_control_forbidden", stage: "home.risk_guard" },
    );
    const lockRefRes = await voiceCtrl.execute(
      { target: { ref: refByName.get("门锁")! }, service: "turn_on", confirm_high_risk: true },
      "voice-lock-ref",
    ) as { ok?: boolean; code?: string; stage?: string };
    assert.equal(lockRefRes.ok, false);
    assert.equal(lockRefRes.code, "home_control_forbidden");
    assert.equal(lockRefRes.stage, "home.risk_guard");
    const lockEidRes = await voiceCtrl.execute(
      { entity_id: "lock.front_door", service: "turn_on", confirm_high_risk: true },
      "voice-lock-eid",
    ) as { ok?: boolean; code?: string; stage?: string };
    assert.equal(lockEidRes.ok, false);
    assert.equal(lockEidRes.code, "home_control_forbidden");
    assert.equal(lockEidRes.stage, "home.risk_guard");

    assert.equal(writes.length, 0);

    // 2. Direct HomeRuntime.controlByName enforces risk checks as well
    await assert.rejects(
      home.controlByName({ name: "路由插座" }, { service: "turn_off", service_data: {} }, "ctrl-name-router"),
      { code: "home_control_requires_confirmation", stage: "home.risk_guard" },
    );
    await assert.rejects(
      home.controlByName({ name: "门锁" }, { service: "turn_on", service_data: {} }, "ctrl-name-lock", { confirmGuarded: true }),
      { code: "home_control_forbidden", stage: "home.risk_guard" },
    );
    assert.equal(writes.length, 0);

    // 3. Pi tools legacy target & entity_id WITHOUT controlId must block guard_cloud & forbidden and record WAL
    await assert.rejects(
      piTool.execute("pi-name-router", { target: "路由插座", service: "turn_off" }),
      { code: "home_control_requires_confirmation", stage: "home.risk_guard" },
    );
    const piEidBlockedRaw = await piTool.execute("pi-eid-fridge", {
      entity_id: "switch.fridge_plug",
      connectionId: conn.connectionId,
      service: "turn_off",
    });
    const piEidBlocked = JSON.parse(piEidBlockedRaw.content[0].text);
    assert.equal(piEidBlocked.ok, false);
    assert.equal(piEidBlocked.code, "home_control_requires_confirmation");
    assert.equal(piEidBlocked.stage, "home.risk_guard");

    const piLockBlockedRaw = await piTool.execute("pi-eid-lock", {
      entity_id: "lock.front_door",
      connectionId: conn.connectionId,
      service: "turn_on",
      confirm_high_risk: true,
    });
    const piLockBlocked = JSON.parse(piLockBlockedRaw.content[0].text);
    assert.equal(piLockBlocked.ok, false);
    assert.equal(piLockBlocked.code, "home_control_forbidden");
    assert.equal(writes.length, 0);

    // 4. Camera turn_on is safe_fast (allowed without confirm_high_risk)
    states.find(s => s.entity_id === "switch.hall_camera")!.state = "off";
    const camOn = await voiceCtrl.execute(
      { target: { ref: refByName.get("监控")! }, service: "turn_on" },
      "voice-cam-on",
    ) as { receipt: { status: string; outcome?: string } };
    assert.equal(camOn.receipt.status, "verified");
    assert.equal(camOn.receipt.outcome, "applied");
    assert.deepEqual(writes, [{ entity_id: "switch.hall_camera", service: "turn_on" }]);

    // 5. guard_cloud succeeds when confirm_high_risk=true (tested on Voice ref, Voice name, and Pi entity_id)
    const routerConfirmed = await voiceCtrl.execute(
      { target: { ref: refByName.get("路由插座")! }, service: "turn_off", confirm_high_risk: true },
      "voice-router-confirmed",
    ) as { receipt: { status: string; outcome?: string } };
    assert.equal(routerConfirmed.receipt.status, "verified");
    assert.equal(routerConfirmed.receipt.outcome, "applied");

    const pcConfirmedRaw = await piTool.execute("pi-pc-confirmed", {
      entity_id: "switch.pc_plug",
      connectionId: conn.connectionId,
      service: "turn_off",
      confirm_high_risk: true,
    });
    const pcConfirmed = JSON.parse(pcConfirmedRaw.content[0].text);
    assert.equal(pcConfirmed.receipt.status, "verified");
    assert.equal(pcConfirmed.receipt.outcome, "applied");
  } finally {
    home.close();
    db.close();
  }
});

test("name-targeted choice control (落地扇 fan_level='1') succeeds in Voice and Pi tools without ERR_UNKNOWN_OPTION", async () => {
  const now = new Date().toISOString();
  const states = [
    { entity_id: "fan.living_floor_fan", state: "on", attributes: { friendly_name: "落地扇" }, last_changed: now, last_updated: now },
    {
      entity_id: "select.living_floor_fan_mode",
      state: "Straight Wind",
      attributes: {
        friendly_name: "落地扇 · 模式",
        options: ["Straight Wind", "Natural Wind"],
      },
      last_changed: now,
      last_updated: now,
    },
    {
      entity_id: "select.living_floor_fan_level",
      state: "2",
      attributes: {
        friendly_name: "落地扇 · 风速",
        options: ["1", "2", "3"],
      },
      last_changed: now,
      last_updated: now,
    },
  ];
  const metadata = new Map([
    ["fan.living_floor_fan", { device_id: "floor_fan", device_name: "落地扇", room: "大厅" }],
    ["select.living_floor_fan_mode", { device_id: "floor_fan", device_name: "落地扇", original_name: "fan mode Fan Mode", room: "大厅" }],
    ["select.living_floor_fan_level", { device_id: "floor_fan", device_name: "落地扇", original_name: "fan fan-level Fan Level", room: "大厅" }],
  ]);
  const writes: Array<{ entity_id: string; service: string; option?: unknown }> = [];
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
    vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
    registry: async () => metadata,
    fetch: async (input, options) => {
      const url = String(input);
      if (url.includes("/api/services/")) {
        const service = url.split("/").at(-1) ?? "";
        const body = JSON.parse(String(options?.body ?? "{}")) as Record<string, unknown>;
        const entityId = String(body.entity_id ?? "");
        writes.push({ entity_id: entityId, service, option: body.option });
        const snap = states.find(s => s.entity_id === entityId);
        if (snap && body.option !== undefined) snap.state = String(body.option);
        return Response.json([]);
      }
      if (url.endsWith("/api/states")) return Response.json(states);
      const entityId = decodeURIComponent(url.split("/api/states/")[1] ?? "");
      const found = states.find(s => s.entity_id === entityId);
      return found ? Response.json(found) : new Response("Not Found", { status: 404 });
    },
  });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT, evidence TEXT NOT NULL)");

  try {
    await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token" });
    const conn = await home.connect();
    await home.dashboard("zh-CN");

    const refs = new VoiceHomeReferences();
    const [, voiceCtrl] = createVoiceHomeTools(home, "voice-fan-choice", refs);
    const voiceRes = await voiceCtrl.execute(
      { target: { name: "落地扇" }, controlId: "fan_level", value: "1" },
      "voice-fan-1",
    ) as { receipt: { status: string; outcome?: string }; actualTargetValue: unknown; controlId: string };
    assert.equal(voiceRes.receipt.status, "verified");
    assert.equal(voiceRes.receipt.outcome, "applied");
    assert.equal(voiceRes.actualTargetValue, "1");
    assert.equal(voiceRes.controlId, "fan_level");

    states.find(s => s.entity_id === "select.living_floor_fan_level")!.state = "3";
    const piTool = createHomeTools({ home, database: db, getActiveTaskId: () => "task-fan" }).find(t => t.name === "control_home_device")!;
    const piRaw = await piTool.execute("pi-fan-1", {
      target: "落地扇",
      connectionId: conn.connectionId,
      controlId: "fan_level",
      value: "1",
    });
    const piRes = JSON.parse(piRaw.content[0].text);
    assert.equal(piRes.receipt.status, "verified");
    assert.equal(piRes.receipt.outcome, "applied");
    assert.equal(piRes.actualTargetValue, "1");
    assert.deepEqual(writes, [
      { entity_id: "select.living_floor_fan_level", service: "select_option", option: "1" },
      { entity_id: "select.living_floor_fan_level", service: "select_option", option: "1" },
    ]);
  } finally {
    home.close();
    db.close();
  }
});

test("RoomBatchDeviceReceipt preserves stage and code on canDispatch cancellation in controlRoomBatch and Pi WAL", async () => {
  const now = new Date().toISOString();
  const states = [
    { entity_id: "light.hall_main", state: "on", attributes: { friendly_name: "大厅灯" }, last_changed: now, last_updated: now },
    { entity_id: "light.hall_desk", state: "on", attributes: { friendly_name: "台灯（大厅）" }, last_changed: now, last_updated: now },
  ];
  const metadata = new Map([
    ["light.hall_main", { device_id: "hall_main", device_name: "大厅灯", room: "大厅" }],
    ["light.hall_desk", { device_id: "hall_desk", device_name: "台灯（大厅）", room: "大厅" }],
  ]);
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
    vault: { get: key => slots.get(key) ?? "", set: (key, value) => { slots.set(key, value); }, remove: key => { slots.delete(key); } },
    registry: async () => metadata,
    fetch: async (input, options) => {
      const url = String(input);
      if (url.includes("/api/services/")) {
        const entityId = JSON.parse(String(options?.body ?? "{}")).entity_id as string;
        const snap = states.find(s => s.entity_id === entityId);
        if (snap) snap.state = url.endsWith("/turn_off") ? "off" : "on";
        return Response.json([]);
      }
      if (url.endsWith("/api/states")) return Response.json(states);
      const entityId = decodeURIComponent(url.split("/api/states/")[1] ?? "");
      const found = states.find(s => s.entity_id === entityId);
      return found ? Response.json(found) : new Response("Not Found", { status: 404 });
    },
  });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT, evidence TEXT NOT NULL)");

  try {
    await home.configure({ mode: "external_ha", haUrl: "https://fixture.invalid", haToken: "fixture-token" });
    const conn = await home.connect();
    await home.dashboard("zh-CN");

    const batch = await home.controlRoomBatch(
      "大厅",
      { category: "light", value: false },
      (entityId, idx) => ({
        connectionId: conn.connectionId!,
        requestId: `batch-cancel-${idx}-${entityId}`,
        canDispatch: () => idx !== 0,
      }),
    );
    const cancelled = batch.results.find(r => r.entityId === "light.hall_main");
    const sibling = batch.results.find(r => r.entityId === "light.hall_desk");
    assert.equal(cancelled?.status, "failed");
    assert.equal(cancelled?.stage, "home.dispatch");
    assert.equal(cancelled?.code, "home_action_cancelled");
    assert.equal(cancelled?.reason, "home_action_cancelled");
    assert.equal(sibling?.status, "applied");
    assert.equal(home.connection().healthy, true);

    // Reset state and verify Pi WAL records stage & code when AbortSignal cancels mid-dispatch
    states.forEach(s => { s.state = "on"; });
    const controller = new AbortController();
    const piTool = createHomeTools({ home, database: db, getActiveTaskId: () => "task-batch-cancel" }).find(t => t.name === "control_home_device")!;
    const originalControl = home.control.bind(home);
    let controlCalls = 0;
    home.control = ((cmd, action) => {
      controlCalls++;
      if (controlCalls === 1) controller.abort();
      return originalControl(cmd, action);
    }) as typeof home.control;

    const piBatchRaw = await piTool.execute(
      "pi-batch-cancel",
      { room: "大厅", category: "light", value: false },
      controller.signal,
    );
    const piBatch = JSON.parse(piBatchRaw.content[0].text);
    assert.equal(piBatch.results.every((r: { status: string }) => r.status === "failed"), true);

    const rows = db.prepare("SELECT evidence FROM home_action_evidence WHERE task_id = ?").all("task-batch-cancel") as Array<{ evidence: string }>;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      const ev = JSON.parse(row.evidence);
      assert.equal(ev.status, "failed");
      assert.equal(ev.stage, "home.dispatch");
      assert.equal(ev.code, "home_action_cancelled");
      assert.equal(ev.reason, "home_action_cancelled");
    }
  } finally {
    home.close();
    db.close();
  }
});

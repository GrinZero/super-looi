import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { ScheduleEngine, type NativeSchedulePort } from "@super-looi/runtime/schedule";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { HomeRuntime } from "../runtime/home.js";
import { voiceInstructions } from "../runtime/voice/prompts.js";
import { VoiceTaskCoordinator, toSpokenPlainText } from "../runtime/voice/task-coordinator.js";
import { createVoiceToolDefinitions } from "../runtime/voice/tools/definitions.js";
import { VoiceHomeReferences } from "../runtime/voice/tools/home.js";
import type { VoiceToolHost } from "../runtime/voice/tools/types.js";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createMockHome() {
  const now = new Date().toISOString();
  const states = [
    {
      entity_id: "light.living_lamp",
      state: "off",
      attributes: {
        friendly_name: "台灯",
        brightness: 120,
        supported_color_modes: ["brightness", "color_temp"],
      },
      last_changed: now,
      last_updated: now,
    },
    {
      entity_id: "light.study_lamp",
      state: "on",
      attributes: {
        friendly_name: "台灯",
        brightness: 200,
        supported_color_modes: ["brightness", "color_temp"],
      },
      last_changed: now,
      last_updated: now,
    },
    {
      entity_id: "climate.bedroom_ac",
      state: "off",
      attributes: { friendly_name: "卧室空调" },
      last_changed: now,
      last_updated: now,
    },
  ];
  const metadata = new Map([
    ["light.living_lamp", { device_id: "dev_1", device_name: "客厅台灯", room: "客厅" }],
    ["light.study_lamp", { device_id: "dev_2", device_name: "书房台灯", room: "书房" }],
    ["climate.bedroom_ac", { device_id: "dev_3", device_name: "卧室空调", room: "卧室" }],
  ]);

  let failStage: "none" | "write" | "readback" = "none";
  const writes: Array<{ entity_id: string; service: string; data: Record<string, unknown> }> = [];
  const slots = new Map<string, string>();

  const runtime = new HomeRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    registry: async () => metadata,
    fetch: async (input, init) => {
      const url = String(input);
      if (url.includes("/services/")) {
        if (failStage === "write") {
          return new Response("VOICE_SECRET_TOKEN_XYZ", { status: 403 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          entity_id: string;
          brightness?: number;
        };
        const service = url.split("/").at(-1) ?? "";
        writes.push({ entity_id: body.entity_id, service, data: body });
        const item = states.find((s) => s.entity_id === body.entity_id);
        if (item) {
          item.state = service === "turn_off" ? "off" : "on";
          if (typeof body.brightness === "number") item.attributes.brightness = body.brightness;
        }
        return Response.json([]);
      }
      if (writes.length > 0 && failStage === "readback") {
        return new Response("VOICE_SECRET_TOKEN_XYZ", { status: 503 });
      }
      return Response.json(
        url.endsWith("/states")
          ? states
          : states.find((s) => url.endsWith(`/${s.entity_id}`)),
      );
    },
  });

  return {
    runtime,
    states,
    writes,
    setFailStage: (next: "none" | "write" | "readback") => {
      failStage = next;
    },
  };
}

function createMockSchedule(nowRef: { value: Date }) {
  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db);
  const syncedAlarms: Array<Array<{ ruleId: string }>> = [];
  const cancelledAlarms: string[] = [];
  const syncedQuietHours: Array<{ quietHoursEnabled: boolean; windows: Array<{ id: string }> }> = [];

  const nativePort: NativeSchedulePort = {
    permissionStatus: () => ({ notification: "granted", exactAlarmAllowed: true }),
    requestPermission: async () => ({ notification: "granted", exactAlarmAllowed: true }),
    syncUpcomingAlarms: (alarms) => {
      syncedAlarms.push(alarms.map((a) => ({ ruleId: a.ruleId })));
    },
    cancelAlarm: (ruleId) => {
      cancelledAlarms.push(ruleId);
    },
    syncQuietHours: (snapshot) => {
      syncedQuietHours.push(structuredClone(snapshot));
    },
    postNotification: () => {},
    setAndroidKeepAlive: () => {},
    beginIosBackgroundGrace: () => null,
    endIosBackgroundGrace: () => {},
    drainEvents: () => [],
  };

  let executedRuns = 0;
  const engine = new ScheduleEngine({
    store,
    nativePort,
    now: () => nowRef.value,
    getExecutor: () => ({
      run: async (_prompt, opts) => {
        executedRuns++;
        return {
          taskId: opts?.taskId ?? `sched_${executedRuns}`,
          sessionId: opts?.sessionId ?? "sched_sess",
          answer: "Checked ok",
          steps: [],
          toolCallsCount: 1,
          durationMs: 5,
          finishReason: "stop",
          runtimeExited: true,
        };
      },
      cancel: async () => ({ state: "cancelled", runtimeExited: true, confirmed: true }),
    }),
  });

  return {
    engine,
    syncedAlarms,
    cancelledAlarms,
    syncedQuietHours,
    getExecutedRuns: () => executedRuns,
    cleanup: async () => {
      await engine.close();
      store.close();
    },
  };
}

test("EVAL VOICE 1: VoiceTaskCoordinator dispatch latency and createVoiceToolDefinitions build latency", async () => {
  // 1a. Measure dispatch latency from submit() -> runTask entry over 40 runs
  const dispatchLatenciesMs: number[] = [];
  for (let i = 0; i < 40; i++) {
    let submittedAt = 0;
    let enteredAt = 0;
    let resolveRun!: (v: { answer: string; taskId?: string }) => void;
    let markEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const coord = new VoiceTaskCoordinator({
      runTask: () => {
        enteredAt = performance.now();
        markEntered();
        return new Promise((resolve) => {
          resolveRun = resolve;
        });
      },
      cancelRunningTask: async () => true,
    });
    submittedAt = performance.now();
    const receipt = await coord.submit(`task ${i}`);
    assert.equal(receipt.status, "running_in_background");
    assert.equal(enteredAt, 0, "runTask must not execute synchronously before submit() resolves");
    await enteredPromise;
    dispatchLatenciesMs.push(enteredAt - submittedAt);
    resolveRun({ answer: "done", taskId: `rt_${i}` });
    await wait(0);
  }

  const avgDispatchMs =
    dispatchLatenciesMs.reduce((a, b) => a + b, 0) / dispatchLatenciesMs.length;
  assert.ok(
    avgDispatchMs < 0.25,
    `Expected queueMicrotask dispatch < 0.25ms (vs ~1.2ms setTimeout baseline), got ${avgDispatchMs.toFixed(4)}ms`,
  );

  // 1b. Measure createVoiceToolDefinitions 1,000 builds latency
  const mockHome = createMockHome();
  const nowRef = { value: new Date(2026, 11, 6, 22, 50, 0) };
  const sched = createMockSchedule(nowRef);
  try {
    const refs = new VoiceHomeReferences();
    const host: VoiceToolHost = {
      sessionId: "bench_sess",
      requestTask: async () => "ok",
      taskBridge: new VoiceTaskCoordinator({
        runTask: async () => ({ answer: "ok" }),
        cancelRunningTask: async () => true,
      }),
      home: { runtime: mockHome.runtime, references: refs },
      schedule: sched.engine,
      setExpression: (req) => ({ applied: true, ...req }),
      controlBody: async () => ({ status: "verified" }),
      pluginTools: [
        {
          name: "werewolf_open_lobby",
          description: "Open werewolf lobby",
          parametersJsonSchema: {
            type: "object",
            properties: { presetId: { type: "string" } },
            required: [],
          },
          execute: async () => ({ ok: true }),
        },
        {
          name: "werewolf_host_control",
          description: "Control werewolf host",
          parametersJsonSchema: {
            type: "object",
            properties: { action: { type: "string" } },
            required: ["action"],
          },
          execute: async () => ({ ok: true }),
        },
      ],
    };

    const tBuild0 = performance.now();
    let builtCount = 0;
    for (let i = 0; i < 1000; i++) {
      const defs = createVoiceToolDefinitions(host, ["VOICE_SECRET_1", "VOICE_SECRET_2"]);
      builtCount += defs.length;
    }
    const build1000Ms = performance.now() - tBuild0;

    console.info(
      JSON.stringify({
        suite: "eval-voice-intent-behavior:perf",
        dispatchRuns: dispatchLatenciesMs.length,
        avgDispatchMs: Number(avgDispatchMs.toFixed(4)),
        build1000Ms: Number(build1000Ms.toFixed(3)),
        totalToolDefsBuilt: builtCount,
      }),
    );

    assert.equal(builtCount, 1000 * 10);
  } finally {
    mockHome.runtime.close();
    await sched.cleanup();
  }
});

test("EVAL VOICE 2: 26 bilingual voice intent -> tool call -> actual state outcome scenarios", async () => {
  const mockHome = createMockHome();
  await mockHome.runtime.configure({
    mode: "external_ha",
    haUrl: "https://ha.fixture.invalid",
    haToken: "VOICE_SECRET_TOKEN_XYZ",
  });
  const nowRef = { value: new Date(2026, 11, 6, 22, 50, 0) };
  const sched = createMockSchedule(nowRef);
  await sched.engine.attachNativePort({
    permissionStatus: () => ({ notification: "granted", exactAlarmAllowed: true }),
    requestPermission: async () => ({ notification: "granted", exactAlarmAllowed: true }),
    syncUpcomingAlarms: (alarms) => sched.syncedAlarms.push(alarms.map((a) => ({ ruleId: a.ruleId }))),
    cancelAlarm: (id) => sched.cancelledAlarms.push(id),
    syncQuietHours: (s) => sched.syncedQuietHours.push(structuredClone(s)),
    postNotification: () => {},
    setAndroidKeepAlive: () => {},
    beginIosBackgroundGrace: () => null,
    endIosBackgroundGrace: () => {},
    drainEvents: () => [],
  });

  const bodyState = {
    headDegrees: 55,
    fillLightBrightness: 0,
    moves: [] as Array<{ action: string; durationMs?: number; speed?: number; turn?: number }>,
    stoppedCount: 0,
  };
  let bodyWriteFailure = false;
  let blockBodyGuard = false;
  let askPluginGuard = false;

  const expressionsApplied: Array<{ expression: string; intent: string; durationMs: number }> = [];
  const delegatedQueue: Array<{
    prompt: string;
    hooks: { onStep: (e: { step?: number; phase?: string; summary: string; taskId?: string; interaction?: { id: string; kind: "approval" | "question"; details: Record<string, unknown> } }) => void };
    resolve: (v: { answer: string; taskId?: string }) => void;
    reject: (e: Error) => void;
  }> = [];
  const taskNotices: Array<{ spokenText: string; contextNote?: string }> = [];
  const taskSteers: Array<{ taskId: string; message: string; behavior: "steer" | "followUp" }> = [];
  let cancelledTaskCalls = 0;
  let werewolfLobbyOpened = 0;

  const coordinator = new VoiceTaskCoordinator({
    defaultLanguage: () => "zh-CN",
    maxConcurrentTasks: 1,
    maxQueuedTasks: 2,
    runTask: (prompt, hooks) =>
      new Promise((resolve, reject) => {
        delegatedQueue.push({ prompt, hooks, resolve, reject });
      }),
    cancelRunningTask: async () => {
      cancelledTaskCalls++;
      return true;
    },
    sendRunningTaskMessage: async (taskId, message, behavior) => {
      taskSteers.push({ taskId, message, behavior });
      return "queued";
    },
    onNotice: (n) => taskNotices.push({ spokenText: n.spokenText, contextNote: n.contextNote }),
  });

  const refs = new VoiceHomeReferences();
  const defs = createVoiceToolDefinitions(
    {
      sessionId: "eval_voice_sess",
      taskBridge: coordinator,
      home: { runtime: mockHome.runtime, references: refs },
      schedule: sched.engine,
      setExpression: (req) => {
        expressionsApplied.push(req);
        return { applied: true, ...req };
      },
      expressionResolver: {
        resolveWithDecision: async ({ mood }) => (mood.includes("眨眼") || mood.includes("wink") ? "wink" : undefined),
        resolveWithSmallLlm: async ({ prompt }) => (prompt.includes("恍然大悟") ? "aha_eureka" : "happy_squint"),
      },
      controlBody: async (action, durationMs, opts) => {
        if (bodyWriteFailure) {
          throw Object.assign(new Error("VOICE_SECRET_TOKEN_XYZ GATT write busy"), {
            stage: "body.write",
            code: "GATT_WRITE_FAILED",
          });
        }
        if (action === "head_up") bodyState.headDegrees = 85;
        else if (action === "head_set" && opts?.headDegrees !== undefined) bodyState.headDegrees = opts.headDegrees;
        else if (action === "light_set" && opts?.brightness !== undefined) bodyState.fillLightBrightness = opts.brightness;
        else if (action === "stop") bodyState.stoppedCount++;
        else if (action === "read_power") return { batteryPct: 88, charging: false };
        else bodyState.moves.push({ action, durationMs, speed: opts?.speed, turn: opts?.turn });
        return { status: "verified", action, headDegrees: bodyState.headDegrees };
      },
      pluginTools: [
        {
          name: "werewolf_open_lobby",
          description: "Open werewolf party game lobby",
          parametersJsonSchema: {
            type: "object",
            properties: { presetId: { type: "string" } },
            required: [],
          },
          execute: async (args) => {
            werewolfLobbyOpened++;
            return { ok: true, presetId: args.presetId ?? "9p_standard" };
          },
        },
      ],
      evaluateToolCall: async ({ toolName }) => {
        if (blockBodyGuard && toolName === "control_looi_body") {
          return {
            decision: "deny",
            stage: "werewolf:night_freeze",
            code: "ERR_NIGHT_FREEZE",
            reason: "Body locked during night phase",
          };
        }
        if (askPluginGuard && toolName === "werewolf_open_lobby") {
          return {
            decision: "ask",
            promptPayload: { reason: "Confirm game launch" },
          };
        }
        return undefined;
      },
    },
    "VOICE_SECRET_TOKEN_XYZ",
  );

  const byName = new Map(defs.map((d) => [d.schema.name, d]));
  let passedScenarios = 0;

  try {
    // 1. Prompt bilingual sanity
    assert.match(voiceInstructions("zh-CN"), /「manage schedule」/);
    assert.match(voiceInstructions("en-US", true), /Simplified Chinese|English/);
    passedScenarios++;

    // 2. Home list_home_devices with None placeholders stripped
    const listOut = (await byName.get("list_home_devices")!.execute({ query: "None", offset: "" }, "c_list")) as {
      devices: Array<{ ref: string; room?: string }>;
    };
    assert.equal(listOut.devices.length, 3);
    passedScenarios++;

    // 3. Home direct named device control + brightness coercion + verified state change
    const directHome = (await byName.get("control_home_device")!.execute(
      {
        target: { name: "台灯", room: "客厅", ref: "None" },
        service: "turn_on",
        brightness: "220",
        color_temp_kelvin: "None",
      },
      "c_home_1",
    )) as { receipt: { status: string } };
    assert.equal(directHome.receipt.status, "verified");
    assert.equal(mockHome.states[0]!.state, "on");
    assert.equal(mockHome.states[0]!.attributes.brightness, 220);
    passedScenarios++;

    // 4. Home ambiguous -> needs_selection candidates -> ref follow-up
    const ambigHome = (await byName.get("control_home_device")!.execute(
      { target: { name: "台灯" }, service: "turn_off" },
      "c_home_2",
    )) as { status: string; candidates: Array<{ ref: string; room?: string }> };
    assert.equal(ambigHome.status, "needs_selection");
    assert.equal(ambigHome.candidates.length, 2);
    const studyCandidate = ambigHome.candidates.find((c) => c.room === "书房")!;
    const refControl = (await byName.get("control_home_device")!.execute(
      { target: { ref: studyCandidate.ref }, service: "turn_off" },
      "c_home_3",
    )) as { receipt: { status: string } };
    assert.equal(refControl.receipt.status, "verified");
    assert.equal(mockHome.states[1]!.state, "off");
    passedScenarios++;

    // 5. Home invalid non-placeholder argument rejected transparently
    await assert.rejects(
      () =>
        byName.get("control_home_device")!.execute(
          { target: { name: "台灯", room: "客厅" }, service: "turn_on", brightness: "super_bright" },
          "c_home_bad",
        ),
      (e: { code?: string }) => e.code === "INVALID_ARGUMENT",
    );
    passedScenarios++;

    // 6. Home stale ref after new connection throws home_connection_changed
    await mockHome.runtime.connect();
    await assert.rejects(
      () =>
        byName.get("control_home_device")!.execute(
          { target: { ref: studyCandidate.ref }, service: "turn_on" },
          "c_home_stale",
        ),
      (e: { code?: string; stage?: string }) =>
        e.code === "home_connection_changed" && e.stage === "home.target_resolution",
    );
    passedScenarios++;

    // 7. Home write failure transparency + secret redaction
    mockHome.setFailStage("write");
    const writeErrRes = (await byName.get("control_home_device")!.execute(
      { target: { name: "台灯", room: "客厅" }, service: "turn_off" },
      "c_home_403",
    )) as { receipt: { reason_code: string; diagnostics: { stage: string } } };
    assert.equal(writeErrRes.receipt.reason_code, "ha_http_403");
    assert.equal(writeErrRes.receipt.diagnostics.stage, "write");
    assert.ok(!JSON.stringify(writeErrRes).includes("VOICE_SECRET_TOKEN_XYZ"));
    mockHome.setFailStage("none");
    passedScenarios++;

    // 8. Body head_up + head_set
    await byName.get("control_looi_body")!.execute({ action: "head_up" }, "c_b1");
    assert.equal(bodyState.headDegrees, 85);
    await byName.get("control_looi_body")!.execute({ action: "head_set", head_degrees: "62" }, "c_b2");
    assert.equal(bodyState.headDegrees, 62);
    passedScenarios++;

    // 9. Body vector move + stop
    await byName.get("control_looi_body")!.execute(
      { action: "move", speed: "80", turn: "-20", duration_ms: "400" },
      "c_b3",
    );
    assert.deepEqual(bodyState.moves.at(-1), { action: "move", durationMs: 400, speed: 80, turn: -20 });
    await byName.get("control_looi_body")!.execute({ action: "stop" }, "c_b4");
    assert.equal(bodyState.stoppedCount, 1);
    passedScenarios++;

    // 10. Body dock fill light & power readback
    await byName.get("control_looi_body")!.execute({ action: "light_set", brightness: "180" }, "c_b5");
    assert.equal(bodyState.fillLightBrightness, 180);
    const power = (await byName.get("control_looi_body")!.execute({ action: "read_power" }, "c_b6")) as {
      batteryPct: number;
    };
    assert.equal(power.batteryPct, 88);
    passedScenarios++;

    // 11. Body BLE error transparency & secret redaction via formatError
    bodyWriteFailure = true;
    try {
      await byName.get("control_looi_body")!.execute({ action: "forward" }, "c_b_err");
      assert.fail("expected body write error");
    } catch (err) {
      const formatted = JSON.parse(byName.get("control_looi_body")!.formatError(err)) as {
        error: { stage: string; code: string; message: string };
      };
      assert.equal(formatted.error.stage, "body.write");
      assert.equal(formatted.error.code, "GATT_WRITE_FAILED");
      assert.ok(!formatted.error.message.includes("VOICE_SECRET_TOKEN_XYZ"));
      assert.match(formatted.error.message, /\[redacted\]/);
    }
    bodyWriteFailure = false;
    passedScenarios++;

    // 12. Body invalid action
    await assert.rejects(
      () => byName.get("control_looi_body")!.execute({ action: "fly_away" }, "c_b_invalid"),
      (e: { code?: string }) => e.code === "INVALID_ARGUMENT",
    );
    passedScenarios++;

    // 13. Expression JEV fast path + autonomous defaults
    const expr1 = (await byName.get("set_looi_expression")!.execute(
      { mood: "有点得意地眨眨眼", duration_ms: "None" },
      "c_e1",
    )) as { expression: string; intent: string; durationMs: number };
    assert.equal(expr1.expression, "wink");
    assert.equal(expr1.intent, "autonomous");
    assert.equal(expr1.durationMs, 2500);
    passedScenarios++;

    // 14. Expression small-LLM fallback
    const expr2 = (await byName.get("set_looi_expression")!.execute({ mood: "恍然大悟" }, "c_e2")) as {
      expression: string;
    };
    assert.equal(expr2.expression, "aha_eureka");
    passedScenarios++;

    // 15. Expression explicit system guard (reject autonomous privacy_shield, allow explicit)
    const exprBlocked = (await byName.get("set_looi_expression")!.execute(
      { mood: "privacy_shield", explicit: false },
      "c_e3",
    )) as { applied: boolean; reason: string };
    assert.equal(exprBlocked.applied, false);
    assert.equal(exprBlocked.reason, "expression_requires_explicit_intent");
    const exprExplicit = (await byName.get("set_looi_expression")!.execute(
      { mood: "privacy_shield", explicit: true, duration_ms: 9000 },
      "c_e4",
    )) as { applied: boolean; expression: string; durationMs: number };
    assert.equal(exprExplicit.applied, true);
    assert.equal(exprExplicit.durationMs, 9000);
    passedScenarios++;

    // 16. Schedule create interval + sync native alarm + update + run_now + cancel
    const createdRule = (await byName.get("manage_schedule")!.execute(
      {
        action: "create",
        title: "检查 PR #42",
        prompt: "Check acme/looi PR 42",
        trigger_kind: "interval",
        every_seconds: "300",
        execution_policy: "check_only",
        dedupe_key: "eval-pr-42",
      },
      "c_s1",
    )) as { created: boolean; rule: { id: string } };
    assert.equal(createdRule.created, true);
    assert.ok(sched.syncedAlarms.some((a) => a.some((x) => x.ruleId === createdRule.rule.id)));
    await byName.get("manage_schedule")!.execute(
      { action: "run_now", rule_id: createdRule.rule.id },
      "c_s2",
    );
    assert.equal(sched.getExecutedRuns(), 1);
    await byName.get("manage_schedule")!.execute(
      { action: "cancel", rule_id: createdRule.rule.id },
      "c_s3",
    );
    assert.ok(sched.cancelledAlarms.includes(createdRule.rule.id));
    passedScenarios++;

    // 17. Schedule one-shot delay & list
    const onceRule = (await byName.get("manage_schedule")!.execute(
      {
        action: "create",
        title: "喝水提醒",
        prompt: "Remind user to drink water",
        trigger_kind: "once",
        delay_seconds: "600",
        execution_policy: "check_only",
      },
      "c_s4",
    )) as { created: boolean; rule: { id: string } };
    assert.equal(onceRule.created, true);
    const listedRules = (await byName.get("manage_schedule")!.execute(
      { action: "list", state: "active" },
      "c_s5",
    )) as { rules: Array<{ id: string }> };
    assert.ok(listedRules.rules.some((r) => r.id === onceRule.rule.id));
    passedScenarios++;

    // 18. Quiet hours cross-midnight 23:00–08:00 & clock crossover & remove
    const qhAdded = (await byName.get("manage_quiet_hours")!.execute(
      { action: "add", label: "夜间勿扰", start_time: "23:00", end_time: "08:00" },
      "c_q1",
    )) as { isQuietNow: boolean };
    assert.equal(qhAdded.isQuietNow, false);
    nowRef.value = new Date(2026, 11, 6, 23, 15, 0);
    assert.equal(sched.engine.isQuietHoursNow(), true);
    const windowId = sched.syncedQuietHours.at(-1)!.windows[0]!.id;
    await byName.get("manage_quiet_hours")!.execute({ action: "remove", window_id: windowId }, "c_q2");
    assert.equal(sched.engine.isQuietHoursNow(), false);
    passedScenarios++;

    // 19. Task delegation immediate background receipt + step + steer + follow_up + completion notice
    const delRes = (await byName.get("delegate_task")!.execute(
      { prompt: "查一下飞书群昨天讨论了什么" },
      "c_d1",
    )) as { status: string; taskId: string };
    assert.equal(delRes.status, "running_in_background");
    while (delegatedQueue.length < 1) await wait(1);
    delegatedQueue[0]!.hooks.onStep({ step: 1, phase: "tool", summary: "正在读取飞书消息", taskId: "rt_eval_1" });
    const statusOut = (await byName.get("manage_agent_task")!.execute(
      { action: "status", task_id: "None" },
      "c_m1",
    )) as { taskId: string; state: string; latestSummary: string };
    assert.equal(statusOut.taskId, "rt_eval_1");
    assert.equal(statusOut.state, "running");
    assert.equal(statusOut.latestSummary, "正在读取飞书消息");
    await byName.get("manage_agent_task")!.execute(
      { action: "steer", message: "顺便总结成三条" },
      "c_m2",
    );
    await byName.get("manage_agent_task")!.execute(
      { action: "follow_up", message: "发我一份要点" },
      "c_m3",
    );
    assert.deepEqual(taskSteers, [
      { taskId: "rt_eval_1", message: "顺便总结成三条", behavior: "steer" },
      { taskId: "rt_eval_1", message: "发我一份要点", behavior: "followUp" },
    ]);
    passedScenarios++;

    // 20. Concurrent queued task + steer queued + cancel queued
    const queued1 = (await byName.get("delegate_task")!.execute(
      { prompt: "Check unread emails" },
      "c_d2",
    )) as { status: string; taskId: string; position: number };
    assert.equal(queued1.status, "queued");
    assert.equal(queued1.position, 1);
    const queuedSteer = (await byName.get("manage_agent_task")!.execute(
      { action: "steer", task_id: queued1.taskId, message: "Only from today" },
      "c_m4",
    )) as { status: string };
    assert.equal(queuedSteer.status, "handled");
    const queuedCancel = (await byName.get("manage_agent_task")!.execute(
      { action: "cancel", task_id: queued1.taskId },
      "c_m5",
    )) as { cancelled: boolean };
    assert.equal(queuedCancel.cancelled, true);
    passedScenarios++;

    // 21. Complete first task -> spoken plain text sanitized
    delegatedQueue[0]!.resolve({ answer: "昨天讨论了 **发版时间**：定在周五上午 10 点。", taskId: "rt_eval_1" });
    await wait(15);
    assert.equal(taskNotices.length, 1);
    assert.ok(!taskNotices[0]!.spokenText.includes("**"));
    assert.match(taskNotices[0]!.spokenText, /发版时间/);
    passedScenarios++;

    // 22. Task failure preserves real stage + code (never rewritten to timeout)
    await byName.get("delegate_task")!.execute({ prompt: "同步 GitHub PR" }, "c_d3");
    while (delegatedQueue.length < 2) await wait(1);
    delegatedQueue[1]!.reject(
      Object.assign(new Error("GitHub API forbidden"), { stage: "github.pr_status", code: "ERR_GH_403" }),
    );
    await wait(15);
    assert.equal(taskNotices.length, 2);
    assert.match(taskNotices[1]!.contextNote ?? "", /stage=github\.pr_status/);
    assert.match(taskNotices[1]!.contextNote ?? "", /code=ERR_GH_403/);
    assert.doesNotMatch(taskNotices[1]!.contextNote ?? "", /timeout/i);
    passedScenarios++;

    // 23. Task cancel on active running task calls cancelRunningTask
    await byName.get("delegate_task")!.execute({ prompt: "Long task to cancel" }, "c_d4");
    while (delegatedQueue.length < 3) await wait(1);
    delegatedQueue[2]!.hooks.onStep({ step: 1, phase: "tool", summary: "working", taskId: "rt_eval_cancel" });
    const cancelRes = (await byName.get("manage_agent_task")!.execute(
      { action: "cancel", task_id: "rt_eval_cancel" },
      "c_m6",
    )) as { cancelled: boolean };
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelledTaskCalls, 1);
    delegatedQueue[2]!.reject(new Error("cancelled"));
    await wait(10);
    passedScenarios++;

    // 24. Approval guard denial safety (deny + ask)
    blockBodyGuard = true;
    await assert.rejects(
      () => byName.get("control_looi_body")!.execute({ action: "forward" }, "c_guard_deny"),
      (e: { stage?: string; code?: string }) =>
        e.stage === "werewolf:night_freeze" && e.code === "ERR_NIGHT_FREEZE",
    );
    blockBodyGuard = false;
    askPluginGuard = true;
    await assert.rejects(
      () => byName.get("werewolf_open_lobby")!.execute({ presetId: "9p_standard" }, "c_guard_ask"),
      (e: { code?: string }) => e.code === "ERR_VOICE_TOOL_APPROVAL_REQUIRED",
    );
    assert.equal(werewolfLobbyOpened, 0);
    askPluginGuard = false;
    passedScenarios++;

    // 25. Allowed plugin tool executes cleanly
    const wolfOut = (await byName.get("werewolf_open_lobby")!.execute({ presetId: "9p_standard" }, "c_wolf")) as {
      ok: boolean;
      presetId: string;
    };
    assert.equal(wolfOut.ok, true);
    assert.equal(werewolfLobbyOpened, 1);
    passedScenarios++;

    // 26. Pre-aborted signal fails fast with ERR_TOOL_ABORTED + toSpokenPlainText cleans markdown
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => byName.get("werewolf_open_lobby")!.execute({}, "c_abort", aborted.signal),
      (e: { code?: string }) => e.code === "ERR_TOOL_ABORTED",
    );
    assert.equal(toSpokenPlainText("### Done\n`code` [doc](https://x.test) OK!"), "Done code doc OK!");
    passedScenarios++;

    console.info(
      JSON.stringify({
        suite: "eval-voice-intent-behavior:scenarios",
        passedScenarios,
        expressionsApplied: expressionsApplied.length,
        homeWrites: mockHome.writes.length,
      }),
    );
    assert.equal(passedScenarios, 26);
  } finally {
    mockHome.runtime.close();
    await sched.cleanup();
  }
});

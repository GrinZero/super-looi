import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyPersonalMemoryMutations,
  readNumberedMemoryLines,
} from "../runtime/agent/memory.js";
import {
  VoiceContextLedger,
  buildVoiceAmbientContext,
  readPersonalMemoryExcerpt,
} from "../runtime/voice/context-brief.js";
import {
  VoiceTaskCoordinator,
  toSpokenPlainText,
} from "../runtime/voice/task-coordinator.js";
import { createSetLooiExpression } from "../runtime/voice/tools/expression.js";
import { createVoiceHomeTools, VoiceHomeReferences } from "../runtime/voice/tools/home.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import { VoiceMemoryObserver } from "../runtime/voice/memory-observer.js";
import { VoiceSocketPrewarmer } from "../runtime/voice/socket-prewarmer.js";
import { createOpenAiRealtimeProtocol } from "../runtime/voice/protocol.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";
import type { Vault } from "../runtime/vault.js";

test("VoiceContextLedger preserves multiple task receipts and updates same taskId in place", () => {
  const ledger = new VoiceContextLedger(4, 1_500);
  ledger.record("[Background Task Receipt (task_1, running)]\nRequest: 查机票\nOutcome: starting");
  ledger.record("[Background Task Receipt (task_2, completed)]\nRequest: 查天气\nOutcome: 北京晴 12度");
  ledger.record("[Background Task Receipt (task_1, completed)]\nRequest: 查机票\nOutcome: 明早九点国航 980 元");

  assert.equal(ledger.size(), 2);
  const rendered = ledger.render();
  assert.match(rendered, /task_2.*北京晴 12度/s);
  assert.match(rendered, /task_1, completed.*980 元/s);
  assert.doesNotMatch(rendered, /task_1, running/);
});

test("buildVoiceAmbientContext formats time, memory, tasks, schedules, and cached home overview", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-ambient-"));
  try {
    applyPersonalMemoryMutations(
      tmpDir,
      { add: ["晚上十点后不喝咖啡", "喜欢暖白光 3500K"] },
      { now: () => new Date("2026-12-06T20:15:00+08:00") },
    );

    const excerpt = readPersonalMemoryExcerpt(tmpDir);
    assert.match(excerpt, /晚上十点后不喝咖啡/);
    assert.match(excerpt, /喜欢暖白光 3500K/);
    assert.doesNotMatch(excerpt, /^---/);

    const brief = buildVoiceAmbientContext({
      now: new Date(2026, 11, 6, 20, 15),
      isQuietHours: false,
      bodyConnected: true,
      memoryBody: excerpt,
      tasks: [
        {
          taskId: "t1",
          prompt: "整理本周会议纪要",
          state: "running",
          latestSummary: "正在读取飞书文档",
        },
        {
          taskId: "t2",
          prompt: "查明天杭州天气",
          state: "queued",
          queuePosition: 1,
          latestSummary: "queued",
        },
      ],
      schedules: [{ title: "提醒吃维生素", when: "12-07 09:00" }],
      homeDevices: [
        { name: "落地灯", room: "客厅", simulation: false },
        { name: "台灯", room: "书房", simulation: false },
        { name: "演示灯", room: "客厅", simulation: true },
      ],
    });

    assert.match(brief, /\[Current Situational Context\]/);
    assert.match(brief, /2026-12-06 周日 20:15（晚上）/);
    assert.match(brief, /LOOI 底座已连接/);
    assert.match(brief, /晚上十点后不喝咖啡/);
    assert.match(brief, /\[进行中\] 整理本周会议纪要/);
    assert.match(brief, /\[排队中\] 查明天杭州天气/);
    assert.match(brief, /提醒吃维生素（12-07 09:00）/);
    assert.match(brief, /客厅：落地灯/);
    assert.doesNotMatch(brief, /演示灯/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("applyPersonalMemoryMutations performs exact line replace/remove without fuzzy collisions or date-only junk", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-exact-mem-"));
  const fixedNow = () => new Date("2026-12-06T12:00:00+08:00");
  try {
    const init = applyPersonalMemoryMutations(
      tmpDir,
      { add: ["喜欢喝美式咖啡", "咖啡机放在客厅吧台", "2026-12-06"] },
      { now: fixedNow },
    );
    // Date-only string is silently ignored; two valid facts saved in order.
    assert.equal(init.added.length, 2);
    assert.equal(init.totalEntries, 2);

    const numbered = readNumberedMemoryLines(tmpDir);
    assert.equal(numbered.length, 2);
    assert.match(numbered[0]!.line, /喜欢喝美式咖啡/);
    assert.match(numbered[1]!.line, /咖啡机放在客厅吧台/);

    // Replace line 1 in place without touching line 2 (which also contains "咖啡").
    const updated = applyPersonalMemoryMutations(
      tmpDir,
      { replace: [{ index: 1, fact: "喜欢喝冰拿铁（早上常喝）" }] },
      { now: fixedNow },
    );
    assert.equal(updated.replaced.length, 1);
    assert.equal(updated.totalEntries, 2);
    const afterReplace = readPersonalMemoryExcerpt(tmpDir);
    assert.match(afterReplace, /喜欢喝冰拿铁（早上常喝）/);
    assert.match(afterReplace, /咖啡机放在客厅吧台/);

    // Remove line 2 precisely by index -> line 1 stays intact.
    const afterDel = applyPersonalMemoryMutations(tmpDir, { remove: [2] }, { now: fixedNow });
    assert.equal(afterDel.removed.length, 1);
    assert.equal(afterDel.totalEntries, 1);
    assert.match(readPersonalMemoryExcerpt(tmpDir), /喜欢喝冰拿铁/);
    assert.doesNotMatch(readPersonalMemoryExcerpt(tmpDir), /客厅吧台/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("set_looi_expression exposes lightweight natural-language schema and resolves via JEV or small LLM", async () => {
  const appliedRequests: Array<{ expression: string; intent: string; durationMs: number }> = [];
  let jevCalls = 0;
  let llmCalls = 0;

  const tool = createSetLooiExpression({
    apply: (req) => {
      appliedRequests.push(req);
      return { applied: true, ...req };
    },
    resolver: {
      resolveWithDecision: async ({ mood, criteria }) => {
        jevCalls += 1;
        // Autonomous criteria must never expose system states like privacy_shield.
        assert.equal("privacy_shield" in criteria, false);
        if (mood.includes("眨眼")) return "wink";
        return undefined;
      },
      resolveWithSmallLlm: async ({ prompt }) => {
        llmCalls += 1;
        if (prompt.includes("恍然大悟")) return "aha_eureka";
        if (prompt.includes("隐私盾")) return "privacy_shield";
        return "happy_squint";
      },
    },
  });

  // Schema stays tiny: no 72-item enum bloating the realtime voice prompt.
  const schemaJson = JSON.stringify(tool.schema.parameters);
  assert.doesNotMatch(schemaJson, /privacy_shield/);
  assert.doesNotMatch(schemaJson, /happy_squint/);
  assert.deepEqual(tool.schema.parameters.required, ["mood"]);

  // 1. JEV resolves natural-language autonomous mood with default 2500ms.
  const viaJev = await tool.execute({ mood: "有点得意地眨眨眼", duration_ms: "None" });
  assert.equal(viaJev.applied, true);
  assert.equal(viaJev.expression, "wink");
  assert.equal(viaJev.intent, "autonomous");
  assert.equal(viaJev.durationMs, 2500);
  assert.equal(jevCalls, 1);
  assert.equal(llmCalls, 0);

  // 2. When JEV returns undefined, falls through to mandatory small/main LLM resolver.
  const viaLlm = await tool.execute({ mood: "恍然大悟" });
  assert.equal(viaLlm.applied, true);
  assert.equal(viaLlm.expression, "aha_eureka");
  assert.equal(llmCalls, 1);

  // 3. Direct canonical ID still blocks system-state spoofing in autonomous mode, allows in explicit mode.
  const blockedAuto = await tool.execute({ mood: "privacy_shield", explicit: false });
  assert.equal(blockedAuto.applied, false);
  assert.equal(blockedAuto.reason, "expression_requires_explicit_intent");

  const okExplicit = await tool.execute({
    mood: "privacy_shield",
    explicit: true,
    duration_ms: 8000,
  });
  assert.equal(okExplicit.applied, true);
  assert.equal(okExplicit.expression, "privacy_shield");
  assert.equal(okExplicit.durationMs, 8000);
  assert.equal(appliedRequests.length, 3);
});

test("control_home_device strips placeholder None/null optional fields but rejects real invalid strings", async () => {
  const calls: Array<{ target: unknown; operation: unknown }> = [];
  const home = {
    async list(query?: string, offset?: number) {
      return { connectionId: "conn_1", query, offset, devices: [] };
    },
    async control() {
      return { connectionId: "conn_1", receipt: { status: "verified" } };
    },
    async controlByName(target: { name: string; room?: string }, operation: unknown) {
      calls.push({ target, operation });
      return { connectionId: "conn_1", receipt: { status: "verified" } };
    },
  };
  const refs = new VoiceHomeReferences();
  const [listTool, controlTool] = createVoiceHomeTools(home, "sess_1", refs);

  await controlTool.execute(
    {
      target: { name: "书房台灯", room: "None", ref: "None" },
      service: "turn_on",
      brightness: "180",
      color_temp_kelvin: "None",
    },
    "call_1",
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.target, { name: "书房台灯" });
  assert.deepEqual(calls[0]!.operation, {
    service: "turn_on",
    service_data: { brightness: 180 },
  });

  const listed = (await listTool.execute({ query: "None", offset: "" }, "call_2")) as {
    query?: string;
    offset?: number;
  };
  assert.equal(listed.query, undefined);
  assert.equal(listed.offset, undefined);

  await assert.rejects(
    () =>
      controlTool.execute(
        {
          target: { name: "书房台灯" },
          service: "turn_on",
          color_temp_kelvin: "warm_cozy",
        },
        "call_3",
      ),
    (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "INVALID_ARGUMENT"),
  );
});

test("VoiceTaskCoordinator queues follow-up tasks, supports steering & cancelling queued work, and reports failure reason", async () => {
  const started: Array<{ prompt: string; resolve: (v: { answer: string; taskId?: string }) => void; reject: (e: Error) => void }> = [];
  const notices: string[] = [];
  const coordinator = new VoiceTaskCoordinator({
    maxConcurrentTasks: 1,
    maxQueuedTasks: 2,
    runTask: (prompt) =>
      new Promise((resolve, reject) => {
        started.push({ prompt, resolve, reject });
      }),
    cancelRunningTask: async () => true,
    onNotice: (notice) => notices.push(notice.spokenText),
  });

  const subA = await coordinator.submit("查北京到上海高铁");
  assert.equal(subA.status, "running_in_background");
  const subB = await coordinator.submit("整理购物清单");
  assert.equal(subB.status, "queued");
  if (subB.status === "queued") assert.equal(subB.position, 1);
  const subC = await coordinator.submit("发邮件给张三");
  assert.equal(subC.status, "queued");
  if (subC.status === "queued") assert.equal(subC.position, 2);
  const subD = await coordinator.submit("超出容量的任务");
  assert.equal(subD.status, "busy");

  if (subB.status === "queued") {
    const steerRes = await coordinator.sendMessage("加上燕麦奶", "steer", subB.taskId);
    assert.equal(steerRes.status, "handled");
  }
  if (subC.status === "queued") {
    const cancelC = await coordinator.cancel(subC.taskId);
    assert.equal(cancelC.cancelled, true);
  }

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(started.length, 1);
  assert.equal(started[0]!.prompt, "查北京到上海高铁");

  started[0]!.reject(new Error("railway_api 503 service unavailable"));
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /没能做完/);
  assert.match(notices[0]!, /railway api 503/);

  assert.equal(started.length, 2);
  assert.match(started[1]!.prompt, /整理购物清单/);
  assert.match(started[1]!.prompt, /加上燕麦奶/);

  started[1]!.resolve({ answer: "已整理完购物清单，包含燕麦奶和水果。" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(notices.length, 2);
  assert.match(notices[1]!, /燕麦奶/);
  assert.equal(coordinator.recentTasks().length, 3);
});

test("toSpokenPlainText strips markdown tables, images, URLs, and code fences cleanly", () => {
  const spoken = toSpokenPlainText(
    "### 总结\n| 项目 | 状态 |\n| --- | --- |\n| API | 正常 |\n详情见 [文档](https://example.com/a) 和 https://foo.bar/baz\n```ts\nconst x = 1;\n```",
  );
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.doesNotMatch(spoken, /```/);
  assert.doesNotMatch(spoken, /---/);
  assert.match(spoken, /总结/);
  assert.match(spoken, /正常/);
});

test("VoiceRuntime injects ambient context, merges multi-task context ledger, omits remember_personal_memory, and fires onUserSpeechStarted", async () => {
  const memoryStore = new Map<string, string>();
  const vault: Vault = {
    get: (k) => memoryStore.get(k) ?? "",
    set: (k, v) => { memoryStore.set(k, v); },
    remove: (k) => { memoryStore.delete(k); },
  };
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => false,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "conversation",
      wakeWord: "",
      kwsReady: false,
    }),
  };

  const incoming: Array<string | null> = [];
  let waitResolver: (() => void) | undefined;
  const writes: string[] = [];
  const pushServer = (obj: Record<string, unknown>) => {
    incoming.push(JSON.stringify(obj));
    waitResolver?.();
    waitResolver = undefined;
  };
  let closed = false;
  const socket: VoiceSocket = {
    async read() {
      while (incoming.length === 0 && !closed) {
        await new Promise<void>((r) => { waitResolver = r; });
      }
      return incoming.shift() ?? null;
    },
    async write(v) {
      writes.push(typeof v === "string" ? v : Buffer.from(v).toString("utf8"));
    },
    async close() {
      closed = true;
      waitResolver?.();
    },
  };

  const speechStarts: Array<{ interruptedSpeaking: boolean }> = [];
  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => socket,
    onState: () => {},
    ambientContext: () => "[Current Situational Context]\n当前时间：2026-12-06 周日 20:30（晚上）；用户喜欢拿铁",
    setExpression: (req) => ({ applied: true, ...req }),
    onUserSpeechStarted: (info) => speechStarts.push(info),
  });
  vault.set("model", JSON.stringify({ credentials: { openai: { type: "api_key", key: "test-openai-key" } } }));
  voice.refreshCredentials();

  voice.setContextNote("[Background Task Receipt (t1, completed)]\nRequest: A\nOutcome: 完成A");
  voice.setContextNote("[Background Task Receipt (t2, completed)]\nRequest: B\nOutcome: 完成B");

  try {
    await voice.start();
    await new Promise((r) => setTimeout(r, 20));
    pushServer({ type: "session.created" });
    pushServer({ type: "session.updated", session: { id: "s1" } });
    await new Promise((r) => setTimeout(r, 25));

    const sessionUpdateFrame = writes.find((w) => w.includes("session.update"));
    assert.ok(sessionUpdateFrame, "session.update frame should be written");
    assert.match(sessionUpdateFrame, /用户喜欢拿铁/);
    assert.match(sessionUpdateFrame, /完成A/);
    assert.match(sessionUpdateFrame, /完成B/);
    assert.match(sessionUpdateFrame, /set_looi_expression/);
    assert.doesNotMatch(sessionUpdateFrame, /remember_personal_memory/);

    pushServer({ type: "input_audio_buffer.speech_started" });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(speechStarts[0], { interruptedSpeaking: false });

    pushServer({ type: "response.output_audio.delta", response_id: "r1", delta: Buffer.alloc(640).toString("base64") });
    await new Promise((r) => setTimeout(r, 20));
    pushServer({ type: "input_audio_buffer.speech_started" });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(speechStarts[1], { interruptedSpeaking: true });
  } finally {
    voice.close();
  }
});

test("Regression: cancel race never strands queue and cancelAll stops queued work", async () => {
  let externalBusy = false;
  const runs: Array<{ prompt: string; reject: (e: Error) => void; resolve: (v: { answer: string }) => void }> = [];
  const receipts: string[] = [];
  const coordinator = new VoiceTaskCoordinator({
    maxConcurrentTasks: 1,
    maxQueuedTasks: 2,
    isExternalBusy: () => externalBusy,
    runTask: (prompt) => {
      externalBusy = true;
      return new Promise<{ answer: string }>((resolve, reject) => {
        runs.push({ prompt, resolve, reject });
      }).finally(() => {
        externalBusy = false;
      });
    },
    cancelRunningTask: async () => true,
    onContextNote: (note) => receipts.push(note),
  });

  await coordinator.submit("任务A");
  await coordinator.submit("任务B");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runs.length, 1);

  const cancelRes = await coordinator.cancel();
  assert.equal(cancelRes.cancelled, true);
  runs[0]!.reject(new Error("aborted"));
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.prompt, "任务B");

  runs[1]!.reject(Object.assign(new Error("upstream refused"), { stage: "miot.write", code: "miot_http_503" }));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(receipts.some((r) => r.includes("stage=miot.write") && r.includes("code=miot_http_503")));

  await coordinator.submit("任务C");
  await coordinator.submit("任务D");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runs.length, 3);
  await coordinator.cancelAll();
  runs[2]!.reject(new Error("stopped"));
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(runs.length, 3);
});

test("Regression: pendingNotices do not duplicate ledger entries or leak across conversationId switches", async () => {
  const store = new Map<string, string>();
  const vault: Vault = {
    get: (k) => store.get(k) ?? "",
    set: (k, v) => { store.set(k, v); },
    remove: (k) => { store.delete(k); },
  };
  vault.set("model", JSON.stringify({ credentials: { openai: { type: "api_key", key: "k" } } }));
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => false,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "conversation",
      wakeWord: "",
      kwsReady: false,
    }),
  };

  let convId = "conv_1";
  const allWrites: string[] = [];
  const createSocket = () => {
    const incoming: Array<string | null> = [];
    let wake: (() => void) | undefined;
    let closed = false;
    const sock: VoiceSocket = {
      async read() {
        while (incoming.length === 0 && !closed) {
          await new Promise<void>((r) => { wake = r; });
        }
        return incoming.shift() ?? null;
      },
      async write(v) {
        allWrites.push(typeof v === "string" ? v : Buffer.from(v).toString("utf8"));
      },
      async close() {
        closed = true;
        wake?.();
      },
    };
    return {
      sock,
      push: (obj: Record<string, unknown>) => {
        incoming.push(JSON.stringify(obj));
        wake?.();
        wake = undefined;
      },
    };
  };

  const sockets: Array<ReturnType<typeof createSocket>> = [];
  const settledReasons: string[] = [];
  const voice = new VoiceRuntime({
    vault,
    audio,
    conversationId: () => convId,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = createSocket();
      sockets.push(s);
      return s.sock;
    },
    onState: () => {},
  });
  voice.refreshCredentials();

  try {
    voice.enqueueNotice({
      id: "n1",
      spokenText: "完成一",
      contextNote: "[Background Task Receipt (t1, completed)]\nRequest: 一\nOutcome: 结果一",
    });
    voice.enqueueNotice({
      id: "n2",
      spokenText: "完成二",
      contextNote: "[Background Task Receipt (t2, completed)]\nRequest: 二\nOutcome: 结果二",
    });

    await voice.start();
    sockets[0]!.push({ type: "session.created" });
    sockets[0]!.push({ type: "session.updated", session: { id: "s1" } });
    await new Promise((r) => setTimeout(r, 25));

    const latestUpdate = [...allWrites].reverse().find((w) => w.includes("session.update")) ?? "";
    const countT1 = (latestUpdate.match(/结果一/g) ?? []).length;
    const countT2 = (latestUpdate.match(/结果二/g) ?? []).length;
    assert.equal(countT1, 1, "t1 receipt should appear exactly once");
    assert.equal(countT2, 1, "t2 receipt should appear exactly once");

    voice.endSession();
    voice.enqueueNotice({
      id: "stale_n",
      spokenText: "旧会话通知",
      contextNote: "[Background Task Receipt (t_old, completed)]\nRequest: 旧\nOutcome: 旧结果",
      onResult: (r) => settledReasons.push(r.interruptedReason ?? ""),
    });
    convId = "conv_2";
    allWrites.length = 0;
    await voice.start();
    sockets[1]!.push({ type: "session.created" });
    sockets[1]!.push({ type: "session.updated", session: { id: "s2" } });
    await new Promise((r) => setTimeout(r, 25));

    assert.ok(settledReasons.includes("conversation_changed"));
    const conv2Update = allWrites.find((w) => w.includes("session.update")) ?? "";
    assert.doesNotMatch(conv2Update, /旧结果/);
  } finally {
    voice.close();
  }
});

test("VoiceMemoryObserver uses exact numbered add/replace/remove without burdening main voice model", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-sidecar-mem-"));
  try {
    applyPersonalMemoryMutations(
      tmpDir,
      { add: ["目前住在上海", "家里有台咖啡机"] },
      { now: () => new Date("2026-12-01T10:00:00+08:00") },
    );

    let llmCalls = 0;
    let updates = 0;
    const errors: Array<{ stage: string; code?: string; reason: string }> = [];
    const observer = new VoiceMemoryObserver({
      stateDirectory: tmpDir,
      debounceMs: 15,
      now: () => new Date("2026-12-06T20:00:00+08:00"),
      completeSmallLlm: async ({ prompt }) => {
        llmCalls += 1;
        const convo = prompt.split("新增语音对话：")[1] ?? prompt;
        if (convo.includes("猫叫布丁")) {
          return JSON.stringify({ add: ["家里有一只猫叫布丁"], replace: [], remove: [] });
        }
        if (convo.includes("搬到杭州")) {
          assert.match(prompt, /\[1\] 2026-12-01 目前住在上海/);
          return '```json\n{"add":["平时喝拿铁"],"replace":[{"index":1,"fact":"现居杭州"}],"remove":[]}\n```';
        }
        return "not json";
      },
      onMemoryUpdated: () => {
        updates += 1;
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    observer.observe("conv_1", [
      { role: "user", content: "嗯" },
      { role: "assistant", content: "在呢。" },
    ]);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(llmCalls, 0);

    observer.observe("conv_1", [
      { role: "user", content: "嗯" },
      { role: "assistant", content: "在呢。" },
      { role: "user", content: "对了，我上个月已经搬到杭州了，平时改喝拿铁" },
      { role: "assistant", content: "记在心里了，杭州挺舒服的。" },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(llmCalls, 1);
    assert.equal(updates, 1);
    const excerpt1 = readPersonalMemoryExcerpt(tmpDir);
    assert.doesNotMatch(excerpt1, /上海/);
    assert.match(excerpt1, /现居杭州/);
    assert.match(excerpt1, /平时喝拿铁/);
    assert.match(excerpt1, /家里有台咖啡机/);

    observer.observe("conv_1", [
      { role: "user", content: "嗯" },
      { role: "assistant", content: "在呢。" },
      { role: "user", content: "对了，我上个月已经搬到杭州了，平时改喝拿铁" },
      { role: "assistant", content: "记在心里了，杭州挺舒服的。" },
      { role: "user", content: "我家还有一只猫叫布丁" },
    ]);
    observer.observe("conv_2", [
      { role: "user", content: "今天讲个笑话吧" },
      { role: "assistant", content: "好呀" },
    ]);
    await observer.flush();
    assert.match(readPersonalMemoryExcerpt(tmpDir), /猫叫布丁/);
    assert.ok(errors.some((e) => e.stage === "voice.memory.sidecar.parse"));

    observer.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cold-start wake pre-capture buffers audio during handshake and catches up without dropping frames", async () => {
  const store = new Map<string, string>();
  const vault: Vault = {
    get: (k) => store.get(k) ?? "",
    set: (k, v) => { store.set(k, v); },
    remove: (k) => { store.delete(k); },
  };
  vault.set("model", JSON.stringify({ credentials: { openai: { type: "api_key", key: "k" } } }));

  const captureModes: string[] = [];
  const pendingPackets: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  let prewarmCalls = 0;
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => true,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: (mode) => {
      captureModes.push(mode);
      if (mode === "conversation") {
        for (let i = 1; i <= 8; i += 1) {
          const frame = new Uint8Array(640);
          frame[0] = i;
          pendingPackets.push({ pcm: frame, timestampMs: i * 20, sampleRate: 16000 });
        }
      }
    },
    playReadyCue: () => {},
    prewarmLocalAsr: () => {
      prewarmCalls += 1;
    },
    drainCapture: () => pendingPackets.splice(0),
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: captureModes[captureModes.length - 1] ?? "kws",
      wakeWord: "",
      kwsReady: true,
    }),
  };

  const incoming: Array<string | null> = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const uploadedAudioFirstBytes: number[] = [];
  const socket: VoiceSocket = {
    async read() {
      while (incoming.length === 0 && !closed) {
        await new Promise<void>((r) => { wake = r; });
      }
      return incoming.shift() ?? null;
    },
    async write(v) {
      if (typeof v !== "string") return;
      const parsed = JSON.parse(v) as { type?: string; audio?: string };
      if (parsed.type === "input_audio_buffer.append" && parsed.audio) {
        const buf = Buffer.from(parsed.audio, "base64");
        if (buf[0] && buf[0] > 0) uploadedAudioFirstBytes.push(buf[0]);
      }
    },
    async close() {
      closed = true;
      wake?.();
    },
  };

  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => socket,
    onState: () => {},
  });
  voice.refreshCredentials();

  try {
    await voice.start({ fromWakeWord: true });
    assert.deepEqual(captureModes, ["conversation"]);
    await new Promise((r) => setTimeout(r, 35));

    incoming.push(JSON.stringify({ type: "session.created" }));
    incoming.push(JSON.stringify({ type: "session.updated", session: { id: "s_wake" } }));
    wake?.();
    wake = undefined;
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(captureModes, ["conversation"]);
    assert.deepEqual(uploadedAudioFirstBytes.slice(0, 8), [1, 2, 3, 4, 5, 6, 7, 8]);

    voice.selectProvider("cascaded");
    assert.ok(prewarmCalls >= 1, "selecting cascaded local ASR should prewarm native model");
  } finally {
    voice.close();
  }
});

test("Regression: VoiceMemoryObserver survives 80-msg sliding window, late async user transcription, and in-flight switch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-sidecar-window-"));
  try {
    let calls = 0;
    let releaseFirstCall: (() => void) | undefined;
    const observer = new VoiceMemoryObserver({
      stateDirectory: tmpDir,
      debounceMs: 5,
      now: () => new Date("2026-12-06T21:00:00+08:00"),
      completeSmallLlm: async ({ prompt }) => {
        calls += 1;
        const convo = prompt.split("新增语音对话：")[1] ?? prompt;
        if (convo.includes("不吃香菜")) {
          await new Promise<void>((r) => { releaseFirstCall = r; });
          return JSON.stringify({ add: ["不吃香菜"], replace: [], remove: [] });
        }
        if (convo.includes("周五打网球")) {
          return JSON.stringify({ add: ["习惯每周五打网球"], replace: [], remove: [] });
        }
        if (convo.includes("过敏花生")) {
          return JSON.stringify({ add: ["花生过敏"], replace: [], remove: [] });
        }
        return JSON.stringify({ add: [], replace: [], remove: [] });
      },
    });

    const eighty: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 0; i < 40; i += 1) {
      eighty.push({ role: "user", content: `普通闲聊第 ${i} 句` });
      eighty.push({ role: "assistant", content: `收到第 ${i} 句` });
    }
    observer.observe("conv_window", eighty);
    await observer.flush();

    const slid = [
      ...eighty.slice(2),
      { role: "user" as const, content: "我习惯每周五打网球" },
      { role: "assistant" as const, content: "很健康的习惯。" },
    ];
    assert.equal(slid.length, 80);
    observer.observe("conv_window", slid);
    await observer.flush();
    assert.match(readPersonalMemoryExcerpt(tmpDir), /每周五打网球/);

    const withLateUser = [
      ...slid.slice(0, -1),
      { role: "user" as const, content: "顺便说下我对过敏花生很严重" },
      slid[slid.length - 1]!,
    ];
    observer.observe("conv_window", withLateUser);
    await observer.flush();
    assert.match(readPersonalMemoryExcerpt(tmpDir), /花生过敏/);

    const callsBeforeSwitch = calls;
    observer.observe("conv_a", [
      { role: "user", content: "我完全不吃香菜" },
      { role: "assistant", content: "记下了。" },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(releaseFirstCall, "first in-flight call should have started");
    observer.observe("conv_b", [
      { role: "user", content: "嗯" },
      { role: "assistant", content: "好" },
    ]);
    releaseFirstCall!();
    await observer.flush();
    assert.equal(calls, callsBeforeSwitch + 1, "in-flight batch must not be extracted twice");
    assert.match(readPersonalMemoryExcerpt(tmpDir), /不吃香菜/);

    observer.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Regression: local ASR prewarm configures senseVoiceDir first and connecting mute clears pre-captured audio", async () => {
  const store = new Map<string, string>();
  const vault: Vault = {
    get: (k) => store.get(k) ?? "",
    set: (k, v) => { store.set(k, v); },
    remove: (k) => { store.delete(k); },
  };
  vault.set("model", JSON.stringify({ credentials: { openai: { type: "api_key", key: "k" } } }));

  const events: string[] = [];
  const pendingPackets: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  let mutedState = false;
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => true,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: (m) => {
      mutedState = m;
      events.push(`mute:${m}`);
    },
    setCaptureMode: (mode) => {
      events.push(`mode:${mode}`);
      if (mode === "conversation") {
        const frame = new Uint8Array(640);
        frame[0] = 42;
        pendingPackets.push({ pcm: frame, timestampMs: 20, sampleRate: 16000 });
      }
    },
    setCascadedConfig: (json) => {
      const cfg = JSON.parse(json) as { senseVoiceDir?: string };
      events.push(`cfg:${cfg.senseVoiceDir ?? ""}`);
    },
    prewarmLocalAsr: () => {
      events.push("prewarm");
    },
    releaseCascadedModelMemory: async () => { events.push("release"); },
    playReadyCue: () => {},
    drainCapture: () => pendingPackets.splice(0),
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "kws",
      wakeWord: "",
      kwsReady: true,
    }),
  };

  const incoming: Array<string | null> = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const uploadedNonZero: number[] = [];
  const socket: VoiceSocket = {
    async read() {
      while (incoming.length === 0 && !closed) {
        await new Promise<void>((r) => { wake = r; });
      }
      return incoming.shift() ?? null;
    },
    async write(v) {
      if (typeof v !== "string") return;
      const parsed = JSON.parse(v) as { type?: string; audio?: string };
      if (parsed.type === "input_audio_buffer.append" && parsed.audio) {
        const buf = Buffer.from(parsed.audio, "base64");
        if (buf[0]) uploadedNonZero.push(buf[0]);
      }
    },
    async close() {
      closed = true;
      wake?.();
    },
  };

  const voice = new VoiceRuntime({
    vault,
    audio,
    cascadedModelsDir: "/home/voice-models",
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => socket,
    onState: () => {},
  });
  voice.refreshCredentials();

  try {
    await voice.start({ fromWakeWord: true });
    await new Promise((r) => setTimeout(r, 30));
    voice.mute(true);
    assert.equal(mutedState, true);
    assert.equal(voice.snapshot().muted, true);

    incoming.push(JSON.stringify({ type: "session.created" }));
    incoming.push(JSON.stringify({ type: "session.updated", session: { id: "s_mute" } }));
    wake?.();
    wake = undefined;
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(uploadedNonZero, [], "pre-captured audio before connecting mute must not be uploaded");

    events.length = 0;
    voice.selectProvider("cascaded");
    const cfgIdx = events.indexOf("cfg:/home/voice-models/sensevoice");
    const prewarmIdx = events.indexOf("prewarm");
    assert.ok(cfgIdx >= 0, "senseVoiceDir must be pushed before prewarm");
    assert.ok(prewarmIdx > cfgIdx, "prewarmLocalAsr must run after setCascadedConfig");

    const phase = voice.snapshot().phase;
    events.length = 0;
    await voice.releaseCascadedModelMemory();
    voice.prewarm();
    assert.deepEqual(events, ["release"], "idle prewarm must stay paused after release");
    assert.equal(voice.snapshot().phase, phase, "release must preserve the wake state");
  } finally {
    voice.close();
  }
});

test("VoiceTaskCoordinator runs up to maxConcurrentTasks in parallel, queues overflow, and isolates per-task cancel/steer", async () => {
  const notices: Array<{ taskId?: string; spokenText: string; contextNote?: string }> = [];
  const startedPrompts: string[] = [];
  const cancelledIds: Array<string | undefined> = [];
  const steered: Array<{ taskId: string; message: string; behavior: "steer" | "followUp" }> = [];
  const resolvers = new Map<
    string,
    { resolve: (value: { answer: string; taskId?: string }) => void; reject: (error: unknown) => void }
  >();
  let seq = 0;

  const coordinator = new VoiceTaskCoordinator({
    maxConcurrentTasks: 3,
    maxQueuedTasks: 2,
    defaultLanguage: () => "zh-CN",
    runTask: async (prompt, hooks) => {
      startedPrompts.push(prompt);
      const taskId = `rt_${++seq}`;
      hooks.onStep({ step: 1, phase: "thinking", summary: `正在执行 ${prompt}`, taskId });
      return new Promise((resolve, reject) => {
        resolvers.set(taskId, { resolve, reject });
      });
    },
    cancelRunningTask: async (taskId) => {
      cancelledIds.push(taskId);
      if (taskId) {
        resolvers.get(taskId)?.reject(new Error("cancelled"));
        resolvers.delete(taskId);
      }
      return true;
    },
    sendRunningTaskMessage: async (taskId, message, behavior) => {
      steered.push({ taskId, message, behavior });
      return "queued";
    },
    onNotice: (notice) => {
      notices.push({ taskId: notice.taskId, spokenText: notice.spokenText, contextNote: notice.contextNote });
    },
  });

  const subA = await coordinator.submit("整理整周会议纪要");
  const subB = await coordinator.submit("查明天北京天气");
  const subC = await coordinator.submit("同步邮箱未读");
  const subD = await coordinator.submit("查深圳航班");

  assert.equal(subA.status, "running_in_background");
  assert.equal(subB.status, "running_in_background");
  assert.equal(subC.status, "running_in_background");
  assert.equal(subD.status, "queued");
  assert.equal(subD.position, 1);

  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(startedPrompts, ["整理整周会议纪要", "查明天北京天气", "同步邮箱未读"]);

  const rtA = coordinator.inspect(subA.taskId)!.taskId;
  const rtB = coordinator.inspect(subB.taskId)!.taskId;
  const rtC = coordinator.inspect(subC.taskId)!.taskId;

  // Short task B completes first while A and C are still running, immediately promoting queued D.
  resolvers.get(rtB)!.resolve({ answer: "明天北京晴 15 度", taskId: rtB });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(notices.some((n) => n.taskId === rtB && n.spokenText.includes("15 度")));
  assert.deepEqual(startedPrompts, ["整理整周会议纪要", "查明天北京天气", "同步邮箱未读", "查深圳航班"]);

  // Steer specific running task C without affecting A or D.
  const steerRes = await coordinator.sendMessage("只看最近24小时", "steer", subC.taskId);
  assert.equal(steerRes.taskId, rtC);
  assert.deepEqual(steered, [{ taskId: rtC, message: "只看最近24小时", behavior: "steer" }]);

  // Cancel ONLY task A; task C and promoted task D keep running and finish cleanly.
  const cancelRes = await coordinator.cancel(subA.taskId);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.taskId, rtA);
  assert.deepEqual(cancelledIds, [rtA]);
  assert.equal(coordinator.inspect(subA.taskId)?.state, "cancelled");
  assert.equal(coordinator.inspect(subC.taskId)?.state, "running");

  resolvers.get(rtC)!.resolve({ answer: "有 2 封未读邮件", taskId: rtC });
  const rtD = coordinator.inspect(subD.taskId)!.taskId;
  resolvers.get(rtD)!.resolve({ answer: "明早 9 点有直飞", taskId: rtD });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(coordinator.hasActiveTask, false);
  assert.ok(notices.some((n) => n.taskId === rtC && n.spokenText.includes("2 封未读邮件")));
  assert.ok(notices.some((n) => n.taskId === rtD && n.spokenText.includes("直飞")));
});

test("VoiceSocketPrewarmer pre-connects naked WS with zero frames, expires on TTL, shares in-flight promise, and recovers stale socket once", async () => {
  type MockSocket = VoiceSocket & { writes: unknown[]; closed: boolean };
  const createdSockets: MockSocket[] = [];
  const makeSocket = (options?: { failFirstWrite?: boolean }): MockSocket => {
    let failedOnce = false;
    const incoming: Array<string | null> = [];
    let wake: (() => void) | undefined;
    const sock: MockSocket = {
      writes: [],
      closed: false,
      async read() {
        while (incoming.length === 0 && !sock.closed) {
          await new Promise<void>((r) => { wake = r; });
        }
        return incoming.shift() ?? null;
      },
      async write(v) {
        sock.writes.push(v);
        if (options?.failFirstWrite && !failedOnce) {
          failedOnce = true;
          throw new Error("ECONNRESET: idle peer closed");
        }
        if (typeof v === "string" && v.includes("session.update")) {
          incoming.push(JSON.stringify({ type: "session.created" }));
          incoming.push(JSON.stringify({ type: "session.updated", session: { id: "s_prewarm" } }));
          wake?.();
        }
      },
      async close() {
        sock.closed = true;
        wake?.();
      },
    };
    createdSockets.push(sock);
    return sock;
  };

  // 1) Unit behavior: zero frames written during prewarm, TTL auto-close, in-flight promise sharing.
  let releaseDelayedConnect!: (s: VoiceSocket) => void;
  let connectCount = 0;
  const prewarmer = new VoiceSocketPrewarmer({
    ttlMs: 1_000,
    now: () => fakeNow,
    connect: async () => {
      connectCount += 1;
      if (connectCount === 2) {
        return new Promise<VoiceSocket>((resolve) => {
          releaseDelayedConnect = resolve;
        });
      }
      return makeSocket();
    },
  });
  let fakeNow = 10_000;
  prewarmer.prewarm({ url: "wss://rt.example", headers: { Authorization: "Bearer k1" } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(connectCount, 1);
  assert.equal(createdSockets[0]!.writes.length, 0, "prewarm must send zero frames (zero cloud billing)");
  assert.equal(prewarmer.hasReadySocket, true);

  // Expire TTL -> socket auto-closes and take() misses.
  fakeNow += 2_000;
  assert.equal(prewarmer.hasReadySocket, false);
  assert.equal(createdSockets[0]!.closed, true);
  assert.equal(await prewarmer.take("wss://rt.example", { Authorization: "Bearer k1" }), undefined);

  // In-flight promise sharing: take() awaits the ongoing connect rather than opening a duplicate socket.
  prewarmer.prewarm({ url: "wss://rt.example", headers: { Authorization: "Bearer k1" } });
  const pendingTake = prewarmer.take("wss://rt.example", { Authorization: "Bearer k1" });
  const sharedSock = makeSocket();
  releaseDelayedConnect(sharedSock);
  const taken = await pendingTake;
  assert.equal(taken, sharedSock);
  assert.equal(connectCount, 2);
  prewarmer.close();

  // 2) End-to-end VoiceRuntime.prewarm() hit + stale-socket single reconnect + stop() invalidation.
  const store = new Map<string, string>();
  const vault: Vault = {
    get: (k) => store.get(k) ?? "",
    set: (k, v) => { store.set(k, v); },
    remove: (k) => { store.delete(k); },
  };
  vault.set("model", JSON.stringify({ credentials: { openai: { type: "api_key", key: "k" } } }));

  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => true,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "conversation",
      wakeWord: "",
      kwsReady: true,
    }),
  };

  let runtimeConnects = 0;
  const runtimeSockets: MockSocket[] = [];
  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      runtimeConnects += 1;
      // Second prewarmed socket simulates an idle peer disconnect on first handshake write.
      const sock = makeSocket({ failFirstWrite: runtimeConnects === 2 });
      runtimeSockets.push(sock);
      return sock;
    },
    onState: () => {},
  });
  voice.refreshCredentials();

  try {
    // Prewarm from idle -> start() consumes the prewarmed socket with zero extra connect() calls.
    voice.prewarm();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runtimeConnects, 1);
    assert.equal(runtimeSockets[0]!.writes.length, 0);

    await voice.start();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(runtimeConnects, 1, "start() must reuse the prewarmed naked socket");
    assert.equal(voice.snapshot().phase, "listening");
    voice.stop();

    // Stale prewarmed socket fails first handshake write -> transparently reconnects once cleanly.
    voice.prewarm();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runtimeConnects, 2);
    assert.equal(runtimeSockets[1]!.writes.length, 0);

    await voice.start();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(runtimeConnects, 3, "stale prewarmed socket should trigger exactly one fresh reconnect");
    assert.equal(runtimeSockets[1]!.closed, true);
    assert.equal(voice.snapshot().phase, "listening");
    voice.stop();

    // Invalidation via stop() closes unused prewarmed socket.
    voice.prewarm();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runtimeConnects, 4);
    voice.stop();
    assert.equal(runtimeSockets[3]!.closed, true);

    // Invalidation via refreshCredentials() and stopStandby() while idle closes prewarmed sockets.
    voice.prewarm();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runtimeConnects, 5);
    voice.refreshCredentials(false, "openai");
    assert.equal(runtimeSockets[4]!.closed, true);

    voice.prewarm();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runtimeConnects, 6);
    voice.stopStandby();
    assert.equal(runtimeSockets[5]!.closed, true);
  } finally {
    voice.close();
  }
});

test("Regression: cancelling a parallel voice task before runtimeTaskId arrives never calls global cancel(undefined) and onTasksChanged runs post-settlement", async () => {
  const cancelArgs: Array<string | undefined> = [];
  const changedStates: Array<Array<{ id: string; state: string }>> = [];
  const started: Record<string, { onStep: (e: { step: number; phase: string; summary: string; taskId?: string }) => void; resolve: (r: { answer: string; taskId?: string }) => void }> = {};

  const coordinator = new VoiceTaskCoordinator({
    maxConcurrentTasks: 3,
    maxQueuedTasks: 2,
    runTask: async (prompt, hooks) => {
      if (prompt === "task_A") {
        hooks.onStep({ step: 1, phase: "thinking", summary: "running A", taskId: "rt_A" });
      }
      return new Promise((resolve) => {
        started[prompt] = { onStep: hooks.onStep, resolve };
      });
    },
    cancelRunningTask: async (taskId) => {
      cancelArgs.push(taskId);
      return true;
    },
    onTasksChanged: () => {
      changedStates.push(
        coordinator.recentTasks().map((t) => ({ id: t.taskId, state: t.state })),
      );
    },
  });

  const subA = await coordinator.submit("task_A");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(coordinator.inspect(subA.taskId)?.state, "running");

  // 1) Cancel task_B BEFORE pendingStartTimer fires -> local cancel only, never calls cancelRunningTask(undefined).
  const subB = await coordinator.submit("task_B_before_timer");
  const cancelB = await coordinator.cancel(subB.taskId);
  assert.equal(cancelB.cancelled, true);
  assert.deepEqual(cancelArgs, [], "cancelling before pendingStartTimer must not call host cancelRunningTask");
  assert.equal(coordinator.inspect(subA.taskId)?.state, "running");

  // 2) Cancel task_C AFTER runEntered but BEFORE runtimeTaskId is emitted -> never calls cancelRunningTask(undefined);
  // once late onStep delivers rt_C, cancels specifically rt_C without disturbing task_A.
  const subC = await coordinator.submit("task_C_no_id_yet");
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(started["task_C_no_id_yet"]);
  const cancelC = await coordinator.cancel(subC.taskId);
  assert.equal(cancelC.cancelled, true);
  assert.deepEqual(cancelArgs, [], "parallel cancel before runtimeTaskId must not call cancelRunningTask(undefined)");
  started["task_C_no_id_yet"]!.onStep({ step: 1, phase: "thinking", summary: "late start", taskId: "rt_C" });
  assert.deepEqual(cancelArgs, ["rt_C"], "late runtimeTaskId must dispatch targeted cancel for rt_C only");
  assert.equal(coordinator.inspect(subA.taskId)?.state, "running");

  // 3) Finishing task_A triggers onTasksChanged AFTER task_A transitions to completed.
  changedStates.length = 0;
  started["task_A"]!.resolve({ answer: "done A", taskId: "rt_A" });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(changedStates.length >= 1);
  assert.equal(
    changedStates[changedStates.length - 1]!.find((t) => t.id === "rt_A")?.state,
    "completed",
  );
});

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { buildAgentTurnSystemAddendum, VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE } from "@super-looi/runtime/agent";
import { createMossLiveProtocol, createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { HomeRuntime } from "../runtime/home.js";
import { LiveVoiceSession } from "../runtime/voice/live-session.js";
import {
  DEFAULT_VOICE_MAX_CONCURRENT_TASKS,
  DEFAULT_VOICE_MAX_QUEUED_TASKS,
  VoiceRuntime,
  VoiceTaskCoordinator,
  forwardVoiceTaskStep,
  type VoiceAudioPort,
  type VoiceSocket,
  type VoiceTaskRunHooks,
} from "../runtime/voice.js";
import { voiceInstructions } from "../runtime/voice/prompts.js";
import {
  deliverStandbyProactiveTts,
  playStandbyDirectTts,
} from "../runtime/voice/standby-broadcast.js";
import { createVoiceToolDefinitions } from "../runtime/voice/tools/definitions.js";
import { VoiceHomeReferences } from "../runtime/voice/tools/home.js";
import type { TtsBackend } from "../runtime/voice/cascaded/tts.js";
import {
  DoubaoInfraWsError,
  DoubaoRealtimeEvalClient,
  type DoubaoWsFactory,
} from "../evals/suites/doubao-realtime-driver.js";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeMockAudio(): VoiceAudioPort {
  let state = "running";
  let captureMode = "idle";
  let queuedMs = 0;
  return {
    requestPermission: () => "granted",
    start(capture: boolean) {
      state = "running";
      captureMode = capture ? "conversation" : "playback";
    },
    stop() {
      state = "stopped";
      captureMode = "idle";
      queuedMs = 0;
    },
    beginWake: () => 1,
    startWake: async () => true,
    setMuted() {},
    setCaptureMode(mode: string) {
      state = "running";
      captureMode = mode;
    },
    playReadyCue() {},
    enqueue(pcm: Uint8Array, sr: number) {
      if (pcm.byteLength > 0 && sr > 0) {
        queuedMs += 10;
        setTimeout(() => {
          queuedMs = 0;
        }, 5);
      }
    },
    clearPlayback() {
      queuedMs = 0;
    },
    drainCapture: () => [],
    status: () => ({
      state,
      permission: "granted",
      error: "",
      queuedPlaybackMs: queuedMs,
      captureMode,
      wakeWord: "looi",
      kwsReady: true,
    }),
  };
}

class MockSocket implements VoiceSocket {
  readonly writes: Array<Record<string, unknown>> = [];
  private readonly incoming: Array<string | null> = [];
  private waiters: Array<(val: string | null) => void> = [];
  closed = false;

  push(frame: Record<string, unknown>): void {
    const raw = JSON.stringify(frame);
    const w = this.waiters.shift();
    if (w) w(raw);
    else this.incoming.push(raw);
  }
  async read(): Promise<string | Uint8Array | null> {
    if (this.incoming.length > 0) return this.incoming.shift()!;
    if (this.closed) return null;
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  async write(value: string | Uint8Array): Promise<void> {
    if (typeof value === "string") this.writes.push(JSON.parse(value) as Record<string, unknown>);
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w(null);
  }
}

test("1. Direct home control prompt/schema forbids verbal-only ack and resolves bilingual entity names", async () => {
  const prompt = voiceInstructions("zh-CN");
  assert.match(prompt, /严禁仅口头答应或只查不控/);
  assert.match(prompt, /待办事项管理走 delegate_task/);
  assert.match(prompt, /原始时间表述.*勿擅自将相对时间推算改写为日期/);
  assert.doesNotMatch(prompt, /客厅台灯|书房台灯|2026-12-11|15:30/);

  const states = [
    {
      entity_id: "light.living_lamp",
      state: "off",
      attributes: { friendly_name: "台灯", supported_color_modes: ["brightness"] },
      last_changed: "2026-12-08T14:00:00Z",
      last_updated: "2026-12-08T14:00:00Z",
    },
    {
      entity_id: "light.study_lamp",
      state: "on",
      attributes: { friendly_name: "台灯", supported_color_modes: ["brightness"] },
      last_changed: "2026-12-08T14:00:00Z",
      last_updated: "2026-12-08T14:00:00Z",
    },
  ];
  const metadata = new Map([
    ["light.living_lamp", { device_id: "dev_living", device_name: "客厅台灯", room: "客厅" }],
    ["light.study_lamp", { device_id: "dev_study", device_name: "书房台灯", room: "书房" }],
  ]);
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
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
        const body = JSON.parse(String(init?.body ?? "{}")) as { entity_id: string };
        const service = url.split("/").at(-1) ?? "";
        const item = states.find((s) => s.entity_id === body.entity_id);
        if (item) {
          item.state = service === "turn_off" ? "off" : "on";
          item.last_updated = new Date().toISOString();
        }
        return Response.json([]);
      }
      return Response.json(url.endsWith("/states") ? states : states.find((s) => url.endsWith(`/${s.entity_id}`)));
    },
  });
  await home.configure({ mode: "external_ha", haUrl: "https://ha.invalid", haToken: "tok" });
  const defs = createVoiceToolDefinitions({
    sessionId: "s1",
    home: { runtime: home, references: new VoiceHomeReferences() },
  });
  const controlTool = defs.find((d) => d.schema.name === "control_home_device")!;
  assert.match(controlTool.schema.description, /严禁口头答应/);

  const res = (await controlTool.execute({ target: { name: "study lamp" }, service: "turn_off" }, "c1")) as {
    receipt?: { status?: string };
    status?: string;
  };
  assert.equal(res.receipt?.status ?? res.status, "verified");
  assert.equal(states.find((s) => s.entity_id === "light.study_lamp")?.state, "off");

  // Ambiguous bare "台灯" still asks for selection instead of guessing.
  const ambiguous = (await controlTool.execute({ target: { name: "台灯" }, service: "turn_on" }, "c2")) as {
    status: string;
    candidates?: unknown[];
  };
  assert.equal(ambiguous.status, "needs_selection");
  assert.equal(ambiguous.candidates?.length, 2);
});

test("2. forwardVoiceTaskStep binds runtimeTaskId, mid-flight steer, and interaction notices", async () => {
  const notices: Array<{ id: string; spokenText: string }> = [];
  const steers: Array<{ taskId: string; message: string; behavior: string }> = [];
  let releaseTask!: () => void;
  let capturedHooks!: VoiceTaskRunHooks;

  const coordinator = new VoiceTaskCoordinator({
    defaultLanguage: () => "zh-CN",
    sendRunningTaskMessage: async (taskId, message, behavior) => {
      steers.push({ taskId, message, behavior });
      return "queued";
    },
    runTask: async (_prompt, hooks) => {
      capturedHooks = hooks;
      assert.equal(
        forwardVoiceTaskStep(hooks, {
          step: 1,
          phase: "running",
          summary: "正在检索天气",
          taskId: "rt_bound_1",
        }),
        true,
      );
      await new Promise<void>((resolve) => {
        releaseTask = resolve;
      });
      return { answer: "查完了。", taskId: "rt_bound_1" };
    },
    cancelRunningTask: async () => true,
    onNotice: (n) => notices.push({ id: n.id, spokenText: n.spokenText }),
  });

  const sub = await coordinator.submit("查北京和上海天气");
  assert.equal(sub.status, "running_in_background");
  await wait(15);

  const steerRes = await coordinator.sendMessage("把杭州也加上", "steer");
  assert.equal(steerRes.status, "queued");
  assert.equal(steerRes.taskId, "rt_bound_1");
  assert.deepEqual(steers, [{ taskId: "rt_bound_1", message: "把杭州也加上", behavior: "steer" }]);

  forwardVoiceTaskStep(capturedHooks, {
    step: 2,
    phase: "waiting_user",
    summary: "等待确认",
    taskId: "rt_bound_1",
    interaction: { id: "int_1", kind: "approval", details: { tool: "feishu_send_message" } },
  });
  assert.equal(coordinator.inspect("rt_bound_1")?.state, "waiting_user");
  assert.ok(notices.some((n) => n.id.includes("interaction:int_1")));

  releaseTask();
  await wait(15);
  assert.equal(coordinator.inspect("rt_bound_1")?.state, "completed");
});

test("3. VoiceTaskCoordinator defaults allow parallel execution and FIFO overflow queueing before busy", async () => {
  const resolvers: Array<() => void> = [];
  const startedPrompts: string[] = [];
  const coordinator = new VoiceTaskCoordinator({
    runTask: async (prompt) => {
      startedPrompts.push(prompt);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      return { answer: `done:${prompt}` };
    },
    cancelRunningTask: async () => true,
  });

  // 3 parallel slots by default
  for (let i = 1; i <= DEFAULT_VOICE_MAX_CONCURRENT_TASKS; i++) {
    const res = await coordinator.submit(`task_${i}`);
    assert.equal(res.status, "running_in_background");
  }
  // Next 4 tasks enter FIFO queue
  for (let j = 1; j <= DEFAULT_VOICE_MAX_QUEUED_TASKS; j++) {
    const res = await coordinator.submit(`queued_${j}`);
    assert.equal(res.status, "queued");
    if (res.status === "queued") assert.equal(res.position, j);
  }
  // Overflow beyond 3 + 4 returns busy
  const overflow = await coordinator.submit("overflow_task");
  assert.equal(overflow.status, "busy");

  await wait(15);
  assert.equal(startedPrompts.length, DEFAULT_VOICE_MAX_CONCURRENT_TASKS);

  // Finishing one active task promotes queued_1 automatically
  resolvers.shift()!();
  await wait(15);
  assert.equal(startedPrompts.length, DEFAULT_VOICE_MAX_CONCURRENT_TASKS + 1);
  assert.equal(startedPrompts.at(-1), "queued_1");

  while (resolvers.length > 0) {
    resolvers.shift()!();
    await wait(10);
  }
});

test("4. Empty 0-byte standby TTS fails transparently and VoiceRuntime falls back to realtime broadcast", async () => {
  const audio = makeMockAudio();
  const emptyTts = {
    resolveTarget: () => ({ channel: "http", providerId: "t", url: "http://invalid", voiceId: "v", model: "m" }),
    synthesizeChunk: async () => {},
    stopSystemTts() {},
    notifySystemTtsDone() {},
  } as unknown as TtsBackend;

  const direct = await playStandbyDirectTts({
    ctx: {
      providerId: "cascaded",
      credentials: { get: () => "", set: () => {}, remove: () => {} } as any,
      tts: emptyTts,
      audio,
      language: "zh-CN",
    },
    route: { kind: "cascaded_tts", target: emptyTts.resolveTarget() },
    spokenText: "测试空流",
    signal: new AbortController().signal,
  });
  assert.equal(direct.completed, false);
  assert.equal(direct.interruptedReason, "empty_audio_stream");
  assert.equal(direct.error?.code, "ERR_TTS_EMPTY_AUDIO");
  assert.equal(direct.deliveryEvidence?.silentCompletion, true);

  // VoiceRuntime Mode 3 falls back from 0-byte OpenAI HTTP TTS to Realtime muted_broadcast.
  const sockets: MockSocket[] = [];
  const slots = new Map<string, string>();
  const voice = new VoiceRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new MockSocket();
      const origWrite = s.write.bind(s);
      s.write = async (value: string | Uint8Array) => {
        await origWrite(value);
        if (typeof value === "string") {
          const parsed = JSON.parse(value) as { type?: string };
          if (parsed.type === "session.update") {
            setTimeout(() => {
              s.push({ type: "session.created" });
              s.push({ type: "session.updated", session: { id: "s_fb" } });
            }, 5);
          } else if (parsed.type === "response.create") {
            setTimeout(() => {
              s.push({ type: "response.created", response: { id: "r_fb" } });
              s.push({
                type: "response.output_audio.delta",
                response_id: "r_fb",
                delta: Buffer.alloc(960, 1).toString("base64"),
              });
              s.push({ type: "response.output_audio.done", response_id: "r_fb" });
              s.push({ type: "response.done", response: { id: "r_fb" } });
            }, 10);
          }
        }
      };
      sockets.push(s);
      return s;
    },
    fetch: async () => new Response(new Uint8Array(0), { status: 200 }),
    onState: () => {},
  });
  try {
    voice.configure("sk-test-openai");
    const outcome = await voice.announceProactive({
      id: "fb_1",
      spokenText: "降级播报成功。",
      contextNote: "receipt",
      delivery: "when_idle",
      verbatim: true,
      followUpExpected: false,
      respectQuietHours: false,
    });
    assert.equal(outcome.completed, true);
    assert.equal(outcome.channel, "standby_muted_broadcast");
    assert.equal(sockets.length, 1);
  } finally {
    voice.close();
  }
});

test("5. Background voice prompt enforces multi-step completion and Doubao driver keeps silence ticks after tool_calls", async () => {
  const voiceAddendum = buildAgentTurnSystemAddendum({
    prompt: "查明天会议并给参会人发飞书",
    mode: "voice",
    defaultLanguage: "zh-CN",
  });
  assert.ok(voiceAddendum.addendum.includes(VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE));
  assert.match(voiceAddendum.addendum, /Multi-step completion discipline/);
  assert.match(voiceAddendum.addendum, /Verify empty filtered queries/);
  assert.doesNotMatch(voiceAddendum.addendum, /2026-12-11|Feishu|calendar_query/);

  const textAddendum = buildAgentTurnSystemAddendum({
    prompt: "hello",
    mode: "text",
    defaultLanguage: "zh-CN",
  });
  assert.ok(!textAddendum.addendum.includes(VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE));

  // Verify DoubaoRealtimeEvalClient awaits post-tool response across intermediate response.done
  // and fails truthfully if proactive speech yields 0 bytes.
  let toolRepliesSeen = 0;
  let audioFramesAfterTool = 0;
  const mockFactory: DoubaoWsFactory = () => {
    let state = 0;
    let onOpenCb: (() => void) | undefined;
    let onMsgCb: ((data: string | Uint8Array) => void) | undefined;
    let firstToolFired = false;
    setTimeout(() => {
      state = 1;
      onOpenCb?.();
    }, 5);
    return {
      get readyState() {
        return state;
      },
      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        if (frame.type === "session.create") {
          setTimeout(() => onMsgCb?.(JSON.stringify({ type: "session.created", session: { id: "s_db" } })), 5);
        } else if (frame.type === "input_audio_buffer.append") {
          if (!firstToolFired) {
            firstToolFired = true;
            setTimeout(() => {
              onMsgCb?.(
                JSON.stringify({
                  type: "response.function_call_arguments.done",
                  response_id: "r1",
                  call_id: "tc_list",
                  name: "list_home_devices",
                  arguments: JSON.stringify({ query: "客厅台灯" }),
                }),
              );
              onMsgCb?.(JSON.stringify({ type: "response.done", response: { id: "r1" } }));
            }, 10);
          } else if (toolRepliesSeen > 0) {
            audioFramesAfterTool += 1;
          }
        } else if (frame.type === "conversation.item.create") {
          toolRepliesSeen += 1;
          if (toolRepliesSeen === 1) {
            // Simulate Doubao chaining control_home_device after receiving list_home_devices reply
            setTimeout(() => {
              onMsgCb?.(
                JSON.stringify({
                  type: "response.function_call_arguments.done",
                  response_id: "r2",
                  call_id: "tc_ctrl",
                  name: "control_home_device",
                  arguments: JSON.stringify({ target: { ref: "d1" }, service: "turn_on" }),
                }),
              );
            }, 25);
          } else {
            setTimeout(() => {
              onMsgCb?.(JSON.stringify({ type: "response.output_text.done", response_id: "r3", text: "已打开客厅台灯。" }));
              onMsgCb?.(
                JSON.stringify({
                  type: "response.output_audio.delta",
                  response_id: "r3",
                  delta: Buffer.alloc(960, 2).toString("base64"),
                }),
              );
              onMsgCb?.(JSON.stringify({ type: "response.output_audio.done", response_id: "r3" }));
            }, 25);
          }
        } else if (frame.type === "speech_text_buffer.commit") {
          // Simulate 0-byte proactive completion
          setTimeout(() => {
            onMsgCb?.(JSON.stringify({ type: "response.done", response: { id: "r_pro_empty" } }));
          }, 15);
        }
      },
      close() {
        state = 3;
      },
      onOpen(cb) {
        onOpenCb = cb;
      },
      onMessage(cb) {
        onMsgCb = cb;
      },
      onError() {},
      onClose() {},
    };
  };

  const client = new DoubaoRealtimeEvalClient({ model: "1.2.6.1" });
  await client.connect({ apiKey: "TEST", instructions: "test", tools: [], wsFactory: mockFactory });
  const turn = await client.runAudioTurn({
    pcm16k: Buffer.alloc(2560, 1),
    paceMs: 10,
    silenceTailMs: 500,
    turnTimeoutMs: 5_000,
    onToolCall: async (tc) => ({ ok: true, tool: tc.name }),
  });
  assert.deepEqual(
    turn.toolCalls.map((c) => c.name),
    ["list_home_devices", "control_home_device"],
  );
  assert.equal(turn.assistantText, "已打开客厅台灯。");
  assert.ok(audioFramesAfterTool > 0, "Silence ticks must continue after tool_calls");

  const emptyPro = await client.speakProactive({ noticeId: "n_empty", spokenText: "测试空播" });
  assert.equal(emptyPro.completed, false);
  assert.equal(emptyPro.error?.code, "ERR_TTS_EMPTY_AUDIO");
  assert.equal(emptyPro.deliveryEvidence?.silentCompletion, true);
  client.close();
});

test("6. Doubao driver ignores trailing response.done across >800ms real speech PCM and distinguishes speech vs silence frames", async () => {
  let speechFramesSent = 0;
  let silenceFramesSent = 0;
  let replied = false;
  const mockFactory: DoubaoWsFactory = () => {
    let state = 0;
    let onOpenCb: (() => void) | undefined;
    let onMsgCb: ((data: string | Uint8Array) => void) | undefined;
    setTimeout(() => {
      state = 1;
      onOpenCb?.();
    }, 5);
    return {
      get readyState() {
        return state;
      },
      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        if (frame.type === "session.create") {
          setTimeout(() => onMsgCb?.(JSON.stringify({ type: "session.created", session: { id: "s_t2" } })), 5);
        } else if (frame.type === "input_audio_buffer.append") {
          const buf = Buffer.from(String(frame.audio ?? ""), "base64");
          const hasNonZero = buf.some((b) => b !== 0);
          if (hasNonZero) speechFramesSent += 1;
          else silenceFramesSent += 1;
          if (speechFramesSent === 1) {
            // Trailing response.done from prior turn arrives while user is still speaking!
            // With 18 frames * 45ms = ~810ms (> legacy 600ms settle timer), the legacy driver
            // would prematurely finalize the turn before all speech PCM is delivered.
            onMsgCb?.(JSON.stringify({ type: "response.done", response: { id: "r_prev" } }));
          } else if (speechFramesSent === 18 && silenceFramesSent >= 1 && !replied) {
            replied = true;
            setTimeout(() => {
              onMsgCb?.(JSON.stringify({ type: "response.output_text.done", response_id: "r_cur", text: "好的。" }));
              onMsgCb?.(JSON.stringify({ type: "response.output_audio.done", response_id: "r_cur" }));
            }, 15);
          }
        }
      },
      close() {
        state = 3;
      },
      onOpen(cb) {
        onOpenCb = cb;
      },
      onMessage(cb) {
        onMsgCb = cb;
      },
      onError() {},
      onClose() {},
    };
  };

  const client = new DoubaoRealtimeEvalClient({ model: "1.2.6.1" });
  await client.connect({ apiKey: "TEST", instructions: "test", tools: [], wsFactory: mockFactory });
  // 18 non-zero 40ms frames (18 * 1280B = 23040B) paced at 45ms (~810ms > old 600ms timer)
  const turn = await client.runAudioTurn({
    pcm16k: Buffer.alloc(1280 * 18, 0x22),
    paceMs: 45,
    silenceTailMs: 300,
    turnTimeoutMs: 4_000,
  });
  assert.equal(speechFramesSent, 18, `Expected all 18 non-zero speech frames sent, got ${speechFramesSent}`);
  assert.ok(silenceFramesSent >= 1, `Expected trailing silence frame after speech, got ${silenceFramesSent}`);
  assert.equal(turn.assistantText, "好的。");
  client.close();
});

test("7. P0-1 HomeRuntime.controlByName rejects cross-room mismatch instead of controlling another room's device", async () => {
  const states = [
    {
      entity_id: "light.living_lamp",
      state: "off",
      attributes: { friendly_name: "客厅台灯", supported_color_modes: ["brightness"] },
      last_changed: "2026-12-08T14:00:00Z",
      last_updated: "2026-12-08T14:00:00Z",
    },
  ];
  const metadata = new Map([
    ["light.living_lamp", { device_id: "dev_living", device_name: "客厅台灯", room: "客厅" }],
  ]);
  const serviceCalls: Array<{ domain: string; service: string; entityId: string }> = [];
  const slots = new Map<string, string>();
  const home = new HomeRuntime({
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
        const body = JSON.parse(String(init?.body ?? "{}")) as { entity_id?: string };
        const parts = url.split("/");
        const service = parts.at(-1) ?? "";
        const domain = parts.at(-2) ?? "";
        serviceCalls.push({ domain, service, entityId: String(body.entity_id ?? "") });
        const item = states.find((s) => s.entity_id === body.entity_id);
        if (item) {
          item.state = service === "turn_off" ? "off" : "on";
          item.last_updated = new Date().toISOString();
        }
        return Response.json([]);
      }
      return Response.json(url.endsWith("/states") ? states : states.find((s) => url.endsWith(`/${s.entity_id}`)));
    },
  });
  await home.configure({ mode: "external_ha", haUrl: "https://ha.invalid", haToken: "tok" });

  await assert.rejects(
    () => home.controlByName({ name: "书房台灯" }, { service: "turn_on", service_data: {} }, "req_zh"),
    (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "home_target_not_found"),
  );
  await assert.rejects(
    () => home.controlByName({ name: "study lamp" }, { service: "turn_on", service_data: {} }, "req_en"),
    (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "home_target_not_found"),
  );
  assert.equal(serviceCalls.length, 0, "Cross-room request must NEVER invoke callService on 客厅台灯");

  const exactMatch = await home.controlByName({ name: "客厅台灯" }, { service: "turn_on", service_data: {} }, "req_ok");
  assert.equal("receipt" in exactMatch ? exactMatch.receipt.status : exactMatch.status, "verified");
  assert.equal(serviceCalls.length, 1);
  assert.equal(serviceCalls[0]!.entityId, "light.living_lamp");
});

test("8. P0-2 deliverStandbyProactiveTts enforces production-identical cascaded fallback (no fake realtime shortcut, optional system TTS)", async () => {
  const emptyTts = {
    resolveTarget: () => ({
      channel: "cloud" as const,
      stage: "tts.cloud",
      canDuck: false,
      baseUrl: "https://tts.test",
      apiKey: "k",
      model: "m",
      voiceId: "v",
    }),
    synthesizeChunk: async (
      _text: string,
      target: { channel: string },
      _opts: { onPcmChunk: (pcm: Uint8Array) => Promise<void> | void },
    ) => {
      if (target.channel === "system") {
        // System TTS completes via native audio playback without PCM chunks.
        return;
      }
      // Cloud TTS emits 0 bytes.
    },
    notifySystemTtsDone: () => {},
    stopSystemTts: () => {},
  } as unknown as TtsBackend;

  let realtimeFallbackCalled = false;
  const noSystemAudio = makeMockAudio();
  const resNoSystem = await deliverStandbyProactiveTts({
    ctx: {
      providerId: "cascaded",
      protocol: undefined,
      credentials: { get: () => "", set: () => {}, remove: () => {} } as any,
      tts: emptyTts,
      audio: noSystemAudio,
      language: "zh-CN",
    },
    route: { kind: "cascaded_tts", target: emptyTts.resolveTarget() },
    noticeId: "p0_2_no_sys",
    spokenText: "任务已完成",
    signal: new AbortController().signal,
    fallbackRealtimeSpeak: async () => {
      realtimeFallbackCalled = true;
      return { completed: true };
    },
  });
  assert.equal(resNoSystem.completed, false);
  assert.equal(resNoSystem.error?.code, "ERR_TTS_EMPTY_AUDIO");
  assert.equal(resNoSystem.deliveryEvidence?.silentCompletion, true);
  assert.equal(realtimeFallbackCalled, false, "cascaded (protocol=undefined) must never invoke realtime fallback");

  const withSystemAudio: VoiceAudioPort = {
    ...makeMockAudio(),
    speakSystemTts() {},
  };
  const resWithSystem = await deliverStandbyProactiveTts({
    ctx: {
      providerId: "cascaded",
      protocol: undefined,
      credentials: { get: () => "", set: () => {}, remove: () => {} } as any,
      tts: emptyTts,
      audio: withSystemAudio,
      language: "zh-CN",
    },
    route: { kind: "cascaded_tts", target: emptyTts.resolveTarget() },
    noticeId: "p0_2_with_sys",
    spokenText: "任务已完成",
    signal: new AbortController().signal,
  });
  assert.equal(resWithSystem.completed, true);
  assert.equal(resWithSystem.channel, "standby_tts");
});

test("9. P0-3 VoiceTaskCoordinator buffers sendMessage during startup window, flushes FIFO once runtimeTaskId binds, and throws when inactive", async () => {
  const delivered: Array<{ taskId: string; message: string; behavior: "steer" | "followUp" }> = [];
  let releaseBind!: () => void;
  let finishTask!: () => void;
  const bindGate = new Promise<void>((resolve) => {
    releaseBind = resolve;
  });
  const finishGate = new Promise<void>((resolve) => {
    finishTask = resolve;
  });

  const coordinator = new VoiceTaskCoordinator({
    runTask: async (_prompt, hooks) => {
      await bindGate;
      forwardVoiceTaskStep(hooks, { taskId: "rt_p03_1", phase: "running", summary: "Agent started" });
      await finishGate;
      return { answer: "已完成改口后的任务", taskId: "rt_p03_1" };
    },
    cancelRunningTask: async () => true,
    sendRunningTaskMessage: async (taskId, message, behavior) => {
      delivered.push({ taskId, message, behavior });
      return "queued";
    },
  });

  const sub = await coordinator.submit("发消息给张三");
  assert.equal(sub.status, "running_in_background");
  await wait(15); // runEntered is now true, runtimeTaskId is still undefined

  const m1 = await coordinator.sendMessage("改发给李四", "steer");
  const m2 = await coordinator.sendMessage("顺便抄送王五", "followUp");
  assert.equal(m1.status, "queued");
  assert.equal(m2.status, "queued");
  assert.equal(delivered.length, 0, "Buffered messages must wait for real runtimeTaskId");

  releaseBind();
  await wait(20);
  const m3 = await coordinator.sendMessage("加上今天截止", "followUp");
  assert.equal(m3.status, "queued");
  assert.deepEqual(delivered, [
    { taskId: "rt_p03_1", message: "改发给李四", behavior: "steer" },
    { taskId: "rt_p03_1", message: "顺便抄送王五", behavior: "followUp" },
    { taskId: "rt_p03_1", message: "加上今天截止", behavior: "followUp" },
  ]);

  finishTask();
  await wait(20);
  await assert.rejects(
    () => coordinator.sendMessage("任务已结束后的改口", "steer"),
    /没有正在执行的 Pi 会话/,
  );
});

test("10. P0-4 Cancelling a running task without runtimeTaskId never exceeds host voice lane limit of 3", async () => {
  const HOST_LANE_LIMIT = 3;
  let activeHostRuns = 0;
  let peakHostRuns = 0;
  let hostLaneRejections = 0;
  let completedTasks = 0;
  const resolvers: Array<() => void> = [];

  const coordinator = new VoiceTaskCoordinator({
    maxConcurrentTasks: DEFAULT_VOICE_MAX_CONCURRENT_TASKS,
    maxQueuedTasks: DEFAULT_VOICE_MAX_QUEUED_TASKS,
    runTask: async (prompt) => {
      activeHostRuns += 1;
      peakHostRuns = Math.max(peakHostRuns, activeHostRuns);
      if (activeHostRuns > HOST_LANE_LIMIT) {
        hostLaneRejections += 1;
        activeHostRuns -= 1;
        throw Object.assign(new Error("Host voice lane limit exceeded"), { code: "ERR_VOICE_LANE_FULL" });
      }
      try {
        await new Promise<void>((resolve) => resolvers.push(resolve));
        completedTasks += 1;
        return { answer: `done:${prompt}` };
      } finally {
        activeHostRuns -= 1;
      }
    },
    cancelRunningTask: async () => true,
  });

  // Fill all 3 parallel slots + 4 queued overflow slots (total 7 tasks)
  const submissions = [];
  for (let i = 1; i <= 7; i++) {
    submissions.push(await coordinator.submit(`task_${i}`));
  }
  assert.equal(submissions.slice(0, 3).every((s) => s.status === "running_in_background"), true);
  assert.equal(submissions.slice(3, 7).every((s) => s.status === "queued"), true);

  await wait(20);
  assert.equal(activeHostRuns, 3);

  // Cancel task_1 after runEntered=true while runtimeTaskId is still undefined and its host run has NOT settled yet.
  const firstId = submissions[0]!.status === "running_in_background" ? submissions[0]!.taskId : "";
  const cancelRes = await coordinator.cancel(firstId, "user_cancelled");
  assert.equal(cancelRes.cancelled, true);
  await wait(20);
  assert.equal(activeHostRuns, 3, "Queued task_4 must wait until cancelled task_1's host run actually settles");
  assert.equal(hostLaneRejections, 0);

  // Drain all running/queued tasks gradually as host promises settle.
  for (let round = 0; round < 10; round++) {
    while (resolvers.length > 0) {
      resolvers.shift()!();
    }
    await wait(20);
  }
  assert.equal(hostLaneRejections, 0, "Zero queued tasks may be rejected by host lane limit");
  assert.equal(peakHostRuns, 3, `Host peak concurrency must stay <= 3, got ${peakHostRuns}`);
  assert.equal(completedTasks, 7);
});

test("11. P0-5 Doubao driver handles mid-stream WebSocket disconnect with zero unhandledRejection and stops silence frames", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let framesSent = 0;
    let framesAtDisconnect = 0;
    const mockFactory: DoubaoWsFactory = () => {
      let state = 0;
      let onOpenCb: (() => void) | undefined;
      let onMsgCb: ((data: string | Uint8Array) => void) | undefined;
      let onErrCb: ((reason: string) => void) | undefined;
      let onCloseCb: ((code: number, reason: string) => void) | undefined;
      setTimeout(() => {
        state = 1;
        onOpenCb?.();
      }, 5);
      return {
        get readyState() {
          return state;
        },
        send(raw: string) {
          const frame = JSON.parse(raw) as Record<string, unknown>;
          if (frame.type === "session.create") {
            setTimeout(() => onMsgCb?.(JSON.stringify({ type: "session.created", session: { id: "s_drop" } })), 5);
          } else if (frame.type === "input_audio_buffer.append") {
            framesSent += 1;
            if (framesSent === 1) {
              setTimeout(() => {
                framesAtDisconnect = framesSent;
                state = 3;
                onErrCb?.("socket hang up");
                onCloseCb?.(1006, "abnormal closure");
              }, 15);
            }
          }
        },
        close() {
          state = 3;
        },
        onOpen(cb) {
          onOpenCb = cb;
        },
        onMessage(cb) {
          onMsgCb = cb;
        },
        onError(cb) {
          onErrCb = cb;
        },
        onClose(cb) {
          onCloseCb = cb;
        },
      };
    };

    const client = new DoubaoRealtimeEvalClient({ model: "1.2.6.1" });
    await client.connect({ apiKey: "TEST", instructions: "test", tools: [], wsFactory: mockFactory });
    await assert.rejects(
      () =>
        client.runAudioTurn({
          pcm16k: Buffer.alloc(1280 * 10, 0x11),
          paceMs: 40,
          silenceTailMs: 2_000,
          turnTimeoutMs: 5_000,
        }),
      DoubaoInfraWsError,
    );
    await wait(120);
    assert.equal(unhandled.length, 0, `Expected 0 unhandledRejection events, got ${unhandled.length}`);
    assert.equal(framesSent, framesAtDisconnect, "Driver must immediately stop sending audio/silence frames after disconnect");
    client.close();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("12. P1-1 LiveVoiceSession rejects 0-byte audio_started + audio_done proactive notice as empty_audio_stream", async () => {
  const audio = makeMockAudio();
  const sock = new MockSocket();
  const session = new LiveVoiceSession({
    protocol: createMossLiveProtocol({ model: "moss-live-1.1" }),
    apiKey: "TEST",
    initialLanguage: "zh-CN",
    audio,
    connect: async () => sock,
    onStatePatch() {},
    onSessionError() {},
    onSessionComplete() {},
  });

  try {
    await session.open();
    sock.push({ action: "session_attached", data: { session_id: "moss-0byte" } });
    sock.push({ action: "session.updated", data: { error: "" } });
    await wait(25);

    const outcome = await new Promise<{
      completed: boolean;
      interruptedReason?: string;
      error?: { code?: string | number };
      deliveryEvidence?: { pcmBytesEnqueued?: number; silentCompletion?: boolean };
    }>((resolve) => {
      session.enqueueNotice({
        id: "moss_zero_pcm",
        spokenText: "零字节测试通知",
        onResult: (res) => resolve(res),
      });
      setTimeout(() => {
        sock.push({ action: "response.audio.started", data: { run_id: "r_zero", turn_id: "" } });
        sock.push({ action: "response.audio.done", data: { run_id: "r_zero", turn_id: "" } });
        sock.push({ action: "response.ended", data: { run_id: "r_zero", turn_id: "", status: "completed" } });
      }, 20);
    });

    assert.equal(outcome.completed, false, "0-byte audio_started+audio_done must NOT report completed=true");
    assert.equal(outcome.interruptedReason, "empty_audio_stream");
    assert.equal(outcome.error?.code, "ERR_TTS_EMPTY_AUDIO");
    assert.equal(outcome.deliveryEvidence?.pcmBytesEnqueued, 0);
    assert.equal(outcome.deliveryEvidence?.silentCompletion, true);
  } finally {
    session.dispose();
  }
});

test("13. P1-2 followUpExpected empty-stream proactive failure immediately reclaims microphone and closes session", async () => {
  const audio = makeMockAudio();
  const slots = new Map<string, string>();
  let latestPhase = "idle";
  const runtime = new VoiceRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    defaultLanguage: () => "zh-CN",
    connect: async () => {
      const s = new MockSocket();
      const origWrite = s.write.bind(s);
      s.write = async (value: string | Uint8Array) => {
        await origWrite(value);
        if (typeof value === "string") {
          const parsed = JSON.parse(value) as { type?: string };
          if (parsed.type === "session.update") {
            setTimeout(() => {
              s.push({ type: "session.created", session: { id: "oa_followup_empty" } });
              s.push({ type: "session.updated", session: { id: "oa_followup_empty" } });
            }, 5);
          } else if (parsed.type === "response.create") {
            setTimeout(() => {
              s.push({ type: "response.created", response: { id: "resp_empty_1" } });
              s.push({ type: "response.done", response: { id: "resp_empty_1", status: "completed" } });
            }, 10);
          }
        }
      };
      return s;
    },
    onState(st) {
      latestPhase = st.phase;
    },
  });

  try {
    runtime.configure("sk-test-openai");
    const res = await runtime.announceProactive({
      id: "p1_2_followup_empty",
      spokenText: "需要你确认是否继续",
      followUpExpected: true,
      followUpWindowMs: 2_000,
    });
    assert.equal(res.completed, false);
    assert.equal(res.interruptedReason, "empty_audio_stream");
    assert.equal(res.deliveryEvidence?.silentCompletion, true);
    assert.equal(audio.status().state, "stopped", "Microphone capture must be stopped immediately on empty-stream failure");
    assert.notEqual(latestPhase, "listening", "Session must not stay open in listening state");
  } finally {
    runtime.close();
  }
});

test("14. P1-3 Standby fallback failure preserves real fallback error and deliveryEvidence", async () => {
  const audio = makeMockAudio();
  const slots = new Map<string, string>();
  const runtime = new VoiceRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    defaultLanguage: () => "zh-CN",
    // OpenAI HTTP TTS returns 200 OK with 0 bytes -> ERR_TTS_EMPTY_AUDIO -> triggers realtime fallback
    fetch: (async () => new Response(new Uint8Array(0), { status: 200 })) as typeof globalThis.fetch,
    // Realtime fallback WS fails with an explicit upstream error
    connect: async () => {
      throw Object.assign(new Error("upstream realtime 503"), {
        stage: "realtime.connect",
        code: "ERR_WS_503",
        reason: "upstream realtime 503",
      });
    },
    onState() {},
  });

  try {
    runtime.configure("sk-test-openai");
    const res = await runtime.announceProactive({
      id: "p1_3_fallback_fail",
      spokenText: "降级失败根因透传测试",
    });
    assert.equal(res.completed, false);
    assert.equal(res.channel, "standby_muted_broadcast");
    assert.equal(res.error?.code, "ERR_WS_503");
    assert.match(res.error?.reason ?? "", /upstream realtime 503/);
    assert.equal(res.deliveryEvidence?.noticeId, "p1_3_fallback_fail");
    assert.equal(res.deliveryEvidence?.pcmBytesEnqueued, 0);
    assert.equal(res.deliveryEvidence?.silentCompletion, false);
  } finally {
    runtime.close();
  }
});

test("15. Round2 P0 HomeRuntime.controlByName enforces strict room mutex, registered-room authority, and specific subtype guards", async () => {
  const makeHome = async (
    states: Array<{
      entity_id: string;
      state: string;
      attributes: Record<string, unknown>;
      last_changed: string;
      last_updated: string;
    }>,
    metadata: Map<string, { device_id: string; device_name: string; room: string }>,
  ) => {
    const serviceCalls: Array<{ domain: string; service: string; entityId: string }> = [];
    const slots = new Map<string, string>();
    const home = new HomeRuntime({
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
          const body = JSON.parse(String(init?.body ?? "{}")) as { entity_id?: string };
          const parts = url.split("/");
          const service = parts.at(-1) ?? "";
          const domain = parts.at(-2) ?? "";
          serviceCalls.push({ domain, service, entityId: String(body.entity_id ?? "") });
          const item = states.find((s) => s.entity_id === body.entity_id);
          if (item) {
            item.state = service === "turn_off" ? "off" : "on";
            item.last_updated = new Date().toISOString();
          }
          return Response.json([]);
        }
        return Response.json(
          url.endsWith("/states") ? states : states.find((s) => url.endsWith(`/${s.entity_id}`)),
        );
      },
    });
    await home.configure({ mode: "external_ha", haUrl: "https://ha.invalid", haToken: "tok" });
    return { home, serviceCalls };
  };

  const expectRejectedOrNeedsSelection = async (
    run: () => Promise<Awaited<ReturnType<HomeRuntime["controlByName"]>>>,
    label: string,
  ) => {
    try {
      const result = await run();
      assert.equal(
        "status" in result ? result.status : "receipt",
        "needs_selection",
        `${label}: must not auto-dispatch control`,
      );
    } catch (err) {
      assert.equal(
        (err as { code?: string }).code,
        "home_target_not_found",
        `${label}: expected home_target_not_found`,
      );
    }
  };

  // Case 1: room="主卧", name="台灯" must NEVER control 次卧台灯
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.guest_bedroom_lamp",
          state: "off",
          attributes: { friendly_name: "次卧台灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.guest_bedroom_lamp", { device_id: "d1", device_name: "次卧台灯", room: "次卧" }]]),
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ room: "主卧", name: "台灯" }, { service: "turn_on", service_data: {} }, "r2_c1"),
      "主卧台灯 vs 次卧台灯",
    );
    assert.equal(serviceCalls.length, 0, "Case 1 must issue 0 callService calls");
  }

  // Case 2: room="厨房" must NEVER control 餐厅 devices
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.dining_main",
          state: "off",
          attributes: { friendly_name: "餐厅灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.dining_main", { device_id: "d2", device_name: "餐厅灯", room: "餐厅" }]]),
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ room: "厨房", name: "灯" }, { service: "turn_on", service_data: {} }, "r2_c2"),
      "厨房灯 vs 餐厅灯",
    );
    assert.equal(serviceCalls.length, 0, "Case 2 must issue 0 callService calls");
  }

  // Case 3: "study lamp" must NEVER control a living-room lamp whose stale entity_id is `light.study_lamp`
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.study_lamp",
          state: "off",
          attributes: { friendly_name: "客厅台灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.study_lamp", { device_id: "d3", device_name: "客厅台灯", room: "客厅" }]]),
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ name: "study lamp" }, { service: "turn_on", service_data: {} }, "r2_c3"),
      "study lamp vs 客厅-registered light.study_lamp",
    );
    assert.equal(serviceCalls.length, 0, "Case 3 must issue 0 callService calls");
  }

  // Case 4: "客厅落地灯" and arbitrary modified names like "客厅窗边灯" must NEVER fall back to the sole "客厅台灯"
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.living_desk_lamp",
          state: "off",
          attributes: { friendly_name: "客厅台灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.living_desk_lamp", { device_id: "d4", device_name: "客厅台灯", room: "客厅" }]]),
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ name: "客厅落地灯" }, { service: "turn_on", service_data: {} }, "r2_c4_zh"),
      "客厅落地灯 vs 客厅台灯",
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ name: "living room floor lamp" }, { service: "turn_on", service_data: {} }, "r2_c4_en"),
      "living room floor lamp vs 客厅台灯",
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ name: "客厅窗边灯" }, { service: "turn_on", service_data: {} }, "r3_c4_window"),
      "客厅窗边灯 vs 客厅台灯",
    );
    assert.equal(serviceCalls.length, 0, "Case 4 + 客厅窗边灯 must issue 0 callService calls");

    // Positive check: pure generic "客厅灯" still resolves the sole light in 客厅
    const okGeneric = await home.controlByName({ name: "客厅灯" }, { service: "turn_on", service_data: {} }, "r2_pos_generic");
    assert.equal("receipt" in okGeneric ? okGeneric.receipt.status : okGeneric.status, "verified");
    assert.equal(serviceCalls.length, 1);
    assert.equal(serviceCalls[0]!.entityId, "light.living_desk_lamp");
  }

  // Case 5 (Round 3): floor-qualified room "一楼客厅" must NEVER control "二楼客厅" device
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.f2_living_lamp",
          state: "off",
          attributes: { friendly_name: "二楼客厅台灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.f2_living_lamp", { device_id: "d6", device_name: "二楼客厅台灯", room: "二楼客厅" }]]),
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ room: "一楼客厅", name: "台灯" }, { service: "turn_on", service_data: {} }, "r3_c5_room"),
      "room=一楼客厅 vs 二楼客厅台灯",
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ name: "一楼客厅台灯" }, { service: "turn_on", service_data: {} }, "r3_c5_name"),
      "一楼客厅台灯 vs 二楼客厅台灯",
    );
    assert.equal(serviceCalls.length, 0, "Floor-qualified room mismatch must issue 0 callService calls");
  }

  // Case 6 (Round 3): "储物间" must NEVER control "衣帽间" device
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.closet_main",
          state: "off",
          attributes: { friendly_name: "衣帽间灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.closet_main", { device_id: "d7", device_name: "衣帽间灯", room: "衣帽间" }]]),
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ room: "储物间", name: "灯" }, { service: "turn_on", service_data: {} }, "r3_c6_room"),
      "room=储物间 vs 衣帽间灯",
    );
    await expectRejectedOrNeedsSelection(
      () => home.controlByName({ name: "储物间灯" }, { service: "turn_on", service_data: {} }, "r3_c6_name"),
      "储物间灯 vs 衣帽间灯",
    );
    assert.equal(serviceCalls.length, 0, "储物间 vs 衣帽间 must issue 0 callService calls");
  }

  // Positive check: "study lamp" still controls a genuine study-registered `light.study_lamp`
  {
    const { home, serviceCalls } = await makeHome(
      [
        {
          entity_id: "light.study_lamp",
          state: "off",
          attributes: { friendly_name: "台灯", supported_color_modes: ["brightness"] },
          last_changed: "2026-12-08T14:00:00Z",
          last_updated: "2026-12-08T14:00:00Z",
        },
      ],
      new Map([["light.study_lamp", { device_id: "d5", device_name: "书房台灯", room: "书房" }]]),
    );
    const okStudy = await home.controlByName({ name: "study lamp" }, { service: "turn_on", service_data: {} }, "r2_pos_study");
    assert.equal("receipt" in okStudy ? okStudy.receipt.status : okStudy.status, "verified");
    assert.equal(serviceCalls.length, 1);
    assert.equal(serviceCalls[0]!.entityId, "light.study_lamp");
  }
});

test("16. Round2 P1-A VoiceTaskCoordinator delivers subsequent queued updates even when the first fails and surfaces failures", async () => {
  const attempted: Array<{ taskId: string; message: string; behavior: "steer" | "followUp" }> = [];
  const notices: Array<{ id: string; spokenText: string; contextNote?: string }> = [];
  const receipts: string[] = [];
  let releaseBind!: () => void;
  let finishTask!: () => void;
  const bindGate = new Promise<void>((resolve) => {
    releaseBind = resolve;
  });
  const finishGate = new Promise<void>((resolve) => {
    finishTask = resolve;
  });

  const coordinator = new VoiceTaskCoordinator({
    runTask: async (_prompt, hooks) => {
      await bindGate;
      forwardVoiceTaskStep(hooks, { taskId: "rt_p1a_1", phase: "running", summary: "Agent started" });
      await finishGate;
      return { answer: "邮件草稿已生成", taskId: "rt_p1a_1" };
    },
    cancelRunningTask: async () => true,
    sendRunningTaskMessage: async (taskId, message, behavior) => {
      attempted.push({ taskId, message, behavior });
      if (message === "改发给李四") {
        throw Object.assign(new Error("steer rejected by host"), {
          stage: "agent.steer",
          code: "ERR_STEER_REJECTED",
        });
      }
      return "queued";
    },
    onNotice: (n) => notices.push({ id: n.id, spokenText: n.spokenText, contextNote: n.contextNote }),
    onContextNote: (note) => receipts.push(note),
  });

  const sub = await coordinator.submit("起草季度邮件");
  assert.equal(sub.status, "running_in_background");
  await wait(15); // runEntered=true, runtimeTaskId still undefined

  const q1 = await coordinator.sendMessage("改发给李四", "steer");
  const q2 = await coordinator.sendMessage("顺便抄送王五", "followUp");
  assert.equal(q1.status, "queued");
  assert.equal(q2.status, "queued");

  releaseBind();
  await wait(25);
  finishTask();
  await wait(25);

  assert.deepEqual(
    attempted,
    [
      { taskId: "rt_p1a_1", message: "改发给李四", behavior: "steer" },
      { taskId: "rt_p1a_1", message: "顺便抄送王五", behavior: "followUp" },
    ],
    "First queued update rejection must NEVER silently drop subsequent queued updates",
  );
  const snap = coordinator.inspect("rt_p1a_1");
  assert.equal(snap?.pendingMessageFailures?.length, 1);
  assert.equal(snap?.pendingMessageFailures?.[0]?.message, "改发给李四");
  assert.match(snap?.pendingMessageFailures?.[0]?.reason ?? "", /ERR_STEER_REJECTED/);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.spokenText, /未能送达/);
  assert.match(receipts[0] ?? "", /Undelivered Updates \(1\).*改发给李四.*ERR_STEER_REJECTED/);
});

test("17. Round2 P1-B Standby fallback provider.error after response.create preserves raw stage/code and fallback deliveryEvidence", async () => {
  const audio = makeMockAudio();
  const slots = new Map<string, string>();
  const runtime = new VoiceRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    defaultLanguage: () => "zh-CN",
    // Primary standby HTTP TTS returns 0 bytes (ERR_TTS_EMPTY_AUDIO, silentCompletion=true)
    fetch: (async () => new Response(new Uint8Array(0), { status: 200 })) as typeof globalThis.fetch,
    // Realtime fallback connects, sends response.create, then provider emits `provider.error` (`realtime_503`)
    connect: async () => {
      const s = new MockSocket();
      const origWrite = s.write.bind(s);
      s.write = async (value: string | Uint8Array) => {
        await origWrite(value);
        if (typeof value === "string") {
          const parsed = JSON.parse(value) as { type?: string };
          if (parsed.type === "session.update") {
            setTimeout(() => {
              s.push({ type: "session.created", session: { id: "oa_fb_err" } });
              s.push({ type: "session.updated", session: { id: "oa_fb_err" } });
            }, 5);
          } else if (parsed.type === "response.create") {
            setTimeout(() => {
              s.push({
                type: "error",
                error: {
                  code: "realtime_503",
                  message: "upstream realtime overload",
                },
              });
            }, 10);
          }
        }
      };
      return s;
    },
    onState() {},
  });

  try {
    runtime.configure("sk-test-openai");
    const res = await runtime.announceProactive({
      id: "p1_b_provider_err",
      spokenText: "降级补播 provider.error 透传验证",
    });
    assert.equal(res.completed, false);
    assert.equal(res.channel, "standby_muted_broadcast");
    assert.equal(
      res.error?.stage,
      "provider.error",
      `Expected raw stage provider.error, got ${res.error?.stage}`,
    );
    assert.equal(
      res.error?.code,
      "realtime_503",
      `Expected raw code realtime_503, got ${String(res.error?.code)}`,
    );
    assert.match(res.error?.reason ?? "", /upstream realtime overload/);
    assert.equal(res.deliveryEvidence?.noticeId, "p1_b_provider_err");
    assert.equal(
      res.deliveryEvidence?.silentCompletion,
      false,
      "Fallback failure must use fallback attempt evidence, NEVER reuse primary silentCompletion=true",
    );
    assert.equal(res.deliveryEvidence?.interruptedReason, "realtime_503");
  } finally {
    runtime.close();
  }
});

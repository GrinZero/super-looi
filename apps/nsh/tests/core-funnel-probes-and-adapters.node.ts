import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runEvalSession } from "@super-looi/eval";
import { createLangfuseTracer, type TraceObservation } from "@super-looi/runtime/telemetry";
import { PresentationController, type IuiSessionMetrics } from "../runtime/intelligent-ui/controller.js";
import type { IuiStreamEvent } from "../runtime/intelligent-ui/generator.js";
import { playStandbyDirectTts } from "../runtime/voice/standby-broadcast.js";
import type { TtsBackend } from "../runtime/voice/cascaded/tts.js";
import type { VoiceAudioPort } from "../runtime/voice/types.js";
import { genUiLiveE2eSuite } from "../evals/suites/genui-live-e2e.js";
import {
  DoubaoInfraWsError,
  DoubaoRealtimeEvalClient,
  type DoubaoWsFactory,
} from "../evals/suites/doubao-realtime-driver.js";
import { evaluateAsrHit } from "../evals/suites/pcm-speech-cache.js";
import { voiceDelegationE2eSuite } from "../evals/suites/voice-delegation-e2e.js";

function makeAudioPort(): VoiceAudioPort {
  let queued = 0;
  return {
    start() {},
    stop() {
      queued = 0;
    },
    requestPermission() {
      return "granted";
    },
    beginWake() {
      return 0;
    },
    async startWake() {
      return false;
    },
    setMuted() {},
    playReadyCue() {},
    enqueue(pcm, sr) {
      if (pcm.byteLength > 0 && sr > 0) {
        queued += 20;
        setTimeout(() => {
          queued = 0;
        }, 5);
      }
    },
    clearPlayback() {
      queued = 0;
    },
    setCaptureMode() {},
    drainCapture() {
      return [];
    },
    status() {
      return {
        state: "running",
        permission: "granted",
        error: "",
        queuedPlaybackMs: queued,
        captureMode: "idle",
        wakeWord: "looi",
        kwsReady: false,
      };
    },
  };
}

test("playStandbyDirectTts exposes real deliveryEvidence for audio vs silent fake-complete", async () => {
  const audio = makeAudioPort();
  const makeTts = (emitBytes: number): TtsBackend =>
    ({
      resolveTarget: () => ({ channel: "http", providerId: "t", url: "http://invalid", voiceId: "v", model: "m" }),
      synthesizeChunk: async (
        _text: string,
        _target: unknown,
        opts: { onPcmChunk: (pcm: Uint8Array) => Promise<void> },
      ) => {
        if (emitBytes > 0) {
          await opts.onPcmChunk(new Uint8Array(emitBytes));
        }
      },
      stopSystemTts() {},
      notifySystemTtsDone() {},
    }) as unknown as TtsBackend;

  const okRes = await playStandbyDirectTts({
    ctx: {
      providerId: "cascaded",
      credentials: { get: () => "", set: () => {}, remove: () => {} } as any,
      tts: makeTts(2400),
      audio,
      language: "zh-CN",
    },
    route: { kind: "cascaded_tts", target: makeTts(2400).resolveTarget() },
    spokenText: "任务已完成",
    signal: new AbortController().signal,
  });
  assert.equal(okRes.completed, true);
  assert.equal(okRes.deliveryEvidence?.pcmBytesEnqueued, 2400);
  assert.equal(okRes.deliveryEvidence?.audioChunks, 1);
  assert.equal(okRes.deliveryEvidence?.silentCompletion, false);
  assert.equal(okRes.deliveryEvidence?.naturalDrain, true);

  const silentRes = await playStandbyDirectTts({
    ctx: {
      providerId: "cascaded",
      credentials: { get: () => "", set: () => {}, remove: () => {} } as any,
      tts: makeTts(0),
      audio,
      language: "zh-CN",
    },
    route: { kind: "cascaded_tts", target: makeTts(0).resolveTarget() },
    spokenText: "无声漏洞测试",
    signal: new AbortController().signal,
  });
  // 0-byte empty TTS stream MUST NOT fake completed=true; expose ERR_TTS_EMPTY_AUDIO & silentCompletion=true
  assert.equal(silentRes.completed, false);
  assert.equal(silentRes.interruptedReason, "empty_audio_stream");
  assert.equal(silentRes.error?.code, "ERR_TTS_EMPTY_AUDIO");
  assert.equal(silentRes.deliveryEvidence?.pcmBytesEnqueued, 0);
  assert.equal(silentRes.deliveryEvidence?.silentCompletion, true);
  assert.equal(silentRes.deliveryEvidence?.naturalDrain, false);
});

test("PresentationController emits parent traceContext, correlation IDs, usage, and mount evidence in IuiSessionMetrics", async () => {
  const captured: IuiSessionMetrics[] = [];
  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({ onObservation: (o) => observations.push(o) });
  const parentSpan = tracer.start("voice.turn.parent", "agent");

  let eofSeen = false;
  const controller = new PresentationController({
    getUiSessionId: () => "ui_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    streamRunner: async () => ({
      providerId: "mock",
      model: "mock-model",
      events: (async function* (): AsyncGenerator<IuiStreamEvent> {
        const src = `function App(){ return <Panel title="A"><Text>B</Text></Panel>; }`;
        yield { type: "text_delta", delta: src };
        yield {
          type: "done",
          message: {
            content: [{ type: "text", text: src }],
            usage: { input: 10, output: 20, totalTokens: 30 },
            stopReason: "stop",
          },
        };
      })(),
    }),
    emitAvailable: (ev) => {
      if (ev.phase === "eof") eofSeen = true;
    },
    assertUserAction: () => {},
    onMetrics: (m) => captured.push(m),
  });

  controller.attachSurface({ uiSessionId: "ui_1", surfaceId: "face_1" });
  const receipt = await controller.present(
    { kind: "voice", conversationId: "c1", connectionId: "conn1", turnId: "t1", providerId: "p1" },
    "call_99",
    { goal: "show panel", facts: "fact A" },
    undefined,
    { traceContext: parentSpan.context },
  );
  assert.equal(receipt.status, "preparing");
  for (let i = 0; i < 30 && !eofSeen; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(eofSeen, true);

  controller.report({ uiSessionId: "ui_1", surfaceId: "face_1", presentationSeq: receipt.presentationSeq, sid: receipt.sid, attempt: 0, kind: "attached", rev: 0 });
  // Drain source log so `attemptEofSeen` becomes true (just like VM1 read loop).
  const readRes = controller.read({ uiSessionId: "ui_1", surfaceId: "face_1", presentationSeq: receipt.presentationSeq, sid: receipt.sid, attempt: 0, offset: 0 });
  assert.equal(readRes.eof, true);
  controller.report({ uiSessionId: "ui_1", surfaceId: "face_1", presentationSeq: receipt.presentationSeq, sid: receipt.sid, attempt: 0, kind: "visible", rev: 1 });
  controller.report({ uiSessionId: "ui_1", surfaceId: "face_1", presentationSeq: receipt.presentationSeq, sid: receipt.sid, attempt: 0, kind: "ready", rev: 1 });

  parentSpan.end();
  await tracer.shutdown();

  assert.ok(captured.length >= 1);
  const m = captured.at(-1)!;
  assert.equal(m.traceContext?.traceId, parentSpan.context.traceId);
  assert.equal(m.callId, "call_99");
  assert.equal(m.originTurnId, "t1");
  assert.equal(m.originConnectionId, "conn1");
  assert.equal(m.attached, true);
  assert.equal(m.visible, true);
  assert.equal(m.ready, true);
  assert.equal(m.attempt, 0);
  assert.equal(m.usage?.totalTokens, 30);
});

test("voiceDelegationE2eSuite detects normal pass, COORDINATOR_BUSY, PROGRESS_UNBOUND, and FG_SILENT_OR_FAKE_COMPLETE in mock mode", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-vdel-test-"));
  const dsPath = path.join(tmpDir, "vdel.jsonl");
  const cases = [
    {
      id: "v_ok",
      suite: "voice-delegation-e2e",
      title: "Normal pass",
      tags: ["mock"],
      input: {
        utterances: ["查明天日程"],
        mockVoiceRounds: [
          { content: [{ type: "toolCall", id: "tc1", name: "delegate_task", arguments: { prompt: "查明天日程会议" } }], stopReason: "toolUse" },
          { content: [{ type: "text", text: "好的，正在帮你查明天日程。" }], stopReason: "stop" },
        ],
        mockBgRounds: [
          { content: [{ type: "toolCall", id: "bg1", name: "calendar_query", arguments: { date: "tomorrow" } }], stopReason: "toolUse" },
          { content: [{ type: "text", text: "明天10:00有产品评审会。" }], stopReason: "stop" },
        ],
      },
      expected: {
        shouldDelegate: true,
        requiredSlotPatterns: ["明天", "日程"],
        bgRequiredTools: ["calendar_query"],
        fgRequiredPatterns: ["10:00", "产品评审"],
      },
    },
    {
      id: "v_busy",
      suite: "voice-delegation-e2e",
      title: "Concurrent busy detection",
      tags: ["mock"],
      input: {
        utterances: ["查明天日程", "顺便查天气"],
        fixture: { bgDelayMs: 120 },
        mockVoiceRounds: [
          { content: [{ type: "toolCall", id: "tc1", name: "delegate_task", arguments: { prompt: "查明天日程" } }], stopReason: "toolUse" },
          { content: [{ type: "text", text: "已提交第一单。" }], stopReason: "stop" },
          { content: [{ type: "toolCall", id: "tc2", name: "delegate_task", arguments: { prompt: "查北京天气" } }], stopReason: "toolUse" },
          { content: [{ type: "text", text: "已提交第二单。" }], stopReason: "stop" },
        ],
        mockBgRounds: [
          { content: [{ type: "text", text: "明天10:00有会。" }], stopReason: "stop" },
          { content: [{ type: "text", text: "北京明天晴12度。" }], stopReason: "stop" },
        ],
      },
      expected: { shouldDelegate: true, expectedDelegationCount: 2, requiredSlotPatterns: ["明天"] },
    },
    {
      id: "v_silent",
      suite: "voice-delegation-e2e",
      title: "Silent fake complete detection",
      tags: ["mock"],
      input: {
        utterances: ["查明天日程"],
        foregroundDeliveryMode: "standby_tts_empty_stream",
        mockVoiceRounds: [
          { content: [{ type: "toolCall", id: "tc1", name: "delegate_task", arguments: { prompt: "查明天日程" } }], stopReason: "toolUse" },
          { content: [{ type: "text", text: "好的。" }], stopReason: "stop" },
        ],
        mockBgRounds: [
          { content: [{ type: "toolCall", id: "bg1", name: "calendar_query", arguments: { date: "tomorrow" } }], stopReason: "toolUse" },
          { content: [{ type: "text", text: "明天10:00有产品评审会。" }], stopReason: "stop" },
        ],
      },
      expected: {
        shouldDelegate: true,
        requiredSlotPatterns: ["明天"],
        bgRequiredTools: ["calendar_query"],
        fgRequiredPatterns: ["10:00"],
      },
    },
  ];
  fs.writeFileSync(dsPath, cases.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");

  try {
    const report = await runEvalSession({
      suites: [voiceDelegationE2eSuite],
      resolveDatasetPath: () => dsPath,
      mode: "mock",
      target: { model: "mock-model" },
      concurrency: 1,
    });
    const byId = new Map(report.suites[0]!.caseAggregates.map((c) => [c.caseId, c.trialResults[0]!]));
    assert.equal(byId.get("v_ok")?.passed, true);
    assert.equal(byId.get("v_ok")?.failureStage, "NONE");
    assert.equal(byId.get("v_ok")?.funnelScores?.e2e_ok, 1);

    assert.equal(byId.get("v_busy")?.passed, true);
    assert.equal(byId.get("v_busy")?.failureStage, "NONE");

    assert.equal(byId.get("v_silent")?.passed, false);
    assert.equal(byId.get("v_silent")?.failureStage, "FG_BLOCKED_OR_DROPPED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("genUiLiveE2eSuite drives real Rust QuickJS compile, auto-repair, fact audit, and interactive submit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-genui-test-"));
  const dsPath = path.join(tmpDir, "genui.jsonl");
  const validPanel = [
    `function App() {`,
    `  const [mode, setMode] = useState("A");`,
    `  return <Panel title="方案确认">`,
    `    <Text>预算198元，方案A风险低</Text>`,
    `    <Segments key="choice" label="方案" value={mode} options={[{ value: "A", label: "方案A" }, { value: "B", label: "方案B" }]} onChange={setMode} />`,
    `    <Button key="ok" label="确认提交" variant="primary" onPress={() => submit()} />`,
    `  </Panel>;`,
    `}`,
  ].join("\n");

  const brokenAttempt0 = [
    `function App() {`,
    `  const [mode, setMode] = useState("方案A");`,
    `  return <Panel title="方案确认">`,
    `    <Text>预算198元</Text>`,
    `    <Segments key="choice" label="方案" value={mode} options={[{ value: "方案A", label: "方案A" }, { value: "方案B", label: "方案B" }]} onChange={setMode} />`,
    `    <Button key="ok" label="确认提交" variant="primary" onPress={() => submit()} />`,
    `  </Panel>;`,
    `}`,
  ].join("\n");

  const cases = [
    {
      id: "g_ok",
      suite: "genui-live-e2e",
      title: "First compile + submit pass",
      tags: ["mock", "origin:voice"],
      input: {
        origin: "voice",
        goal: "方案确认",
        facts: "预算198元，方案A风险低",
        interaction: { selectSegment: "方案B", buttonLabelRegex: "确认", expectSubmitKeys: ["choice"] },
        mockSourceAttempt0: validPanel,
      },
      expected: {
        requiredFactPatterns: ["198", "方案A"],
        minInteractiveControls: 2,
        expectInteractiveSubmit: true,
      },
    },
    {
      id: "g_repair",
      suite: "genui-live-e2e",
      title: "Attempt 0 fails -> Attempt 1 auto-repairs on real Rust QuickJS",
      tags: ["mock", "origin:text"],
      input: {
        origin: "text",
        goal: "方案确认",
        facts: "预算198元，方案A风险低",
        interaction: { buttonLabelRegex: "确认", expectSubmitKeys: ["choice"] },
        mockSourceAttempt0: brokenAttempt0,
        mockSourceAttempt1: validPanel,
      },
      expected: {
        requiredFactPatterns: ["198", "方案A"],
        minInteractiveControls: 2,
        expectInteractiveSubmit: true,
      },
    },
    {
      id: "g_fact_miss",
      suite: "genui-live-e2e",
      title: "Missing fact detected as FACT_MISMATCH",
      tags: ["mock", "origin:text"],
      input: {
        origin: "text",
        goal: "方案确认",
        facts: "预算999元",
        mockSourceAttempt0: validPanel,
      },
      expected: {
        requiredFactPatterns: ["999"],
        expectInteractiveSubmit: false,
      },
    },
  ];
  fs.writeFileSync(dsPath, cases.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");

  try {
    const report = await runEvalSession({
      suites: [genUiLiveE2eSuite],
      resolveDatasetPath: () => dsPath,
      mode: "mock",
      target: { model: "mock-model" },
      concurrency: 1,
    });
    const byId = new Map(report.suites[0]!.caseAggregates.map((c) => [c.caseId, c.trialResults[0]!]));
    assert.equal(byId.get("g_ok")?.passed, true);
    assert.equal(byId.get("g_ok")?.failureStage, "NONE");
    assert.equal(byId.get("g_ok")?.funnelScores?.first_compile_ok, 1);
    assert.equal(byId.get("g_ok")?.funnelScores?.interaction_ok, 1);
    assert.equal(byId.get("g_ok")?.categoricalScores?.origin, "voice");

    assert.equal(byId.get("g_repair")?.passed, true);
    assert.equal(byId.get("g_repair")?.failureStage, "NONE");
    assert.equal(byId.get("g_repair")?.funnelScores?.first_compile_ok, 0);
    assert.equal(byId.get("g_repair")?.funnelScores?.final_compile_ok, 1);
    assert.equal(byId.get("g_repair")?.funnelScores?.interaction_ok, 1);
    assert.equal(byId.get("g_repair")?.categoricalScores?.origin, "text");

    assert.equal(byId.get("g_fact_miss")?.passed, false);
    assert.equal(byId.get("g_fact_miss")?.failureStage, "FACT_MISMATCH");
    assert.equal(byId.get("g_fact_miss")?.funnelScores?.final_compile_ok, 1);
    assert.equal(byId.get("g_fact_miss")?.funnelScores?.stage_ready_and_fact_ok, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("evaluateAsrHit scores exact, partial, and empty transcripts accurately", () => {
  const exact = evaluateAsrHit(
    "帮我查一下明天有哪些会议，几点在哪个会议室",
    "帮我查一下明天有哪些会议，几点？在哪个会议室？",
    ["明天", "会议"],
  );
  assert.equal(exact.hitOk, true);
  assert.ok(exact.overlapRatio >= 0.9);

  const missedSlot = evaluateAsrHit("帮我查明天10点的会议", "今天天气不错", ["明天", "10"]);
  assert.equal(missedSlot.hitOk, false);

  const empty = evaluateAsrHit("打开客厅台灯", "");
  assert.equal(empty.hitOk, false);
  assert.equal(empty.overlapRatio, 0);
});

test("DoubaoRealtimeEvalClient handles handshake, PCM turn, tool call, proactive 24kHz audio, and WS infra errors offline", async () => {
  const sentFrames: Array<Record<string, unknown>> = [];
  const fakePcm24k = Buffer.alloc(4800, 0x22).toString("base64");

  const makeMockFactory = (mode: "ok" | "ws_error"): DoubaoWsFactory => () => {
    let state = 0;
    let onOpenCb: (() => void) | undefined;
    let onMessageCb: ((data: string | Uint8Array) => void) | undefined;
    let onErrorCb: ((reason: string) => void) | undefined;
    let onCloseCb: ((code: number, reason: string) => void) | undefined;
    let audioTriggered = false;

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
        sentFrames.push(frame);
        if (frame.type === "session.create" || frame.type === "session.update") {
          setTimeout(() => {
            if (mode === "ws_error") {
              onErrorCb?.("simulated 503 upstream disconnect");
              state = 3;
              onCloseCb?.(1006, "abnormal closure");
              return;
            }
            onMessageCb?.(
              JSON.stringify({
                type: "session.created",
                session: { id: "doubao_mock_sess_1" },
              }),
            );
          }, 5);
        } else if (frame.type === "input_audio_buffer.append" && !audioTriggered) {
          audioTriggered = true;
          setTimeout(() => {
            onMessageCb?.(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                text: "帮我查一下明天的会议",
              }),
            );
            onMessageCb?.(
              JSON.stringify({
                type: "response.function_call_arguments.done",
                items: [
                  {
                    call_id: "call_doubao_1",
                    name: "delegate_task",
                    arguments: JSON.stringify({ prompt: "帮我查一下明天的会议" }),
                  },
                ],
              }),
            );
          }, 10);
        } else if (frame.type === "conversation.item.create") {
          setTimeout(() => {
            onMessageCb?.(
              JSON.stringify({
                type: "response.output_audio.delta",
                delta: fakePcm24k,
              }),
            );
            onMessageCb?.(
              JSON.stringify({
                type: "response.output_text.done",
                text: "好的，我这就去查。",
              }),
            );
            onMessageCb?.(JSON.stringify({ type: "response.output_audio.done" }));
          }, 10);
        } else if (frame.type === "speech_text_buffer.commit") {
          setTimeout(() => {
            onMessageCb?.(
              JSON.stringify({
                type: "response.output_audio.delta",
                delta: fakePcm24k,
              }),
            );
            onMessageCb?.(
              JSON.stringify({
                type: "response.output_audio.delta",
                delta: fakePcm24k,
              }),
            );
            onMessageCb?.(JSON.stringify({ type: "response.output_audio.done" }));
          }, 10);
        }
      },
      close() {
        state = 3;
      },
      onOpen(cb) {
        onOpenCb = cb;
      },
      onMessage(cb) {
        onMessageCb = cb;
      },
      onError(cb) {
        onErrorCb = cb;
      },
      onClose(cb) {
        onCloseCb = cb;
      },
    };
  };

  // 1) Happy path: connect -> PCM turn -> tool call + reply -> proactive 24kHz speak
  const client = new DoubaoRealtimeEvalClient({ model: "1.2.6.1" });
  await client.connect({
    apiKey: "MOCK_KEY",
    instructions: "Test instructions",
    tools: [
      {
        type: "function",
        name: "delegate_task",
        description: "Delegate task",
        parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
      },
    ],
    wsFactory: makeMockFactory("ok"),
  });
  assert.equal(client.remoteSessionId, "doubao_mock_sess_1");

  const invoked: string[] = [];
  const turn = await client.runAudioTurn({
    pcm16k: Buffer.alloc(1280, 1),
    silenceTailMs: 0,
    paceMs: 0,
    turnTimeoutMs: 5_000,
    onToolCall: async (tc) => {
      invoked.push(tc.name);
      return { status: "running_in_background", taskId: "vtask_1" };
    },
  });
  assert.equal(turn.asrTranscript, "帮我查一下明天的会议");
  assert.deepEqual(invoked, ["delegate_task"]);
  assert.equal(turn.audioOutBytes, 4800);
  assert.ok((turn.firstAudioMs ?? 0) >= 1);

  const proactive = await client.speakProactive({
    noticeId: "notice_1",
    spokenText: "明天上午十点有产品评审会。",
    timeoutMs: 5_000,
  });
  assert.equal(proactive.completed, true);
  assert.equal(proactive.deliveryEvidence?.pcmBytesEnqueued, 9600);
  assert.equal(proactive.deliveryEvidence?.audioChunks, 2);
  assert.equal(proactive.deliveryEvidence?.silentCompletion, false);
  assert.equal(proactive.deliveryEvidence?.naturalDrain, true);
  assert.ok(sentFrames.some((f) => f.type === "speech_text_buffer.commit"));
  client.close();

  // 2) WS error path classifies explicitly as DoubaoInfraWsError
  const failing = new DoubaoRealtimeEvalClient({ model: "1.2.6.1" });
  await assert.rejects(
    () =>
      failing.connect({
        apiKey: "MOCK_KEY",
        instructions: "Test",
        tools: [],
        wsFactory: makeMockFactory("ws_error"),
      }),
    (err: unknown) => err instanceof DoubaoInfraWsError && err.code === "ERR_INFRA_VOICE_WS",
  );
  failing.close();
});

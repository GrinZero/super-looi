import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { VaultCredentialStore, createLooiModelsRegistry } from "@super-looi/runtime/agent/llm-providers";
import { createLangfuseTracer, type TraceObservation } from "@super-looi/runtime/telemetry";
import type { Vault } from "../runtime/vault.js";
import type { CascadedPausePreset } from "../runtime/voice/credentials.js";
import { AsrBackend, CascadedStageError } from "../runtime/voice/cascaded/asr.js";
import { BargeInController, pauseExtraMs } from "../runtime/voice/cascaded/barge-in.js";
import { runCascadedLlmTurn, trimCascadedHistory } from "../runtime/voice/cascaded/llm-turn.js";
import { cascadedLlmGenerationAttributes } from "../runtime/voice/cascaded/trace.js";
import { normalizeHypothesisText, PreemptiveTurnManager } from "../runtime/voice/cascaded/preemptive.js";
import { createVoiceToolDefinitions, type VoiceToolDefinition } from "../runtime/voice/tools/definitions.js";
import type { VoiceAudioPort } from "../runtime/voice/types.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeVault(llmBaseUrl = "http://127.0.0.1:1/v1"): Vault {
  const slots = new Map<string, string>([
    [
      "model",
      JSON.stringify({
        version: 3,
        deviceId: "dev1",
        conversationId: "conv1",
        tiers: { main: { providerId: "custom", modelId: "fast-model", authType: "api_key" } },
        custom: { api: "openai-completions", baseUrl: llmBaseUrl, modelId: "fast-model" },
        credentials: { custom: { type: "api_key", key: "sk-test-key" } },
      }),
    ],
  ]);
  return { get: (k) => slots.get(k) ?? "", set: (k, v) => void slots.set(k, v), remove: (k) => void slots.delete(k) };
}

function makeAudio(overrides: Partial<VoiceAudioPort> = {}): { audio: VoiceAudioPort; gains: number[] } {
  const gains: number[] = [];
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 0,
    startWake: async () => true,
    stop: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    setPlaybackGain: (g) => { gains.push(g); },
    drainCapture: () => [],
    status: () => ({ state: "running", permission: "granted", error: "", queuedPlaybackMs: 0, captureMode: "cascaded", wakeWord: "", kwsReady: true }),
    ...overrides,
  };
  return { audio, gains };
}

async function withMockLlmServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void | Promise<void>,
): Promise<string> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    await handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}/v1`;
}

test("pauseExtraMs and BargeInController patient grace period and mid-call preset update", async (t) => {
  assert.equal(pauseExtraMs("fast"), 0);
  assert.equal(pauseExtraMs("balanced"), 400);
  assert.equal(pauseExtraMs("patient"), 1_000);

  let preset: CascadedPausePreset = "patient";
  let fastInterrupts = 0;
  const { audio, gains } = makeAudio();
  const ctrl = new BargeInController({
    audio,
    isDisposed: () => false,
    getPausePreset: () => preset,
    onFastInterrupt: () => { fastInterrupts++; },
    onSystemBargeStop: () => {},
    onDuckError: (err) => { throw err; },
  });
  t.after(() => ctrl.clear(false));

  // Patient preset gives 2600 ms total, so a 1700 ms backchannel is NOT falsely fast-interrupted.
  ctrl.onSpeechStart("turn_1", true);
  assert.equal(gains.at(-1), 0.2512);
  await sleep(1_700);
  assert.equal(fastInterrupts, 0);
  const { snapshot, ignoreShortNoise } = ctrl.takeUtteranceSnapshot(1_700);
  assert.equal(ignoreShortNoise, false);
  assert.equal(snapshot?.fastInterrupted, false);
  assert.deepEqual(ctrl.classifyTranscribedUtterance(snapshot, "嗯，好的", 1_700, true), { action: "resume_playback" });
  assert.equal(gains.at(-1), 1.0);

  // Mid-call updatePausePreset("fast") while already past 1600 ms fires immediately.
  ctrl.onSpeechStart("turn_2", true);
  await sleep(1_650);
  assert.equal(fastInterrupts, 0);
  ctrl.updatePausePreset("fast");
  assert.equal(fastInterrupts, 1);
  ctrl.clear(true);

  // Mid-call updatePausePreset("fast") before 1600 ms shortens the remaining timer.
  preset = "patient";
  ctrl.onSpeechStart("turn_3", true);
  await sleep(1_100);
  ctrl.updatePausePreset("fast");
  await sleep(600);
  assert.equal(fastInterrupts, 2);
});

test("BargeInController pre-playback over-speech defers duck/stop until onPlaybackStarted", async (t) => {
  let systemStops = 0;
  let duckErrors = 0;
  let shouldThrowDuck = false;
  const { audio, gains } = makeAudio({
    setPlaybackGain: (g) => {
      if (shouldThrowDuck) throw new Error("duck failed");
      gains.push(g);
    },
  });
  const ctrl = new BargeInController({
    audio,
    isDisposed: () => false,
    onFastInterrupt: () => {},
    onSystemBargeStop: () => { systemStops++; },
    onDuckError: () => { duckErrors++; },
  });
  t.after(() => ctrl.clear(false));

  ctrl.onSpeechStart("turn_pre_duck", true, false);
  assert.equal(gains.length, 0);
  ctrl.onPlaybackStarted(true);
  assert.deepEqual(gains, [0.2512]);
  const snap1 = ctrl.takeUtteranceSnapshot(500).snapshot;
  assert.deepEqual(ctrl.classifyTranscribedUtterance(snap1, "好的", 500, true), { action: "resume_playback" });
  assert.deepEqual(gains, [0.2512, 1.0]);

  ctrl.onSpeechStart("turn_pre_sys", false, false);
  assert.equal(systemStops, 0);
  ctrl.onPlaybackStarted(false);
  assert.equal(systemStops, 1);
  assert.equal(ctrl.takeUtteranceSnapshot(500).snapshot?.fastInterrupted, true);

  shouldThrowDuck = true;
  ctrl.onSpeechStart("turn_pre_err", true, false);
  ctrl.onPlaybackStarted(true);
  assert.equal(duckErrors, 1);
});

test("AsrBackend.prewarmLocal invokes prewarmLocalAsr only in local mode", () => {
  let prewarms = 0;
  let mode: "local" | "cloud" = "local";
  const { audio } = makeAudio({ prewarmLocalAsr: () => { prewarms++; } });
  const asr = new AsrBackend({
    audio,
    config: () => ({
      asrMode: mode,
      cloudAsrBaseUrl: "",
      cloudAsrApiKey: "",
      cloudAsrModel: "",
      llmOverride: null,
      ttsSource: "system",
      ttsVoiceId: "",
      ttsCustomBaseUrl: "",
      ttsCustomApiKey: "",
      ttsCustomModel: "",
      pausePreset: "balanced",
      streamingSubtitleEnabled: false,
    }),
  });
  asr.prewarmLocal();
  mode = "cloud";
  asr.prewarmLocal();
  assert.equal(prewarms, 1);
});

test("createVoiceToolDefinitions forwards external AbortSignal with AbortSignal.any and fallback cleanup", async (t) => {
  let receivedSignal: AbortSignal | undefined;
  const defs = createVoiceToolDefinitions({
    sessionId: "sess-1",
    pluginTools: [
      {
        name: "slow_plugin_tool",
        description: "Test tool",
        parametersJsonSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        execute: async (_args, ctx) => {
          receivedSignal = ctx.signal;
          await new Promise<void>((resolve, reject) => {
            if (ctx.signal.aborted) return reject(new Error("aborted"));
            ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
          return { ok: true };
        },
      },
    ],
  });
  const tool = defs.find((d) => d.schema.name === "slow_plugin_tool");
  assert.ok(tool);
  const controller1 = new AbortController();
  const p1 = tool.execute({ q: "a" }, "c1", controller1.signal);
  await sleep(15);
  assert.equal(receivedSignal?.aborted, false);
  controller1.abort(new Error("user_cancelled"));
  await assert.rejects(p1, /aborted/);
  assert.equal(receivedSignal?.aborted, true);

  // Fallback path when AbortSignal.any is unavailable: forwards abort and cleans up listener.
  const origAny = AbortSignal.any;
  Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
  t.after(() => Object.defineProperty(AbortSignal, "any", { configurable: true, value: origAny }));

  let removedCount = 0;
  const rawController = new AbortController();
  const origRemove = rawController.signal.removeEventListener.bind(rawController.signal);
  rawController.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removedCount++;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];

  const fastDefs = createVoiceToolDefinitions({
    sessionId: "sess-2",
    pluginTools: [
      {
        name: "fast_plugin_tool",
        description: "Fast",
        parametersJsonSchema: { type: "object", properties: {}, required: [] },
        execute: async (_args, ctx) => {
          receivedSignal = ctx.signal;
          return { done: !ctx.signal.aborted };
        },
      },
    ],
  });
  const fastTool = fastDefs.find((d) => d.schema.name === "fast_plugin_tool");
  assert.ok(fastTool);
  const out = await fastTool.execute({}, "c2", rawController.signal);
  assert.deepEqual(out, { done: true });
  assert.equal(removedCount, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    fastTool.execute({}, "c3", preAborted.signal),
    (err: { code?: string }) => err.code === "ERR_TOOL_ABORTED",
  );
});

test("trimCascadedHistory enforces message count and char budget while keeping latest turn", () => {
  assert.deepEqual(trimCascadedHistory(undefined), []);
  assert.deepEqual(trimCascadedHistory([{ role: "user", content: "   " }]), []);

  const many = Array.from({ length: 30 }, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `msg_${i}`,
  }));
  const trimmedCount = trimCascadedHistory(many, 4, 10_000);
  assert.deepEqual(trimmedCount.map((m) => m.content), ["msg_26", "msg_27", "msg_28", "msg_29"]);

  const charConstrained = trimCascadedHistory(
    [
      { role: "user", content: "old-12345" },
      { role: "assistant", content: "mid-12345" },
      { role: "user", content: "new-1" },
    ],
    24,
    15,
  );
  assert.deepEqual(charConstrained.map((m) => m.content), ["mid-12345", "new-1"]);

  const oversizedLast = trimCascadedHistory(
    [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "x".repeat(100) },
    ],
    24,
    20,
  );
  assert.equal(oversizedLast.length, 1);
  assert.equal(oversizedLast[0]?.content.length, 100);
});

test("runCascadedLlmTurn executes tools in parallel preserving order, forwards AbortSignal, and honors deferToolCallsUntil", async (t) => {
  let round = 0;
  let secondRoundMessages: Array<{ role?: string; tool_call_id?: string; content?: unknown }> = [];
  const baseUrl = await withMockLlmServer(t, (_req, res, body) => {
    round++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (round % 2 === 1) {
      res.write(`data: ${JSON.stringify({ id: `c_${round}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: "call_a", type: "function", function: { name: "tool_a", arguments: "{\"id\":1}" } },
        { index: 1, id: "call_b", type: "function", function: { name: "tool_b", arguments: "{\"id\":2}" } },
      ] }, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      secondRoundMessages = (body.messages ?? []) as typeof secondRoundMessages;
      res.write(`data: ${JSON.stringify({ id: `c_${round}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "并行完成。" }, finish_reason: "stop" }] })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const vault = makeVault(baseUrl);
  const registry = createLooiModelsRegistry(new VaultCredentialStore(vault));
  const seenSignals: AbortSignal[] = [];
  const toolEvents: string[] = [];
  let minStart = Infinity;
  let maxEnd = 0;
  const toolParam = (name: string) => ({ type: "function" as const, name, description: name, parameters: { type: "object" as const, properties: { id: { type: "number" } }, required: ["id"], additionalProperties: false as const } });

  const parallelTools: VoiceToolDefinition[] = [
    {
      schema: toolParam("tool_a"),
      execute: async (_args, _callId, signal) => {
        minStart = Math.min(minStart, Date.now());
        toolEvents.push("start:a");
        if (signal) seenSignals.push(signal);
        await sleep(140);
        toolEvents.push("end:a");
        maxEnd = Math.max(maxEnd, Date.now());
        return { order: "first" };
      },
      formatError: String,
    },
    {
      schema: toolParam("tool_b"),
      execute: async (_args, _callId, signal) => {
        minStart = Math.min(minStart, Date.now());
        toolEvents.push("start:b");
        if (signal) seenSignals.push(signal);
        await sleep(90);
        toolEvents.push("end:b");
        maxEnd = Math.max(maxEnd, Date.now());
        return { order: "second" };
      },
      formatError: String,
    },
  ];

  const res = await runCascadedLlmTurn({
    userText: "查两个", language: "zh-CN", llmOverride: { providerId: "custom", modelId: "fast-model" },
    vault, modelsRegistry: registry, tools: parallelTools, signal: new AbortController().signal, onTextDelta: () => {},
  });
  const toolWallMs = maxEnd - minStart;
  assert.equal(res.toolCallsExecuted, 2);
  assert.equal(res.text, "并行完成。");
  assert.deepEqual(toolEvents, ["start:a", "start:b", "end:b", "end:a"]);
  assert.ok(toolWallMs < 200, `expected ~140ms parallel tool wall time, got ${toolWallMs}ms`);
  assert.equal(seenSignals.length, 2);
  const toolResults = secondRoundMessages.filter((m) => m.role === "tool");
  assert.deepEqual(toolResults.map((m) => m.tool_call_id), ["call_a", "call_b"]);

  // AbortSignal propagation aborts in-flight tool execution cleanly.
  round = 0;
  const abortController = new AbortController();
  let abortedToolSignal: AbortSignal | undefined;
  const abortableTools: VoiceToolDefinition[] = [
    {
      schema: toolParam("tool_a"),
      execute: async (_args, _callId, signal) => {
        abortedToolSignal = signal;
        abortController.abort();
        return {};
      },
      formatError: String,
    },
    { schema: toolParam("tool_b"), execute: async () => ({}), formatError: String },
  ];
  await assert.rejects(
    runCascadedLlmTurn({
      userText: "中断工具", language: "zh-CN", llmOverride: { providerId: "custom", modelId: "fast-model" },
      vault, modelsRegistry: registry, tools: abortableTools, signal: abortController.signal, onTextDelta: () => {},
    }),
    (err: unknown) => err instanceof CascadedStageError && err.stage === "llm.stream" && err.code === "ERR_LLM_ABORTED",
  );
  assert.equal(abortedToolSignal?.aborted, true);

  // deferToolCallsUntil: blocks until "abort", throwing ERR_LLM_ABORTED with zero tool side effects.
  round = 0;
  let sideEffects = 0;
  let resolveGate!: (d: "proceed" | "abort") => void;
  const gate = new Promise<"proceed" | "abort">((r) => { resolveGate = r; });
  const abortTools: VoiceToolDefinition[] = [
    { schema: toolParam("tool_a"), execute: async () => { sideEffects++; return {}; }, formatError: String },
    { schema: toolParam("tool_b"), execute: async () => { sideEffects++; return {}; }, formatError: String },
  ];
  const turnPromise = runCascadedLlmTurn({
    userText: "测试门控", language: "zh-CN", llmOverride: { providerId: "custom", modelId: "fast-model" },
    vault, modelsRegistry: registry, tools: abortTools, signal: new AbortController().signal, deferToolCallsUntil: gate, onTextDelta: () => {},
  });
  await sleep(40);
  assert.equal(sideEffects, 0);
  resolveGate("abort");
  await assert.rejects(
    turnPromise,
    (err: unknown) => err instanceof CascadedStageError && err.stage === "llm.stream" && err.code === "ERR_LLM_ABORTED",
  );
  assert.equal(sideEffects, 0);
});

test("PreemptiveTurnManager normalizes text, flushes buffered/gap deltas on match, and aborts on mismatch", async () => {
  assert.equal(normalizeHypothesisText("  Hello, 世界！？（测试）~ "), "hello世界测试");

  const mgr = new PreemptiveTurnManager();
  let gateOutcome: string | undefined;
  let emitDelta!: (d: string) => void;
  let finishRun!: (r: { text: string; toolCallsExecuted: number; providerId: string; modelId: string }) => void;

  mgr.start("今天天气怎么样？", ({ deferToolCallsUntil, onTextDelta }) => {
    emitDelta = onTextDelta;
    void deferToolCallsUntil.then((d) => { gateOutcome = d; });
    return new Promise((resolve) => { finishRun = resolve; });
  });
  assert.equal(mgr.activeHypothesis, "今天天气怎么样？");

  emitDelta("今天");
  emitDelta("天气");
  const matched = mgr.resolve("  今天天气怎么样 ");
  assert.equal(matched.matched, true);
  assert.equal(mgr.activeHypothesis, undefined);
  assert.deepEqual(matched.bufferedDeltas, ["今天", "天气"]);

  // Gap delta emitted after resolve() and before attachDeltaListener() is flushed on attach without duplicating bufferedDeltas.
  emitDelta("不错");
  const liveSeen: string[] = [];
  matched.attachDeltaListener((d) => liveSeen.push(d));
  emitDelta("。");
  assert.deepEqual(liveSeen, ["不错", "。"]);

  await sleep(0);
  assert.equal(gateOutcome, "proceed");
  finishRun({ text: "今天天气不错。", toolCallsExecuted: 0, providerId: "custom", modelId: "fast" });
  assert.equal((await matched.resultPromise).text, "今天天气不错。");

  // Mismatch aborts controller, resolves gate "abort", and suppresses late deltas.
  let mismatchSignal: AbortSignal | undefined;
  let mismatchGate: string | undefined;
  let mismatchEmit!: (d: string) => void;
  mgr.start("Open the LIGHT!", ({ signal, deferToolCallsUntil, onTextDelta }) => {
    mismatchSignal = signal;
    mismatchEmit = onTextDelta;
    void deferToolCallsUntil.then((d) => { mismatchGate = d; });
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new CascadedStageError("llm.stream", "aborted", { code: "ERR_LLM_ABORTED" })), { once: true });
    });
  });
  mismatchEmit("Ignored");
  const mismatch = mgr.resolve("Close the light");
  assert.equal(mismatch.matched, false);
  assert.equal(mismatchSignal?.aborted, true);
  await sleep(0);
  assert.equal(mismatchGate, "abort");
  assert.equal(mgr.activeHypothesis, undefined);
});

test("cascadedLlmGenerationAttributes and runCascadedLlmTurn record stopReason, toolCallsCount, and usage_reported", async (t) => {
  const attrs = cascadedLlmGenerationAttributes(
    { id: "fast-model", api: "openai-completions", provider: "custom", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as any,
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "tc_1", name: "get_time", arguments: {} }],
      api: "openai-completions",
      provider: "custom",
      model: "fast-model",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: Date.now(),
    } as any,
    Date.now(),
  );
  assert.equal(attrs["langfuse.observation.metadata.stopReason"], "toolUse");
  assert.equal(attrs["langfuse.observation.metadata.toolCallsCount"], 1);
  assert.equal(attrs["langfuse.observation.metadata.usage_reported"], true);

  let round = 0;
  const llmBaseUrl = await withMockLlmServer(t, async (_req, res) => {
    round++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (round === 1) {
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ping_tool", arguments: "{}" } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "现在是下午三点。" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });

  const observations: TraceObservation[] = [];
  const tracer = createLangfuseTracer({ onObservation: (obs) => observations.push(obs) });
  t.after(async () => { await tracer.shutdown(); });

  const vault = makeVault(llmBaseUrl);
  const store = new VaultCredentialStore(vault);
  const registry = createLooiModelsRegistry(store);
  const rootSpan = tracer.start("voice.session", "span", { traceId: "", traceName: "voice.session", sessionId: "casc-1" });
  const tools: VoiceToolDefinition[] = [
    {
      schema: {
        type: "function",
        name: "ping_tool",
        description: "ping",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      execute: async () => ({ ok: true }),
      formatError: String,
    },
  ];

  const turn = await runCascadedLlmTurn({
    userText: "几点了",
    language: "zh-CN",
    llmOverride: null,
    vault,
    modelsRegistry: registry,
    tools,
    signal: new AbortController().signal,
    tracer,
    traceContext: rootSpan.context,
    onTextDelta: () => {},
  });
  rootSpan.end();
  await tracer.flush();

  assert.equal(turn.stopReason, "stop");
  assert.equal(turn.toolCallsExecuted, 1);
  const llmEnded = observations.filter((obs) => obs.name === "cascaded.llm" && obs.endedAt !== undefined);
  assert.equal(llmEnded.length, 2);
  assert.equal(llmEnded[0]?.attributes["langfuse.observation.metadata.stopReason"], "toolUse");
  assert.equal(llmEnded[0]?.attributes["langfuse.observation.metadata.toolCallsCount"], 1);
  assert.equal(llmEnded[1]?.attributes["langfuse.observation.metadata.stopReason"], "stop");
  assert.equal(llmEnded[1]?.attributes["langfuse.observation.metadata.toolCallsCount"], 0);
});

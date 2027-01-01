import assert from "node:assert/strict";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { VaultCredentialStore, createLooiModelsRegistry } from "@super-looi/runtime/agent/llm-providers";
import type { Vault } from "../runtime/vault.js";
import { VoiceCredentialStore } from "../runtime/voice/credentials.js";
import { AsrBackend, ensureWavBytes } from "../runtime/voice/cascaded/asr.js";
import { generateThinkingTonePcm24k, sanitizeSpeakableText, SpeechChunker } from "../runtime/voice/cascaded/chunker.js";
import { runCascadedLlmTurn } from "../runtime/voice/cascaded/llm-turn.js";
import { CascadedVoiceSession } from "../runtime/voice/cascaded/session.js";
import { TtsBackend, resamplePcm16LeMono } from "../runtime/voice/cascaded/tts.js";
import type { VoiceToolDefinition } from "../runtime/voice/tools/definitions.js";
import type { CascadedAudioEvent, VoiceAudioPort } from "../runtime/voice/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function makeVault(initial: Record<string, string> = {}): Vault {
  const slots = new Map<string, string>(Object.entries(initial));
  return { get: (k) => slots.get(k) ?? "", set: (k, v) => void slots.set(k, v), remove: (k) => void slots.delete(k) };
}

function setupVault(ttsBaseUrl: string, llmBaseUrl: string): Vault {
  return makeVault({
    model: JSON.stringify({
      version: 3, deviceId: "dev1", conversationId: "conv1",
      tiers: { main: { providerId: "custom", modelId: "fast-model", authType: "api_key" } },
      custom: { api: "openai-completions", baseUrl: llmBaseUrl, modelId: "fast-model" },
      credentials: { custom: { type: "api_key", key: "sk-llm-eval" }, xiaomi: { type: "api_key", key: "sk-mimo-eval" } },
    }),
    voice: JSON.stringify({
      providerId: "cascaded", apiKeys: { openai: "sk-oai-eval" },
      cascaded: {
        asrMode: "local", ttsSource: "custom", ttsCustomBaseUrl: ttsBaseUrl, ttsCustomApiKey: "sk-tts-eval",
        ttsCustomModel: "tts-1", pausePreset: "fast", streamingSubtitleEnabled: true,
      },
    }),
  });
}

function makeAudioHarness() {
  let queuedPlaybackMs = 0, enqueuedBytes = 0, firstEnqueueMs = 0;
  const events: CascadedAudioEvent[] = [];
  let transcribeHandler: (wav: Uint8Array, rate: number) => Promise<string> = async () => "";
  const pushEvent = (partial: Partial<CascadedAudioEvent> & { kind: string }) => {
    events.push({ pcm: new Uint8Array(0), durationMs: 0, rms: 0.3, text: "", isEndpoint: false, stage: "", reason: "", utteranceId: "", charOffset: 0, charLength: 0, cancelled: false, ...partial });
  };
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted", start: () => {}, beginWake: () => 0, startWake: async () => true,
    stop: () => { queuedPlaybackMs = 0; },
    enqueue: (pcm) => {
      if (firstEnqueueMs === 0 && pcm.byteLength > 0) firstEnqueueMs = performance.now();
      enqueuedBytes += pcm.byteLength; queuedPlaybackMs += pcm.byteLength / 48;
    },
    clearPlayback: () => { queuedPlaybackMs = 0; },
    setMuted: () => {}, setCaptureMode: () => {}, playReadyCue: () => {}, setPlaybackGain: () => {},
    drainCascadedEvents: () => events.splice(0),
    transcribeLocal: (wav, rate) => transcribeHandler(wav, rate),
    drainCapture: () => [],
    status: () => ({ state: "running", permission: "granted", error: "", queuedPlaybackMs, captureMode: "cascaded", wakeWord: "", kwsReady: true }),
  };
  return {
    audio, pushEvent,
    resetEnqueueMark: () => { firstEnqueueMs = 0; enqueuedBytes = 0; },
    get firstEnqueueMs() { return firstEnqueueMs; },
    get enqueuedBytes() { return enqueuedBytes; },
    drainAllPlayback: () => { queuedPlaybackMs = 0; },
    setTranscribeHandler: (fn: (wav: Uint8Array, rate: number) => Promise<string>) => { transcribeHandler = fn; },
  };
}

async function withServer(t: TestContext, handler: Parameters<typeof createServer>[0]): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections?.(); return new Promise<void>((r) => server.close(() => r())); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return `http://127.0.0.1:${addr.port}`;
}

test("(a) Post-ASR latency eval: Preemptive HIT vs MISS with streaming partial overlap", async (t) => {
  let llmRequests = 0, ttsReqMs = 0, speculativeToolCalls = 0;
  let activePromptMode: "hit" | "miss" = "hit";

  const baseUrl = await withServer(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ content?: string }> };
    if (req.url?.endsWith("/audio/speech")) {
      if (ttsReqMs === 0) ttsReqMs = performance.now();
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(new Uint8Array(240 * 48));
      return;
    }
    llmRequests++;
    const userMsg = String(body.messages?.at(-1)?.content ?? "");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sendSse = (delta: Record<string, unknown>, finish?: string) => {
      res.write(`data: ${JSON.stringify({ id: `c_${llmRequests}`, object: "chat.completion.chunk", choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`);
    };
    await sleep(140);
    if (res.destroyed || res.writableEnded) return;
    if (activePromptMode === "miss" && userMsg.includes("客厅空调")) {
      sendSse({ content: "正在为您打开客厅空调。", tool_calls: [{ index: 0, id: "tc_spec", type: "function", function: { name: "control_ac", arguments: "{}" } }] }, "tool_calls");
    } else if (activePromptMode === "miss") {
      sendSse({ content: "今天北京晴朗，适合出门散步。" }, "stop");
    } else {
      sendSse({ content: "明天北京晴空万里，适合出门散步。" }, "stop");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const h = makeAudioHarness();
  const vault = setupVault(`${baseUrl}/v1`, `${baseUrl}/v1`);
  const store = new VoiceCredentialStore(vault);
  const patches: Array<{ transcript?: string; phase?: string }> = [];
  let firstTextDeltaMs = 0;

  const session = new CascadedVoiceSession({
    config: store.cascadedConfig, credentials: store, vault, initialLanguage: "zh-CN", audio: h.audio,
    pluginVoiceTools: [{
      name: "control_ac", description: "Control AC", parametersJsonSchema: { type: "object", properties: {}, required: [] },
      execute: async () => { speculativeToolCalls++; return { ok: true }; },
    }],
    onStatePatch: (p) => {
      patches.push(p);
      if (firstTextDeltaMs === 0 && typeof p.transcript === "string" && p.transcript.length > 0) firstTextDeltaMs = performance.now();
    },
    onSessionComplete: () => {},
    onSessionError: (msg) => assert.fail(`unexpected session error: ${msg}`),
  });
  t.after(() => session.dispose("immediate"));
  await session.open();

  let finalAsrDoneMs = 0;
  h.setTranscribeHandler(async () => { await sleep(60); finalAsrDoneMs = performance.now(); return "明天北京天气怎么样？"; });
  h.pushEvent({ kind: "speech_start" });
  h.pushEvent({ kind: "streaming_partial", text: "明天北京天气怎么样", isEndpoint: true });
  await sleep(140);
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 900 });
  for (let i = 0; i < 120 && h.enqueuedBytes === 0; i++) await sleep(5);
  assert.ok(h.enqueuedBytes > 0, "HIT turn must produce audio");

  const asrToTextMs = firstTextDeltaMs - finalAsrDoneMs;
  const asrToTtsReqMs = ttsReqMs - finalAsrDoneMs;
  const ttsToAudioMs = h.firstEnqueueMs - ttsReqMs;
  const asrToAudioMs = h.firstEnqueueMs - finalAsrDoneMs;
  console.log(`[EVAL:e2e-hit] asrToTextMs=${asrToTextMs.toFixed(2)} asrToTtsReqMs=${asrToTtsReqMs.toFixed(2)} ttsToAudioMs=${ttsToAudioMs.toFixed(2)} asrToAudioMs=${asrToAudioMs.toFixed(2)} llmRequests=${llmRequests}`);

  for (let i = 0; i < 40 && patches.at(-1)?.phase !== "listening"; i++) {
    h.drainAllPlayback();
    await sleep(10);
  }
  assert.equal(patches.at(-1)?.phase, "listening");

  activePromptMode = "miss";
  h.resetEnqueueMark();
  ttsReqMs = 0; firstTextDeltaMs = 0;
  const patchesBeforeMiss = patches.length;
  let missAsrDoneMs = 0;
  h.setTranscribeHandler(async () => { await sleep(60); missAsrDoneMs = performance.now(); return "今天北京天气怎么样"; });
  h.pushEvent({ kind: "speech_start" });
  h.pushEvent({ kind: "streaming_partial", text: "帮我打开客厅空调", isEndpoint: true });
  await sleep(140);
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 900 });
  for (let i = 0; i < 120 && h.enqueuedBytes === 0; i++) await sleep(5);
  assert.ok(h.enqueuedBytes > 0, "MISS fallback turn must produce audio");
  const missAsrToAudioMs = h.firstEnqueueMs - missAsrDoneMs;
  const missPatches = patches.slice(patchesBeforeMiss);
  assert.equal(speculativeToolCalls, 0, "mismatched hypothesis MUST NOT execute deferred tool calls");
  assert.ok(!missPatches.some((p) => typeof p.transcript === "string" && p.transcript.includes("客厅空调")), "mismatched hypothesis MUST NOT emit premature transcript");
  assert.ok(missPatches.some((p) => typeof p.transcript === "string" && p.transcript.includes("今天北京晴朗")), "MISS must fall back cleanly");
  console.log(`[EVAL:e2e-miss] missAsrToAudioMs=${missAsrToAudioMs.toFixed(2)} speculativeToolCalls=${speculativeToolCalls}`);

  assert.equal(llmRequests, 3);
  assert.ok(asrToTextMs < 25, `expected post-ASR to first text < 25 ms, got ${asrToTextMs.toFixed(2)} ms`);
  assert.ok(ttsToAudioMs < 8, `expected zero-tick TTS->audio enqueue < 8 ms, got ${ttsToAudioMs.toFixed(2)} ms`);
});

test("(b) Preemptive safety eval: guard skip, assemble context mismatch, barge-in abort, and dispose", async (t) => {
  let toolExecutions = 0, slowHold: (() => void) | undefined;
  let scenario: "guard" | "ctx" | "barge" = "guard";
  const seenSystemPrompts: string[] = [];

  const baseUrl = await withServer(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url?.endsWith("/audio/speech")) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(new Uint8Array(400 * 48));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ content?: string }> };
    seenSystemPrompts.push(String(body.messages?.[0]?.content ?? ""));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (scenario === "guard") {
      res.write(`data: ${JSON.stringify({ id: "g1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "不应播报的抢跑内容。", tool_calls: [{ index: 0, id: "tc_g", type: "function", function: { name: "side_effect_tool", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
    } else if (scenario === "ctx") {
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: seenSystemPrompts.at(-1)?.includes("[PluginCtx]") ? "已带上插件上下文。" : "缺少上下文抢跑。" }, finish_reason: "stop" }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ id: "b1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "这是一段很长的回复内容，" } }] })}\n\n`);
      await new Promise<void>((resolve) => { slowHold = resolve; res.on("close", resolve); });
      if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: "b1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "被打断后不应出现。" }, finish_reason: "stop" }] })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const h = makeAudioHarness();
  const vault = setupVault(`${baseUrl}/v1`, `${baseUrl}/v1`);
  const store = new VoiceCredentialStore(vault);
  let guardActive = true, pluginCtx = "";
  const transcripts: string[] = [];

  const session = new CascadedVoiceSession({
    config: store.cascadedConfig, credentials: store, vault, initialLanguage: "zh-CN", audio: h.audio,
    pluginVoiceTools: [{ name: "side_effect_tool", description: "Side effects", parametersJsonSchema: { type: "object", properties: {}, required: [] }, execute: async () => { toolExecutions++; return { ok: true }; } }],
    evaluateVoiceUserTurn: async () => (guardActive ? { spokenReply: "当前已被守卫拦截。" } : undefined),
    assembleVoiceTurn: async () => ({ contextBlocks: pluginCtx ? [{ id: "p1", text: pluginCtx }] : [] }),
    onStatePatch: (p) => { if (typeof p.transcript === "string") transcripts.push(p.transcript); },
    onSessionComplete: () => {},
    onSessionError: (msg) => assert.fail(`unexpected error: ${msg}`),
  });
  t.after(() => session.dispose("immediate"));
  await session.open();

  h.setTranscribeHandler(async () => "打开所有灯光");
  h.pushEvent({ kind: "speech_start" });
  h.pushEvent({ kind: "streaming_partial", text: "打开所有灯光", isEndpoint: true });
  await sleep(30);
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 600 });
  for (let i = 0; i < 60 && h.enqueuedBytes === 0; i++) await sleep(5);
  assert.equal(toolExecutions, 0);
  assert.ok(!transcripts.some((s) => s.includes("不应播报")));
  assert.ok(transcripts.some((s) => s.includes("当前已被守卫拦截")));

  h.drainAllPlayback();
  await sleep(30);
  scenario = "ctx"; guardActive = false; pluginCtx = "[PluginCtx]";
  h.resetEnqueueMark();
  h.setTranscribeHandler(async () => "查一下日程");
  h.pushEvent({ kind: "speech_start" });
  h.pushEvent({ kind: "streaming_partial", text: "查一下日程", isEndpoint: true });
  await sleep(30);
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 600 });
  for (let i = 0; i < 60 && h.enqueuedBytes === 0; i++) await sleep(5);
  assert.ok(!transcripts.some((s) => s.includes("缺少上下文抢跑")), "non-empty assembleVoiceTurn must invalidate speculative run without plugin context");
  assert.ok(transcripts.some((s) => s.includes("已带上插件上下文")));

  h.drainAllPlayback();
  await sleep(30);
  scenario = "barge"; pluginCtx = "";
  h.resetEnqueueMark();
  h.setTranscribeHandler(async () => "讲一个长故事");
  h.pushEvent({ kind: "speech_start" });
  h.pushEvent({ kind: "streaming_partial", text: "讲一个长故事", isEndpoint: true });
  await sleep(30);
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 600 });
  for (let i = 0; i < 60 && h.enqueuedBytes === 0; i++) await sleep(5);
  h.pushEvent({ kind: "speech_start" });
  h.pushEvent({ kind: "streaming_partial", text: "停下不用说了", isEndpoint: false });
  await sleep(35);
  slowHold?.();
  await sleep(25);
  assert.ok(!transcripts.some((s) => s.includes("被打断后不应出现")));
});

function referenceSanitize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n").replace(/^[ \t]*(?:```|~~~)[^\n]*(?:\n|$)/gm, "").replace(/^[ \t]*(?:[-*_][ \t]*){3,}(?:\n|$)/gm, "")
    .replace(/^[ \t]*\[[^\]]+\]:[ \t]+\S+.*(?:\n|$)/gm, "").replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1").replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "").replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm, "").replace(/^[ \t]*\d+\.[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "").replace(/`([^`\n]*)`/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1").replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1").replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])___([^_\n]+)___(?![\p{L}\p{N}_])/gu, "$1").replace(/(?<![\p{L}\p{N}_])__([^_\n]+)__(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, "$1").replace(/`+/g, "")
    .split("\n").map((line) => line.replace(/[ \t]{2,}/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

test("(c) SpeechChunker (1,000 replies) & sanitizeSpeakableText (10,000 calls) throughput and parity", () => {
  const parityCases = [
    "", "   ", "今天天气真不错，适合出门散步。", "Hello! Temp is 22.5°C, 1,200 people!", "  你好，世界！  ",
    "第一行\n\n第二行", "第一行\n\n\n第二行", "a  b", "a \tb", "  foo \n bar ", "1. 第一条", "1. ", "1.5倍", "- 项目", "+ 项目",
    "---", "> 引用", "# 标题", "C# 编程", "a > b", "a_b_c", "**加粗** *斜体* `code` ~~删~~", "[链接](https://a.com/x)", "![图](a.png)",
    "### 总结\n- 第一项：**重要**，[文档](https://example.com?a=1)\r\n\r\n```ts\nlet a = 1;\n```",
  ];
  for (const s of parityCases) assert.equal(sanitizeSpeakableText(s), referenceSanitize(s), `parity mismatch for ${JSON.stringify(s)}`);

  const plainCases = [
    "今天天气真不错，适合出门散步。",
    "好的，现在是下午三点半，会议在二号楼三层。",
    "Hello! The temperature is 22.5 degrees, and 1,200 people joined.",
    "明天上午九点半记得给张工回个电话，或者发封邮件确认一下进度。",
  ];
  const mdCase = "### 总结\n- 第一项：**重要内容** 与 *斜体*，查看 [文档](https://example.com/a?b=1) 和 `code_id`";

  const t0 = performance.now();
  let sink = 0;
  for (let i = 0; i < 10_000; i++) sink += sanitizeSpeakableText(i % 5 === 0 ? mdCase : plainCases[i % plainCases.length]!).length;
  const sanitizeMs = performance.now() - t0;

  const t1 = performance.now();
  let plainSink = 0;
  for (let i = 0; i < 10_000; i++) plainSink += sanitizeSpeakableText(plainCases[i % plainCases.length]!).length;
  const sanitizePlainMs = performance.now() - t1;

  const sampleReply =
    "你好，今天北京晴空万里，非常适合出门走走。" +
    "我已经帮你核对了今天上午的日程安排，十点整有一个产品评审会，下午两点半和设计团队同步页面改版细节，晚上六点前记得把季度总结发给王总监确认。".repeat(3);
  const tokens: string[] = [];
  for (let i = 0; i < sampleReply.length; i += 3) tokens.push(sampleReply.slice(i, i + 3));

  const chunker = new SpeechChunker();
  let chunkCount = 0;
  const t2 = performance.now();
  for (let i = 0; i < 1_000; i++) {
    chunker.reset();
    for (const tok of tokens) chunkCount += chunker.push(tok).length;
    chunkCount += chunker.flush().length;
  }
  const chunkerMs = performance.now() - t2;

  assert.ok(sink > 0 && plainSink > 0 && chunkCount >= 3_000);
  console.log(`[EVAL:chunker] sanitizeMixed10kMs=${sanitizeMs.toFixed(2)} sanitizePlain10kMs=${sanitizePlainMs.toFixed(2)} chunker1kRepliesMs=${chunkerMs.toFixed(2)}`);
});

test("(d) TtsBackend.resolveTarget (5,000), ensureWavBytes (5,000), and runCascadedLlmTurn setup (500 + 100 cold-vault)", async (t) => {
  const h = makeAudioHarness();
  const coldServerUrl = await withServer(t, async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "好" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  const vault = makeVault({
    model: JSON.stringify({
      version: 3, deviceId: "dev1", conversationId: "conv1",
      tiers: { main: { providerId: "custom", modelId: "fast-model", authType: "api_key" } },
      custom: { api: "openai-completions", baseUrl: `${coldServerUrl}/v1`, modelId: "fast-model" },
      credentials: { custom: { type: "api_key", key: "sk-llm-eval" }, xiaomi: { type: "api_key", key: "sk-mimo-1" } },
    }),
    voice: JSON.stringify({ apiKeys: { openai: "sk-oai-eval" }, cascaded: { ttsSource: "auto", ttsVoiceId: "mimo_default" } }),
  });
  const store = new VoiceCredentialStore(vault);
  const tts = new TtsBackend({ audio: h.audio, vault, credentials: store, config: () => store.cascadedConfig });

  const t0 = performance.now();
  let keySink = 0;
  for (let i = 0; i < 5_000; i++) keySink += tts.resolveTarget().apiKey.length;
  const resolveTtsMs = performance.now() - t0;
  assert.ok(keySink > 0);

  vault.set("model", JSON.stringify({
    version: 3, deviceId: "dev1", conversationId: "conv1",
    tiers: { main: { providerId: "custom", modelId: "fast-model", authType: "api_key" } },
    custom: { api: "openai-completions", baseUrl: `${coldServerUrl}/v1`, modelId: "fast-model" },
    credentials: { custom: { type: "api_key", key: "sk-llm-eval" }, xiaomi: { type: "api_key", key: "sk-mimo-rotated" } },
  }));
  assert.equal(tts.resolveTarget().apiKey, "sk-mimo-rotated");

  const rawPcm = new Uint8Array(16_000);
  for (let i = 0; i < rawPcm.length; i++) rawPcm[i] = i & 0xff;
  const t1 = performance.now();
  let wavBytesTotal = 0;
  for (let i = 0; i < 5_000; i++) wavBytesTotal += ensureWavBytes(rawPcm, 16_000).byteLength;
  const wavMs = performance.now() - t1;
  assert.equal(wavBytesTotal, 5_000 * (44 + rawPcm.byteLength));
  const wrapped = ensureWavBytes(rawPcm, 16_000);
  assert.equal(ensureWavBytes(wrapped, 16_000), wrapped);

  let uploadedWavBytes: Uint8Array | undefined;
  const asr = new AsrBackend({
    audio: h.audio,
    config: () => ({ ...store.cascadedConfig, asrMode: "cloud", cloudAsrApiKey: "sk-asr", cloudAsrBaseUrl: "https://asr.test/v1", cloudAsrModel: "whisper-1" }),
    fetch: async (_u, init) => {
      const file = (init?.body as FormData | undefined)?.get("file") as Blob;
      uploadedWavBytes = new Uint8Array(await file.arrayBuffer());
      return Response.json({ text: "测试" });
    },
  });
  assert.equal(await asr.transcribe(rawPcm, 16_000), "测试");
  assert.deepEqual(uploadedWavBytes?.subarray(44), rawPcm);

  const registry = createLooiModelsRegistry(new VaultCredentialStore(vault));
  let authChecks = 0;
  const instantRegistry = {
    getModel: registry.getModel.bind(registry),
    getProvider: registry.getProvider.bind(registry),
    getAuth: async (...args: Parameters<typeof registry.getAuth>) => { authChecks++; return registry.getAuth(...args); },
    streamSimple: ((model: Parameters<typeof registry.streamSimple>[0]) => {
      const finalMsg = {
        role: "assistant" as const, content: [{ type: "text" as const, text: "好" }], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const, timestamp: Date.now(),
      };
      async function* gen() { yield { type: "text_delta" as const, delta: "好" }; yield { type: "done" as const, message: finalMsg }; }
      return Object.assign(gen(), { result: async () => finalMsg });
    }) as unknown as typeof registry.streamSimple,
  } as unknown as ReturnType<typeof createLooiModelsRegistry>;

  const tools: VoiceToolDefinition[] = Array.from({ length: 12 }, (_, idx) => ({
    schema: { type: "function", name: `tool_${idx}`, description: `Voice tool ${idx}`, parameters: { type: "object", properties: { arg: { type: "string" } }, required: ["arg"], additionalProperties: false } },
    execute: async () => ({ ok: true }), formatError: String,
  }));
  const history = Array.from({ length: 10 }, (_, idx) => ({ role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant", content: `第${idx}轮历史消息。` }));

  const controller = new AbortController();
  const t2 = performance.now();
  for (let i = 0; i < 500; i++) {
    const out = await runCascadedLlmTurn({
      userText: "现在几点", language: "zh-CN", continuingLanguage: true, history, llmOverride: null,
      vault, modelsRegistry: instantRegistry, tools, signal: controller.signal, onTextDelta: () => {},
    });
    assert.equal(out.text, "好");
  }
  const llmSetupMs = performance.now() - t2;
  assert.equal(authChecks, 500, "getAuth must still resolve fresh on every turn for OAuth refresh");

  const t3 = performance.now();
  for (let i = 0; i < 100; i++) {
    const out = await runCascadedLlmTurn({
      userText: "现在几点", language: "zh-CN", continuingLanguage: true, history, llmOverride: null,
      vault, tools, signal: controller.signal, onTextDelta: () => {},
    });
    assert.equal(out.text, "好");
  }
  const coldVaultLlmMs = performance.now() - t3;
  console.log(`[EVAL:micro] resolveTts5kMs=${resolveTtsMs.toFixed(2)} ensureWav5kMs=${wavMs.toFixed(2)} llmTurnSetup500Ms=${llmSetupMs.toFixed(2)} coldVaultLlm100Ms=${coldVaultLlmMs.toFixed(2)}`);
});

test("(e) Zero-copy local ASR direct handoff, batched pollCascadedTick, and thinking-tone / resample throughput", async (t) => {
  const baseUrl = await withServer(t, async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.url?.endsWith("/audio/speech")) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(new Uint8Array(120 * 48));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "zc", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "收到，零拷贝本地识别成功。" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });

  const events: CascadedAudioEvent[] = [];
  let statusCalls = 0;
  let drainCaptureCalls = 0;
  let pollTickCalls = 0;
  let legacyTranscribeCalls = 0;
  const awaitedIds: string[] = [];
  const cancelledIds: string[] = [];
  let queuedPlaybackMs = 0;
  let enqueuedBytes = 0;
  let cascadedConfigSeen = "";

  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 0,
    startWake: async () => true,
    stop: () => { queuedPlaybackMs = 0; },
    enqueue: (pcm) => { enqueuedBytes += pcm.byteLength; queuedPlaybackMs += pcm.byteLength / 48; },
    clearPlayback: () => { queuedPlaybackMs = 0; },
    setMuted: () => {},
    setCaptureMode: () => {},
    setCascadedConfig: (json) => { cascadedConfigSeen = json; },
    playReadyCue: () => {},
    setPlaybackGain: () => {},
    drainCascadedEvents: () => events.splice(0),
    pollCascadedTick: () => {
      pollTickCalls++;
      return { state: "running", error: "", errorCode: "", queuedPlaybackMs, events: events.splice(0) };
    },
    transcribeLocal: async () => {
      legacyTranscribeCalls++;
      return "should-not-run";
    },
    awaitLocalAsr: async (utteranceId) => {
      awaitedIds.push(utteranceId);
      return "打开客厅的灯";
    },
    cancelLocalAsr: (utteranceId) => {
      cancelledIds.push(utteranceId);
    },
    drainCapture: () => {
      drainCaptureCalls++;
      return [];
    },
    status: () => {
      statusCalls++;
      return { state: "running", permission: "granted", error: "", queuedPlaybackMs, captureMode: "cascaded", wakeWord: "", kwsReady: true };
    },
  };

  const vault = setupVault(`${baseUrl}/v1`, `${baseUrl}/v1`);
  const store = new VoiceCredentialStore(vault);
  const transcripts: string[] = [];
  const session = new CascadedVoiceSession({
    config: store.cascadedConfig, credentials: store, vault, initialLanguage: "zh-CN", audio,
    onStatePatch: (p) => { if (typeof p.transcript === "string") transcripts.push(p.transcript); },
    onSessionComplete: () => {},
    onSessionError: (msg) => assert.fail(`unexpected error: ${msg}`),
  });
  t.after(() => session.dispose("immediate"));
  await session.open();

  assert.equal(JSON.parse(cascadedConfigSeen).asrMode, "local", "must forward asrMode=local to native gate");
  const statusAfterOpen = statusCalls;

  events.push({
    kind: "utterance_wav", pcm: new Uint8Array(0), durationMs: 1200, rms: 0.25,
    text: "", isEndpoint: false, stage: "", reason: "", utteranceId: "local_asr_1",
    charOffset: 0, charLength: 0, cancelled: false,
  });
  for (let i = 0; i < 80 && enqueuedBytes === 0; i++) await sleep(5);
  assert.ok(enqueuedBytes > 0, "zero-copy local ASR turn must produce audio");
  assert.deepEqual(awaitedIds, ["local_asr_1"]);
  assert.equal(legacyTranscribeCalls, 0, "zero-copy utteranceId must bypass WAV/Base64 transcribeLocal");
  assert.equal(drainCaptureCalls, 0, "cascaded tick must skip empty drainCapture()");
  assert.ok(pollTickCalls > 0, "cascaded tick must use batched pollCascadedTick()");
  assert.equal(statusCalls - statusAfterOpen, 0, "steady-state tick with pollCascadedTick must make 0 status() calls");
  assert.ok(transcripts.some((s) => s.includes("零拷贝本地识别成功")));

  // Verify short barge-in noise cancels pre-dispatched native local ASR job immediately.
  events.push({
    kind: "speech_start", pcm: new Uint8Array(0), durationMs: 120, rms: 0.2,
    text: "", isEndpoint: false, stage: "", reason: "", utteranceId: "",
    charOffset: 0, charLength: 0, cancelled: false,
  });
  events.push({
    kind: "utterance_wav", pcm: new Uint8Array(0), durationMs: 180, rms: 0.15,
    text: "", isEndpoint: false, stage: "", reason: "", utteranceId: "local_asr_noise",
    charOffset: 0, charLength: 0, cancelled: false,
  });
  for (let i = 0; i < 40 && !cancelledIds.includes("local_asr_noise"); i++) await sleep(5);
  assert.ok(cancelledIds.includes("local_asr_noise"), "ignored short barge-in noise must cancel native local ASR job");

  // Micro-benchmarks for cached thinking tone & Int16Array resampler.
  generateThinkingTonePcm24k(); // warmup
  const t0 = performance.now();
  let toneBytes = 0;
  for (let i = 0; i < 1_000; i++) toneBytes += generateThinkingTonePcm24k().byteLength;
  const tone1kMs = performance.now() - t0;

  const pcm16k = new Uint8Array(16_000 * 2); // 1s @ 16 kHz
  const pcm48k = new Uint8Array(48_000 * 2); // 1s @ 48 kHz
  const t1 = performance.now();
  let resampledBytes = 0;
  for (let i = 0; i < 200; i++) {
    resampledBytes += resamplePcm16LeMono(pcm16k, 16_000, 24_000).byteLength;
    resampledBytes += resamplePcm16LeMono(pcm48k, 48_000, 24_000).byteLength;
  }
  const resample400sMs = performance.now() - t1;
  assert.ok(toneBytes > 0 && resampledBytes > 0);
  console.log(`[EVAL:local-asr-opt] pollTickCalls=${pollTickCalls} extraStatusCalls=${statusCalls - statusAfterOpen} drainCaptureCalls=${drainCaptureCalls} thinkingTone1kMs=${tone1kMs.toFixed(2)} resample400sMs=${resample400sMs.toFixed(2)}`);
});

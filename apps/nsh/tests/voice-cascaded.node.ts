import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { VaultCredentialStore, createLooiModelsRegistry } from "@super-looi/runtime/agent/llm-providers";
import type { Vault } from "../runtime/vault.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import { VoiceCredentialStore } from "../runtime/voice/credentials.js";
import { AsrBackend, CascadedStageError } from "../runtime/voice/cascaded/asr.js";
import { runCascadedLlmTurn } from "../runtime/voice/cascaded/llm-turn.js";
import { emitCascadedSessionFailure } from "../runtime/voice/cascaded/trace.js";
import { CascadedVoiceSession } from "../runtime/voice/cascaded/session.js";
import { TtsBackend, TtsSynthesisQueue } from "../runtime/voice/cascaded/tts.js";
import { LocalTtsRuntime, type LocalTtsNativePort } from "../runtime/local-tts.js";
import type { CascadedAudioEvent, VoiceAudioPort } from "../runtime/voice/types.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeVault(initial: Record<string, string> = {}): Vault {
  const slots = new Map<string, string>(Object.entries(initial));
  return { get: (k) => slots.get(k) ?? "", set: (k, v) => { slots.set(k, v); }, remove: (k) => { slots.delete(k); } };
}

function makeWav(sampleRate: number, samples: number, extraListChunk = false): Uint8Array {
  const dataBytes = samples * 2;
  const extraChunk = extraListChunk ? 12 : 0;
  const out = new Uint8Array(44 + extraChunk + dataBytes);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + extraChunk + dataBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  let pos = 36;
  if (extraListChunk) {
    out.set([0x4c, 0x49, 0x53, 0x54], pos);
    view.setUint32(pos + 4, 4, true);
    out.set([0x49, 0x4e, 0x46, 0x4f], pos + 8);
    pos += 12;
  }
  out.set([0x64, 0x61, 0x74, 0x61], pos);
  view.setUint32(pos + 4, dataBytes, true);
  for (let i = 0; i < samples; i++) view.setInt16(pos + 8 + i * 2, Math.round(Math.sin(i * 0.2) * 8000), true);
  return out;
}

function makeAudioHarness() {
  let state = "running", captureMode = "idle", queuedPlaybackMs = 0, enqueuedBytes = 0, cleared = 0, systemStopped = 0;
  const gains: number[] = [];
  const systemTtsCalls: Array<{ id: string; text: string; lang: string }> = [];
  const events: CascadedAudioEvent[] = [];
  let transcribeHandler: (wav: Uint8Array, rate: number) => Promise<string> = async () => "";
  const pushEvent = (partial: Partial<CascadedAudioEvent> & { kind: string }) => {
    events.push({ pcm: new Uint8Array(0), durationMs: 0, rms: 0.3, text: "", isEndpoint: false, stage: "", reason: "", utteranceId: "", charOffset: 0, charLength: 0, cancelled: false, ...partial });
  };
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => { state = "running"; },
    beginWake: () => 0,
    startWake: async () => true,
    stop: () => { state = "idle"; captureMode = "idle"; queuedPlaybackMs = 0; },
    enqueue: (pcm) => { enqueuedBytes += pcm.byteLength; queuedPlaybackMs += pcm.byteLength / 48; },
    clearPlayback: () => { cleared++; queuedPlaybackMs = 0; },
    setMuted: () => {},
    setCaptureMode: (mode) => { state = "running"; captureMode = mode; },
    playReadyCue: () => {},
    setPlaybackGain: (gain) => { gains.push(gain); },
    drainCascadedEvents: () => events.splice(0),
    transcribeLocal: (wav, rate) => transcribeHandler(wav, rate),
    speakSystemTts: (id, text, lang) => { systemTtsCalls.push({ id, text, lang }); },
    stopSystemTts: () => { systemStopped++; },
    drainCapture: () => [],
    status: () => ({ state, permission: "granted", error: "", queuedPlaybackMs, captureMode, wakeWord: "", kwsReady: true }),
  };
  return {
    audio, gains, systemTtsCalls, pushEvent,
    get systemStopped() { return systemStopped; },
    get enqueuedBytes() { return enqueuedBytes; },
    get cleared() { return cleared; },
    get queuedPlaybackMs() { return queuedPlaybackMs; },
    consumePlaybackMs: (ms: number) => { queuedPlaybackMs = Math.max(0, queuedPlaybackMs - ms); },
    drainAllPlayback: () => { queuedPlaybackMs = 0; },
    setTranscribeHandler: (fn: (wav: Uint8Array, rate: number) => Promise<string>) => { transcribeHandler = fn; },
  };
}

async function withMockServer(handler: Parameters<typeof createServer>[0], fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function setupCascadedVault(ttsBaseUrl: string, llmBaseUrl: string, modelId = "gpt-4o-mini"): Vault {
  return makeVault({
    model: JSON.stringify({
      version: 3, deviceId: "dev1", conversationId: "conv1",
      tiers: { main: { providerId: "custom", modelId, authType: "api_key" } },
      custom: { api: "openai-completions", baseUrl: llmBaseUrl, modelId },
      credentials: { custom: { type: "api_key", key: "sk-llm-secret" } },
    }),
    voice: JSON.stringify({
      providerId: "cascaded",
      cascaded: {
        asrMode: "local", ttsSource: "custom", ttsCustomBaseUrl: ttsBaseUrl, ttsCustomApiKey: "sk-tts-secret",
        ttsCustomModel: "tts-1", pausePreset: "balanced", streamingSubtitleEnabled: true,
      },
    }),
  });
}

test("AsrBackend local error parsing and cloud multipart upload with error stage/code", async () => {
  const h = makeAudioHarness();
  h.setTranscribeHandler(async () => { throw new Error("asr.local:ERR_MODEL_BUSY:worker busy"); });
  const store = new VoiceCredentialStore(makeVault({ voice: JSON.stringify({ cascaded: { asrMode: "local", cloudAsrApiKey: "sk-cloud-asr-9999" } }) }));
  const asr = new AsrBackend({ audio: h.audio, config: () => store.cascadedConfig });

  await assert.rejects(() => asr.transcribe(new Uint8Array(320), 16000), (err: unknown) => err instanceof CascadedStageError && err.stage === "asr.local" && err.code === "ERR_MODEL_BUSY");

  await withMockServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.headers["x-fail"] === "1") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_api_key", message: "bad key sk-cloud-asr-9999" } }));
      return;
    }
    assert.ok(body.includes("RIFF") && body.includes("WAVE"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "打开台灯" }));
  }, async (baseUrl) => {
    store.setCascadedConfig({ asrMode: "cloud", cloudAsrBaseUrl: `${baseUrl}/v1`, cloudAsrModel: "whisper-1" });
    assert.equal(await asr.transcribe(new Uint8Array(640), 16000, { language: "zh-CN" }), "打开台灯");
    const failAsr = new AsrBackend({ audio: h.audio, config: () => store.cascadedConfig, fetch: (u, init) => fetch(u, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-fail": "1" } }) });
    await assert.rejects(
      () => failAsr.transcribe(new Uint8Array(640), 16000),
      (err: unknown) => err instanceof CascadedStageError && err.stage === "asr.cloud" && err.statusCode === 401 && err.code === "invalid_api_key" && !err.message.includes("sk-cloud-asr-9999"),
    );
  });
});

test("MiniMax TTS uses the selected region's model key and saved voice, including provider errors on HTTP 200", async () => {
  const vault = makeVault({ model: JSON.stringify({
    version: 3,
    tiers: { main: { providerId: "minimax" } },
    credentials: {
      "minimax-cn": { type: "api_key", key: "domestic" },
      minimax: { type: "api_key", key: "international" },
    },
  }) });
  const credentials = new VoiceCredentialStore(vault);
  credentials.setCascadedConfig({ ttsSource: "minimax", ttsVoiceId: "Chinese (Mandarin)_Gentleman" });
  let rejected = false;
  const backend = new TtsBackend({
    audio: makeAudioHarness().audio, vault, credentials, config: () => credentials.cascadedConfig,
    fetch: async (url, init) => {
      assert.equal(url, "https://api.minimax.io/v1/t2a_v2");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer international");
      assert.equal(JSON.parse(String(init?.body)).voice_setting.voice_id, credentials.cascadedConfig.ttsVoiceId);
      return Response.json(rejected ? { base_resp: { status_code: 1004, status_msg: "login fail" } } : {
        base_resp: { status_code: 0 }, data: { audio: Buffer.from(makeWav(24000, 240)).toString("hex") },
      });
    },
  });
  const options = { lang: "zh-CN", signal: new AbortController().signal, onPcmChunk: (pcm: Uint8Array) => { assert.equal(pcm.length, 480); } };
  await backend.synthesizeChunk("你好", backend.resolveTarget(), options);
  rejected = true;
  await assert.rejects(() => backend.synthesizeChunk("你好", backend.resolveTarget(), options),
    (err: unknown) => err instanceof CascadedStageError && err.stage === "tts.minimax" && err.code === "1004" && err.message === "login fail");
});

test("TtsBackend MiMo WAV header stripping + resampling, OpenAI PCM streaming, and no silent fallback", async () => {
  const h = makeAudioHarness();
  await withMockServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url?.endsWith("/chat/completions")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { audio: { data: Buffer.from(makeWav(16000, 160, true)).toString("base64") } } }] }));
      return;
    }
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "service_busy", message: "mimo down" } }));
  }, async (baseUrl) => {
    const vault = makeVault({
      model: JSON.stringify({ version: 3, deviceId: "d", conversationId: "c", credentials: { xiaomi: { type: "api_key", key: "sk-mimo-key" } } }),
      voice: JSON.stringify({ cascaded: { ttsSource: "mimo", ttsVoiceId: "mimo_warm" } }),
    });
    const store = new VoiceCredentialStore(vault);
    const tts = new TtsBackend({ audio: h.audio, vault, credentials: store, config: () => store.cascadedConfig, fetch: (_u, init) => fetch(`${baseUrl}/v1/chat/completions`, init) });
    const received: Uint8Array[] = [];
    await tts.synthesizeChunk("你好", tts.resolveTarget(), { lang: "zh-CN", signal: new AbortController().signal, onPcmChunk: (pcm) => received.push(pcm) });
    assert.equal(received.reduce((s, c) => s + c.byteLength, 0), 480);

    const failingTts = new TtsBackend({ audio: h.audio, vault, credentials: store, config: () => store.cascadedConfig, fetch: (_u, init) => fetch(`${baseUrl}/fail`, init) });
    await assert.rejects(
      () => failingTts.synthesizeChunk("你好", failingTts.resolveTarget(), { lang: "zh-CN", signal: new AbortController().signal, onPcmChunk: () => {} }),
      (err: unknown) => err instanceof CascadedStageError && err.stage === "tts.mimo" && err.statusCode === 503 && err.code === "service_busy",
    );
    assert.equal(h.systemTtsCalls.length, 0);
  });

  const oddVault = makeVault({ voice: JSON.stringify({ apiKeys: { openai: "sk-oai" }, cascaded: { ttsSource: "openai" } }) });
  const oddStore = new VoiceCredentialStore(oddVault);
  const oaiTts = new TtsBackend({
    audio: h.audio, vault: oddVault, credentials: oddStore, config: () => oddStore.cascadedConfig,
    fetch: async () => new Response(new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array([1, 2, 3])); ctrl.enqueue(new Uint8Array([4, 5, 6, 7, 8])); ctrl.close(); } }), { status: 200 }),
  });
  const emitted: Uint8Array[] = [];
  await oaiTts.synthesizeChunk("hello", oaiTts.resolveTarget(), { lang: "en-US", signal: new AbortController().signal, onPcmChunk: (pcm) => { assert.equal(pcm.byteLength % 2, 0); emitted.push(pcm); } });
  assert.equal(emitted.reduce((s, c) => s + c.byteLength, 0), 8);
});

test("TtsBackend local offline TTS channel supports auto fallback, PCM24k streaming, abort, and unconfigured errors", async () => {
  const vault = makeVault();
  const store = new VoiceCredentialStore(vault);
  const harness = makeAudioHarness();
  let localReady = false;
  const synthesized: string[] = [];
  const samplePcm = new Uint8Array(4800).fill(7);

  const localTts = {
    isReady: () => localReady,
    async synthesizePcm24k(text: string, opts: { readonly lang?: string; readonly signal: AbortSignal }) {
      synthesized.push(text);
      if (opts.signal.aborted) return { ok: false as const, cancelled: true };
      if (text === "FAIL_SYNTH") {
        return {
          ok: false as const,
          cancelled: false,
          failure: { stage: "local_tts.engine.synthesize", code: "ERR_SYNTH_BOOM", reason: "mock synth failure" },
        };
      }
      return { ok: true as const, pcm24k: samplePcm };
    },
  };

  // 1. Explicit local when not ready throws ERR_LOCAL_TTS_UNCONFIGURED.
  const ttsExplicit = new TtsBackend({
    audio: harness.audio,
    vault,
    credentials: store,
    config: () => ({ ...store.cascadedConfig, ttsSource: "local" }),
    localTts,
  });
  assert.throws(
    () => ttsExplicit.resolveTarget(),
    (error: unknown) => error instanceof CascadedStageError && error.stage === "tts.local" && error.code === "ERR_LOCAL_TTS_UNCONFIGURED",
  );

  // 2. Auto falls back to system when local is not ready, and upgrades to local once ready.
  const ttsAuto = new TtsBackend({
    audio: harness.audio,
    vault,
    credentials: store,
    config: () => ({ ...store.cascadedConfig, ttsSource: "auto" }),
    localTts,
  });
  assert.equal(ttsAuto.resolveTarget().channel, "system");
  localReady = true;
  const resolved = ttsAuto.resolveTarget();
  assert.equal(resolved.channel, "local");
  assert.equal(resolved.stage, "tts.local");
  assert.equal(resolved.canDuck, true);

  // 3. Streams 24 kHz PCM into onPcmChunk.
  const chunks: Uint8Array[] = [];
  await ttsAuto.synthesizeChunk("你好世界", resolved, {
    lang: "zh-CN",
    signal: new AbortController().signal,
    onPcmChunk: (pcm) => chunks.push(pcm),
  });
  assert.deepEqual(synthesized, ["你好世界"]);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.byteLength, samplePcm.byteLength);

  // 4. Structured failure propagates exact code, stage, and reason.
  await assert.rejects(
    () =>
      ttsAuto.synthesizeChunk("FAIL_SYNTH", resolved, {
        lang: "zh-CN",
        signal: new AbortController().signal,
        onPcmChunk: () => {},
      }),
    (error: unknown) =>
      error instanceof CascadedStageError &&
      error.stage === "tts.local" &&
      error.code === "ERR_SYNTH_BOOM" &&
      error.message.includes("local_tts.engine.synthesize"),
  );

  // 5. Aborted signal rejects with ERR_TTS_ABORTED.
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      ttsAuto.synthesizeChunk("被打断", resolved, {
        lang: "zh-CN",
        signal: ac.signal,
        onPcmChunk: () => {},
      }),
    (error: unknown) => error instanceof CascadedStageError && error.stage === "tts.local" && error.code === "ERR_TTS_ABORTED",
  );

  // 6. VoiceCredentialStore.isProviderReady reflects isLocalTtsReady when ttsSource === "local".
  store.setCascadedConfig({ asrMode: "local", ttsSource: "local" });
  assert.equal(store.isProviderReady("cascaded", { isLocalAsrReady: true, isLocalTtsReady: false }), false);
  assert.equal(store.isProviderReady("cascaded", { isLocalAsrReady: true, isLocalTtsReady: true }), true);

  // 7. LocalTtsRuntime.synthesizePcm24k serializes concurrent calls, emits loaded model state, and aborts queued/in-flight calls.
  let loadedPack = "";
  let inFlight = 0;
  let maxConcurrent = 0;
  let cancelCount = 0;
  const order: string[] = [];
  const emittedModels: string[] = [];
  const fakeHost: LocalTtsNativePort = {
    supported: () => true,
    storageDir: () => "/tmp/tts",
    listPacks: () => [
      { id: "zh-vits-theresa", family: "vits", installed: true, complete: true, missingFiles: [], bytesOnDisk: 100 },
    ],
    downloadStatus: () => ({ active: false, packId: "", stage: "", downloadedBytes: 0, totalBytes: 0, errorCode: "", errorReason: "" }),
    modelStatus: () => ({ loaded: Boolean(loadedPack), packId: loadedPack, family: loadedPack ? "vits" : "", sampleRate: 22050, numSpeakers: 804, speaking: false }),
    installPack: async () => ({ ok: true, packId: "zh-vits-theresa" }),
    cancelDownload: () => {},
    removePack: async () => ({ ok: true, packId: "zh-vits-theresa" }),
    loadModel: async (packId) => {
      loadedPack = packId;
      return { ok: true, packId, family: "vits", sampleRate: 22050, numSpeakers: 804 };
    },
    unloadModel: async () => {
      loadedPack = "";
      return { loaded: false, packId: "", family: "", sampleRate: 0, numSpeakers: 0, speaking: false };
    },
    synthesize: async (text) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      order.push(`start:${text}`);
      await new Promise((r) => setTimeout(r, 15));
      order.push(`end:${text}`);
      inFlight -= 1;
      return { ok: true, cancelled: false, pcm24k: new Uint8Array([1, 2, 3, 4]), nativeSampleRate: 22050, durationMs: 10, synthMs: 5, rtf: 0.5 };
    },
    cancel: () => {
      cancelCount += 1;
    },
  };
  const localRuntime = new LocalTtsRuntime({
    host: fakeHost,
    audio: harness.audio,
    onState: (snap) => {
      if (snap.model.loaded) emittedModels.push(snap.model.packId);
    },
  });
  const port = localRuntime.asCascadedTtsPort();
  assert.equal(port.isReady(), true);
  const acQueued = new AbortController();
  const [r1, r2, r3] = await Promise.all([
    port.synthesizePcm24k("第一句", { signal: new AbortController().signal }),
    port.synthesizePcm24k("第二句", { signal: new AbortController().signal }),
    (() => {
      acQueued.abort();
      return port.synthesizePcm24k("已取消", { signal: acQueued.signal });
    })(),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, false);
  assert.equal(r3.ok === false && r3.cancelled, true);
  assert.equal(maxConcurrent, 1, "concurrent synthesizePcm24k calls must be strictly serialized");
  assert.deepEqual(order, ["start:第一句", "end:第一句", "start:第二句", "end:第二句"]);
  assert.ok(emittedModels.includes("zh-vits-theresa"), "loadModel inside synthesizePcm24k must emit updated model state");
  assert.equal(cancelCount, 0);
  localRuntime.dispose();
});

test("TtsSynthesisQueue enforces prefetch concurrency <= 2 and strict in-order emission", async () => {
  const h = makeAudioHarness();
  const vault = makeVault({ voice: JSON.stringify({ cascaded: { ttsSource: "custom", ttsCustomBaseUrl: "https://tts.test/v1" } }) });
  const store = new VoiceCredentialStore(vault);
  let active = 0, maxActive = 0;
  const resolvers = new Map<string, () => void>();
  const tts = new TtsBackend({
    audio: h.audio, vault, credentials: store, config: () => store.cascadedConfig,
    fetch: async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      active++; maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => resolvers.set(body.input, resolve));
      active--;
      return new Response(new Uint8Array([body.input.charCodeAt(0), 0]), { status: 200 });
    },
  });
  const order: string[] = [];
  const queue = new TtsSynthesisQueue(tts, tts.resolveTarget(), { lang: "zh-CN", signal: new AbortController().signal, onChunkPcm: (id, _s, pcm) => order.push(`${id}:${pcm[0]}`) });
  for (const label of ["A", "B", "C", "D", "E"]) queue.enqueue(label, label);
  queue.finish();
  await flush();
  assert.equal(maxActive, 2);
  resolvers.get("B")?.(); await flush(); assert.deepEqual(order, []);
  resolvers.get("A")?.(); await flush(); assert.deepEqual(order.slice(0, 2), ["A:65", "B:66"]);
  for (const key of ["C", "D", "E"]) { while (!resolvers.has(key)) await flush(); resolvers.get(key)?.(); }
  await queue.waitForDrain();
  assert.equal(maxActive, 2);
  assert.deepEqual(order, ["A:65", "B:66", "C:67", "D:68", "E:69"]);
});

test("runCascadedLlmTurn executes multi-round tools, respects llmOverride, and preserves llm.stream error stage/statusCode", async () => {
  let reqCount = 0;
  await withMockServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; messages?: unknown[] };
    reqCount++;
    if (body.model === "fail-429") {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit", message: "rate limited 429" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (reqCount === 1) {
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "control_looi_body", arguments: "{\"action\":\"nod\"}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "好的，我点点头。" }, finish_reason: "stop" }] })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  }, async (baseUrl) => {
    const vault = setupCascadedVault(`${baseUrl}/v1`, `${baseUrl}/v1`, "fast-override");
    const registry = createLooiModelsRegistry(new VaultCredentialStore(vault));
    let bodyCalls = 0, delta = "";
    const res = await runCascadedLlmTurn({
      userText: "点点头", language: "zh-CN", llmOverride: { providerId: "custom", modelId: "fast-override" },
      vault, modelsRegistry: registry, signal: new AbortController().signal, onTextDelta: (d) => { delta += d; },
      tools: [{ schema: { type: "function", name: "control_looi_body", description: "Move", parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"], additionalProperties: false } }, execute: async () => { bodyCalls++; return { ok: true }; }, formatError: (e) => String(e) }],
    });
    assert.equal(bodyCalls, 1);
    assert.equal(res.toolCallsExecuted, 1);
    assert.equal(delta, "好的，我点点头。");

    await assert.rejects(
      () => runCascadedLlmTurn({ userText: "hi", language: "zh-CN", llmOverride: { providerId: "custom", modelId: "fail-429" }, vault, modelsRegistry: registry, signal: new AbortController().signal, onTextDelta: () => {} }),
      (err: unknown) => err instanceof CascadedStageError && err.stage === "llm.stream" && err.statusCode === 429,
    );
  });
});

test("CascadedVoiceSession two-stage barge-in, chunkId truncation writeback, turnId isolation, and verbatim bypass", async (t: TestContext) => {
  const llmRequests: Array<Record<string, unknown>> = [];
  let llmScenario: "two_chunks" | "slow_abort" | "simple_reply" = "two_chunks";
  let slowHoldResolve: (() => void) | undefined;

  await withMockServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (req.url?.endsWith("/audio/speech")) {
      const text = String(body.input ?? "");
      const ms = text.includes("今天天气") ? 200 : text.includes("适合出门") ? 400 : 120;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(new Uint8Array(ms * 48));
      return;
    }
    llmRequests.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sendSse = (delta: string | null, finishReason?: string) => {
      res.write(`data: ${JSON.stringify({ id: "cmpl_1", object: "chat.completion.chunk", choices: [{ index: 0, delta: delta !== null ? { content: delta } : {}, ...(finishReason ? { finish_reason: finishReason } : {}) }] })}\n\n`);
    };
    if (llmScenario === "slow_abort") {
      sendSse("旧回合迟到内容，");
      await new Promise<void>((resolve) => { slowHoldResolve = resolve; res.on("close", resolve); });
      if (!res.writableEnded) sendSse("不应出现。", "stop");
    } else if (llmScenario === "two_chunks") {
      sendSse("今天天气真不错，");
      sendSse("适合出门散步。");
      sendSse(null, "stop");
    } else {
      sendSse("好的，收到。");
      sendSse(null, "stop");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  }, async (baseUrl) => {
    const h = makeAudioHarness();
    const vault = setupCascadedVault(`${baseUrl}/v1`, `${baseUrl}/v1`);
    const store = new VoiceCredentialStore(vault);
    const errors: string[] = [], patches: Array<Record<string, unknown>> = [], hookOrder: string[] = [], history: Array<{ role: string; content: string }> = [];

    const session = new CascadedVoiceSession({
      config: store.cascadedConfig, credentials: store, vault, initialLanguage: "zh-CN", audio: h.audio,
      evaluateVoiceUserTurn: async (text) => { hookOrder.push(`eval:${text}`); return undefined; },
      assembleVoiceTurn: async (text) => { hookOrder.push(`assemble:${text}`); return { contextBlocks: [{ id: "b1", text: "[PluginCtx]" }] }; },
      onConversation: (msgs) => { history.splice(0, history.length, ...msgs); },
      onStatePatch: (p) => patches.push(p), onSessionComplete: () => {}, onSessionError: (m) => errors.push(m),
    });
    t.after(() => session.dispose("immediate"));
    await session.open();

    // 1. Verbatim bypasses LLM & respects quiet hours, including VoiceRuntime.speak/preview.
    let quietHours = true;
    const rtAudio = makeAudioHarness();
    const runtime = new VoiceRuntime({ vault, audio: rtAudio.audio, isQuietHoursNow: () => quietHours, connect: async () => { throw new Error("unused"); }, onState: () => {} });
    runtime.setWakeEnabled(false);
    runtime.selectProvider("cascaded");
    assert.deepEqual(await runtime.speak({ spokenText: "勿扰测试", verbatim: true, respectQuietHours: true }), { completed: false, interruptedReason: "quiet_hours_suppressed" });
    quietHours = false;
    const rtSpeakPromise = runtime.speak({ spokenText: "网关播报。", verbatim: true });
    for (let i = 0; i < 20 && rtAudio.enqueuedBytes === 0; i++) await new Promise((r) => setTimeout(r, 25));
    rtAudio.drainAllPlayback();
    assert.deepEqual(await rtSpeakPromise, { completed: true });
    runtime.stop();

    const noticePromise = new Promise<{ completed: boolean; interruptedReason?: string }>((resolve) => {
      session.enqueueNotice({ id: "v1", spokenText: "洗衣机洗完了。", verbatim: true, onResult: resolve });
    });
    for (let i = 0; i < 15 && h.enqueuedBytes === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(llmRequests.length, 0);
    h.drainAllPlayback();
    assert.deepEqual(await noticePromise, { completed: true });

    // 2. Two-chunk turn + <350ms noise ignore + backchannel resume + mid-chunk-1 truncation writeback.
    h.setTranscribeHandler(async () => "今天天气怎么样");
    h.pushEvent({ kind: "speech_start" });
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 800 });
    for (let i = 0; i < 20 && h.queuedPlaybackMs === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(hookOrder.slice(0, 2), ["eval:今天天气怎么样", "assemble:今天天气怎么样"]);

    let asrCalls = 0;
    h.setTranscribeHandler(async () => { asrCalls++; return "嗯嗯好的"; });
    h.pushEvent({ kind: "speech_start" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.gains.at(-1), 0.2512);
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(320), durationMs: 220 });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(asrCalls, 0);
    assert.equal(h.gains.at(-1), 1.0);

    const clearedBeforeBackchannel = h.cleared;
    h.pushEvent({ kind: "speech_start" });
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 600 });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(asrCalls, 1);
    assert.equal(h.gains.at(-1), 1.0);
    assert.equal(h.cleared, clearedBeforeBackchannel);

    h.consumePlaybackMs(400); // chunk0(200ms) + 50% of chunk1(400ms)
    await new Promise((r) => setTimeout(r, 30));
    llmScenario = "simple_reply";
    h.setTranscribeHandler(async () => "换成明天");
    h.pushEvent({ kind: "speech_start" });
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 700 });
    for (let i = 0; i < 20 && llmRequests.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
    const nextSys = String((llmRequests[1]?.messages as Array<{ role: string; content: string }>)?.[0]?.content ?? "");
    assert.ok(nextSys.includes("[Interrupted Reply]"), `missing Interrupted Reply in: ${nextSys}`);
    assert.ok(nextSys.includes("今天天气真不错，适合出门"), `expected truncated heard prefix in: ${nextSys}`);
    assert.ok(history.some((m) => m.role === "assistant" && m.content === "今天天气真不错，适合出门"));

    // 3. Stop-word silences without LLM call.
    for (let i = 0; i < 20 && h.queuedPlaybackMs === 0; i++) await new Promise((r) => setTimeout(r, 25));
    const countBeforeStop = llmRequests.length;
    h.setTranscribeHandler(async () => "停一下");
    h.pushEvent({ kind: "speech_start" });
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 500 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(llmRequests.length, countBeforeStop);

    // 4. Streaming >= 4 chars fast interrupt & turnId isolation.
    llmScenario = "slow_abort";
    h.setTranscribeHandler(async () => "讲个长故事");
    h.pushEvent({ kind: "speech_start" });
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 600 });
    for (let i = 0; i < 20 && h.queuedPlaybackMs === 0; i++) await new Promise((r) => setTimeout(r, 25));
    const clearedBeforeStream = h.cleared;
    h.pushEvent({ kind: "speech_start" });
    h.pushEvent({ kind: "streaming_partial", text: "帮我查一下", isEndpoint: false });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(h.cleared > clearedBeforeStream, "streaming >=4 chars should fast-interrupt");
    slowHoldResolve?.();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(!patches.some((p) => typeof p.transcript === "string" && p.transcript.includes("不应出现")));

    // 5. >= 1.6 s fast interrupt timeout.
    llmScenario = "two_chunks";
    h.setTranscribeHandler(async () => "再说一遍");
    h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 500 });
    for (let i = 0; i < 20 && h.queuedPlaybackMs === 0; i++) await new Promise((r) => setTimeout(r, 25));
    const clearedBeforeTimeout = h.cleared;
    h.pushEvent({ kind: "speech_start" });
    await new Promise((r) => setTimeout(r, 1_680));
    assert.ok(h.cleared > clearedBeforeTimeout);
    assert.deepEqual(errors, []);
    runtime.close();
  });
});

test("VoiceAudio class this-binding, local ASR standby gating, cross-channel voice reset, and live cascaded config sync", async () => {
  let installed = false;
  let state = "idle";
  let captureMode = "idle";
  let kwsReady = false;
  const nativeConfigs: string[] = [];
  const spoken: string[] = [];

  class StrictVoiceAudio implements VoiceAudioPort {
    private assertThis() { if (!(this instanceof StrictVoiceAudio)) throw new Error("Illegal invocation: not a VoiceAudio"); }
    requestPermission() { this.assertThis(); return "granted"; }
    start() { this.assertThis(); state = "running"; }
    beginWake() { this.assertThis(); return 1; }
    async startWake() { this.assertThis(); state = "running"; captureMode = "kws"; kwsReady = true; return true; }
    stop() { this.assertThis(); state = "idle"; captureMode = "idle"; kwsReady = false; }
    enqueue() { this.assertThis(); }
    clearPlayback() { this.assertThis(); }
    setMuted() { this.assertThis(); }
    setCaptureMode(m: string) { this.assertThis(); state = "running"; captureMode = m; }
    playReadyCue() { this.assertThis(); }
    setCascadedConfig(json: string) { this.assertThis(); nativeConfigs.push(json); }
    drainCascadedEvents(): CascadedAudioEvent[] { this.assertThis(); return []; }
    async transcribeLocal() { this.assertThis(); return "测试本地识别"; }
    speakSystemTts(_id: string, text: string) { this.assertThis(); spoken.push(text); }
    stopSystemTts() { this.assertThis(); }
    startModelDownload() { this.assertThis(); }
    pollModelDownload() { this.assertThis(); installed = true; return JSON.stringify({ state: "ready", downloadedBytes: 10, totalBytes: 10, currentFile: "silero_vad.onnx" }); }
    cancelModelDownload() { this.assertThis(); }
    inspectModelDir(reqJson: string) {
      this.assertThis();
      const req = JSON.parse(reqJson) as { modelId: string; files: Array<{ name: string; size: number }> };
      const ready = installed && req.modelId === "sensevoice";
      return JSON.stringify({ state: ready ? "ready" : "not_installed", installedBytes: ready ? 10 : 0, totalBytes: 10, missingBytes: ready ? 0 : 10, files: req.files.map((f) => ({ name: f.name, size: f.size, ready, partBytes: 0 })) });
    }
    deleteModelDir() { this.assertThis(); installed = false; }
    drainCapture() { this.assertThis(); return []; }
    status() { this.assertThis(); return { state, permission: "granted", error: "", queuedPlaybackMs: 0, captureMode, wakeWord: "", kwsReady }; }
  }

  const audio = new StrictVoiceAudio();
  const vault = makeVault({ voice: JSON.stringify({ providerId: "cascaded", apiKeys: { openai: "sk-oai" }, cascaded: { asrMode: "local", ttsSource: "system" } }) });
  const store = new VoiceCredentialStore(vault);
  assert.equal(await new AsrBackend({ audio, config: () => store.cascadedConfig }).transcribe(new Uint8Array(320), 16000), "测试本地识别");

  const states: Array<{ phase: string; error: string }> = [];
  const runtime = new VoiceRuntime({
    vault,
    audio,
    cascadedModelsDir: "/home/voice-models",
    connect: async () => { throw new Error("unused"); },
    onState: (s) => states.push({ phase: s.phase, error: s.error }),
  });

  await flush();
  const initialCfg = runtime.configuration();
  assert.equal(initialCfg.providerLabel, "@looi:runtimeCascadedVoice");
  assert.equal(initialCfg.hasKey, false);
  assert.equal(initialCfg.configuredProviders.cascaded, false);
  await runtime.enterStandby();
  assert.notEqual(runtime.snapshot().phase, "standby");

  await runtime.preview({ sampleText: "试听测试" });
  assert.deepEqual(spoken, ["试听测试"]);
  assert.equal(runtime.snapshot().error, "");
  runtime.stop();

  await runtime.downloadCascadedModel("sensevoice");
  assert.equal(runtime.configuration().hasKey, true);
  assert.equal(runtime.configuration().configuredProviders.cascaded, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runtime.snapshot().phase, "standby");

  await runtime.start();
  runtime.setCascadedConfig({ pausePreset: "fast", streamingSubtitleEnabled: true, ttsSource: "openai", ttsVoiceId: "default_zh" });
  assert.ok(nativeConfigs.some((c) => c.includes('"pausePreset":"fast"') && c.includes('"streamingEnabled":true')));
  const ttsTarget = new TtsBackend({ audio, vault, credentials: store, config: () => ({ ...store.cascadedConfig, ttsSource: "openai", ttsVoiceId: "default_zh" }) }).resolveTarget();
  assert.equal(ttsTarget.voiceId, "alloy");

  assert.equal(runtime.setCascadedConfig({ localAsrModel: "whisper-turbo" }).hasKey, false);
  assert.equal(runtime.setCascadedConfig({ localAsrModel: "sensevoice" }).hasKey, true);
  await runtime.deleteCascadedModel("sensevoice");
  assert.equal(runtime.configuration().hasKey, false);
  assert.equal(runtime.snapshot().phase, "idle");
  runtime.close();
});

test("runCascadedLlmTurn uses the manager's main candidate for missing or disabled bindings, and emitCascadedSessionFailure localizes unconfigured and interrupted errors", async () => {
  await withMockServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Hallo!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  }, async (baseUrl) => {
    for (const tiers of [{}, { main: { providerId: "disabled-plugin", modelId: "old" } }]) {
      const vault = makeVault({
        model: JSON.stringify({
          version: 3,
          deviceId: "dev1",
          conversationId: "conv1",
          tiers,
          custom: { api: "openai-completions", baseUrl, modelId: "auto-main-model" },
          credentials: { custom: { type: "api_key", key: "sk-auto-tier" } },
        }),
      });
      const fakeManager = {
        resolveTierPlan: () => ({
          tier: "main",
          candidates: [{ providerId: "custom", modelId: "auto-main-model", authType: "api_key", routingSource: "provider-recommended" }],
          skippedDetails: [],
        }),
        secretValues: () => ["sk-auto-tier"],
      } as unknown as Parameters<typeof runCascadedLlmTurn>[0]["llmModelManager"];

      const res = await runCascadedLlmTurn({
        vault,
        llmModelManager: fakeManager,
        language: "zh-CN",
        history: [],
        userText: "Hallo",
        tools: [],
        onTextDelta: () => {},
        signal: new AbortController().signal,
      });
      assert.equal(res.text, "Hallo!");
    }
  });

  let uiMessage = "";
  let rawFailure: { stage: string; code?: string } | undefined;
  const cfg = new VoiceCredentialStore(makeVault({})).cascadedConfig;
  emitCascadedSessionFailure(
    {
      onSessionError: (msg, failure) => {
        uiMessage = msg;
        rawFailure = failure;
      },
    },
    "sess_unconfigured",
    cfg,
    "llm.stream",
    new CascadedStageError("llm.stream", "No active LLM model or cascaded LLM override is configured", {
      code: "ERR_LLM_UNCONFIGURED",
    }),
  );
  assert.ok(uiMessage.startsWith("@looi:runtimeCascadedLlmUnconfigured|"), uiMessage);
  assert.equal(rawFailure?.stage, "llm.stream");
  assert.equal(rawFailure?.code, "ERR_LLM_UNCONFIGURED");

  let interruptedUiMsg = "";
  emitCascadedSessionFailure(
    {
      onSessionError: (msg) => {
        interruptedUiMsg = msg;
      },
    },
    "sess_interrupted",
    cfg,
    "audio.pipeline",
    new Error("iOS audio interrupted: AVAudioSessionRouteChangeNotification (reason=2)"),
  );
  assert.ok(interruptedUiMsg.startsWith("@looi:runtimeVoiceAudioInterrupted|"), interruptedUiMsg);
});

test("CascadedVoiceSession routes localAsrModel (whisper-small / whisper-turbo / sensevoice) to native senseVoiceDir", async () => {
  const harness = makeAudioHarness();
  const cascadedConfigs: string[] = [];
  const audio: VoiceAudioPort = {
    ...harness.audio,
    setCascadedConfig: (configJson: string) => {
      cascadedConfigs.push(configJson);
    },
  };
  const vault = makeVault({
    voice: JSON.stringify({
      providerId: "cascaded",
      cascaded: { asrMode: "local", localAsrModel: "whisper-small", ttsSource: "system" },
    }),
  });
  const credentials = new VoiceCredentialStore(vault);
  assert.equal(credentials.cascadedConfig.localAsrModel, "whisper-small");
  assert.equal(credentials.cascadedSnapshot().localAsrModel, "whisper-small");

  const session = new CascadedVoiceSession({
    config: credentials.cascadedConfig,
    credentials,
    vault,
    cascadedModelsDir: "/home/voice-models",
    initialLanguage: "zh-CN",
    audio,
    onStatePatch: () => {},
    onSessionComplete: () => {},
    onSessionError: () => {},
  });
  try {
    await session.open();
    assert.equal(JSON.parse(cascadedConfigs.at(-1)!).senseVoiceDir, "/home/voice-models/whisper-small");

    const next = credentials.setCascadedConfig({ localAsrModel: "whisper-turbo" });
    session.updateCascadedConfig(next);
    assert.equal(JSON.parse(cascadedConfigs.at(-1)!).senseVoiceDir, "/home/voice-models/whisper-turbo");

    const back = credentials.setCascadedConfig({ localAsrModel: "sensevoice" });
    session.updateCascadedConfig(back);
    assert.equal(JSON.parse(cascadedConfigs.at(-1)!).senseVoiceDir, "/home/voice-models/sensevoice");
  } finally {
    session.dispose("immediate");
  }
});

test("cascaded turn-scoped failure recovers to listening and a fatal failure still ends the session", async (t) => {
  const h = makeAudioHarness();
  const vault = setupCascadedVault("http://127.0.0.1:1/v1", "http://127.0.0.1:1/v1");
  const store = new VoiceCredentialStore(vault);
  store.setCascadedConfig({ ttsSource: "system" });
  const errors: string[] = [], patches: Array<Record<string, unknown>> = [];
  const session = new CascadedVoiceSession({
    config: store.cascadedConfig, credentials: store, vault, initialLanguage: "zh-CN", audio: h.audio,
    onStatePatch: (p) => patches.push(p), onSessionComplete: () => {}, onSessionError: (m) => errors.push(m),
  });
  t.after(() => session.dispose("immediate"));
  await session.open();

  // A single-utterance ASR failure surfaces on state and returns to listening instead of ending the session.
  h.setTranscribeHandler(async () => {
    throw new CascadedStageError("asr.local", "worker busy", { code: "ERR_MODEL_BUSY" });
  });
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 500 });
  for (let i = 0; i < 30 && !patches.some((p) => typeof p.error === "string" && p.error); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const errorPatch = patches.find((p) => typeof p.error === "string" && p.error);
  assert.equal(errorPatch?.phase, "listening");
  const uiError = String(errorPatch?.error);
  assert.ok(uiError.startsWith("@looi:runtimeVoiceStageFailed|"), uiError);
  const payload = JSON.parse(uiError.slice(uiError.indexOf("|") + 1));
  assert.equal(payload.provider, "cascaded");
  assert.equal(payload.stage, "asr.local");
  assert.equal(payload.code, "ERR_MODEL_BUSY");
  assert.deepEqual(errors, []);
  assert.equal(session.isDisposed, false);

  // The next utterance still flows through and clears the stale turn error.
  h.setTranscribeHandler(async () => "你好");
  h.pushEvent({ kind: "utterance_wav", pcm: new Uint8Array(640), durationMs: 600 });
  for (let i = 0; i < 30 && !patches.some((p) => p.error === ""); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(session.isDisposed, false);
  assert.deepEqual(errors, []);

  // A fatal pipeline failure still reports through onSessionError.
  h.audio.stop();
  for (let i = 0; i < 30 && errors.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(errors.length, 1);
  const fatal = String(errors[0]);
  assert.ok(fatal.startsWith("@looi:runtimeVoiceStageFailed|"), fatal);
  assert.equal(JSON.parse(fatal.slice(fatal.indexOf("|") + 1)).stage, "audio.pipeline");
});

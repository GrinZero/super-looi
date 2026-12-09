import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test, type TestContext } from "node:test";
import {
  createMossLiveProtocol,
  createOpenAiRealtimeProtocol,
  downsamplePcm48To24k,
  resamplePcm16To24k,
} from "@super-looi/runtime/voice";
import { VoiceAudioPipeline, pcm16Rms } from "../runtime/voice/audio-pipeline.js";
import { LiveVoiceSession } from "../runtime/voice/live-session.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import { NativeRealtimeTransport } from "../runtime/voice/sdk-transport.js";
import { VoiceSocketPrewarmer } from "../runtime/voice/socket-prewarmer.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";
import type { Vault } from "../runtime/vault.js";

const flush = () => new Promise<void>((r) => setImmediate(r));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function createVault(provider: "moss" | "openai"): Vault {
  const map = new Map([
    ["voice", JSON.stringify({ providerId: provider, wakeEnabled: true, apiKeys: { [provider]: `eval-${provider}-key` } })],
  ]);
  return { get: (k) => map.get(k) ?? "", set: (k, v) => { map.set(k, v); }, remove: (k) => { map.delete(k); } };
}

function createAudioPort(preCaptureFrame?: Uint8Array): VoiceAudioPort {
  let state = "idle", mode = "idle", muted = false, queuedPlaybackMs = 0;
  const captureQueue: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  return {
    requestPermission: () => "granted",
    start: () => { state = "running"; mode = "conversation"; },
    beginWake: () => 1,
    startWake: async () => { state = "running"; mode = "kws"; return true; },
    stop: () => { state = "idle"; mode = "idle"; queuedPlaybackMs = 0; },
    enqueue: (pcm) => { queuedPlaybackMs += pcm.length / 48; },
    clearPlayback: () => { queuedPlaybackMs = 0; },
    setMuted: (v) => { muted = v; },
    setCaptureMode: (next) => {
      state = "running"; mode = next;
      if (next === "conversation" && preCaptureFrame && captureQueue.length === 0) {
        captureQueue.push({ pcm: preCaptureFrame, timestampMs: Date.now(), sampleRate: 16000 });
      }
    },
    playReadyCue: () => {},
    drainCapture: () => (muted ? [] : captureQueue.splice(0)),
    status: () => ({ state, permission: "granted", error: "", queuedPlaybackMs, captureMode: mode, wakeWord: "", kwsReady: true }),
  };
}

interface SimStats { connectCalls: number; prewarmWrites: number; firstAudioAt: number; speakingAt: number; listeningAt: number; }

function createSimConnect(opts: {
  provider: "moss" | "openai"; connectMs: number; rttMs: number; writeMs: number; now: () => number; stats: SimStats;
}) {
  const { provider, connectMs, rttMs, writeMs, now, stats } = opts;
  return async (): Promise<VoiceSocket> => {
    stats.connectCalls += 1;
    if (connectMs > 0) await wait(connectMs);
    const incoming: Array<string | Uint8Array | null> = [];
    let reader: ((v: string | Uint8Array | null) => void) | undefined;
    let closed = false, handshakeStarted = false, mossReady = false, mossPreviewSent = false;
    const push = (msg: Record<string, unknown>) => {
      if (closed) return;
      const raw = JSON.stringify(msg);
      if (reader) { const r = reader; reader = undefined; r(raw); } else incoming.push(raw);
    };
    const sched = (ms: number, msg: Record<string, unknown>) => {
      if (ms <= 0) queueMicrotask(() => push(msg)); else setTimeout(() => push(msg), ms);
    };
    return {
      read: () => incoming.length ? Promise.resolve(incoming.shift()!) : closed ? Promise.resolve(null) : new Promise((r) => { reader = r; }),
      write: async (raw) => {
        if (writeMs > 0) await wait(writeMs);
        if (raw instanceof Uint8Array) {
          if (!handshakeStarted) stats.prewarmWrites += 1;
          if (!stats.firstAudioAt) stats.firstAudioAt = now();
          if (provider === "moss" && mossReady && !mossPreviewSent) {
            mossPreviewSent = true;
            sched(rttMs, { action: "response.audio.started", data: { run_id: "preview-run", turn_id: "t1" } });
          }
          return;
        }
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (!handshakeStarted && msg.action !== "attach_session" && msg.type !== "session.update") stats.prewarmWrites += 1;
        if (provider === "openai") {
          if (msg.type === "session.update") { handshakeStarted = true; sched(rttMs, { type: "session.updated", session: { id: "oa_s" } }); }
          else if (msg.type === "input_audio_buffer.append" && !stats.firstAudioAt) stats.firstAudioAt = now();
        } else {
          if (msg.action === "attach_session") { handshakeStarted = true; sched(rttMs, { action: "session_attached", data: { session_id: "m_s" } }); }
          else if (msg.action === "session.update") { mossReady = true; sched(rttMs, { action: "session.updated", data: { error: "" } }); }
          else if (msg.action === "response.create" && mossReady && !mossPreviewSent) {
            mossPreviewSent = true;
            if (!stats.firstAudioAt) stats.firstAudioAt = now();
            sched(rttMs, { action: "response.audio.started", data: { run_id: "preview-run", turn_id: "t1" } });
          }
        }
      },
      close: async () => { closed = true; reader?.(null); reader = undefined; },
    };
  };
}

async function runMockClock(t: TestContext, done: () => boolean, fn: () => Promise<void>, maxSteps = 4000): Promise<void> {
  let settled = false, err: unknown;
  const p = fn().then(() => { settled = true; }, (e) => { err = e; settled = true; });
  for (let i = 0; i < maxSteps && (!settled || !done()); i++) {
    t.mock.timers.tick(5);
    await flush();
    if (err) throw err;
  }
  await p;
  assert.ok(done(), "Timed out under mock clock");
}

function makePcm16(samples: number, seed = 1): Uint8Array {
  const buf = new Uint8Array(samples * 2), view = new DataView(buf.buffer);
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(Math.sin((i + seed) * 0.13) * 14000), true);
  return buf;
}

function refResample16to24(pcm: Uint8Array): Uint8Array {
  const count = Math.floor(pcm.byteLength / 2), target = Math.floor((count * 3) / 2);
  const src = new DataView(pcm.buffer, pcm.byteOffset, count * 2), out = new Uint8Array(target * 2), dst = new DataView(out.buffer);
  for (let i = 0; i < target; i++) {
    const pos = (i * 2) / 3, l = Math.floor(pos), r = Math.min(count - 1, l + 1);
    dst.setInt16(i * 2, Math.round(src.getInt16(l * 2, true) * (1 - (pos - l)) + src.getInt16(r * 2, true) * (pos - l)), true);
  }
  return out;
}

function refDownsample48to24(pcm: Uint8Array): Uint8Array {
  const target = Math.floor(Math.floor(pcm.byteLength / 2) / 2);
  const src = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength), out = new Uint8Array(target * 2), dst = new DataView(out.buffer);
  for (let i = 0; i < target; i++) dst.setInt16(i * 2, Math.round((src.getInt16(i * 4, true) + src.getInt16(i * 4 + 2, true)) / 2), true);
  return out;
}

function refRms(pcm: Uint8Array): number {
  const n = Math.floor(pcm.byteLength / 2);
  if (n <= 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let sumSq = 0;
  for (let i = 0; i < n; i++) { const s = view.getInt16(i * 2, true) / 32768; sumSq += s * s; }
  return Math.min(1, Math.sqrt(sumSq / n) * 3.2);
}

const metrics: Record<string, number> = {};

test("(a) Cold start vs prewarmed-after-idle (>15s standby) for MOSS and OpenAI", async (t) => {
  for (const provider of ["moss", "openai"] as const) {
    const stats: SimStats = { connectCalls: 0, prewarmWrites: 0, firstAudioAt: 0, speakingAt: 0, listeningAt: 0 };
    const voice = new VoiceRuntime({
      vault: createVault(provider),
      audio: createAudioPort(makePcm16(320, 7)),
      protocol: provider === "moss" ? createMossLiveProtocol() : createOpenAiRealtimeProtocol(),
      connect: createSimConnect({ provider, connectMs: 350, rttMs: 40, writeMs: 5, now: () => performance.now(), stats }),
      onState: (s) => { if (s.phase === "listening" && !stats.listeningAt) stats.listeningAt = performance.now(); },
    });
    const t0 = performance.now();
    await voice.start({ fromWakeWord: false });
    while (stats.firstAudioAt === 0 && performance.now() - t0 < 3000) await wait(5);
    assert.ok(stats.listeningAt > 0 && stats.firstAudioAt > 0 && stats.prewarmWrites === 0);
    metrics[`${provider}_wall_cold_listening_ms`] = Number((stats.listeningAt - t0).toFixed(2));
    metrics[`${provider}_wall_cold_first_audio_ms`] = Number((stats.firstAudioAt - t0).toFixed(2));
    voice.close();
  }

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());

  for (const provider of ["moss", "openai"] as const) {
    const stats: SimStats = { connectCalls: 0, prewarmWrites: 0, firstAudioAt: 0, speakingAt: 0, listeningAt: 0 };
    const voice = new VoiceRuntime({
      vault: createVault(provider),
      audio: createAudioPort(makePcm16(320, 11)),
      protocol: provider === "moss" ? createMossLiveProtocol() : createOpenAiRealtimeProtocol(),
      connect: createSimConnect({ provider, connectMs: 350, rttMs: 40, writeMs: 5, now: () => Date.now(), stats }),
      onState: (s) => { if (s.phase === "listening" && !stats.listeningAt) stats.listeningAt = Date.now(); },
    });
    await voice.enterStandby();
    voice.prewarm();
    for (let i = 0; i < 200; i++) { t.mock.timers.tick(100); await flush(); }
    assert.equal(stats.prewarmWrites, 0, "prewarm must write zero frames");

    const t1 = Date.now();
    await runMockClock(t, () => stats.listeningAt > 0 && stats.firstAudioAt > 0, () => voice.start({ fromWakeWord: true }));
    metrics[`${provider}_after_20s_idle_listening_ms`] = stats.listeningAt - t1;
    metrics[`${provider}_after_20s_idle_first_audio_ms`] = stats.firstAudioAt - t1;
    metrics[`${provider}_after_20s_idle_connects`] = stats.connectCalls;

    stats.listeningAt = 0; stats.firstAudioAt = 0;
    voice.endSession();
    for (let i = 0; i < 200; i++) { t.mock.timers.tick(100); await flush(); }
    assert.equal(stats.prewarmWrites, 0);
    const t2 = Date.now();
    await runMockClock(t, () => stats.listeningAt > 0 && stats.firstAudioAt > 0, () => voice.start({ fromWakeWord: false }));
    metrics[`${provider}_post_endSession_20s_listening_ms`] = stats.listeningAt - t2;
    metrics[`${provider}_post_endSession_20s_first_audio_ms`] = stats.firstAudioAt - t2;
    voice.close();
  }
});

test("(b) Local zero-network session construction + handshake + open() overhead (100 iterations)", async () => {
  const N = 100;
  const history = Array.from({ length: 12 }, (_, idx) => ({
    role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `历史对话轮次 ${idx}：查询明天上午十点北京到上海高铁与会议安排`,
  }));
  for (const provider of ["moss", "openai"] as const) {
    const latencies: number[] = [];
    const totalStart = performance.now();
    for (let i = 0; i < N; i++) {
      const protocol = provider === "moss" ? createMossLiveProtocol() : createOpenAiRealtimeProtocol();
      let readyResolve!: () => void;
      const ready = new Promise<void>((r) => { readyResolve = r; });
      const incoming: Array<string | null> = [];
      let reader: ((v: string | null) => void) | undefined, closed = false;
      const push = (obj: Record<string, unknown>) => {
        const raw = JSON.stringify(obj);
        if (reader) { const r = reader; reader = undefined; r(raw); } else incoming.push(raw);
      };
      const t0 = performance.now();
      const session = new LiveVoiceSession({
        apiKey: "eval-key", voiceId: "eval-voice", initialLanguage: "zh-CN", fromWakeWord: false, history,
        protocol, audio: createAudioPort(),
        connect: async () => ({
          read: () => incoming.length ? Promise.resolve(incoming.shift()!) : closed ? Promise.resolve(null) : new Promise((r) => { reader = r; }),
          write: async (raw) => {
            if (typeof raw !== "string") return;
            const msg = JSON.parse(raw) as Record<string, unknown>;
            if (provider === "openai" && msg.type === "session.update") queueMicrotask(() => push({ type: "session.updated", session: { id: "s" } }));
            else if (provider === "moss" && msg.action === "attach_session") queueMicrotask(() => push({ action: "session_attached", data: { session_id: "s" } }));
            else if (provider === "moss" && msg.action === "session.update") queueMicrotask(() => push({ action: "session.updated", data: { error: "" } }));
          },
          close: async () => { closed = true; reader?.(null); reader = undefined; },
        }),
        onStatePatch: (p) => { if (p.phase === "listening") readyResolve(); },
        onSessionComplete: () => {},
        onSessionError: (err) => { throw new Error(err); },
      });
      await session.open();
      await ready;
      latencies.push(performance.now() - t0);
      session.dispose("immediate");
    }
    metrics[`${provider}_100x_local_open_total_ms`] = Number((performance.now() - totalStart).toFixed(2));
    latencies.sort((a, b) => a - b);
    metrics[`${provider}_100x_local_open_p95_ms`] = Number(latencies[Math.floor(N * 0.95)]!.toFixed(3));
  }
});

test("(c) MOSS 1.1 voice preview cold start (native response.create + prewarmed socket)", async () => {
  const stats: SimStats = { connectCalls: 0, prewarmWrites: 0, firstAudioAt: 0, speakingAt: 0, listeningAt: 0 };
  const voice = new VoiceRuntime({
    vault: createVault("moss"), audio: createAudioPort(), protocol: createMossLiveProtocol(),
    connect: createSimConnect({ provider: "moss", connectMs: 350, rttMs: 40, writeMs: 5, now: () => performance.now(), stats }),
    onState: (s) => { if (s.phase === "speaking" && !stats.speakingAt) stats.speakingAt = performance.now(); },
  });

  const t1 = performance.now();
  await voice.preview({ voiceId: "moss-preset-1", sampleText: "你好，我是 LOOI。" });
  while ((stats.speakingAt === 0 || stats.firstAudioAt === 0) && performance.now() - t1 < 3000) await wait(5);
  assert.ok(stats.speakingAt > 0 && stats.firstAudioAt > 0);
  metrics["moss_preview_1st_speaking_ms"] = Number((stats.speakingAt - t1).toFixed(2));
  metrics["moss_preview_1st_first_pcm_ms"] = Number((stats.firstAudioAt - t1).toFixed(2));
  voice.endSession();
  await wait(400);

  stats.speakingAt = 0; stats.firstAudioAt = 0;
  const t2 = performance.now();
  await voice.preview({ voiceId: "moss-preset-1", sampleText: "你好，我是 LOOI。" });
  while ((stats.speakingAt === 0 || stats.firstAudioAt === 0) && performance.now() - t2 < 3000) await wait(5);
  assert.ok(stats.speakingAt > 0 && stats.firstAudioAt > 0 && stats.prewarmWrites === 0);
  metrics["moss_preview_2nd_speaking_ms"] = Number((stats.speakingAt - t2).toFixed(2));
  metrics["moss_preview_2nd_first_pcm_ms"] = Number((stats.firstAudioAt - t2).toFixed(2));
  voice.close();
});

test("(d) Hot-path throughput & accuracy (5,000 iterations)", () => {
  const N = 5000;
  const moss = createMossLiveProtocol();
  moss.parseServerEvent({ action: "response.audio.context", data: { run_id: "r1", turn_id: "t1", chunk_id: "c1" } });
  const mossChunk = makePcm16(480, 5);
  const expectedBase64 = Buffer.from(mossChunk).toString("base64");
  const sampleEvt = moss.parseServerEvent(mossChunk);
  assert.equal(sampleEvt.kind, "audio_delta");
  if (sampleEvt.kind === "audio_delta") {
    assert.equal(sampleEvt.pcmBase64, expectedBase64);
    assert.equal(sampleEvt.pcmBytes?.byteLength, 960);
  }
  const tMoss0 = performance.now();
  let mossBytes = 0;
  for (let i = 0; i < N; i++) {
    const evt = moss.parseServerEvent(mossChunk);
    if (evt.kind === "audio_delta") mossBytes += evt.pcmBytes!.byteLength;
  }
  metrics["hot_moss_binary_parse_5000_ms"] = Number((performance.now() - tMoss0).toFixed(2));
  assert.equal(mossBytes, N * 960);

  const pcm16k = makePcm16(320, 13);
  const actualUp = resamplePcm16To24k(pcm16k), expectedUp = refResample16to24(pcm16k);
  const aUp = new Int16Array(actualUp.buffer, actualUp.byteOffset, actualUp.byteLength / 2);
  const eUp = new Int16Array(expectedUp.buffer, expectedUp.byteOffset, expectedUp.byteLength / 2);
  for (let i = 0; i < aUp.length; i++) assert.ok(Math.abs(aUp[i]! - eUp[i]!) <= 1);
  const tUp0 = performance.now();
  let upSum = 0;
  for (let i = 0; i < N; i++) upSum += resamplePcm16To24k(pcm16k)[0]!;
  metrics["hot_resample_16k_to_24k_5000_ms"] = Number((performance.now() - tUp0).toFixed(2));
  assert.ok(Number.isFinite(upSum));

  const pcm48k = makePcm16(960, 17);
  assert.deepEqual(downsamplePcm48To24k(pcm48k), refDownsample48to24(pcm48k));
  const tDown0 = performance.now();
  let downSum = 0;
  for (let i = 0; i < N; i++) downSum += downsamplePcm48To24k(pcm48k)[0]!;
  metrics["hot_downsample_48k_to_24k_5000_ms"] = Number((performance.now() - tDown0).toFixed(2));
  assert.ok(Number.isFinite(downSum));

  const capFrame = makePcm16(320, 21), outFrame = makePcm16(480, 29);
  assert.ok(Math.abs(pcm16Rms(capFrame) - refRms(capFrame)) < 1e-12);
  const tRms0 = performance.now();
  let rmsSum = 0;
  for (let i = 0; i < N; i++) rmsSum += pcm16Rms(capFrame);
  metrics["hot_pcm16_rms_5000_ms"] = Number((performance.now() - tRms0).toFixed(2));
  assert.ok(rmsSum > 0);

  const pipeline = new VoiceAudioPipeline();
  let queuedMs = 0;
  for (let i = 0; i < 80; i++) pipeline.appendOutputPcm(outFrame, "item_init", 0, { responseId: "r0", turnId: "t0", chunkId: `i${i}` });
  const pipeAudio: VoiceAudioPort = {
    requestPermission: () => "granted", start: () => {}, beginWake: () => 0, startWake: async () => true,
    stop: () => {}, enqueue: (p) => { queuedMs += p.length / 48; }, clearPlayback: () => { queuedMs = 0; },
    setMuted: () => {}, setCaptureMode: () => {}, playReadyCue: () => {},
    drainCapture: () => [{ pcm: capFrame, timestampMs: 0, sampleRate: 16000 }, { pcm: capFrame, timestampMs: 20, sampleRate: 16000 }],
    status: () => ({ state: "running", permission: "granted", error: "", queuedPlaybackMs: queuedMs, captureMode: "conversation", wakeWord: "", kwsReady: true }),
  };
  const tPipe0 = performance.now();
  let peakAccum = 0;
  for (let i = 0; i < N; i++) {
    queuedMs = Math.max(0, queuedMs - 20);
    if (i % 5 === 0) pipeline.appendOutputPcm(outFrame, "item_1", 0, { responseId: "r1", turnId: "t1", chunkId: String(i) });
    peakAccum += pipeline.step(pipeAudio, false).peakLevel;
    pipeline.shiftCapture();
  }
  metrics["hot_audio_pipeline_step_5000_ms"] = Number((performance.now() - tPipe0).toFixed(2));
  assert.ok(peakAccum > 0);

  const transport = new NativeRealtimeTransport({
    protocol: moss, voiceId: "v", purpose: "conversation", sessionId: "s", fromWakeWord: false,
    connect: async () => ({ read: async () => null, write: async () => {}, close: async () => {} }),
    stage: () => {}, onEvent: async () => true, onInterrupt: () => {}, onMute: () => {},
  });
  let emittedBytes = 0;
  transport.on("audio", (e) => { emittedBytes += e.data.byteLength; });
  const tEmit0 = performance.now();
  for (let i = 0; i < N; i++) {
    const evt = moss.parseServerEvent(mossChunk);
    (transport as unknown as { publishEvent(e: unknown): void }).publishEvent(evt);
  }
  metrics["hot_transport_audio_emit_5000_ms"] = Number((performance.now() - tEmit0).toFixed(2));
  assert.equal(emittedBytes, N * 960);

  console.log("EVAL_METRICS_JSON:" + JSON.stringify(metrics, null, 2));
});

test("(e) Keep-warm backoff, selectProvider prewarm, manual tap pre-capture (respecting initialMuted), and lazy pcmBase64 contracts", async (t) => {
  // 1. Keep-warm bounded exponential backoff + clean stop on invalidate()
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let attempts = 0;
  let failConnect = true;
  const openSockets: Array<{ closed: boolean }> = [];
  const prewarmer = new VoiceSocketPrewarmer({
    ttlMs: 200,
    keepWarm: true,
    retryBaseMs: 50,
    maxRetryMs: 200,
    connect: async () => {
      attempts += 1;
      if (failConnect) throw new Error("transient connect failure");
      const sock = { closed: false, read: () => new Promise<null>(() => {}), write: async () => {}, close: async () => { sock.closed = true; } };
      openSockets.push(sock);
      return sock;
    },
  });
  prewarmer.prewarm({ url: "wss://moss.example/ws", headers: { Authorization: "Bearer k" } });
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(50); await flush();
  assert.equal(attempts, 2); // +50ms
  t.mock.timers.tick(99); await flush();
  assert.equal(attempts, 2); // +100ms backoff not yet elapsed
  t.mock.timers.tick(1); await flush();
  assert.equal(attempts, 3);
  failConnect = false;
  t.mock.timers.tick(200); await flush(); // +200ms capped backoff succeeds
  assert.equal(attempts, 4);
  assert.equal(prewarmer.hasReadySocket, true);
  prewarmer.invalidate();
  assert.equal(openSockets[0]!.closed, true);
  t.mock.timers.tick(500); await flush();
  assert.equal(attempts, 4, "invalidate() must stop keep-warm retries and renewals");
  prewarmer.close();
  t.mock.timers.reset();

  // 2. selectProvider triggers prewarm; manual tap pre-capture buffers audio & respects initialMuted
  const vaultMap = new Map([["voice", JSON.stringify({ providerId: "openai", wakeEnabled: true, apiKeys: { openai: "ok1", moss: "mk1" } })]]);
  const vault: Vault = { get: (k) => vaultMap.get(k) ?? "", set: (k, v) => { vaultMap.set(k, v); }, remove: (k) => { vaultMap.delete(k); } };
  const stats: SimStats = { connectCalls: 0, prewarmWrites: 0, firstAudioAt: 0, speakingAt: 0, listeningAt: 0 };
  const audio = createAudioPort(makePcm16(320, 31));
  const voice = new VoiceRuntime({
    vault, audio,
    connect: createSimConnect({ provider: "moss", connectMs: 0, rttMs: 0, writeMs: 0, now: () => performance.now(), stats }),
    onState: () => {},
  });
  voice.selectProvider("moss");
  await wait(15);
  assert.equal(stats.connectCalls, 1, "selectProvider should prewarm configured provider");
  assert.equal(stats.prewarmWrites, 0);
  await voice.enterStandby();
  await voice.start({ fromWakeWord: false, initialMuted: true });
  await wait(25);
  assert.equal(stats.firstAudioAt, 0, "initialMuted tap must not upload pre-captured audio");
  voice.endSession();
  await wait(15);
  await voice.start({ fromWakeWord: false });
  await wait(25);
  assert.ok(stats.firstAudioAt > 0, "unmuted manual tap in standby must transmit pre-captured audio");
  voice.close();

  // 3. Lazy pcmBase64 preserves enumerable property contract without internal cache leakage
  const moss = createMossLiveProtocol();
  const evt = moss.parseServerEvent(makePcm16(480, 9));
  assert.equal(evt.kind, "audio_delta");
  if (evt.kind === "audio_delta") {
    assert.equal("pcmBase64" in evt, true);
    assert.equal(Object.keys(evt).some((k) => k.includes("_b64")), false);
    assert.equal(evt.pcmBase64, evt.pcmBase64);
    assert.equal(evt.pcmBase64.length, 1280);
  }
});

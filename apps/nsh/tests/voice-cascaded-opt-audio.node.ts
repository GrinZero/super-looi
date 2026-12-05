import assert from "node:assert/strict";
import { test } from "node:test";
import { VoiceAudioPipeline } from "../runtime/voice/audio-pipeline.js";
import { VoiceCredentialStore } from "../runtime/voice/credentials.js";
import { TurnPlaybackLedger } from "../runtime/voice/cascaded/playback-ledger.js";
import {
  CascadedStageError,
} from "../runtime/voice/cascaded/asr.js";
import {
  createTrailingSilencePcm24k,
  SHORT_REPLY_MIN_MS,
  TtsBackend,
  TtsSynthesisQueue,
} from "../runtime/voice/cascaded/tts.js";
import type { Vault } from "../runtime/vault.js";
import type { VoiceAudioPort } from "../runtime/voice/types.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeVault(initial: Record<string, string> = {}): Vault {
  const slots = new Map<string, string>(Object.entries(initial));
  return {
    get: (k) => slots.get(k) ?? "",
    set: (k, v) => {
      slots.set(k, v);
    },
    remove: (k) => {
      slots.delete(k);
    },
  };
}

function makeTonePcm24k(durationMs: number, amplitude = 8000): Uint8Array {
  const samples = Math.round((durationMs * 24_000) / 1000);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, Math.round(Math.sin(i * 0.15) * amplitude), true);
  }
  return out;
}

function makeCapturePacket16k(amplitude = 6000): {
  pcm: Uint8Array;
  timestampMs: number;
  sampleRate: number;
} {
  const out = new Uint8Array(640);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 320; i++) {
    view.setInt16(i * 2, Math.round(Math.sin(i * 0.2) * amplitude), true);
  }
  return { pcm: out, timestampMs: 20, sampleRate: 16_000 };
}

function makePipelineAudioHarness() {
  let queuedPlaybackMs = 0;
  let cleared = 0;
  const capturePackets: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 0,
    startWake: async () => true,
    stop: () => {
      queuedPlaybackMs = 0;
    },
    enqueue: (pcm) => {
      queuedPlaybackMs += pcm.byteLength / 48;
    },
    clearPlayback: () => {
      cleared++;
      queuedPlaybackMs = 0;
    },
    setMuted: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    drainCapture: () => capturePackets.splice(0),
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs,
      captureMode: "cascaded",
      wakeWord: "",
      kwsReady: true,
    }),
  };
  return {
    audio,
    get cleared() {
      return cleared;
    },
    get queuedPlaybackMs() {
      return queuedPlaybackMs;
    },
    advancePlaybackMs: (ms: number) => {
      queuedPlaybackMs = Math.max(0, queuedPlaybackMs - ms);
    },
    pushCapture: (amplitude = 6000) => {
      capturePackets.push(makeCapturePacket16k(amplitude));
    },
  };
}

function makeCustomTtsBackend(
  audio: VoiceAudioPort,
  fetchImpl: typeof globalThis.fetch,
): TtsBackend {
  const vault = makeVault({
    voice: JSON.stringify({
      cascaded: { ttsSource: "custom", ttsCustomBaseUrl: "https://tts.test/v1" },
    }),
  });
  const store = new VoiceCredentialStore(vault);
  return new TtsBackend({
    audio,
    vault,
    credentials: store,
    config: () => store.cascadedConfig,
    fetch: fetchImpl,
  });
}

test("createTrailingSilencePcm24k generates 24 kHz mono zero-filled PCM16LE bytes", () => {
  assert.equal(SHORT_REPLY_MIN_MS, 600);
  const defaultSilence = createTrailingSilencePcm24k();
  assert.equal(defaultSilence.byteLength, 5760);
  assert.ok(defaultSilence.every((byte) => byte === 0));

  const customSilence = createTrailingSilencePcm24k(120);
  assert.equal(customSilence.byteLength, 5760);
  assert.ok(customSilence.every((byte) => byte === 0));

  assert.equal(createTrailingSilencePcm24k(0).byteLength, 0);
  assert.equal(createTrailingSilencePcm24k(-50).byteLength, 0);
});

test("TtsSynthesisQueue holds chunks 2-5 pending until playback completes and enforces maxBufferedMs", async () => {
  const h = makePipelineAudioHarness();
  const started: string[] = [];
  const resolvers = new Map<string, () => void>();
  const emitted: string[] = [];

  const tts = makeCustomTtsBackend(h.audio, async (_u, init) => {
    const body = JSON.parse(String(init?.body)) as { input: string };
    started.push(body.input);
    await new Promise<void>((resolve) => resolvers.set(body.input, resolve));
    return new Response(new Uint8Array([body.input.charCodeAt(0), 0]), { status: 200 });
  });

  let bufferedMs = 0;
  const queue = new TtsSynthesisQueue(tts, tts.resolveTarget(), {
    lang: "zh-CN",
    signal: new AbortController().signal,
    maxAheadChunks: 2,
    maxBufferedMs: 12_000,
    getBufferedPlaybackMs: () => bufferedMs,
    onChunkPcm: (chunkId) => {
      emitted.push(chunkId);
    },
  });

  for (let i = 0; i < 6; i++) {
    queue.enqueue(`chunk_${i}`, `T${i}`);
  }
  queue.finish();
  await flush();

  // Only chunks 0 and 1 start; chunks 2-5 remain pending.
  assert.deepEqual(started, ["T0", "T1"]);

  // Completing synthesis for chunks 0 and 1 still holds chunks 2-5 pending until playback finishes.
  resolvers.get("T0")?.();
  resolvers.get("T1")?.();
  await flush();
  assert.deepEqual(emitted, ["chunk_0", "chunk_1"]);
  assert.deepEqual(started, ["T0", "T1"]);

  // Out-of-order completion of chunk_1 does not advance playedIndex past chunk_0.
  queue.notifyChunkCompleted("chunk_1");
  await flush();
  assert.deepEqual(started, ["T0", "T1"]);

  // High buffered playback blocks chunk_2..5 even when chunk_0 finishes if > maxBufferedMs.
  bufferedMs = 15_000;
  queue.notifyChunkCompleted("chunk_0"); // chunk_0 & chunk_1 played -> playedIndex = 2
  await flush();
  // Head chunk at playedIndex (chunk_2) with inFlight === 0 MUST start even under high buffer.
  assert.deepEqual(started, ["T0", "T1", "T2"]);
  // Next chunk (chunk_3, nextIdx > playedIndex) must wait for bufferedMs < maxBufferedMs.
  assert.equal(started.includes("T3"), false);

  resolvers.get("T2")?.();
  await flush();
  assert.deepEqual(started, ["T0", "T1", "T2"]);

  // Lowering bufferedMs and calling notifyPlaybackProgress wakes chunk_3 (activeAheadCount=1 < 2).
  bufferedMs = 11_500;
  queue.notifyPlaybackProgress();
  await flush();
  assert.deepEqual(started, ["T0", "T1", "T2", "T3"]);
  assert.equal(started.includes("T4"), false);

  // Finish remaining chunks sequentially via notifyChunkCompleted.
  resolvers.get("T3")?.();
  await flush();
  assert.equal(started.includes("T4"), false);

  queue.notifyChunkCompleted("chunk_2");
  await flush();
  assert.deepEqual(started, ["T0", "T1", "T2", "T3", "T4"]);
  resolvers.get("T4")?.();
  await flush();

  queue.notifyChunkCompleted("chunk_3");
  await flush();
  assert.deepEqual(started, ["T0", "T1", "T2", "T3", "T4", "T5"]);
  resolvers.get("T5")?.();

  await queue.waitForDrain();
  assert.deepEqual(emitted, ["chunk_0", "chunk_1", "chunk_2", "chunk_3", "chunk_4", "chunk_5"]);
});

test("VoiceAudioPipeline sustains peakLevel > 0 across multi-second playback, drops to 0 on drain, and keeps playbackProgress non-destructive", () => {
  const h = makePipelineAudioHarness();
  const pipeline = new VoiceAudioPipeline();

  // Enqueue 2.5 seconds of non-silent audio across two chunks.
  const chunk0Pcm = makeTonePcm24k(1200, 9000);
  const chunk1Pcm = makeTonePcm24k(1300, 7000);
  assert.equal(
    pipeline.appendOutputPcm(chunk0Pcm, undefined, undefined, {
      responseId: "resp_1",
      turnId: "turn_1",
      chunkId: "chunk_0:0",
    }),
    "ok",
  );
  assert.equal(
    pipeline.appendOutputPcm(chunk1Pcm, undefined, undefined, {
      responseId: "resp_1",
      turnId: "turn_1",
      chunkId: "chunk_1:0",
    }),
    "ok",
  );

  // Drain outputFrames into native queue (5 frames of 100ms per tick -> 5 ticks for 25 frames).
  for (let i = 0; i < 6; i++) {
    const res = pipeline.step(h.audio, true);
    assert.ok(res.peakLevel > 0, `expected peakLevel > 0 during enqueue tick ${i}`);
  }
  assert.equal(pipeline.hasPendingOutputFrames, false);
  assert.equal(h.queuedPlaybackMs, 2500);

  // Simulate multi-second playback (2480 ms out of 2500 ms) with no new outputFrames and no capture.
  const levels: number[] = [];
  let sawCompletedInProgress = false;
  for (let elapsed = 20; elapsed < 2500; elapsed += 20) {
    h.advancePlaybackMs(20);
    const stepRes = pipeline.step(h.audio, true);
    levels.push(stepRes.peakLevel);
    assert.equal(stepRes.drained, false);
    assert.ok(stepRes.peakLevel > 0, `expected peakLevel > 0 at elapsed=${elapsed}ms`);

    if (elapsed === 1200) {
      // chunk_0 (1200 ms) just completed inside step() above; queue next progress snapshot check.
      assert.equal(stepRes.completedChunks.length, 1);
      assert.equal(stepRes.completedChunks[0]!.chunkId, "chunk_0:0");
    }
    if (elapsed === 1300) {
      const p1 = pipeline.playbackProgress(h.queuedPlaybackMs);
      const p2 = pipeline.playbackProgress(h.queuedPlaybackMs);
      assert.deepEqual(p1, p2);
      assert.equal(p1.active?.responseId, "resp_1");
      assert.equal(p1.active?.turnId, "turn_1");
      assert.equal(p1.active?.playedMs, 100);
    }
    if (elapsed === 2480) {
      // Advance final 20ms in playbackProgress BEFORE step() splices completedChunks.
      h.advancePlaybackMs(20);
      const snap1 = pipeline.playbackProgress(h.queuedPlaybackMs);
      const snap2 = pipeline.playbackProgress(h.queuedPlaybackMs);
      assert.deepEqual(snap1, snap2);
      assert.equal(snap1.completedChunks.length, 1);
      assert.equal(snap1.completedChunks[0]!.chunkId, "chunk_1:0");
      sawCompletedInProgress = true;
      // Next step() must still observe the completed chunk because playbackProgress is non-destructive.
      const finalStep = pipeline.step(h.audio, true);
      assert.equal(finalStep.drained, true);
      assert.equal(finalStep.peakLevel, 0);
      assert.equal(finalStep.completedChunks.length, 1);
      assert.equal(finalStep.completedChunks[0]!.chunkId, "chunk_1:0");
      break;
    }
  }
  assert.ok(sawCompletedInProgress);
  assert.ok(levels.length > 100);

  // Capture level respects muted flag when playback is idle.
  h.pushCapture(6000);
  assert.ok(pipeline.step(h.audio, false).peakLevel > 0);
  h.pushCapture(6000);
  assert.equal(pipeline.step(h.audio, true).peakLevel, 0);

  // clearOutput immediately zeroes activePlaybackLevel.
  pipeline.appendOutputPcm(makeTonePcm24k(200, 8000));
  assert.ok(pipeline.step(h.audio, true).peakLevel > 0);
  pipeline.clearOutput(h.audio);
  assert.equal(pipeline.step(h.audio, true).peakLevel, 0);
});

test("TurnPlaybackLedger.currentHeardText advances monotonically for PCM and System TTS without mutating state", () => {
  const ledger = new TurnPlaybackLedger("resp_1", "turn_1", true);
  const c0Text = "今天天气真不错，";
  const c1Text = "适合出门散步。";
  ledger.addChunk("c0", c0Text);
  ledger.addChunk("c1", c1Text);
  const sub0 = ledger.recordPcmSegment("c0", 0, 400 * 48);
  const sub1 = ledger.recordPcmSegment("c0", 1, 400 * 48);

  // Synthesizing chunk (synthDone = false): advances monotonically with playedMs.
  let prevLen = 0;
  for (const ms of [0, 100, 200, 300, 400]) {
    const heard = ledger.currentHeardText({
      active: { responseId: "resp_1", turnId: "turn_1", playedMs: ms },
    });
    assert.ok(c0Text.startsWith(heard));
    assert.ok(heard.length >= prevLen);
    prevLen = heard.length;
  }

  // Pass completed segment sub0 non-destructively, then finalize c0 and play c1 partially.
  const midC0 = ledger.currentHeardText({
    completedChunks: [{ responseId: "resp_1", turnId: "turn_1", chunkId: sub0 }],
    active: { responseId: "resp_1", turnId: "turn_1", playedMs: 200 },
  });
  assert.ok(midC0.length >= prevLen);

  // Non-destructive check: omitting completedChunks still sees sub0 as uncompleted.
  assert.equal(ledger.currentHeardText(), "");

  ledger.markChunkSynthDone("c0");
  ledger.recordPcmSegment("c1", 0, 400 * 48);
  ledger.markChunkSynthDone("c1");

  const withC1Progress = ledger.currentHeardText({
    completedChunks: [
      { responseId: "resp_1", turnId: "turn_1", chunkId: sub0 },
      { responseId: "resp_1", turnId: "turn_1", chunkId: sub1 },
    ],
    active: { responseId: "resp_1", turnId: "turn_1", playedMs: 200 },
  });
  assert.equal(withC1Progress, "今天天气真不错，适合出门");

  // Mismatched turnId/responseId progress is ignored.
  assert.equal(
    ledger.currentHeardText({
      completedChunks: [{ responseId: "resp_other", turnId: "turn_1", chunkId: sub0 }],
      active: { responseId: "resp_1", turnId: "turn_other", playedMs: 300 },
    }),
    "",
  );

  // resolveTruncation marks completed segments and produces full summary.
  const summary = ledger.resolveTruncation({
    completedChunks: [
      { responseId: "resp_1", turnId: "turn_1", chunkId: sub0 },
      { responseId: "resp_1", turnId: "turn_1", chunkId: sub1 },
    ],
    stopped: { responseId: "resp_1", turnId: "turn_1", playedMs: 200 },
  });
  assert.equal(summary.heardText, "今天天气真不错，适合出门");
  assert.equal(summary.unheardText, "散步。");
  assert.equal(summary.wasTruncated, true);
  assert.equal(ledger.currentHeardText(), "今天天气真不错，");

  // System TTS charOffset tracking and cancelled truncation.
  const sysLedger = new TurnPlaybackLedger("resp_sys", "turn_sys", false);
  sysLedger.addChunk("s0", "第一句话。");
  sysLedger.addChunk("s1", "第二句话。");
  sysLedger.registerSystemUtterance("u1", "第一句话。");
  assert.equal(sysLedger.currentHeardText(), "");
  sysLedger.updateSystemProgress("u1", 0, 2);
  assert.equal(sysLedger.currentHeardText(), "第一");
  sysLedger.updateSystemProgress("u1", 2, 3);
  assert.equal(sysLedger.currentHeardText(), "第一句话。");
  sysLedger.markSystemDone("u1", false);
  sysLedger.registerSystemUtterance("u2", "第二句话。");
  sysLedger.updateSystemProgress("u2", 0, 2);
  assert.equal(sysLedger.currentHeardText(), "第一句话。第二");
  sysLedger.markSystemDone("u2", true);
  assert.equal(sysLedger.currentHeardText(), "第一句话。第二");
  const sysSummary = sysLedger.resolveTruncation({ completedChunks: [] });
  assert.equal(sysSummary.heardText, "第一句话。第二");
  assert.equal(sysSummary.unheardText, "句话。");
  assert.equal(sysSummary.wasTruncated, true);
});

test("TtsBackend preserves stage and redacted cause on body read failures", async () => {
  const h = makePipelineAudioHarness();
  const vault = makeVault({
    model: JSON.stringify({
      version: 3,
      deviceId: "d",
      conversationId: "c",
      credentials: { xiaomi: { type: "api_key", key: "sk-mimo-secret-123" } },
    }),
    voice: JSON.stringify({
      apiKeys: { openai: "sk-openai-secret-456" },
      cascaded: { ttsSource: "mimo" },
    }),
  });
  const store = new VoiceCredentialStore(vault);

  const mimoTts = new TtsBackend({
    audio: h.audio,
    vault,
    credentials: store,
    config: () => store.cascadedConfig,
    fetch: async () =>
      ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("socket reset using sk-mimo-secret-123");
        },
      }) as unknown as Response,
  });

  await assert.rejects(
    () =>
      mimoTts.synthesizeChunk("你好", mimoTts.resolveTarget(), {
        lang: "zh-CN",
        signal: new AbortController().signal,
        onPcmChunk: () => {},
      }),
    (err: unknown) =>
      err instanceof CascadedStageError &&
      err.stage === "tts.mimo" &&
      err.code === "ERR_TTS_STREAM_READ" &&
      !err.message.includes("sk-mimo-secret-123") &&
      err.message.includes("socket reset"),
  );

  const openaiTts = new TtsBackend({
    audio: h.audio,
    vault,
    credentials: store,
    config: () => ({ ...store.cascadedConfig, ttsSource: "openai" }),
    fetch: async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "audio/wav" }),
        arrayBuffer: async () => {
          throw new Error("read aborted sk-openai-secret-456");
        },
      }) as unknown as Response,
  });

  await assert.rejects(
    () =>
      openaiTts.synthesizeChunk("hello", openaiTts.resolveTarget(), {
        lang: "en-US",
        signal: new AbortController().signal,
        onPcmChunk: () => {},
      }),
    (err: unknown) =>
      err instanceof CascadedStageError &&
      err.stage === "tts.openai" &&
      err.code === "ERR_TTS_STREAM_READ" &&
      !err.message.includes("sk-openai-secret-456"),
  );
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Buffer } from "node:buffer";
import { createDoubaoDuplexV3Protocol } from "../runtime/voice/protocol.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";
import { wakeAckPhrases } from "../runtime/voice/wake-ack/index.js";

function makeTonePcm24k(durationMs: number, amplitude = 0.25): Uint8Array {
  const samples = Math.round(durationMs * 24);
  const buf = new Uint8Array(samples * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / 24_000) * amplitude * 32_767), true);
  }
  return buf;
}

function makeCaptureFrame16k(amplitude: number): Uint8Array {
  const buf = new Uint8Array(640);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < 320; i++) {
    view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 300 * i) / 16_000) * amplitude * 32_767), true);
  }
  return buf;
}

function memoryVault(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (key: string) => map.get(key) ?? "",
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    remove: (key: string) => {
      map.delete(key);
    },
  };
}

function createFakeAudio() {
  const state = { running: false, captureMode: "idle", muted: false, kwsReady: false, wakeWord: "" };
  const pendingCapture: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  const pendingCascaded: Array<{
    kind: string;
    pcm: Uint8Array;
    durationMs: number;
    rms: number;
    text: string;
    isEndpoint: boolean;
    stage: string;
    reason: string;
    utteranceId: string;
    charOffset: number;
    charLength: number;
    cancelled: boolean;
  }> = [];
  const log = {
    wakeAckPcm: [] as Uint8Array[],
    softCues: 0,
    readyCues: 0,
    clearPlayback: 0,
    systemTts: [] as Array<{ id: string; text: string; lang: string }>,
    stopSystemTts: 0,
  };

  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {
      state.running = true;
    },
    beginWake: () => 1,
    startWake: async () => {
      state.running = true;
      state.captureMode = "kws";
      state.kwsReady = true;
      return true;
    },
    stop: () => {
      state.running = false;
      state.captureMode = "idle";
      state.kwsReady = false;
    },
    enqueue: () => {},
    enqueueCue: () => {},
    playWakeAckPcm: (pcm) => log.wakeAckPcm.push(pcm),
    playWakeSoftCue: () => {
      log.softCues += 1;
    },
    playReadyCue: () => {
      log.readyCues += 1;
    },
    clearPlayback: () => {
      log.clearPlayback += 1;
    },
    setMuted: (muted) => {
      state.muted = muted;
    },
    setCaptureMode: (mode) => {
      state.running = true;
      state.captureMode = mode;
    },
    speakSystemTts: (id, text, lang) => log.systemTts.push({ id, text, lang }),
    stopSystemTts: () => {
      log.stopSystemTts += 1;
    },
    drainCapture: () => pendingCapture.splice(0),
    drainCascadedEvents: () => pendingCascaded.splice(0),
    status: () => {
      const wakeWord = state.wakeWord;
      state.wakeWord = "";
      return {
        state: state.running ? "running" : "idle",
        permission: "granted",
        error: "",
        queuedPlaybackMs: 0,
        captureMode: state.captureMode,
        wakeWord,
        kwsReady: state.kwsReady,
      };
    },
  };

  return { audio, state, pendingCapture, pendingCascaded, log };
}

function createScriptedSocket(
  onWrite: (frame: string | Uint8Array, push: (msg: string | Uint8Array | null) => void) => void,
) {
  const queue: Array<string | Uint8Array | null> = [];
  let waiter: ((value: string | Uint8Array | null) => void) | undefined;
  let closed = false;

  const push = (msg: string | Uint8Array | null) => {
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(msg);
      return;
    }
    queue.push(msg);
  };

  const socket: VoiceSocket = {
    async read() {
      if (queue.length > 0) return queue.shift() ?? null;
      if (closed) return null;
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    async write(value) {
      onWrite(value, push);
    },
    async close() {
      if (closed) return;
      closed = true;
      push(null);
    },
  };
  return { socket, push };
}

async function waitForCachedDirCount(dir: string, expectedDirs: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const subdirs = fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
      : [];
    let complete = 0;
    for (const sub of subdirs) {
      const manifestPath = path.join(dir, sub.name, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { clips?: unknown[] };
      if ((manifest.clips?.length ?? 0) === 3) complete += 1;
    }
    if (complete >= expectedDirs) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${expectedDirs} complete wake-ack cache directories`);
}

test("VoiceRuntime end-to-end: pre-synthesis, pause ack, continuous skip, language refresh, and persistence", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-runtime-wake-ack-"));
  const vault = memoryVault();
  const { audio, pendingCapture, log } = createFakeAudio();
  const sampleBase64 = Buffer.from(makeTonePcm24k(260, 0.25)).toString("base64");
  let language: "zh-CN" | "en-US" = "zh-CN";
  let runtime: VoiceRuntime | undefined;
  let reopened: VoiceRuntime | undefined;

  try {
    runtime = new VoiceRuntime({
      vault,
      audio,
      protocol: createDoubaoDuplexV3Protocol(),
      wakeAckCacheDir: dir,
      wakeAckObserveWindowMs: 40,
      defaultLanguage: () => language,
      connect: async () =>
        createScriptedSocket((raw, push) => {
          const msg = JSON.parse(String(raw)) as { type?: string };
          if (msg.type === "session.create") {
            push(JSON.stringify({ type: "session.created", session: { id: "s" } }));
          } else if (msg.type === "speech_text_buffer.commit") {
            push(JSON.stringify({ type: "response.output_audio.delta", response_id: "r", delta: sampleBase64 }));
            push(JSON.stringify({ type: "response.output_audio.done", response_id: "r" }));
            push(JSON.stringify({ type: "response.done", response: { id: "r", status: "completed" } }));
          }
        }).socket,
      onState: () => {},
    });

    runtime.configure("doubao-test-key");
    runtime.configureVoiceId("zh_female_vv");
    await waitForCachedDirCount(dir, 1);

    // Pause after wake -> plays cached same-voice PCM.
    await runtime.enterStandby();
    await runtime.start({ fromWakeWord: true });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(log.wakeAckPcm.length, 1);
    assert.equal(log.readyCues, 0);
    runtime.stop();

    // Continuous wake speech -> suppresses wake ack.
    await runtime.enterStandby();
    pendingCapture.push(
      { pcm: makeCaptureFrame16k(0.25), timestampMs: 160, sampleRate: 16_000 },
      { pcm: makeCaptureFrame16k(0.28), timestampMs: 180, sampleRate: 16_000 },
    );
    await runtime.start({ fromWakeWord: true });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(log.wakeAckPcm.length, 1);
    runtime.stop();

    // Switch language to en-US and call refreshWakeAck() -> caches English clips too.
    language = "en-US";
    await runtime.enterStandby();
    runtime.refreshWakeAck();
    await waitForCachedDirCount(dir, 2);

    // Persist wakeAckMode across restarts.
    runtime.setWakeAckMode("chime");
    assert.equal(runtime.snapshot().wakeAckMode, "chime");
    runtime.close();

    reopened = new VoiceRuntime({
      vault,
      audio,
      protocol: createDoubaoDuplexV3Protocol(),
      connect: async () => createScriptedSocket(() => {}).socket,
      onState: () => {},
    });
    assert.equal(reopened.snapshot().wakeAckMode, "chime");
  } finally {
    runtime?.close();
    reopened?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CascadedVoiceSession system TTS wake ack, system_tts_done handoff, and mic_level skip", async () => {
  const vault = memoryVault({
    voice: JSON.stringify({
      providerId: "cascaded",
      wakeEnabled: true,
      wakeAckMode: "voice",
      cascaded: { asrMode: "local", ttsSource: "system", ttsVoiceId: "" },
    }),
  });
  const { audio, pendingCascaded, log } = createFakeAudio();

  const runtime = new VoiceRuntime({
    vault,
    audio,
    wakeAckObserveWindowMs: 35,
    defaultLanguage: () => "zh-CN",
    connect: async () => createScriptedSocket(() => {}).socket,
    onState: () => {},
  });

  try {
    // Pause after wake -> speaks via system TTS.
    await runtime.enterStandby();
    await runtime.start({ fromWakeWord: true });
    await new Promise((r) => setTimeout(r, 65));
    assert.equal(log.systemTts.length, 1);
    assert.ok(wakeAckPhrases("zh-CN").includes(log.systemTts[0]!.text));

    // Native system_tts_done cleanly settles wake ack so stop() does not need extra interrupt.
    const utteranceId = log.systemTts[0]!.id;
    pendingCascaded.push({
      kind: "system_tts_done",
      pcm: new Uint8Array(0),
      durationMs: 0,
      rms: 0,
      text: "",
      isEndpoint: false,
      stage: "",
      reason: "",
      utteranceId,
      charOffset: 0,
      charLength: 0,
      cancelled: false,
    });
    await new Promise((r) => setTimeout(r, 35));
    const stopsBefore = log.stopSystemTts;
    runtime.stop();
    assert.equal(log.stopSystemTts, stopsBefore, "completed system TTS ack must not fire redundant stopSystemTts");

    // Continuous speech (mic_level high) -> skips system TTS wake ack.
    await runtime.enterStandby();
    pendingCascaded.push(
      {
        kind: "mic_level",
        pcm: new Uint8Array(0),
        durationMs: 0,
        rms: 0.2,
        text: "",
        isEndpoint: false,
        stage: "",
        reason: "",
        utteranceId: "",
        charOffset: 0,
        charLength: 0,
        cancelled: false,
      },
      {
        kind: "mic_level",
        pcm: new Uint8Array(0),
        durationMs: 0,
        rms: 0.22,
        text: "",
        isEndpoint: false,
        stage: "",
        reason: "",
        utteranceId: "",
        charOffset: 0,
        charLength: 0,
        cancelled: false,
      },
    );
    await runtime.start({ fromWakeWord: true });
    await new Promise((r) => setTimeout(r, 65));
    assert.equal(log.systemTts.length, 1);
  } finally {
    runtime.close();
  }
});

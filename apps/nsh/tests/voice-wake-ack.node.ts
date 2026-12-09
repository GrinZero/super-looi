import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Buffer } from "node:buffer";
import {
  createDoubaoDuplexV3Protocol,
  createMossLiveProtocol,
} from "../runtime/voice/protocol.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";
import {
  WAKE_ACK_SAMPLE_RATE,
  WakeAckController,
  WakeAckStore,
  synthesizeMissingWakeAckClips,
  trimAndValidateWakeAckPcm,
  wakeAckCacheKey,
  wakeAckCredentialFingerprint,
  wakeAckPhrases,
  type WakeAckVoiceKey,
} from "../runtime/voice/wake-ack/index.js";

export function makeTonePcm24k(
  durationMs: number,
  amplitude = 0.25,
  leadSilenceMs = 0,
  tailSilenceMs = 0,
): Uint8Array {
  const leadSamples = Math.round(leadSilenceMs * 24);
  const activeSamples = Math.round(durationMs * 24);
  const tailSamples = Math.round(tailSilenceMs * 24);
  const total = leadSamples + activeSamples + tailSamples;
  const buf = new Uint8Array(total * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < activeSamples; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / 24_000) * amplitude * 32_767,
    );
    view.setInt16((leadSamples + i) * 2, sample, true);
  }
  return buf;
}

function createMinimalAudio() {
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
    start: () => {},
    beginWake: () => 1,
    startWake: async () => true,
    stop: () => {},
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
    setMuted: () => {},
    setCaptureMode: () => {},
    speakSystemTts: (id, text, lang) => log.systemTts.push({ id, text, lang }),
    stopSystemTts: () => {
      log.stopSystemTts += 1;
    },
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
  return { audio, log };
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

test("trimAndValidateWakeAckPcm trims silence, ramps edges, and rejects invalid clips", () => {
  const raw = makeTonePcm24k(320, 0.25, 220, 260);
  const trimmed = trimAndValidateWakeAckPcm(raw);
  assert.ok(trimmed);
  const trimmedMs = trimmed.byteLength / 48;
  assert.ok(trimmedMs >= 330 && trimmedMs <= 370, `unexpected trimmed duration ${trimmedMs}ms`);
  const view = new DataView(trimmed.buffer, trimmed.byteOffset, trimmed.byteLength);
  assert.equal(view.getInt16(0, true), 0, "fade-in must start at zero");
  assert.equal(view.getInt16(trimmed.byteLength - 2, true), 0, "fade-out must end at zero");

  assert.equal(trimAndValidateWakeAckPcm(new Uint8Array(24_000 * 2)), null);
  assert.equal(trimAndValidateWakeAckPcm(makeTonePcm24k(40, 0.25)), null);
  assert.equal(trimAndValidateWakeAckPcm(makeTonePcm24k(1_800, 0.25)), null);
  assert.equal(trimAndValidateWakeAckPcm(new Uint8Array(101)), null);
  assert.equal(WAKE_ACK_SAMPLE_RATE, 24_000);
});

test("WakeAckStore persists clips, separates custom baseUrl keys, avoids repeats, and evicts via LRU", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-wake-ack-"));
  let clock = 1_000;
  try {
    const store = new WakeAckStore(dir, () => (clock += 100));
    const keyA: WakeAckVoiceKey = {
      providerId: "cascaded",
      channel: "custom",
      model: "tts-1",
      voiceId: "alloy",
      baseUrl: "https://tts-a.example.com/v1",
      language: "zh-CN",
    };
    const keyB: WakeAckVoiceKey = { ...keyA, baseUrl: "https://tts-b.example.com/v1" };
    assert.notEqual(wakeAckCacheKey(keyA), wakeAckCacheKey(keyB));

    const phrases = wakeAckPhrases("zh-CN");
    const clip0 = makeTonePcm24k(260, 0.2);
    const clip1 = makeTonePcm24k(280, 0.22);
    const clip2 = makeTonePcm24k(300, 0.24);
    assert.equal(store.saveClip(keyA, 0, phrases[0]!, clip0), true);
    assert.equal(store.saveClip(keyA, 1, phrases[1]!, clip1), true);
    assert.equal(store.saveClip(keyA, 2, phrases[2]!, clip2), true);
    assert.equal(store.hasCompleteSet(keyA), true);

    const reloaded = new WakeAckStore(dir, () => (clock += 100));
    assert.equal(reloaded.preload(keyA), 3);
    assert.deepEqual(reloaded.missingPhraseIndices(keyA), []);

    let prev = -1;
    for (let i = 0; i < 10; i++) {
      const picked = reloaded.pickNextClip(keyA, () => 0);
      assert.ok(picked);
      assert.notEqual(picked.index, prev);
      prev = picked.index;
    }

    let latestKey: WakeAckVoiceKey = keyA;
    for (let v = 0; v < 13; v++) {
      latestKey = { ...keyA, voiceId: `voice_${v}` };
      reloaded.saveClip(latestKey, 0, phrases[0]!, clip0);
    }
    const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    assert.equal(dirs.length, 12);
    assert.ok(dirs.some((d) => d.name === wakeAckCacheKey(latestKey)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("synthesizeMissingWakeAckClips drains response_done without phrase desync and redacts secrets", async () => {
  const durationsByPhrase: Record<string, number> = { "我在": 220, "嗯？": 340, "在呢": 460 };
  const doubaoKey: WakeAckVoiceKey = {
    providerId: "doubao",
    channel: "doubao",
    model: "1.2.6.1",
    voiceId: "zh_female_vv",
    language: "zh-CN",
  };
  const savedDoubao: Array<{ index: number; phrase: string; ms: number }> = [];

  const doubaoRes = await synthesizeMissingWakeAckClips({
    target: {
      kind: "realtime",
      key: doubaoKey,
      createProtocol: () => createDoubaoDuplexV3Protocol(),
      apiKey: "sk-secret-doubao",
      connect: async () =>
        createScriptedSocket((raw, push) => {
          const msg = JSON.parse(String(raw)) as { type?: string; text?: string };
          if (msg.type === "session.create") {
            push(JSON.stringify({ type: "session.created", session: { id: "s1" } }));
          } else if (msg.type === "speech_text_buffer.commit") {
            const ms = durationsByPhrase[msg.text ?? ""] ?? 250;
            const b64 = Buffer.from(makeTonePcm24k(ms, 0.25, 40, 40)).toString("base64");
            push(JSON.stringify({ type: "response.output_audio.delta", response_id: "r", delta: b64 }));
            push(JSON.stringify({ type: "response.output_audio.done", response_id: "r" }));
            // Real providers always emit response.done after output_audio.done!
            push(JSON.stringify({ type: "response.done", response: { id: "r", status: "completed" } }));
          }
        }).socket,
    },
    missingIndices: [0, 1, 2],
    signal: new AbortController().signal,
    onClip: (index, phrase, pcm) => savedDoubao.push({ index, phrase, ms: Math.round(pcm.byteLength / 48) }),
  });

  assert.equal(doubaoRes.savedCount, 3);
  assert.equal(savedDoubao.length, 3);
  // Confirm each phrase saved its OWN matching audio (no off-by-one desync).
  assert.ok(savedDoubao[0]!.ms < savedDoubao[1]!.ms && savedDoubao[1]!.ms < savedDoubao[2]!.ms);

  // MOSS 1.1 native multi-step handshake with response.ended + rambling clip guard.
  const mossKey: WakeAckVoiceKey = {
    providerId: "moss",
    channel: "moss",
    model: "moss-live-1.1",
    voiceId: "moss-v1",
    language: "zh-CN",
  };
  let mossTurn = 0;
  const savedMoss: number[] = [];
  const mossRes = await synthesizeMissingWakeAckClips({
    target: {
      kind: "realtime",
      key: mossKey,
      createProtocol: () => createMossLiveProtocol({ model: "moss-live-1.1" }),
      apiKey: "sk-moss-secret",
      connect: async () =>
        createScriptedSocket((raw, push) => {
          const msg = JSON.parse(String(raw)) as { action?: string };
          if (msg.action === "attach_session") {
            push(JSON.stringify({ action: "session_attached", data: { session_id: "ms1" } }));
          } else if (msg.action === "change_voice") {
            push(JSON.stringify({ action: "voice_changed", data: {} }));
          } else if (msg.action === "session.update") {
            push(JSON.stringify({ action: "session.updated", data: {} }));
          } else if (msg.action === "response.create") {
            mossTurn += 1;
            push(JSON.stringify({ action: "response.audio.context", data: { run_id: `r${mossTurn}`, turn_id: `${mossTurn}`, chunk_id: `c${mossTurn}` } }));
            push(mossTurn === 1 ? makeTonePcm24k(1_900, 0.25) : makeTonePcm24k(280, 0.25));
            push(JSON.stringify({ action: "response.audio.done", data: { run_id: `r${mossTurn}`, turn_id: `${mossTurn}` } }));
          } else if (msg.action === "playback.completed") {
            push(JSON.stringify({ action: "response.ended", data: { run_id: `r${mossTurn}`, turn_id: `${mossTurn}`, status: "completed" } }));
          }
        }).socket,
    },
    missingIndices: [0, 1],
    signal: new AbortController().signal,
    onClip: (index) => savedMoss.push(index),
  });
  assert.equal(mossRes.attemptedCount, 2);
  assert.deepEqual(savedMoss, [1]);

  // Verify API key redaction when connect/provider error echoes the key.
  const secretKey = "sk-top-secret-999";
  const failed = await synthesizeMissingWakeAckClips({
    target: {
      kind: "realtime",
      key: doubaoKey,
      createProtocol: () => createDoubaoDuplexV3Protocol(),
      apiKey: secretKey,
      connect: async () => {
        throw new Error(`Unauthorized for key ${secretKey}`);
      },
    },
    missingIndices: [0],
    signal: new AbortController().signal,
    onClip: () => {},
  });
  assert.ok(failed.failure);
  assert.equal(failed.failure.reason.includes(secretKey), false);
  assert.ok(failed.failure.reason.includes("[REDACTED]"));
});

test("WakeAckController handles pause playback, barge-in, continuous skip, system_tts_done, and credential-change backoff reset", async () => {
  const { audio, log } = createMinimalAudio();
  const events: string[] = [];
  let synthCalls = 0;
  const controller = new WakeAckController({
    audio,
    observeWindowMs: 25,
    synthDebounceMs: 10,
    speechRmsThreshold: 0.08,
    speechStreakRequired: 2,
    onEvent: (ev) => events.push(ev.kind),
    synthesize: async ({ target, onClip }) => {
      synthCalls += 1;
      if (synthCalls === 1) {
        return {
          savedCount: 0,
          attemptedCount: 1,
          aborted: false,
          failure: { stage: "wake_ack.realtime", code: "401", reason: "bad key" },
        };
      }
      onClip(0, "我在", trimAndValidateWakeAckPcm(makeTonePcm24k(280, 0.25))!);
      onClip(1, "嗯？", trimAndValidateWakeAckPcm(makeTonePcm24k(280, 0.25))!);
      onClip(2, "在呢", trimAndValidateWakeAckPcm(makeTonePcm24k(280, 0.25))!);
      return { savedCount: 3, attemptedCount: 3, aborted: false };
    },
  });

  const key: WakeAckVoiceKey = {
    providerId: "doubao",
    channel: "doubao",
    model: "1.2.6.1",
    voiceId: "vv",
    language: "zh-CN",
  };
  const makeProfile = (apiKey: string) => ({
    key,
    credentialFingerprint: wakeAckCredentialFingerprint(apiKey),
    target: {
      kind: "realtime" as const,
      key,
      createProtocol: () => createDoubaoDuplexV3Protocol(),
      apiKey,
      connect: async () => createScriptedSocket(() => {}).socket,
    },
  });

  // First bad key fails and enters backoff; rotating API key clears backoff immediately.
  controller.syncProfile(makeProfile("bad-key"), { mode: "voice", allowSynthesize: true });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(synthCalls, 1);

  controller.syncProfile(makeProfile("good-key"), { mode: "voice", allowSynthesize: true });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(synthCalls, 2);
  assert.equal(controller.store.hasCompleteSet(key), true);

  // Pause wake plays cached PCM; mid-ack speech clears playback.
  controller.arm({ mode: "voice", quietHours: false, muted: false, language: "zh-CN" });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(log.wakeAckPcm.length, 1);
  controller.observeUserAudio({ speechDetected: true });
  assert.equal(log.clearPlayback, 1);

  // Continuous speech skips ack.
  controller.arm({ mode: "voice", quietHours: false, muted: false, language: "zh-CN" });
  controller.observeUserAudio({ rms: 0.14 });
  controller.observeUserAudio({ rms: 0.16 });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(log.wakeAckPcm.length, 1);
  assert.ok(events.includes("skipped_continuous_speech"));

  // Assistant speaking clears state WITHOUT clearing playback.
  controller.arm({ mode: "voice", quietHours: false, muted: false, language: "zh-CN" });
  await new Promise((r) => setTimeout(r, 45));
  const clearsBefore = log.clearPlayback;
  controller.markAssistantSpeaking();
  assert.equal(log.clearPlayback, clearsBefore);
  assert.equal(controller.state, "idle");

  // System TTS completes immediately on notifySystemTtsDone.
  controller.syncProfile(
    { key: { ...key, providerId: "cascaded", channel: "system" }, target: { kind: "system_tts", key } },
    { mode: "voice", allowSynthesize: false },
  );
  controller.arm({ mode: "voice", quietHours: false, muted: false, language: "zh-CN" });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(controller.state, "playing_system_tts");
  assert.equal(log.systemTts.length, 1);
  controller.notifySystemTtsDone(log.systemTts[0]!.id);
  assert.equal(controller.state, "idle");

  // Quiet hours / off suppress; chime fires immediately.
  controller.arm({ mode: "voice", quietHours: true, muted: false, language: "zh-CN" });
  controller.arm({ mode: "off", quietHours: false, muted: false, language: "zh-CN" });
  controller.arm({ mode: "chime", quietHours: false, muted: false, language: "zh-CN" });
  assert.equal(log.softCues, 1);
  controller.dispose();
});

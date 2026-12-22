import assert from "node:assert/strict";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import { createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { logVoiceDiag, summarizeAudioDiag } from "../runtime/voice/echo-diag.js";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class MockSocket implements VoiceSocket {
  writes: Array<Record<string, unknown>> = [];
  private reader?: (value: string | null) => void;
  private pending: Array<string | null> = [];
  read(): Promise<string | null> {
    if (this.pending.length) return Promise.resolve(this.pending.shift()!);
    return new Promise((resolve) => {
      this.reader = resolve;
    });
  }
  async write(value: string) {
    this.writes.push(JSON.parse(value));
  }
  async close() {
    this.push(null);
  }
  push(value: unknown) {
    const raw = value === null ? null : JSON.stringify(value);
    if (this.reader) {
      const read = this.reader;
      this.reader = undefined;
      read(raw);
    } else {
      this.pending.push(raw);
    }
  }
}

test("summarizeAudioDiag keeps route, echo gate, and AEC metrics compact without type casts", () => {
  const summary = summarizeAudioDiag({
    state: "running",
    permission: "granted",
    route: "Speaker",
    error: "",
    queuedPlaybackMs: 123.456,
    captureMode: "conversation",
    wakeWord: "",
    kwsReady: true,
    aecBackend: "sonora_aec3",
    aecActive: true,
    aecDelayMs: 42,
    aecMeasuredDelayMs: 48,
    aecErleDb: 15.67,
    echoGateSuppressed: true,
    echoGateReason: "cue_speech",
    echoGateHangoverMs: 450,
    echoGateBargeInActive: false,
    echoGateSuppressedFrames: 12,
    echoGateBargeInCount: 1,
    echoGateLastBargeInReason: "barge_in_near_end_erle",
    echoRefRms: 0.23456,
  });
  assert.deepEqual(summary, {
    route: "Speaker",
    captureMode: "conversation",
    queuedMs: 123.5,
    aecBackend: "sonora_aec3",
    aecActive: true,
    aecDelayMs: 42,
    aecMeasuredDelayMs: 48,
    aecErleDb: 15.7,
    gateSuppressed: true,
    gateReason: "cue_speech",
    gateHangoverMs: 450,
    gateBargeIn: false,
    gateSuppressedFrames: 12,
    gateBargeInCount: 1,
    gateLastBargeInReason: "barge_in_near_end_erle",
    echoRefRms: 0.235,
  });
});

test("VoiceRuntime logs redacted [voice.diag] snapshots without leaking transcript or polling audio.status()", async (t) => {
  const logs: Array<Record<string, unknown>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (args[0] === "[voice.diag]" && args[1] && typeof args[1] === "object") {
      logs.push(args[1] as Record<string, unknown>);
    }
  };
  t.after(() => {
    console.info = origInfo;
  });

  const slots = new Map<string, string>([
    ["model", JSON.stringify({ credentials: { openai: { type: "api_key", key: "k" } } })],
  ]);
  const vault = {
    get: (k: string) => slots.get(k) ?? "",
    set: (k: string, v: string) => void slots.set(k, v),
    remove: (k: string) => void slots.delete(k),
  };
  let queuedPlaybackMs = 0;
  let mode = "idle";
  let statusCalls = 0;
  const audio: VoiceAudioPort = {
    beginWake: () => 0,
    startWake: async () => true,
    requestPermission: () => "granted",
    start: () => {},
    stop: () => {
      mode = "idle";
    },
    enqueue: (pcm) => {
      queuedPlaybackMs += pcm.length / 48;
    },
    clearPlayback: () => {
      queuedPlaybackMs = 0;
    },
    setMuted: () => {},
    setCaptureMode: (next) => {
      mode = next;
    },
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => {
      statusCalls += 1;
      return {
        state: "running",
        permission: "granted",
        route: "Speaker",
        error: "",
        queuedPlaybackMs,
        captureMode: mode,
        wakeWord: "",
        kwsReady: true,
        aecBackend: "sonora_aec3",
        aecActive: true,
        aecMeasuredDelayMs: 44,
        echoGateSuppressed: queuedPlaybackMs > 0,
        echoGateReason: queuedPlaybackMs > 0 ? "playback" : "none",
        echoGateHangoverMs: queuedPlaybackMs > 0 ? 450 : 0,
        echoGateSuppressedFrames: 7,
        echoGateBargeInCount: 0,
      };
    },
  };

  // Direct logVoiceDiag with a snapshot must NEVER touch audio.status().
  const beforeDirect = statusCalls;
  logVoiceDiag("manual_probe", { ok: true }, audio.status());
  assert.equal(statusCalls, beforeDirect + 1);

  const sockets: MockSocket[] = [];
  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new MockSocket();
      sockets.push(s);
      return s;
    },
    onState: () => {},
  });

  await voice.start();
  const socket = sockets[0]!;
  socket.push({
    type: "session.updated",
    session: {
      id: "sess_diag",
      audio: {
        input: {
          turn_detection: { type: "server_vad", threshold: 0.5, secret_field: "SHOULD_NOT_LEAK" },
          noise_reduction: null,
          transcription: { model: "gpt-4o-mini-transcribe", prompt: "USER_PROMPT_SECRET" },
        },
      },
    },
  });
  await wait(25);
  socket.push({
    type: "response.output_audio.delta",
    response_id: "r1",
    item_id: "item_1",
    content_index: 0,
    delta: Buffer.alloc(960).toString("base64"),
  });
  await wait(30);
  socket.push({ type: "input_audio_buffer.speech_started", item_id: "u_item_1" });
  const secretTranscript = "验证码是 123456";
  socket.push({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "u_item_1",
    transcript: secretTranscript,
  });
  await wait(30);
  voice.stop();

  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes(secretTranscript), "diagnostic log leaked raw user transcript");
  assert.ok(!serialized.includes("123456"), "diagnostic log leaked transcript digits");
  assert.ok(!serialized.includes("SHOULD_NOT_LEAK"), "diagnostic log leaked unknown turn_detection field");
  assert.ok(!serialized.includes("USER_PROMPT_SECRET"), "diagnostic log leaked transcription prompt");

  const events = logs.map((entry) => entry.event);
  assert.ok(events.includes("session_updated"), `missing session_updated in ${events}`);
  assert.ok(events.includes("response_audio_started"), `missing response_audio_started in ${events}`);
  assert.ok(events.includes("speech_started"), `missing speech_started in ${events}`);
  assert.ok(events.includes("speech_stopped"), `missing speech_stopped in ${events}`);
  assert.ok(events.includes("interrupt"), `missing interrupt in ${events}`);

  const sessionEvt = logs.find((e) => e.event === "session_updated")!;
  assert.deepEqual(sessionEvt.sessionConfig, {
    turn_detection: { type: "server_vad", threshold: 0.5 },
    noise_reduction: null,
    transcription: { model: "gpt-4o-mini-transcribe" },
  });
  assert.equal((sessionEvt.audio as { aecMeasuredDelayMs?: number }).aecMeasuredDelayMs, 44);
  assert.equal((sessionEvt.audio as { route?: string }).route, "Speaker");

  const stoppedEvt = logs.find((e) => e.event === "speech_stopped")!;
  assert.equal(stoppedEvt.itemId, "u_item_1");
  assert.equal(stoppedEvt.transcriptLen, secretTranscript.length);
  assert.equal("transcriptPreview" in stoppedEvt, false);
});

test("R2-P1-1: JS tick skips fallback silence while native echo gate holds undecided candidates", async () => {
  const { tick } = await import("../runtime/voice/live-tick.js");
  const { VoiceAudioPipeline } = await import("../runtime/voice/audio-pipeline.js");
  const { createOpenAiRealtimeProtocol } = await import("@super-looi/runtime/voice");

  const runDeterministic = async (
    name: string,
    perTickDequeue: number[],
    perTickHolding: boolean[],
    nonzeroFrameIndices: Set<number>,
  ) => {
    let sentFrames = 0;
    let sentNonzero = 0;
    let tickIdx = 0;
    let packetSeq = 0;
    const audio: VoiceAudioPort = {
      beginWake: () => 0,
      startWake: async () => true,
      requestPermission: () => "granted",
      start: () => {},
      stop: () => {},
      enqueue: () => {},
      clearPlayback: () => {},
      setMuted: () => {},
      setCaptureMode: () => {},
      playReadyCue: () => {},
      drainCapture: () => {
        const count = perTickDequeue[tickIdx] ?? 0;
        const out = [];
        for (let i = 0; i < count; i += 1) {
          const pcm = new Uint8Array(640);
          if (nonzeroFrameIndices.has(packetSeq)) {
            pcm[0] = 0x20;
            pcm[1] = 0x10;
          }
          packetSeq += 1;
          out.push({ pcm, timestampMs: (packetSeq - 1) * 20, sampleRate: 16_000 });
        }
        return out;
      },
      status: () => ({
        state: "running",
        permission: "granted",
        error: "",
        queuedPlaybackMs: 200,
        captureMode: "conversation",
        wakeWord: "",
        kwsReady: true,
        echoGateHolding: perTickHolding[tickIdx] ?? false,
      }),
    };
    const fakeRuntime = {
      disposed: false,
      purpose: "conversation",
      phase: "listening",
      muted: false,
      audioWriting: false,
      fastPathHoldActive: false,
      fastPathRewindQueue: [] as Uint8Array[],
      options: { audio, protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }) },
      audioPipeline: new VoiceAudioPipeline(),
      transport: { pendingWriteCount: 0 },
      lastAudioStatus: undefined as unknown,
      nextTickAt: 0,
      scheduleTick: () => {},
      handleFastpathEvents: () => {},
      failWithCause: (_s: string, err: unknown) => {
        throw err;
      },
      sendAudio: async (frame: Uint8Array) => {
        sentFrames += 1;
        if (frame.some((b) => b !== 0)) sentNonzero += 1;
      },
      noticeQueue: [],
      canDispatchNotice: () => false,
    };

    for (let i = 0; i < perTickDequeue.length; i += 1) {
      tickIdx = i;
      tick.call(fakeRuntime as never);
      await wait(1);
    }
    tickIdx = perTickDequeue.length;
    while (fakeRuntime.audioPipeline.captureQueueLength > 0) {
      tick.call(fakeRuntime as never);
      await wait(1);
    }
    const expectedTotal = perTickDequeue.reduce((a, b) => a + b, 0);
    assert.equal(
      sentFrames,
      expectedTotal,
      `${name}: expected exactly ${expectedTotal} frames (${expectedTotal * 20} ms), got ${sentFrames} (${sentFrames * 20} ms)`,
    );
    assert.equal(sentNonzero, nonzeroFrameIndices.size, `${name}: nonzero count mismatch`);
  };

  // 1) Confirmed onset (12 frames: 7 held, 8 released, then 4 steady).
  await runDeterministic(
    "confirm_12",
    [0, 0, 0, 0, 0, 0, 0, 8, 1, 1, 1, 1],
    [true, true, true, true, true, true, true, false, false, false, false, false],
    new Set(Array.from({ length: 12 }, (_, i) => i)),
  );
  // 2) Single rejected candidate (15 frames: 9 held, then flushed as 10 silence, then 5 silence).
  await runDeterministic(
    "reject_15",
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 1, 1, 1, 1, 1],
    [true, true, true, true, true, true, true, true, true, false, false, false, false, false, false],
    new Set(),
  );
  // 3) 10 consecutive rejected candidates (150 frames total, strictly 3000 ms, ZERO inflation).
  const dequeues10 = Array.from({ length: 10 }, () => [0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 1, 1, 1, 1, 1]).flat();
  const holdings10 = Array.from({ length: 10 }, () => [
    true, true, true, true, true, true, true, true, true, false, false, false, false, false, false,
  ]).flat();
  await runDeterministic("reject_10x15", dequeues10, holdings10, new Set());
});

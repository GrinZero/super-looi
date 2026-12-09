import assert from "node:assert/strict";
import test from "node:test";
import { createMossLiveProtocol } from "@super-looi/runtime/voice";
import { LiveVoiceSession } from "../runtime/voice/live-session.js";
import {
  MOSS_TTS_FALLBACK_MODEL,
  MossTtsError,
  resolveMossTtsUrl,
  synthesizeMossTtsStream,
} from "../runtime/voice/moss-tts.js";
import { synthesizeMissingWakeAckClips } from "../runtime/voice/wake-ack/synthesizer.js";
import type { VoiceAudioPort, VoiceSocket, VoiceState } from "../runtime/voice/types.js";

function makeStereo48kTone(durationMs: number, amplitude = 6000): Uint8Array {
  const frames = Math.round((48_000 * durationMs) / 1000);
  const out = new Uint8Array(frames * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 48_000));
    view.setInt16(i * 4, sample, true);
    view.setInt16(i * 4 + 2, sample, true);
  }
  return out;
}

function createChunkedPcmResponse(
  pcm: Uint8Array,
  options: { chunkSizes?: readonly number[]; sampleRate?: number; channels?: number; delayMs?: number } = {},
): Response {
  const sizes = options.chunkSizes ?? [1024];
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let offset = 0;
      let idx = 0;
      while (offset < pcm.byteLength) {
        const size = sizes[idx % sizes.length]!;
        idx += 1;
        const next = Math.min(pcm.byteLength, offset + size);
        controller.enqueue(pcm.subarray(offset, next));
        offset = next;
        if (options.delayMs) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "audio/pcm",
      "x-sample-rate": String(options.sampleRate ?? 48_000),
      "x-channels": String(options.channels ?? 2),
      "x-bit-depth": "16",
    },
  });
}

function createFakeAudio() {
  let queuedPlaybackMs = 0;
  let muted = false;
  const enqueued: Array<{ pcm: Uint8Array; rate: number }> = [];
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 1,
    startWake: async () => true,
    stop: () => {
      queuedPlaybackMs = 0;
    },
    enqueue: (pcm, rate) => {
      enqueued.push({ pcm: pcm.slice(), rate });
      queuedPlaybackMs += (pcm.byteLength / 2 / rate) * 1000;
    },
    clearPlayback: () => {
      queuedPlaybackMs = 0;
    },
    setMuted: (value) => {
      muted = value;
    },
    setCaptureMode: () => {},
    playReadyCue: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs,
      captureMode: "conversation",
      wakeWord: "",
      kwsReady: true,
    }),
  };
  return {
    audio,
    enqueued,
    isMuted: () => muted,
    drainPlayback: () => {
      queuedPlaybackMs = 0;
    },
  };
}

function createFakeMossSocket() {
  const sentFrames: Array<Record<string, unknown> | Uint8Array> = [];
  const inbox: Array<string | Uint8Array | null> = [];
  let waiter: ((value: string | Uint8Array | null) => void) | undefined;
  let closed = false;

  const push = (frame: Record<string, unknown> | Uint8Array | null) => {
    const raw = frame === null || frame instanceof Uint8Array ? frame : JSON.stringify(frame);
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(raw);
    } else {
      inbox.push(raw);
    }
  };

  const socket: VoiceSocket = {
    read: () => {
      if (inbox.length > 0) return Promise.resolve(inbox.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    write: async (value) => {
      if (value instanceof Uint8Array) {
        sentFrames.push(value);
        return;
      }
      const parsed = JSON.parse(value) as Record<string, unknown>;
      sentFrames.push(parsed);
      if (parsed.action === "attach_session") {
        push({ action: "session_attached", data: { session_id: "moss-sess-1" } });
      } else if (parsed.action === "session.update") {
        push({ action: "session.updated", data: { error: "" } });
      }
    },
    close: async () => {
      closed = true;
      push(null);
    },
  };

  return { socket, sentFrames, push };
}

test("resolveMossTtsUrl derives matching /v1/audio/speech endpoint", () => {
  assert.equal(resolveMossTtsUrl(), "https://api.mosi.cn/v1/audio/speech");
  assert.equal(
    resolveMossTtsUrl("wss://api.mosi.cn/v1/realtime?model=moss-live-1.0"),
    "https://api.mosi.cn/v1/audio/speech",
  );
  assert.equal(
    resolveMossTtsUrl("ws://127.0.0.1:8787/v1/realtime?model=moss-live-1.0"),
    "http://127.0.0.1:8787/v1/audio/speech",
  );
});

test("synthesizeMossTtsStream handles unaligned 48k stereo chunks, preserves errors, and redacts API key", async () => {
  const tone48k = makeStereo48kTone(100); // 4800 frames * 4 bytes = 19200 bytes -> 2400 samples * 2 bytes = 4800 bytes
  const received: Uint8Array[] = [];
  let capturedBody: Record<string, unknown> | undefined;
  let capturedAuth = "";

  const result = await synthesizeMossTtsStream({
    realtimeUrl: "wss://api.mosi.cn/v1/realtime?model=moss-live-1.0",
    apiKey: "sk-moss-secret-test",
    voiceId: "6c3152b1-1d4f-4e49-ade3-09f447712fec",
    text: "测试分片对齐",
    fetch: async (_input, init) => {
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return createChunkedPcmResponse(tone48k, { chunkSizes: [7, 13, 31, 509] });
    },
    onPcm24kChunk: (chunk) => {
      received.push(chunk);
    },
  });

  assert.equal(capturedAuth, "Bearer sk-moss-secret-test");
  assert.equal(capturedBody?.model, MOSS_TTS_FALLBACK_MODEL);
  assert.equal(capturedBody?.voice_id, "6c3152b1-1d4f-4e49-ade3-09f447712fec");
  assert.equal(capturedBody?.response_format, "pcm");
  assert.equal(capturedBody?.stream, true);
  assert.equal(result.sampleRate, 48_000);
  assert.equal(result.channels, 2);
  assert.equal(result.totalBytes, 4800);
  const totalReceived = received.reduce((sum, c) => sum + c.byteLength, 0);
  assert.equal(totalReceived, 4800);

  // Error transparency & key redaction
  await assert.rejects(
    () =>
      synthesizeMossTtsStream({
        apiKey: "sk-moss-secret-test",
        voiceId: "bad-voice",
        text: "测试错误",
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "invalid_field_value",
                message: "voice_id rejected for sk-moss-secret-test",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          ),
        onPcm24kChunk: () => {},
      }),
    (err: unknown) => {
      assert.ok(err instanceof MossTtsError);
      assert.equal(err.stage, "tts.moss");
      assert.equal(err.code, "invalid_field_value");
      assert.equal(err.statusCode, 400);
      assert.ok(!err.message.includes("sk-moss-secret-test"));
      assert.ok(err.message.includes("[redacted]"));
      return true;
    },
  );
});

test("MOSS 1.1 LiveVoiceSession uses native response.create (speech & instructions) without HTTP TTS", async (t) => {
  const fakeAudio = createFakeAudio();
  const fakeSocket = createFakeMossSocket();
  let httpCalls = 0;
  let readyResolve!: () => void;
  const readyPromise = new Promise<void>((r) => {
    readyResolve = r;
  });

  const session = new LiveVoiceSession({
    apiKey: "sk-moss-live-11",
    voiceId: "6c3152b1-1d4f-4e49-ade3-09f447712fec",
    initialLanguage: "zh-CN",
    fromWakeWord: false,
    protocol: createMossLiveProtocol(),
    audio: fakeAudio.audio,
    connect: async () => fakeSocket.socket,
    fetch: async () => {
      httpCalls += 1;
      throw new Error("Should not call HTTP TTS for live MOSS 1.1 proactive notices");
    },
    onStatePatch: (patch) => {
      if (patch.phase === "listening") readyResolve();
    },
    onSessionComplete: () => {},
    onSessionError: (msg) => {
      assert.fail(`Unexpected session error: ${msg}`);
    },
  });
  t.after(() => session.dispose("immediate"));

  await session.open();
  await readyPromise;

  const verbatimResult = new Promise<{ completed: boolean; interruptedReason?: string }>((resolve) => {
    session.enqueueNotice({
      id: "notice-moss-11-speech",
      spokenText: "你的后台任务已经完成了。",
      contextNote: "[Background Task] 汇总完成",
      onResult: resolve,
    });
  });
  await new Promise((r) => setTimeout(r, 30));

  fakeSocket.push({ action: "response.created", data: { run_id: "r1", turn_id: "1" } });
  fakeSocket.push({ action: "response.audio.done", data: { run_id: "r1", turn_id: "1" } });
  fakeSocket.push({ action: "response.ended", data: { run_id: "r1", turn_id: "1", status: "completed" } });
  assert.deepEqual(await verbatimResult, { completed: true });

  const nonVerbatimResult = new Promise<{ completed: boolean; interruptedReason?: string }>((resolve) => {
    session.enqueueNotice({
      id: "notice-moss-11-inst",
      spokenText: "用一句话提醒主人喝水",
      verbatim: false,
      delivery: "interrupt",
      onResult: resolve,
    });
  });
  await new Promise((r) => setTimeout(r, 30));
  fakeSocket.push({ action: "response.created", data: { run_id: "r2", turn_id: "2" } });
  fakeSocket.push({ action: "response.ended", data: { run_id: "r2", turn_id: "2", status: "completed" } });
  assert.deepEqual(await nonVerbatimResult, { completed: true });

  const jsonFrames = fakeSocket.sentFrames.filter(
    (f): f is Record<string, unknown> => !(f instanceof Uint8Array),
  );
  assert.equal(httpCalls, 0);
  assert.ok(
    jsonFrames.some(
      (f) =>
        f.action === "response.create" &&
        (f.response as { speech?: string; interrupt?: boolean } | undefined)?.speech === "你的后台任务已经完成了。" &&
        (f.response as { interrupt?: boolean } | undefined)?.interrupt === false,
    ),
  );
  assert.ok(
    jsonFrames.some(
      (f) =>
        f.action === "response.create" &&
        (f.response as { instructions?: string; interrupt?: boolean } | undefined)?.instructions === "用一句话提醒主人喝水" &&
        (f.response as { interrupt?: boolean } | undefined)?.interrupt === true,
    ),
  );
  assert.equal(
    jsonFrames.some((f) => f.action === "session.commentary.append"),
    false,
    "MOSS 1.1 proactive notices must use response.create instead of session.commentary.append",
  );

  session.dispose("graceful");
  await new Promise((r) => setTimeout(r, 20));
  const afterCloseFrames = fakeSocket.sentFrames.filter(
    (f): f is Record<string, unknown> => !(f instanceof Uint8Array),
  );
  assert.ok(afterCloseFrames.some((f) => f.action === "session.close"));
});

test("MOSS 1.1 wake-ack pre-synthesis uses native response.create speech with playback acks and no HTTP TTS", async () => {
  const tone24k = new Uint8Array(24_000 * 2 * 0.3);
  const view = new DataView(tone24k.buffer);
  for (let i = 0; i < tone24k.byteLength / 2; i++) {
    view.setInt16(i * 2, Math.round(6000 * Math.sin((2 * Math.PI * 440 * i) / 24_000)), true);
  }
  const sent: Record<string, unknown>[] = [];
  let httpCalls = 0;
  const clips: Array<{ index: number; phrase: string; bytes: number }> = [];

  const result = await synthesizeMissingWakeAckClips({
    target: {
      kind: "realtime",
      key: {
        providerId: "moss",
        channel: "moss",
        model: "moss-live-1.1",
        voiceId: "6c3152b1-1d4f-4e49-ade3-09f447712fec",
        language: "zh-CN",
      },
      createProtocol: () => createMossLiveProtocol(),
      apiKey: "sk-moss-wake-test",
      connect: async () => {
        const inbox: Array<string | Uint8Array | null> = [];
        let waiter: ((v: string | Uint8Array | null) => void) | undefined;
        const push = (v: string | Uint8Array | null) => {
          if (waiter) {
            const r = waiter;
            waiter = undefined;
            r(v);
          } else {
            inbox.push(v);
          }
        };
        return {
          read: () => (inbox.length > 0 ? Promise.resolve(inbox.shift()!) : new Promise((r) => { waiter = r; })),
          write: async (raw) => {
            if (typeof raw !== "string") return;
            const frame = JSON.parse(raw) as Record<string, unknown>;
            sent.push(frame);
            if (frame.action === "attach_session") {
              push(JSON.stringify({ action: "session_attached", data: { session_id: "wk-1" } }));
            } else if (frame.action === "session.update") {
              push(JSON.stringify({ action: "session.updated", data: { error: "" } }));
            } else if (frame.action === "response.create") {
              push(JSON.stringify({ action: "response.created", data: { run_id: "r-wk", turn_id: "1" } }));
              push(JSON.stringify({ action: "response.audio.context", data: { run_id: "r-wk", turn_id: "1", chunk_id: "c1" } }));
              push(tone24k);
              push(JSON.stringify({ action: "response.audio.done", data: { run_id: "r-wk", turn_id: "1" } }));
            } else if (frame.action === "playback.completed") {
              push(JSON.stringify({ action: "response.ended", data: { run_id: "r-wk", turn_id: "1", status: "completed" } }));
            }
          },
          close: async () => { push(null); },
        };
      },
      fetch: async () => {
        httpCalls += 1;
        throw new Error("Should not call HTTP TTS for MOSS 1.1 wake-ack synthesis");
      },
    },
    missingIndices: [0],
    signal: new AbortController().signal,
    onClip: (index, phrase, pcm24k) => {
      clips.push({ index, phrase, bytes: pcm24k.byteLength });
    },
  });

  assert.equal(httpCalls, 0);
  assert.equal(result.savedCount, 1);
  assert.equal(result.failure, undefined);
  assert.equal(clips.length, 1);
  assert.ok(clips[0]!.bytes > 0);
  assert.ok(sent.some((f) => f.action === "response.create" && typeof (f.response as { speech?: string })?.speech === "string"));
  assert.ok(sent.some((f) => f.action === "playback.chunk.completed" && f.chunk_id === "c1"));
  assert.ok(sent.some((f) => f.action === "playback.completed" && f.run_id === "r-wk"));
  assert.ok(sent.some((f) => f.action === "session.close"));
});


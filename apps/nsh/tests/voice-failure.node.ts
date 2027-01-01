import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { VoiceCredentialStore } from "../runtime/voice/credentials.js";
import { LiveVoiceSession } from "../runtime/voice/live-session.js";
import type { VoiceAudioPort, VoiceSocket } from "../runtime/voice/types.js";
import { createMossLiveProtocol, createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { createLangfuseTracer, type TraceObservation } from "@super-looi/runtime/telemetry";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const apiKey = "test-voice-secret";

function setup(
  t: TestContext,
  connect: () => Promise<VoiceSocket>,
  preview = false,
  previewInput = async () => new Uint8Array(640),
  protocol = preview ? createMossLiveProtocol() : createOpenAiRealtimeProtocol(),
) {
  const observations: TraceObservation[] = [];
  const errors: string[] = [];
  const logs: unknown[][] = [];
  const patches: Array<Record<string, unknown>> = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logs.push(args); });
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted", start: () => {}, beginWake: () => 0,
    startWake: async () => true, stop: () => {}, enqueue: () => {},
    clearPlayback: () => {}, setMuted: () => {}, setCaptureMode: () => {},
    playReadyCue: () => {}, drainCapture: () => [],
    status: () => ({ state: "running", permission: "granted", error: "",
      queuedPlaybackMs: 0, captureMode: "conversation", wakeWord: "", kwsReady: true }),
  };
  const session = new LiveVoiceSession({
    apiKey, voiceId: "draft-voice", previewText: "你好，试听必须完整读到最后。", initialLanguage: "zh-CN", fromWakeWord: false,
    sessionId: "failure-test-session", protocol,
    ...(preview ? { purpose: "preview" as const } : {}),
    audio, connect, previewInput,
    tracer: createLangfuseTracer({ onObservation: (record) => observations.push(record) }),
    onStatePatch: patch => { patches.push(patch); }, onSessionComplete: () => session.dispose("immediate"),
    onSessionError: (message) => { errors.push(message); session.dispose("immediate"); },
  });
  t.after(() => session.dispose("immediate"));
  const failure = () => JSON.parse(errors[0].slice(errors[0].indexOf("|") + 1));
  const ended = (name: string) => observations.filter((item) => item.name === name && item.endedAt);
  return { session, errors, failure, ended, logs, audio, patches };
}

test("MOSS speech activity keeps playing until the explicit server interruption", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const incoming: Array<string | Uint8Array> = [];
  const writes: Record<string, unknown>[] = [];
  let reader: ((raw: string | Uint8Array | null) => void) | undefined;
  const emit = (event: unknown) => {
    const raw = event instanceof Uint8Array ? event : JSON.stringify(event);
    if (reader) { const resolve = reader; reader = undefined; resolve(raw); }
    else incoming.push(raw);
  };
  const h = setup(t, async () => socket({
    read: () => incoming.length ? Promise.resolve(incoming.shift()!) : new Promise(resolve => { reader = resolve; }),
    write: async raw => { if (typeof raw === "string") writes.push(JSON.parse(raw)); },
  }), false, undefined, createMossLiveProtocol());
  let queued = 0, cleared = 0, enqueued = 0;
  t.mock.method(h.audio, "enqueue", (pcm: Uint8Array) => { enqueued += pcm.length; queued += pcm.length / 48; });
  t.mock.method(h.audio, "clearPlayback", () => { cleared++; queued = 0; });
  t.mock.method(h.audio, "status", () => ({ state: "running", permission: "granted", error: "",
    queuedPlaybackMs: queued, captureMode: "conversation", wakeWord: "", kwsReady: true }));
  const audioChunk = (run = "r") => {
    emit({ action: "response.audio.context", data: { run_id: run, turn_id: "t", chunk_id: String(enqueued), duration_ms: 100 } });
    emit(new Uint8Array(4800));
  };
  await h.session.open();
  emit({ action: "session_attached", data: { session_id: "conversation" } });
  emit({ action: "session.updated", data: { error: "" } });
  emit({ action: "response.audio.started", data: { run_id: "r", turn_id: "t" } });
  audioChunk(); await flush(); t.mock.timers.tick(20); await flush();
  assert.equal(enqueued, 4800);
  emit({ action: "input.speech.started" });
  emit({ action: "input.speech.stopped" });
  audioChunk(); await flush(); t.mock.timers.tick(20); await flush();
  assert.equal(cleared, 0, "speech activity prematurely cleared model playback");
  assert.equal(enqueued, 9600, "later PCM from the same run was discarded");
  assert.equal(h.patches.filter(patch => patch.phase).at(-1)?.phase, "speaking");
  emit({ action: "response.audio.stop", data: { run_id: "r", turn_id: "t", reason: "user_interrupt" } });
  emit({ action: "response.interrupted", data: { run_id: "r", turn_id: "t", reason: "user_interrupt" } });
  await flush();
  assert.equal(cleared, 1);
  assert.ok(writes.some(frame => frame.action === "playback.stopped" && frame.run_id === "r"));
  assert.deepEqual(h.ended("realtime.interruption").map(record => ({
    reason: record.attributes["langfuse.observation.metadata.reason"],
    run: record.attributes["langfuse.observation.metadata.responseId"],
  })), [{ reason: "user_interrupt", run: "r" }, { reason: "user_interrupt", run: "r" }]);
  emit({ action: "response.audio.started", data: { run_id: "next", turn_id: "t" } });
  audioChunk("next"); await flush(); t.mock.timers.tick(20); await flush();
  assert.equal(enqueued, 14400, "conversation did not recover after the real interruption");
  assert.deepEqual(h.errors, []);
});

test("MOSS playback timeout surfaces during conversation and clears when the next reply starts", async (t) => {
  const h = setup(t, async () => socket(), false, undefined, createMossLiveProtocol());
  await h.session.handleEvent({ kind: "audio_stop", responseId: "r", reason: "playback_timeout" }, {});
  assert.ok(h.patches.some(patch => patch.error === "@looi:runtimeProviderPlaybackTimedOut"));
  await h.session.handleEvent({ kind: "audio_started", responseId: "next" }, {});
  assert.equal(h.patches.at(-1)?.error, "");
  assert.deepEqual(h.errors, []);
});

test("MOSS interruption after audio stop keeps voice-only notices out of the reply preview", async (t) => {
  const h = setup(t, async () => socket(), false, undefined, createMossLiveProtocol());
  h.session.activeSpokenNotice = { id: "orca", voiceOnly: true, spokenText: "任务完成" };
  await h.session.handleEvent({ kind: "audio_stop", responseId: "orca-run", reason: "user_interrupt" }, {});
  await h.session.handleEvent({ kind: "response_cancelled", responseId: "orca-run", text: "任务" }, {});
  await h.session.handleEvent({ kind: "text_done", responseId: "next", text: "下一轮" }, {});
  assert.deepEqual(h.patches.flatMap((p) => p.transcript ? [p.transcript] : []), ["下一轮"]);
});

test("MOSS judge speech receipts retain the server interruption stage and reason", async (t) => {
  const h = setup(t, async () => socket(), false, undefined, createMossLiveProtocol());
  for (const kind of ["audio_stop", "response_cancelled"] as const) {
    const results: unknown[] = [];
    h.session.activeSpokenNotice = {
      id: kind, spokenText: "请闭眼", onResult: result => results.push(result),
    };
    await h.session.handleEvent({ kind, responseId: kind, reason: "playback_timeout" }, {});
    assert.deepEqual(results, [{ completed: false, interruptedReason: `provider.${kind}: playback_timeout` }]);
  }
});

for (const provider of ["openai", "moss"] as const) {
  test(`${provider}: cancelling one proactive request leaves the replacement and connection intact`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.mock.method(performance, "now", () => Date.now());
    const writes: Record<string, unknown>[] = [];
    let read!: (raw: string | Uint8Array) => void;
    const holdOpenAiWrite = Promise.withResolvers<void>();
    let held = false;
    const h = setup(t, async () => socket({
      read: () => new Promise(resolve => { read = resolve; }),
      write: async raw => {
        if (typeof raw !== "string") return;
        const frame = JSON.parse(raw);
        writes.push(frame);
        if (provider === "openai" && frame.type === "response.create" && !held) {
          held = true;
          await holdOpenAiWrite.promise;
        }
      },
    }), false, undefined, provider === "moss" ? createMossLiveProtocol({ model: "moss-live-1.1" }) : createOpenAiRealtimeProtocol());
    const emit = async (event: unknown) => {
      read(event instanceof Uint8Array ? event : JSON.stringify(event));
      await flush();
    };
    const results: Array<{ completed: boolean; interruptedReason?: string }> = [];
    const notice = (id: string) => ({
      id, spokenText: id,
      onResult: (result: typeof results[number]) => { results.push(result); },
    });
    const stale = notice("old seat");
    const latest = notice("current seat");
    const skipped = notice("skipped seat");
    await h.session.open();
    if (provider === "moss") {
      await emit({ action: "session_attached", data: { session_id: "conversation" } });
      await emit({ action: "session.updated", data: { error: "" } });
    } else {
      await emit({ type: "session.updated", session: { id: "conversation" } });
    }
    h.session.enqueueNotice(stale);
    h.session.enqueueNotice(skipped);
    h.session.cancelNotice(skipped);
    await flush();
    h.session.cancelNotice(stale);
    h.session.enqueueNotice(latest);

    if (provider === "moss") {
      await emit({ action: "response.audio.started", data: { run_id: "old", turn_id: "old-turn" } });
      assert.ok(writes.some(frame => frame.action === "response.cancel"));
      assert.ok(writes.some(frame => frame.action === "playback.stopped" && frame.run_id === "old"));
      assert.ok(writes.some(frame => frame.action === "response.create" && (frame.response as { speech?: string } | undefined)?.speech === latest.spokenText));
      await emit({ action: "response.audio.stop", data: { run_id: "old", turn_id: "old-turn" } });
      await emit({ action: "response.interrupted", data: { run_id: "old", turn_id: "old-turn" } });
      await emit({ action: "response.ended", data: { run_id: "old", turn_id: "old-turn", status: "aborted" } });
    } else {
      // The remote terminal event can arrive before the local response.create write resolves.
      await emit({ type: "response.done", response: { id: "old", status: "completed" } });
      holdOpenAiWrite.resolve();
      await flush();
      const cancel = writes.find(frame => frame.type === "response.cancel");
      assert.ok(cancel?.event_id);
      assert.equal(writes.filter(frame => frame.type === "response.create").length, 2);
      await emit({ type: "error", error: { event_id: cancel.event_id, code: "response_cancel_not_active", message: "no active response" } });
      await emit({ type: "response.done", response: { id: "old", status: "cancelled" } });
    }

    assert.deepEqual(results, [
      { completed: false, interruptedReason: "speech_cancelled" },
      { completed: false, interruptedReason: "speech_cancelled" },
    ]);
    assert.ok(writes.every(frame => !JSON.stringify(frame).includes(skipped.spokenText)));
    t.mock.timers.tick(5_000);
    await flush();
    assert.equal(h.session.isDisposed, false);
    if (provider === "moss") {
      await emit({ action: "response.audio.started", data: { run_id: "new", turn_id: "current-turn" } });
      await emit({ action: "response.audio.context", data: { run_id: "new", turn_id: "current-turn", chunk_id: "c1", duration_ms: 20 } });
      await emit(new Uint8Array(960).fill(1));
      await emit({ action: "response.audio.done", data: { run_id: "new", turn_id: "current-turn" } });
      await emit({ action: "response.ended", data: { run_id: "new", turn_id: "current-turn", status: "completed" } });
    } else {
      await emit({ type: "response.output_audio.delta", response_id: "new", delta: Buffer.alloc(960, 1).toString("base64") });
      await emit({ type: "response.output_audio.done", response_id: "new" });
      await emit({ type: "response.done", response: { id: "new", status: "completed" } });
    }
    t.mock.timers.tick(20);
    await flush();
    assert.equal(results.at(-1)?.completed, true);
    assert.equal((results.at(-1) as { deliveryEvidence?: { silentCompletion?: boolean } })?.deliveryEvidence?.silentCompletion, false);
    assert.deepEqual(h.errors, []);
  });
}

test("MOSS 1.1 preview sends native response.create speech, acknowledges PCM and closes cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const writes: Array<string | Uint8Array> = [];
  const incoming: Array<string | Uint8Array> = [];
  let reader: ((raw: string | Uint8Array | null) => void) | undefined;
  const emit = (event: unknown) => {
    const raw = event instanceof Uint8Array ? event : JSON.stringify(event);
    if (reader) { const resolve = reader; reader = undefined; resolve(raw); }
    else incoming.push(raw);
  };
  const h = setup(t, async () => socket({
    read: () => incoming.length ? Promise.resolve(incoming.shift()!) : new Promise(resolve => { reader = resolve; }),
    write: async raw => { writes.push(raw); },
  }), true);
  let enqueued = 0, hold = true;
  t.mock.method(h.audio, "enqueue", (pcm: Uint8Array, rate: number) => {
    assert.equal(rate, 24000); enqueued += pcm.length;
  });
  t.mock.method(h.audio, "status", () => ({ state: "running", permission: "undetermined", error: "",
    queuedPlaybackMs: hold ? 1 : 0, captureMode: "idle", wakeWord: "", kwsReady: false }));
  await h.session.open();
  emit({ action: "session_attached", data: { session_id: "preview" } });
  emit({ action: "session.updated", data: { error: "" } });
  emit({ action: "response.created", data: { run_id: "r", turn_id: "t" } });
  emit({ action: "response.audio.started", data: { run_id: "r", turn_id: "t" } });
  for (let i = 1; i <= 3; i++) {
    emit({ action: "response.audio.context", data: { run_id: "r", turn_id: "t", chunk_id: String(i), duration_ms: 1000 } });
    emit(new Uint8Array(48000));
  }
  emit({ action: "response.audio.done", data: { run_id: "r", turn_id: "t" } });
  await flush();
  for (let i = 0; i < 8; i++) { t.mock.timers.tick(20); await flush(); }
  const frames = () => writes.filter((raw): raw is string => typeof raw === "string").map(raw => JSON.parse(raw));
  assert.ok(frames().some(frame => frame.action === "response.create" && typeof frame.response?.speech === "string"));
  assert.ok(!frames().some(frame => frame.action === "mic_state"));
  assert.ok(!writes.some(raw => raw instanceof Uint8Array));
  assert.equal(enqueued, 144000, "preview was truncated at two seconds");
  assert.equal(h.session.isDisposed, false);
  hold = false; t.mock.timers.tick(20); await flush();
  assert.equal(frames().filter(frame => frame.action === "playback.chunk.completed").length, 3);
  assert.equal(frames().filter(frame => frame.action === "playback.completed").length, 1);
  assert.equal(h.session.isDisposed, true);
  assert.deepEqual(h.errors, []);
});

test("MOSS default preset is used in the actual session voice request", () => {
  const credentials = new VoiceCredentialStore({ get: () => "", set: () => {}, remove: () => {} });
  const selected = credentials.configuration("moss").voiceId;
  assert.equal(selected, "6c3152b1-1d4f-4e49-ade3-09f447712fec");
  const protocol = createMossLiveProtocol();
  protocol.createHandshakeMessages([], { voiceId: selected, purpose: "preview" });
  const attached = protocol.parseServerEvent({ action: "session_attached", data: { session_id: "s" } });
  assert.equal(attached.kind, "session_attached");
  if (attached.kind === "session_attached") {
    assert.ok(attached.followUpMessages.some((frame) => frame.action === "change_voice" && frame.voice_name === selected));
  }
});

function socket(overrides: Partial<VoiceSocket> = {}): VoiceSocket {
  return { read: () => new Promise(() => {}), write: async () => {}, close: async () => {}, ...overrides };
}

test("a turn-scoped failure keeps the conversation session alive and reports the error in state", async (t) => {
  const messages = [JSON.stringify({ type: "session.updated", session: { id: "s" } })];
  const h = setup(t, async () => socket({
    read: () => (messages.length ? Promise.resolve(messages.shift()!) : new Promise(() => {})),
  }));
  await h.session.open();
  await flush();

  h.session.failWithCause("response.timeout", new Error("response timed out"));
  assert.equal(h.session.isDisposed, false, "a single-turn failure must not dispose the session");
  assert.deepEqual(h.errors, []);
  const last = h.patches.at(-1);
  const uiError = String(last?.error);
  assert.ok(uiError.startsWith("@looi:runtimeVoiceStageFailed|"), uiError);
  const payload = JSON.parse(uiError.slice(uiError.indexOf("|") + 1));
  assert.equal(payload.stage, "response.timeout");
  assert.equal(payload.provider, "openai");
  const turnSpan = h.ended("voice.turn").at(-1);
  assert.equal(turnSpan?.attributes["langfuse.observation.level"], "ERROR");
  assert.equal(turnSpan?.attributes["langfuse.observation.metadata.failureStage"], "response.timeout");

  // A fatal transport failure still ends the session through onSessionError.
  h.session.failWithCause("websocket.read", Object.assign(new Error("Connection reset"), { code: "ECONNRESET" }));
  assert.equal(h.session.isDisposed, true);
  assert.equal(h.errors.length, 1);
  assert.equal(h.failure().stage, "websocket.read");
});

test("connect rejection retains nested codes and reason in UI, logs and session trace", async (t) => {
  const cause = Object.assign(new Error(`HTTP 403: access denied for ${apiKey}`), { code: 403 });
  const error = Object.assign(new Error("WebSocket handshake rejected", { cause }), { code: "ERR_NETWORK" });
  const h = setup(t, async () => { throw error; });
  await h.session.open();
  assert.equal(h.failure().stage, "websocket.connect");
  assert.match(h.failure().detail, /ERR_NETWORK.*handshake rejected.*403.*access denied/);
  const root = h.ended("voice.session");
  assert.equal(root.length, 1);
  assert.equal(root[0].attributes["session.id"], "failure-test-session");
  assert.equal(root[0].attributes["langfuse.observation.level"], "ERROR");
  assert.equal(root[0].attributes["langfuse.observation.metadata.errorCode"], "ERR_NETWORK");
  assert.equal(h.ended("realtime.handshake")[0].attributes["langfuse.observation.metadata.failureStage"], "websocket.connect");
  assert.ok(!JSON.stringify([h.errors, h.logs, root]).includes(apiKey));
  assert.match(h.failure().detail, /\[redacted\]/);
});

test("first handshake write rejection is recorded as a send failure", async (t) => {
  const h = setup(t, async () => socket({ write: async () => {
    throw Object.assign(new Error("Broken pipe"), { code: "EPIPE" });
  } }));
  await h.session.open();
  assert.equal(h.failure().stage, "handshake.send");
  assert.match(h.failure().detail, /EPIPE.*Broken pipe/);
  assert.equal(h.errors.length, 1);
  assert.equal(h.ended("voice.session")[0].attributes["langfuse.observation.level"], "ERROR");
  assert.equal(h.ended("realtime.handshake")[0].attributes["langfuse.observation.metadata.errorCode"], "EPIPE");
});

test("socket read failure keeps the transport error instead of reporting a timeout", async (t) => {
  const h = setup(t, async () => socket({ read: async () => {
    throw Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" });
  } }));
  await h.session.open();
  await flush();
  assert.equal(h.failure().stage, "websocket.read");
  assert.match(h.failure().detail, /ECONNRESET.*Connection reset by peer/);
  assert.doesNotMatch(h.failure().detail, /timeout|timed out/i);
});

test("provider rejection preserves its code and actual message", async (t) => {
  const messages = [JSON.stringify({ type: "error", error: {
    code: "invalid_api_key", message: "The API key has been revoked",
  } })];
  const h = setup(t, async () => socket({ read: () => messages.length
    ? Promise.resolve(messages.shift()!) : new Promise(() => {}) }));
  await h.session.open();
  await flush();
  assert.equal(h.failure().stage, "provider.error");
  assert.match(h.failure().detail, /invalid_api_key.*has been revoked/);
  assert.equal(h.ended("voice.session")[0].attributes["langfuse.observation.metadata.errorCode"], "invalid_api_key");
});

test("invalid inbound JSON is identified as protocol decoding failure", async (t) => {
  const h = setup(t, async () => socket({ read: async () => "{invalid-json" }));
  await h.session.open();
  await flush();
  assert.equal(h.failure().stage, "protocol.decode");
  assert.ok(h.failure().detail.length > 0);
});

test("the built-in socket's close code and reason survive the observer", async (t) => {
  const h = setup(t, async () => socket({
    closeCode: 4001, closeReason: "Voice model access revoked", read: async () => null,
  }));
  await h.session.open();
  await flush();
  assert.equal(h.failure().stage, "websocket.read");
  assert.match(h.failure().detail, /WS_4001.*Voice model access revoked/);
  assert.equal(h.ended("voice.session")[0].attributes["langfuse.observation.metadata.errorCode"], "WS_4001");
});

test("a read failure during a response marks the generation as failed", async (t) => {
  const messages = [
    JSON.stringify({ type: "session.updated", session: { id: "s" } }),
    JSON.stringify({ type: "response.created", response: { id: "r" } }),
  ];
  const h = setup(t, async () => socket({ read: async () => {
    if (messages.length) return messages.shift()!;
    throw Object.assign(new Error("Peer reset during speech"), { code: "ECONNRESET" });
  } }));
  await h.session.open();
  await flush();
  const response = h.ended("realtime.response")[0];
  assert.equal(response.attributes["langfuse.observation.level"], "ERROR");
  assert.equal(response.attributes["langfuse.observation.metadata.statusCode"], "ECONNRESET");
  assert.equal(response.attributes["langfuse.observation.metadata.failureStage"], "websocket.read");
  assert.match(String(response.attributes["langfuse.observation.status_message"]), /Peer reset during speech/);
});

test("stopping during connect ignores its late rejection", async (t) => {
  let reject!: (error: Error) => void;
  const h = setup(t, () => new Promise((_resolve, fail) => { reject = fail; }));
  const opened = h.session.open();
  await flush(); // SDK prepares its agent before opening the transport.
  h.session.dispose("immediate");
  reject(Object.assign(new Error("Connect cancelled"), { code: "ECANCELED" }));
  await opened;
  assert.equal(h.errors.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal(h.ended("voice.session").length, 0);
});

test("only the elapsed connection deadline reports ETIMEDOUT and closes a late socket", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let resolve!: (value: VoiceSocket) => void;
  let closed = false;
  const h = setup(t, () => new Promise((done) => { resolve = done; }));
  const opened = h.session.open();
  await flush();
  t.mock.timers.tick(15_000);
  assert.equal(h.failure().stage, "websocket.connect");
  assert.match(h.failure().detail, /ETIMEDOUT/);
  resolve(socket({ close: async () => { closed = true; } }));
  await opened;
  assert.equal(closed, true);
  assert.equal(h.errors.length, 1);
});

async function openTimedConversation(t: TestContext) {
  const writes: Record<string, unknown>[] = [];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  let read!: (raw: string | null) => void;
  const h = setup(t, async () => socket({
    read: () => new Promise((resolve) => { read = resolve; }),
    write: async raw => { if (typeof raw === "string") writes.push(JSON.parse(raw)); },
  }));
  await h.session.open();
  read(JSON.stringify({ type: "session.updated", session: { id: "s" } }));
  await flush();

  const enqueue = t.mock.method(h.audio, "enqueue");
  const play = (responseId: string) => h.session.handleEvent({
    kind: "audio_delta", responseId, pcmBase64: "", pcmBytes: new Uint8Array(4800),
  }, {});
  return { ...h, writes, enqueue, play };
}

test("a stalled audio stream keeps scheduling microphone capture and playback", async (t) => {
  const h = await openTimedConversation(t);
  t.mock.timers.tick(20);
  await h.play("stalled");
  t.mock.timers.tick(20);
  await flush();
  assert.ok(h.enqueue.mock.callCount() > 0);
  t.mock.timers.tick(20_001);
  await flush();
  assert.ok(h.patches.some(patch => String(patch.error).includes("response.stream.timeout")));
  await h.session.handleEvent({ kind: "response_cancelled", responseId: "stalled" }, {});

  h.writes.length = 0;
  h.enqueue.mock.resetCalls();
  const pcm = new Uint8Array(640).fill(1);
  t.mock.method(h.audio, "drainCapture", () => [{ pcm, timestampMs: Date.now(), sampleRate: 16000 }]);
  await h.play("fresh");
  t.mock.timers.tick(20);
  await flush();
  const capture = h.writes.find(frame => frame.type === "input_audio_buffer.append");
  assert.deepEqual(capture, createOpenAiRealtimeProtocol().encodeAudioAppend(pcm));
  assert.ok(h.enqueue.mock.callCount() > 0);
  assert.deepEqual(h.errors, []);
});

test("awaiting_reply timeout fires at 12s independently of a 90s idleHoldUntilMs window", async (t) => {
  const h = await openTimedConversation(t);
  // Simulate a 90s broadcast keep-alive window
  h.session.holdIdleFor(90_000);

  const results: Array<{ completed: boolean; interruptedReason?: string }> = [];
  h.session.enqueueNotice({
    id: "stalled-notice",
    spokenText: "天黑请闭眼",
    onResult: (res) => { results.push(res); },
  });
  await flush();

  // Server never responds; timeout must fire at 12s, not wait 90s — and the
  // recoverable failure must not kill the session.
  t.mock.timers.tick(11_999);
  assert.equal(h.errors.length, 0);
  t.mock.timers.tick(1);
  assert.equal(h.errors.length, 0);
  assert.equal(h.session.isDisposed, false);
  const uiError = String(h.patches.at(-1)?.error);
  assert.ok(uiError.startsWith("@looi:runtimeVoiceStageFailed|"), uiError);
  const payload = JSON.parse(uiError.slice(uiError.indexOf("|") + 1));
  assert.equal(payload.stage, "response.timeout");
  assert.equal(payload.code, "ETIMEDOUT");
  assert.match(payload.detail, /ETIMEDOUT.*12000ms/);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.completed, false);
  assert.equal(results[0]?.interruptedReason, "ETIMEDOUT");
  assert.equal(
    (results[0] as { error?: { stage?: string; code?: string } })?.error?.stage,
    "response.timeout",
  );
  assert.equal(
    (results[0] as { error?: { stage?: string; code?: string } })?.error?.code,
    "ETIMEDOUT",
  );
  assert.equal(
    (results[0] as { deliveryEvidence?: { silentCompletion?: boolean } })?.deliveryEvidence?.silentCompletion,
    false,
  );
  await flush();
  assert.ok(h.writes.some(frame => frame.type === "response.cancel"));
  await h.play("late");
  t.mock.timers.tick(20);
  assert.equal(h.enqueue.mock.callCount(), 0);
  await h.session.handleEvent({ kind: "response_cancelled", responseId: "late" }, {});
  await h.play("late");
  t.mock.timers.tick(20);
  assert.equal(h.enqueue.mock.callCount(), 0);
  await h.play("fresh");
  t.mock.timers.tick(20);
  assert.ok(h.enqueue.mock.callCount() > 0);
  assert.equal(results.length, 1);
});

test("custom connectDeadlineMs overrides default 15s handshake deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const errors: string[] = [];
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted", start: () => {}, beginWake: () => 0,
    startWake: async () => true, stop: () => {}, enqueue: () => {},
    clearPlayback: () => {}, setMuted: () => {}, setCaptureMode: () => {},
    playReadyCue: () => {}, drainCapture: () => [],
    status: () => ({ state: "running", permission: "granted", error: "",
      queuedPlaybackMs: 0, captureMode: "conversation", wakeWord: "", kwsReady: true }),
  };
  const session = new LiveVoiceSession({
    apiKey, voiceId: "v", initialLanguage: "zh-CN", fromWakeWord: false,
    connectDeadlineMs: 8_000,
    protocol: createOpenAiRealtimeProtocol(),
    audio,
    connect: () => new Promise(() => {}),
    onStatePatch: () => {},
    onSessionComplete: () => session.dispose("immediate"),
    onSessionError: (msg) => { errors.push(msg); session.dispose("immediate"); },
  });
  t.after(() => session.dispose("immediate"));
  void session.open();
  await flush();
  t.mock.timers.tick(7_999);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(1);
  assert.equal(errors.length, 1);
  const parsed = JSON.parse(errors[0].slice(errors[0].indexOf("|") + 1));
  assert.equal(parsed.stage, "websocket.connect");
  assert.match(parsed.detail, /ETIMEDOUT.*8000ms/);
});

test("startAwaitingTimer preserves an active transcriptReceiver session past 12s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  let read!: (raw: string | null) => void;
  let completed = false;
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted", start: () => {}, beginWake: () => 0,
    startWake: async () => true, stop: () => {}, enqueue: () => {},
    clearPlayback: () => {}, setMuted: () => {}, setCaptureMode: () => {},
    playReadyCue: () => {}, drainCapture: () => [],
    status: () => ({ state: "running", permission: "granted", error: "",
      queuedPlaybackMs: 0, captureMode: "conversation", wakeWord: "", kwsReady: true }),
  };
  const session = new LiveVoiceSession({
    apiKey, voiceId: "v", initialLanguage: "zh-CN", fromWakeWord: false,
    protocol: createOpenAiRealtimeProtocol(),
    audio,
    transcriptReceiver: () => () => true,
    connect: async () => socket({
      read: () => new Promise((resolve) => { read = resolve; }),
      write: async () => {},
    }),
    onStatePatch: () => {},
    onSessionComplete: () => { completed = true; session.dispose("immediate"); },
    onSessionError: () => { session.dispose("immediate"); },
  });
  t.after(() => session.dispose("immediate"));
  await session.open();
  read(JSON.stringify({ type: "session.updated", session: { id: "s" } }));
  await flush();
  read(JSON.stringify({ type: "input_audio_buffer.speech_started", item_id: "u1" }));
  read(JSON.stringify({ type: "input_audio_buffer.speech_stopped", item_id: "u1" }));
  await flush();

  // Even after 15s without a final transcript/reply, active transcriptReceiver must stay alive
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(completed, false);
  assert.equal(session.isDisposed, false);
});

test("MOSS consecutive tool calls release createPending and microtask-coalesce identical session.update", async (t) => {
  const writes: Array<Record<string, unknown>> = [];
  const incoming: Array<string | Uint8Array> = [];
  let reader: ((raw: string | Uint8Array | null) => void) | undefined;
  const emit = (event: unknown) => {
    const raw = JSON.stringify(event);
    if (reader) {
      const resolve = reader;
      reader = undefined;
      resolve(raw);
    } else {
      incoming.push(raw);
    }
  };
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
  const executed: string[] = [];
  const session = new LiveVoiceSession({
    apiKey,
    voiceId: "v",
    initialLanguage: "zh-CN",
    fromWakeWord: false,
    protocol: createMossLiveProtocol(),
    audio,
    pluginVoiceTools: [
      {
        name: "tool_first",
        description: "first tool",
        parametersJsonSchema: { type: "object", properties: {} },
        execute: async () => {
          executed.push("tool_first");
          return { ok: true, step: 1 };
        },
      },
      {
        name: "tool_second",
        description: "second tool",
        parametersJsonSchema: { type: "object", properties: {} },
        execute: async () => {
          executed.push("tool_second");
          return { ok: true, step: 2 };
        },
      },
    ],
    connect: async () =>
      socket({
        read: () =>
          incoming.length
            ? Promise.resolve(incoming.shift()!)
            : new Promise((resolve) => {
                reader = resolve;
              }),
        write: async (raw) => {
          if (typeof raw === "string") writes.push(JSON.parse(raw));
        },
      }),
    onStatePatch: () => {},
    onSessionComplete: () => session.dispose("immediate"),
    onSessionError: () => session.dispose("immediate"),
  });
  t.after(() => session.dispose("immediate"));

  await session.open();
  emit({ action: "session_attached", data: { session_id: "moss-tools" } });
  emit({ action: "session.updated", data: { error: "" } });
  await flush();

  const waitForFrame = async (predicate: (frame: Record<string, unknown>) => boolean, label: string) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const found = writes.find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`Timed out waiting for frame: ${label}; writes=${JSON.stringify(writes)}`);
  };

  // Identical repeated context updates in the same tick coalesce into 1 session.update frame.
  const updatesBefore = writes.filter((f) => f.action === "session.update").length;
  session.updatePluginContext("狼人杀白天上下文", true);
  session.updatePluginContext("狼人杀白天上下文", true);
  session.updatePluginContext("狼人杀白天上下文", true);
  await flush();
  await waitForFrame(
    (f) => f.action === "session.update" && String((f.session as { instructions?: string })?.instructions ?? "").includes("狼人杀白天上下文"),
    "coalesced session.update",
  );
  assert.equal(writes.filter((f) => f.action === "session.update").length, updatesBefore + 1);

  // Round 1: audio_started + tool_first -> tool_output_confirmed -> response.create (call_1)
  emit({ action: "response.audio.started", data: { run_id: "run-1", turn_id: "turn-1" } });
  emit({
    action: "response.function_call_arguments.done",
    data: { run_id: "run-1", turn_id: "turn-1", call_id: "call_1", name: "tool_first", arguments: "{}" },
  });
  emit({
    action: "response.done",
    data: {
      run_id: "run-1",
      response: {
        id: "run-1",
        output: [{ type: "function_call", call_id: "call_1", name: "tool_first", arguments: "{}" }],
      },
    },
  });
  await waitForFrame(
    (f) => f.action === "conversation.item.create" && (f.item as { call_id?: string })?.call_id === "call_1",
    "tool_first output",
  );
  emit({
    action: "conversation.item.created",
    data: { item: { id: "item_1", type: "function_call_output", call_id: "call_1" } },
  });
  await waitForFrame(
    (f) =>
      f.action === "response.create" &&
      Array.isArray((f.response as { call_ids?: string[] })?.call_ids) &&
      (f.response as { call_ids: string[] }).call_ids.includes("call_1"),
    "continuation response.create call_1",
  );

  // Round 2: model chains tool_second WITHOUT emitting audio_started first; response.done must clear createPending.
  emit({
    action: "response.function_call_arguments.done",
    data: { run_id: "run-1", turn_id: "turn-2", call_id: "call_2", name: "tool_second", arguments: "{}" },
  });
  emit({
    action: "response.done",
    data: {
      run_id: "run-1",
      response: {
        id: "run-1",
        output: [{ type: "function_call", call_id: "call_2", name: "tool_second", arguments: "{}" }],
      },
    },
  });
  await waitForFrame(
    (f) => f.action === "conversation.item.create" && (f.item as { call_id?: string })?.call_id === "call_2",
    "tool_second output",
  );
  emit({
    action: "conversation.item.created",
    data: { item: { id: "item_2", type: "function_call_output", call_id: "call_2" } },
  });
  await waitForFrame(
    (f) =>
      f.action === "response.create" &&
      Array.isArray((f.response as { call_ids?: string[] })?.call_ids) &&
      (f.response as { call_ids: string[] }).call_ids.includes("call_2"),
    "continuation response.create call_2",
  );

  assert.deepEqual(executed, ["tool_first", "tool_second"]);
});

test("MOSS proactive speech with empty turn_id emits playback.chunk.completed, playback.completed and cancels cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const writes: Array<Record<string, unknown>> = [];
  const incoming: Array<string | Uint8Array> = [];
  let reader: ((raw: string | Uint8Array | null) => void) | undefined;
  const emit = (event: unknown) => {
    const raw = event instanceof Uint8Array ? event : JSON.stringify(event);
    if (reader) {
      const resolve = reader;
      reader = undefined;
      resolve(raw);
    } else {
      incoming.push(raw);
    }
  };
  const h = setup(t, async () => socket({
    read: () => incoming.length ? Promise.resolve(incoming.shift()!) : new Promise((resolve) => { reader = resolve; }),
    write: async (raw) => { if (typeof raw === "string") writes.push(JSON.parse(raw)); },
  }), false, undefined, createMossLiveProtocol());

  let queuedMs = 0;
  t.mock.method(h.audio, "enqueue", (pcm: Uint8Array) => {
    queuedMs += pcm.length / 48;
  });
  t.mock.method(h.audio, "clearPlayback", () => {
    queuedMs = 0;
  });
  t.mock.method(h.audio, "status", () => ({
    state: "running",
    permission: "granted",
    error: "",
    queuedPlaybackMs: queuedMs,
    captureMode: "conversation",
    wakeWord: "",
    kwsReady: true,
  }));

  await h.session.open();
  emit({ action: "session_attached", data: { session_id: "moss-proactive" } });
  emit({ action: "session.updated", data: { error: "" } });
  await flush();

  // Seed an earlier user turn with non-empty turn_id to prove it never leaks into proactive speech.
  emit({ action: "response.audio.started", data: { run_id: "run-1", turn_id: "user-turn-1" } });
  emit({ action: "response.audio.done", data: { run_id: "run-1", turn_id: "user-turn-1" } });
  emit({ action: "response.ended", data: { run_id: "run-1", turn_id: "user-turn-1", status: "completed" } });
  await flush();
  t.mock.timers.tick(20);
  await flush();

  const results: Array<{ completed: boolean; interruptedReason?: string }> = [];
  h.session.enqueueNotice({
    id: "proactive-seat-2",
    spokenText: "请 2 号玩家确认底牌。",
    onResult: (res) => { results.push(res); },
  });
  await flush();

  emit({ action: "response.audio.started", data: { run_id: "run-2", turn_id: "" } });
  for (const chunkId of ["c1", "c2", "c3"]) {
    emit({ action: "response.audio.context", data: { run_id: "run-2", turn_id: "", chunk_id: chunkId, duration_ms: 1000 } });
    emit(new Uint8Array(48000));
    await flush();
    // Drain audio in steps to mimic AAudio playback progress.
    for (let step = 0; step < 3; step++) {
      t.mock.timers.tick(20);
      await flush();
    }
    queuedMs = 0;
    t.mock.timers.tick(20);
    await flush();
  }
  emit({ action: "response.audio.done", data: { run_id: "run-2", turn_id: "" } });
  emit({ action: "response.ended", data: { run_id: "run-2", turn_id: "", status: "completed" } });
  await flush();
  t.mock.timers.tick(20);
  await flush();

  const chunkAcks = writes.filter((f) => f.action === "playback.chunk.completed");
  assert.deepEqual(
    chunkAcks.map((f) => ({ run_id: f.run_id, turn_id: f.turn_id, chunk_id: f.chunk_id })),
    [
      { run_id: "run-2", turn_id: "", chunk_id: "c1" },
      { run_id: "run-2", turn_id: "", chunk_id: "c2" },
      { run_id: "run-2", turn_id: "", chunk_id: "c3" },
    ],
  );
  assert.ok(
    writes.some((f) => f.action === "playback.completed" && f.run_id === "run-2" && f.turn_id === ""),
    "playback.completed must be sent even when turn_id is empty",
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.completed, true);
  assert.equal((results[0] as { deliveryEvidence?: { silentCompletion?: boolean } })?.deliveryEvidence?.silentCompletion, false);

  // Cancelling an active proactive broadcast whose turn_id === "" must NOT trigger 4s ETIMEDOUT.
  const cancelledNotice = {
    id: "proactive-seat-3",
    spokenText: "请 3 号玩家确认底牌。",
    onResult: (res: { completed: boolean; interruptedReason?: string }) => { results.push(res); },
  };
  h.session.enqueueNotice(cancelledNotice);
  await flush();
  emit({ action: "response.audio.started", data: { run_id: "run-3", turn_id: "" } });
  await flush();
  h.session.cancelNotice(cancelledNotice);
  await flush();
  t.mock.timers.tick(4_100);
  await flush();

  assert.deepEqual(h.errors, []);
  assert.deepEqual(results.at(-1), { completed: false, interruptedReason: "speech_cancelled" });
});

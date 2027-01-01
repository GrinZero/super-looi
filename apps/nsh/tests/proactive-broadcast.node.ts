import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";
import type { Vault } from "../runtime/vault.js";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(10);
  }
  throw new Error("Timed out waiting for condition");
}

function makeMemoryVault(initial: Record<string, string> = {}): Vault {
  const map = new Map(Object.entries(initial));
  return {
    get: (k) => map.get(k) ?? "",
    set: (k, v) => { map.set(k, v); },
    remove: (k) => { map.delete(k); },
  };
}

class MockRealtimeSocket implements VoiceSocket {
  readonly writes: Array<Record<string, unknown>> = [];
  private readonly incoming: Array<string | null> = [];
  private waiters: Array<(val: string | null) => void> = [];
  closed = false;

  push(frame: Record<string, unknown>): void {
    const raw = JSON.stringify(frame);
    const waiter = this.waiters.shift();
    if (waiter) waiter(raw);
    else this.incoming.push(raw);
  }

  async read(): Promise<string | Uint8Array | null> {
    if (this.incoming.length > 0) return this.incoming.shift()!;
    if (this.closed) return null;
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async write(value: string | Uint8Array): Promise<void> {
    if (typeof value === "string") {
      this.writes.push(JSON.parse(value) as Record<string, unknown>);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }
}

function makeMockAudio(): VoiceAudioPort & {
  enqueuedPcmBytes: number;
  startCalls: boolean[];
  wakeStarts: number;
  cuePlayed: number;
  setQueuedMs: (ms: number) => void;
} {
  let state = "stopped";
  let captureMode = "idle";
  let queuedMs = 0;
  let enqueuedPcmBytes = 0;
  let wakeStarts = 0;
  let cuePlayed = 0;
  const startCalls: boolean[] = [];

  return {
    get enqueuedPcmBytes() { return enqueuedPcmBytes; },
    get startCalls() { return startCalls; },
    get wakeStarts() { return wakeStarts; },
    get cuePlayed() { return cuePlayed; },
    setQueuedMs(ms: number) { queuedMs = ms; },
    requestPermission: () => "granted",
    start(capture: boolean) {
      startCalls.push(capture);
      state = "running";
      captureMode = capture ? "conversation" : "playback";
    },
    beginWake: () => ++wakeStarts,
    startWake: async () => {
      state = "running";
      captureMode = "kws";
      return true;
    },
    stop() {
      state = "stopped";
      captureMode = "idle";
      queuedMs = 0;
    },
    enqueue(pcm: Uint8Array) {
      enqueuedPcmBytes += pcm.byteLength;
    },
    clearPlayback() {
      queuedMs = 0;
    },
    setMuted() {},
    setCaptureMode(mode: string) {
      captureMode = mode;
    },
    playReadyCue() {},
    playWakeSoftCue() {
      cuePlayed++;
    },
    drainCapture: () => [],
    status: () => ({
      state,
      permission: "granted",
      error: "",
      queuedPlaybackMs: queuedMs,
      captureMode,
      wakeWord: "",
      kwsReady: captureMode === "kws",
    }),
  };
}

test("VoiceRuntime.announceProactive: standby one-way uses zero-WS Direct TTS, writes context ledger, and returns to standby", async () => {
  const vault = makeMemoryVault();
  const audio = makeMockAudio();
  const sockets: MockRealtimeSocket[] = [];
  const fetchCalls: Array<{ url: string; body: string }> = [];

  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new MockRealtimeSocket();
      sockets.push(s);
      return s;
    },
    fetch: async (input, init) => {
      fetchCalls.push({
        url: String(input),
        body: typeof init?.body === "string" ? init.body : "",
      });
      const pcm = new Uint8Array(4800);
      return new Response(pcm, { status: 200 });
    },
    onState: () => {},
    requestTask: async () => "ok",
  });

  try {
    voice.configure("sk-test-openai-key");
    voice.setWakeEnabled(true, { autoStandby: false });
    await voice.enterStandby();
    assert.equal(voice.snapshot().phase, "standby");

    const outcome = await voice.announceProactive({
      id: "sched_1",
      spokenText: "下午三点的产品评审还有五分钟开始。",
      contextNote: "[Scheduled Task: 产品评审] 15:00 开始",
      delivery: "when_idle",
      verbatim: true,
      followUpExpected: false,
      respectQuietHours: true,
    });

    assert.equal(outcome.completed, true);
    assert.equal(outcome.channel, "standby_tts");
    assert.equal(sockets.length, 0, "One-way standby announcement must not open Realtime WS");
    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0]!.url, /\/audio\/speech$/);
    assert.equal(audio.cuePlayed, 1);
    assert.ok(audio.enqueuedPcmBytes >= 4800);
    assert.deepEqual(audio.startCalls, [false], "Direct standby TTS must open playback-only without mic capture");

    await waitFor(() => voice.snapshot().phase === "standby");

    // Verify subsequent user wake-up session receives the proactive announcement in its instructions.
    await voice.start();
    await waitFor(() => sockets.length === 1);
    const firstWrite = JSON.stringify(sockets[0]!.writes[0] ?? {});
    assert.match(firstWrite, /下午三点的产品评审还有五分钟开始/);
  } finally {
    voice.close();
  }
});

test("One-way plugin announcements play without recording permission and honor cancellation", async () => {
  const audio = makeMockAudio();
  const previews: string[] = [];
  const voice = new VoiceRuntime({
    vault: makeMemoryVault(),
    audio: {
      ...audio,
      status: () => ({ ...audio.status(), permission: "denied" }),
      requestPermission: () => { throw new Error("Unexpected microphone request"); },
    },
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => { throw new Error("Unexpected live session"); },
    fetch: async () => new Response(new Uint8Array(4800)),
    onState: (state) => {
      if (state.phase === "speaking") previews.push(state.transcript);
    },
    requestTask: async () => "ok",
  });
  try {
    voice.configure("sk-test-openai-key");
    const controller = new AbortController();
    const request = {
      id: "orca_task", spokenText: "测试完成了。", contextNote: "",
      voiceOnly: true,
      delivery: "when_idle", verbatim: true, followUpExpected: false,
      respectQuietHours: true, signal: controller.signal,
    } as const;
    const outcome = await voice.announceProactive(request);
    assert.equal(outcome.completed, true);
    assert.equal(outcome.channel, "standby_tts");
    assert.ok(previews.length > 0);
    assert.ok(previews.every((text) => text === ""));
    controller.abort();
    assert.equal((await voice.announceProactive(request)).interruptedReason, "speech_cancelled");
    assert.deepEqual(audio.startCalls, [false]);
  } finally {
    voice.close();
  }
});

test("VoiceRuntime.announceProactive: standby followUpExpected opens direct Realtime session and closes back to standby on silence", async () => {
  const vault = makeMemoryVault();
  const audio = makeMockAudio();
  const sockets: MockRealtimeSocket[] = [];

  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new MockRealtimeSocket();
      sockets.push(s);
      return s;
    },
    onState: () => {},
    requestTask: async () => "ok",
  });

  try {
    voice.configure("sk-test-openai-key");
    voice.setWakeEnabled(true, { autoStandby: false });
    await voice.enterStandby();
    assert.equal(voice.snapshot().phase, "standby");

    const announcePromise = voice.announceProactive({
      id: "approval_1",
      spokenText: "飞书上王总问今天下午发版能不能准时，需要我帮他回复吗？",
      contextNote: "[Feishu p2p] 王总: 今天下午发版能准时吗",
      delivery: "when_idle",
      verbatim: true,
      followUpExpected: true,
      followUpWindowMs: 2_000,
      respectQuietHours: true,
    });

    await waitFor(() => sockets.length === 1);
    const sock = sockets[0]!;
    sock.push({ type: "session.created" });
    sock.push({ type: "session.updated", session: { id: "s_fu" } });

    await waitFor(() =>
      sock.writes.some((w) => w.type === "response.create"),
    );

    // Simulate server completing speech response with real audio bytes.
    sock.push({ type: "response.created", response: { id: "resp_1" } });
    sock.push({
      type: "response.output_audio.delta",
      response_id: "resp_1",
      delta: Buffer.alloc(960, 1).toString("base64"),
    });
    sock.push({ type: "response.output_audio.done", response_id: "resp_1" });
    sock.push({ type: "response.done", response: { id: "resp_1", status: "completed" } });

    const outcome = await announcePromise;
    assert.equal(outcome.completed, true);
    assert.equal(outcome.channel, "standby_realtime");
    assert.equal(voice.snapshot().phase, "listening", "Session must stay open for follow-up listening");
    assert.equal(voice.snapshot().muted, false, "Follow-up Realtime session must be duplex unmuted");
    assert.equal(voice.snapshot().broadcast, true, "Mode 2 must set broadcast=true so non-face tabs do not stop it");

    // Without user reply, follow-up window expires (~2s) and cleanly returns to standby.
    await waitFor(() => voice.snapshot().phase === "standby", 3_500);
  } finally {
    voice.close();
  }
});

test("VoiceRuntime.announceProactive: user start() atomically preempts in-flight Direct Standby TTS", async () => {
  const vault = makeMemoryVault();
  const audio = makeMockAudio();
  const sockets: MockRealtimeSocket[] = [];
  let releaseFetch!: () => void;
  const fetchBlocked = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new MockRealtimeSocket();
      sockets.push(s);
      return s;
    },
    fetch: async (_input, init) => {
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        void fetchBlocked.then(resolve);
      });
      return new Response(new Uint8Array(2400), { status: 200 });
    },
    onState: () => {},
    requestTask: async () => "ok",
  });

  try {
    voice.configure("sk-test-openai-key");
    voice.setWakeEnabled(true, { autoStandby: false });
    await voice.enterStandby();
    const ttsPromise = voice.announceProactive({
      id: "preempt_1",
      spokenText: "这是一条正在合成的待机播报。",
      contextNote: "preempt test",
      delivery: "when_idle",
      verbatim: true,
      followUpExpected: false,
      respectQuietHours: true,
    });

    await waitFor(() => voice.snapshot().phase === "speaking");
    // User taps Live mid-TTS -> must abort standby TTS and open live session cleanly.
    const startPromise = voice.start();
    await waitFor(() => sockets.length === 1);
    const [ttsOutcome] = await Promise.all([ttsPromise, startPromise]);
    assert.equal(ttsOutcome.completed, false);
    assert.equal(ttsOutcome.interruptedReason, "speech_cancelled");
    assert.equal(voice.snapshot().phase, "connecting");
    releaseFetch();
  } finally {
    voice.close();
  }
});

test("VoiceRuntime.interrupt() cleanly cancels in-flight Direct Standby TTS and restores standby", async () => {
  const vault = makeMemoryVault();
  const audio = makeMockAudio();
  const voice = new VoiceRuntime({
    vault,
    audio,
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => new MockRealtimeSocket(),
    fetch: async (_input, init) => {
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
      return new Response(new Uint8Array(0), { status: 200 });
    },
    onState: () => {},
    requestTask: async () => "ok",
  });

  try {
    voice.configure("sk-test-openai-key");
    voice.setWakeEnabled(true, { autoStandby: false });
    await voice.enterStandby();
    const ttsPromise = voice.announceProactive({
      id: "interrupt_1",
      spokenText: "这是一条会被手动打断的待机播报。",
      contextNote: "interrupt test",
      delivery: "when_idle",
      verbatim: true,
      followUpExpected: false,
      respectQuietHours: true,
    });
    await waitFor(() => voice.snapshot().phase === "speaking");
    voice.interrupt("manual");
    const outcome = await ttsPromise;
    assert.equal(outcome.completed, false);
    assert.equal(outcome.interruptedReason, "speech_cancelled");
    await waitFor(() => voice.snapshot().phase === "standby");
  } finally {
    voice.close();
  }
});

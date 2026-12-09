import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { DualLoopAiBus } from "../runtime/plugins/ai-bus.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { VoiceRuntime, VoiceTaskCoordinator, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";
import { NshNativeBleAdapter, type NativeBlePort } from "../runtime/body.js";
import type { Vault } from "../runtime/vault.js";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMemoryVault(initial: Record<string, string> = {}): Vault {
  const map = new Map(Object.entries(initial));
  return {
    get: (k) => map.get(k) ?? "",
    set: (k, v) => { map.set(k, v); },
    remove: (k) => { map.delete(k); },
  };
}

class FakeVoiceSocket implements VoiceSocket {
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

function makeMockAudio(): VoiceAudioPort {
  let state = "stopped";
  let captureMode = "idle";
  return {
    requestPermission: () => "granted",
    start(capture: boolean) {
      state = "running";
      captureMode = capture ? "conversation" : "playback";
    },
    beginWake: () => 1,
    startWake: async () => {
      state = "running";
      captureMode = "kws";
      return true;
    },
    stop() {
      state = "stopped";
      captureMode = "idle";
    },
    enqueue() {},
    clearPlayback() {},
    setMuted() {},
    setCaptureMode(mode: string) {
      state = "running";
      captureMode = mode;
    },
    playReadyCue() {},
    playWakeSoftCue() {},
    drainCapture: () => [],
    status: () => ({
      state,
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode,
      wakeWord: "",
      kwsReady: captureMode === "kws",
    }),
  };
}

test("DualLoopAiBus bounds hanging guards with ERR_PLUGIN_GUARD_TIMEOUT and preserves non-timeout failures", async () => {
  const bus = new DualLoopAiBus(() => undefined, {});
  const scope = createEffectScope("test-guard");
  const manifest = {
    id: "hung-plugin",
    version: "1.0.0",
    minHostApiVersion: 2,
    category: "utilities" as const,
    icon: "wrench",
    name: { "zh-CN": "Hung", "en-US": "Hung" },
    summary: { "zh-CN": "", "en-US": "" },
    author: { name: "test" },
    permissions: ["ai.intercept" as const],
  };

  const ai = bus.createScopedCapability(manifest, scope);
  assert.ok(ai);
  ai.interceptUserTurn(() => new Promise(() => {}));
  ai.interceptToolCall(() => {
    throw Object.assign(new Error("permission backend rejected"), {
      stage: "hung-plugin:policy",
      code: "ERR_POLICY_REJECTED",
    });
  });

  const startedAt = Date.now();
  const turnDecision = await bus.evaluateUserTurn({ channel: "voice", text: "你好" });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3500, `evaluateUserTurn should time out promptly, took ${elapsedMs}ms`);
  assert.equal(turnDecision?.decision, "block");
  assert.equal(turnDecision?.code, "ERR_PLUGIN_GUARD_TIMEOUT");

  const toolDecision = await bus.evaluateToolCall({
    channel: "voice",
    toolName: "control_home_device",
    approvalMode: "ask",
    arguments: {},
  });
  assert.equal(toolDecision?.decision, "deny");
  assert.equal(toolDecision?.code, "ERR_POLICY_REJECTED");

  await scope.dispose();
});

test("VoiceRuntime.listenUntil enforces deadlineMs even when caller never aborts signal", async () => {
  const sockets: FakeVoiceSocket[] = [];
  const voice = new VoiceRuntime({
    vault: makeMemoryVault(),
    audio: makeMockAudio(),
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new FakeVoiceSocket();
      sockets.push(s);
      queueMicrotask(() => s.push({ type: "session.updated", session: {} }));
      return s;
    },
    onState: () => {},
    requestTask: async () => "ok",
  });

  try {
    voice.configure("sk-test-key");
    voice.setWakeEnabled(false);
    const neverAborted = new AbortController();
    const began = Date.now();
    await voice.listenUntil(Date.now() + 80, neverAborted.signal, () => true, "werewolf-judge");
    const elapsed = Date.now() - began;
    assert.ok(elapsed >= 60 && elapsed < 1500, `listenUntil should settle at deadlineMs, took ${elapsed}ms`);
  } finally {
    voice.close();
  }
});

test("VoiceRuntime.start stops an active preview session instead of silently dropping user start", async () => {
  const sockets: FakeVoiceSocket[] = [];
  const voice = new VoiceRuntime({
    vault: makeMemoryVault(),
    audio: makeMockAudio(),
    protocol: createOpenAiRealtimeProtocol({ model: "gpt-realtime" }),
    connect: async () => {
      const s = new FakeVoiceSocket();
      sockets.push(s);
      queueMicrotask(() => s.push({ type: "session.updated", session: {} }));
      return s;
    },
    onState: () => {},
    requestTask: async () => "ok",
  });

  try {
    voice.configure("sk-test-key");
    voice.setWakeEnabled(false);
    await voice.preview({ voiceId: "alloy" });
    assert.equal(voice.snapshot().purpose, "preview");

    await voice.start();
    assert.equal(voice.snapshot().purpose, "conversation");
    assert.equal(sockets[0]?.closed, true, "preview socket must be closed when user starts conversation");
  } finally {
    voice.close();
  }
});

test("VoiceTaskCoordinator.notifyExternalIdle unblocks stranded queued tasks after foreground text finishes", async () => {
  let externalBusy = true;
  const started: string[] = [];
  let finishFirst!: (value: { answer: string; taskId: string }) => void;

  const coordinator = new VoiceTaskCoordinator({
    maxConcurrentTasks: 1,
    maxQueuedTasks: 2,
    isExternalBusy: () => externalBusy,
    runTask: async (prompt) => {
      started.push(prompt);
      if (started.length === 1) {
        return new Promise((resolve) => {
          finishFirst = resolve;
        });
      }
      return { answer: `done:${prompt}`, taskId: "rt_2" };
    },
    cancelRunningTask: async () => true,
  });

  externalBusy = false;
  const first = await coordinator.submit("task-1");
  assert.equal(first.status, "running_in_background");
  const second = await coordinator.submit("task-2");
  assert.equal(second.status, "queued");

  // External text task becomes busy right when first voice task finishes.
  externalBusy = true;
  await wait(5);
  finishFirst({ answer: "done:task-1", taskId: "rt_1" });
  await wait(10);
  assert.deepEqual(started, ["task-1"], "queued task must wait while external foreground is busy");

  // Foreground text task finishes and notifies coordinator -> stranded queued task starts immediately.
  externalBusy = false;
  coordinator.notifyExternalIdle();
  await wait(20);
  assert.deepEqual(started, ["task-1", "task-2"]);
  assert.equal(coordinator.hasActiveTask, false);
});

test("NshNativeBleAdapter.ensurePermission exits cleanly on cancelScan instead of looping forever", async () => {
  const port: NativeBlePort = {
    permission: () => "undetermined",
    requestPermission: () => "undetermined",
    status: () => ({ state: "idle", deviceId: "", deviceName: "", error: "" }),
    scannedDevices: () => [],
    startScan: () => {},
    stopScan: () => {},
    connect: () => {},
    disconnect: () => {},
    subscribe: () => {},
    write: () => {},
    read: () => {},
    drainEvents: () => [],
  };

  const adapter = new NshNativeBleAdapter(port);
  const scanPromise = adapter.scanCandidates("0000ffe0", 500);
  await wait(40);
  adapter.cancelScan();
  const candidates = await scanPromise;
  assert.deepEqual(candidates, []);
});

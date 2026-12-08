import assert from "node:assert/strict";
import test from "node:test";
import { MotionBroker } from "../runtime/device-motion.js";
import { WakeOrientationCoordinator } from "../runtime/wake-orientation/coordinator.js";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";
import {
  RegressionMotionPort,
  createFakeBase,
  createTestVault,
  validDoa,
} from "./wake-orientation-test-helpers.js";

test("P1-3: preempting during pending subscribeHeading closes late IMU subscription and leaks zero sessions", async () => {
  const motionPort = new RegressionMotionPort();
  motionPort.startDelayMs = 60;
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const fake = createFakeBase();
  const coord = new WakeOrientationCoordinator({
    base: fake.base,
    motion,
    config: { postTurnCooldownMs: 0 },
  });

  const turnPromise = coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(50) });
  await new Promise((r) => setTimeout(r, 20));
  await coord.preempt("preempt_during_imu_subscribe");
  const outcome = await turnPromise;
  assert.equal(outcome.status, "preempted");

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(motionPort.activeSessions, 0, "Late IMU subscription must close immediately with 0 leaked sessions");
  assert.equal(fake.setTurnCalls.length, 0);

  coord.close();
  motion.close();
});

test("P1-4 & P2: stop/release failures surface transparently in outcome + span and detectedAtMs records wakeToFirstMotorMs", async () => {
  const motionPort = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });
  motionPort.setTickHook((dtMs) => {
    motionPort.sample = { ...motionPort.sample, headingDeg: motionPort.sample.headingDeg - (200 * dtMs) / 1000 };
  });

  const spans: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const tracer = {
    start: (name: string) => ({
      end: (attrs: Record<string, unknown> = {}) => spans.push({ name, attrs }),
    }),
  } as unknown as import("@super-looi/runtime/telemetry").LangfuseTracer;

  const stopErrBase = createFakeBase({
    stop: async () => {
      throw Object.assign(new Error("GATT write 0000 rejected"), {
        stage: "ble.write",
        code: "ERR_BLE_WRITE_FAILED",
      });
    },
  });
  const coordStopErr = new WakeOrientationCoordinator({
    base: stopErrBase.base,
    motion,
    tracer,
    config: { postTurnCooldownMs: 0 },
  });
  const stopOutcome = await coordStopErr.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(35),
    detectedAtMs: Date.now() - 25,
  });
  assert.equal(stopOutcome.status, "failed", "stop failure must never report turned/OK");
  assert.equal(stopOutcome.code, "ERR_BLE_WRITE_FAILED");
  assert.equal(stopOutcome.stopError?.stage, "ble.write");
  assert.equal(stopOutcome.stopError?.code, "ERR_BLE_WRITE_FAILED");
  assert.ok((stopOutcome.wakeToFirstMotorMs ?? -1) >= 20, "wakeToFirstMotorMs must reflect detectedAtMs");
  assert.equal(spans[0]?.attrs["langfuse.observation.level"], "WARNING");
  assert.equal(spans[0]?.attrs["langfuse.observation.metadata.stopErrorCode"], "ERR_BLE_WRITE_FAILED");
  assert.ok(typeof spans[0]?.attrs["langfuse.observation.metadata.wakeToFirstMotorMs"] === "number");

  motionPort.sample = { ...motionPort.sample, headingDeg: 0 };
  const releaseErrBase = createFakeBase({
    release: async () => {
      throw Object.assign(new Error("release failed"), {
        stage: "body.release",
        code: "ERR_LEASE_RELEASE_FAILED",
      });
    },
  });
  const coordReleaseErr = new WakeOrientationCoordinator({
    base: releaseErrBase.base,
    motion,
    tracer,
    config: { postTurnCooldownMs: 0 },
  });
  const relOutcome = await coordReleaseErr.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(35) });
  assert.equal(relOutcome.status, "failed");
  assert.equal(relOutcome.releaseError?.code, "ERR_LEASE_RELEASE_FAILED");
  assert.equal(spans[1]?.attrs["langfuse.observation.metadata.releaseErrorCode"], "ERR_LEASE_RELEASE_FAILED");

  coordStopErr.close();
  coordReleaseErr.close();
  motion.close();
});

test("P1-5 TS: VoiceRuntime starts session before async onWakeDetected and isolates Promise rejections + correlates takeWakeDoa", async () => {
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let wakeWord = "";
    let wakeSeq = 0;
    let asyncDoaReady = false;
    const events: string[] = [];

    const audio: VoiceAudioPort = {
      requestPermission: () => "granted",
      start: () => {},
      beginWake: () => 0,
      startWake: async () => true,
      stop: () => {},
      setCaptureMode: () => {},
      playReadyCue: () => {},
      enqueue: () => {},
      clearPlayback: () => {},
      setMuted: () => {},
      drainCapture: () => [],
      takeWakeDoa: (seq) => {
        if (seq === 7 && asyncDoaReady) return validDoa(-42);
        return null;
      },
      status: () => {
        const w = wakeWord;
        const s = wakeSeq;
        wakeWord = "";
        wakeSeq = 0;
        return {
          state: "running",
          permission: "granted",
          error: "",
          queuedPlaybackMs: 0,
          captureMode: "kws",
          wakeWord: w,
          wakeSeq: s,
          kwsReady: true,
          wakeDoa: null,
        };
      },
    };

    const runtime = new VoiceRuntime({
      vault: createTestVault({ voice: JSON.stringify({ apiKey: "k" }) }),
      audio,
      onState: () => {},
      onWakeDetected: async (ev) => {
        events.push(`observer:${ev.wakeWord}:${ev.wakeDoa?.azimuthDeg}`);
        await Promise.reject(new Error("Simulated async observer rejection"));
      },
      connect: async () => {
        events.push("connect");
        const sock: VoiceSocket = {
          read: () => new Promise(() => {}),
          write: async () => {},
          close: async () => {},
        };
        return sock;
      },
    });

    await runtime.enterStandby();
    wakeWord = "Hey_LOOI";
    wakeSeq = 7;
    setTimeout(() => {
      asyncDoaReady = true;
    }, 15);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(events[0], "connect", "connect/start must execute before async onWakeDetected");
    assert.equal(events[1], "observer:Hey_LOOI:-42");
    assert.equal(unhandledCount, 0, "Async onWakeDetected rejection must never leak as unhandledRejection");
    runtime.close();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

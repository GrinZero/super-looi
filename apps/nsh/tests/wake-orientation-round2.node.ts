import assert from "node:assert/strict";
import test from "node:test";
import { BodyRuntime, type NativeBlePort } from "../runtime/body.js";
import { MotionBroker } from "../runtime/device-motion.js";
import { LooiBodyAdapter } from "../runtime/wake-orientation/base-controller.js";
import { WAKE_TURN_DEFAULTS, WakeOrientationCoordinator } from "../runtime/wake-orientation/coordinator.js";
import {
  RegressionMotionPort,
  createFakeBase,
  createTestVault,
  validDoa,
} from "./wake-orientation-test-helpers.js";

function createTestTracer() {
  const spans: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const tracer = {
    start: (name: string) => ({
      end: (attrs: Record<string, unknown> = {}) => spans.push({ name, attrs }),
    }),
  } as unknown as import("@super-looi/runtime/telemetry").LangfuseTracer;
  return { tracer, spans };
}

test("R1: cancelling between acquirePivotLease resolution and await resume releases lease and never calls setTurn", async () => {
  const motionPort = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const fake = createFakeBase();
  const coord = new WakeOrientationCoordinator({
    base: fake.base,
    motion,
    config: { postTurnCooldownMs: 0 },
  });

  const run = coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(30) });
  await Promise.resolve();
  await coord.preempt("between-acquire-resolution-and-resume");
  const outcome = await run;

  assert.equal(outcome.status, "preempted");
  assert.equal(fake.releaseCalls, 1, "Lease resolved right before await resume must be released");
  assert.deepEqual(fake.setTurnCalls, [], "Cancelled session must never drive motor");

  // Also verify late release errors in the microtask window AND pending-acquire window are surfaced, not swallowed.
  const { tracer, spans } = createTestTracer();
  const failingMicrotaskBase = createFakeBase({
    release: async () => {
      throw Object.assign(new Error("late microtask release failed"), {
        stage: "body.release",
        code: "ERR_LATE_MICROTASK_RELEASE",
      });
    },
  });
  const coordMicroErr = new WakeOrientationCoordinator({
    base: failingMicrotaskBase.base,
    motion,
    tracer,
    config: { postTurnCooldownMs: 0 },
  });
  const runMicroErr = coordMicroErr.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(30) });
  await Promise.resolve();
  await coordMicroErr.preempt("microtask-release-failure");
  const microOutcome = await runMicroErr;
  assert.equal(microOutcome.releaseError?.code, "ERR_LATE_MICROTASK_RELEASE");
  assert.equal(
    spans.find((s) => s.name === "voice.wake_orient")?.attrs["langfuse.observation.metadata.releaseErrorCode"],
    "ERR_LATE_MICROTASK_RELEASE",
  );

  const pendingBase = createFakeBase({
    release: async () => {
      throw Object.assign(new Error("pending release failed"), {
        stage: "body.release",
        code: "ERR_LATE_PENDING_RELEASE",
      });
    },
  });
  pendingBase.setPendingLeaseMode(true);
  const coordPendingErr = new WakeOrientationCoordinator({
    base: pendingBase.base,
    motion,
    tracer,
    config: { postTurnCooldownMs: 0 },
  });
  const runPending = coordPendingErr.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(30) });
  await new Promise((r) => setTimeout(r, 10));
  await coordPendingErr.preempt("pending-acquire-late-release-failure");
  await runPending;
  pendingBase.resolvePendingLease();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pendingBase.releaseCalls, 1);
  assert.deepEqual(pendingBase.setTurnCalls, []);
  const lateSpan = spans.find((s) => s.name === "voice.wake_orient.late_cleanup");
  assert.ok(lateSpan, "Late post-return release failure must emit warning telemetry span");
  assert.equal(lateSpan?.attrs["langfuse.observation.metadata.releaseErrorCode"], "ERR_LATE_PENDING_RELEASE");

  coord.close();
  coordMicroErr.close();
  coordPendingErr.close();
  motion.close();
});

test("R2: production default config halts <100ms from last real IMU sample on stream stall and avoids 50Hz false trigger", async () => {
  assert.ok(WAKE_TURN_DEFAULTS.imuStaleTimeoutMs < 90, "Default imuStaleTimeoutMs must leave BLE stop margin <100ms");

  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  let lastRealSampleAt = 0;
  let stopWrittenAt = 0;
  const motionPort = new RegressionMotionPort();
  motionPort.stopAfterSamples = 1;
  motionPort.setTickHook(() => {
    lastRealSampleAt = Date.now();
  });

  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const adapter = new LooiBodyAdapter(body);
  const wrappedBase = {
    capabilities: () => adapter.capabilities(),
    acquirePivotLease: async (opts?: { readonly signal?: AbortSignal }) => {
      const lease = await adapter.acquirePivotLease(opts);
      return {
        ...lease,
        stop: async () => {
          await lease.stop();
          stopWrittenAt = Date.now();
        },
      };
    },
  };

  // Production default config (no override of imuStaleTimeoutMs).
  const coord = new WakeOrientationCoordinator({
    base: wrappedBase,
    motion,
    config: { postTurnCooldownMs: 0 },
  });

  const staleOutcome = await coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(45) });
  assert.equal(staleOutcome.status, "failed");
  assert.equal(staleOutcome.code, "ERR_IMU_STALE");
  assert.equal(body.status().motion.turn, 0);
  assert.ok(lastRealSampleAt > 0 && stopWrittenAt >= lastRealSampleAt);
  const elapsedSinceLastSampleMs = stopWrittenAt - lastRealSampleAt;
  assert.ok(
    elapsedSinceLastSampleMs < 100,
    `Default config IMU stall stop took ${elapsedSinceLastSampleMs}ms from last real sample (expected <100ms)`,
  );

  // Verify healthy 50 Hz IMU stream completes a turn without false-triggering ERR_IMU_STALE.
  motionPort.stopAfterSamples = null;
  motionPort.sample = { ...motionPort.sample, headingDeg: 0 };
  motionPort.setTickHook((dtMs) => {
    motionPort.sample = { ...motionPort.sample, headingDeg: motionPort.sample.headingDeg - (120 * dtMs) / 1000 };
  });
  const okOutcome = await coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(35) });
  assert.equal(okOutcome.status, "turned");
  assert.equal(okOutcome.code, "OK");

  coord.close();
  motion.close();
  body.close();
});

test("R3: MotionBroker read error preserves original stage, code, and reason with stream_lost category in outcome and span", async () => {
  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  const motionPort = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const { tracer, spans } = createTestTracer();
  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    tracer,
    config: { imuStaleTimeoutMs: 500, stallDetectMs: 800, postTurnCooldownMs: 0 },
  });

  const p = coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(40) });
  await new Promise((r) => setTimeout(r, 40));
  motionPort.failNextReadError = Object.assign(new Error("CoreMotion gyro fault"), {
    stage: "motion.readNextSample",
    code: "ERR_DEVICE_MOTION_HARDWARE_FAULT",
  });
  motionPort.triggerWaiters();
  const outcome = await p;

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.stage, "motion.readNextSample");
  assert.equal(outcome.code, "ERR_DEVICE_MOTION_HARDWARE_FAULT");
  assert.equal(outcome.reason, "CoreMotion gyro fault");
  assert.equal(outcome.errorCategory, "stream_lost");

  assert.equal(spans[0]?.attrs["langfuse.observation.metadata.stage"], "motion.readNextSample");
  assert.equal(spans[0]?.attrs["langfuse.observation.metadata.code"], "ERR_DEVICE_MOTION_HARDWARE_FAULT");
  assert.equal(spans[0]?.attrs["langfuse.observation.metadata.reason"], "CoreMotion gyro fault");
  assert.equal(spans[0]?.attrs["langfuse.observation.metadata.errorCategory"], "stream_lost");

  coord.close();
  motion.close();
  body.close();
});

test("R6: real BodyRuntime + failing BLE adapter propagates real stop and release failures without swallowing", async () => {
  const events: Array<{ kind: string; characteristic: string; payload: string }> = [];
  let connectedId = "";
  let failStopWrite = false;
  let failReleaseWrite = false;

  const port: NativeBlePort = {
    permission: () => "granted",
    requestPermission: () => "granted",
    startScan: () => {},
    stopScan: () => {},
    scannedDevices: () => [{ id: "ble-r6-dock", name: "LOOI-R6", rssi: -40 }],
    connect: (id) => {
      connectedId = id;
      events.push({ kind: "connected", characteristic: "", payload: "" });
    },
    disconnect: () => {
      connectedId = "";
      events.push({ kind: "disconnected", characteristic: "", payload: "" });
    },
    subscribe: (characteristic) => {
      setTimeout(() => {
        if (characteristic === "dockNotify") {
          events.push({ kind: "notification", characteristic, payload: "05" });
          events.push({ kind: "notification", characteristic, payload: "110100" });
        }
        events.push({ kind: "notify_ack", characteristic, payload: "" });
      }, 10);
    },
    write: (characteristic, hexPayload, withResponse) => {
      if (characteristic === "drive" && hexPayload === "0000" && failStopWrite) {
        throw Object.assign(new Error("GATT write 0000 rejected"), {
          stage: "ble.write",
          code: "ERR_BLE_WRITE_FAILED",
        });
      }
      if (characteristic === "drive" && hexPayload === "0000" && failReleaseWrite) {
        throw Object.assign(new Error("GATT release stop rejected"), {
          stage: "ble.release_stop",
          code: "ERR_BLE_RELEASE_STOP_FAILED",
        });
      }
      if (withResponse) {
        setTimeout(() => {
          events.push({ kind: "write_ack", characteristic, payload: "" });
        }, 10);
      }
    },
    read: (characteristic) => {
      events.push({ kind: "read_result", characteristic, payload: "4c01" });
    },
    drainEvents: () => events.splice(0, events.length),
    status: () => ({
      state: connectedId ? "connected" : "disconnected",
      permission: "granted",
      deviceId: connectedId,
      deviceName: connectedId ? "LOOI-R6" : "",
      error: "",
    }),
  };

  const body = new BodyRuntime({ vault: createTestVault(), nativePort: port });
  await body.configure({ mode: "real_ble", autoConnect: false });
  await body.connect({ deviceId: "ble-r6-dock", deviceName: "LOOI-R6" });

  // Part A: real BodyRuntime + failing stop BLE write surfaces stopError transparently in outcome & span.
  const motionPort = new RegressionMotionPort();
  motionPort.setTickHook((dtMs) => {
    motionPort.sample = { ...motionPort.sample, headingDeg: motionPort.sample.headingDeg - (240 * dtMs) / 1000 };
  });
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const { tracer, spans } = createTestTracer();
  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    tracer,
    config: { postTurnCooldownMs: 0 },
  });

  failStopWrite = true;
  const stopOutcome = await coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(35) });
  failStopWrite = false;

  assert.equal(stopOutcome.status, "failed");
  assert.equal(stopOutcome.code, "ERR_BLE_WRITE_FAILED");
  assert.equal(stopOutcome.stopError?.stage, "ble.write");
  assert.equal(stopOutcome.stopError?.code, "ERR_BLE_WRITE_FAILED");
  assert.match(stopOutcome.stopError?.reason ?? "", /GATT write 0000 rejected/);
  assert.equal(spans[0]?.attrs["langfuse.observation.metadata.stopErrorCode"], "ERR_BLE_WRITE_FAILED");

  // Part B: direct BodyServoLease.release() does NOT swallow BLE stop write failure.
  const servo = await body.acquireHostServo({ holderId: "host:wake_orientation", priority: "wake_orientation" });
  await servo.setDriveVector(0, 35);
  failReleaseWrite = true;
  await assert.rejects(
    () => servo.release(),
    (err: { stage?: string; code?: string; message?: string }) =>
      err.stage === "ble.release_stop" &&
      err.code === "ERR_BLE_RELEASE_STOP_FAILED" &&
      String(err.message).includes("GATT release stop rejected"),
  );
  failReleaseWrite = false;

  coord.close();
  motion.close();
  body.close();
});

test("R2-round3: emergency stopNow bypasses stalled setMotion/driveFlushPromise and halts <100ms without stale overwrite", async () => {
  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  const supervisor = (body as unknown as {
    supervisor: {
      setMotion: (...args: unknown[]) => Promise<void>;
      stop: (...args: unknown[]) => Promise<void>;
    };
  }).supervisor;
  const origSetMotion = supervisor.setMotion.bind(supervisor);
  const origStop = supervisor.stop.bind(supervisor);

  let realSampleAt = 0;
  let supervisorStopAt = 0;
  const setMotionCalls: unknown[][] = [];
  supervisor.setMotion = async (...args: unknown[]) => {
    setMotionCalls.push(args);
    await origSetMotion(...args);
    await new Promise((r) => setTimeout(r, 160));
  };
  supervisor.stop = async (...args: unknown[]) => {
    if (supervisorStopAt === 0) supervisorStopAt = Date.now();
    return origStop(...args);
  };

  const port = new RegressionMotionPort();
  port.stopAfterSamples = 1;
  port.setTickHook(() => {
    realSampleAt = Date.now();
  });
  const motion = new MotionBroker();
  motion.attachNativePort(port, { rateHz: 50 });

  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { postTurnCooldownMs: 0 },
  });
  const outcome = await coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(45) });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "ERR_IMU_STALE");
  assert.ok(realSampleAt > 0 && supervisorStopAt >= realSampleAt);
  const stopDelayMs = supervisorStopAt - realSampleAt;
  assert.ok(stopDelayMs < 100, `supervisor.stop took ${stopDelayMs}ms from last real sample (expected <100ms)`);

  // Wait past the 160ms stalled setMotion and verify stale flush never overwrote motor state.
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(setMotionCalls.length, 1);
  assert.equal(body.status().motion.turn, 0);

  // Also verify BodyServoLease.stopNow() drops queued pendingMotion so old flush cannot re-drive after stopNow.
  const servo = await body.acquireHostServo({ holderId: "host:wake_orientation", priority: "wake_orientation" });
  const firstDrive = servo.setDriveVector(0, 30);
  await new Promise((r) => setTimeout(r, 10));
  const queuedSecondDrive = servo.setDriveVector(0, 65);
  await servo.stopNow!();
  await Promise.allSettled([firstDrive, queuedSecondDrive]);
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(setMotionCalls.length, 2, "Queued second drive must be discarded by stopNow()");
  assert.equal(body.status().motion.turn, 0);
  await servo.release();

  coord.close();
  motion.close();
  body.close();
});

test("R6-round3: cancelled acquireHostServo surfaces adapter releaseError via onLateCleanupError and late_cleanup span", async () => {
  let resolveServo: (servo: unknown) => void = () => {};
  let releases = 0;
  let drives = 0;
  const servoPromise = new Promise((resolve) => {
    resolveServo = resolve;
  });
  const body = {
    latestCliffState: () => null,
    status: () => ({ mode: "simulation", connected: true, isDocked: true }),
    acquireHostServo: () => servoPromise,
    subscribeStatus: () => () => {},
    subscribeSensorPackets: () => () => {},
  };

  const port = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(port, { rateHz: 50 });

  const { tracer, spans } = createTestTracer();
  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body as unknown as BodyRuntime),
    motion,
    tracer,
    config: { postTurnCooldownMs: 0 },
  });

  const run = coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(30) });
  await new Promise((r) => setTimeout(r, 10));
  await coord.preempt("cancel-during-acquireHostServo");
  const outcome = await run;
  assert.equal(outcome.status, "preempted");
  assert.equal(outcome.code, "ERR_TURN_PREEMPTED");

  resolveServo({
    onPreempted: () => () => {},
    setDriveVector: async () => {
      drives += 1;
    },
    release: async () => {
      releases += 1;
      throw Object.assign(new Error("real cleanup failed"), {
        stage: "ble.release",
        code: "ERR_REAL_RELEASE",
      });
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(releases, 1);
  assert.equal(drives, 0);
  const lateSpan = spans.find((s) => s.name === "voice.wake_orient.late_cleanup");
  assert.ok(lateSpan, "Late adapter release failure after abort must emit late_cleanup span");
  assert.equal(lateSpan?.attrs["langfuse.observation.metadata.releaseErrorStage"], "ble.release");
  assert.equal(lateSpan?.attrs["langfuse.observation.metadata.releaseErrorCode"], "ERR_REAL_RELEASE");
  assert.equal(lateSpan?.attrs["langfuse.observation.metadata.releaseErrorReason"], "real cleanup failed");

  coord.close();
  motion.close();
});

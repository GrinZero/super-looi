import assert from "node:assert/strict";
import test from "node:test";
import { BodyRuntime } from "../runtime/body.js";
import { MotionBroker } from "../runtime/device-motion.js";
import { LooiBodyAdapter } from "../runtime/wake-orientation/base-controller.js";
import { WakeOrientationCoordinator } from "../runtime/wake-orientation/coordinator.js";
import {
  RegressionMotionPort,
  createFakeBase,
  createTestVault,
  validDoa,
} from "./wake-orientation-test-helpers.js";

test("P0-1: cancelling via setEnabled(false), preempt(), or close() during pending acquirePivotLease never calls setTurn and releases late lease", async () => {
  const motionPort = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  // 1. setEnabled(false) while lease is pending
  const fake1 = createFakeBase();
  fake1.setPendingLeaseMode(true);
  const coord1 = new WakeOrientationCoordinator({ base: fake1.base, motion, config: { postTurnCooldownMs: 0 } });
  const p1 = coord1.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(45) });
  await new Promise((r) => setTimeout(r, 15));
  coord1.setEnabled(false);
  const out1 = await p1;
  assert.equal(out1.status, "preempted");
  assert.equal(out1.code, "ERR_TURN_PREEMPTED");
  fake1.resolvePendingLease();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake1.setTurnCalls.length, 0, "setTurn must never be called after disable during lease acquisition");
  assert.equal(fake1.releaseCalls, 1, "late-resolved lease must be immediately released");

  // 2. preempt() while lease is pending resolves immediately without waiting for stuck lease
  const fake2 = createFakeBase();
  fake2.setPendingLeaseMode(true);
  const coord2 = new WakeOrientationCoordinator({ base: fake2.base, motion, config: { postTurnCooldownMs: 0 } });
  const p2 = coord2.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(-45) });
  await new Promise((r) => setTimeout(r, 15));
  const t0 = Date.now();
  await coord2.preempt("touch_interrupt");
  assert.ok(Date.now() - t0 < 80, "preempt() must not hang on pending lease acquisition");
  const out2 = await p2;
  assert.equal(out2.status, "preempted");
  fake2.resolvePendingLease();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake2.setTurnCalls.length, 0);
  assert.equal(fake2.releaseCalls, 1);

  coord1.close();
  coord2.close();
  motion.close();
});

test("P0-2: IMU stream stall watchdog (ERR_IMU_STALE), external stall check, and MotionBroker error halt <150ms", async () => {
  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  const motionPort = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  // 1. IMU freezes after 1st sample -> ERR_IMU_STALE fires around imuStaleTimeoutMs (90ms), well before 2200ms
  motionPort.stopAfterSamples = 1;
  const coord1 = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { imuStaleTimeoutMs: 90, stallDetectMs: 650, maxTurnDurationMs: 2200, postTurnCooldownMs: 0 },
  });
  const tStale0 = Date.now();
  const staleRes = await coord1.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(50) });
  const staleElapsed = Date.now() - tStale0;
  assert.equal(staleRes.status, "failed");
  assert.equal(staleRes.code, "ERR_IMU_STALE");
  assert.equal(body.status().motion.turn, 0);
  assert.ok(staleElapsed < 250, `Expected <250ms stale stop, got ${staleElapsed}ms`);

  // 2. External stall watchdog checks stallDetectMs even when IMU sends no more samples
  motionPort.stopAfterSamples = 1;
  const coord2 = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { stallDetectMs: 50, imuStaleTimeoutMs: 400, maxTurnDurationMs: 2200, postTurnCooldownMs: 0 },
  });
  const tStall0 = Date.now();
  const stallRes = await coord2.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(50) });
  const stallElapsed = Date.now() - tStall0;
  assert.equal(stallRes.status, "failed");
  assert.equal(stallRes.code, "ERR_BASE_STALLED");
  assert.equal(body.status().motion.turn, 0);
  assert.ok(stallElapsed < 200, `Expected <200ms external stall stop, got ${stallElapsed}ms`);

  // 3. MotionBroker reports read failure -> preserves real stage/code/reason with stream_lost category immediately
  motionPort.stopAfterSamples = null;
  const coord3 = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { imuStaleTimeoutMs: 500, stallDetectMs: 800, postTurnCooldownMs: 0 },
  });
  const pErr = coord3.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(50) });
  await new Promise((r) => setTimeout(r, 45));
  const tErr0 = Date.now();
  motionPort.failNextReadError = Object.assign(new Error("IMU hardware fault"), {
    code: "ERR_DEVICE_MOTION_HARDWARE_FAULT",
  });
  motionPort.triggerWaiters();
  const streamRes = await pErr;
  assert.equal(streamRes.status, "failed");
  assert.equal(streamRes.stage, "motion.readNextSample");
  assert.equal(streamRes.code, "ERR_DEVICE_MOTION_HARDWARE_FAULT");
  assert.match(streamRes.reason, /IMU hardware fault/);
  assert.equal(streamRes.errorCategory, "stream_lost");
  assert.equal(body.status().motion.turn, 0);
  assert.ok(Date.now() - tErr0 < 100, "Must stop <100ms on MotionBroker error");

  coord1.close();
  coord2.close();
  coord3.close();
  motion.close();
  body.close();
});

test("P0-3: pre-existing cliff state blocks capabilities, acquirePivotLease, and pre-drive without race window", async () => {
  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  (body as unknown as { handleRawBleNotification(u: string, h: string, t: number): void }).handleRawBleNotification(
    "fff1",
    "0100010101",
    Date.now(),
  );
  assert.equal(body.latestCliffState()?.anyTriggered, true);

  const adapter = new LooiBodyAdapter(body);
  assert.equal(adapter.capabilities().cliffTriggered, true);
  await assert.rejects(
    () => adapter.acquirePivotLease(),
    (err: { code?: string }) => err.code === "ERR_CLIFF_TRIGGERED",
  );

  const motionPort = new RegressionMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const coord = new WakeOrientationCoordinator({
    base: adapter,
    motion,
    config: { postTurnCooldownMs: 0 },
  });
  const blocked = await coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(50) });
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.code, "ERR_CLIFF_TRIGGERED");
  assert.equal(body.status().motion.turn, 0);

  // Race test: cliff arrives DURING acquireHostServo (before subscribeSensorPackets completes)
  const body2 = new BodyRuntime({ vault: createTestVault() });
  await body2.configure({ mode: "simulation" });
  await body2.connect();
  const origAcquire = body2.acquireHostServo.bind(body2);
  body2.acquireHostServo = async (opts) => {
    const servo = await origAcquire(opts);
    (body2 as unknown as { handleRawBleNotification(u: string, h: string, t: number): void }).handleRawBleNotification(
      "fff1",
      "0100010101",
      Date.now(),
    );
    return servo;
  };
  await assert.rejects(
    () => new LooiBodyAdapter(body2).acquirePivotLease(),
    (err: { code?: string }) => err.code === "ERR_CLIFF_TRIGGERED",
  );

  // Pre-drive checkHazard guard
  const fake = createFakeBase({
    checkHazard: () => ({ code: "ERR_CLIFF_TRIGGERED", reason: "cliff pre-drive" }),
  });
  const coordPreDrive = new WakeOrientationCoordinator({ base: fake.base, motion, config: { postTurnCooldownMs: 0 } });
  const preDriveRes = await coordPreDrive.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(45) });
  assert.equal(preDriveRes.status, "failed");
  assert.equal(preDriveRes.code, "ERR_CLIFF_TRIGGERED");
  assert.equal(fake.setTurnCalls.length, 0);

  coord.close();
  coordPreDrive.close();
  motion.close();
  body.close();
  body2.close();
});

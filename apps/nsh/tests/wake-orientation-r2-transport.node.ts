import assert from "node:assert/strict";
import test from "node:test";
import { BodyRuntime } from "../runtime/body.js";
import { MotionBroker } from "../runtime/device-motion.js";
import { LooiBodyAdapter } from "../runtime/wake-orientation/base-controller.js";
import { WakeOrientationCoordinator } from "../runtime/wake-orientation/coordinator.js";
import { RegressionMotionPort, createTestVault, validDoa } from "./wake-orientation-test-helpers.js";

interface DriverTransportLike {
  write: (characteristic: string, payload: string, options?: unknown) => Promise<void>;
}

interface DriverSupervisorLike {
  transport: DriverTransportLike;
  setMotion: (...args: unknown[]) => Promise<void>;
  setLightBrightness: (brightness: number) => Promise<void>;
  stop: (...args: unknown[]) => Promise<void>;
}

test("R2-transport: emergency stop writes 0000 <100ms even when non-zero drive transport.write stalls 160ms", async () => {
  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  const supervisor = (body as unknown as { supervisor: DriverSupervisorLike }).supervisor;
  const origWrite = supervisor.transport.write.bind(supervisor.transport);
  const origStop = supervisor.stop.bind(supervisor);

  let realSampleAt = 0;
  let stopAt = 0;
  let stopWriteAt = 0;
  let injected = false;
  const postStopWrites: Array<{ characteristic: string; payload: string }> = [];

  supervisor.transport.write = async (characteristic, payload, options) => {
    if (stopAt > 0) {
      if (characteristic === "drive" && payload === "0000" && stopWriteAt === 0) {
        stopWriteAt = Date.now();
      } else if (stopWriteAt > 0) {
        postStopWrites.push({ characteristic, payload });
      }
    }
    const result = await origWrite(characteristic, payload, options);
    if (characteristic === "drive" && payload !== "0000" && !injected) {
      injected = true;
      await new Promise((r) => setTimeout(r, 160));
    }
    return result;
  };
  supervisor.stop = async (...args: unknown[]) => {
    if (stopAt === 0) stopAt = Date.now();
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
  assert.equal(injected, true);
  assert.ok(realSampleAt > 0 && stopAt >= realSampleAt && stopWriteAt >= stopAt);
  const stopDelayMs = stopAt - realSampleAt;
  const stopWriteDelayMs = stopWriteAt - realSampleAt;
  assert.ok(stopDelayMs < 100, `supervisor.stop took ${stopDelayMs}ms (expected <100ms)`);
  assert.ok(stopWriteDelayMs < 100, `transport.write(drive, 0000) took ${stopWriteDelayMs}ms (expected <100ms)`);

  await new Promise((r) => setTimeout(r, 180));
  assert.ok(
    postStopWrites.every((w) => w.characteristic !== "drive" || w.payload === "0000"),
    `Non-zero drive write observed after emergency stop: ${JSON.stringify(postStopWrites)}`,
  );
  assert.equal(body.status().motion.turn, 0);

  coord.close();
  motion.close();
  body.close();
});

test("R2-control: emergency stop writes 0000 <100ms even when gattControlTail (setLightBrightness) stalls 160ms", async () => {
  const body = new BodyRuntime({ vault: createTestVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();

  const supervisor = (body as unknown as { supervisor: DriverSupervisorLike }).supervisor;
  const origWrite = supervisor.transport.write.bind(supervisor.transport);
  const origSetMotion = supervisor.setMotion.bind(supervisor);
  const origStop = supervisor.stop.bind(supervisor);

  let realSampleAt = 0;
  let stopAt = 0;
  let stopWriteAt = 0;
  let injected = false;
  const postStopWrites: Array<{ characteristic: string; payload: string }> = [];

  supervisor.transport.write = async (characteristic, payload, options) => {
    if (stopAt > 0) {
      if (characteristic === "drive" && payload === "0000" && stopWriteAt === 0) {
        stopWriteAt = Date.now();
      } else if (stopWriteAt > 0) {
        postStopWrites.push({ characteristic, payload });
      }
    }
    const result = await origWrite(characteristic, payload, options);
    if (characteristic === "light" && !injected) {
      injected = true;
      await new Promise((r) => setTimeout(r, 160));
    }
    return result;
  };
  supervisor.stop = async (...args: unknown[]) => {
    if (stopAt === 0) stopAt = Date.now();
    return origStop(...args);
  };
  supervisor.setMotion = async (...args: unknown[]) => {
    await origSetMotion(...args);
    await supervisor.setLightBrightness(50);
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
  assert.equal(injected, true);
  assert.ok(realSampleAt > 0 && stopAt >= realSampleAt && stopWriteAt >= stopAt);
  const stopDelayMs = stopAt - realSampleAt;
  const stopWriteDelayMs = stopWriteAt - realSampleAt;
  assert.ok(stopDelayMs < 100, `supervisor.stop took ${stopDelayMs}ms (expected <100ms)`);
  assert.ok(stopWriteDelayMs < 100, `transport.write(drive, 0000) took ${stopWriteDelayMs}ms (expected <100ms)`);

  await new Promise((r) => setTimeout(r, 220));
  assert.ok(
    postStopWrites.every((w) => w.characteristic !== "drive" || w.payload === "0000"),
    `Non-zero drive write observed after emergency stop: ${JSON.stringify(postStopWrites)}`,
  );
  assert.equal(body.status().motion.turn, 0);

  coord.close();
  motion.close();
  body.close();
});

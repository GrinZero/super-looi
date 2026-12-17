import assert from "node:assert/strict";
import test from "node:test";
import {
  BridgeProtocolError,
  isMobileEmbodiedMethod,
  validateMobileEmbodiedCall,
  type MobileCameraFrameResult,
  type MobileEmbodiedChangedEvent,
} from "@super-looi/orca-bridge-protocol";
import { EmbodiedBridgeController } from "../plugins/orca-bridge/runtime/embodied-controller.js";
import type {
  BodyServoLease,
  DeviceCameraFrame,
  PluginBodyCapability,
  PluginMotionCapability,
  PluginVisionCapability,
} from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";

function makeFakeJpeg(seed: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seed & 0xff, 0xff, 0xd9]);
}

function makeFakeVision() {
  let perm: "granted" | "denied" | "undetermined" | "unavailable" = "undetermined";
  let activeCallback: ((frame: DeviceCameraFrame) => Promise<void> | void) | null = null;
  let closedCount = 0;

  const vision: PluginVisionCapability = {
    permissionStatus: () => perm,
    requestPermission: async () => {
      perm = "granted";
      return "granted";
    },
    cameraHfovDeg: () => 68.5,
    captureFrame: async ({ facing, maxDimension }) => ({
      jpeg: makeFakeJpeg(42),
      width: maxDimension ?? 640,
      height: Math.round((maxDimension ?? 640) * 0.75),
      facing,
      capturedAtMs: 1_700_000_000_000,
      hfovDeg: 68.5,
      faces: [{ trackId: 1, offsetX: 0.1, offsetY: -0.05, width: 0.2, height: 0.25, confidence: 0.95 }],
    }),
    subscribeFrames: (async (options: any, onFrame: any) => {
      activeCallback = onFrame;
      return {
        previewSessionId: `preview_${options.facing}`,
        close: () => {
          closedCount += 1;
          activeCallback = null;
        },
      };
    }) as PluginVisionCapability["subscribeFrames"],
  };

  return {
    vision,
    getClosedCount: () => closedCount,
    hasActiveSubscriber: () => activeCallback !== null,
    emitFrame: async (seed: number, facing: "front" | "back" = "front") => {
      assert.ok(activeCallback, "expected active camera subscriber");
      await activeCallback({
        jpeg: makeFakeJpeg(seed),
        width: 640,
        height: 480,
        facing,
        capturedAtMs: 1_700_000_000_000 + seed,
        hfovDeg: 68.5,
        faces: [],
      });
    },
  };
}

function makeFakeBody() {
  const pulses: Array<Record<string, unknown>> = [];
  const driveVectors: Array<{ speed: number; turn: number }> = [];
  let servoStops = 0;
  let servoReleases = 0;
  let headDegrees = 15;
  let lightOn = false;
  let lightBrightness = 0;

  const body: PluginBodyCapability = {
    status: () => ({
      mode: "simulation",
      simulation: true,
      permission: "granted",
      supervisorState: "ready",
      connected: true,
      isDocked: true,
      lightOn,
      lightBrightness,
      powerStatus: { batteryPercent: 88, charging: true },
      powerReading: false,
      motion: { speed: 0, turn: 0 },
      headPose: "custom",
      headDegrees,
      deviceId: "looi-sim-1",
      deviceName: "LOOI Sim",
      autoConnect: true,
      scanning: false,
      scanCompleted: true,
      connecting: false,
      candidates: [],
      lastVerifiedAt: null,
      error: null,
    }),
    subscribeStatus: () => () => {},
    latestCliffState: () => ({
      flTriggered: false,
      frTriggered: false,
      rlTriggered: false,
      rrTriggered: false,
      anyTriggered: false,
      receivedAtMs: 1_700_000_000_000,
      rawHex: "0101010101",
    }),
    pulse: async (input) => {
      pulses.push(input as unknown as Record<string, unknown>);
      if (input.action === "head_set" && typeof input.headDegrees === "number") {
        headDegrees = input.headDegrees;
      } else if (input.action === "head_up") {
        headDegrees = 60;
      } else if (input.action === "light_on") {
        lightOn = true;
        lightBrightness = 100;
      } else if (input.action === "light_off") {
        lightOn = false;
        lightBrightness = 0;
      }
      return {
        action: input.action,
        status: "verified",
        simulation: true,
        isDocked: true,
        headDegrees,
        lightOn,
        lightBrightness,
        powerStatus: { batteryPercent: 88, charging: true },
        speed: input.speed,
        turn: input.turn,
        durationMs: input.durationMs ?? null,
        stopCommandAt: null,
        recordedAt: new Date().toISOString(),
      };
    },
    acquireServo: async () => {
      const lease: BodyServoLease = {
        setDriveVector: async (speed, turn) => {
          driveVectors.push({ speed, turn });
        },
        stopNow: async () => {
          servoStops += 1;
        },
        setHeadDegrees: async (deg) => {
          headDegrees = deg;
        },
        setLight: async (on, brightness) => {
          lightOn = on;
          lightBrightness = brightness ?? (on ? 100 : 0);
        },
        onPreempted: () => () => {},
        release: async () => {
          servoReleases += 1;
        },
      };
      return lease;
    },
  };

  return {
    body,
    pulses,
    driveVectors,
    getServoStops: () => servoStops,
    getServoReleases: () => servoReleases,
  };
}

function makeFakeMotion() {
  let headingDeg = 123.4;
  const motion: PluginMotionCapability = {
    availability: () => "available",
    latestSample: () => ({
      seq: 1,
      headingDeg,
      deltaDeg: 0,
      yawDeg: headingDeg,
      pitchDeg: 5.5,
      rollDeg: -1.2,
      qw: 1,
      qx: 0,
      qy: 0,
      qz: 0,
      monotonicMs: 9999,
      sensorKind: "coremotion",
    }),
    resetHeading: (deg = 0) => {
      headingDeg = deg;
      return {
        seq: 2,
        headingDeg,
        deltaDeg: 0,
        yawDeg: headingDeg,
        pitchDeg: 5.5,
        rollDeg: -1.2,
        qw: 1,
        qx: 0,
        qy: 0,
        qz: 0,
        monotonicMs: 10005,
        sensorKind: "coremotion",
      };
    },
    subscribeHeading: async () => ({ sessionId: "m1", close: () => {} }),
  };
  return { motion };
}

test("embodied bridge protocol validator normalizes valid calls and rejects bad parameters", () => {
  assert.equal(isMobileEmbodiedMethod("mobile.camera.capture"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.body.servo.drive"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.overview.get"), false);

  const cap = validateMobileEmbodiedCall("mobile.camera.capture", {});
  assert.deepEqual(cap.params, { facing: "front", maxDimension: 640 });

  const stream = validateMobileEmbodiedCall("mobile.camera.stream.start", {
    facing: "back",
    maxDimension: 1280,
    maxFps: 10,
  });
  assert.deepEqual(stream.params, { facing: "back", maxDimension: 1280, maxFps: 10 });

  assert.throws(
    () => validateMobileEmbodiedCall("mobile.camera.stream.start", { maxFps: 30 }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.body.pulse", { action: "fly_away" }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.body.servo.drive", { speed: 200, turn: 0 }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.body.pulse", null as unknown as Record<string, unknown>),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.body.pulse", { action: "head_set" }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.body.pulse", { action: "light_set" }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.body.pulse", { action: "move" }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
});

test("EmbodiedBridgeController enforces mode gate, streams frames, drives watchdog-guarded servo, and tears down on disconnect", async (t) => {
  const scope = createEffectScope("test:embodied", "orca-bridge");
  t.after(() => scope.dispose());

  const fakeVision = makeFakeVision();
  const fakeBody = makeFakeBody();
  const fakeMotion = makeFakeMotion();
  const frames: MobileCameraFrameResult[] = [];
  const stateEvents: MobileEmbodiedChangedEvent[] = [];

  const controller = new EmbodiedBridgeController({
    scope,
    vision: fakeVision.vision,
    body: fakeBody.body,
    motion: fakeMotion.motion,
    onFrameEvent: (frame) => {
      frames.push(frame);
    },
    onStateChanged: (_ui, evt) => {
      stateEvents.push(evt);
    },
  });

  // Mode is OFF by default: status and stop are allowed, capture & motion are gated.
  const initialStatus = (await controller.handleRequest("mobile.embodied.status", {})) as any;
  assert.equal(initialStatus.modeActive, false);
  assert.equal(initialStatus.body.connected, true);

  await assert.rejects(
    () => controller.handleRequest("mobile.camera.capture", {}),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_EMBODIED_MODE_INACTIVE",
  );
  await assert.rejects(
    () => controller.handleRequest("mobile.body.pulse", { action: "forward", durationMs: 300 }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_EMBODIED_MODE_INACTIVE",
  );

  // Stop is always allowed even when mode is OFF.
  const stopWhenOff = (await controller.handleRequest("mobile.body.stop", {})) as any;
  assert.equal(stopWhenOff.stopped, true);

  // Enable embodied remote mode (also requests undetermined camera permission).
  const uiAfterEnable = await controller.setModeActive(true);
  assert.equal(uiAfterEnable.modeActive, true);
  assert.equal(fakeVision.vision.permissionStatus(), "granted");

  // One-shot capture works and encodes JPEG base64 + faces.
  const snap = (await controller.handleRequest("mobile.camera.capture", {
    facing: "front",
    maxDimension: 640,
  })) as MobileCameraFrameResult;
  assert.equal(snap.facing, "front");
  assert.equal(snap.width, 640);
  assert.equal(snap.faces.length, 1);
  assert.deepEqual(Buffer.from(snap.jpegBase64, "base64"), Buffer.from(makeFakeJpeg(42)));

  // Start live stream & emit frames.
  const streamState = (await controller.handleRequest("mobile.camera.stream.start", {
    facing: "front",
    maxDimension: 640,
    maxFps: 8,
  })) as any;
  assert.equal(streamState.active, true);
  assert.equal(fakeVision.hasActiveSubscriber(), true);

  await fakeVision.emitFrame(1);
  await fakeVision.emitFrame(2);
  assert.equal(frames.length, 2);
  assert.equal(frames[1]!.seq > frames[0]!.seq, true);

  // Pulse body action & IMU heading.
  const headRes = (await controller.handleRequest("mobile.body.pulse", {
    action: "head_set",
    headDegrees: 35,
  })) as any;
  assert.equal(headRes.headDegrees, 35);

  const heading = (await controller.handleRequest("mobile.motion.heading", {})) as any;
  assert.equal(heading.headingDeg, 123.4);
  const resetHeading = (await controller.handleRequest("mobile.motion.heading", {
    resetHeadingDeg: 0,
  })) as any;
  assert.equal(resetHeading.headingDeg, 0);

  // Servo drive acquires lease and auto-stops when watchdog ttlMs expires.
  const driveRes = (await controller.handleRequest("mobile.body.servo.drive", {
    speed: 40,
    turn: -15,
    ttlMs: 120,
  })) as any;
  assert.equal(driveRes.active, true);
  assert.deepEqual(fakeBody.driveVectors.at(-1), { speed: 40, turn: -15 });

  await new Promise((r) => setTimeout(r, 180));
  assert.equal(fakeBody.getServoStops(), 1);
  assert.equal(fakeBody.getServoReleases(), 1);
  assert.equal(controller.getUiSnapshot().servoActive, false);

  // Connection loss tears down active camera stream immediately.
  await controller.onConnectionLost("disconnected");
  assert.equal(fakeVision.hasActiveSubscriber(), false);
  assert.equal(fakeVision.getClosedCount(), 1);
  assert.ok(stateEvents.some((e) => e.reason === "bridge_disconnected"));

  // Backgrounding blocks all embodied motion/vision requests even while modeActive remains true.
  await controller.onForegroundChange(false);
  await assert.rejects(
    () => controller.handleRequest("mobile.body.pulse", { action: "forward", durationMs: 200 }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_APP_BACKGROUNDED",
  );
  await assert.rejects(
    () => controller.handleRequest("mobile.camera.capture", {}),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_APP_BACKGROUNDED",
  );
  await controller.onForegroundChange(true);
});

test("EmbodiedBridgeController guards driveServo against stop/mode-off during slow acquireServo", async (t) => {
  const scope = createEffectScope("test:embodied-race", "orca-bridge");
  t.after(() => scope.dispose());

  let acquireCount = 0;
  let stopNowCalls = 0;
  let releaseCalls = 0;
  let driveCalls = 0;
  let resolveAcquire!: (lease: BodyServoLease) => void;

  const slowBody: PluginBodyCapability = {
    ...makeFakeBody().body,
    acquireServo: () => {
      acquireCount += 1;
      return new Promise<BodyServoLease>((resolve) => {
        resolveAcquire = resolve;
      });
    },
  };

  const controller = new EmbodiedBridgeController({
    scope,
    body: slowBody,
    onFrameEvent: () => {},
    onStateChanged: () => {},
  });
  await controller.setModeActive(true);

  // Two concurrent drives share one acquireServo call.
  const p1 = controller.handleRequest("mobile.body.servo.drive", { speed: 50, turn: 0, ttlMs: 400 });
  const p2 = controller.handleRequest("mobile.body.servo.drive", { speed: 60, turn: 0, ttlMs: 400 });
  assert.equal(acquireCount, 1);

  // Emergency stop fires before acquireServo resolves.
  await controller.emergencyStop("test_race_stop");

  // Resolve slow acquireServo now: lease must be immediately stopped & released without driving.
  resolveAcquire({
    setDriveVector: async () => {
      driveCalls += 1;
    },
    stopNow: async () => {
      stopNowCalls += 1;
    },
    setHeadDegrees: async () => {},
    setLight: async () => {},
    onPreempted: () => () => {},
    release: async () => {
      releaseCalls += 1;
    },
  });

  await assert.rejects(
    () => p1,
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_BODY_SERVO_ABORTED",
  );
  await assert.rejects(
    () => p2,
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_BODY_SERVO_ABORTED",
  );
  assert.equal(driveCalls, 0);
  assert.equal(stopNowCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.equal(controller.getUiSnapshot().servoActive, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  BridgeProtocolError,
  isMobileEmbodiedMethod,
  validateMobileEmbodiedCall,
  validateTeleopDatagram,
  type MobileEmbodiedChangedEvent,
  type MobileWebRtcAnswerResult,
  type MobileWebRtcIceEvent,
  type MobileWebRtcState,
  type MobileWebRtcStateEvent,
} from "@super-looi/orca-bridge-protocol";
import { EmbodiedBridgeController } from "../plugins/orca-bridge/runtime/embodied-controller.js";
import type { NativeEmbodiedWebRtcEvent } from "../runtime/embodied-webrtc.js";
import type {
  BodyServoLease,
  PluginBodyCapability,
  PluginEmbodiedWebRtcCapability,
  PluginMotionCapability,
  PluginVisionCapability,
} from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";

function makeFakeJpeg(seed: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seed & 0xff, 0xff, 0xd9]);
}

function makeFakeVision() {
  let perm: "granted" | "denied" | "undetermined" | "unavailable" = "undetermined";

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
    subscribeFrames: (async () => {
      throw new Error("subscribeFrames must not be called by WebRTC EmbodiedBridgeController");
    }) as PluginVisionCapability["subscribeFrames"],
  };

  return { vision };
}

function makeFakeWebRtc() {
  let currentState: MobileWebRtcState = {
    active: false,
    sessionId: null,
    state: "idle",
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
    videoCodec: null,
    audioCodec: null,
    dataChannelOpen: false,
    videoFramesSent: 0,
    audioFramesSent: 0,
    audioFramesReceived: 0,
    updatedAtMs: Date.now(),
  };
  const addedCandidates: Array<{ sessionId: string; candidate: string }> = [];
  const reconfigures: Array<Record<string, unknown>> = [];
  const closeCalls: Array<{ sessionId?: string; reason?: string }> = [];
  const sentTelemetry: string[] = [];
  const eventQueue: NativeEmbodiedWebRtcEvent[] = [];
  let pendingResolver: ((ev: NativeEmbodiedWebRtcEvent | null) => void) | null = null;

  const pushNativeEvent = (ev: NativeEmbodiedWebRtcEvent) => {
    if (ev.kind === "state") {
      currentState = {
        ...currentState,
        state: ev.state,
        dataChannelOpen: ev.dataChannelOpen,
        active: ev.state === "connecting" || ev.state === "connected",
        updatedAtMs: ev.updatedAtMs,
      };
    } else if (ev.kind === "closed") {
      currentState = {
        ...currentState,
        active: false,
        sessionId: null,
        state: "closed",
        dataChannelOpen: false,
        updatedAtMs: ev.updatedAtMs,
      };
    }
    if (pendingResolver) {
      const resolve = pendingResolver;
      pendingResolver = null;
      resolve(ev);
      return;
    }
    eventQueue.push(ev);
  };

  const webrtc: PluginEmbodiedWebRtcCapability = {
    isAvailable: () => true,
    status: () => ({ ...currentState }),
    acceptOffer: async (params): Promise<MobileWebRtcAnswerResult> => {
      currentState = {
        active: true,
        sessionId: params.sessionId,
        state: "connecting",
        facing: params.facing ?? "front",
        maxDimension: params.maxDimension ?? 1280,
        maxFps: params.maxFps ?? 30,
        audioReceive: params.audioReceive ?? true,
        audioSend: params.audioSend ?? true,
        videoCodec: "H264",
        audioCodec: "opus",
        dataChannelOpen: false,
        videoFramesSent: 0,
        audioFramesSent: 0,
        audioFramesReceived: 0,
        updatedAtMs: Date.now(),
      };
      return {
        sessionId: params.sessionId,
        sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
        candidates: [
          {
            candidate: "candidate:1 1 UDP 2122252543 192.168.1.50 51000 typ host",
            sdpMid: "0",
            sdpMLineIndex: 0,
          },
        ],
        facing: currentState.facing,
        maxDimension: currentState.maxDimension,
        maxFps: currentState.maxFps,
        audioReceive: currentState.audioReceive,
        audioSend: currentState.audioSend,
        videoCodec: "H264",
        audioCodec: "opus",
      };
    },
    addIceCandidate: async (params) => {
      addedCandidates.push({ sessionId: params.sessionId, candidate: params.candidate });
      return { accepted: true };
    },
    reconfigure: async (params) => {
      reconfigures.push(params as unknown as Record<string, unknown>);
      currentState = {
        ...currentState,
        ...(params.facing !== undefined ? { facing: params.facing } : {}),
        ...(params.maxDimension !== undefined ? { maxDimension: params.maxDimension } : {}),
        ...(params.maxFps !== undefined ? { maxFps: params.maxFps } : {}),
        ...(params.audioReceive !== undefined ? { audioReceive: params.audioReceive } : {}),
        ...(params.audioSend !== undefined ? { audioSend: params.audioSend } : {}),
        updatedAtMs: Date.now(),
      };
      return { ...currentState };
    },
    close: async (params) => {
      closeCalls.push(params ?? {});
      currentState = {
        ...currentState,
        active: false,
        sessionId: null,
        state: "closed",
        dataChannelOpen: false,
        updatedAtMs: Date.now(),
      };
      if (pendingResolver) {
        const resolve = pendingResolver;
        pendingResolver = null;
        resolve(null);
      }
      return { ...currentState };
    },
    sendTelemetry: (_sessionId, payloadJson) => {
      sentTelemetry.push(payloadJson);
      return true;
    },
    nextEvent: async (_sessionId, timeoutMs = 5_000) => {
      if (eventQueue.length > 0) {
        return eventQueue.shift()!;
      }
      return new Promise<NativeEmbodiedWebRtcEvent | null>((resolve) => {
        const timer = setTimeout(() => {
          if (pendingResolver === wrapped) {
            pendingResolver = null;
          }
          resolve(null);
        }, Math.min(timeoutMs, 200));
        const wrapped = (ev: NativeEmbodiedWebRtcEvent | null) => {
          clearTimeout(timer);
          resolve(ev);
        };
        pendingResolver = wrapped;
      });
    },
  };

  return {
    webrtc,
    addedCandidates,
    reconfigures,
    closeCalls,
    sentTelemetry,
    pushNativeEvent,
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
          lightBrightness = brightness ?? 0;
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

function makeFakeMotion(): PluginMotionCapability {
  let headingDeg = 42.5;
  return {
    availability: () => "available",
    latestSample: () => ({
      headingDeg,
      deltaDeg: 0,
      pitchDeg: 1.2,
      rollDeg: -0.5,
      monotonicMs: 12345,
      seq: 7,
    }),
    resetHeading: (deg = 0) => {
      headingDeg = deg;
      return {
        headingDeg,
        deltaDeg: 0,
        pitchDeg: 1.2,
        rollDeg: -0.5,
        monotonicMs: 12350,
        seq: 8,
      };
    },
    subscribeHeading: async () => ({
      sessionId: "imu-1",
      close: () => {},
    }),
  };
}

test("protocol validators accept WebRTC signaling + teleop datagrams and reject removed MJPEG methods", () => {
  assert.equal(isMobileEmbodiedMethod("mobile.webrtc.offer"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.webrtc.ice"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.webrtc.reconfigure"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.webrtc.close"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.camera.capture"), true);
  assert.equal(isMobileEmbodiedMethod("mobile.camera.stream.start"), false);
  assert.equal(isMobileEmbodiedMethod("mobile.camera.stream.stop"), false);

  const offer = validateMobileEmbodiedCall("mobile.webrtc.offer", {
    sessionId: "wb-sess-1",
    sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
  });
  assert.equal(offer.params.facing, "front");
  assert.equal(offer.params.maxDimension, 1280);
  assert.equal(offer.params.maxFps, 30);
  assert.equal(offer.params.audioReceive, true);
  assert.equal(offer.params.audioSend, true);

  const reconf = validateMobileEmbodiedCall("mobile.webrtc.reconfigure", {
    sessionId: "wb-sess-1",
    facing: "back",
    maxDimension: 640,
    maxFps: 60,
    audioSend: false,
    requestKeyframe: true,
  });
  assert.equal(reconf.params.maxFps, 60);
  assert.equal(reconf.params.audioSend, false);

  assert.throws(
    () =>
      validateMobileEmbodiedCall("mobile.webrtc.offer", {
        sessionId: "wb-sess-1",
        sdp: "v=0\r\n",
        maxFps: 120,
      }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_INVALID_PARAMS",
  );
  assert.throws(
    () => validateMobileEmbodiedCall("mobile.camera.stream.start", {}),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_UNKNOWN_METHOD",
  );

  assert.deepEqual(validateTeleopDatagram({ type: "servo.drive", seq: 3, speed: 50, turn: -20, ttlMs: 400 }), {
    type: "servo.drive",
    seq: 3,
    speed: 50,
    turn: -20,
    ttlMs: 400,
  });
  assert.deepEqual(validateTeleopDatagram({ type: "body.stop", seq: 4 }), {
    type: "body.stop",
    seq: 4,
  });
  assert.equal(validateTeleopDatagram({ type: "servo.drive", seq: -1, speed: 10, turn: 0 }), null);
  assert.equal(validateTeleopDatagram({ type: "servo.drive", seq: 1, speed: 200, turn: 0 }), null);
});

test("EmbodiedBridgeController enforces modeActive gate and keeps single-frame capture working", async () => {
  const scope = createEffectScope("embodied-gate-test");
  const { vision } = makeFakeVision();
  const { webrtc } = makeFakeWebRtc();
  const { body } = makeFakeBody();
  const motion = makeFakeMotion();

  const controller = new EmbodiedBridgeController({
    scope,
    vision,
    webrtc,
    body,
    motion,
    onStateChanged: () => {},
  });

  // Status and stop/close remain readable when mode is off.
  const status = (await controller.handleRequest("mobile.embodied.status", {})) as any;
  assert.equal(status.modeActive, false);
  assert.equal(status.webrtc.state, "idle");

  await assert.rejects(
    () =>
      controller.handleRequest("mobile.webrtc.offer", {
        sessionId: "s-1",
        sdp: "v=0\r\n",
      }),
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_EMBODIED_MODE_INACTIVE",
  );

  await controller.setModeActive(true);
  const snap = (await controller.handleRequest("mobile.camera.capture", {
    facing: "front",
    maxDimension: 640,
  })) as any;
  assert.equal(snap.width, 640);
  assert.equal(snap.faces.length, 1);
  assert.ok(typeof snap.jpegBase64 === "string" && snap.jpegBase64.length > 0);

  await scope.dispose();
});

test("EmbodiedBridgeController drives full WebRTC lifecycle, ICE, reconfigure, unordered DataChannel teleop, telemetry, and teardown", async () => {
  const scope = createEffectScope("embodied-webrtc-test");
  const { vision } = makeFakeVision();
  const fakeRtc = makeFakeWebRtc();
  const fakeBody = makeFakeBody();
  const motion = makeFakeMotion();

  const iceEvents: MobileWebRtcIceEvent[] = [];
  const stateEvents: MobileWebRtcStateEvent[] = [];
  const changedEvents: MobileEmbodiedChangedEvent[] = [];

  const controller = new EmbodiedBridgeController({
    scope,
    vision,
    webrtc: fakeRtc.webrtc,
    body: fakeBody.body,
    motion,
    onWebRtcIceEvent: (ev) => {
      iceEvents.push(ev);
    },
    onWebRtcStateEvent: (ev) => {
      stateEvents.push(ev);
    },
    onStateChanged: (_ui, ev) => {
      changedEvents.push(ev);
    },
  });

  await controller.setModeActive(true);

  const answer = (await controller.handleRequest("mobile.webrtc.offer", {
    sessionId: "sess-42",
    sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
  })) as MobileWebRtcAnswerResult;

  assert.equal(answer.sessionId, "sess-42");
  assert.equal(answer.videoCodec, "H264");
  assert.equal(answer.audioCodec, "opus");
  assert.equal(answer.candidates.length, 1);

  const iceRes = (await controller.handleRequest("mobile.webrtc.ice", {
    sessionId: "sess-42",
    candidate: "candidate:2 1 UDP 2122252543 192.168.1.99 54000 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  })) as { accepted: boolean };
  assert.equal(iceRes.accepted, true);
  assert.equal(fakeRtc.addedCandidates.length, 1);

  // Push native ICE and connected + DataChannel open events.
  fakeRtc.pushNativeEvent({
    kind: "ice",
    sessionId: "sess-42",
    candidate: "candidate:3 1 UDP 2122252543 192.168.1.50 51001 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  });
  fakeRtc.pushNativeEvent({
    kind: "state",
    sessionId: "sess-42",
    state: "connected",
    dataChannelOpen: true,
    updatedAtMs: Date.now(),
  });

  // Push DataChannel teleop datagrams: seq=10, then stale out-of-order seq=9 (must be dropped!), then seq=11.
  fakeRtc.pushNativeEvent({
    kind: "teleop",
    sessionId: "sess-42",
    payloadJson: JSON.stringify({ type: "servo.drive", seq: 10, speed: 65, turn: 15, ttlMs: 500 }),
  });
  fakeRtc.pushNativeEvent({
    kind: "teleop",
    sessionId: "sess-42",
    payloadJson: JSON.stringify({ type: "servo.drive", seq: 9, speed: -99, turn: -99, ttlMs: 500 }),
  });
  fakeRtc.pushNativeEvent({
    kind: "teleop",
    sessionId: "sess-42",
    payloadJson: JSON.stringify({ type: "servo.drive", seq: 11, speed: 40, turn: -10, ttlMs: 500 }),
  });

  // Give event pump + 10Hz telemetry ticker a brief tick.
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(iceEvents.length, 1);
  assert.ok(stateEvents.some((e) => e.state === "connected" && e.dataChannelOpen));
  assert.deepEqual(fakeBody.driveVectors, [
    { speed: 65, turn: 15 },
    { speed: 40, turn: -10 },
  ]);
  assert.ok(fakeRtc.sentTelemetry.length >= 1, "expected 10Hz telemetry sent over DataChannel");
  const parsedTel = JSON.parse(fakeRtc.sentTelemetry[0]!);
  assert.equal(parsedTel.type, "telemetry");
  assert.equal(parsedTel.headingDeg, 42.5);

  // Hot reconfigure without tearing down PeerConnection.
  const reconfigured = (await controller.handleRequest("mobile.webrtc.reconfigure", {
    sessionId: "sess-42",
    facing: "back",
    maxDimension: 640,
    maxFps: 60,
    audioSend: false,
    requestKeyframe: true,
  })) as MobileWebRtcState;
  assert.equal(reconfigured.facing, "back");
  assert.equal(reconfigured.maxFps, 60);
  assert.equal(reconfigured.audioSend, false);
  assert.equal(fakeRtc.reconfigures.length, 1);

  // Backgrounding immediately tears down WebRTC + stops servo motors.
  await controller.onForegroundChange(false);
  assert.ok(fakeRtc.closeCalls.some((c) => c.reason === "app_backgrounded"));
  assert.ok(fakeBody.getServoStops() >= 1);
  assert.ok(fakeBody.getServoReleases() >= 1);
  assert.equal(controller.getUiSnapshot().streaming, false);
  assert.ok(changedEvents.some((e) => e.reason === "app_backgrounded"));

  // Re-foreground and verify emergency stop closes active WebRTC + issues hard stop.
  await controller.onForegroundChange(true);
  await controller.handleRequest("mobile.webrtc.offer", {
    sessionId: "sess-43",
    sdp: "v=0\r\n",
  });
  const stopRes = await controller.emergencyStop("user_emergency_stop");
  assert.equal(stopRes.stopped, true);
  assert.ok(fakeRtc.closeCalls.some((c) => c.reason === "user_emergency_stop"));
  assert.ok(fakeBody.pulses.some((p) => p.action === "stop"));

  await scope.dispose();
});

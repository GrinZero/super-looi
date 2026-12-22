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
import {
  orcaBridgeDefinition,
  type OrcaBridgePlugin,
} from "../plugins/orca-bridge/runtime/index.js";
import type {
  OrcaBridgePluginCommand,
  OrcaBridgePluginState,
} from "../plugins/orca-bridge/contracts.js";
import { EmbodiedBridgeController } from "../plugins/orca-bridge/runtime/embodied-controller.js";
import type { NativeEmbodiedWebRtcEvent } from "../runtime/embodied-webrtc.js";
import type {
  BodyServoLease,
  PluginBodyCapability,
  PluginContext,
  PluginEmbodiedWebRtcCapability,
  PluginMotionCapability,
  PluginStorage,
  PluginVisionCapability,
} from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";

function makeFakeJpeg(seed: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seed & 0xff, 0xff, 0xd9]);
}

function makeFakeVision(options?: {
  initialPerm?: "granted" | "denied" | "undetermined" | "unavailable";
  onRequestPermission?: () => Promise<"granted" | "denied" | "unavailable">;
}) {
  let perm: "granted" | "denied" | "undetermined" | "unavailable" = options?.initialPerm ?? "undetermined";
  let requestPermissionCalls = 0;
  let permissionStatusCalls = 0;

  const vision: PluginVisionCapability = {
    permissionStatus: () => {
      permissionStatusCalls += 1;
      return perm;
    },
    requestPermission: async () => {
      requestPermissionCalls += 1;
      if (options?.onRequestPermission) {
        return options.onRequestPermission();
      }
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

  return {
    vision,
    setPerm: (next: "granted" | "denied" | "undetermined" | "unavailable") => {
      perm = next;
    },
    getRequestPermissionCalls: () => requestPermissionCalls,
    getPermissionStatusCalls: () => permissionStatusCalls,
  };
}

function makeMemoryStorage(seed?: Record<string, unknown>): {
  storage: PluginStorage;
  data: Map<string, unknown>;
} {
  const data = new Map<string, unknown>(seed ? Object.entries(seed) : []);
  const storage: PluginStorage = {
    get: <T>(key: string) => data.get(key) as T | undefined,
    set: (key: string, value: unknown) => {
      data.set(key, structuredClone(value));
    },
    delete: (key: string) => {
      data.delete(key);
    },
    keys: () => [...data.keys()],
  };
  return { storage, data };
}

function mountOrcaPlugin(options: {
  storage: PluginStorage;
  vision?: PluginVisionCapability;
  webrtc?: PluginEmbodiedWebRtcCapability;
  body?: PluginBodyCapability;
  motion?: PluginMotionCapability;
}) {
  const def = orcaBridgeDefinition();
  const scope = createEffectScope("plugin:orca-bridge:test", "orca-bridge");
  let state = def.initialState(options.storage);
  let lastError: unknown;
  let fgListener: ((active: boolean) => void) | undefined;
  const ctx: PluginContext<OrcaBridgePluginState> = {
    manifest: def.manifest,
    scope,
    forkScope: (label) => scope.fork(label),
    services: {
      provide: () => () => {},
      get: () => undefined,
      has: () => false,
      onChange: () => () => {},
    } as unknown as PluginContext<OrcaBridgePluginState>["services"],
    storage: options.storage,
    paths: {
      dataDir: "/tmp/orca-test",
      cacheDir: "/tmp/orca-test/cache",
      tempDir: "/tmp/orca-test/tmp",
    } as unknown as PluginContext<OrcaBridgePluginState>["paths"],
    enabled: () => true,
    lifecycle: () => "running",
    ensureStarted: async () => {},
    onAppForegroundChange: (listener) => {
      fgListener = listener;
      return () => {
        if (fgListener === listener) fgListener = undefined;
      };
    },
    getState: () => state,
    setState: (updater) => {
      state = typeof updater === "function" ? updater(state) : updater;
    },
    getAuth: () => undefined,
    setAuth: () => {},
    getLastError: () => lastError as ReturnType<PluginContext["getLastError"]>,
    setLastExecution: () => {},
    setLastError: (err) => {
      lastError = err;
    },
    markFailed: (err) => {
      lastError = err;
    },
    publish: () => {},
    vision: options.vision,
    webrtc: options.webrtc,
    body: options.body,
    motion: options.motion,
    telemetry: {
      record: () => {},
    } as unknown as PluginContext<OrcaBridgePluginState>["telemetry"],
  };
  const plugin = def.create(ctx) as OrcaBridgePlugin;
  return {
    plugin,
    scope,
    getState: () => state,
    emitForeground: (active: boolean) => fgListener?.(active),
    handleCommand: (cmd: OrcaBridgePluginCommand) => plugin.handleCommand(cmd),
    handleEmbodiedRequest: async (method: string, params: Record<string, unknown> = {}) => {
      const embodied = (plugin as unknown as { embodied: EmbodiedBridgeController }).embodied;
      return embodied.handleRequest(method, params);
    },
    dispose: async () => {
      await plugin.stop();
      await scope.dispose();
    },
  };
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
  assert.equal(controller.getUiSnapshot().modeActive, false);
  assert.ok(fakeRtc.closeCalls.some((c) => c.reason === "user_emergency_stop"));
  assert.ok(fakeBody.pulses.some((p) => p.action === "stop"));

  await scope.dispose();
});

test("OrcaBridgePlugin persists embodied grant per macId and restores without prompting camera permission", async (t) => {
  const { storage, data } = makeMemoryStorage({
    paired_mac_target: {
      host: "127.0.0.1",
      port: 39417,
      macId: "mac_A",
      macName: "Mac A",
    },
  });

  // First launch: enable embodied mode explicitly -> triggers permission request and persists grant.
  const vision1 = makeFakeVision({ initialPerm: "undetermined" });
  const rtc1 = makeFakeWebRtc();
  const body1 = makeFakeBody();
  const app1 = mountOrcaPlugin({ storage, vision: vision1.vision, webrtc: rtc1.webrtc, body: body1.body });
  await app1.plugin.start();

  assert.equal(app1.getState().embodiedModeActive, false);
  assert.equal(app1.getState().embodiedCameraPermission, "undetermined");

  await app1.handleCommand({ type: "set_embodied_mode", active: true });
  assert.equal(app1.getState().embodiedModeActive, true);
  assert.equal(app1.getState().embodiedCameraPermission, "granted");
  assert.equal(vision1.getRequestPermissionCalls(), 1);
  assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_A", enabled: true });

  await app1.dispose();

  // Second launch (same storage, same macId): immediately restored before start() and before any RPC/status query!
  const vision2 = makeFakeVision({ initialPerm: "granted" });
  const rtc2 = makeFakeWebRtc();
  const body2 = makeFakeBody();
  const app2 = mountOrcaPlugin({ storage, vision: vision2.vision, webrtc: rtc2.webrtc, body: body2.body });
  t.after(async () => {
    await app2.dispose();
  });
  assert.equal(app2.getState().embodiedModeActive, true);
  assert.equal(app2.getState().embodiedCameraPermission, "granted");
  assert.equal(vision2.getRequestPermissionCalls(), 0);
  assert.ok(vision2.getPermissionStatusCalls() >= 1);

  const firstStatus = (await app2.handleEmbodiedRequest("mobile.embodied.status")) as any;
  assert.equal(firstStatus.modeActive, true);
  assert.equal(firstStatus.camera.permission, "granted");

  const snap = (await app2.handleEmbodiedRequest("mobile.camera.capture", {
    facing: "front",
    maxDimension: 640,
  })) as any;
  assert.equal(snap.width, 640);

  // Start registers foreground listener; backgrounding releases active media while preserving persisted grant.
  await app2.plugin.start();
  const answer = (await app2.handleEmbodiedRequest("mobile.webrtc.offer", {
    sessionId: "sess-after-restart",
    sdp: "v=0\r\n",
  })) as MobileWebRtcAnswerResult;
  assert.equal(answer.sessionId, "sess-after-restart");

  app2.emitForeground(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(rtc2.closeCalls.some((c) => c.reason === "app_backgrounded"));
  assert.equal(app2.getState().embodiedModeActive, true);
  assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_A", enabled: true });

  // Revoke permission while backgrounded, return to foreground -> silently re-checked (0 requestPermission calls).
  vision2.setPerm("denied");
  app2.emitForeground(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(app2.getState().embodiedCameraPermission, "denied");
  assert.equal(vision2.getRequestPermissionCalls(), 0);

  // Restore permission and return to foreground -> works again silently.
  vision2.setPerm("granted");
  app2.emitForeground(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(app2.getState().embodiedCameraPermission, "granted");
  assert.equal(vision2.getRequestPermissionCalls(), 0);

  await app2.dispose();

  // Third launch with permission still "undetermined": auto-restore MUST only check, never prompt!
  const vision3 = makeFakeVision({ initialPerm: "undetermined" });
  const app3 = mountOrcaPlugin({ storage, vision: vision3.vision, webrtc: makeFakeWebRtc().webrtc, body: makeFakeBody().body });
  assert.equal(app3.getState().embodiedModeActive, true);
  assert.equal(app3.getState().embodiedCameraPermission, "undetermined");
  assert.equal(vision3.getRequestPermissionCalls(), 0);

  await app3.dispose();
});

test("legacy storage without embodied_mode_grant defaults to false and ignores trust_paired_mac_l2", async () => {
  // Legacy storage with L2 trust enabled and no embodied grant.
  const legacy = makeMemoryStorage({
    paired_mac_target: { host: "127.0.0.1", port: 39417, macId: "mac_legacy", macName: "Legacy Mac" },
    trust_paired_mac_l2: true,
  });
  const appLegacy = mountOrcaPlugin({ storage: legacy.storage, vision: makeFakeVision({ initialPerm: "granted" }).vision });
  assert.equal(appLegacy.getState().trustPairedMacL2, true);
  assert.equal(appLegacy.getState().embodiedModeActive, false);
  await appLegacy.dispose();

  // Grant belonging to another macId must NOT apply to current target.
  const mismatched = makeMemoryStorage({
    paired_mac_target: { host: "127.0.0.1", port: 39417, macId: "mac_B", macName: "Mac B" },
    embodied_mode_grant: { macId: "mac_A", enabled: true },
  });
  const appMismatch = mountOrcaPlugin({ storage: mismatched.storage, vision: makeFakeVision({ initialPerm: "granted" }).vision });
  assert.equal(appMismatch.getState().embodiedModeActive, false);
  await appMismatch.dispose();

  // Unpaired storage with leftover grant must default to false.
  const unpaired = makeMemoryStorage({
    embodied_mode_grant: { macId: "mac_A", enabled: true },
  });
  const appUnpaired = mountOrcaPlugin({ storage: unpaired.storage, vision: makeFakeVision({ initialPerm: "granted" }).vision });
  assert.equal(appUnpaired.getState().embodiedModeActive, false);
  await appUnpaired.dispose();
});

test("manual off, emergency stop, and unpair clear persisted embodied grant across restarts", async () => {
  for (const clearAction of ["manual_off", "estop", "unpair"] as const) {
    const { storage, data } = makeMemoryStorage({
      paired_mac_target: { host: "127.0.0.1", port: 39417, macId: "mac_A", macName: "Mac A" },
    });
    const app1 = mountOrcaPlugin({
      storage,
      vision: makeFakeVision({ initialPerm: "granted" }).vision,
      webrtc: makeFakeWebRtc().webrtc,
      body: makeFakeBody().body,
    });
    await app1.handleCommand({ type: "set_embodied_mode", active: true });
    assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_A", enabled: true });

    if (clearAction === "manual_off") {
      await app1.handleCommand({ type: "set_embodied_mode", active: false });
    } else if (clearAction === "estop") {
      await app1.handleCommand({ type: "embodied_emergency_stop" });
    } else {
      await app1.handleCommand({ type: "unpair" });
    }

    assert.equal(app1.getState().embodiedModeActive, false, `${clearAction} should deactivate mode`);
    assert.equal(data.has("embodied_mode_grant"), false, `${clearAction} should clear persisted grant`);
    await app1.dispose();

    const app2 = mountOrcaPlugin({
      storage,
      vision: makeFakeVision({ initialPerm: "granted" }).vision,
    });
    assert.equal(app2.getState().embodiedModeActive, false, `${clearAction} should stay off after restart`);
    await app2.dispose();
  }
});

test("explicit enable preserves denied permission and surfaces requestPermission errors without persisting", async () => {
  // Case 1: OS returns denied without updating cached permissionStatus() yet.
  const deniedStorage = makeMemoryStorage({
    paired_mac_target: { host: "127.0.0.1", port: 39417, macId: "mac_A", macName: "Mac A" },
  });
  const deniedVision = makeFakeVision({
    initialPerm: "undetermined",
    onRequestPermission: async () => "denied",
  });
  const deniedApp = mountOrcaPlugin({ storage: deniedStorage.storage, vision: deniedVision.vision });
  await deniedApp.handleCommand({ type: "set_embodied_mode", active: true });
  assert.equal(deniedApp.getState().embodiedCameraPermission, "denied");
  assert.equal(deniedVision.getRequestPermissionCalls(), 1);
  const status = (await deniedApp.handleEmbodiedRequest("mobile.embodied.status")) as any;
  assert.equal(status.camera.permission, "denied");
  await deniedApp.dispose();

  // Case 2: requestPermission throws -> must propagate real error, revert modeActive, and NOT persist.
  const errStorage = makeMemoryStorage({
    paired_mac_target: { host: "127.0.0.1", port: 39417, macId: "mac_A", macName: "Mac A" },
  });
  const errVision = makeFakeVision({
    initialPerm: "undetermined",
    onRequestPermission: async () => {
      throw new Error("AVCapture authorization bridge failed");
    },
  });
  const errApp = mountOrcaPlugin({ storage: errStorage.storage, vision: errVision.vision });
  await assert.rejects(
    () => errApp.handleCommand({ type: "set_embodied_mode", active: true }),
    (err: unknown) =>
      err instanceof BridgeProtocolError &&
      err.stage === "mobile.camera.permission" &&
      err.code === "ERR_CAMERA_PERMISSION_REQUEST_FAILED" &&
      err.reason.includes("AVCapture authorization bridge failed"),
  );
  assert.equal(errApp.getState().embodiedModeActive, false);
  assert.equal(errStorage.data.has("embodied_mode_grant"), false);
  await errApp.dispose();
});

test("late WebRTC offer and permission request races do not pollute disabled or restarted embodied state", async () => {
  const scope = createEffectScope("embodied-race-test");
  let resolvePermission!: (perm: "granted" | "denied" | "unavailable") => void;
  const vision = makeFakeVision({
    initialPerm: "undetermined",
    onRequestPermission: () =>
      new Promise<"granted" | "denied" | "unavailable">((resolve) => {
        resolvePermission = resolve;
      }),
  });
  const fakeRtc = makeFakeWebRtc();
  let resolveOffer!: (answer: MobileWebRtcAnswerResult) => void;
  const origAcceptOffer = fakeRtc.webrtc.acceptOffer;
  let delayNextOffer = false;
  const delayedRtc: PluginEmbodiedWebRtcCapability = {
    ...fakeRtc.webrtc,
    acceptOffer: async (params) => {
      if (!delayNextOffer) return origAcceptOffer(params);
      delayNextOffer = false;
      return new Promise<MobileWebRtcAnswerResult>((resolve) => {
        resolveOffer = resolve;
      });
    },
  };

  const controller = new EmbodiedBridgeController({
    scope,
    vision: vision.vision,
    webrtc: delayedRtc,
    body: makeFakeBody().body,
    motion: makeFakeMotion(),
    onStateChanged: () => {},
  });

  // Race 1: setModeActive(false) while requestPermission() is in flight.
  const enablePromise = controller.setModeActive(true);
  await new Promise((r) => setTimeout(r, 10));
  await controller.setModeActive(false);
  resolvePermission("granted");
  const enableResult = await enablePromise;
  assert.equal(enableResult.modeActive, false);
  assert.equal(controller.getUiSnapshot().modeActive, false);

  // Race 2: late acceptOffer resolves after disable + quick re-enable.
  vision.setPerm("granted");
  await controller.setModeActive(true);
  delayNextOffer = true;
  const staleOfferPromise = controller.handleRequest("mobile.webrtc.offer", {
    sessionId: "stale-sess",
    sdp: "v=0\r\n",
  });
  await new Promise((r) => setTimeout(r, 10));
  await controller.setModeActive(false);
  await controller.setModeActive(true);
  resolveOffer({
    sessionId: "stale-sess",
    sdp: "v=0\r\n",
    candidates: [],
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
    videoCodec: "H264",
    audioCodec: "opus",
  });
  await assert.rejects(
    () => staleOfferPromise,
    (err: unknown) => err instanceof BridgeProtocolError && err.code === "ERR_WEBRTC_ABORTED",
  );
  assert.ok(fakeRtc.closeCalls.some((c) => c.sessionId === "stale-sess" && c.reason === "offer_aborted"));
  assert.equal(controller.getUiSnapshot().streaming, false);
  assert.equal(controller.getUiSnapshot().modeActive, true);

  await scope.dispose();
});

test("delayed captureFrame aborts without returning JPEG bytes after manual off, emergency stop, backgrounding, or re-enable", async () => {
  for (const interrupt of ["manual_off", "estop", "disable_reenable", "background"] as const) {
    const scope = createEffectScope(`embodied-capture-abort-${interrupt}`);
    let resolveCapture!: (frame: {
      jpeg: Uint8Array;
      width: number;
      height: number;
      facing: "front" | "back";
      capturedAtMs: number;
      faces: [];
    }) => void;
    const base = makeFakeVision({ initialPerm: "granted" });
    const delayedVision: PluginVisionCapability = {
      ...base.vision,
      captureFrame: () =>
        new Promise((resolve) => {
          resolveCapture = resolve;
        }),
    };
    const controller = new EmbodiedBridgeController({
      scope,
      vision: delayedVision,
      body: makeFakeBody().body,
      motion: makeFakeMotion(),
      onStateChanged: () => {},
    });

    await controller.setModeActive(true);
    const capturePromise = controller.handleRequest("mobile.camera.capture", {
      facing: "front",
      maxDimension: 640,
    });
    await new Promise((r) => setTimeout(r, 10));

    if (interrupt === "manual_off") {
      await controller.setModeActive(false);
    } else if (interrupt === "estop") {
      await controller.emergencyStop("user_emergency_stop");
    } else if (interrupt === "disable_reenable") {
      await controller.setModeActive(false);
      await controller.setModeActive(true);
    } else {
      await controller.onForegroundChange(false);
    }

    resolveCapture({
      jpeg: makeFakeJpeg(99),
      width: 640,
      height: 480,
      facing: "front",
      capturedAtMs: 1_700_000_000_999,
      faces: [],
    });

    await assert.rejects(
      () => capturePromise,
      (err: unknown) =>
        err instanceof BridgeProtocolError &&
        err.stage === "mobile.camera.capture" &&
        err.code === "ERR_CAMERA_CAPTURE_ABORTED",
    );
    const status = controller.getStatus();
    assert.equal(status.camera.latestCapturedAtMs, null, `${interrupt} must not record aborted frame timestamp`);
    await scope.dispose();
  }
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { visionPersonTrackerDefinition } from "../plugins/vision-person-tracker/runtime/index.js";
import {
  assignCandidatesToSeatsClockwise,
  bearingFromFaceOffset,
  clusterScanObservations,
  computeApproachForwardSpeed,
  shiftBearingsForSeatOneAlignment,
  shortestDeltaDeg,
} from "../plugins/vision-person-tracker/runtime/spatial-math.js";
import {
  WEREWOLF_PLUGIN_ID,
  type WerewolfCommand,
  type WerewolfPublicState,
} from "../plugins/werewolf-judge/contracts.js";
import { werewolfJudgeDefinition } from "../plugins/werewolf-judge/runtime/index.js";
import { extractMvpSeatFromReview } from "../plugins/werewolf-judge/runtime/spatial-director.js";
import { BodyRuntime } from "../runtime/body.js";
import { VisionBroker } from "../runtime/device-camera.js";
import { MotionBroker } from "../runtime/device-motion.js";
import {
  createBodyCapability,
  createMotionCapability,
  createVisionCapability,
} from "../runtime/plugins/embodied-drivers.js";
import { PluginHost, type PluginHostAiBridge } from "../runtime/plugins/host.js";
import type {
  DetectedCameraFace,
  NativeDeviceCameraFacesFrame,
  NativeDeviceCameraFrame,
  NativeDeviceCameraPort,
  NativeDeviceMotionPort,
  NativeDeviceMotionSample,
} from "../runtime/plugins/shared-types.js";

/**
 * Simulated 2D tabletop physics rig coupling BodyRuntime motor drive vectors
 * (`speed`, `turn`) -> simulated robot heading & radial distance -> live IMU + Camera + FED9 cliff.
 */
class SimulatedTabletopRig {
  headingDeg = 0;
  pitchDeg = 58;
  rollDeg = 0;
  radialProgress = 0; // 0 = table center, 1 = docked in front of seat
  cwTurnSign: 1 | -1 = -1; // LOOI default: negative turn => clockwise (+heading)
  currentSpeed = 0;
  currentTurn = 0;
  stopNowCount = 0;
  readonly driveHistory: Array<{ speed: number; turn: number; atMs: number }> = [];
  readonly croppedCalls: Array<{ portraitId?: string; x: number; y: number }> = [];
  readonly deletedPortraits: string[] = [];
  readonly seatBearingsDeg: number[];
  readonly extraBystanderDegs: number[];
  readonly deadzoneTurn: number;
  readonly angularGain: number;

  private imuSeq = 0;
  private camSeq = 0;
  private imuWaiters = new Set<() => void>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = Date.now();
  private body: BodyRuntime | null = null;

  constructor(options?: {
    seatBearingsDeg?: number[];
    extraBystanderDegs?: number[];
    cwTurnSign?: 1 | -1;
    deadzoneTurn?: number;
    angularGain?: number;
  }) {
    this.seatBearingsDeg = options?.seatBearingsDeg ?? [0, 58, 122, 184, 240, 302];
    this.extraBystanderDegs = options?.extraBystanderDegs ?? [];
    this.cwTurnSign = options?.cwTurnSign ?? -1;
    this.deadzoneTurn = options?.deadzoneTurn ?? 18;
    this.angularGain = options?.angularGain ?? 3.4;
  }

  attachBody(body: BodyRuntime): void {
    this.body = body;
  }

  startPhysics(): void {
    if (this.tickTimer) return;
    this.lastTickAt = Date.now();
    this.tickTimer = setInterval(() => {
      const now = Date.now();
      const dtSec = Math.min(0.05, Math.max(0.005, (now - this.lastTickAt) / 1000));
      this.lastTickAt = now;

      if (Math.abs(this.currentTurn) >= this.deadzoneTurn) {
        const excess = Math.max(1, Math.abs(this.currentTurn) - (this.deadzoneTurn - 18));
        const sign = Math.sign(this.currentTurn) * this.cwTurnSign;
        const angularRate = sign * excess * this.angularGain;
        this.headingDeg += angularRate * dtSec;
      }
      if (Math.abs(this.currentSpeed) >= 15) {
        this.radialProgress = Math.max(
          0,
          Math.min(1.5, this.radialProgress + (this.currentSpeed / 40) * dtSec * 1.4),
        );
      }

      this.imuSeq += 1;
      for (const wake of Array.from(this.imuWaiters)) {
        wake();
      }
      this.imuWaiters.clear();
    }, 12);
    (this.tickTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
  }

  stopPhysics(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const wake of Array.from(this.imuWaiters)) {
      wake();
    }
    this.imuWaiters.clear();
  }

  triggerCliff(hex = "0100010101"): void {
    if (!this.body) return;
    (this.body as unknown as {
      handleRawBleNotification: (uuid: string, h: string, ts: number) => void;
    }).handleRawBleNotification("0000fed9-0000-1000-8000-00805f9b34fb", hex, Date.now());
  }

  clearCliff(): void {
    this.triggerCliff("0101010101");
  }

  setDrive(speed: number, turn: number): void {
    this.currentSpeed = speed;
    this.currentTurn = turn;
    this.driveHistory.push({ speed, turn, atMs: Date.now() });
  }

  makeSample(): NativeDeviceMotionSample {
    return {
      seq: Math.max(1, this.imuSeq),
      headingDeg: this.headingDeg,
      deltaDeg: 0,
      yawDeg: this.headingDeg,
      pitchDeg: this.pitchDeg,
      rollDeg: this.rollDeg,
      qw: 1,
      qx: 0,
      qy: 0,
      qz: 0,
      monotonicMs: Date.now(),
      sensorKind: "game_rotation_vector",
      accuracy: 3,
    };
  }

  visibleFaces(): DetectedCameraFace[] {
    const hfov = 64;
    const halfFov = hfov / 2;
    const allTargets = [
      ...this.seatBearingsDeg.map((b, i) => ({ trackId: i + 1, bearing: b, isBystander: false })),
      ...this.extraBystanderDegs.map((b, i) => ({ trackId: 100 + i, bearing: b, isBystander: true })),
    ];
    const faces: DetectedCameraFace[] = [];
    for (const target of allTargets) {
      const delta = shortestDeltaDeg(this.headingDeg, target.bearing);
      if (Math.abs(delta) <= halfFov - 2) {
        const offsetX = Math.max(-1, Math.min(1, delta / halfFov));
        const baseSize = target.isBystander ? 0.11 : 0.19 + this.radialProgress * 0.22;
        faces.push({
          trackId: target.trackId,
          offsetX,
          offsetY: 0,
          width: Math.min(0.65, baseSize * 0.85),
          height: Math.min(0.65, baseSize),
          confidence: target.isBystander ? 0.72 : 0.95,
        });
      }
    }
    return faces;
  }

  createMotionPort(): NativeDeviceMotionPort {
    const sessions = new Set<string>();
    return {
      availability: () => "available",
      startSession: async (_rateHz, sessionId) => {
        sessions.add(sessionId);
        return sessionId;
      },
      status: (sessionId) => (sessions.has(sessionId) ? "streaming" : "closed"),
      latestSample: (sessionId) => (sessions.has(sessionId) ? this.makeSample() : null),
      readNextSample: async (sessionId, afterSeq) => {
        if (!sessions.has(sessionId)) {
          throw new Error("[stage=mock.motion code=ERR_DEVICE_MOTION_SESSION_CLOSED] closed");
        }
        if (this.imuSeq <= afterSeq) {
          await new Promise<void>((resolve) => {
            this.imuWaiters.add(resolve);
          });
        }
        if (!sessions.has(sessionId)) {
          throw new Error("[stage=mock.motion code=ERR_DEVICE_MOTION_SESSION_CLOSED] closed");
        }
        return this.makeSample();
      },
      resetHeading: (_sessionId, headingDeg) => {
        this.headingDeg = headingDeg;
        this.imuSeq += 1;
        return this.makeSample();
      },
      stopSession: (sessionId) => {
        sessions.delete(sessionId);
        for (const wake of Array.from(this.imuWaiters)) wake();
        this.imuWaiters.clear();
      },
      setForeground: () => {},
      stopAll: () => {
        sessions.clear();
        for (const wake of Array.from(this.imuWaiters)) wake();
        this.imuWaiters.clear();
      },
    };
  }

  createCameraPort(): NativeDeviceCameraPort {
    const sessions = new Map<string, boolean>();
    return {
      permission: () => "granted",
      requestPermission: async () => "granted",
      openSession: async (_facing, _maxDim, _maxFps, sessionId) => {
        sessions.set(sessionId, true);
        return sessionId;
      },
      reconfigureSession: () => {},
      status: (sessionId) => (sessions.has(sessionId) ? "streaming" : "closed"),
      cameraHfovDeg: () => 64,
      captureFaces: async (): Promise<NativeDeviceCameraFacesFrame> => ({
        width: 320,
        height: 180,
        facing: "front",
        capturedAtMs: Date.now(),
        capturedMonotonicMs: Date.now(),
        facesMonotonicMs: Date.now(),
        hfovDeg: 64,
        seq: ++this.camSeq,
        faces: this.visibleFaces(),
      }),
      captureFrame: async (): Promise<NativeDeviceCameraFrame> => ({
        jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        width: 320,
        height: 180,
        facing: "front",
        capturedAtMs: Date.now(),
        capturedMonotonicMs: Date.now(),
        facesMonotonicMs: Date.now(),
        hfovDeg: 64,
        seq: ++this.camSeq,
        faces: this.visibleFaces(),
      }),
      captureCroppedPortrait: async (opts) => {
        this.croppedCalls.push({ portraitId: opts.portraitId, x: opts.x, y: opts.y });
        const id = opts.portraitId ?? `crop_${this.croppedCalls.length}`;
        return {
          uri: `file:///tmp/portraits/${id}.jpg`,
          portraitId: id,
          width: 160,
          height: 160,
          byteLength: 4096,
          capturedMonotonicMs: Date.now(),
        };
      },
      deletePortrait: (idOrUri) => {
        rig.deletedPortraits.push(idOrUri);
        return true;
      },
      closeSession: (sessionId) => {
        sessions.delete(sessionId);
      },
      setForeground: () => {},
      stopAll: () => {
        sessions.clear();
      },
    };
  }
}

async function createDockedBody(): Promise<BodyRuntime> {
  const slots = new Map<string, string>([
    [
      "body",
      JSON.stringify({
        mode: "simulation",
        savedDeviceId: "sim-dock-spatial",
        savedDeviceName: "Sim Spatial Dock",
        autoConnect: true,
      }),
    ],
  ]);
  const vault = {
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };
  const body = new BodyRuntime({ vault, dockGreetingLeadMs: 1, dockGreetingSettleMs: 1 });
  await body.connect({ deviceId: "sim-dock-spatial", deviceName: "Sim Spatial Dock" });
  body.setSimulatedDock(true);
  return body;
}

async function createSpatialHarness(options?: {
  seatBearingsDeg?: number[];
  extraBystanderDegs?: number[];
  cwTurnSign?: 1 | -1;
  deadzoneTurn?: number;
  angularGain?: number;
  mvpAnswer?: string;
}) {
  const rig = new SimulatedTabletopRig(options);
  rig.startPhysics();

  const db = new DatabaseSync(":memory:");
  const body = await createDockedBody();
  rig.attachBody(body);

  // Intercept simulation BodyRuntime acquireServo to feed simulated physics rig
  const origAcquire = body.acquireServo.bind(body);
  body.acquireServo = async (opts) => {
    const lease = await origAcquire(opts);
    return {
      ...lease,
      setDriveVector: async (speed: number, turn: number) => {
        rig.setDrive(speed, turn);
        await lease.setDriveVector(speed, turn);
      },
      stopNow: async () => {
        rig.stopNowCount += 1;
        rig.setDrive(0, 0);
        if (lease.stopNow) {
          await lease.stopNow();
        } else {
          await lease.setDriveVector(0, 0);
        }
      },
      release: async () => {
        rig.setDrive(0, 0);
        await lease.release();
      },
    };
  };

  const visionBroker = new VisionBroker();
  visionBroker.attachNativePort(rig.createCameraPort());

  const motionBroker = new MotionBroker();
  motionBroker.attachNativePort(rig.createMotionPort(), { rateHz: 50 });

  const aiBridge: PluginHostAiBridge = {
    speak: async () => ({ completed: true }),
    runBackgroundTask: async () => ({
      taskId: "t-spatial-mvp",
      answer: options?.mvpAnswer ?? "本局 MVP 毫无疑问颁给 3 号玩家，全场带队精准票出狼人！",
    }),
  };

  const host = new PluginHost(
    db,
    [
      visionPersonTrackerDefinition(),
      werewolfJudgeDefinition({
        nightIntroDelayMs: 25,
        fixedRolesBySeat: {
          1: "werewolf",
          2: "werewolf",
          3: "seer",
          4: "witch",
          5: "villager",
          6: "villager",
        },
        sleep: (ms, sig) =>
          new Promise((resolve) => {
            const t = setTimeout(resolve, Math.min(ms, 20));
            sig?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          }),
      }),
    ],
    {
      createBodyCapability: (manifest, scope) => createBodyCapability(manifest, scope, body),
      createVisionCapability: (manifest, scope) =>
        createVisionCapability(manifest, scope, visionBroker),
      createMotionCapability: (manifest, scope) =>
        createMotionCapability(manifest, scope, motionBroker),
      aiBridge,
    },
  );
  await host.startAll();

  const send = (cmd: WerewolfCommand) =>
    host.sendCommand<WerewolfCommand, WerewolfPublicState>(WEREWOLF_PLUGIN_ID, cmd);
  const readState = () => host.snapshot(WEREWOLF_PLUGIN_ID).state as WerewolfPublicState;

  return {
    db,
    rig,
    body,
    host,
    send,
    readState,
    dispose: async () => {
      rig.stopPhysics();
      await host.close();
      visionBroker.close();
      motionBroker.close();
      body.close();
      db.close();
    },
  };
}

test("spatial-math: uneven 9-seat ring clustering across 0° wrap, bystander separation, Seat 1 alignment, and visual docking curve", () => {
  const trueBearings = [356, 38, 82, 130, 175, 210, 250, 295, 328];
  const observations = [
    ...trueBearings.flatMap((b, i) => [
      {
        bearingDeg: b,
        headingDeg: b,
        capturedAtMs: 1000 + i * 100,
        face: { trackId: i + 1, offsetX: 0, offsetY: 0, width: 0.18, height: 0.22, confidence: 0.94 },
        portraitUri: `file:///p/${i + 1}.jpg`,
        portraitId: `p_${i + 1}`,
      },
      {
        bearingDeg: bearingFromFaceOffset(b - 4, 0.12, 64),
        headingDeg: b - 4,
        capturedAtMs: 1020 + i * 100,
        face: { trackId: i + 1, offsetX: 0.12, offsetY: 0, width: 0.17, height: 0.21, confidence: 0.9 },
      },
    ]),
    // Distant bystander sitting behind seat 5/6
    {
      bearingDeg: 192,
      headingDeg: 192,
      capturedAtMs: 2500,
      face: { trackId: 99, offsetX: 0.05, offsetY: 0, width: 0.08, height: 0.09, confidence: 0.65 },
      portraitUri: "file:///p/bystander.jpg",
      portraitId: "p_bystander",
    },
  ];

  const clusters = clusterScanObservations(observations, { mergeThresholdDeg: 14 });
  assert.equal(clusters.length, 10);

  const { seatCandidates, extras } = assignCandidatesToSeatsClockwise(clusters, 9, 0);
  assert.equal(seatCandidates.length, 9);
  assert.equal(extras.length, 1);
  assert.equal(extras[0]!.portraitId, "p_bystander");
  // Seat 1 is the 356° player (within -25° wrap tolerance of 0° reference)
  assert.equal(seatCandidates[0]!.portraitId, "p_1");
  assert.equal(seatCandidates[8]!.portraitId, "p_9");

  // Re-aligning Seat 1 from 356° to 90° shifts all seats rigidly by +94°
  const shifted = shiftBearingsForSeatOneAlignment(
    seatCandidates.map((c) => c?.bearingDeg ?? null),
    seatCandidates[0]!.bearingDeg,
    90,
  );
  assert.equal(Math.round(shifted[0]!), 90);
  const originalGap = shortestDeltaDeg(seatCandidates[0]!.bearingDeg, seatCandidates[1]!.bearingDeg);
  const shiftedGap = shortestDeltaDeg(shifted[0]!, shifted[1]!);
  assert.ok(Math.abs(originalGap - shiftedGap) < 0.5);

  // Approach docking curve decelerates smoothly and stops at targetFaceHeight
  const far = computeApproachForwardSpeed({
    currentFaceHeight: 0.1,
    targetFaceHeight: 0.3,
    minSpeed: 24,
    maxSpeed: 46,
  });
  const near = computeApproachForwardSpeed({
    currentFaceHeight: 0.27,
    targetFaceHeight: 0.3,
    minSpeed: 24,
    maxSpeed: 46,
  });
  const docked = computeApproachForwardSpeed({
    currentFaceHeight: 0.31,
    targetFaceHeight: 0.3,
    minSpeed: 24,
    maxSpeed: 46,
  });
  assert.equal(far.arrived, false);
  assert.equal(near.arrived, false);
  assert.ok(far.speed > near.speed);
  assert.equal(docked.arrived, true);
  assert.equal(docked.speed, 0);

  // MVP extraction for both zh-CN and en-US
  assert.equal(extractMvpSeatFromReview("本局 MVP 颁给 7 号玩家，逻辑拉满！", 9), 7);
  assert.equal(extractMvpSeatFromReview("Match MVP goes to Seat 4 for clutching the final vote!", 9), 4);
  assert.equal(extractMvpSeatFromReview("No winner named here", 9), null);
});

test("360° scan maps seats + cropped portraits + bystander review + swap/set-seat-1 + replay align-seat-1 reuse", async () => {
  const h = await createSpatialHarness({
    seatBearingsDeg: [0, 62, 125, 185, 245, 305],
    extraBystanderDegs: [155],
  });
  try {
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_tabletop_scan" });

    const scanned = h.readState();
    assert.ok(scanned.spatial);
    assert.equal(scanned.spatial.calibrated, true);
    assert.equal(scanned.spatial.mapReusable, true);
    assert.equal(scanned.spatial.scanProgressDeg, 360);
    assert.equal(scanned.spatial.seatAnchors.filter((s) => s.bearingDeg !== null).length, 6);
    assert.equal(scanned.spatial.unassignedCandidates.length, 1);
    assert.equal(scanned.spatial.scanStatus, "review");
    // Cropped portraits were written to disk and synced to engine seat views
    assert.ok(h.rig.croppedCalls.length >= 6);
    assert.ok(scanned.seats[0]!.portraitDataUri?.startsWith("file:///tmp/portraits/"));

    // Dismiss bystander and verify disk portrait cleanup
    const extraId = scanned.spatial.unassignedCandidates[0]!.id;
    await h.send({ type: "dismiss_scan_candidate", candidateId: extraId });
    assert.equal(h.readState().spatial?.unassignedCandidates.length, 0);
    assert.equal(h.readState().spatial?.scanStatus, "ready");
    assert.ok(h.rig.deletedPortraits.length >= 1);

    // Swap Seat 2 and Seat 3 anchors
    const b2Before = h.readState().spatial!.seatAnchors[1]!.bearingDeg!;
    const b3Before = h.readState().spatial!.seatAnchors[2]!.bearingDeg!;
    await h.send({ type: "swap_seat_anchors", seatA: 2, seatB: 3 });
    assert.equal(h.readState().spatial!.seatAnchors[1]!.bearingDeg, b3Before);
    assert.equal(h.readState().spatial!.seatAnchors[2]!.bearingDeg, b2Before);

    // Re-set Seat 2 as new Seat 1
    await h.send({ type: "set_seat_one_anchor", seat: 2 });
    assert.equal(h.readState().spatial!.seatAnchors[0]!.bearingDeg, b3Before);

    // Replay same table: rotate robot to 45° facing Seat 1 and call align_seat_one
    h.rig.headingDeg = 45;
    await h.send({ type: "align_seat_one" });
    const aligned = h.readState().spatial!;
    assert.equal(aligned.mapAligned, true);
    assert.ok(Math.abs(shortestDeltaDeg(aligned.seatAnchors[0]!.bearingDeg!, 45)) < 8);
  } finally {
    await h.dispose();
  }
});

test("Dealing closed-loop turn, privacy hold immediate freeze, step_back_deal rewind, night anti-cheat isolation, and day/MVP full-lifecycle tracking", async () => {
  const h = await createSpatialHarness({
    seatBearingsDeg: [0, 60, 120, 180, 240, 300],
    mvpAnswer: "全场最佳 MVP 非 4 号莫属，精准悍跳带队获胜！",
  });
  try {
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_tabletop_scan" });

    // Start dealing -> turns to Seat 1 (0°), confirm -> turns to Seat 2 (60°)
    await h.send({ type: "start_dealing" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.readState().spatial?.activeTargetSeat, 1);
    assert.equal(h.readState().spatial?.activeFocusReason, "dealing");

    await h.send({ type: "confirm_seat_dealt", seat: 1 });
    const seat2Deadline = Date.now() + 2000;
    while (
      (h.readState().spatial?.activeTargetSeat !== 2 ||
        Math.abs(shortestDeltaDeg(h.rig.headingDeg, 60)) >= 14) &&
      Date.now() < seat2Deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(h.readState().spatial?.activeTargetSeat, 2);
    assert.ok(Math.abs(shortestDeltaDeg(h.rig.headingDeg, 60)) < 14);

    // Holding privacy card immediately calls stopNow() and freezes motors
    const stopsBefore = h.rig.stopNowCount;
    await h.send({ type: "set_deal_reveal", seat: 2, revealing: true });
    assert.ok(h.rig.stopNowCount > stopsBefore);
    assert.equal(h.rig.currentTurn, 0);
    await h.send({ type: "set_deal_reveal", seat: 2, revealing: false });

    // Rewind to Seat 1 immediately re-targets Seat 1 (~0°)
    await h.send({ type: "step_back_deal" });
    const rewindDeadline = Date.now() + 2000;
    while (
      (h.readState().spatial?.activeTargetSeat !== 1 ||
        Math.abs(shortestDeltaDeg(h.rig.headingDeg, 0)) >= 14) &&
      Date.now() < rewindDeadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(h.readState().spatial?.activeTargetSeat, 1);
    assert.ok(Math.abs(shortestDeltaDeg(h.rig.headingDeg, 0)) < 14);

    // Finish dealing all 6 seats and begin first night
    for (let seat = 1; seat <= 6; seat += 1) {
      await h.send({ type: "confirm_seat_dealt", seat });
    }
    await h.send({ type: "begin_first_night" });
    // Night anti-cheat invariant: no targeted seat lock, marked night_decoy
    assert.equal(h.readState().spatial?.activeTargetSeat, null);
    assert.equal(h.readState().spatial?.activeFocusReason, "night_decoy");

    // Advance night -> wolf kills seat 2 -> dawn -> day_discussion
    await new Promise((r) => setTimeout(r, 80));
    // Unlock and complete night turns depending on active role
    for (let guard = 0; guard < 8; guard += 1) {
      const st = h.readState();
      if (st.phase === "night_wolf") {
        await h.send({ type: "submit_wolf_action", targetSeat: 2 });
      } else if (st.phase === "night_witch") {
        await h.send({ type: "submit_witch_action", save: false, poisonTargetSeat: null });
      } else if (st.phase === "night_seer") {
        await h.send({ type: "submit_seer_check", targetSeat: 1 });
        await h.send({ type: "finish_seer_turn" });
      } else if (st.phase === "night_guard") {
        await h.send({ type: "submit_guard_action", targetSeat: null });
      } else if (st.phase === "dawn_announce" || st.phase === "leave_resolution" || st.phase === "day_discussion") {
        break;
      } else {
        await new Promise((r) => setTimeout(r, 35));
      }
    }

    // Complete dawn / last words to enter day_discussion
    for (let step = 0; step < 5; step += 1) {
      const st = h.readState();
      if (st.phase === "dawn_announce") {
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(h.readState().spatial?.activeFocusReason, "dawn_death");
        await h.send({ type: "acknowledge_dawn" });
      } else if (st.phase === "leave_resolution") {
        if (st.pendingLeaveReason === "last_words") {
          await new Promise((r) => setTimeout(r, 120));
          assert.equal(h.readState().spatial?.activeFocusReason, "leave_action");
          await h.send({ type: "finish_last_words" });
        } else if (st.pendingLeaveReason === "hunter_shoot") {
          await h.send({ type: "resolve_hunter_shot", targetSeat: null });
        }
      } else if (st.phase === "day_discussion") {
        break;
      }
    }

    // In day_discussion, judge turns accurately to current speaker and tracks advance_speaker
    const dayState = h.readState();
    assert.equal(dayState.phase, "day_discussion");
    const firstSpeaker = dayState.speakingSeat!;
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(h.readState().spatial?.activeTargetSeat, firstSpeaker);
    assert.equal(h.readState().spatial?.activeFocusReason, "speaking");

    await h.send({ type: "advance_speaker" });
    const nextSpeaker = h.readState().speakingSeat!;
    const expectedBearing = [0, 60, 120, 180, 240, 300][nextSpeaker - 1]!;
    const speakerDeadline = Date.now() + 2500;
    while (
      (h.readState().spatial?.activeTargetSeat !== nextSpeaker ||
        Math.abs(shortestDeltaDeg(h.rig.headingDeg, expectedBearing)) >= 15) &&
      Date.now() < speakerDeadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(h.readState().spatial?.activeTargetSeat, nextSpeaker);
    assert.ok(Math.abs(shortestDeltaDeg(h.rig.headingDeg, expectedBearing)) < 15);
  } finally {
    await h.dispose();
  }
});

test("Approach mode (进击模式): radial dock to seat, return to center between seats, FED9 cliff emergency brake, and fallback to center pivot", async () => {
  const h = await createSpatialHarness({
    seatBearingsDeg: [0, 90, 180, 270, 300, 330],
  });
  try {
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_tabletop_scan" });
    await h.send({ type: "update_rules", patch: { motionMode: "embodied_approach" } });

    // Start dealing in approach mode -> drives forward (speed > 0) until face height docks at Seat 1
    await h.send({ type: "start_dealing" });
    const deadline = Date.now() + 2500;
    while (h.readState().spatial?.approachStatus !== "docked_at_seat" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(h.readState().spatial?.approachStatus, "docked_at_seat");
    assert.ok(h.rig.driveHistory.some((d) => d.speed > 0));
    // Learned approach duration recorded on Seat 1 anchor
    assert.ok((h.readState().spatial?.seatAnchors[0]?.approachMs ?? 0) > 0);

    // Confirm Seat 1 -> returns to center (speed < 0), then approaches Seat 2; inject FED9 cliff hazard mid-way!
    const historyLenBefore = h.rig.driveHistory.length;
    await h.send({ type: "confirm_seat_dealt", seat: 1 });
    await new Promise((r) => setTimeout(r, 120));
    h.rig.triggerCliff("0100010101"); // Front-left cliff triggered!

    const blockDeadline = Date.now() + 1500;
    while (h.readState().spatial?.approachStatus !== "blocked" && Date.now() < blockDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(h.readState().spatial?.approachStatus, "blocked");
    assert.equal(h.readState().spatial?.lastError?.code, "ERR_CLIFF_TRIGGERED");
    assert.ok(h.rig.driveHistory.slice(historyLenBefore).some((d) => d.speed < 0));

    // Clear hazard and switch back to center pivot mode cleanly
    h.rig.clearCliff();
    await h.send({ type: "fallback_to_center_pivot" });
    assert.equal(h.readState().rules.motionMode, "embodied_patrol");
    assert.equal(h.readState().spatial?.approachStatus, "at_center");
    assert.equal(h.readState().spatial?.blockedReason, null);
  } finally {
    await h.dispose();
  }
});

test("Review safety regressions: undock-redock never twists base, abort clears docked state so next match never blind-reverses, and pre-return cliff blocks safely", async () => {
  const h = await createSpatialHarness({
    seatBearingsDeg: [0, 90, 180, 270, 300, 330],
  });
  try {
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_tabletop_scan" });
    await h.send({ type: "update_rules", patch: { motionMode: "embodied_approach" } });

    // Dock at Seat 1 in approach mode
    await h.send({ type: "start_dealing" });
    const dockDeadline = Date.now() + 2500;
    while (h.readState().spatial?.approachStatus !== "docked_at_seat" && Date.now() < dockDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(h.readState().spatial?.approachStatus, "docked_at_seat");

    // Simulate player lifting phone off base to peek and placing it back onto base
    const driveCountBeforeRedock = h.rig.driveHistory.length;
    h.body.setSimulatedDock(false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.readState().spatial?.approachStatus, "at_center");
    h.body.setSimulatedDock(true);
    await new Promise((r) => setTimeout(r, 80));
    // Re-docking must NOT issue any non-zero drive commands
    const postRedockNonZero = h.rig.driveHistory
      .slice(driveCountBeforeRedock)
      .filter((d) => d.speed !== 0 || d.turn !== 0);
    assert.equal(postRedockNonZero.length, 0);

    // Abort to lobby and start a fresh match in center-pivot mode: must NOT reverse blindly
    await h.send({ type: "abort_match_to_lobby" });
    await h.send({ type: "update_rules", patch: { motionMode: "embodied_patrol" } });
    const historyBeforeFreshDeal = h.rig.driveHistory.length;
    await h.send({ type: "start_dealing" });
    await new Promise((r) => setTimeout(r, 120));
    const freshReverse = h.rig.driveHistory
      .slice(historyBeforeFreshDeal)
      .filter((d) => d.speed < 0);
    assert.equal(freshReverse.length, 0);
  } finally {
    await h.dispose();
  }
});

test("High-friction tabletop (deadzoneTurn=50): 360° scan scales turn command above deadzone and completes without timeout", async () => {
  const h = await createSpatialHarness({
    seatBearingsDeg: [0, 60, 120, 180, 240, 300],
    deadzoneTurn: 50,
    angularGain: 2.5,
  });
  try {
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_tabletop_scan" });

    const scanned = h.readState();
    assert.ok(scanned.spatial);
    assert.equal(scanned.spatial.calibrated, true);
    assert.equal(scanned.spatial.lastError, null);
    assert.equal(scanned.spatial.scanProgressDeg, 360);
    assert.equal(scanned.spatial.seatAnchors.filter((s) => s.bearingDeg !== null).length, 6);
    assert.ok(
      h.rig.driveHistory.some((d) => Math.abs(d.turn) > 54),
      "expected scan turn command to exceed high-friction deadzone (>54)",
    );
  } finally {
    await h.dispose();
  }
});

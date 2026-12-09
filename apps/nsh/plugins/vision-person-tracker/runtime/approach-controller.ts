import type {
  BodyCliffState,
  PluginFailure,
} from "../../../runtime/plugins/contracts.js";
import type {
  PersonTrackingSubscription,
  TabletopApproachOptions,
  TabletopApproachResult,
  TabletopReturnCenterOptions,
  TabletopReturnCenterResult,
  TabletopServoActuator,
} from "../contracts.js";
import type {
  BaseMotionControllerHost,
  TabletopBaseMotionController,
} from "./base-motion-controller.js";
import {
  abortableSleep,
  checkPreMotionCliff,
  clamp,
  createLinkedAbortController,
  emergencyStopServo,
  extractMotionFailure,
} from "./motion-guards.js";
import {
  computeApproachForwardSpeed,
  shortestDeltaDeg,
  wrapBearing360,
} from "./spatial-math.js";

const MAX_PITCH_DELTA_DEG = 16;
const MAX_ROLL_DELTA_DEG = 16;
const IMU_STALE_TIMEOUT_MS = 700;
const APPROACH_MIN_SPEED = 24;
const APPROACH_MAX_SPEED = 46;
const APPROACH_DEFAULT_TARGET_FACE_HEIGHT = 0.3;
const APPROACH_DEFAULT_MAX_TRAVEL_MS = 3400;
const APPROACH_HEADING_KP = 1.6;
const APPROACH_FACE_STEER_GAIN = 14;
const RETURN_CENTER_SPEED = 36;

/**
 * Safely backs off a few centimeters after a front cliff trigger, guarded by
 * abort signal + live rear-cliff sensor checks so the robot never reverses off a rear edge.
 */
async function safeFrontCliffBackoff(
  host: BaseMotionControllerHost,
  servo: TabletopServoActuator,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const body = host.getBody();
  const cliffNow = body?.latestCliffState?.();
  if (cliffNow?.rlTriggered || cliffNow?.rrTriggered) return;

  const linked = createLinkedAbortController(signal);
  const unsubRear = body?.subscribeSensorPackets?.((pkt) => {
    if (
      (pkt.kind === "cliff" && (pkt.cliff?.rlTriggered || pkt.cliff?.rrTriggered)) ||
      (pkt.kind === "dock" && pkt.docked === false)
    ) {
      linked.controller.abort();
      void emergencyStopServo(servo);
    }
  });
  try {
    if (!linked.controller.signal.aborted) {
      await servo.setDriveVector(-32, 0);
      await abortableSleep(170, linked.controller.signal);
    }
  } catch {
    // Ignore transient errors during emergency backoff
  } finally {
    if (unsubRear) void unsubRear();
    linked.dispose();
    await emergencyStopServo(servo);
  }
}

/**
 * Approach mode (进击模式): turns from table center to `seatBearingDeg`, then drives
 * radially forward with IMU heading-hold, visual face-scale docking, and live FED9 cliff brake.
 */
export async function executeApproachSeat(
  host: BaseMotionControllerHost,
  motionCtrl: TabletopBaseMotionController,
  servo: TabletopServoActuator,
  options: TabletopApproachOptions,
): Promise<TabletopApproachResult> {
  const now = host.now ?? (() => Date.now());
  const signal = options.signal;
  const targetFaceHeight = options.targetFaceHeight ?? APPROACH_DEFAULT_TARGET_FACE_HEIGHT;
  const maxTravelMs = options.maxTravelMs ?? APPROACH_DEFAULT_MAX_TRAVEL_MS;

  const turnResult = await motionCtrl.turnToBearing(servo, options.bearingDeg, {
    signal,
    toleranceDeg: 5,
    refineWithFace: false,
  });
  if (turnResult.status === "preempted") {
    return {
      status: "preempted",
      traveledMs: 0,
      finalHeadingDeg: turnResult.finalBearingDeg,
      finalFaceHeight: null,
      cliffTriggered: false,
      failure: turnResult.failure,
    };
  }
  if (turnResult.status === "blocked" || turnResult.status === "failed") {
    return {
      status: turnResult.status === "blocked" ? "blocked" : "failed",
      traveledMs: 0,
      finalHeadingDeg: turnResult.finalBearingDeg,
      finalFaceHeight: null,
      cliffTriggered: turnResult.failure?.code === "ERR_CLIFF_TRIGGERED",
      failure: turnResult.failure,
    };
  }

  const preCliff = checkPreMotionCliff(host.getBody(), "tabletop.approach.cliff");
  if (preCliff) {
    return {
      status: "blocked",
      traveledMs: 0,
      finalHeadingDeg: turnResult.finalBearingDeg,
      finalFaceHeight: null,
      cliffTriggered: true,
      failure: preCliff,
    };
  }

  let settled = false;
  let cliffTriggered = false;
  let hasImuSample = false;
  let lastImuAt = 0;
  let startPitch: number | null = null;
  let startRoll: number | null = null;
  let holdHeadingDeg = turnResult.finalBearingDeg ?? wrapBearing360(options.bearingDeg);
  let latestHeadingDeg: number | null = holdHeadingDeg;
  let latestFaceHeight: number | null = null;
  let latestFaceOffsetX: number | null = null;
  let arrivedFrames = 0;
  const driveStartMs = now();

  let resolveApproach!: (res: { status: TabletopApproachResult["status"]; failure?: PluginFailure }) => void;
  const approachDone = new Promise<{ status: TabletopApproachResult["status"]; failure?: PluginFailure }>(
    (r) => {
      resolveApproach = r;
    },
  );

  const finish = (
    status: TabletopApproachResult["status"],
    failure?: PluginFailure,
    wasCliff = false,
  ) => {
    if (settled) return;
    settled = true;
    cliffTriggered = cliffTriggered || wasCliff;
    void (async () => {
      await emergencyStopServo(servo);
      if (wasCliff) {
        await safeFrontCliffBackoff(host, servo, signal);
      }
      resolveApproach({ status, failure });
    })();
  };

  const onAbort = () =>
    finish("preempted", {
      stage: "tabletop.approach.abort",
      code: "ERR_APPROACH_PREEMPTED",
      reason: "Approach interrupted by host or player hold",
    });
  signal?.addEventListener("abort", onAbort, { once: true });

  const unsubHazard = motionCtrl.attachBodyHazardGuard((failure: PluginFailure, cliffState?: BodyCliffState) => {
    const isCliff = failure.code === "ERR_CLIFF_TRIGGERED" || Boolean(cliffState?.anyTriggered);
    finish(
      failure.code === "ERR_TURN_PREEMPTED" ? "preempted" : "blocked",
      failure,
      isCliff,
    );
  }, servo);

  let imuSub: { close(): void } | null = null;
  let camSub: PersonTrackingSubscription | null = null;
  let controlTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const motion = host.getMotion();
    if (motion && motion.availability() === "available") {
      imuSub = await motion.subscribeHeading({ rateHz: 50 }, (sample) => {
        if (settled) return;
        lastImuAt = now();
        const b = wrapBearing360(sample.headingDeg);
        if (!hasImuSample) {
          hasImuSample = true;
          startPitch = sample.pitchDeg;
          startRoll = sample.rollDeg;
          holdHeadingDeg = b;
        }
        latestHeadingDeg = b;
        if (
          (startPitch !== null && Math.abs(sample.pitchDeg - startPitch) > MAX_PITCH_DELTA_DEG) ||
          (startRoll !== null && Math.abs(sample.rollDeg - startRoll) > MAX_ROLL_DELTA_DEG)
        ) {
          finish("blocked", {
            stage: "tabletop.approach.obstacle",
            code: "ERR_APPROACH_TILT_BLOCKED",
            reason: "Unexpected tilt or obstacle bump detected during approach",
          });
        }
      });
    }

    if (host.getVision()?.permissionStatus() === "granted") {
      try {
        camSub = await host.acquireTracking(
          { maxFps: 8, maxDimension: 320, smoothingAlpha: 0.5 },
          (frame) => {
            if (settled) return;
            options.onFaceFrame?.(frame);
            if (frame.primaryTarget && frame.faceCount <= 2) {
              latestFaceHeight = frame.primaryTarget.height;
              latestFaceOffsetX = frame.primaryTarget.offsetX;
              const speedStep = computeApproachForwardSpeed({
                currentFaceHeight: latestFaceHeight,
                targetFaceHeight,
                minSpeed: APPROACH_MIN_SPEED,
                maxSpeed: APPROACH_MAX_SPEED,
              });
              if (speedStep.arrived) {
                arrivedFrames += 1;
                if (arrivedFrames >= 2) finish("docked");
              } else {
                arrivedFrames = 0;
              }
            } else {
              latestFaceOffsetX = null;
            }
          },
        );
      } catch {
        // Camera unavailable: continue with bounded travel-time approach under cliff + IMU guard.
      }
    }

    const cal = motionCtrl.getCalibration();
    const sendDriveStep = () => {
      if (settled) return;
      const nowMs = now();
      if (hasImuSample && lastImuAt > 0 && nowMs - lastImuAt >= IMU_STALE_TIMEOUT_MS) {
        finish("failed", {
          stage: "tabletop.approach.imu",
          code: "ERR_IMU_STALE",
          reason: "IMU stream went stale during approach",
        });
        return;
      }
      if (nowMs - driveStartMs >= maxTravelMs) {
        finish("docked");
        return;
      }
      const { arrived, speed } = computeApproachForwardSpeed({
        currentFaceHeight: latestFaceHeight,
        targetFaceHeight,
        minSpeed: APPROACH_MIN_SPEED,
        maxSpeed: APPROACH_MAX_SPEED,
      });
      if (arrived) {
        finish("docked");
        return;
      }

      const headingErr =
        latestHeadingDeg !== null ? shortestDeltaDeg(latestHeadingDeg, holdHeadingDeg) : 0;
      const imuSteer = headingErr * cal.cwTurnSign * APPROACH_HEADING_KP;
      const faceSteer =
        latestFaceOffsetX !== null && Math.abs(latestFaceOffsetX) > 0.08
          ? clamp(latestFaceOffsetX * cal.cwTurnSign * APPROACH_FACE_STEER_GAIN, -14, 14)
          : 0;
      const combinedTurn = Math.round(clamp(imuSteer + faceSteer + cal.forwardTrimTurn, -24, 24));
      void servo.setDriveVector(speed, combinedTurn).catch((error) => {
        const f = extractMotionFailure(error, "tabletop.approach.drive", "ERR_BASE_WRITE_FAILED");
        finish(String(f.code).includes("PREEMPTED") ? "preempted" : "failed", f);
      });
    };

    sendDriveStep();
    controlTimer = setInterval(sendDriveStep, 75);
    (controlTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();

    const outcome = await approachDone;
    return {
      status: outcome.status,
      traveledMs: Math.max(0, now() - driveStartMs),
      finalHeadingDeg: latestHeadingDeg,
      finalFaceHeight: latestFaceHeight,
      cliffTriggered,
      ...(outcome.failure ? { failure: outcome.failure } : {}),
    };
  } catch (error) {
    await emergencyStopServo(servo);
    return {
      status: "failed",
      traveledMs: Math.max(0, now() - driveStartMs),
      finalHeadingDeg: latestHeadingDeg,
      finalFaceHeight: latestFaceHeight,
      cliffTriggered,
      failure: extractMotionFailure(error, "tabletop.approach", "ERR_APPROACH_FAILED"),
    };
  } finally {
    if (controlTimer) clearInterval(controlTimer);
    signal?.removeEventListener("abort", onAbort);
    imuSub?.close();
    if (camSub) await Promise.resolve(camSub.release()).catch(() => {});
    unsubHazard();
    await emergencyStopServo(servo);
  }
}

/**
 * Reverses straight back to table center after finishing a docked seat in approach mode,
 * guarded by pre-motion + live cliff telemetry, tilt/bump detection, and IMU heading-hold.
 */
export async function executeReturnToCenter(
  host: BaseMotionControllerHost,
  motionCtrl: TabletopBaseMotionController,
  servo: TabletopServoActuator,
  options: TabletopReturnCenterOptions,
): Promise<TabletopReturnCenterResult> {
  const now = host.now ?? (() => Date.now());
  const signal = options.signal;
  const plannedMs = Math.max(0, Math.min(4000, Math.round(options.traveledMs)));
  if (plannedMs < 120) {
    return { status: "returned", returnedMs: 0, cliffTriggered: false };
  }

  const preCliff = checkPreMotionCliff(host.getBody(), "tabletop.return.cliff");
  if (preCliff) {
    return {
      status: "blocked",
      returnedMs: 0,
      cliffTriggered: true,
      failure: preCliff,
    };
  }

  let settled = false;
  let cliffTriggered = false;
  let hasImuSample = false;
  let lastImuAt = 0;
  let startPitch: number | null = null;
  let startRoll: number | null = null;
  let holdHeadingDeg = wrapBearing360(options.seatBearingDeg);
  let latestHeadingDeg: number | null = holdHeadingDeg;
  const startedAt = now();

  let resolveReturn!: (res: { status: TabletopReturnCenterResult["status"]; failure?: PluginFailure }) => void;
  const returnDone = new Promise<{ status: TabletopReturnCenterResult["status"]; failure?: PluginFailure }>(
    (r) => {
      resolveReturn = r;
    },
  );

  const finish = (
    status: TabletopReturnCenterResult["status"],
    failure?: PluginFailure,
    wasCliff = false,
  ) => {
    if (settled) return;
    settled = true;
    cliffTriggered = cliffTriggered || wasCliff;
    void emergencyStopServo(servo).finally(() => resolveReturn({ status, failure }));
  };

  const onAbort = () =>
    finish("preempted", {
      stage: "tabletop.return.abort",
      code: "ERR_RETURN_PREEMPTED",
      reason: "Return to center cancelled",
    });
  signal?.addEventListener("abort", onAbort, { once: true });

  const unsubHazard = motionCtrl.attachBodyHazardGuard((failure: PluginFailure, cliffState?: BodyCliffState) => {
    const isCliff = failure.code === "ERR_CLIFF_TRIGGERED" || Boolean(cliffState?.anyTriggered);
    finish(
      failure.code === "ERR_TURN_PREEMPTED" ? "preempted" : "blocked",
      failure,
      isCliff,
    );
  }, servo);

  let imuSub: { close(): void } | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  try {
    const motion = host.getMotion();
    if (motion && motion.availability() === "available") {
      imuSub = await motion.subscribeHeading({ rateHz: 50 }, (sample) => {
        if (settled) return;
        lastImuAt = now();
        const b = wrapBearing360(sample.headingDeg);
        if (!hasImuSample) {
          hasImuSample = true;
          holdHeadingDeg = b;
          startPitch = sample.pitchDeg;
          startRoll = sample.rollDeg;
        }
        latestHeadingDeg = b;
        if (
          (startPitch !== null && Math.abs(sample.pitchDeg - startPitch) > MAX_PITCH_DELTA_DEG) ||
          (startRoll !== null && Math.abs(sample.rollDeg - startRoll) > MAX_ROLL_DELTA_DEG)
        ) {
          finish("blocked", {
            stage: "tabletop.return.obstacle",
            code: "ERR_RETURN_TILT_BLOCKED",
            reason: "Unexpected tilt or obstacle detected while returning to center",
          });
        }
      });
    }

    const cal = motionCtrl.getCalibration();
    const step = () => {
      if (settled) return;
      const nowMs = now();
      if (hasImuSample && lastImuAt > 0 && nowMs - lastImuAt >= IMU_STALE_TIMEOUT_MS) {
        finish("failed", {
          stage: "tabletop.return.imu",
          code: "ERR_IMU_STALE",
          reason: "IMU stream went stale while returning to center",
        });
        return;
      }
      if (nowMs - startedAt >= plannedMs) {
        finish("returned");
        return;
      }
      const headingErr =
        latestHeadingDeg !== null ? shortestDeltaDeg(latestHeadingDeg, holdHeadingDeg) : 0;
      const steer = Math.round(clamp(headingErr * cal.cwTurnSign * APPROACH_HEADING_KP - cal.forwardTrimTurn, -20, 20));
      void servo.setDriveVector(-RETURN_CENTER_SPEED, steer).catch((error) => {
        const f = extractMotionFailure(error, "tabletop.return.drive", "ERR_BASE_WRITE_FAILED");
        finish(String(f.code).includes("PREEMPTED") ? "preempted" : "failed", f);
      });
    };

    step();
    timer = setInterval(step, 75);
    (timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();

    const outcome = await returnDone;
    return {
      status: outcome.status,
      returnedMs: Math.max(0, now() - startedAt),
      cliffTriggered,
      ...(outcome.failure ? { failure: outcome.failure } : {}),
    };
  } catch (error) {
    await emergencyStopServo(servo);
    return {
      status: "failed",
      returnedMs: Math.max(0, now() - startedAt),
      cliffTriggered,
      failure: extractMotionFailure(error, "tabletop.return", "ERR_RETURN_FAILED"),
    };
  } finally {
    if (timer) clearInterval(timer);
    signal?.removeEventListener("abort", onAbort);
    imuSub?.close();
    unsubHazard();
    await emergencyStopServo(servo);
  }
}

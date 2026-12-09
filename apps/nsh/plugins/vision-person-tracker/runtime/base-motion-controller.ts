import type {
  BodyCliffState,
  DeviceMotionSample,
  PluginBodyCapability,
  PluginFailure,
  PluginMotionCapability,
  PluginStorage,
  PluginVisionCapability,
} from "../../../runtime/plugins/contracts.js";
import type {
  AcquirePersonTrackingOptions,
  PersonTrackingFrame,
  PersonTrackingSubscription,
  TabletopCalibrationProfile,
  TabletopServoActuator,
  TabletopTurnOptions,
  TabletopTurnResult,
} from "../contracts.js";
import {
  abortableSleep,
  attachBodyHazardGuard,
  checkPreMotionCliff,
  clamp,
  createLinkedAbortController,
  emergencyStopServo,
  extractMotionFailure,
  refineFaceAlignmentWithGuard,
  round1,
} from "./motion-guards.js";
import { shortestDeltaDeg, wrapBearing360 } from "./spatial-math.js";

export { abortableSleep, emergencyStopServo } from "./motion-guards.js";

export const STORAGE_CALIBRATION_KEY = "tabletop_calibration_v1";

export const DEFAULT_CALIBRATION_PROFILE: TabletopCalibrationProfile = {
  // On LOOI base, negative turn rotates clockwise (+headingDeg).
  cwTurnSign: -1,
  deadzoneTurn: 26,
  refTurn: 46,
  degPerSecAtRef: 88,
  forwardTrimTurn: 0,
  calibratedAtMs: 0,
  source: "default",
};

const MAX_PITCH_DELTA_DEG = 16;
const MAX_ROLL_DELTA_DEG = 16;
const MIN_TURN_CMD = 22;
const MAX_TURN_CMD = 94;
const TURN_KP = 1.15;
const BRAKE_MARGIN_DEG = 3.2;
const SOFT_RAMP_MS = 180;
const STALL_DETECT_MS = 950;
const STALL_MIN_YAW_DEG = 2.5;
const IMU_WAIT_TIMEOUT_MS = 850;
const IMU_STALE_TIMEOUT_MS = 650;

export interface BaseMotionControllerHost {
  readonly getMotion: () => PluginMotionCapability | undefined;
  readonly getBody: () => PluginBodyCapability | undefined;
  readonly getVision: () => PluginVisionCapability | undefined;
  readonly storage: PluginStorage;
  readonly acquireTracking: (
    options: AcquirePersonTrackingOptions,
    listener: (frame: PersonTrackingFrame) => void,
  ) => Promise<PersonTrackingSubscription>;
  readonly now?: () => number;
}

export function readStoredCalibration(storage: PluginStorage): TabletopCalibrationProfile {
  const raw = storage.get<Partial<TabletopCalibrationProfile> | undefined>(STORAGE_CALIBRATION_KEY);
  if (!raw || typeof raw !== "object") {
    return DEFAULT_CALIBRATION_PROFILE;
  }
  const cwTurnSign: 1 | -1 = raw.cwTurnSign === 1 ? 1 : -1;
  const deadzoneTurn =
    typeof raw.deadzoneTurn === "number" && Number.isFinite(raw.deadzoneTurn)
      ? Math.round(clamp(raw.deadzoneTurn, 14, 82))
      : DEFAULT_CALIBRATION_PROFILE.deadzoneTurn;
  const refTurn =
    typeof raw.refTurn === "number" && Number.isFinite(raw.refTurn)
      ? Math.round(clamp(raw.refTurn, deadzoneTurn + 6, 98))
      : DEFAULT_CALIBRATION_PROFILE.refTurn;
  const degPerSecAtRef =
    typeof raw.degPerSecAtRef === "number" && Number.isFinite(raw.degPerSecAtRef)
      ? round1(clamp(raw.degPerSecAtRef, 20, 260))
      : DEFAULT_CALIBRATION_PROFILE.degPerSecAtRef;
  const forwardTrimTurn =
    typeof raw.forwardTrimTurn === "number" && Number.isFinite(raw.forwardTrimTurn)
      ? Math.round(clamp(raw.forwardTrimTurn, -15, 15))
      : 0;
  return {
    cwTurnSign,
    deadzoneTurn,
    refTurn,
    degPerSecAtRef,
    forwardTrimTurn,
    calibratedAtMs:
      typeof raw.calibratedAtMs === "number" && Number.isFinite(raw.calibratedAtMs)
        ? raw.calibratedAtMs
        : 0,
    source: raw.source === "calibrated" ? "calibrated" : "default",
  };
}

export class TabletopBaseMotionController {
  private readonly now: () => number;
  private calibration: TabletopCalibrationProfile;

  constructor(private readonly host: BaseMotionControllerHost) {
    this.now = host.now ?? (() => Date.now());
    this.calibration = readStoredCalibration(host.storage);
  }

  getCalibration(): TabletopCalibrationProfile {
    return this.calibration;
  }

  saveCalibration(profile: TabletopCalibrationProfile): void {
    this.calibration = profile;
    this.host.storage.set(STORAGE_CALIBRATION_KEY, profile);
  }

  getCurrentHeadingDeg(): number | null {
    const motion = this.host.getMotion();
    if (!motion || motion.availability() !== "available") return null;
    const sample = motion.latestSample();
    return sample ? wrapBearing360(sample.headingDeg) : null;
  }

  public attachBodyHazardGuard(
    onHazard: (failure: PluginFailure, cliff?: BodyCliffState) => void,
    servo: TabletopServoActuator,
  ): () => void {
    return attachBodyHazardGuard(this.host.getBody(), servo, onHazard);
  }

  /**
   * Short closed-loop probe to determine physical motor polarity, static friction deadzone,
   * and angular rate on the current tabletop surface.
   */
  async calibrateBase(
    servo: TabletopServoActuator,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly profile: TabletopCalibrationProfile; readonly failure?: PluginFailure }> {
    const motion = this.host.getMotion();
    if (!motion || motion.availability() !== "available") {
      return {
        profile: this.calibration,
        failure: {
          stage: "tabletop.calibrate.imu",
          code: "ERR_IMU_UNAVAILABLE",
          reason: "Hardware IMU is unavailable for base calibration; keeping default profile",
        },
      };
    }

    const preCliff = checkPreMotionCliff(this.host.getBody(), "tabletop.calibrate.hazard");
    if (preCliff) {
      return { profile: this.calibration, failure: preCliff };
    }

    const linked = createLinkedAbortController(options?.signal);
    const localSignal = linked.controller.signal;
    let latestSample: DeviceMotionSample | null = null;
    let hazardFailure: PluginFailure | null = null;
    const unsubHazard = this.attachBodyHazardGuard((failure) => {
      hazardFailure = failure;
      linked.controller.abort();
      void emergencyStopServo(servo);
    }, servo);

    let sub: { close(): void } | null = null;
    try {
      sub = await motion.subscribeHeading({ rateHz: 50 }, (sample) => {
        latestSample = sample;
      });
      const ready = await this.waitForSample(() => latestSample, IMU_WAIT_TIMEOUT_MS, localSignal);
      if (!ready || hazardFailure || localSignal.aborted) {
        return {
          profile: this.calibration,
          failure:
            hazardFailure ??
            (options?.signal?.aborted
              ? { stage: "tabletop.calibrate", code: "ERR_CALIBRATION_CANCELLED", reason: "Calibration cancelled" }
              : { stage: "tabletop.calibrate.imu", code: "ERR_IMU_TIMEOUT", reason: "Timed out waiting for IMU heading sample" }),
        };
      }

      let detectedDeadzone = DEFAULT_CALIBRATION_PROFILE.deadzoneTurn;
      let cwTurnSign: 1 | -1 = this.calibration.cwTurnSign;
      let measuredDegPerSec = DEFAULT_CALIBRATION_PROFILE.degPerSecAtRef;
      let measuredRefTurn = DEFAULT_CALIBRATION_PROFILE.refTurn;
      let foundMotion = false;

      for (const level of [24, 32, 42, 54, 66, 78]) {
        if (localSignal.aborted || hazardFailure) break;
        const h0 = latestSample!.headingDeg;
        const t0 = this.now();
        await servo.setDriveVector(0, -level);
        await abortableSleep(260, localSignal);
        await emergencyStopServo(servo);
        await abortableSleep(110, localSignal);
        if (localSignal.aborted || hazardFailure) break;
        const delta = latestSample!.headingDeg - h0;
        const dtSec = Math.max(0.15, (this.now() - t0 - 110) / 1000);
        if (Math.abs(delta) >= 4.0) {
          detectedDeadzone = Math.max(18, level - 4);
          cwTurnSign = delta > 0 ? -1 : 1;
          measuredRefTurn = Math.min(92, Math.max(level + 10, 44));
          measuredDegPerSec = clamp(Math.abs(delta) / dtSec, 25, 220);
          foundMotion = true;
          break;
        }
      }

      if (hazardFailure) return { profile: this.calibration, failure: hazardFailure };
      if (localSignal.aborted) {
        return {
          profile: this.calibration,
          failure: { stage: "tabletop.calibrate", code: "ERR_CALIBRATION_CANCELLED", reason: "Calibration cancelled" },
        };
      }
      if (!foundMotion) {
        return {
          profile: this.calibration,
          failure: {
            stage: "tabletop.calibrate.stall",
            code: "ERR_BASE_STALLED",
            reason: "Base did not rotate during calibration pulses (check dock connection or surface)",
          },
        };
      }

      // Step 2: opposite-direction reference pulse (also returns roughly near start heading).
      const h1 = latestSample!.headingDeg;
      const t1 = this.now();
      await servo.setDriveVector(0, -cwTurnSign * measuredRefTurn);
      await abortableSleep(320, localSignal);
      await emergencyStopServo(servo);
      await abortableSleep(110, localSignal);

      if (hazardFailure) return { profile: this.calibration, failure: hazardFailure };
      if (localSignal.aborted) {
        return {
          profile: this.calibration,
          failure: { stage: "tabletop.calibrate", code: "ERR_CALIBRATION_CANCELLED", reason: "Calibration cancelled" },
        };
      }

      const returnDelta = Math.abs(latestSample!.headingDeg - h1);
      if (returnDelta >= 5.0) {
        measuredDegPerSec = round1(clamp(returnDelta / Math.max(0.2, (this.now() - t1 - 110) / 1000), 25, 240));
      }

      const profile: TabletopCalibrationProfile = {
        cwTurnSign,
        deadzoneTurn: Math.round(detectedDeadzone),
        refTurn: Math.round(measuredRefTurn),
        degPerSecAtRef: round1(measuredDegPerSec),
        forwardTrimTurn: this.calibration.forwardTrimTurn,
        calibratedAtMs: this.now(),
        source: "calibrated",
      };
      this.saveCalibration(profile);
      return { profile };
    } catch (error) {
      await emergencyStopServo(servo);
      return {
        profile: this.calibration,
        failure: extractMotionFailure(error, "tabletop.calibrate", "ERR_CALIBRATION_FAILED"),
      };
    } finally {
      await emergencyStopServo(servo);
      sub?.close();
      unsubHazard();
      linked.dispose();
    }
  }

  /**
   * Closed-loop IMU turn to an absolute tabletop bearing `[0, 360)`, with optional brief
   * independently-guarded camera face-centering polish after arrival.
   */
  async turnToBearing(
    servo: TabletopServoActuator,
    targetBearingDeg: number,
    options?: TabletopTurnOptions,
  ): Promise<TabletopTurnResult> {
    const startedAt = this.now();
    const signal = options?.signal;
    const normalizedTarget = wrapBearing360(targetBearingDeg);
    const toleranceDeg = options?.toleranceDeg ?? 4.5;
    const timeoutMs = options?.timeoutMs ?? 6500;

    if (signal?.aborted) {
      return {
        status: "preempted",
        targetBearingDeg: normalizedTarget,
        finalBearingDeg: this.getCurrentHeadingDeg(),
        residualErrorDeg: null,
        faceAligned: false,
        durationMs: 0,
      };
    }

    const motion = this.host.getMotion();
    if (!motion || motion.availability() !== "available") {
      let faceAligned = false;
      let refineHazard: PluginFailure | undefined;
      if (options?.refineWithFace) {
        const ref = await refineFaceAlignmentWithGuard({
          vision: this.host.getVision(),
          body: this.host.getBody(),
          acquireTracking: this.host.acquireTracking,
          servo,
          calibration: this.calibration,
          timeoutMs: options.faceRefineTimeoutMs ?? 1200,
          now: this.now,
          signal,
          onFaceFrame: options.onFaceFrame,
        });
        faceAligned = ref.aligned;
        refineHazard = ref.hazardFailure;
      }
      return {
        status: refineHazard ? "blocked" : "degraded",
        targetBearingDeg: normalizedTarget,
        finalBearingDeg: null,
        residualErrorDeg: null,
        faceAligned,
        durationMs: Math.max(0, this.now() - startedAt),
        failure: refineHazard ?? {
          stage: "tabletop.turn.imu",
          code: "ERR_IMU_UNAVAILABLE",
          reason: "Hardware IMU unavailable; skipped closed-loop bearing turn",
        },
      };
    }

    const preCliff = checkPreMotionCliff(this.host.getBody(), "tabletop.turn.hazard");
    if (preCliff) {
      return {
        status: "blocked",
        targetBearingDeg: normalizedTarget,
        finalBearingDeg: this.getCurrentHeadingDeg(),
        residualErrorDeg: null,
        faceAligned: false,
        durationMs: Math.max(0, this.now() - startedAt),
        failure: preCliff,
      };
    }

    let settled = false;
    let startHeading: number | null = null;
    let startPitch: number | null = null;
    let startRoll: number | null = null;
    let latestHeading: number | null = null;
    let lastSampleAt = 0;
    let lastCmd = 0;
    let lastCmdAt = 0;
    let driveStartedAt = 0;
    let resolveTurn!: (res: { status: TabletopTurnResult["status"]; failure?: PluginFailure }) => void;
    const turnDone = new Promise<{ status: TabletopTurnResult["status"]; failure?: PluginFailure }>((r) => {
      resolveTurn = r;
    });

    const finishLoop = (status: TabletopTurnResult["status"], failure?: PluginFailure) => {
      if (settled) return;
      settled = true;
      void emergencyStopServo(servo).finally(() => resolveTurn({ status, failure }));
    };

    const onAbort = () =>
      finishLoop("preempted", {
        stage: "tabletop.turn.abort",
        code: "ERR_TURN_PREEMPTED",
        reason: "Turn cancelled by newer command or privacy hold",
      });
    signal?.addEventListener("abort", onAbort, { once: true });

    const unsubHazard = this.attachBodyHazardGuard((failure) => {
      const status = failure.code === "ERR_TURN_PREEMPTED" ? "preempted" : "blocked";
      finishLoop(status, failure);
    }, servo);

    const cal = this.calibration;
    const minTurn = Math.min(MAX_TURN_CMD, Math.max(MIN_TURN_CMD, cal.deadzoneTurn + 4));
    let sub: { close(): void } | null = null;
    let watchdog: ReturnType<typeof setInterval> | null = null;

    try {
      sub = await motion.subscribeHeading({ rateHz: 50 }, (sample) => {
        if (settled) return;
        const nowMs = this.now();
        lastSampleAt = nowMs;
        const currentBearing = wrapBearing360(sample.headingDeg);
        if (startHeading === null) {
          startHeading = sample.headingDeg;
          startPitch = sample.pitchDeg;
          startRoll = sample.rollDeg;
        }
        latestHeading = currentBearing;

        if (
          (startPitch !== null && Math.abs(sample.pitchDeg - startPitch) > MAX_PITCH_DELTA_DEG) ||
          (startRoll !== null && Math.abs(sample.rollDeg - startRoll) > MAX_ROLL_DELTA_DEG)
        ) {
          finishLoop("blocked", {
            stage: "tabletop.turn.tilt",
            code: "ERR_USER_HANDLED",
            reason: "Device tilt changed during turn; stopping base motors",
          });
          return;
        }

        const errDeg = shortestDeltaDeg(currentBearing, normalizedTarget);
        const absErr = Math.abs(errDeg);
        if (absErr <= Math.max(toleranceDeg, BRAKE_MARGIN_DEG)) {
          finishLoop("arrived");
          return;
        }

        const elapsed = nowMs - startedAt;
        if (elapsed >= timeoutMs) {
          finishLoop("failed", {
            stage: "tabletop.turn.timeout",
            code: "ERR_TURN_TIMEOUT",
            reason: `Turn to ${normalizedTarget}° timed out with ${round1(absErr)}° remaining`,
          });
          return;
        }

        if (driveStartedAt === 0) {
          driveStartedAt = nowMs;
        } else {
          const movedAbs = Math.abs(sample.headingDeg - startHeading);
          if (nowMs - driveStartedAt >= STALL_DETECT_MS && movedAbs < STALL_MIN_YAW_DEG) {
            finishLoop("blocked", {
              stage: "tabletop.turn.stall",
              code: "ERR_BASE_STALLED",
              reason: `Base moved only ${round1(movedAbs)}° in ${nowMs - driveStartedAt}ms`,
            });
            return;
          }
        }

        const dirSign = (errDeg >= 0 ? 1 : -1) * cal.cwTurnSign;
        const rawMag = clamp(TURN_KP * absErr + minTurn * 0.45, minTurn, MAX_TURN_CMD);
        const ramp = clamp(elapsed / SOFT_RAMP_MS, 0.4, 1);
        const cmd = Math.round(dirSign * (minTurn + (rawMag - minTurn) * ramp));

        if (Math.abs(cmd - lastCmd) >= 3 || nowMs - lastCmdAt >= 90) {
          lastCmd = cmd;
          lastCmdAt = nowMs;
          void servo.setDriveVector(0, cmd).catch((error) => {
            const f = extractMotionFailure(error, "tabletop.turn.drive", "ERR_BASE_WRITE_FAILED");
            finishLoop(String(f.code).includes("PREEMPTED") ? "preempted" : "failed", f);
          });
        }
      });

      watchdog = setInterval(() => {
        if (settled) return;
        const nowMs = this.now();
        if (startHeading === null && nowMs - startedAt >= IMU_WAIT_TIMEOUT_MS) {
          finishLoop("failed", {
            stage: "tabletop.turn.imu",
            code: "ERR_IMU_TIMEOUT",
            reason: "Timed out waiting for initial IMU heading sample",
          });
          return;
        }
        if (lastSampleAt > 0 && nowMs - lastSampleAt >= IMU_STALE_TIMEOUT_MS) {
          finishLoop("failed", {
            stage: "tabletop.turn.imu",
            code: "ERR_IMU_STALE",
            reason: "IMU heading stream went stale during turn",
          });
        }
      }, 60);
      (watchdog as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();

      const loopOutcome = await turnDone;
      let faceAligned = false;
      let finalStatus = loopOutcome.status;
      let finalFailure = loopOutcome.failure;

      if (loopOutcome.status === "arrived" && options?.refineWithFace && !signal?.aborted) {
        // Detach turn-phase listeners before starting independently-guarded visual refine.
        unsubHazard();
        const ref = await refineFaceAlignmentWithGuard({
          vision: this.host.getVision(),
          body: this.host.getBody(),
          acquireTracking: this.host.acquireTracking,
          servo,
          calibration: this.calibration,
          timeoutMs: options.faceRefineTimeoutMs ?? 1400,
          now: this.now,
          signal,
          onFaceFrame: options.onFaceFrame,
        });
        faceAligned = ref.aligned;
        if (ref.hazardFailure) {
          finalStatus =
            ref.hazardFailure.code === "ERR_TURN_PREEMPTED" ? "preempted" : "blocked";
          finalFailure = ref.hazardFailure;
        }
      }

      const finalBearing = latestHeading;
      const residualErrorDeg =
        finalBearing !== null ? round1(shortestDeltaDeg(finalBearing, normalizedTarget)) : null;

      return {
        status: finalStatus,
        targetBearingDeg: normalizedTarget,
        finalBearingDeg: finalBearing,
        residualErrorDeg,
        faceAligned,
        durationMs: Math.max(0, this.now() - startedAt),
        ...(finalFailure ? { failure: finalFailure } : {}),
      };
    } catch (error) {
      await emergencyStopServo(servo);
      return {
        status: "failed",
        targetBearingDeg: normalizedTarget,
        finalBearingDeg: latestHeading,
        residualErrorDeg: null,
        faceAligned: false,
        durationMs: Math.max(0, this.now() - startedAt),
        failure: extractMotionFailure(error, "tabletop.turn", "ERR_TURN_FAILED"),
      };
    } finally {
      if (watchdog) clearInterval(watchdog);
      signal?.removeEventListener("abort", onAbort);
      sub?.close();
      unsubHazard();
      await emergencyStopServo(servo);
    }
  }

  private async waitForSample(
    getter: () => DeviceMotionSample | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const start = this.now();
    while (!getter() && !signal?.aborted && this.now() - start < timeoutMs) {
      await abortableSleep(15, signal);
    }
    return getter() !== null && !signal?.aborted;
  }
}

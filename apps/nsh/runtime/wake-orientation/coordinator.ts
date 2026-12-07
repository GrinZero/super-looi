import type { LangfuseTracer } from "@super-looi/runtime/telemetry";
import type { MotionBroker, NativeDeviceMotionSample } from "../device-motion.js";
import type { MotorizedBaseController, PivotLease } from "./base-controller.js";
import {
  WAKE_TURN_DEFAULTS,
  clampNumber,
  extractFailureFields,
  round1,
  type WakeDetectedEvent,
  type WakeDoaTelemetry,
  type WakeOrientationOutcome,
  type WakeTurnConfig,
} from "./types.js";

export { WAKE_TURN_DEFAULTS, type WakeDetectedEvent, type WakeDoaTelemetry, type WakeOrientationOutcome, type WakeTurnConfig };

const clamp = clampNumber;

/**
 * Coordinates asynchronous, IMU-closed-loop LOOI base orientation on wake-word detection.
 * Completely decoupled from the voice conversation pipeline: never throws or blocks speech startup.
 */
export class WakeOrientationCoordinator {
  private readonly cfg: WakeTurnConfig;
  private readonly now: () => number;
  private enabled = true;
  private closed = false;
  private cooldownUntilMs = 0;
  private activeAbort: ((code: string, reason: string) => Promise<void>) | null = null;
  private activeTurnPromise: Promise<WakeOrientationOutcome> | null = null;
  private lastOutcome: WakeOrientationOutcome | null = null;

  constructor(
    private readonly options: {
      readonly base: MotorizedBaseController;
      readonly motion: MotionBroker;
      readonly tracer?: LangfuseTracer;
      readonly config?: Partial<WakeTurnConfig>;
      readonly now?: () => number;
      readonly onOutcome?: (outcome: WakeOrientationOutcome) => void;
    },
  ) {
    this.cfg = { ...WAKE_TURN_DEFAULTS, ...options.config };
    this.now = options.now ?? (() => Date.now());
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      void this.preempt("wake_auto_turn_disabled");
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isTurning(): boolean {
    return this.activeAbort !== null;
  }

  lastResult(): WakeOrientationOutcome | null {
    return this.lastOutcome;
  }

  /** Fire-and-forget entry called by VoiceRuntime on wake-word hit. */
  onWakeDetected(event: WakeDetectedEvent): void {
    if (this.closed) return;
    void this.handleWakeAsync(event).catch(() => {});
  }

  /** Immediately halts any active wake turn (<100ms) on touch, voice stop, or stage preemption. */
  async preempt(reason = "user_preempt"): Promise<void> {
    const abort = this.activeAbort;
    if (abort) {
      await abort("ERR_TURN_PREEMPTED", reason);
    }
    await this.activeTurnPromise?.catch(() => {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.preempt("coordinator_closed");
  }

  async handleWakeAsync(event: WakeDetectedEvent): Promise<WakeOrientationOutcome> {
    const span = this.options.tracer?.start("voice.wake_orient", "span", undefined, {
      "langfuse.observation.metadata.wakeWord": event.wakeWord,
    });
    const recordAndReturn = (outcome: WakeOrientationOutcome): WakeOrientationOutcome => {
      this.lastOutcome = outcome;
      const doa = event.wakeDoa;
      span?.end({
        ...(outcome.status === "failed" ? { "langfuse.observation.level": "WARNING" } : {}),
        "langfuse.observation.status_message": outcome.reason,
        "langfuse.observation.metadata.status": outcome.status,
        "langfuse.observation.metadata.stage": outcome.stage,
        "langfuse.observation.metadata.code": outcome.code,
        "langfuse.observation.metadata.reason": outcome.reason,
        "langfuse.observation.metadata.requestedYawDeg": outcome.requestedYawDeg,
        "langfuse.observation.metadata.actualYawDeg": outcome.actualYawDeg,
        "langfuse.observation.metadata.turnDurationMs": outcome.turnDurationMs,
        ...(doa
          ? {
              "langfuse.observation.metadata.doaStatus": doa.status,
              "langfuse.observation.metadata.azimuthDeg": round1(doa.azimuthDeg),
              "langfuse.observation.metadata.confidence": Number(doa.confidence.toFixed(3)),
              "langfuse.observation.metadata.snrDb": round1(doa.snrDb),
              "langfuse.observation.metadata.psr": Number(doa.psr.toFixed(2)),
              "langfuse.observation.metadata.inlierRatio": Number(doa.inlierRatio.toFixed(2)),
              "langfuse.observation.metadata.doaComputeMs": Number(doa.computeMs.toFixed(2)),
              "langfuse.observation.metadata.micGeometrySource": doa.micGeometrySource,
            }
          : {}),
      });
      try {
        this.options.onOutcome?.(outcome);
      } catch {}
      return outcome;
    };

    if (this.closed) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.state",
        code: "ERR_COORDINATOR_CLOSED",
        reason: "WakeOrientationCoordinator is closed",
        wakeWord: event.wakeWord,
        requestedYawDeg: 0,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }
    if (!this.enabled) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.config",
        code: "SKIP_DISABLED",
        reason: "Wake auto-turn is disabled",
        wakeWord: event.wakeWord,
        requestedYawDeg: 0,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }
    if (this.now() < this.cooldownUntilMs) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.cooldown",
        code: "SKIP_COOLDOWN",
        reason: "Post-turn motor cooldown active",
        wakeWord: event.wakeWord,
        requestedYawDeg: 0,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }
    if (this.activeAbort) {
      await this.preempt("secondary_wake_preempt");
    }

    const doa = event.wakeDoa;
    if (!doa || doa.status !== "valid") {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.doa",
        code: doa?.degradeCode || "ERR_DOA_UNAVAILABLE",
        reason: doa?.degradeReason || "No valid stereo DoA estimate for this wake",
        wakeWord: event.wakeWord,
        requestedYawDeg: 0,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }

    const targetDeg = round1(clamp(doa.azimuthDeg, -this.cfg.maxAngleDeg, this.cfg.maxAngleDeg));
    if (Math.abs(targetDeg) < this.cfg.deadzoneDeg) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.deadzone",
        code: "SKIP_IN_DEADZONE",
        reason: `Estimated azimuth ${targetDeg}° is within ${this.cfg.deadzoneDeg}° deadzone`,
        wakeWord: event.wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }

    const caps = this.options.base.capabilities();
    if (!caps.canPivot) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.base",
        code: "ERR_BASE_DISABLED",
        reason: "Motorized base mode is disabled",
        wakeWord: event.wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }
    if (!caps.isConnected) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.base",
        code: "ERR_BASE_NOT_CONNECTED",
        reason: "LOOI base is not connected",
        wakeWord: event.wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }
    if (!caps.isDocked) {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.base",
        code: "ERR_BASE_NOT_DOCKED",
        reason: "Phone is not docked on LOOI base",
        wakeWord: event.wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }

    if (this.options.motion.availability() !== "available") {
      return recordAndReturn({
        status: "skipped",
        stage: "wake_orient.imu",
        code: "ERR_IMU_UNAVAILABLE",
        reason: "6-axis IMU unavailable; blind turn prohibited",
        wakeWord: event.wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }

    const run = this.executeClosedLoopTurn(event.wakeWord, targetDeg);
    this.activeTurnPromise = run;
    try {
      const outcome = await run;
      return recordAndReturn(outcome);
    } finally {
      if (this.activeTurnPromise === run) {
        this.activeTurnPromise = null;
      }
    }
  }

  private async executeClosedLoopTurn(
    wakeWord: string,
    targetDeg: number,
  ): Promise<WakeOrientationOutcome> {
    let lease: PivotLease | null = null;
    try {
      lease = await this.options.base.acquirePivotLease();
    } catch (err) {
      const f = extractFailureFields(err, "wake_orient.lease", "ERR_LEASE_REJECTED");
      return {
        status: f.code.includes("PREEMPTED") ? "preempted" : "skipped",
        stage: f.stage,
        code: f.code,
        reason: f.reason,
        wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      };
    }

    const dirSign = (targetDeg >= 0 ? 1 : -1) * this.cfg.directionPolarity;
    const absTarget = Math.abs(targetDeg);
    const stopTargetAbs = Math.max(this.cfg.stopToleranceDeg, absTarget - this.cfg.brakeMarginDeg);

    let startHeading: number | null = null;
    let startPitch: number | null = null;
    let startRoll: number | null = null;
    let latestHeading: number | null = null;
    let imuSub: { close(): void } | null = null;
    let unsubPreempt: (() => void) | undefined;
    let unsubHazard: (() => void) | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let turnStartedAt = 0;
    let driveStartedAt = 0;
    let lastCommandTurn = 0;
    let lastCommandAt = 0;

    return await new Promise<WakeOrientationOutcome>((resolve) => {
      const finish = async (
        status: WakeOrientationOutcome["status"],
        stage: string,
        code: string,
        reason: string,
      ) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        this.activeAbort = null;
        unsubPreempt?.();
        unsubHazard?.();
        imuSub?.close();
        try {
          await lease?.stop();
        } catch {}
        try {
          await lease?.release();
        } catch {}
        const turnDurationMs = turnStartedAt > 0 ? Math.max(0, this.now() - turnStartedAt) : 0;
        const actualYawDeg =
          startHeading !== null && latestHeading !== null
            ? round1(latestHeading - startHeading)
            : 0;
        if (turnDurationMs > 0) {
          this.cooldownUntilMs = this.now() + this.cfg.postTurnCooldownMs;
        }
        resolve({
          status,
          stage,
          code,
          reason,
          wakeWord,
          requestedYawDeg: targetDeg,
          actualYawDeg,
          turnDurationMs,
        });
      };

      this.activeAbort = (code, reason) =>
        finish("preempted", "wake_orient.preempt", code, reason);

      unsubPreempt = lease!.onPreempted((preemptReason) => {
        void finish(
          "preempted",
          "wake_orient.preempt",
          "ERR_TURN_PREEMPTED",
          `Preempted by ${preemptReason}`,
        );
      });
      unsubHazard = lease!.onHazard((hazard) => {
        void finish("failed", "wake_orient.hazard", hazard.code, hazard.reason);
      });

      const onSample = (sample: NativeDeviceMotionSample) => {
        if (settled) return;
        if (startHeading === null) {
          startHeading = sample.headingDeg;
          startPitch = sample.pitchDeg;
          startRoll = sample.rollDeg;
        }
        latestHeading = sample.headingDeg;

        if (
          startPitch !== null &&
          Math.abs(sample.pitchDeg - startPitch) > this.cfg.maxPitchDeltaDeg
        ) {
          void finish(
            "failed",
            "wake_orient.tilt",
            "ERR_USER_HANDLED",
            "Pitch delta exceeded safety threshold",
          );
          return;
        }
        if (
          startRoll !== null &&
          Math.abs(sample.rollDeg - startRoll) > this.cfg.maxRollDeltaDeg
        ) {
          void finish(
            "failed",
            "wake_orient.tilt",
            "ERR_USER_HANDLED",
            "Roll delta exceeded safety threshold",
          );
          return;
        }
        if (turnStartedAt === 0) return;

        const signedMoved = (sample.headingDeg - startHeading) * this.cfg.directionPolarity;
        const movedTowardTarget = signedMoved * (targetDeg >= 0 ? 1 : -1);
        const movedAbs = Math.abs(sample.headingDeg - startHeading);
        const elapsed = this.now() - turnStartedAt;
        const driveElapsed = driveStartedAt > 0 ? this.now() - driveStartedAt : 0;

        if (movedTowardTarget >= stopTargetAbs || movedAbs >= absTarget) {
          void finish(
            "turned",
            "wake_orient.done",
            "OK",
            `Turned ${round1(movedAbs)} deg toward ${targetDeg} deg`,
          );
          return;
        }
        if (driveStartedAt > 0 && driveElapsed >= this.cfg.stallDetectMs && movedAbs < this.cfg.stallMinYawDeg) {
          void finish(
            "failed",
            "wake_orient.stall",
            "ERR_BASE_STALLED",
            `Moved ${round1(movedAbs)} deg in ${driveElapsed} ms (< ${this.cfg.stallMinYawDeg} deg)`,
          );
          return;
        }

        const remainingAbs = Math.max(0, absTarget - movedTowardTarget);
        const propSpeed = clamp(
          this.cfg.kp * remainingAbs,
          this.cfg.turnSpeedMin,
          this.cfg.turnSpeedMax,
        );
        const rampRatio =
          this.cfg.softRampMs > 0 ? clamp(elapsed / this.cfg.softRampMs, 0.25, 1.0) : 1.0;
        const rampedMag = Math.round(
          this.cfg.turnSpeedMin + (propSpeed - this.cfg.turnSpeedMin) * rampRatio,
        );
        const nextCmd = dirSign * rampedMag;
        if (
          Math.abs(nextCmd - lastCommandTurn) >= 3 ||
          this.now() - lastCommandAt >= 90
        ) {
          lastCommandTurn = nextCmd;
          lastCommandAt = this.now();
          void lease!.setTurn(nextCmd).catch((err) => {
            const f = extractFailureFields(err, "wake_orient.drive", "ERR_BASE_WRITE_FAILED");
            const isPreempt = f.code.includes("PREEMPTED");
            void finish(
              isPreempt ? "preempted" : "failed",
              isPreempt ? "wake_orient.preempt" : f.stage,
              isPreempt ? "ERR_TURN_PREEMPTED" : f.code,
              f.reason,
            );
          });
        }
      };

      void (async () => {
        try {
          imuSub = await this.options.motion.subscribeHeading({ rateHz: 50 }, onSample);
          const waitStart = this.now();
          while (
            startHeading === null &&
            !settled &&
            this.now() - waitStart < this.cfg.imuWaitTimeoutMs
          ) {
            await new Promise((r) => setTimeout(r, 15));
          }
          if (settled) return;
          if (startHeading === null) {
            await finish(
              "failed",
              "wake_orient.imu",
              "ERR_IMU_TIMEOUT",
              "Timed out waiting for initial IMU heading sample",
            );
            return;
          }
          turnStartedAt = this.now();
          timeoutTimer = setTimeout(() => {
            void finish(
              "failed",
              "wake_orient.timeout",
              "ERR_TURN_TIMEOUT",
              `Turn exceeded ${this.cfg.maxTurnDurationMs} ms safety limit`,
            );
          }, this.cfg.maxTurnDurationMs);

          const initialCmd = dirSign * this.cfg.turnSpeedMin;
          lastCommandTurn = initialCmd;
          lastCommandAt = turnStartedAt;
          await lease!.setTurn(initialCmd);
          if (!settled) {
            driveStartedAt = this.now();
          }
        } catch (err) {
          const f = extractFailureFields(err, "wake_orient.drive", "ERR_TURN_FAILED");
          const isPreempt = f.code.includes("PREEMPTED");
          await finish(
            isPreempt ? "preempted" : "failed",
            isPreempt ? "wake_orient.preempt" : f.stage,
            isPreempt ? "ERR_TURN_PREEMPTED" : f.code,
            f.reason,
          );
        }
      })();
    });
  }
}

import type { LangfuseTracer } from "@super-looi/runtime/telemetry";
import type { MotionBroker } from "../device-motion.js";
import type { MotorizedBaseController } from "./base-controller.js";
import { executeTurnSession } from "./turn-session.js";
import {
  WAKE_TURN_DEFAULTS,
  clampNumber,
  round1,
  type WakeDetectedEvent,
  type WakeDoaTelemetry,
  type WakeOrientationOutcome,
  type WakeTurnConfig,
} from "./types.js";

export { WAKE_TURN_DEFAULTS, type WakeDetectedEvent, type WakeDoaTelemetry, type WakeOrientationOutcome, type WakeTurnConfig };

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
  private wakeEnqueueSeq = 0;
  private externalPreemptSeq = 0;
  private turnGeneration = 0;
  private activeAbortController: AbortController | null = null;
  private activeAbort: ((code: string, reason: string) => Promise<void>) | null = null;
  private activeCancelReason = "";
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
      this.externalPreemptSeq += 1;
      this.turnGeneration += 1;
      this.activeCancelReason = "wake_auto_turn_disabled";
      this.activeAbortController?.abort();
      void this.preemptInternal("wake_auto_turn_disabled");
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isTurning(): boolean {
    return this.activeTurnPromise !== null;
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
    this.externalPreemptSeq += 1;
    await this.preemptInternal(reason);
  }

  private async preemptInternal(reason: string): Promise<void> {
    const PREEMPT_BOUND_MS = 2_000;
    this.turnGeneration += 1;
    this.activeCancelReason = reason;
    this.activeAbortController?.abort();
    const waitBounded = async (promise: Promise<unknown> | null | undefined) => {
      if (!promise) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      promise.catch(() => {});
      try {
        await Promise.race([
          promise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PREEMPT_BOUND_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const abort = this.activeAbort;
    if (abort) {
      await waitBounded(abort("ERR_TURN_PREEMPTED", reason));
    }
    await waitBounded(this.activeTurnPromise);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.externalPreemptSeq += 1;
    this.turnGeneration += 1;
    this.activeCancelReason = "coordinator_closed";
    this.activeAbortController?.abort();
    void this.preemptInternal("coordinator_closed");
  }

  async handleWakeAsync(event: WakeDetectedEvent): Promise<WakeOrientationOutcome> {
    const span = this.options.tracer?.start("voice.wake_orient", "span", undefined, {
      "langfuse.observation.metadata.wakeWord": event.wakeWord,
    });
    const recordAndReturn = (outcome: WakeOrientationOutcome): WakeOrientationOutcome => {
      this.lastOutcome = outcome;
      const doa = event.wakeDoa;
      const hasCleanupErr = Boolean(outcome.stopError || outcome.releaseError);
      span?.end({
        ...(outcome.status === "failed" || hasCleanupErr ? { "langfuse.observation.level": "WARNING" } : {}),
        "langfuse.observation.status_message": outcome.reason,
        "langfuse.observation.metadata.status": outcome.status,
        "langfuse.observation.metadata.stage": outcome.stage,
        "langfuse.observation.metadata.code": outcome.code,
        "langfuse.observation.metadata.reason": outcome.reason,
        ...(outcome.errorCategory
          ? { "langfuse.observation.metadata.errorCategory": outcome.errorCategory }
          : {}),
        "langfuse.observation.metadata.requestedYawDeg": outcome.requestedYawDeg,
        "langfuse.observation.metadata.actualYawDeg": outcome.actualYawDeg,
        "langfuse.observation.metadata.turnDurationMs": outcome.turnDurationMs,
        ...(outcome.wakeToFirstMotorMs !== undefined
          ? { "langfuse.observation.metadata.wakeToFirstMotorMs": outcome.wakeToFirstMotorMs }
          : {}),
        ...(outcome.stopError
          ? {
              "langfuse.observation.metadata.stopErrorStage": outcome.stopError.stage,
              "langfuse.observation.metadata.stopErrorCode": outcome.stopError.code,
              "langfuse.observation.metadata.stopErrorReason": outcome.stopError.reason,
            }
          : {}),
        ...(outcome.releaseError
          ? {
              "langfuse.observation.metadata.releaseErrorStage": outcome.releaseError.stage,
              "langfuse.observation.metadata.releaseErrorCode": outcome.releaseError.code,
              "langfuse.observation.metadata.releaseErrorReason": outcome.releaseError.reason,
            }
          : {}),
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
      const logPayload = {
        wakeWord: event.wakeWord,
        status: outcome.status,
        stage: outcome.stage,
        code: outcome.code,
        reason: outcome.reason,
        requestedYawDeg: outcome.requestedYawDeg,
        actualYawDeg: outcome.actualYawDeg,
        turnDurationMs: outcome.turnDurationMs,
        ...(outcome.wakeToFirstMotorMs !== undefined ? { wakeToFirstMotorMs: outcome.wakeToFirstMotorMs } : {}),
        ...(doa
          ? {
              doa: {
                status: doa.status,
                azimuthDeg: round1(doa.azimuthDeg),
                confidence: Number(doa.confidence.toFixed(3)),
                snrDb: round1(doa.snrDb),
                psr: Number(doa.psr.toFixed(2)),
                inlierRatio: Number(doa.inlierRatio.toFixed(2)),
                computeMs: Number(doa.computeMs.toFixed(2)),
                micGeometrySource: doa.micGeometrySource,
                ...(doa.degradeCode ? { degradeCode: doa.degradeCode } : {}),
                ...(doa.degradeReason ? { degradeReason: doa.degradeReason } : {}),
              },
            }
          : { doa: null }),
      };
      if (outcome.status === "turned" && !hasCleanupErr) {
        console.info("[wake.orient]", logPayload);
      } else {
        console.warn("[wake.orient]", logPayload);
      }
      try {
        this.options.onOutcome?.(outcome);
      } catch {}
      return outcome;
    };

    const skip = (stage: string, code: string, reason: string, requestedYawDeg = 0) =>
      recordAndReturn({
        status: "skipped",
        stage,
        code,
        reason,
        wakeWord: event.wakeWord,
        requestedYawDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });

    if (this.closed) return skip("wake_orient.state", "ERR_COORDINATOR_CLOSED", "WakeOrientationCoordinator is closed");
    if (!this.enabled) return skip("wake_orient.config", "SKIP_DISABLED", "Wake auto-turn is disabled");
    if (this.now() < this.cooldownUntilMs) {
      return skip("wake_orient.cooldown", "SKIP_COOLDOWN", "Post-turn motor cooldown active");
    }

    const myWakeSeq = ++this.wakeEnqueueSeq;
    const myPreemptSeq = this.externalPreemptSeq;
    if (this.activeTurnPromise || this.activeAbort) {
      await this.preemptInternal("secondary_wake_preempt");
    }
    if (this.closed) return skip("wake_orient.state", "ERR_COORDINATOR_CLOSED", "WakeOrientationCoordinator is closed");
    if (!this.enabled) return skip("wake_orient.config", "SKIP_DISABLED", "Wake auto-turn is disabled");
    if (myWakeSeq !== this.wakeEnqueueSeq || myPreemptSeq !== this.externalPreemptSeq) {
      return recordAndReturn({
        status: "preempted",
        stage: "wake_orient.preempt",
        code: "ERR_TURN_PREEMPTED",
        reason: this.activeCancelReason || "Superseded by newer wake or preemption",
        wakeWord: event.wakeWord,
        requestedYawDeg: 0,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }

    const doa = event.wakeDoa;
    if (!doa || doa.status !== "valid") {
      return skip(
        "wake_orient.doa",
        doa?.degradeCode || "ERR_DOA_UNAVAILABLE",
        doa?.degradeReason || "No valid stereo DoA estimate for this wake",
      );
    }

    const targetDeg = round1(clampNumber(doa.azimuthDeg, -this.cfg.maxAngleDeg, this.cfg.maxAngleDeg));
    if (Math.abs(targetDeg) < this.cfg.deadzoneDeg) {
      return skip(
        "wake_orient.deadzone",
        "SKIP_IN_DEADZONE",
        `Estimated azimuth ${targetDeg}° is within ${this.cfg.deadzoneDeg}° deadzone`,
        targetDeg,
      );
    }

    const caps = this.options.base.capabilities();
    if (!caps.canPivot) return skip("wake_orient.base", "ERR_BASE_DISABLED", "Motorized base mode is disabled", targetDeg);
    if (!caps.isConnected) return skip("wake_orient.base", "ERR_BASE_NOT_CONNECTED", "LOOI base is not connected", targetDeg);
    if (!caps.isDocked) return skip("wake_orient.base", "ERR_BASE_NOT_DOCKED", "Phone is not docked on LOOI base", targetDeg);
    if (caps.cliffTriggered) {
      return recordAndReturn({
        status: "failed",
        stage: "wake_orient.hazard",
        code: "ERR_CLIFF_TRIGGERED",
        reason: "Cliff sensor already triggered",
        wakeWord: event.wakeWord,
        requestedYawDeg: targetDeg,
        actualYawDeg: 0,
        turnDurationMs: 0,
      });
    }
    if (this.options.motion.availability() !== "available") {
      return skip("wake_orient.imu", "ERR_IMU_UNAVAILABLE", "6-axis IMU unavailable; blind turn prohibited", targetDeg);
    }

    const turnGen = ++this.turnGeneration;
    const ac = new AbortController();
    this.activeAbortController = ac;
    this.activeCancelReason = "";

    const run = executeTurnSession({
      base: this.options.base,
      motion: this.options.motion,
      cfg: this.cfg,
      now: this.now,
      wakeWord: event.wakeWord,
      targetDeg,
      detectedAtMs: event.detectedAtMs,
      signal: ac.signal,
      isCancelled: () => {
        if (this.closed) return { cancelled: true, code: "ERR_TURN_PREEMPTED", reason: "coordinator_closed" };
        if (!this.enabled) return { cancelled: true, code: "ERR_TURN_PREEMPTED", reason: "wake_auto_turn_disabled" };
        if (ac.signal.aborted || this.turnGeneration !== turnGen) {
          return {
            cancelled: true,
            code: "ERR_TURN_PREEMPTED",
            reason: this.activeCancelReason || "user_preempt",
          };
        }
        return { cancelled: false, code: "", reason: "" };
      },
      registerAbort: (handler) => {
        this.activeAbort = handler;
      },
      onTurnFinished: (durationMs) => {
        if (durationMs > 0) {
          this.cooldownUntilMs = this.now() + this.cfg.postTurnCooldownMs;
        }
      },
      onLateCleanupError: (kind, err) => {
        const prefix = kind === "stop" ? "stopError" : "releaseError";
        const lateSpan = this.options.tracer?.start("voice.wake_orient.late_cleanup", "span", undefined, {
          "langfuse.observation.metadata.wakeWord": event.wakeWord,
        });
        lateSpan?.end({
          "langfuse.observation.level": "WARNING",
          "langfuse.observation.status_message": err.reason,
          [`langfuse.observation.metadata.${prefix}Stage`]: err.stage,
          [`langfuse.observation.metadata.${prefix}Code`]: err.code,
          [`langfuse.observation.metadata.${prefix}Reason`]: err.reason,
        });
      },
    });

    this.activeTurnPromise = run;
    try {
      const outcome = await run;
      return recordAndReturn(outcome);
    } finally {
      if (this.activeTurnPromise === run) {
        this.activeTurnPromise = null;
        this.activeAbort = null;
        this.activeAbortController = null;
      }
    }
  }
}

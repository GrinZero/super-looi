import type { MotionBroker, NativeDeviceMotionSample } from "../device-motion.js";
import type { MotorizedBaseController, PivotLease } from "./base-controller.js";
import {
  clampNumber,
  extractFailureFields,
  round1,
  type WakeCleanupError,
  type WakeOrientationOutcome,
  type WakeTurnConfig,
} from "./types.js";

export interface TurnCancellationState {
  readonly cancelled: boolean;
  readonly code: string;
  readonly reason: string;
}

export interface TurnSessionParams {
  readonly base: MotorizedBaseController;
  readonly motion: MotionBroker;
  readonly cfg: WakeTurnConfig;
  readonly now: () => number;
  readonly wakeWord: string;
  readonly targetDeg: number;
  readonly detectedAtMs?: number;
  readonly signal: AbortSignal;
  readonly isCancelled: () => TurnCancellationState;
  readonly registerAbort: (handler: (code: string, reason: string) => Promise<void>) => void;
  readonly onTurnFinished: (turnDurationMs: number) => void;
  readonly onLateCleanupError?: (kind: "stop" | "release", error: WakeCleanupError) => void;
}

function extractLateReleaseError(err: unknown): WakeCleanupError | undefined {
  const rawReleaseErr = (err as { releaseError?: unknown } | null)?.releaseError;
  if (rawReleaseErr !== undefined && rawReleaseErr !== null) {
    return extractFailureFields(rawReleaseErr, "wake_orient.release", "ERR_LEASE_RELEASE_FAILED");
  }
  const fields = extractFailureFields(err, "wake_orient.lease", "ERR_LEASE_REJECTED");
  if (fields.stage.includes("release") || fields.code.includes("RELEASE")) {
    return fields;
  }
  return undefined;
}

function acquireLeaseWithAbort(
  base: MotorizedBaseController,
  signal: AbortSignal,
  onLateLease: (lease: PivotLease) => void,
  onLateRejection: (err: unknown) => void,
): Promise<{ readonly lease: PivotLease | null; readonly aborted: boolean }> {
  if (signal.aborted) {
    return Promise.resolve({ lease: null, aborted: true });
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      resolve({ lease: null, aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    base.acquirePivotLease({ signal }).then(
      (lease) => {
        signal.removeEventListener("abort", onAbort);
        if (done) {
          // Lease resolved after cancellation: release immediately without ever calling setTurn.
          onLateLease(lease);
          return;
        }
        done = true;
        resolve({ lease, aborted: false });
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (done) {
          onLateRejection(err);
          return;
        }
        done = true;
        reject(err);
      },
    );
  });
}

export async function executeTurnSession(params: TurnSessionParams): Promise<WakeOrientationOutcome> {
  const {
    base,
    motion,
    cfg,
    now,
    wakeWord,
    targetDeg,
    detectedAtMs,
    signal,
    isCancelled,
    registerAbort,
    onTurnFinished,
    onLateCleanupError,
  } = params;

  let lease: PivotLease | null = null;
  let imuSub: { close(): void } | null = null;
  let unsubPreempt: (() => void) | undefined;
  let unsubHazard: (() => void) | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  let settled = false;
  let driveAttempted = false;
  let pendingLateReleaseError: WakeCleanupError | undefined;
  const outcomeBox: { current: WakeOrientationOutcome | null } = { current: null };

  let startHeading: number | null = null;
  let startPitch: number | null = null;
  let startRoll: number | null = null;
  let latestHeading: number | null = null;
  let turnStartedAt = 0;
  let driveStartedAt = 0;
  let firstMotorAt: number | undefined;
  let lastSampleAt = 0;
  let lastCommandTurn = 0;
  let lastCommandAt = 0;

  let resolveOutcome!: (outcome: WakeOrientationOutcome) => void;
  const outcomePromise = new Promise<WakeOrientationOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const releaseDetachedLease = async (detached: PivotLease): Promise<WakeCleanupError | undefined> => {
    try {
      await detached.release();
      return undefined;
    } catch (err) {
      return extractFailureFields(err, "wake_orient.release", "ERR_LEASE_RELEASE_FAILED");
    }
  };

  const finish = async (
    status: WakeOrientationOutcome["status"],
    stage: string,
    code: string,
    reason: string,
    extra?: { readonly errorCategory?: string; readonly releaseError?: WakeCleanupError },
  ): Promise<WakeOrientationOutcome> => {
    if (settled) return outcomeBox.current ?? (await outcomePromise);
    settled = true;
    if (watchdogTimer !== undefined) {
      clearInterval(watchdogTimer);
      watchdogTimer = undefined;
    }
    unsubPreempt?.();
    unsubHazard?.();
    imuSub?.close();
    imuSub = null;

    const CLEANUP_TIMEOUT_MS = 1_500;
    const boundedCleanup = async <T>(work: Promise<T>, label: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      work.catch(() => {});
      try {
        return await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                Object.assign(new Error(`${label} timed out after ${CLEANUP_TIMEOUT_MS}ms`), {
                  code: "ETIMEDOUT",
                }),
              );
            }, CLEANUP_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    let stopError: WakeCleanupError | undefined;
    let releaseError: WakeCleanupError | undefined = extra?.releaseError ?? pendingLateReleaseError;
    const heldLease = lease;
    lease = null;
    if (heldLease) {
      if (driveAttempted) {
        try {
          await boundedCleanup(heldLease.stop(), "Wake orientation base stop");
        } catch (err) {
          stopError = extractFailureFields(err, "wake_orient.stop", "ERR_BASE_STOP_FAILED");
        }
      }
      try {
        const relErr = await boundedCleanup(releaseDetachedLease(heldLease), "Wake orientation lease release");
        releaseError ??= relErr;
      } catch (err) {
        releaseError ??= extractFailureFields(err, "wake_orient.release", "ERR_LEASE_RELEASE_FAILED");
      }
    }

    const turnDurationMs = turnStartedAt > 0 ? Math.max(0, now() - turnStartedAt) : 0;
    const rawYaw =
      startHeading !== null && latestHeading !== null
        ? round1((latestHeading - startHeading) * cfg.headingPolarity)
        : 0;
    const actualYawDeg = Object.is(rawYaw, -0) ? 0 : rawYaw;
    const wakeToFirstMotorMs =
      firstMotorAt !== undefined && detectedAtMs !== undefined && Number.isFinite(detectedAtMs)
        ? Math.max(0, round1(firstMotorAt - detectedAtMs))
        : undefined;
    if (turnDurationMs > 0) {
      onTurnFinished(turnDurationMs);
    }

    let finalStatus = status;
    let finalStage = stage;
    let finalCode = code;
    let finalReason = reason;
    if (stopError && (finalStatus === "turned" || finalStatus === "preempted")) {
      finalStatus = "failed";
      finalStage = stopError.stage;
      finalCode = stopError.code;
      finalReason =
        status === "turned"
          ? `Turn completed (${actualYawDeg} deg) but base stop failed: ${stopError.reason}`
          : `Turn preempted (${reason}) but base stop failed: ${stopError.reason}`;
    } else if (releaseError && finalStatus === "turned") {
      finalStatus = "failed";
      finalStage = releaseError.stage;
      finalCode = releaseError.code;
      finalReason = `Turn completed (${actualYawDeg} deg) but lease release failed: ${releaseError.reason}`;
    }

    const outcome: WakeOrientationOutcome = {
      status: finalStatus,
      stage: finalStage,
      code: finalCode,
      reason: finalReason,
      ...(extra?.errorCategory ? { errorCategory: extra.errorCategory } : {}),
      wakeWord,
      requestedYawDeg: targetDeg,
      actualYawDeg,
      turnDurationMs,
      ...(wakeToFirstMotorMs !== undefined ? { wakeToFirstMotorMs } : {}),
      ...(stopError ? { stopError } : {}),
      ...(releaseError ? { releaseError } : {}),
    };
    outcomeBox.current = outcome;
    resolveOutcome(outcome);
    return outcome;
  };

  registerAbort(async (code, reason) => {
    await finish("preempted", "wake_orient.preempt", code, reason);
  });

  const reportLateReleaseError = (relErr: WakeCleanupError) => {
    if (outcomeBox.current || settled) {
      onLateCleanupError?.("release", relErr);
      return;
    }
    pendingLateReleaseError ??= relErr;
  };

  try {
    const acquired = await acquireLeaseWithAbort(
      base,
      signal,
      (lateLease) => {
        void releaseDetachedLease(lateLease).then((lateRelErr) => {
          if (lateRelErr) {
            reportLateReleaseError(lateRelErr);
          }
        });
      },
      (lateErr) => {
        const lateRelErr = extractLateReleaseError(lateErr);
        if (lateRelErr) {
          reportLateReleaseError(lateRelErr);
        }
      },
    );
    if (settled || acquired.aborted || isCancelled().cancelled) {
      if (settled) {
        if (acquired.lease) {
          const lateRelErr = await releaseDetachedLease(acquired.lease);
          if (lateRelErr) {
            if (outcomeBox.current) {
              outcomeBox.current = {
                ...outcomeBox.current,
                releaseError: outcomeBox.current.releaseError ?? lateRelErr,
              };
            } else {
              onLateCleanupError?.("release", lateRelErr);
            }
          }
        }
        return outcomeBox.current ?? (await outcomePromise);
      }
      if (acquired.lease) {
        lease = acquired.lease;
      }
      const c = isCancelled();
      return await finish(
        "preempted",
        "wake_orient.preempt",
        c.cancelled ? c.code : "ERR_TURN_PREEMPTED",
        c.cancelled ? c.reason : "Wake turn cancelled during lease acquisition",
      );
    }
    lease = acquired.lease!;
  } catch (err) {
    const postHazardReleaseErr = (err as { releaseError?: WakeCleanupError } | null)?.releaseError;
    const c = isCancelled();
    if (c.cancelled) {
      return await finish("preempted", "wake_orient.preempt", c.code, c.reason, {
        releaseError: postHazardReleaseErr,
      });
    }
    const f = extractFailureFields(err, "wake_orient.lease", "ERR_LEASE_REJECTED");
    const status = f.code.includes("PREEMPTED")
      ? "preempted"
      : f.code === "ERR_CLIFF_TRIGGERED" || f.stage === "wake_orient.hazard"
        ? "failed"
        : "skipped";
    return await finish(status, f.stage, f.code, f.reason, { releaseError: postHazardReleaseErr });
  }

  unsubPreempt = lease.onPreempted((preemptReason) => {
    void finish("preempted", "wake_orient.preempt", "ERR_TURN_PREEMPTED", `Preempted by ${preemptReason}`);
  });
  unsubHazard = lease.onHazard((hazard) => {
    void finish("failed", "wake_orient.hazard", hazard.code, hazard.reason);
  });

  const dirSign = (targetDeg >= 0 ? 1 : -1) * cfg.directionPolarity;
  const absTarget = Math.abs(targetDeg);
  const stopTargetAbs = Math.max(cfg.stopToleranceDeg, absTarget - cfg.brakeMarginDeg);

  const onSample = (sample: NativeDeviceMotionSample) => {
    if (settled) return;
    lastSampleAt = now();
    if (startHeading === null) {
      startHeading = sample.headingDeg;
      startPitch = sample.pitchDeg;
      startRoll = sample.rollDeg;
    }
    latestHeading = sample.headingDeg;

    if (startPitch !== null && Math.abs(sample.pitchDeg - startPitch) > cfg.maxPitchDeltaDeg) {
      void finish("failed", "wake_orient.tilt", "ERR_USER_HANDLED", "Pitch delta exceeded safety threshold");
      return;
    }
    if (startRoll !== null && Math.abs(sample.rollDeg - startRoll) > cfg.maxRollDeltaDeg) {
      void finish("failed", "wake_orient.tilt", "ERR_USER_HANDLED", "Roll delta exceeded safety threshold");
      return;
    }
    if (turnStartedAt === 0 || !lease) return;

    const signedMoved =
      (sample.headingDeg - startHeading) * cfg.headingPolarity * cfg.directionPolarity;
    const movedTowardTarget = signedMoved * (targetDeg >= 0 ? 1 : -1);
    const movedAbs = Math.abs(sample.headingDeg - startHeading);
    const elapsed = now() - turnStartedAt;
    const driveElapsed = driveStartedAt > 0 ? now() - driveStartedAt : 0;

    if (movedTowardTarget >= stopTargetAbs || movedAbs >= absTarget) {
      void finish("turned", "wake_orient.done", "OK", `Turned ${round1(movedAbs)} deg toward ${targetDeg} deg`);
      return;
    }
    if (driveStartedAt > 0 && driveElapsed >= cfg.stallDetectMs && movedAbs < cfg.stallMinYawDeg) {
      void finish(
        "failed",
        "wake_orient.stall",
        "ERR_BASE_STALLED",
        `Moved ${round1(movedAbs)} deg in ${driveElapsed} ms (< ${cfg.stallMinYawDeg} deg)`,
      );
      return;
    }

    const remainingAbs = Math.max(0, absTarget - movedTowardTarget);
    const propSpeed = clampNumber(cfg.kp * remainingAbs, cfg.turnSpeedMin, cfg.turnSpeedMax);
    const rampRatio = cfg.softRampMs > 0 ? clampNumber(elapsed / cfg.softRampMs, 0.25, 1.0) : 1.0;
    const rampedMag = Math.round(cfg.turnSpeedMin + (propSpeed - cfg.turnSpeedMin) * rampRatio);
    const nextCmd = dirSign * rampedMag;
    if (Math.abs(nextCmd - lastCommandTurn) >= 3 || now() - lastCommandAt >= 90) {
      lastCommandTurn = nextCmd;
      lastCommandAt = now();
      void lease.setTurn(nextCmd).catch((err) => {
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

  const raceWithAbortAndTimeout = async <T>(
    work: Promise<T>,
    timeoutMs: number,
    timeoutStage: string,
    timeoutCode: string,
    timeoutMessage: string,
  ): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    work.catch(() => {});
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            const c = isCancelled();
            reject(Object.assign(new Error(c.reason), { stage: "wake_orient.preempt", code: c.code }));
          };
          if (isCancelled().cancelled) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(() => {
            reject(Object.assign(new Error(timeoutMessage), { stage: timeoutStage, code: timeoutCode }));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  };

  try {
    const subscribePromise = motion.subscribeHeading(
      {
        rateHz: 50,
        onError: (err) => {
          const f = extractFailureFields(err, "wake_orient.imu", "ERR_IMU_STREAM_LOST");
          void finish("failed", f.stage, f.code, f.reason, { errorCategory: "stream_lost" });
        },
      },
      onSample,
    );
    void subscribePromise.then(
      (lateSub) => {
        if (settled || isCancelled().cancelled) {
          lateSub.close();
        }
      },
      () => {},
    );
    const sub = await raceWithAbortAndTimeout(
      subscribePromise,
      Math.max(500, cfg.imuWaitTimeoutMs),
      "wake_orient.imu",
      "ERR_IMU_TIMEOUT",
      `Timed out subscribing to IMU heading after ${cfg.imuWaitTimeoutMs}ms`,
    );
    if (settled || isCancelled().cancelled) {
      sub.close();
      if (!settled) {
        const c = isCancelled();
        await finish("preempted", "wake_orient.preempt", c.code, c.reason);
      }
      return await outcomePromise;
    }
    imuSub = sub;

    const waitStart = now();
    while (startHeading === null && !settled && !isCancelled().cancelled && now() - waitStart < cfg.imuWaitTimeoutMs) {
      await new Promise((r) => setTimeout(r, 10));
    }
    if (settled) return await outcomePromise;
    if (isCancelled().cancelled) {
      const c = isCancelled();
      return await finish("preempted", "wake_orient.preempt", c.code, c.reason);
    }
    if (startHeading === null) {
      return await finish(
        "failed",
        "wake_orient.imu",
        "ERR_IMU_TIMEOUT",
        "Timed out waiting for initial IMU heading sample",
      );
    }

    const preDriveHazard = lease.checkHazard?.();
    if (preDriveHazard) {
      return await finish("failed", "wake_orient.hazard", preDriveHazard.code, preDriveHazard.reason);
    }
    if (base.capabilities().cliffTriggered) {
      return await finish("failed", "wake_orient.hazard", "ERR_CLIFF_TRIGGERED", "Cliff sensor already triggered");
    }

    turnStartedAt = now();
    if (lastSampleAt > 0 && turnStartedAt - lastSampleAt >= cfg.imuStaleTimeoutMs) {
      return await finish(
        "failed",
        "wake_orient.imu",
        "ERR_IMU_STALE",
        `IMU sample stream stalled (${turnStartedAt - lastSampleAt} ms >= ${cfg.imuStaleTimeoutMs} ms)`,
      );
    }
    watchdogTimer = setInterval(() => {
      if (settled) return;
      const c = isCancelled();
      if (c.cancelled) {
        void finish("preempted", "wake_orient.preempt", c.code, c.reason);
        return;
      }
      const currentNow = now();
      if (currentNow - lastSampleAt >= cfg.imuStaleTimeoutMs) {
        void finish(
          "failed",
          "wake_orient.imu",
          "ERR_IMU_STALE",
          `IMU sample stream stalled (${currentNow - lastSampleAt} ms >= ${cfg.imuStaleTimeoutMs} ms)`,
        );
        return;
      }
      if (driveStartedAt > 0) {
        const driveElapsed = currentNow - driveStartedAt;
        const movedAbs =
          startHeading !== null && latestHeading !== null ? Math.abs(latestHeading - startHeading) : 0;
        if (driveElapsed >= cfg.stallDetectMs && movedAbs < cfg.stallMinYawDeg) {
          void finish(
            "failed",
            "wake_orient.stall",
            "ERR_BASE_STALLED",
            `Moved ${round1(movedAbs)} deg in ${driveElapsed} ms (< ${cfg.stallMinYawDeg} deg)`,
          );
          return;
        }
      }
      if (currentNow - turnStartedAt >= cfg.maxTurnDurationMs) {
        void finish(
          "failed",
          "wake_orient.timeout",
          "ERR_TURN_TIMEOUT",
          `Turn exceeded ${cfg.maxTurnDurationMs} ms safety limit`,
        );
      }
    }, 10);
    (watchdogTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();

    const initialCmd = dirSign * cfg.turnSpeedMin;
    firstMotorAt = now();
    lastCommandTurn = initialCmd;
    lastCommandAt = firstMotorAt;
    driveAttempted = true;
    await raceWithAbortAndTimeout(
      lease.setTurn(initialCmd),
      Math.max(500, Math.min(2_000, cfg.maxTurnDurationMs)),
      "wake_orient.drive",
      "ERR_TURN_TIMEOUT",
      "Timed out sending initial turn command to base",
    );
    if (!settled) {
      driveStartedAt = now();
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
  return outcomeBox.current ?? (await outcomePromise);
}

import type {
  BodyCliffState,
  PluginBodyCapability,
  PluginFailure,
  PluginVisionCapability,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type {
  AcquirePersonTrackingOptions,
  PersonTrackingFrame,
  PersonTrackingSubscription,
  TabletopCalibrationProfile,
  TabletopServoActuator,
} from "../contracts.js";

export function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

export function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

export function extractMotionFailure(
  error: unknown,
  fallbackStage: string,
  fallbackCode: string,
): PluginFailure {
  return extractPluginFailure(error, fallbackStage, fallbackCode);
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function emergencyStopServo(servo: TabletopServoActuator): Promise<void> {
  try {
    if (typeof servo.stopNow === "function") {
      await servo.stopNow();
    } else {
      await servo.setDriveVector(0, 0);
    }
  } catch {
    // Best-effort stop during preemption or dock disconnect
  }
}

export function createLinkedAbortController(parent?: AbortSignal): {
  readonly controller: AbortController;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  if (!parent) {
    return { controller, dispose: () => {} };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, dispose: () => {} };
  }
  const onParentAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onParentAbort, { once: true });
  return {
    controller,
    dispose: () => parent.removeEventListener("abort", onParentAbort),
  };
}

export function checkPreMotionCliff(
  body: PluginBodyCapability | undefined,
  stage: string,
): PluginFailure | null {
  const cliff = body?.latestCliffState?.();
  if (cliff?.anyTriggered) {
    return {
      stage,
      code: "ERR_CLIFF_TRIGGERED",
      reason: `Table edge / cliff sensor already triggered (${cliff.rawHex})`,
    };
  }
  return null;
}

export function attachBodyHazardGuard(
  body: PluginBodyCapability | undefined,
  servo: TabletopServoActuator,
  onHazard: (failure: PluginFailure, cliff?: BodyCliffState) => void,
): () => void {
  const unsubs: Array<() => void> = [];

  unsubs.push(
    servo.onPreempted((reason) => {
      onHazard({
        stage: "tabletop.motion.preempt",
        code: reason === "undocked" ? "ERR_BASE_UNDOCKED" : "ERR_TURN_PREEMPTED",
        reason: `Servo lease preempted (${reason})`,
      });
    }),
  );

  if (body?.subscribeSensorPackets) {
    const unsubPkt = body.subscribeSensorPackets((pkt) => {
      if (pkt.kind === "cliff" && pkt.cliff?.anyTriggered) {
        onHazard(
          {
            stage: "tabletop.motion.cliff",
            code: "ERR_CLIFF_TRIGGERED",
            reason: `Cliff sensor triggered (${pkt.rawHex})`,
          },
          pkt.cliff,
        );
      } else if (pkt.kind === "dock" && pkt.docked === false) {
        onHazard({
          stage: "tabletop.motion.dock",
          code: "ERR_BASE_UNDOCKED",
          reason: "Phone undocked from LOOI base during motion",
        });
      }
    });
    unsubs.push(() => {
      void unsubPkt();
    });
  }

  if (body?.subscribeStatus) {
    const unsubStatus = body.subscribeStatus((status) => {
      if (!status.connected && !status.simulation) {
        onHazard({
          stage: "tabletop.motion.ble",
          code: "ERR_BASE_DISCONNECTED",
          reason: "LOOI base BLE disconnected during motion",
        });
      } else if (!status.isDocked && !status.simulation) {
        onHazard({
          stage: "tabletop.motion.dock",
          code: "ERR_BASE_UNDOCKED",
          reason: "Phone undocked from LOOI base during motion",
        });
      }
    });
    unsubs.push(() => {
      void unsubStatus();
    });
  }

  return () => {
    for (const fn of unsubs) {
      try {
        fn();
      } catch {}
    }
  };
}

/**
 * Brief pulsed visual micro-polish after an IMU turn arrives near a seat bearing.
 * Independently guarded by cliff/dock/preempt listeners and a single-pulse mutex.
 */
export async function refineFaceAlignmentWithGuard(params: {
  readonly vision: PluginVisionCapability | undefined;
  readonly body: PluginBodyCapability | undefined;
  readonly acquireTracking: (
    options: AcquirePersonTrackingOptions,
    listener: (frame: PersonTrackingFrame) => void,
  ) => Promise<PersonTrackingSubscription>;
  readonly servo: TabletopServoActuator;
  readonly calibration: TabletopCalibrationProfile;
  readonly timeoutMs: number;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly onFaceFrame?: (frame: PersonTrackingFrame) => void;
}): Promise<{ readonly aligned: boolean; readonly hazardFailure?: PluginFailure }> {
  const { vision, body, acquireTracking, servo, calibration, timeoutMs, now, signal, onFaceFrame } = params;
  if (signal?.aborted) return { aligned: false };
  if (!vision || vision.permissionStatus() !== "granted") return { aligned: false };

  const preCliff = checkPreMotionCliff(body, "tabletop.refine.cliff");
  if (preCliff) return { aligned: false, hazardFailure: preCliff };

  const linked = createLinkedAbortController(signal);
  const localSignal = linked.controller.signal;
  let aligned = false;
  let stableFrames = 0;
  let pulseInFlight = false;
  let hazardFailure: PluginFailure | undefined;
  let camSub: PersonTrackingSubscription | null = null;
  const startedAt = now();

  let doneResolve!: () => void;
  const donePromise = new Promise<void>((r) => {
    doneResolve = r;
  });
  let closed = false;
  const finish = (hazard?: PluginFailure) => {
    if (closed) return;
    closed = true;
    if (hazard) hazardFailure = hazard;
    linked.controller.abort();
    void emergencyStopServo(servo).finally(doneResolve);
  };

  const onLocalAbort = () => finish();
  localSignal.addEventListener("abort", onLocalAbort, { once: true });

  const unsubHazard = attachBodyHazardGuard(body, servo, (failure) => {
    finish(failure);
  });

  const timeout = setTimeout(() => finish(), Math.max(250, timeoutMs));
  (timeout as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();

  try {
    camSub = await acquireTracking(
      { maxFps: 8, maxDimension: 320, smoothingAlpha: 0.5 },
      (frame) => {
        if (closed || localSignal.aborted) return;
        onFaceFrame?.(frame);
        if (!frame.primaryTarget || frame.faceCount > 2) {
          if (!pulseInFlight) {
            void emergencyStopServo(servo);
          }
          return;
        }
        const offsetX = frame.primaryTarget.offsetX;
        const offsetY = frame.primaryTarget.offsetY;
        void servo.setHeadDegrees(Math.round(clamp(58 - offsetY * 12, 34, 76))).catch(() => {});

        if (Math.abs(offsetX) <= 0.085) {
          stableFrames += 1;
          void emergencyStopServo(servo);
          if (stableFrames >= 2 || now() - startedAt >= 350) {
            aligned = true;
            finish();
          }
          return;
        }
        stableFrames = 0;
        if (pulseInFlight) return;
        pulseInFlight = true;
        const minRefineTurn = Math.max(20, calibration.deadzoneTurn + 2);
        const maxRefineTurn = Math.min(92, Math.max(34, minRefineTurn + 12));
        const mag = Math.round(
          clamp(
            minRefineTurn + Math.abs(offsetX) * (maxRefineTurn - minRefineTurn),
            minRefineTurn,
            maxRefineTurn,
          ),
        );
        const turnCmd = (offsetX >= 0 ? 1 : -1) * calibration.cwTurnSign * mag;
        const pulseMs = Math.round(clamp(Math.abs(offsetX) * 140, 45, 95));
        void servo
          .setDriveVector(0, turnCmd)
          .then(() => abortableSleep(pulseMs, localSignal))
          .then(() => {
            if (!closed) return emergencyStopServo(servo);
          })
          .catch((error) => {
            finish(extractMotionFailure(error, "tabletop.refine.drive", "ERR_BASE_WRITE_FAILED"));
          })
          .finally(() => {
            pulseInFlight = false;
          });
      },
    );
    await donePromise;
    return { aligned, ...(hazardFailure ? { hazardFailure } : {}) };
  } catch (error) {
    return {
      aligned: false,
      hazardFailure: extractMotionFailure(error, "tabletop.refine", "ERR_FACE_REFINE_FAILED"),
    };
  } finally {
    clearTimeout(timeout);
    localSignal.removeEventListener("abort", onLocalAbort);
    linked.dispose();
    unsubHazard();
    if (camSub) await Promise.resolve(camSub.release()).catch(() => {});
    await emergencyStopServo(servo);
  }
}

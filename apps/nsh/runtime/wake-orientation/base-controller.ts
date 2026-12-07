import type { BodyRuntime } from "../body.js";
import { extractFailureFields } from "./types.js";

export interface MotorizedBaseCapabilities {
  readonly canPivot: boolean;
  readonly isConnected: boolean;
  readonly isDocked: boolean;
  readonly cliffTriggered?: boolean;
}

export interface PivotHazardEvent {
  readonly code: string;
  readonly reason: string;
}

export interface PivotLease {
  setTurn(turn: number): Promise<void>;
  stop(): Promise<void>;
  onPreempted(listener: (reason: string) => void): () => void;
  onHazard(listener: (hazard: PivotHazardEvent) => void): () => void;
  checkHazard?(): PivotHazardEvent | null;
  release(): Promise<void>;
}

/**
 * Decoupled host interface for motorized pivot control during wake orientation.
 * Implementations enforce speed=0 pure rotation and immediate hazard/preemption reporting.
 */
export interface MotorizedBaseController {
  capabilities(): MotorizedBaseCapabilities;
  acquirePivotLease(options?: { readonly signal?: AbortSignal }): Promise<PivotLease>;
}

function clampTurn(turn: number): number {
  if (!Number.isFinite(turn)) return 0;
  return Math.max(-127, Math.min(127, Math.round(turn)));
}

/** Adapts `BodyRuntime` (`wake_orientation` host servo priority) to `MotorizedBaseController`. */
export class LooiBodyAdapter implements MotorizedBaseController {
  constructor(private readonly body: BodyRuntime) {}

  private currentHazard(): PivotHazardEvent | null {
    const cliff = this.body.latestCliffState();
    if (cliff?.anyTriggered) {
      return {
        code: "ERR_CLIFF_TRIGGERED",
        reason: `Cliff sensor already triggered (${cliff.rawHex})`,
      };
    }
    const snap = this.body.status();
    if (!snap.connected) {
      return {
        code: "ERR_BASE_DISCONNECTED",
        reason: "LOOI base BLE disconnected",
      };
    }
    if (!snap.isDocked) {
      return {
        code: "ERR_BASE_UNDOCKED",
        reason: "Phone undocked from LOOI base",
      };
    }
    return null;
  }

  capabilities(): MotorizedBaseCapabilities {
    const snap = this.body.status();
    const cliff = this.body.latestCliffState();
    return {
      canPivot: snap.mode !== "disabled",
      isConnected: snap.connected,
      isDocked: snap.isDocked,
      cliffTriggered: cliff?.anyTriggered === true,
    };
  }

  async acquirePivotLease(options?: { readonly signal?: AbortSignal }): Promise<PivotLease> {
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("Pivot lease acquisition aborted"), {
        stage: "wake_orient.lease",
        code: "ERR_TURN_PREEMPTED",
      });
    }
    const preCliff = this.body.latestCliffState();
    if (preCliff?.anyTriggered) {
      throw Object.assign(new Error(`Cliff sensor already triggered (${preCliff.rawHex})`), {
        stage: "wake_orient.hazard",
        code: "ERR_CLIFF_TRIGGERED",
        reason: `Cliff sensor already triggered (${preCliff.rawHex})`,
      });
    }

    const servo = await this.body.acquireHostServo({
      holderId: "host:wake_orientation",
      priority: "wake_orientation",
    });

    let released = false;
    let preemptedByHost = false;
    let stopped = false;
    const hazardListeners = new Set<(hazard: PivotHazardEvent) => void>();
    const emitHazard = (code: string, reason: string) => {
      if (released) return;
      for (const listener of hazardListeners) {
        try {
          listener({ code, reason });
        } catch {
          // Isolate hazard listener failures.
        }
      }
    };

    const unsubStatus = this.body.subscribeStatus((next) => {
      if (!next.connected) {
        emitHazard("ERR_BASE_DISCONNECTED", "LOOI base BLE disconnected during wake turn");
      } else if (!next.isDocked) {
        emitHazard("ERR_BASE_UNDOCKED", "Phone undocked from LOOI base during wake turn");
      }
    });

    const unsubPackets = this.body.subscribeSensorPackets((pkt) => {
      if (pkt.kind === "cliff" && pkt.cliff?.anyTriggered) {
        emitHazard("ERR_CLIFF_TRIGGERED", `Cliff sensor triggered (${pkt.rawHex})`);
      } else if (pkt.kind === "dock" && pkt.docked === false) {
        emitHazard("ERR_BASE_UNDOCKED", "Dock notification reported undocked (0x06)");
      }
    });

    const unsubPreemptTrack = servo.onPreempted(() => {
      preemptedByHost = true;
    });

    const cleanupSubs = () => {
      unsubStatus();
      unsubPackets();
      unsubPreemptTrack();
      hazardListeners.clear();
    };

    // Re-check cliff and connection state AFTER subscribing to eliminate check-then-subscribe races.
    const postHazard = this.currentHazard();
    if (options?.signal?.aborted || postHazard) {
      cleanupSubs();
      let releaseError: ReturnType<typeof extractFailureFields> | undefined;
      try {
        await servo.release();
      } catch (err) {
        releaseError = extractFailureFields(err, "wake_orient.release", "ERR_LEASE_RELEASE_FAILED");
      }
      if (options?.signal?.aborted) {
        throw Object.assign(new Error("Pivot lease acquisition aborted"), {
          stage: "wake_orient.lease",
          code: "ERR_TURN_PREEMPTED",
          ...(releaseError ? { releaseError } : {}),
        });
      }
      throw Object.assign(new Error(postHazard!.reason), {
        stage: "wake_orient.hazard",
        code: postHazard!.code,
        reason: postHazard!.reason,
        ...(releaseError ? { releaseError } : {}),
      });
    }

    return {
      setTurn: async (turn: number) => {
        if (released || stopped) return;
        await servo.setDriveVector(0, clampTurn(turn));
      },
      stop: async () => {
        if (released || preemptedByHost) return;
        stopped = true;
        try {
          if (typeof servo.stopNow === "function") {
            await servo.stopNow();
          } else {
            await servo.setDriveVector(0, 0);
          }
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code === "ERR_BODY_SERVO_PREEMPTED" || code === "ERR_BODY_SERVO_RELEASED") {
            preemptedByHost = true;
            return;
          }
          throw err;
        }
      },
      onPreempted: (listener) => servo.onPreempted((reason) => listener(reason)),
      onHazard: (listener) => {
        if (released) return () => {};
        hazardListeners.add(listener);
        return () => {
          hazardListeners.delete(listener);
        };
      },
      checkHazard: () => this.currentHazard(),
      release: async () => {
        if (released) return;
        released = true;
        cleanupSubs();
        await servo.release();
      },
    };
  }
}

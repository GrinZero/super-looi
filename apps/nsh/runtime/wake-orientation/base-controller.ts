import type { BodyRuntime } from "../body.js";

export interface MotorizedBaseCapabilities {
  readonly canPivot: boolean;
  readonly isConnected: boolean;
  readonly isDocked: boolean;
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

  capabilities(): MotorizedBaseCapabilities {
    const snap = this.body.status();
    return {
      canPivot: snap.mode !== "disabled",
      isConnected: snap.connected,
      isDocked: snap.isDocked,
    };
  }

  async acquirePivotLease(options?: { readonly signal?: AbortSignal }): Promise<PivotLease> {
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("Pivot lease acquisition aborted"), {
        stage: "wake_orient.lease",
        code: "ERR_TURN_PREEMPTED",
      });
    }

    const servo = await this.body.acquireHostServo({
      holderId: "host:wake_orientation",
      priority: "wake_orientation",
    });

    let released = false;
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
        emitHazard("ERR_BASE_CLIFF", `Cliff sensor triggered (${pkt.rawHex})`);
      } else if (pkt.kind === "dock" && pkt.docked === false) {
        emitHazard("ERR_BASE_UNDOCKED", "Dock notification reported undocked (0x06)");
      }
    });

    const onAbort = () => {
      void servo.setDriveVector(0, 0).catch(() => {});
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanupSubs = () => {
      options?.signal?.removeEventListener("abort", onAbort);
      unsubStatus();
      unsubPackets();
      hazardListeners.clear();
    };

    return {
      setTurn: async (turn: number) => {
        if (released) return;
        await servo.setDriveVector(0, clampTurn(turn));
      },
      stop: async () => {
        if (released) return;
        await servo.setDriveVector(0, 0).catch(() => {});
      },
      onPreempted: (listener) => servo.onPreempted((reason) => listener(reason)),
      onHazard: (listener) => {
        if (released) return () => {};
        hazardListeners.add(listener);
        return () => {
          hazardListeners.delete(listener);
        };
      },
      release: async () => {
        if (released) return;
        released = true;
        cleanupSubs();
        await servo.release().catch(() => {});
      },
    };
  }
}

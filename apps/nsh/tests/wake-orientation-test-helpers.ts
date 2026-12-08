import type { NativeDeviceMotionPort, NativeDeviceMotionSample } from "../runtime/device-motion.js";
import type { MotorizedBaseController, PivotLease } from "../runtime/wake-orientation/base-controller.js";
import type { WakeDoaTelemetry } from "../runtime/wake-orientation/coordinator.js";
import type { Vault } from "../runtime/vault.js";

export function createTestVault(initial: Record<string, string> = {}): Vault {
  const map = new Map(Object.entries(initial));
  return {
    get: (k) => map.get(k) ?? "",
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

export function validDoa(azimuthDeg: number): WakeDoaTelemetry {
  return {
    status: "valid",
    azimuthDeg,
    confidence: 0.9,
    snrDb: 20,
    psr: 9.5,
    inlierRatio: 0.92,
    computeMs: 1.8,
    micGeometrySource: "android_mic_info",
    degradeCode: "",
    degradeReason: "",
  };
}

export class RegressionMotionPort implements NativeDeviceMotionPort {
  public available = true;
  public activeSessions = 0;
  public startDelayMs = 0;
  public stopAfterSamples: number | null = null;
  public failNextReadError: Error | null = null;
  public sample: NativeDeviceMotionSample = {
    seq: 1,
    headingDeg: 0,
    deltaDeg: 0,
    yawDeg: 0,
    pitchDeg: 55,
    rollDeg: 0,
    qw: 1,
    qx: 0,
    qy: 0,
    qz: 0,
    monotonicMs: 0,
    sensorKind: "game_rotation_vector",
    accuracy: 3,
  };
  private timer: ReturnType<typeof setInterval> | null = null;
  private delivered = 0;
  private waiters: Array<() => void> = [];
  private onTick?: (dtMs: number) => void;

  setTickHook(hook?: (dtMs: number) => void): void {
    this.onTick = hook;
  }

  private wakeWaiters(): void {
    for (const wake of this.waiters.splice(0)) wake();
  }

  availability(): string {
    return this.available ? "available" : "unavailable";
  }

  async startSession(rateHz: number, sessionId: string): Promise<string> {
    if (this.startDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.startDelayMs));
    }
    this.activeSessions += 1;
    this.delivered = 0;
    const stepMs = Math.max(10, Math.round(1000 / Math.max(10, rateHz)));
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (this.stopAfterSamples !== null && this.delivered >= this.stopAfterSamples) {
        return;
      }
      this.delivered += 1;
      this.sample = {
        ...this.sample,
        seq: this.sample.seq + 1,
        monotonicMs: this.sample.monotonicMs + stepMs,
      };
      this.onTick?.(stepMs);
      this.wakeWaiters();
    }, stepMs);
    (this.timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
    return sessionId;
  }

  status(): string {
    return this.activeSessions > 0 ? "running" : "idle";
  }

  latestSample(): NativeDeviceMotionSample | null {
    return this.sample;
  }

  async readNextSample(_sessionId: string, afterSeq: number): Promise<NativeDeviceMotionSample> {
    while (this.activeSessions > 0 && this.sample.seq <= afterSeq && !this.failNextReadError) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    if (this.failNextReadError) {
      const err = this.failNextReadError;
      this.failNextReadError = null;
      throw err;
    }
    if (this.activeSessions <= 0) {
      throw Object.assign(new Error("Session stopped"), { code: "ERR_DEVICE_MOTION_SESSION_CLOSED" });
    }
    return this.sample;
  }

  triggerWaiters(): void {
    this.wakeWaiters();
  }

  resetHeading(_id: string, headingDeg: number): NativeDeviceMotionSample | null {
    this.sample = { ...this.sample, headingDeg };
    return this.sample;
  }

  stopSession(): void {
    this.activeSessions = Math.max(0, this.activeSessions - 1);
    if (this.activeSessions === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.wakeWaiters();
  }

  setForeground(): void {}

  stopAll(): void {
    this.activeSessions = 0;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.wakeWaiters();
  }
}

export function createFakeBase(overrides: Partial<PivotLease> = {}): {
  base: MotorizedBaseController;
  setTurnCalls: number[];
  stopCalls: number;
  releaseCalls: number;
  resolvePendingLease: (lease?: PivotLease) => void;
  setPendingLeaseMode: (pending: boolean) => void;
} {
  const state = {
    setTurnCalls: [] as number[],
    stopCalls: 0,
    releaseCalls: 0,
    pending: false,
    resolver: null as ((lease: PivotLease) => void) | null,
  };
  const makeLease = (): PivotLease => ({
    setTurn: async (turn) => {
      state.setTurnCalls.push(turn);
      await overrides.setTurn?.(turn);
    },
    stop: async () => {
      state.stopCalls += 1;
      await overrides.stop?.();
    },
    onPreempted: (l) => overrides.onPreempted?.(l) ?? (() => {}),
    onHazard: (l) => overrides.onHazard?.(l) ?? (() => {}),
    checkHazard: overrides.checkHazard,
    release: async () => {
      state.releaseCalls += 1;
      await overrides.release?.();
    },
  });
  const base: MotorizedBaseController = {
    capabilities: () => ({ canPivot: true, isConnected: true, isDocked: true }),
    acquirePivotLease: () => {
      if (!state.pending) return Promise.resolve(makeLease());
      return new Promise<PivotLease>((resolve) => {
        state.resolver = resolve;
      });
    },
  };
  return {
    base,
    get setTurnCalls() {
      return state.setTurnCalls;
    },
    get stopCalls() {
      return state.stopCalls;
    },
    get releaseCalls() {
      return state.releaseCalls;
    },
    setPendingLeaseMode: (p: boolean) => {
      state.pending = p;
    },
    resolvePendingLease: (custom?: PivotLease) => {
      state.resolver?.(custom ?? makeLease());
      state.resolver = null;
    },
  };
}

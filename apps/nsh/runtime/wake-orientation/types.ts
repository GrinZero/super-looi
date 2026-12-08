export interface WakeDoaTelemetry {
  readonly status: string;
  readonly azimuthDeg: number;
  readonly confidence: number;
  readonly snrDb: number;
  readonly psr: number;
  readonly inlierRatio: number;
  readonly computeMs: number;
  readonly micGeometrySource: string;
  readonly degradeCode: string;
  readonly degradeReason: string;
}

export interface WakeDetectedEvent {
  readonly wakeWord: string;
  readonly wakeDoa?: WakeDoaTelemetry | null;
  readonly detectedAtMs?: number;
}

export interface WakeTurnConfig {
  /**
   * Motor polarity multiplier (+1 or -1).
   * Phase-0 closed-loop wake-to-turn benchmark passed on Meizu 20 Pro; default +1 polarity
   * awaits final physical base pulse calibration, and iPhone awaits live device verification.
   */
  readonly directionPolarity: 1 | -1;
  readonly deadzoneDeg: number;
  readonly maxAngleDeg: number;
  readonly turnSpeedMin: number;
  readonly turnSpeedMax: number;
  readonly kp: number;
  readonly softRampMs: number;
  readonly brakeMarginDeg: number;
  readonly stopToleranceDeg: number;
  readonly maxTurnDurationMs: number;
  readonly stallDetectMs: number;
  readonly stallMinYawDeg: number;
  readonly maxPitchDeltaDeg: number;
  readonly maxRollDeltaDeg: number;
  readonly postTurnCooldownMs: number;
  readonly imuWaitTimeoutMs: number;
  readonly imuStaleTimeoutMs: number;
}

export const WAKE_TURN_DEFAULTS: WakeTurnConfig = {
  directionPolarity: 1,
  deadzoneDeg: 15,
  maxAngleDeg: 85,
  turnSpeedMin: 28,
  turnSpeedMax: 48,
  kp: 1.1,
  softRampMs: 110,
  brakeMarginDeg: 6,
  stopToleranceDeg: 5,
  maxTurnDurationMs: 2200,
  stallDetectMs: 650,
  stallMinYawDeg: 3,
  maxPitchDeltaDeg: 14,
  maxRollDeltaDeg: 12,
  postTurnCooldownMs: 1200,
  imuWaitTimeoutMs: 400,
  imuStaleTimeoutMs: 60,
};

export interface WakeCleanupError {
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
}

export interface WakeOrientationOutcome {
  readonly status: "turned" | "skipped" | "preempted" | "failed";
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
  readonly errorCategory?: string;
  readonly wakeWord: string;
  readonly requestedYawDeg: number;
  readonly actualYawDeg: number;
  readonly turnDurationMs: number;
  readonly wakeToFirstMotorMs?: number;
  readonly stopError?: WakeCleanupError;
  readonly releaseError?: WakeCleanupError;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, value));
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function extractFailureFields(err: unknown, fallbackStage: string, fallbackCode: string) {
  const e = err as { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown } | null;
  const stage = typeof e?.stage === "string" && e.stage ? e.stage : fallbackStage;
  const code = typeof e?.code === "string" && e.code ? e.code : fallbackCode;
  const reason =
    typeof e?.reason === "string" && e.reason
      ? e.reason
      : err instanceof Error
        ? err.message
        : String(err);
  return { stage, code, reason };
}

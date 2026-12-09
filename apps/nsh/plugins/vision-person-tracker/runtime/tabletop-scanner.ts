import type {
  DeviceMotionSample,
  PluginFailure,
  PluginVisionCapability,
} from "../../../runtime/plugins/contracts.js";
import type {
  CapturedPersonPortrait,
  DetectedCameraFace,
  PersonTrackingFrame,
  PersonTrackingSubscription,
  TabletopScanCandidate,
  TabletopScanOptions,
  TabletopScanResult,
  TabletopSeatAnchor,
  TabletopSeatMap,
  TabletopServoActuator,
} from "../contracts.js";
import type {
  BaseMotionControllerHost,
  TabletopBaseMotionController,
} from "./base-motion-controller.js";
import {
  abortableSleep,
  checkPreMotionCliff,
  emergencyStopServo,
  extractMotionFailure,
} from "./motion-guards.js";
import {
  assignCandidatesToSeatsClockwise,
  bearingFromFaceOffset,
  clusterScanObservations,
  shiftBearingsForSeatOneAlignment,
  shortestDeltaDeg,
  wrapBearing360,
  type ScanFaceObservation,
} from "./spatial-math.js";

export const STORAGE_SEAT_MAP_KEY = "tabletop_seat_map_v1";
const SCAN_TARGET_SWEEP_DEG = 365;
const SCAN_TIMEOUT_MS = 28_000;
const SCAN_HEAD_PITCH_DEG = 58;
const SCAN_MAX_TILT_DELTA_DEG = 16;
const SCAN_IMU_STALE_MS = 700;
const SCAN_PROGRESS_CLUSTER_INTERVAL_MS = 270;
const SCAN_TARGET_OMEGA_DEG_PER_SEC = 42;
const SCAN_MIN_OMEGA_DEG_PER_SEC = 26;
const SCAN_MAX_OMEGA_DEG_PER_SEC = 64;
const SCAN_MIN_TURN_CMD = 30;
const SCAN_INITIAL_MAX_TURN_CMD = 84;
const SCAN_MAX_TURN_CMD = 96;
const SCAN_SPEED_ADJUST_INTERVAL_MS = 260;
const SCAN_STALL_DETECT_MS = 2200;
const PORTRAIT_CAPTURE_MIN_GAP_DEG = 20;
const DEFAULT_TARGET_FACE_HEIGHT = 0.3;

function computeInitialScanTurnMag(cal: {
  readonly deadzoneTurn: number;
  readonly refTurn: number;
  readonly degPerSecAtRef: number;
  readonly source: "default" | "calibrated";
}): number {
  const floor = Math.max(SCAN_MIN_TURN_CMD, cal.deadzoneTurn + 8);
  if (cal.source === "calibrated" && cal.degPerSecAtRef > 0) {
    const turnSpan = Math.max(4, cal.refTurn - cal.deadzoneTurn);
    const estimated =
      cal.deadzoneTurn + Math.round((SCAN_TARGET_OMEGA_DEG_PER_SEC / Math.max(10, cal.degPerSecAtRef)) * turnSpan);
    return Math.max(floor, Math.min(SCAN_INITIAL_MAX_TURN_CMD, estimated));
  }
  return Math.max(floor, Math.min(SCAN_INITIAL_MAX_TURN_CMD, cal.deadzoneTurn + 12));
}

const FATAL_CALIBRATION_CODES = new Set([
  "ERR_CLIFF_TRIGGERED",
  "ERR_BASE_UNDOCKED",
  "ERR_BASE_DISCONNECTED",
  "ERR_BASE_STALLED",
  "ERR_TURN_PREEMPTED",
  "ERR_CALIBRATION_CANCELLED",
]);

export interface TabletopScannerHost extends BaseMotionControllerHost {
  readonly captureFallbackPortrait: (options?: {
    readonly maxDimension?: 320 | 640;
  }) => Promise<CapturedPersonPortrait>;
  readonly getLatestFrame: () => PersonTrackingFrame | null;
}

function normalizeStoredSeatMap(raw: unknown): TabletopSeatMap | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<TabletopSeatMap>;
  if (rec.version !== 1 || !Array.isArray(rec.seats) || typeof rec.playerCount !== "number") {
    return null;
  }
  const seats: TabletopSeatAnchor[] = [];
  for (const item of rec.seats) {
    if (!item || typeof item !== "object" || typeof item.seat !== "number") continue;
    seats.push({
      seat: Math.max(1, Math.round(item.seat)),
      bearingDeg:
        typeof item.bearingDeg === "number" && Number.isFinite(item.bearingDeg)
          ? Math.round(wrapBearing360(item.bearingDeg) * 10) / 10
          : null,
      portraitUri: typeof item.portraitUri === "string" && item.portraitUri ? item.portraitUri : null,
      portraitId: typeof item.portraitId === "string" && item.portraitId ? item.portraitId : null,
      approachMs:
        typeof item.approachMs === "number" && Number.isFinite(item.approachMs) && item.approachMs > 0
          ? Math.round(item.approachMs)
          : null,
      targetFaceHeight:
        typeof item.targetFaceHeight === "number" && Number.isFinite(item.targetFaceHeight)
          ? Math.max(0.18, Math.min(0.45, item.targetFaceHeight))
          : DEFAULT_TARGET_FACE_HEIGHT,
      confidence:
        typeof item.confidence === "number" && Number.isFinite(item.confidence)
          ? Math.max(0, Math.min(1, item.confidence))
          : 0,
      status:
        item.status === "confirmed" || item.status === "pending" || item.status === "empty"
          ? item.status
          : item.bearingDeg !== null
            ? "confirmed"
            : "empty",
    });
  }
  const unassignedCandidates: TabletopScanCandidate[] = Array.isArray(rec.unassignedCandidates)
    ? rec.unassignedCandidates
        .filter((c): c is TabletopScanCandidate => Boolean(c && typeof c === "object" && typeof c.id === "string"))
        .map((c) => ({
          id: c.id,
          bearingDeg: Math.round(wrapBearing360(c.bearingDeg) * 10) / 10,
          portraitUri: typeof c.portraitUri === "string" ? c.portraitUri : null,
          portraitId: typeof c.portraitId === "string" ? c.portraitId : null,
          confidence: Number.isFinite(c.confidence) ? c.confidence : 0.5,
          sampleCount: Number.isFinite(c.sampleCount) ? c.sampleCount : 1,
        }))
    : [];

  return {
    version: 1,
    playerCount: Math.max(1, Math.round(rec.playerCount)),
    referenceHeadingDeg:
      typeof rec.referenceHeadingDeg === "number" && Number.isFinite(rec.referenceHeadingDeg)
        ? Math.round(wrapBearing360(rec.referenceHeadingDeg) * 10) / 10
        : 0,
    updatedAtMs:
      typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs) ? rec.updatedAtMs : 0,
    seats,
    unassignedCandidates,
  };
}

export async function captureSingleFacePortrait(
  vision: PluginVisionCapability | undefined,
  face: DetectedCameraFace | null,
  fallbackCapture: (opts?: { readonly maxDimension?: 320 | 640 }) => Promise<CapturedPersonPortrait>,
  options?: { readonly seat?: number; readonly maxDimension?: 320 | 640 },
): Promise<{ readonly uri: string; readonly portraitId: string | null } | null> {
  if (vision?.captureCroppedPortrait && face) {
    const cx = (face.offsetX + 1) / 2;
    const cy = (face.offsetY + 1) / 2;
    const padW = Math.min(1, face.width * 1.65);
    const padH = Math.min(1, face.height * 1.85);
    const x = Math.max(0, Math.min(1 - padW, cx - padW / 2));
    const y = Math.max(0, Math.min(1 - padH, cy - padH / 2));
    try {
      const res = await vision.captureCroppedPortrait({
        facing: "front",
        x,
        y,
        width: padW,
        height: padH,
        portraitId: options?.seat ? `seat_${options.seat}_${Date.now()}` : undefined,
        maxDimension: options?.maxDimension ?? 320,
        jpegQuality: 84,
      });
      return { uri: res.uri, portraitId: res.portraitId };
    } catch {
      // Fall through to full-frame memory thumbnail if native crop fails transiently.
    }
  }
  try {
    const fallback = await fallbackCapture({ maxDimension: options?.maxDimension ?? 320 });
    return { uri: fallback.dataUri, portraitId: null };
  } catch {
    return null;
  }
}

export class TabletopSeatScanner {
  private readonly now: () => number;
  private seatMap: TabletopSeatMap | null;

  constructor(
    private readonly host: TabletopScannerHost,
    private readonly motionCtrl: TabletopBaseMotionController,
  ) {
    this.now = host.now ?? (() => Date.now());
    this.seatMap = normalizeStoredSeatMap(host.storage.get(STORAGE_SEAT_MAP_KEY));
  }

  getSeatMap(): TabletopSeatMap | null {
    return this.seatMap;
  }

  saveSeatMap(seatMap: TabletopSeatMap | null): void {
    this.seatMap = seatMap;
    if (seatMap === null) {
      this.host.storage.delete(STORAGE_SEAT_MAP_KEY);
    } else {
      this.host.storage.set(STORAGE_SEAT_MAP_KEY, seatMap);
    }
  }

  deletePortrait(portraitIdOrUri: string): boolean {
    const vision = this.host.getVision();
    if (!vision?.deletePortrait) return false;
    try {
      return vision.deletePortrait(portraitIdOrUri);
    } catch {
      return false;
    }
  }

  async captureSeatCroppedPortrait(options?: {
    readonly seat?: number;
    readonly maxDimension?: 320 | 640;
  }): Promise<{ readonly uri: string; readonly portraitId: string | null } | null> {
    const vision = this.host.getVision();
    if (!vision) return null;
    if (vision.permissionStatus() === "undetermined") {
      await vision.requestPermission();
    }
    if (vision.permissionStatus() !== "granted") return null;

    if (!vision.captureCroppedPortrait) {
      return captureSingleFacePortrait(vision, null, this.host.captureFallbackPortrait, options);
    }

    let face: DetectedCameraFace | null = this.host.getLatestFrame()?.faces[0] ?? null;
    if (!face && vision.captureFaces) {
      try {
        const snap = await vision.captureFaces({ facing: "front", maxDimension: 320 });
        face = snap.faces[0] ?? null;
      } catch {
        // Proceed to fallback capture
      }
    }
    return captureSingleFacePortrait(vision, face, this.host.captureFallbackPortrait, options);
  }

  async alignSeatOne(options?: {
    readonly playerCount?: number;
    readonly useCameraFaceOffset?: boolean;
  }): Promise<TabletopSeatMap | null> {
    const existing = this.seatMap;
    if (!existing || existing.seats.length === 0) return null;

    const motion = this.host.getMotion();
    let currentHeadingDeg: number | null = null;
    if (motion && motion.availability() === "available") {
      const sample = motion.latestSample();
      if (sample) {
        currentHeadingDeg = wrapBearing360(sample.headingDeg);
      } else {
        let got: DeviceMotionSample | null = null;
        const sub = await motion.subscribeHeading({ rateHz: 50 }, (s) => {
          got = s;
        });
        try {
          const t0 = this.now();
          while (!got && this.now() - t0 < 500) {
            await abortableSleep(15);
          }
          if (got) currentHeadingDeg = wrapBearing360((got as DeviceMotionSample).headingDeg);
        } finally {
          sub.close();
        }
      }
    }

    if (currentHeadingDeg === null) {
      currentHeadingDeg = existing.referenceHeadingDeg;
    }

    let alignedSeatOneBearing = currentHeadingDeg;
    if (options?.useCameraFaceOffset !== false) {
      const vision = this.host.getVision();
      const hfov = vision?.cameraHfovDeg?.("front") ?? 64;
      const latest = this.host.getLatestFrame();
      if (latest?.primaryTarget && latest.faceCount <= 2) {
        alignedSeatOneBearing = bearingFromFaceOffset(
          currentHeadingDeg,
          latest.primaryTarget.offsetX,
          hfov,
        );
      }
    }

    const oldSeatOne =
      existing.seats[0]?.bearingDeg !== null && existing.seats[0]?.bearingDeg !== undefined
        ? existing.seats[0].bearingDeg
        : existing.referenceHeadingDeg;

    const shiftedBearings = shiftBearingsForSeatOneAlignment(
      existing.seats.map((s) => s.bearingDeg),
      oldSeatOne,
      alignedSeatOneBearing,
    );

    const targetCount = options?.playerCount ?? existing.playerCount;
    const nextSeats: TabletopSeatAnchor[] = Array.from({ length: targetCount }, (_, i) => {
      const prev = existing.seats[i];
      return prev
        ? { ...prev, seat: i + 1, bearingDeg: shiftedBearings[i] ?? null }
        : {
            seat: i + 1,
            bearingDeg: null,
            portraitUri: null,
            portraitId: null,
            approachMs: null,
            targetFaceHeight: DEFAULT_TARGET_FACE_HEIGHT,
            confidence: 0,
            status: "empty",
          };
    });

    const delta = shortestDeltaDeg(oldSeatOne, alignedSeatOneBearing);
    const nextCandidates = existing.unassignedCandidates.map((c) => ({
      ...c,
      bearingDeg: Math.round(wrapBearing360(c.bearingDeg + delta) * 10) / 10,
    }));

    const updated: TabletopSeatMap = {
      version: 1,
      playerCount: targetCount,
      referenceHeadingDeg: Math.round(wrapBearing360(alignedSeatOneBearing) * 10) / 10,
      updatedAtMs: this.now(),
      seats: nextSeats,
      unassignedCandidates: nextCandidates,
    };
    this.saveSeatMap(updated);
    return updated;
  }

  async scanTabletopRing(
    servo: TabletopServoActuator,
    options: TabletopScanOptions,
  ): Promise<TabletopScanResult> {
    const signal = options.signal;
    const motion = this.host.getMotion();
    const vision = this.host.getVision();

    if (!motion || motion.availability() !== "available") {
      return {
        status: "failed",
        seatMap: null,
        sweptDeg: 0,
        failure: {
          stage: "tabletop.scan.imu",
          code: "ERR_IMU_UNAVAILABLE",
          reason: "Hardware IMU is required for 360° tabletop seat scan",
        },
      };
    }
    if (!vision) {
      return {
        status: "failed",
        seatMap: null,
        sweptDeg: 0,
        failure: {
          stage: "tabletop.scan.camera",
          code: "ERR_CAMERA_UNAVAILABLE",
          reason: "Front camera capability is unavailable",
        },
      };
    }

    const preCliff = checkPreMotionCliff(this.host.getBody(), "tabletop.scan.cliff");
    if (preCliff) {
      return { status: "blocked", seatMap: null, sweptDeg: 0, failure: preCliff };
    }

    if (vision.permissionStatus() === "undetermined") {
      await vision.requestPermission();
    }
    if (vision.permissionStatus() !== "granted") {
      return {
        status: "failed",
        seatMap: null,
        sweptDeg: 0,
        failure: {
          stage: "tabletop.scan.permission",
          code: "ERR_CAMERA_PERMISSION_DENIED",
          reason: "Front camera permission is required for seat scan",
        },
      };
    }

    if (
      options.autoCalibrateIfNeeded !== false &&
      this.motionCtrl.getCalibration().source !== "calibrated"
    ) {
      const calRes = await this.motionCtrl.calibrateBase(servo, { signal });
      if (signal?.aborted) {
        return { status: "cancelled", seatMap: null, sweptDeg: 0 };
      }
      if (calRes.failure && FATAL_CALIBRATION_CODES.has(String(calRes.failure.code))) {
        const status =
          calRes.failure.code === "ERR_CALIBRATION_CANCELLED" ||
          calRes.failure.code === "ERR_TURN_PREEMPTED"
            ? "cancelled"
            : "blocked";
        return { status, seatMap: null, sweptDeg: 0, failure: calRes.failure };
      }
    }

    await servo.setHeadDegrees(SCAN_HEAD_PITCH_DEG).catch(() => {});

    let settled = false;
    let startHeading: number | null = null;
    let startPitch: number | null = null;
    let startRoll: number | null = null;
    let latestHeading: number | null = null;
    let lastImuAt = 0;
    let sweptDeg = 0;
    let previewSessionId: string | null = null;
    let lastClusterCount = 0;
    let lastClusterAt = 0;
    const hfovDeg = vision.cameraHfovDeg?.("front") ?? 64;
    const observations: ScanFaceObservation[] = [];
    const capturedPortraitBearings: number[] = [];
    const createdPortraitIds: string[] = [];
    let pendingPortraitPromise: Promise<void> | null = null;

    let resolveScan!: (res: { status: "completed" | "cancelled" | "blocked" | "failed"; failure?: PluginFailure }) => void;
    const scanDone = new Promise<{ status: "completed" | "cancelled" | "blocked" | "failed"; failure?: PluginFailure }>(
      (r) => {
        resolveScan = r;
      },
    );

    const finish = (
      status: "completed" | "cancelled" | "blocked" | "failed",
      failure?: PluginFailure,
    ) => {
      if (settled) return;
      settled = true;
      void emergencyStopServo(servo).finally(() => resolveScan({ status, failure }));
    };

    const onAbort = () => finish("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });

    const unsubHazard = this.motionCtrl.attachBodyHazardGuard((failure) => {
      finish(failure.code === "ERR_TURN_PREEMPTED" ? "cancelled" : "blocked", failure);
    }, servo);

    let imuSub: { close(): void } | null = null;
    let camSub: PersonTrackingSubscription | null = null;
    let driveTimer: ReturnType<typeof setInterval> | null = null;

    const cleanupOrphanPortraits = (keepIds: ReadonlySet<string>) => {
      for (const id of createdPortraitIds) {
        if (!keepIds.has(id)) {
          this.deletePortrait(id);
        }
      }
    };

    try {
      imuSub = await motion.subscribeHeading({ rateHz: 50 }, (sample) => {
        if (settled) return;
        lastImuAt = this.now();
        if (startHeading === null) {
          startHeading = sample.headingDeg;
          startPitch = sample.pitchDeg;
          startRoll = sample.rollDeg;
        }
        latestHeading = sample.headingDeg;
        if (
          (startPitch !== null && Math.abs(sample.pitchDeg - startPitch) > SCAN_MAX_TILT_DELTA_DEG) ||
          (startRoll !== null && Math.abs(sample.rollDeg - startRoll) > SCAN_MAX_TILT_DELTA_DEG)
        ) {
          finish("blocked", {
            stage: "tabletop.scan.tilt",
            code: "ERR_USER_HANDLED",
            reason: "Device tilt changed during 360° scan; stopping motors",
          });
          return;
        }
        sweptDeg = Math.max(0, Math.abs(sample.headingDeg - startHeading));
        if (sweptDeg >= SCAN_TARGET_SWEEP_DEG) {
          finish("completed");
        }
      });

      const waitStart = this.now();
      while (startHeading === null && !settled && this.now() - waitStart < 900) {
        await abortableSleep(15, signal);
      }
      if (settled) {
        const early = await scanDone;
        cleanupOrphanPortraits(new Set());
        return { status: early.status, seatMap: null, sweptDeg, failure: early.failure };
      }
      const initialHeading = startHeading as number | null;
      if (initialHeading === null) {
        finish("failed", {
          stage: "tabletop.scan.imu",
          code: "ERR_IMU_TIMEOUT",
          reason: "Timed out waiting for IMU heading sample",
        });
        const early = await scanDone;
        cleanupOrphanPortraits(new Set());
        return { status: early.status, seatMap: null, sweptDeg, failure: early.failure };
      }

      camSub = await this.host.acquireTracking(
        { maxFps: 10, maxDimension: 320, smoothingAlpha: 0.6 },
        (frame) => {
          if (settled || latestHeading === null) return;
          const headingNow = wrapBearing360(latestHeading);
          for (const face of frame.faces) {
            if (face.confidence < 0.35 || face.width * face.height < 0.0025) continue;
            const bearingDeg = bearingFromFaceOffset(headingNow, face.offsetX, hfovDeg);
            const obsIndex = observations.length;
            observations.push({
              bearingDeg,
              headingDeg: headingNow,
              capturedAtMs: frame.capturedAtMs,
              face,
            });

            const nearCenter = Math.abs(face.offsetX) <= 0.58;
            const alreadyCapturedNear = capturedPortraitBearings.some(
              (b) => Math.abs(shortestDeltaDeg(b, bearingDeg)) < PORTRAIT_CAPTURE_MIN_GAP_DEG,
            );
            if (nearCenter && !alreadyCapturedNear && !pendingPortraitPromise) {
              capturedPortraitBearings.push(bearingDeg);
              const task = captureSingleFacePortrait(
                vision,
                face,
                this.host.captureFallbackPortrait,
                { maxDimension: 320 },
              )
                .then((captured) => {
                  if (captured) {
                    if (captured.portraitId) createdPortraitIds.push(captured.portraitId);
                    if (observations[obsIndex]) {
                      observations[obsIndex] = {
                        ...observations[obsIndex]!,
                        portraitUri: captured.uri,
                        portraitId: captured.portraitId,
                      };
                    }
                  }
                })
                .catch(() => {})
                .finally(() => {
                  if (pendingPortraitPromise === task) pendingPortraitPromise = null;
                });
              pendingPortraitPromise = task;
            }
          }
        },
      );
      previewSessionId = camSub.previewSessionId;

      const cal = this.motionCtrl.getCalibration();
      const minActiveTurnMag = Math.max(SCAN_MIN_TURN_CMD, cal.deadzoneTurn + 4);
      let scanTurnMag = computeInitialScanTurnMag(cal);
      const driveStartedAt = this.now();
      let speedWindowAtMs = driveStartedAt;
      let speedWindowSweptDeg = sweptDeg;
      let lastProgressAtMs = driveStartedAt;
      let lastProgressSweptDeg = sweptDeg;
      let lastDiagLogAtMs = driveStartedAt;
      console.warn(
        `[tabletop.scan] start cal=${JSON.stringify(cal)} initTurn=${scanTurnMag} startHeading=${initialHeading.toFixed(1)}`,
      );

      const tickDrive = () => {
        if (settled) return;
        const nowMs = this.now();
        if (lastImuAt > 0 && nowMs - lastImuAt >= SCAN_IMU_STALE_MS) {
          finish("failed", {
            stage: "tabletop.scan.imu",
            code: "ERR_IMU_STALE",
            reason: "IMU stream went stale during 360° scan",
          });
          return;
        }
        if (sweptDeg - lastProgressSweptDeg >= 3) {
          lastProgressSweptDeg = sweptDeg;
          lastProgressAtMs = nowMs;
        }
        const windowMs = nowMs - speedWindowAtMs;
        if (windowMs >= SCAN_SPEED_ADJUST_INTERVAL_MS) {
          const omegaDegPerSec = ((sweptDeg - speedWindowSweptDeg) * 1000) / windowMs;
          speedWindowAtMs = nowMs;
          speedWindowSweptDeg = sweptDeg;
          if (omegaDegPerSec < SCAN_MIN_OMEGA_DEG_PER_SEC) {
            scanTurnMag = Math.min(SCAN_MAX_TURN_CMD, scanTurnMag + 4);
          } else if (omegaDegPerSec > SCAN_MAX_OMEGA_DEG_PER_SEC) {
            scanTurnMag = Math.max(minActiveTurnMag, scanTurnMag - 3);
          }
          if (nowMs - lastDiagLogAtMs >= 500) {
            lastDiagLogAtMs = nowMs;
            console.warn(
              `[tabletop.scan] t=${nowMs - driveStartedAt}ms swept=${sweptDeg.toFixed(1)} heading=${(latestHeading ?? 0).toFixed(1)} omega=${omegaDegPerSec.toFixed(1)} turn=${scanTurnMag} obs=${observations.length}`,
            );
          }
        }
        if (
          scanTurnMag >= SCAN_MAX_TURN_CMD &&
          nowMs - lastProgressAtMs >= SCAN_STALL_DETECT_MS
        ) {
          finish("blocked", {
            stage: "tabletop.scan.stall",
            code: "ERR_BASE_STALLED",
            reason: `Base stalled at ${Math.round(sweptDeg)}° (turn=${scanTurnMag})`,
          });
          return;
        }
        if (nowMs - driveStartedAt >= SCAN_TIMEOUT_MS) {
          finish(sweptDeg >= 240 ? "completed" : "failed", sweptDeg >= 240 ? undefined : {
            stage: "tabletop.scan.timeout",
            code: "ERR_SCAN_TIMEOUT",
            reason: `Tabletop scan timed out after ${Math.round(sweptDeg)}°`,
          });
          return;
        }
        if (nowMs - lastClusterAt >= SCAN_PROGRESS_CLUSTER_INTERVAL_MS) {
          lastClusterAt = nowMs;
          lastClusterCount = clusterScanObservations(observations, { mergeThresholdDeg: 18 }).length;
        }
        options.onProgress?.({
          sweptDeg: Math.min(360, Math.round(sweptDeg)),
          totalDeg: 360,
          currentHeadingDeg: wrapBearing360(latestHeading ?? initialHeading),
          detectedCount: lastClusterCount,
          previewSessionId,
        });
        const scanTurnCmd = cal.cwTurnSign * scanTurnMag;
        void servo.setDriveVector(0, scanTurnCmd).catch((error) => {
          const f = extractMotionFailure(error, "tabletop.scan.drive", "ERR_BASE_WRITE_FAILED");
          finish(String(f.code).includes("PREEMPTED") ? "cancelled" : "failed", f);
        });
      };

      tickDrive();
      driveTimer = setInterval(tickDrive, 90);
      (driveTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();

      const outcome = await scanDone;
      if (pendingPortraitPromise) {
        await Promise.race([pendingPortraitPromise, abortableSleep(350)]);
      }

      if (outcome.status !== "completed") {
        cleanupOrphanPortraits(new Set());
        return {
          status: outcome.status,
          seatMap: null,
          sweptDeg: Math.round(sweptDeg),
          failure: outcome.failure,
        };
      }

      const refHeadingDeg = wrapBearing360(initialHeading);
      const clusters = clusterScanObservations(observations, { mergeThresholdDeg: 18, minSamples: 1 });
      const { seatCandidates, extras } = assignCandidatesToSeatsClockwise(
        clusters,
        options.playerCount,
        refHeadingDeg,
      );

      const seats: TabletopSeatAnchor[] = seatCandidates.map((cand, idx) => ({
        seat: idx + 1,
        bearingDeg: cand ? cand.bearingDeg : null,
        portraitUri: cand?.portraitUri ?? null,
        portraitId: cand?.portraitId ?? null,
        approachMs: null,
        targetFaceHeight: DEFAULT_TARGET_FACE_HEIGHT,
        confidence: cand?.confidence ?? 0,
        status: cand ? "confirmed" : "empty",
      }));
      const unassignedCandidates: TabletopScanCandidate[] = extras.map((c) => ({
        id: c.id,
        bearingDeg: c.bearingDeg,
        portraitUri: c.portraitUri,
        portraitId: c.portraitId,
        confidence: c.confidence,
        sampleCount: c.sampleCount,
      }));

      const keptPortraitIds = new Set<string>();
      for (const s of seats) if (s.portraitId) keptPortraitIds.add(s.portraitId);
      for (const c of unassignedCandidates) if (c.portraitId) keptPortraitIds.add(c.portraitId);
      cleanupOrphanPortraits(keptPortraitIds);

      const seatMap: TabletopSeatMap = {
        version: 1,
        playerCount: options.playerCount,
        referenceHeadingDeg: Math.round(refHeadingDeg * 10) / 10,
        updatedAtMs: this.now(),
        seats,
        unassignedCandidates,
      };
      this.saveSeatMap(seatMap);

      if (!signal?.aborted) {
        const seatOneTarget = seats[0]?.bearingDeg ?? refHeadingDeg;
        await this.motionCtrl.turnToBearing(servo, seatOneTarget, {
          signal,
          toleranceDeg: 5,
          refineWithFace: false,
        });
      }

      return { status: "completed", seatMap, sweptDeg: Math.round(sweptDeg) };
    } catch (error) {
      await emergencyStopServo(servo);
      cleanupOrphanPortraits(new Set());
      return {
        status: "failed",
        seatMap: null,
        sweptDeg: Math.round(sweptDeg),
        failure: extractMotionFailure(error, "tabletop.scan", "ERR_SCAN_FAILED"),
      };
    } finally {
      if (driveTimer) clearInterval(driveTimer);
      signal?.removeEventListener("abort", onAbort);
      imuSub?.close();
      if (camSub) await Promise.resolve(camSub.release()).catch(() => {});
      unsubHazard();
      await emergencyStopServo(servo);
    }
  }
}

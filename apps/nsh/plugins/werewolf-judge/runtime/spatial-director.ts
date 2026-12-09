import type {
  PluginBodyCapability,
  PluginFailure,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type {
  PersonTrackerService,
  TabletopSeatMap,
} from "../../vision-person-tracker/contracts.js";
import type {
  WerewolfApproachStatus,
  WerewolfMotionMode,
  WerewolfSpatialFocusReason,
  WerewolfSpatialState,
  WerewolfSurfaceMode,
} from "../contracts.js";
import type { WerewolfChoreographer } from "./choreography.js";
import {
  assignCandidateInMap,
  buildEditableSeatMap,
  defaultEvenSeatBearing,
  dismissCandidateInMap,
  extractMvpSeatFromReview,
  recordPortraitInMap,
  rotateSeatOneInMap,
  swapSeatAnchorsInMap,
} from "./seat-map-editor.js";

export { extractMvpSeatFromReview };

export interface SpatialDirectorHost {
  readonly choreographer: WerewolfChoreographer;
  readonly getBody: () => PluginBodyCapability | undefined;
  readonly getTracker: () => PersonTrackerService | null;
  readonly getPlayerCount: () => number;
  readonly getMotionMode: () => WerewolfMotionMode;
  readonly getSurfaceMode: () => WerewolfSurfaceMode;
  readonly isDealingRevealing: () => boolean;
  readonly isStageInteractive: () => boolean;
  readonly ensureServoLease: () => Promise<void>;
  readonly setSeatPortrait: (seat: number, uri: string | null) => void;
  readonly onPreviewSessionChange: (previewSessionId: string | null) => void;
  readonly onFaceAlignedChange: (aligned: boolean) => void;
  readonly onStateChange: () => void;
}

export class WerewolfSpatialDirector {
  private seatMap: TabletopSeatMap | null = null;
  private scanStatus: WerewolfSpatialState["scanStatus"] = "idle";
  private scanProgressDeg = 0;
  private scanDetectedCount = 0;
  private mapAligned = false;
  private mapReusable = false;
  private activeTargetSeat: number | null = null;
  private activeFocusReason: WerewolfSpatialFocusReason | null = null;
  private approachStatus: WerewolfApproachStatus = "at_center";
  private dockedSeat: number | null = null;
  private dockedTraveledMs = 0;
  private dockedBearingDeg = 0;
  private blockedReason: string | null = null;
  private blockedTargetSeat: number | null = null;
  private lastError: PluginFailure | null = null;

  private motionGen = 0;
  private activeMotionAbort: AbortController | null = null;
  private motionCleanupTail: Promise<void> = Promise.resolve();
  private inFlightReturnPromise: Promise<boolean> | null = null;
  private undockedHoldGuard = false;
  private lastDockedState: boolean | null = null;

  constructor(private readonly host: SpatialDirectorHost) {}

  initDockedState(isDocked: boolean | null): void {
    this.lastDockedState = isDocked;
  }

  syncFromTracker(): void {
    const tracker = this.host.getTracker();
    if (!tracker?.getSeatMap) {
      this.host.onStateChange();
      return;
    }
    const stored = tracker.getSeatMap();
    if (stored) {
      this.seatMap = stored;
      const hasAnyBearing = stored.seats.some((s) => s.bearingDeg !== null);
      this.mapReusable = hasAnyBearing;
      if (this.scanStatus === "idle" && hasAnyBearing) {
        this.scanStatus = stored.unassignedCandidates.length > 0 ? "review" : "ready";
      }
      this.syncPortraitsToEngine(stored);
    }
    this.host.onStateChange();
  }

  handleBodyStatusChange(isDocked: boolean, phase: string): void {
    const wasDocked = this.lastDockedState;
    this.lastDockedState = isDocked;

    if (!isDocked && wasDocked !== false) {
      this.freezeMotion("undocked");
      if (phase === "dealing") {
        this.undockedHoldGuard = true;
      }
      if (
        this.approachStatus === "approaching" ||
        this.approachStatus === "returning_center" ||
        this.approachStatus === "docked_at_seat"
      ) {
        this.approachStatus = "at_center";
        this.dockedSeat = null;
        this.dockedTraveledMs = 0;
      }
      this.host.onStateChange();
      return;
    }

    if (wasDocked === false && isDocked && phase !== "idle" && this.host.isStageInteractive()) {
      // Silently restore servo lease after re-docking without moving the robot.
      void this.host.ensureServoLease().catch(() => {});
    }
  }

  isUndockedHoldGuarded(): boolean {
    return this.undockedHoldGuard;
  }

  hasMappedSeatBearing(seat: number): boolean {
    const anchor = this.seatMap?.seats.find((s) => s.seat === seat);
    return anchor !== undefined && anchor.bearingDeg !== null;
  }

  getSeatBearing(seat: number): number | null {
    const anchor = this.seatMap?.seats.find((s) => s.seat === seat);
    return anchor?.bearingDeg ?? null;
  }

  hasUsableSeatMap(): boolean {
    return Boolean(this.seatMap?.seats.some((s) => s.bearingDeg !== null));
  }

  isDockedAwayFromCenter(): boolean {
    return (
      (this.approachStatus === "docked_at_seat" && this.dockedTraveledMs > 0) ||
      this.approachStatus === "returning_center" ||
      this.inFlightReturnPromise !== null
    );
  }

  isMotionBusy(): boolean {
    return (
      (this.activeMotionAbort !== null && !this.activeMotionAbort.signal.aborted) ||
      this.scanStatus === "scanning" ||
      this.scanStatus === "calibrating" ||
      this.approachStatus === "approaching" ||
      this.approachStatus === "returning_center"
    );
  }

  snapshot(): WerewolfSpatialState {
    const tracker = this.host.getTracker();
    const caps = tracker?.getMotionCapabilities?.();
    const playerCount = this.host.getPlayerCount();

    const seatAnchors = Array.from({ length: playerCount }, (_, idx) => {
      const seatNum = idx + 1;
      const existing = this.seatMap?.seats.find((s) => s.seat === seatNum);
      return {
        seat: seatNum,
        bearingDeg: existing?.bearingDeg ?? null,
        portraitUri: existing?.portraitUri ?? null,
        approachMs: existing?.approachMs ?? null,
        confidence: existing?.confidence ?? 0,
        status: existing?.status ?? ("empty" as const),
      };
    });

    return {
      imuAvailable: caps?.imuAvailable ?? false,
      calibrated: caps?.calibrated ?? false,
      scanStatus: this.scanStatus,
      scanProgressDeg: this.scanProgressDeg,
      scanDetectedCount: this.scanDetectedCount,
      mapAligned: this.mapAligned,
      mapReusable: this.mapReusable,
      activeTargetSeat: this.activeTargetSeat,
      activeFocusReason: this.activeFocusReason,
      approachStatus: this.approachStatus,
      blockedReason: this.blockedReason,
      seatAnchors,
      unassignedCandidates: (this.seatMap?.unassignedCandidates ?? []).map((c) => ({
        id: c.id,
        bearingDeg: c.bearingDeg,
        portraitUri: c.portraitUri,
        confidence: c.confidence,
        sampleCount: c.sampleCount,
      })),
      lastError: this.lastError,
    };
  }

  freezeMotion(_reason?: string): void {
    this.motionGen += 1;
    if (this.activeMotionAbort) {
      this.activeMotionAbort.abort();
      this.activeMotionAbort = null;
    }
    const stopTask = this.host.choreographer.emergencyStop().catch(() => {});
    this.chainCleanup(stopTask);
  }

  async awaitPendingCleanup(): Promise<void> {
    await this.motionCleanupTail;
  }

  resetMatchMotionState(): void {
    this.freezeMotion("reset_match");
    this.undockedHoldGuard = false;
    this.activeTargetSeat = null;
    this.activeFocusReason = null;
    this.approachStatus = "at_center";
    this.dockedSeat = null;
    this.dockedTraveledMs = 0;
    this.dockedBearingDeg = 0;
    this.blockedReason = null;
    this.blockedTargetSeat = null;
    this.lastError = null;
    if (this.scanStatus === "scanning" || this.scanStatus === "calibrating") {
      this.host.onPreviewSessionChange(null);
      this.scanStatus = this.hasUsableSeatMap() ? "ready" : "idle";
    }
    this.host.onStateChange();
  }

  markNightDecoyActive(): void {
    this.freezeMotion("night_enter");
    this.activeTargetSeat = null;
    this.activeFocusReason = "night_decoy";
    this.blockedReason = null;
    this.host.onStateChange();
  }

  clearActiveFocus(): void {
    if (this.activeTargetSeat === null && this.activeFocusReason === null) return;
    this.activeTargetSeat = null;
    this.activeFocusReason = null;
    this.host.onStateChange();
  }

  async calibrateBase(): Promise<void> {
    const tracker = this.host.getTracker();
    if (!tracker?.calibrateBase) {
      this.lastError = {
        stage: "werewolf.spatial.calibrate",
        code: "ERR_TRACKER_UNAVAILABLE",
        reason: "Vision tracker service with IMU calibration is unavailable",
      };
      this.host.onStateChange();
      return;
    }
    await this.host.ensureServoLease();
    const servo = this.host.choreographer.getUsableServo();
    if (!servo) {
      this.lastError = {
        stage: "werewolf.spatial.calibrate",
        code: "ERR_BODY_NOT_DOCKED",
        reason: "LOOI base is not connected or docked",
      };
      this.host.onStateChange();
      return;
    }

    const op = this.beginMotionOperation();
    this.scanStatus = "calibrating";
    this.lastError = null;
    this.host.onStateChange();

    const task = (async () => {
      try {
        await op.waitPrev;
        if (op.gen !== this.motionGen) return;
        const res = await tracker.calibrateBase!(servo, { signal: op.ac.signal });
        if (op.gen !== this.motionGen) return;
        if (res.failure) {
          this.lastError = res.failure;
          this.scanStatus = this.hasUsableSeatMap() ? "ready" : "error";
        } else {
          this.lastError = null;
          this.scanStatus = this.hasUsableSeatMap() ? "ready" : "idle";
        }
      } catch (error) {
        if (op.gen === this.motionGen) {
          this.lastError = extractPluginFailure(error, "werewolf.spatial.calibrate", "ERR_CALIBRATION_FAILED");
          this.scanStatus = this.hasUsableSeatMap() ? "ready" : "error";
        }
      } finally {
        this.endMotionOperation(op.ac);
        this.host.onStateChange();
      }
    })();
    this.chainCleanup(task);
    await task;
  }

  async startTabletopScan(): Promise<void> {
    const tracker = this.host.getTracker();
    if (!tracker?.scanTabletopRing) {
      this.lastError = {
        stage: "werewolf.spatial.scan",
        code: "ERR_SCAN_UNAVAILABLE",
        reason: "Tabletop 360° scan capability is unavailable",
      };
      this.scanStatus = "error";
      this.host.onStateChange();
      return;
    }

    await this.host.ensureServoLease();
    const servo = this.host.choreographer.getUsableServo();
    if (!servo) {
      this.lastError = {
        stage: "werewolf.spatial.scan",
        code: "ERR_BODY_NOT_DOCKED",
        reason: "Dock phone onto LOOI base before starting 360° seat scan",
      };
      this.scanStatus = "error";
      this.host.onStateChange();
      return;
    }

    const op = this.beginMotionOperation();
    this.scanStatus = "scanning";
    this.scanProgressDeg = 0;
    this.scanDetectedCount = 0;
    this.lastError = null;
    this.blockedReason = null;
    this.approachStatus = "at_center";
    this.dockedSeat = null;
    this.dockedTraveledMs = 0;
    this.host.onStateChange();

    const task = (async () => {
      try {
        await op.waitPrev;
        if (op.gen !== this.motionGen) return;
        const result = await tracker.scanTabletopRing!(servo, {
          playerCount: this.host.getPlayerCount(),
          signal: op.ac.signal,
          autoCalibrateIfNeeded: true,
          onProgress: (progress) => {
            if (op.gen !== this.motionGen) return;
            this.scanProgressDeg = progress.sweptDeg;
            this.scanDetectedCount = progress.detectedCount;
            if (progress.previewSessionId) {
              this.host.onPreviewSessionChange(progress.previewSessionId);
            }
            this.host.onStateChange();
          },
        });
        if (op.gen !== this.motionGen) return;

        if (result.status === "completed" && result.seatMap) {
          this.seatMap = result.seatMap;
          this.mapAligned = true;
          this.mapReusable = true;
          this.scanProgressDeg = 360;
          const detectedSeats = result.seatMap.seats.filter((s) => s.bearingDeg !== null).length;
          this.scanDetectedCount = detectedSeats;
          const needsReview =
            result.seatMap.unassignedCandidates.length > 0 ||
            detectedSeats !== this.host.getPlayerCount();
          this.scanStatus = needsReview ? "review" : "ready";
          this.lastError = null;
          this.syncPortraitsToEngine(result.seatMap);
        } else if (result.status === "cancelled") {
          this.scanStatus = this.hasUsableSeatMap() ? "ready" : "idle";
        } else {
          this.scanStatus = "error";
          this.lastError = result.failure ?? {
            stage: "werewolf.spatial.scan",
            code: "ERR_SCAN_FAILED",
            reason: "360° tabletop scan did not complete",
          };
        }
      } catch (error) {
        if (op.gen === this.motionGen) {
          this.scanStatus = "error";
          this.lastError = extractPluginFailure(error, "werewolf.spatial.scan", "ERR_SCAN_FAILED");
        }
      } finally {
        this.host.onPreviewSessionChange(null);
        this.endMotionOperation(op.ac);
        this.host.onStateChange();
      }
    })();
    this.chainCleanup(task);
    await task;
  }

  cancelTabletopScan(): void {
    if (this.scanStatus === "scanning" || this.scanStatus === "calibrating") {
      this.freezeMotion("cancel_scan");
      this.host.onPreviewSessionChange(null);
      this.scanStatus = this.hasUsableSeatMap() ? "ready" : "idle";
      this.host.onStateChange();
    }
  }

  async alignSeatOne(): Promise<void> {
    const tracker = this.host.getTracker();
    if (!tracker?.alignSeatOne) return;
    const updated = await tracker.alignSeatOne({
      playerCount: this.host.getPlayerCount(),
      useCameraFaceOffset: true,
    });
    if (updated) {
      this.seatMap = updated;
      this.mapAligned = true;
      this.mapReusable = true;
      this.scanStatus = updated.unassignedCandidates.length > 0 ? "review" : "ready";
      this.lastError = null;
      this.syncPortraitsToEngine(updated);
    }
    this.host.onStateChange();
  }

  swapSeatAnchors(seatA: number, seatB: number): void {
    const next = swapSeatAnchorsInMap(
      buildEditableSeatMap(this.seatMap, this.host.getPlayerCount()),
      seatA,
      seatB,
    );
    if (next) this.commitSeatMap(next);
  }

  setSeatOneAnchor(seat: number): void {
    const next = rotateSeatOneInMap(
      buildEditableSeatMap(this.seatMap, this.host.getPlayerCount()),
      seat,
    );
    if (next) this.commitSeatMap(next);
  }

  assignCandidateToSeat(candidateId: string, seat: number): void {
    const res = assignCandidateInMap(
      buildEditableSeatMap(this.seatMap, this.host.getPlayerCount()),
      candidateId,
      seat,
    );
    if (!res) return;
    if (res.replacedPortraitId) {
      this.host.getTracker()?.deleteSeatPortrait?.(res.replacedPortraitId);
    }
    this.commitSeatMap(res.nextMap);
  }

  dismissCandidate(candidateId: string): void {
    if (!this.seatMap) return;
    const res = dismissCandidateInMap(this.seatMap, candidateId);
    if (!res) return;
    if (res.removedPortraitId) {
      this.host.getTracker()?.deleteSeatPortrait?.(res.removedPortraitId);
    }
    this.commitSeatMap(res.nextMap);
  }

  recordManualSeatPortrait(
    seat: number,
    uri: string,
    portraitId: string | null,
    options?: { readonly notify?: boolean },
  ): void {
    const heading = this.host.getTracker()?.getCurrentHeadingDeg?.() ?? null;
    const res = recordPortraitInMap(
      buildEditableSeatMap(this.seatMap, this.host.getPlayerCount()),
      seat,
      uri,
      portraitId,
      heading,
    );
    if (!res) return;
    if (res.replacedPortraitId) {
      this.host.getTracker()?.deleteSeatPortrait?.(res.replacedPortraitId);
    }
    this.commitSeatMap(res.nextMap, options?.notify ?? true);
  }

  clearSeatMap(): void {
    const tracker = this.host.getTracker();
    if (this.seatMap) {
      for (const s of this.seatMap.seats) {
        if (s.portraitId) tracker?.deleteSeatPortrait?.(s.portraitId);
        this.host.setSeatPortrait(s.seat, null);
      }
      for (const c of this.seatMap.unassignedCandidates) {
        if (c.portraitId) tracker?.deleteSeatPortrait?.(c.portraitId);
      }
    }
    this.seatMap = null;
    this.mapAligned = false;
    this.mapReusable = false;
    this.scanStatus = "idle";
    this.scanProgressDeg = 0;
    this.scanDetectedCount = 0;
    this.lastError = null;
    tracker?.saveSeatMap?.(null);
    this.host.onStateChange();
  }

  async focusSeat(
    seat: number,
    reason: Exclude<WerewolfSpatialFocusReason, "night_decoy">,
    options?: { readonly allowApproach?: boolean },
  ): Promise<boolean> {
    if (!this.host.isStageInteractive()) return false;
    const motionMode = this.host.getMotionMode();
    if (motionMode === "stationary_gaze") return false;
    if (reason === "dealing" && this.host.isDealingRevealing()) return true;

    this.undockedHoldGuard = false;
    const tracker = this.host.getTracker();
    const servo = this.host.choreographer.getUsableServo();
    if (!tracker || !servo) return false;

    const shouldApproach =
      Boolean(options?.allowApproach) &&
      reason === "dealing" &&
      motionMode === "embodied_approach" &&
      this.host.getSurfaceMode() === "on_device" &&
      Boolean(tracker.approachSeat);

    const mappedBearing = this.getSeatBearing(seat);
    const hasImu = tracker.getMotionCapabilities?.().imuAvailable ?? false;
    if (!shouldApproach && (mappedBearing === null || !hasImu || !tracker.turnToBearing)) {
      return false;
    }

    const targetBearing = mappedBearing ?? defaultEvenSeatBearing(seat, this.host.getPlayerCount());
    const op = this.beginMotionOperation();
    this.activeTargetSeat = seat;
    this.activeFocusReason = reason;
    this.blockedReason = null;
    this.blockedTargetSeat = null;
    this.lastError = null;
    this.host.onStateChange();

    let handled = true;
    const task = (async () => {
      try {
        await op.waitPrev;
        if (op.gen !== this.motionGen) return;

        if (this.dockedSeat !== null && this.dockedSeat !== seat && this.dockedTraveledMs > 0) {
          const returned = await this.runReturnToCenter(op.gen, op.ac.signal);
          if (!returned || op.gen !== this.motionGen) return;
        }

        if (shouldApproach && tracker.approachSeat) {
          if (this.dockedSeat === seat && this.approachStatus === "docked_at_seat") return;
          this.approachStatus = "approaching";
          this.host.onStateChange();
          const anchor = this.seatMap?.seats.find((s) => s.seat === seat);
          const res = await tracker.approachSeat(servo, {
            seat,
            bearingDeg: targetBearing,
            targetFaceHeight: anchor?.targetFaceHeight ?? 0.3,
            maxTravelMs: anchor?.approachMs
              ? Math.min(3800, Math.round(anchor.approachMs * 1.25))
              : 3400,
            signal: op.ac.signal,
            onFaceFrame: (frame) => {
              if (op.gen !== this.motionGen || !frame.primaryTarget) return;
              this.host.choreographer.setGaze({
                x: Math.max(-1, Math.min(1, -frame.primaryTarget.offsetX * 0.75)),
                y: Math.max(-1, Math.min(1, frame.primaryTarget.offsetY * 0.6)),
              });
            },
          });
          if (op.gen !== this.motionGen) return;

          if (res.status === "docked") {
            this.approachStatus = "docked_at_seat";
            this.dockedSeat = seat;
            this.dockedTraveledMs = res.traveledMs;
            this.dockedBearingDeg = res.finalHeadingDeg ?? targetBearing;
            this.blockedReason = null;
            this.host.onFaceAlignedChange(true);
            this.rememberSeatApproachDuration(seat, res.traveledMs);
          } else if (res.status === "blocked" || res.status === "failed") {
            this.approachStatus = "blocked";
            this.blockedTargetSeat = seat;
            this.blockedReason =
              res.failure?.reason ?? "Path blocked or tabletop edge detected; robot stopped safely";
            this.lastError = res.failure ?? null;
          }
          return;
        }

        if (!tracker.turnToBearing) {
          handled = false;
          return;
        }
        const refineWithFace =
          reason === "dealing" || reason === "speaking" || reason === "leave_action";
        const turnRes = await tracker.turnToBearing(servo, targetBearing, {
          signal: op.ac.signal,
          toleranceDeg: 4.5,
          refineWithFace,
          faceRefineTimeoutMs: reason === "dealing" ? 1500 : 950,
          onFaceFrame: (frame) => {
            if (op.gen !== this.motionGen || !frame.primaryTarget) return;
            this.host.choreographer.setGaze({
              x: Math.max(-1, Math.min(1, -frame.primaryTarget.offsetX * 0.75)),
              y: Math.max(-1, Math.min(1, frame.primaryTarget.offsetY * 0.6)),
            });
          },
        });
        if (op.gen !== this.motionGen) return;

        if (reason === "dealing") {
          this.host.onFaceAlignedChange(turnRes.faceAligned || turnRes.status === "arrived");
        }
        if (turnRes.status === "blocked" || turnRes.status === "failed") {
          this.lastError = turnRes.failure ?? null;
        }
        handled = turnRes.status !== "degraded";
      } catch (error) {
        if (op.gen === this.motionGen) {
          const failure = extractPluginFailure(error, "werewolf.spatial.focus", "ERR_SPATIAL_FOCUS_FAILED");
          this.lastError = failure;
          if (this.approachStatus === "approaching" || this.approachStatus === "returning_center") {
            this.approachStatus = "blocked";
            this.blockedTargetSeat = seat;
            this.blockedReason = failure.reason;
          }
        }
      } finally {
        this.endMotionOperation(op.ac);
        this.host.onStateChange();
      }
    })();
    this.chainCleanup(task);
    await task;
    return handled;
  }

  async ensureReturnedToCenter(): Promise<void> {
    if (this.inFlightReturnPromise) {
      await this.inFlightReturnPromise;
      return;
    }
    if (this.dockedSeat === null || this.dockedTraveledMs <= 0) {
      this.approachStatus = "at_center";
      this.dockedSeat = null;
      this.dockedTraveledMs = 0;
      this.host.onStateChange();
      return;
    }
    const op = this.beginMotionOperation();
    const task = (async () => {
      try {
        await op.waitPrev;
        if (op.gen !== this.motionGen) return;
        await this.runReturnToCenter(op.gen, op.ac.signal);
      } finally {
        this.endMotionOperation(op.ac);
      }
    })();
    this.chainCleanup(task);
    await task;
  }

  async resumeBlockedApproach(): Promise<void> {
    const seat = this.blockedTargetSeat ?? this.activeTargetSeat;
    this.blockedReason = null;
    this.blockedTargetSeat = null;
    this.approachStatus = "at_center";
    this.host.onStateChange();
    if (seat !== null) {
      await this.focusSeat(seat, "dealing", { allowApproach: true });
    }
  }

  resetAfterFallbackToCenterPivot(): void {
    this.freezeMotion("fallback_center");
    this.approachStatus = "at_center";
    this.dockedSeat = null;
    this.dockedTraveledMs = 0;
    this.blockedReason = null;
    this.blockedTargetSeat = null;
    this.lastError = null;
    this.host.onStateChange();
  }

  private async runReturnToCenter(gen: number, signal: AbortSignal): Promise<boolean> {
    const tracker = this.host.getTracker();
    const servo = this.host.choreographer.getUsableServo();
    if (!tracker?.returnToCenter || !servo || this.dockedTraveledMs <= 0) {
      this.approachStatus = "at_center";
      this.dockedSeat = null;
      this.dockedTraveledMs = 0;
      this.host.onStateChange();
      return true;
    }

    this.approachStatus = "returning_center";
    this.host.onStateChange();

    const run = (async (): Promise<boolean> => {
      try {
        const res = await tracker.returnToCenter!(servo, {
          traveledMs: this.dockedTraveledMs,
          seatBearingDeg: this.dockedBearingDeg,
          signal,
        });
        if (gen !== this.motionGen) return false;
        if (res.status === "returned") {
          this.approachStatus = "at_center";
          this.dockedSeat = null;
          this.dockedTraveledMs = 0;
          this.host.onStateChange();
          return true;
        }
        this.approachStatus = "blocked";
        this.blockedReason =
          res.failure?.reason ?? "Stopped while returning to table center; please place robot at center";
        this.lastError = res.failure ?? null;
        this.host.onStateChange();
        return false;
      } catch (error) {
        if (gen !== this.motionGen) return false;
        const failure = extractPluginFailure(error, "werewolf.spatial.return", "ERR_RETURN_FAILED");
        this.approachStatus = "blocked";
        this.blockedReason = failure.reason;
        this.lastError = failure;
        this.host.onStateChange();
        return false;
      }
    })();

    this.inFlightReturnPromise = run;
    try {
      return await run;
    } finally {
      if (this.inFlightReturnPromise === run) {
        this.inFlightReturnPromise = null;
      }
    }
  }

  private beginMotionOperation(): {
    readonly gen: number;
    readonly ac: AbortController;
    readonly waitPrev: Promise<void>;
  } {
    this.motionGen += 1;
    if (this.activeMotionAbort) {
      this.activeMotionAbort.abort();
    }
    const ac = new AbortController();
    this.activeMotionAbort = ac;
    return { gen: this.motionGen, ac, waitPrev: this.motionCleanupTail };
  }

  private endMotionOperation(ac: AbortController): void {
    if (this.activeMotionAbort === ac) {
      this.activeMotionAbort = null;
    }
  }

  private chainCleanup(promise: Promise<unknown>): void {
    this.motionCleanupTail = this.motionCleanupTail
      .then(() => promise)
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private commitSeatMap(next: TabletopSeatMap, notify = true): void {
    this.seatMap = next;
    this.mapReusable = next.seats.some((s) => s.bearingDeg !== null);
    this.scanDetectedCount = next.seats.filter((s) => s.bearingDeg !== null).length;
    if (this.scanStatus !== "scanning" && this.scanStatus !== "calibrating") {
      this.scanStatus =
        next.unassignedCandidates.length > 0
          ? "review"
          : this.mapReusable
            ? "ready"
            : "idle";
    }
    this.host.getTracker()?.saveSeatMap?.(next);
    this.syncPortraitsToEngine(next);
    if (notify) this.host.onStateChange();
  }

  private rememberSeatApproachDuration(seat: number, traveledMs: number): void {
    if (!this.seatMap || traveledMs < 150) return;
    const idx = seat - 1;
    if (idx < 0 || idx >= this.seatMap.seats.length) return;
    const nextSeats = [...this.seatMap.seats];
    nextSeats[idx] = { ...nextSeats[idx]!, approachMs: Math.round(traveledMs) };
    this.seatMap = { ...this.seatMap, seats: nextSeats, updatedAtMs: Date.now() };
    this.host.getTracker()?.saveSeatMap?.(this.seatMap);
  }

  private syncPortraitsToEngine(map: TabletopSeatMap): void {
    const count = this.host.getPlayerCount();
    for (const anchor of map.seats) {
      if (anchor.seat >= 1 && anchor.seat <= count && anchor.portraitUri) {
        this.host.setSeatPortrait(anchor.seat, anchor.portraitUri);
      }
    }
  }
}

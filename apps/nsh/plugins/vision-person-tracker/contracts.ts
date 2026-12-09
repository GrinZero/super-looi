import type { BodyServoLease } from "../../runtime/plugins/contracts.js";
import type {
  DetectedCameraFace,
  PluginFailure,
} from "../../runtime/plugins/shared-types.js";

export type { DetectedCameraFace };

export const PERSON_TRACKER_SERVICE_ID = "vision.person-tracker" as const;

export type PersonTrackerDispose = () => void | Promise<void>;

export interface PersonTrackerScopeLike {
  readonly id: string;
  readonly active: boolean;
  onDispose(cleanup: PersonTrackerDispose): PersonTrackerDispose;
}

export interface SmoothedPersonTarget {
  readonly trackId: number;
  /** Smoothed horizontal center offset in landscape: -1.0 (left) .. 0.0 (center) .. +1.0 (right) */
  readonly offsetX: number;
  /** Smoothed vertical center offset in landscape: -1.0 (top) .. 0.0 (center) .. +1.0 (bottom) */
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
  readonly confidence: number;
  readonly rawOffsetX: number;
  readonly rawOffsetY: number;
}

export interface PersonTrackingFrame {
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
  readonly faceCount: number;
  readonly primaryTarget: SmoothedPersonTarget | null;
  readonly faces: readonly DetectedCameraFace[];
}

export interface AcquirePersonTrackingOptions {
  readonly maxFps?: number;
  readonly smoothingAlpha?: number;
  readonly maxDimension?: 320 | 640;
}

export interface PersonTrackingSubscription {
  readonly previewSessionId: string;
  readonly release: PersonTrackerDispose;
}

export interface CapturedPersonPortrait {
  /** Memory-only JPEG thumbnail (`data:image/jpeg;base64,...`), never written to disk */
  readonly dataUri: string;
  readonly width: number;
  readonly height: number;
  readonly primaryTarget: SmoothedPersonTarget | null;
  readonly capturedAtMs: number;
}

export interface TabletopCalibrationProfile {
  /** Motor turn polarity that produces clockwise (+headingDeg) rotation: `-1` (LOOI default) or `+1`. */
  readonly cwTurnSign: 1 | -1;
  /** Minimum turn command magnitude that overcomes tabletop friction. */
  readonly deadzoneTurn: number;
  /** Reference turn command magnitude used during angular rate calibration. */
  readonly refTurn: number;
  /** Measured angular velocity (deg/s) at `refTurn`. */
  readonly degPerSecAtRef: number;
  /** Optional steering trim applied during straight approach (`-15..+15`). */
  readonly forwardTrimTurn: number;
  readonly calibratedAtMs: number;
  readonly source: "default" | "calibrated";
}

export interface TabletopSeatAnchor {
  readonly seat: number;
  /** Absolute clockwise bearing in `[0, 360)` relative to Seat 1 reference. `null` if unmapped. */
  readonly bearingDeg: number | null;
  /** Disk-backed `file://` URI (or fallback `data:image/jpeg;base64,...`) cropped portrait. */
  readonly portraitUri: string | null;
  readonly portraitId: string | null;
  /** Learned radial travel duration (ms) from table center to this seat in approach mode. */
  readonly approachMs: number | null;
  /** Desired face height ratio when docked in front of this seat (`0.22..0.42`). */
  readonly targetFaceHeight: number;
  readonly confidence: number;
  readonly status: "confirmed" | "pending" | "empty";
}

export interface TabletopScanCandidate {
  readonly id: string;
  readonly bearingDeg: number;
  readonly portraitUri: string | null;
  readonly portraitId: string | null;
  readonly confidence: number;
  readonly sampleCount: number;
}

export interface TabletopSeatMap {
  readonly version: 1;
  readonly playerCount: number;
  /** IMU heading snapshot recorded as Seat 1 = 0° reference when last scanned or aligned. */
  readonly referenceHeadingDeg: number;
  readonly updatedAtMs: number;
  readonly seats: readonly TabletopSeatAnchor[];
  readonly unassignedCandidates: readonly TabletopScanCandidate[];
}

export interface TabletopMotionCapabilities {
  readonly imuAvailable: boolean;
  readonly cameraPermission: "granted" | "denied" | "undetermined" | "unavailable";
  readonly hfovDeg: number | null;
  readonly cliffSupported: boolean;
  readonly calibrated: boolean;
}

export interface TabletopTurnOptions {
  readonly signal?: AbortSignal;
  /** Tolerance in degrees to consider the turn arrived (default `4.5`). */
  readonly toleranceDeg?: number;
  /** Max closed-loop turn duration in ms (default `6500`). */
  readonly timeoutMs?: number;
  /** After IMU arrives near target bearing, optionally run a brief face-centering polish. */
  readonly refineWithFace?: boolean;
  /** Max duration in ms for post-turn face refinement (default `1400`). */
  readonly faceRefineTimeoutMs?: number;
  /** Callback for soft screen gaze updates while refining. */
  readonly onFaceFrame?: (frame: PersonTrackingFrame) => void;
}

export interface TabletopTurnResult {
  readonly status: "arrived" | "preempted" | "blocked" | "degraded" | "failed";
  readonly targetBearingDeg: number;
  readonly finalBearingDeg: number | null;
  readonly residualErrorDeg: number | null;
  readonly faceAligned: boolean;
  readonly durationMs: number;
  readonly failure?: PluginFailure;
}

export interface TabletopScanProgress {
  readonly sweptDeg: number;
  readonly totalDeg: number;
  readonly currentHeadingDeg: number;
  readonly detectedCount: number;
  readonly previewSessionId: string | null;
}

export interface TabletopScanOptions {
  readonly playerCount: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TabletopScanProgress) => void;
  readonly autoCalibrateIfNeeded?: boolean;
}

export interface TabletopScanResult {
  readonly status: "completed" | "cancelled" | "blocked" | "failed";
  readonly seatMap: TabletopSeatMap | null;
  readonly sweptDeg: number;
  readonly failure?: PluginFailure;
}

export interface TabletopApproachOptions {
  readonly seat: number;
  readonly bearingDeg: number;
  readonly targetFaceHeight?: number;
  readonly maxTravelMs?: number;
  readonly signal?: AbortSignal;
  readonly onFaceFrame?: (frame: PersonTrackingFrame) => void;
}

export interface TabletopApproachResult {
  readonly status: "docked" | "blocked" | "preempted" | "failed";
  readonly traveledMs: number;
  readonly finalHeadingDeg: number | null;
  readonly finalFaceHeight: number | null;
  readonly cliffTriggered: boolean;
  readonly failure?: PluginFailure;
}

export interface TabletopReturnCenterOptions {
  readonly traveledMs: number;
  readonly seatBearingDeg: number;
  readonly signal?: AbortSignal;
}

export interface TabletopReturnCenterResult {
  readonly status: "returned" | "blocked" | "preempted" | "failed";
  readonly returnedMs: number;
  readonly cliffTriggered: boolean;
  readonly failure?: PluginFailure;
}

export type TabletopServoActuator = Pick<
  BodyServoLease,
  "setDriveVector" | "stopNow" | "setHeadDegrees" | "onPreempted"
>;

export interface PersonTrackerService {
  permissionStatus(): "granted" | "denied" | "undetermined" | "unavailable";
  requestPermission(): Promise<"granted" | "denied" | "unavailable">;
  isStreaming(): boolean;
  latestFrame(): PersonTrackingFrame | null;
  acquireTracking(
    options: AcquirePersonTrackingOptions,
    listener: (frame: PersonTrackingFrame) => void,
    scope?: PersonTrackerScopeLike,
  ): Promise<PersonTrackingSubscription>;
  capturePortrait(options?: { readonly maxDimension?: 320 | 640 }): Promise<CapturedPersonPortrait>;

  // --- Tabletop Spatial & Closed-Loop Embodied Motion Extensions (v1.2+) ---
  getMotionCapabilities?(): TabletopMotionCapabilities;
  getCurrentHeadingDeg?(): number | null;
  getCalibration?(): TabletopCalibrationProfile;
  calibrateBase?(
    servo: TabletopServoActuator,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly profile: TabletopCalibrationProfile; readonly failure?: PluginFailure }>;
  turnToBearing?(
    servo: TabletopServoActuator,
    targetBearingDeg: number,
    options?: TabletopTurnOptions,
  ): Promise<TabletopTurnResult>;
  scanTabletopRing?(
    servo: TabletopServoActuator,
    options: TabletopScanOptions,
  ): Promise<TabletopScanResult>;
  alignSeatOne?(options?: {
    readonly playerCount?: number;
    readonly useCameraFaceOffset?: boolean;
  }): Promise<TabletopSeatMap | null>;
  getSeatMap?(): TabletopSeatMap | null;
  saveSeatMap?(seatMap: TabletopSeatMap | null): void;
  captureSeatCroppedPortrait?(options?: {
    readonly seat?: number;
    readonly maxDimension?: 320 | 640;
  }): Promise<{ readonly uri: string; readonly portraitId: string | null } | null>;
  deleteSeatPortrait?(portraitIdOrUri: string): boolean;
  approachSeat?(
    servo: TabletopServoActuator,
    options: TabletopApproachOptions,
  ): Promise<TabletopApproachResult>;
  returnToCenter?(
    servo: TabletopServoActuator,
    options: TabletopReturnCenterOptions,
  ): Promise<TabletopReturnCenterResult>;
}

export type CompanionTrackingStatus =
  | "idle"
  | "searching"
  | "centered"
  | "turning_left"
  | "turning_right"
  | "preempted"
  | "yielded_to_consumer";

export type CompanionActuatorMode =
  | "idle"
  | "gaze_only"
  | "servo_and_gaze"
  | "preempted"
  | "yielded_to_consumer";

export interface VisionPersonTrackerState {
  readonly permission: "granted" | "denied" | "undetermined" | "unavailable";
  readonly streaming: boolean;
  readonly activeSubscribers: number;
  readonly previewSessionId: string | null;
  readonly calibrationPreviewOpen: boolean;
  readonly companionFollowEnabled: boolean;
  readonly trackingStatus: CompanionTrackingStatus;
  readonly actuatorMode: CompanionActuatorMode;
  readonly commandedTurn: number;
  readonly commandedPitchDegrees: number | null;
  readonly smoothingAlpha: number;
  readonly maxFps: number;
  readonly faceCount: number;
  readonly primaryTarget: SmoothedPersonTarget | null;
  readonly lastFrameAtMs: number | null;
  readonly lastPortrait: CapturedPersonPortrait | null;
  readonly lastError: string | null;
}

export type VisionPersonTrackerCommand =
  | { readonly type: "request_permission" }
  | { readonly type: "set_calibration_preview"; readonly open: boolean }
  | { readonly type: "set_companion_follow"; readonly enabled: boolean }
  | { readonly type: "capture_portrait" }
  | {
      readonly type: "update_settings";
      readonly smoothingAlpha?: number;
      readonly maxFps?: number;
    };

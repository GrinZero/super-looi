export type EmbodiedCameraFacing = "front" | "back";
export type EmbodiedCameraDimension = 320 | 640 | 1280;
export type EmbodiedCameraPermission = "granted" | "denied" | "undetermined" | "unavailable";

export type EmbodiedBodyPulseAction =
  | "head_up"
  | "head_center"
  | "head_down"
  | "head_set"
  | "forward"
  | "backward"
  | "turn_left"
  | "turn_right"
  | "move"
  | "light_on"
  | "light_off"
  | "light_set"
  | "read_power"
  | "stop";

export type MobileEmbodiedMethod =
  | "mobile.embodied.status"
  | "mobile.camera.capture"
  | "mobile.camera.stream.start"
  | "mobile.camera.stream.stop"
  | "mobile.body.pulse"
  | "mobile.body.servo.drive"
  | "mobile.body.stop"
  | "mobile.motion.heading";

export const MOBILE_EMBODIED_METHODS: ReadonlySet<string> = new Set<MobileEmbodiedMethod>([
  "mobile.embodied.status",
  "mobile.camera.capture",
  "mobile.camera.stream.start",
  "mobile.camera.stream.stop",
  "mobile.body.pulse",
  "mobile.body.servo.drive",
  "mobile.body.stop",
  "mobile.motion.heading",
]);

export interface EmbodiedCameraFace {
  readonly trackId: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
  readonly confidence: number;
}

export interface MobileCameraCaptureParams {
  readonly facing?: EmbodiedCameraFacing;
  readonly maxDimension?: EmbodiedCameraDimension;
}

export interface MobileCameraStreamStartParams {
  readonly facing?: EmbodiedCameraFacing;
  readonly maxDimension?: EmbodiedCameraDimension;
  readonly maxFps?: number;
}

export interface MobileCameraFrameResult {
  readonly seq: number;
  readonly facing: EmbodiedCameraFacing;
  readonly width: number;
  readonly height: number;
  readonly capturedAtMs: number;
  readonly hfovDeg?: number;
  readonly jpegBase64: string;
  readonly byteLength: number;
  readonly faces: readonly EmbodiedCameraFace[];
}

export interface MobileCameraStreamState {
  readonly active: boolean;
  readonly facing: EmbodiedCameraFacing;
  readonly maxDimension: EmbodiedCameraDimension;
  readonly maxFps: number;
  readonly permission: EmbodiedCameraPermission;
  readonly hfovDeg: number | null;
  readonly framesSent: number;
  readonly latestSeq: number;
  readonly latestCapturedAtMs: number | null;
}

export interface MobileBodyPulseParams {
  readonly action: EmbodiedBodyPulseAction;
  readonly durationMs?: number;
  readonly headDegrees?: number;
  readonly brightness?: number;
  readonly speed?: number;
  readonly turn?: number;
}

export interface MobileBodyPulseResult {
  readonly action: EmbodiedBodyPulseAction;
  readonly status: "verified" | "sent" | "rejected" | "failed";
  readonly simulation: boolean;
  readonly isDocked: boolean;
  readonly headDegrees: number;
  readonly lightOn: boolean;
  readonly lightBrightness: number;
  readonly powerStatus: Record<string, unknown> | null;
  readonly speed?: number;
  readonly turn?: number;
  readonly durationMs: number | null;
  readonly stopCommandAt: string | null;
  readonly recordedAt: string;
  readonly reason?: string;
}

export interface MobileBodyServoDriveParams {
  readonly speed: number;
  readonly turn: number;
  readonly ttlMs?: number;
}

export interface MobileBodyServoDriveResult {
  readonly active: boolean;
  readonly speed: number;
  readonly turn: number;
  readonly ttlMs: number;
  readonly expiresAtMs: number;
}

export interface MobileBodyStopResult {
  readonly stopped: true;
  readonly servoReleased: boolean;
  readonly receipt?: MobileBodyPulseResult;
  readonly stoppedAtMs: number;
}

export interface MobileMotionHeadingParams {
  readonly resetHeadingDeg?: number;
}

export interface MobileMotionHeadingResult {
  readonly availability: "available" | "unavailable";
  readonly headingDeg: number | null;
  readonly deltaDeg: number | null;
  readonly pitchDeg: number | null;
  readonly rollDeg: number | null;
  readonly monotonicMs: number | null;
}

export interface MobileEmbodiedBodySnapshot {
  readonly available: boolean;
  readonly connected: boolean;
  readonly isDocked: boolean;
  readonly simulation: boolean;
  readonly supervisorState: string;
  readonly headDegrees: number;
  readonly lightOn: boolean;
  readonly lightBrightness: number;
  readonly powerStatus: Record<string, unknown> | null;
  readonly cliffState: {
    readonly flTriggered: boolean;
    readonly frTriggered: boolean;
    readonly rlTriggered: boolean;
    readonly rrTriggered: boolean;
    readonly anyTriggered: boolean;
    readonly receivedAtMs: number;
  } | null;
  readonly servoActive: boolean;
  readonly servoExpiresAtMs: number | null;
}

export interface MobileEmbodiedStatus {
  readonly modeActive: boolean;
  readonly foregroundActive: boolean;
  readonly camera: MobileCameraStreamState;
  readonly body: MobileEmbodiedBodySnapshot;
  readonly motion: MobileMotionHeadingResult;
  readonly updatedAtMs: number;
}

export interface MobileEmbodiedChangedEvent {
  readonly modeActive: boolean;
  readonly streaming: boolean;
  readonly facing: EmbodiedCameraFacing;
  readonly servoActive: boolean;
  readonly reason?: string;
  readonly updatedAtMs: number;
}

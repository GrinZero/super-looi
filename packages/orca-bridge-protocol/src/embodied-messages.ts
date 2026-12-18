export type EmbodiedCameraFacing = "front" | "back";
export type EmbodiedCameraDimension = 320 | 640 | 1280;
export type EmbodiedCameraPermission = "granted" | "denied" | "undetermined" | "unavailable";
export type EmbodiedWebRtcConnectionState = "idle" | "connecting" | "connected" | "failed" | "closed";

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
  | "mobile.webrtc.offer"
  | "mobile.webrtc.ice"
  | "mobile.webrtc.reconfigure"
  | "mobile.webrtc.close"
  | "mobile.body.pulse"
  | "mobile.body.servo.drive"
  | "mobile.body.stop"
  | "mobile.motion.heading";

export const MOBILE_EMBODIED_METHODS: ReadonlySet<string> = new Set<MobileEmbodiedMethod>([
  "mobile.embodied.status",
  "mobile.camera.capture",
  "mobile.webrtc.offer",
  "mobile.webrtc.ice",
  "mobile.webrtc.reconfigure",
  "mobile.webrtc.close",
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

export interface MobileCameraHardwareState {
  readonly facing: EmbodiedCameraFacing;
  readonly permission: EmbodiedCameraPermission;
  readonly hfovDeg: number | null;
  readonly latestCapturedAtMs: number | null;
}

export interface MobileWebRtcIceCandidate {
  readonly candidate: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

export interface MobileWebRtcOfferParams {
  readonly sessionId: string;
  readonly sdp: string;
  readonly facing?: EmbodiedCameraFacing;
  readonly maxDimension?: EmbodiedCameraDimension;
  readonly maxFps?: number;
  readonly audioReceive?: boolean;
  readonly audioSend?: boolean;
}

export interface MobileWebRtcAnswerResult {
  readonly sessionId: string;
  readonly sdp: string;
  readonly candidates: readonly MobileWebRtcIceCandidate[];
  readonly facing: EmbodiedCameraFacing;
  readonly maxDimension: EmbodiedCameraDimension;
  readonly maxFps: number;
  readonly audioReceive: boolean;
  readonly audioSend: boolean;
  readonly videoCodec: string;
  readonly audioCodec: string;
}

export interface MobileWebRtcIceParams {
  readonly sessionId: string;
  readonly candidate: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

export interface MobileWebRtcIceResult {
  readonly accepted: boolean;
}

export interface MobileWebRtcReconfigureParams {
  readonly sessionId: string;
  readonly facing?: EmbodiedCameraFacing;
  readonly maxDimension?: EmbodiedCameraDimension;
  readonly maxFps?: number;
  readonly audioReceive?: boolean;
  readonly audioSend?: boolean;
  readonly requestKeyframe?: boolean;
}

export interface MobileWebRtcCloseParams {
  readonly sessionId?: string;
  readonly reason?: string;
}

export interface MobileWebRtcState {
  readonly active: boolean;
  readonly sessionId: string | null;
  readonly state: EmbodiedWebRtcConnectionState;
  readonly facing: EmbodiedCameraFacing;
  readonly maxDimension: EmbodiedCameraDimension;
  readonly maxFps: number;
  readonly audioReceive: boolean;
  readonly audioSend: boolean;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly dataChannelOpen: boolean;
  readonly videoFramesSent: number;
  readonly videoWriteErrors?: number;
  readonly videoEncoderErrors?: number;
  readonly lastVideoError?: string | null;
  readonly audioFramesSent: number;
  readonly audioFramesReceived: number;
  readonly updatedAtMs: number;
}

export interface MobileWebRtcIceEvent {
  readonly sessionId: string;
  readonly candidate: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

export interface MobileWebRtcStateEvent {
  readonly sessionId: string | null;
  readonly state: EmbodiedWebRtcConnectionState;
  readonly dataChannelOpen: boolean;
  readonly reason?: string;
  readonly updatedAtMs: number;
}

export type EmbodiedTeleopInboundMessage =
  | {
      readonly type: "servo.drive";
      readonly seq: number;
      readonly speed: number;
      readonly turn: number;
      readonly ttlMs?: number;
    }
  | {
      readonly type: "body.stop";
      readonly seq: number;
    };

export interface EmbodiedTeleopTelemetryMessage {
  readonly type: "telemetry";
  readonly headingDeg: number | null;
  readonly servoActive: boolean;
  readonly cliffAny: boolean;
  readonly ts: number;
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
  readonly camera: MobileCameraHardwareState;
  readonly webrtc: MobileWebRtcState;
  readonly body: MobileEmbodiedBodySnapshot;
  readonly motion: MobileMotionHeadingResult;
  readonly updatedAtMs: number;
}

export interface MobileEmbodiedChangedEvent {
  readonly modeActive: boolean;
  readonly streaming: boolean;
  readonly webrtcState: EmbodiedWebRtcConnectionState;
  readonly facing: EmbodiedCameraFacing;
  readonly audioReceive: boolean;
  readonly audioSend: boolean;
  readonly servoActive: boolean;
  readonly reason?: string;
  readonly updatedAtMs: number;
}

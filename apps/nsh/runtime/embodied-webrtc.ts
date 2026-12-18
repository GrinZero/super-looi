import type {
  EmbodiedCameraDimension,
  EmbodiedCameraFacing,
  EmbodiedWebRtcConnectionState,
  MobileWebRtcAnswerResult,
  MobileWebRtcIceParams,
  MobileWebRtcOfferParams,
  MobileWebRtcReconfigureParams,
  MobileWebRtcState,
} from "@super-looi/orca-bridge-protocol";

export type NativeEmbodiedWebRtcEvent =
  | {
      readonly kind: "ice";
      readonly sessionId: string;
      readonly candidate: string;
      readonly sdpMid?: string | null;
      readonly sdpMLineIndex?: number | null;
    }
  | {
      readonly kind: "state";
      readonly sessionId: string;
      readonly state: EmbodiedWebRtcConnectionState;
      readonly dataChannelOpen: boolean;
      readonly reason?: string;
      readonly updatedAtMs: number;
    }
  | {
      readonly kind: "teleop";
      readonly sessionId: string;
      readonly payloadJson: string;
    }
  | {
      readonly kind: "closed";
      readonly sessionId: string;
      readonly reason?: string;
      readonly updatedAtMs: number;
    };

export interface NativeEmbodiedWebRtcPort {
  acceptOffer(params: {
    readonly sessionId: string;
    readonly sdp: string;
    readonly facing: EmbodiedCameraFacing;
    readonly maxDimension: EmbodiedCameraDimension;
    readonly maxFps: number;
    readonly audioReceive: boolean;
    readonly audioSend: boolean;
  }): Promise<MobileWebRtcAnswerResult>;
  addIceCandidate(params: MobileWebRtcIceParams): Promise<{ readonly accepted: boolean }>;
  reconfigure(params: MobileWebRtcReconfigureParams): Promise<MobileWebRtcState>;
  close(params?: { readonly sessionId?: string; readonly reason?: string }): Promise<MobileWebRtcState>;
  status(): MobileWebRtcState;
  sendTelemetry(sessionId: string, payloadJson: string): boolean;
  nextEvent(sessionId: string, timeoutMs?: number): Promise<NativeEmbodiedWebRtcEvent | null>;
}

export function createIdleWebRtcState(): MobileWebRtcState {
  return {
    active: false,
    sessionId: null,
    state: "idle",
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
    videoCodec: null,
    audioCodec: null,
    dataChannelOpen: false,
    videoFramesSent: 0,
    audioFramesSent: 0,
    audioFramesReceived: 0,
    updatedAtMs: Date.now(),
  };
}

function createWebRtcError(stage: string, code: string, reason: string): Error {
  return Object.assign(new Error(`[stage=${stage} code=${code}] ${reason}`), {
    stage,
    code,
  });
}

/**
 * Coordinates the native Rust `str0m` WebRTC media host for embodied streaming:
 * enforces foreground gating and immediate hardware teardown on backgrounding or disposal.
 */
export class EmbodiedWebRtcBroker {
  private port: NativeEmbodiedWebRtcPort | null = null;
  private foregroundActive = true;
  private closed = false;

  attachNativePort(port: NativeEmbodiedWebRtcPort | null): void {
    if (this.port && this.port !== port) {
      void this.port.close({ reason: "port_detached" }).catch(() => {});
    }
    this.port = port;
    if (port && !this.foregroundActive) {
      void port.close({ reason: "app_backgrounded" }).catch(() => {});
    }
  }

  isAvailable(): boolean {
    return Boolean(this.port) && !this.closed;
  }

  setForegroundActive(active: boolean): void {
    if (this.foregroundActive === active) return;
    this.foregroundActive = active;
    if (!active && this.port) {
      void this.port.close({ reason: "app_backgrounded" }).catch(() => {});
    }
  }

  private requirePort(stage: string): NativeEmbodiedWebRtcPort {
    if (this.closed) {
      throw createWebRtcError(stage, "ERR_WEBRTC_CLOSED", "Embodied WebRTC broker is closed");
    }
    if (!this.foregroundActive) {
      throw createWebRtcError(
        stage,
        "ERR_APP_BACKGROUNDED",
        "Native WebRTC media cannot run while app is backgrounded",
      );
    }
    if (!this.port) {
      throw createWebRtcError(
        stage,
        "ERR_WEBRTC_UNAVAILABLE",
        "Native WebRTC media engine is unavailable on this host",
      );
    }
    return this.port;
  }

  status(): MobileWebRtcState {
    if (!this.port || this.closed) {
      return createIdleWebRtcState();
    }
    try {
      return this.port.status();
    } catch {
      return createIdleWebRtcState();
    }
  }

  async acceptOffer(params: MobileWebRtcOfferParams): Promise<MobileWebRtcAnswerResult> {
    const port = this.requirePort("webrtc.acceptOffer");
    return port.acceptOffer({
      sessionId: params.sessionId,
      sdp: params.sdp,
      facing: params.facing ?? "front",
      maxDimension: params.maxDimension ?? 1280,
      maxFps: params.maxFps ?? 30,
      audioReceive: params.audioReceive ?? true,
      audioSend: params.audioSend ?? true,
    });
  }

  async addIceCandidate(params: MobileWebRtcIceParams): Promise<{ readonly accepted: boolean }> {
    const port = this.requirePort("webrtc.addIceCandidate");
    return port.addIceCandidate(params);
  }

  async reconfigure(params: MobileWebRtcReconfigureParams): Promise<MobileWebRtcState> {
    const port = this.requirePort("webrtc.reconfigure");
    return port.reconfigure(params);
  }

  async close(params?: { readonly sessionId?: string; readonly reason?: string }): Promise<MobileWebRtcState> {
    if (!this.port) return createIdleWebRtcState();
    return this.port.close(params);
  }

  sendTelemetry(sessionId: string, payloadJson: string): boolean {
    if (!this.port || this.closed || !this.foregroundActive) return false;
    try {
      return this.port.sendTelemetry(sessionId, payloadJson);
    } catch {
      return false;
    }
  }

  async nextEvent(sessionId: string, timeoutMs = 5_000): Promise<NativeEmbodiedWebRtcEvent | null> {
    if (!this.port || this.closed) return null;
    return this.port.nextEvent(sessionId, timeoutMs);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    const port = this.port;
    this.port = null;
    if (port) {
      void port.close({ reason: "broker_disposed" }).catch(() => {});
    }
  }
}

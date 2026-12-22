import {
  BridgeProtocolError,
  extractBridgeError,
  validateMobileEmbodiedCall,
  validateTeleopDatagram,
  type EmbodiedBodyPulseAction,
  type EmbodiedCameraDimension,
  type EmbodiedCameraFacing,
  type EmbodiedCameraPermission,
  type EmbodiedTeleopTelemetryMessage,
  type EmbodiedWebRtcConnectionState,
  type MobileBodyPulseResult,
  type MobileBodyServoDriveResult,
  type MobileBodyStopResult,
  type MobileCameraFrameResult,
  type MobileEmbodiedChangedEvent,
  type MobileEmbodiedStatus,
  type MobileMotionHeadingResult,
  type MobileWebRtcAnswerResult,
  type MobileWebRtcIceEvent,
  type MobileWebRtcIceResult,
  type MobileWebRtcState,
  type MobileWebRtcStateEvent,
} from "@super-looi/orca-bridge-protocol";
import { createIdleWebRtcState } from "../../../runtime/embodied-webrtc.js";
import type {
  BodyServoLease,
  EffectScope,
  PluginBodyCapability,
  PluginEmbodiedWebRtcCapability,
  PluginMotionCapability,
  PluginVisionCapability,
} from "../../../runtime/plugins/contracts.js";
import { uint8ArrayToBase64 } from "../../../runtime/plugins/embodied-drivers.js";

export interface EmbodiedUiSnapshot {
  readonly modeActive: boolean;
  readonly cameraPermission: EmbodiedCameraPermission;
  readonly streaming: boolean;
  readonly webrtcState: EmbodiedWebRtcConnectionState;
  readonly facing: EmbodiedCameraFacing;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly audioReceive: boolean;
  readonly audioSend: boolean;
  readonly dataChannelOpen: boolean;
  readonly servoActive: boolean;
  readonly lastAction?: string;
}

export interface EmbodiedControllerOptions {
  readonly scope: EffectScope;
  readonly vision?: PluginVisionCapability;
  readonly webrtc?: PluginEmbodiedWebRtcCapability;
  readonly body?: PluginBodyCapability;
  readonly motion?: PluginMotionCapability;
  readonly onWebRtcIceEvent?: (event: MobileWebRtcIceEvent) => Promise<void> | void;
  readonly onWebRtcStateEvent?: (event: MobileWebRtcStateEvent) => Promise<void> | void;
  readonly onStateChanged: (
    ui: EmbodiedUiSnapshot,
    event: MobileEmbodiedChangedEvent,
  ) => void;
}

const DEFAULT_FACING: EmbodiedCameraFacing = "front";
const DEFAULT_DIMENSION: EmbodiedCameraDimension = 1280;
const DEFAULT_FPS = 30;
const TELEOP_TELEMETRY_INTERVAL_MS = 100;

function toBridgeError(error: unknown, stage: string, fallbackCode: string): BridgeProtocolError {
  if (error instanceof BridgeProtocolError) return error;
  return new BridgeProtocolError(extractBridgeError(error, stage, fallbackCode));
}

export class EmbodiedBridgeController {
  private modeActive = false;
  private modeGen = 0;
  private cameraPermission: EmbodiedCameraPermission = "unavailable";
  private explicitPermissionKnown = false;
  private foregroundActive = true;
  private captureSeq = 0;
  private latestCapturedAtMs: number | null = null;

  private activeWebRtcSessionId: string | null = null;
  private webrtcGen = 0;
  private webrtcState: EmbodiedWebRtcConnectionState = "idle";
  private streamFacing: EmbodiedCameraFacing = DEFAULT_FACING;
  private streamDimension: EmbodiedCameraDimension = DEFAULT_DIMENSION;
  private streamFps = DEFAULT_FPS;
  private audioReceive = true;
  private audioSend = true;
  private videoCodec: string | null = null;
  private audioCodec: string | null = null;
  private dataChannelOpen = false;
  private lastTeleopSeq = -1;
  private telemetryTimer?: ReturnType<typeof setInterval>;

  private servoLease?: BodyServoLease;
  private servoAcquiringPromise?: Promise<BodyServoLease>;
  private servoPreemptUnsub?: () => void;
  private servoWatchdog?: ReturnType<typeof setTimeout>;
  private servoExpiresAtMs: number | null = null;
  private servoGen = 0;
  private lastAction?: string;

  constructor(private readonly options: EmbodiedControllerOptions) {
    this.syncCameraPermission(true);
    options.scope.onDispose(() => {
      void this.teardownHardware("scope_disposed");
    });
  }

  getUiSnapshot(): EmbodiedUiSnapshot {
    const streaming =
      Boolean(this.activeWebRtcSessionId) &&
      (this.webrtcState === "connecting" || this.webrtcState === "connected");
    return {
      modeActive: this.modeActive,
      cameraPermission: this.cameraPermission,
      streaming,
      webrtcState: this.webrtcState,
      facing: this.streamFacing,
      videoCodec: this.videoCodec,
      audioCodec: this.audioCodec,
      audioReceive: this.audioReceive,
      audioSend: this.audioSend,
      dataChannelOpen: this.dataChannelOpen,
      servoActive: Boolean(this.servoLease),
      ...(this.lastAction ? { lastAction: this.lastAction } : {}),
    };
  }

  restorePersistedMode(active: boolean): EmbodiedUiSnapshot {
    this.modeGen += 1;
    this.explicitPermissionKnown = false;
    this.syncCameraPermission(true);
    this.modeActive = active;
    if (active) {
      this.lastAction = "mode:restored";
    }
    return this.getUiSnapshot();
  }

  refreshCameraPermission(): EmbodiedUiSnapshot {
    this.syncCameraPermission(true);
    return this.getUiSnapshot();
  }

  notifyCurrentState(reason: string): void {
    this.emitStateChanged(reason);
  }

  async setModeActive(active: boolean): Promise<EmbodiedUiSnapshot> {
    if (this.modeActive === active) {
      return this.getUiSnapshot();
    }
    const gen = ++this.modeGen;
    this.modeActive = active;
    if (active) {
      const currentPerm = this.syncCameraPermission(true);
      if (this.options.vision && currentPerm === "undetermined") {
        let requested: "granted" | "denied" | "unavailable";
        try {
          requested = await this.options.vision.requestPermission();
        } catch (error) {
          if (gen !== this.modeGen || !this.modeActive) {
            return this.getUiSnapshot();
          }
          this.modeActive = false;
          this.explicitPermissionKnown = false;
          this.syncCameraPermission(true);
          this.lastAction = "camera.permission_error";
          this.emitStateChanged("camera_permission_error");
          throw toBridgeError(error, "mobile.camera.permission", "ERR_CAMERA_PERMISSION_REQUEST_FAILED");
        }
        if (gen !== this.modeGen || !this.modeActive) {
          return this.getUiSnapshot();
        }
        this.cameraPermission = requested;
        this.explicitPermissionKnown =
          this.options.vision.permissionStatus() === "undetermined";
      }
      this.lastAction =
        this.cameraPermission === "denied"
          ? "camera.permission_denied"
          : this.cameraPermission === "unavailable"
            ? "camera.permission_unavailable"
            : "mode:enabled";
      this.emitStateChanged("mode_enabled");
      return this.getUiSnapshot();
    }
    await this.teardownHardware("mode_disabled", false);
    if (gen !== this.modeGen) {
      return this.getUiSnapshot();
    }
    this.lastAction = "mode:disabled";
    this.emitStateChanged("mode_disabled");
    return this.getUiSnapshot();
  }

  async onForegroundChange(active: boolean): Promise<void> {
    this.foregroundActive = active;
    if (!active) {
      await this.teardownHardware("app_backgrounded");
      return;
    }
    const prevPerm = this.cameraPermission;
    const nextPerm = this.syncCameraPermission(true);
    if (nextPerm !== prevPerm) {
      this.emitStateChanged("camera_permission_changed");
    }
  }

  async onConnectionLost(reason: string): Promise<void> {
    await this.teardownHardware(`bridge_${reason}`);
  }

  async emergencyStop(reason = "user_emergency_stop"): Promise<MobileBodyStopResult> {
    const gen = ++this.modeGen;
    this.modeActive = false;
    const hadServo = Boolean(this.servoLease || this.servoAcquiringPromise);
    await this.closeWebRtcInternal(reason, true);
    await this.releaseServo(true);
    let receipt: MobileBodyPulseResult | undefined;
    if (this.options.body) {
      try {
        receipt = (await this.options.body.pulse({ action: "stop" })) as unknown as MobileBodyPulseResult;
      } catch {
        // Best-effort hard stop even if BLE is currently disconnected.
      }
    }
    if (gen === this.modeGen) {
      this.lastAction = `stop:${reason}`;
      this.emitStateChanged(reason);
    }
    return {
      stopped: true,
      servoReleased: hadServo,
      ...(receipt ? { receipt } : {}),
      stoppedAtMs: Date.now(),
    };
  }

  async handleRequest(method: string, rawParams: Record<string, unknown>): Promise<unknown> {
    const validated = validateMobileEmbodiedCall(method, rawParams);
    const params = validated.params;

    switch (validated.method) {
      case "mobile.embodied.status":
        return this.getStatus();
      case "mobile.body.stop":
        return this.stopBody("remote_stop");
      case "mobile.webrtc.close":
        return this.closeWebRtc(
          typeof params.sessionId === "string" ? params.sessionId : undefined,
          typeof params.reason === "string" ? params.reason : "remote_close",
        );
      case "mobile.camera.capture":
        this.assertModeActive("mobile.camera.capture");
        return this.captureFrame({
          facing: params.facing as EmbodiedCameraFacing,
          maxDimension: params.maxDimension as EmbodiedCameraDimension,
        });
      case "mobile.webrtc.offer":
        this.assertModeActive("mobile.webrtc.offer");
        return this.acceptWebRtcOffer({
          sessionId: String(params.sessionId),
          sdp: String(params.sdp),
          facing: params.facing as EmbodiedCameraFacing,
          maxDimension: params.maxDimension as EmbodiedCameraDimension,
          maxFps: Number(params.maxFps),
          audioReceive: Boolean(params.audioReceive),
          audioSend: Boolean(params.audioSend),
        });
      case "mobile.webrtc.ice":
        this.assertModeActive("mobile.webrtc.ice");
        return this.addWebRtcIce({
          sessionId: String(params.sessionId),
          candidate: String(params.candidate),
          sdpMid: typeof params.sdpMid === "string" ? params.sdpMid : null,
          sdpMLineIndex: typeof params.sdpMLineIndex === "number" ? params.sdpMLineIndex : null,
        });
      case "mobile.webrtc.reconfigure":
        this.assertModeActive("mobile.webrtc.reconfigure");
        return this.reconfigureWebRtc({
          sessionId: String(params.sessionId),
          ...(params.facing !== undefined ? { facing: params.facing as EmbodiedCameraFacing } : {}),
          ...(params.maxDimension !== undefined
            ? { maxDimension: params.maxDimension as EmbodiedCameraDimension }
            : {}),
          ...(params.maxFps !== undefined ? { maxFps: Number(params.maxFps) } : {}),
          ...(params.audioReceive !== undefined ? { audioReceive: Boolean(params.audioReceive) } : {}),
          ...(params.audioSend !== undefined ? { audioSend: Boolean(params.audioSend) } : {}),
          ...(params.requestKeyframe !== undefined
            ? { requestKeyframe: Boolean(params.requestKeyframe) }
            : {}),
        });
      case "mobile.body.pulse":
        this.assertModeActive("mobile.body.pulse");
        return this.pulseBody(params);
      case "mobile.body.servo.drive":
        this.assertModeActive("mobile.body.servo.drive");
        return this.driveServo({
          speed: Number(params.speed),
          turn: Number(params.turn),
          ttlMs: Number(params.ttlMs),
        });
      case "mobile.motion.heading":
        this.assertModeActive("mobile.motion.heading");
        return this.readHeading(
          typeof params.resetHeadingDeg === "number" ? params.resetHeadingDeg : undefined,
        );
    }
  }

  getStatus(): MobileEmbodiedStatus {
    const vision = this.options.vision;
    const bodySnap = this.options.body?.status();
    const cliff = this.options.body?.latestCliffState?.() ?? null;
    const motion = this.readMotionSnapshot();
    const webrtc = this.readWebRtcStatus();

    return {
      modeActive: this.modeActive,
      foregroundActive: this.foregroundActive,
      camera: {
        facing: this.streamFacing,
        permission: this.syncCameraPermission(false),
        hfovDeg: vision?.cameraHfovDeg?.(this.streamFacing) ?? null,
        latestCapturedAtMs: this.latestCapturedAtMs,
      },
      webrtc,
      body: {
        available: Boolean(this.options.body),
        connected: Boolean(bodySnap?.connected),
        isDocked: Boolean(bodySnap?.isDocked),
        simulation: Boolean(bodySnap?.simulation),
        supervisorState: bodySnap?.supervisorState ?? "unavailable",
        headDegrees: bodySnap?.headDegrees ?? 0,
        lightOn: Boolean(bodySnap?.lightOn),
        lightBrightness: bodySnap?.lightBrightness ?? 0,
        powerStatus: (bodySnap?.powerStatus as Record<string, unknown> | null) ?? null,
        cliffState: cliff
          ? {
              flTriggered: cliff.flTriggered,
              frTriggered: cliff.frTriggered,
              rlTriggered: cliff.rlTriggered,
              rrTriggered: cliff.rrTriggered,
              anyTriggered: cliff.anyTriggered,
              receivedAtMs: cliff.receivedAtMs,
            }
          : null,
        servoActive: Boolean(this.servoLease),
        servoExpiresAtMs: this.servoExpiresAtMs,
      },
      motion,
      updatedAtMs: Date.now(),
    };
  }

  private readWebRtcStatus(): MobileWebRtcState {
    if (this.options.webrtc?.isAvailable()) {
      try {
        const native = this.options.webrtc.status();
        return {
          ...native,
          sessionId: native.sessionId ?? this.activeWebRtcSessionId,
          facing: native.facing ?? this.streamFacing,
          maxDimension: native.maxDimension ?? this.streamDimension,
          maxFps: native.maxFps ?? this.streamFps,
          audioReceive: native.audioReceive ?? this.audioReceive,
          audioSend: native.audioSend ?? this.audioSend,
          videoCodec: native.videoCodec ?? this.videoCodec,
          audioCodec: native.audioCodec ?? this.audioCodec,
          dataChannelOpen: native.dataChannelOpen ?? this.dataChannelOpen,
        };
      } catch {
        // Fall through to cached state snapshot.
      }
    }
    const base = createIdleWebRtcState();
    return {
      ...base,
      active: Boolean(this.activeWebRtcSessionId),
      sessionId: this.activeWebRtcSessionId,
      state: this.webrtcState,
      facing: this.streamFacing,
      maxDimension: this.streamDimension,
      maxFps: this.streamFps,
      audioReceive: this.audioReceive,
      audioSend: this.audioSend,
      videoCodec: this.videoCodec,
      audioCodec: this.audioCodec,
      dataChannelOpen: this.dataChannelOpen,
      updatedAtMs: Date.now(),
    };
  }

  private assertModeActive(method: string): void {
    const stage = `mobile.embodied.gate(${method})`;
    if (!this.modeActive) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_EMBODIED_MODE_INACTIVE",
        reason: "Embodied remote control mode is not active on mobile. Enable it in Super LOOI -> Orca Bridge settings first.",
      });
    }
    if (!this.foregroundActive) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_APP_BACKGROUNDED",
        reason: "Mobile app is backgrounded; remote embodied actions are paused until the app returns to foreground.",
        retryable: true,
      });
    }
  }

  private requireVision(stage: string): PluginVisionCapability {
    if (!this.options.vision) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_VISION_UNAVAILABLE",
        reason: "Phone camera capability is not granted to orca-bridge",
      });
    }
    return this.options.vision;
  }

  private requireWebRtc(stage: string): PluginEmbodiedWebRtcCapability {
    if (!this.options.webrtc || !this.options.webrtc.isAvailable()) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_WEBRTC_UNAVAILABLE",
        reason: "Native WebRTC media engine is not available on this host",
      });
    }
    return this.options.webrtc;
  }

  private requireBody(stage: string): PluginBodyCapability {
    if (!this.options.body) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_BODY_UNAVAILABLE",
        reason: "LOOI body motion capability is not granted to orca-bridge",
      });
    }
    return this.options.body;
  }

  private async captureFrame(params: {
    facing: EmbodiedCameraFacing;
    maxDimension: EmbodiedCameraDimension;
  }): Promise<MobileCameraFrameResult> {
    const stage = "mobile.camera.capture";
    const vision = this.requireVision(stage);
    const modeGen = this.modeGen;
    let frame: Awaited<ReturnType<PluginVisionCapability["captureFrame"]>>;
    try {
      frame = await vision.captureFrame({
        facing: params.facing,
        maxDimension: params.maxDimension,
      });
    } catch (error) {
      throw toBridgeError(error, stage, "ERR_CAMERA_CAPTURE_FAILED");
    }
    if (modeGen !== this.modeGen || !this.modeActive || !this.foregroundActive) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_CAMERA_CAPTURE_ABORTED",
        reason: "Camera capture was aborted because embodied mode changed or paused before returning frame",
      });
    }
    const seq = ++this.captureSeq;
    this.latestCapturedAtMs = frame.capturedAtMs;
    this.lastAction = `camera.capture:${params.facing}:${frame.width}x${frame.height}`;
    return {
      seq,
      facing: frame.facing,
      width: frame.width,
      height: frame.height,
      capturedAtMs: frame.capturedAtMs,
      ...(frame.hfovDeg !== undefined ? { hfovDeg: frame.hfovDeg } : {}),
      jpegBase64: uint8ArrayToBase64(frame.jpeg),
      byteLength: frame.jpeg.byteLength,
      faces: frame.faces,
    };
  }

  private async acceptWebRtcOffer(params: {
    sessionId: string;
    sdp: string;
    facing: EmbodiedCameraFacing;
    maxDimension: EmbodiedCameraDimension;
    maxFps: number;
    audioReceive: boolean;
    audioSend: boolean;
  }): Promise<MobileWebRtcAnswerResult> {
    const stage = "mobile.webrtc.offer";
    const webrtc = this.requireWebRtc(stage);
    const modeGen = this.modeGen;

    if (this.activeWebRtcSessionId) {
      await this.closeWebRtcInternal("superseded_by_new_offer", false);
    }

    if (modeGen !== this.modeGen || !this.modeActive || !this.foregroundActive) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_WEBRTC_ABORTED",
        reason: "WebRTC session was aborted before negotiating offer",
      });
    }

    const gen = ++this.webrtcGen;
    this.lastTeleopSeq = -1;
    let answer: MobileWebRtcAnswerResult;
    try {
      answer = await webrtc.acceptOffer(params);
    } catch (error) {
      throw toBridgeError(error, stage, "ERR_WEBRTC_OFFER_FAILED");
    }

    if (gen !== this.webrtcGen || modeGen !== this.modeGen || !this.modeActive || !this.foregroundActive) {
      await webrtc.close({ sessionId: answer.sessionId, reason: "offer_aborted" }).catch(() => {});
      throw new BridgeProtocolError({
        stage,
        code: "ERR_WEBRTC_ABORTED",
        reason: "WebRTC session was aborted while negotiating offer",
      });
    }

    this.activeWebRtcSessionId = answer.sessionId;
    this.webrtcState = "connecting";
    this.streamFacing = answer.facing;
    this.streamDimension = answer.maxDimension;
    this.streamFps = answer.maxFps;
    this.audioReceive = answer.audioReceive;
    this.audioSend = answer.audioSend;
    this.videoCodec = answer.videoCodec;
    this.audioCodec = answer.audioCodec;
    this.dataChannelOpen = false;
    this.lastAction = `webrtc:${answer.facing}@${answer.maxDimension}p/${answer.maxFps}fps`;

    this.emitWebRtcStateEvent("offer_accepted");
    this.emitStateChanged("webrtc_offer_accepted");
    this.startWebRtcEventPump(webrtc, answer.sessionId, gen);
    return answer;
  }

  private async addWebRtcIce(params: {
    sessionId: string;
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
  }): Promise<MobileWebRtcIceResult> {
    const stage = "mobile.webrtc.ice";
    const webrtc = this.requireWebRtc(stage);
    if (!this.activeWebRtcSessionId || this.activeWebRtcSessionId !== params.sessionId) {
      return { accepted: false };
    }
    try {
      return await webrtc.addIceCandidate(params);
    } catch (error) {
      throw toBridgeError(error, stage, "ERR_WEBRTC_ICE_FAILED");
    }
  }

  private async reconfigureWebRtc(params: {
    sessionId: string;
    facing?: EmbodiedCameraFacing;
    maxDimension?: EmbodiedCameraDimension;
    maxFps?: number;
    audioReceive?: boolean;
    audioSend?: boolean;
    requestKeyframe?: boolean;
  }): Promise<MobileWebRtcState> {
    const stage = "mobile.webrtc.reconfigure";
    const webrtc = this.requireWebRtc(stage);
    if (!this.activeWebRtcSessionId || this.activeWebRtcSessionId !== params.sessionId) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_WEBRTC_SESSION_NOT_FOUND",
        reason: `No active WebRTC session matching "${params.sessionId}"`,
      });
    }
    try {
      const next = await webrtc.reconfigure(params);
      this.streamFacing = next.facing;
      this.streamDimension = next.maxDimension;
      this.streamFps = next.maxFps;
      this.audioReceive = next.audioReceive;
      this.audioSend = next.audioSend;
      this.webrtcState = next.state;
      this.dataChannelOpen = next.dataChannelOpen;
      this.lastAction = `webrtc.reconfigure:${next.facing}@${next.maxDimension}p/${next.maxFps}fps`;
      this.emitStateChanged("webrtc_reconfigured");
      return next;
    } catch (error) {
      throw toBridgeError(error, stage, "ERR_WEBRTC_RECONFIGURE_FAILED");
    }
  }

  private async closeWebRtc(sessionId: string | undefined, reason: string): Promise<MobileWebRtcState> {
    if (sessionId && this.activeWebRtcSessionId && this.activeWebRtcSessionId !== sessionId) {
      return this.readWebRtcStatus();
    }
    const hadActive = Boolean(this.activeWebRtcSessionId);
    await this.closeWebRtcInternal(reason, true);
    if (hadActive) {
      this.lastAction = `webrtc.closed:${reason}`;
      this.emitStateChanged(reason);
    }
    return this.readWebRtcStatus();
  }

  private async closeWebRtcInternal(reason: string, emitWebRtcEvent: boolean): Promise<void> {
    this.webrtcGen += 1;
    this.stopTelemetryTimer();
    const prevSessionId = this.activeWebRtcSessionId;
    this.activeWebRtcSessionId = null;
    this.dataChannelOpen = false;
    this.lastTeleopSeq = -1;
    this.webrtcState = prevSessionId ? "closed" : "idle";
    if (prevSessionId && this.options.webrtc?.isAvailable()) {
      try {
        await this.options.webrtc.close({ sessionId: prevSessionId, reason });
      } catch {
        // Best-effort teardown.
      }
    }
    if (emitWebRtcEvent && prevSessionId) {
      void this.options.onWebRtcStateEvent?.({
        sessionId: prevSessionId,
        state: "closed",
        dataChannelOpen: false,
        reason,
        updatedAtMs: Date.now(),
      });
    }
  }

  private startWebRtcEventPump(
    webrtc: PluginEmbodiedWebRtcCapability,
    sessionId: string,
    gen: number,
  ): void {
    void (async () => {
      while (
        gen === this.webrtcGen &&
        this.activeWebRtcSessionId === sessionId &&
        this.modeActive &&
        this.foregroundActive
      ) {
        let ev: Awaited<ReturnType<PluginEmbodiedWebRtcCapability["nextEvent"]>>;
        try {
          ev = await webrtc.nextEvent(sessionId, 5_000);
        } catch {
          break;
        }
        if (gen !== this.webrtcGen || this.activeWebRtcSessionId !== sessionId) break;
        if (!ev) continue;

        if (ev.kind === "ice") {
          void this.options.onWebRtcIceEvent?.({
            sessionId: ev.sessionId,
            candidate: ev.candidate,
            ...(ev.sdpMid !== undefined ? { sdpMid: ev.sdpMid } : {}),
            ...(ev.sdpMLineIndex !== undefined ? { sdpMLineIndex: ev.sdpMLineIndex } : {}),
          });
          continue;
        }

        if (ev.kind === "state") {
          this.webrtcState = ev.state;
          this.dataChannelOpen = ev.dataChannelOpen;
          if (ev.dataChannelOpen) {
            this.startTelemetryTimer(webrtc, sessionId, gen);
          } else {
            this.stopTelemetryTimer();
          }
          void this.options.onWebRtcStateEvent?.({
            sessionId: ev.sessionId,
            state: ev.state,
            dataChannelOpen: ev.dataChannelOpen,
            ...(ev.reason ? { reason: ev.reason } : {}),
            updatedAtMs: ev.updatedAtMs,
          });
          this.emitStateChanged(ev.reason ?? `webrtc_${ev.state}`);
          if (ev.state === "closed" || ev.state === "failed") {
            if (gen === this.webrtcGen && this.activeWebRtcSessionId === sessionId) {
              this.stopTelemetryTimer();
              this.activeWebRtcSessionId = null;
              this.dataChannelOpen = false;
            }
            break;
          }
          continue;
        }

        if (ev.kind === "teleop") {
          this.handleTeleopPayload(ev.payloadJson);
          continue;
        }

        if (ev.kind === "closed") {
          this.stopTelemetryTimer();
          if (gen === this.webrtcGen && this.activeWebRtcSessionId === sessionId) {
            this.activeWebRtcSessionId = null;
            this.dataChannelOpen = false;
            this.webrtcState = "closed";
          }
          void this.options.onWebRtcStateEvent?.({
            sessionId: ev.sessionId,
            state: "closed",
            dataChannelOpen: false,
            ...(ev.reason ? { reason: ev.reason } : {}),
            updatedAtMs: ev.updatedAtMs,
          });
          this.emitStateChanged(ev.reason ?? "webrtc_closed");
          break;
        }
      }
    })();
  }

  private handleTeleopPayload(payloadJson: string): void {
    if (!this.modeActive || !this.foregroundActive) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadJson);
    } catch {
      return;
    }
    const msg = validateTeleopDatagram(parsed);
    if (!msg) return;
    if (msg.seq <= this.lastTeleopSeq) {
      // Unordered UDP DataChannel: silently drop stale/out-of-order datagrams.
      return;
    }
    this.lastTeleopSeq = msg.seq;

    if (msg.type === "body.stop") {
      void this.stopBody("dc_stop").catch(() => {});
      return;
    }
    void this.driveServo({
      speed: msg.speed,
      turn: msg.turn,
      ttlMs: msg.ttlMs ?? 600,
    }).catch(() => {});
  }

  private startTelemetryTimer(
    webrtc: PluginEmbodiedWebRtcCapability,
    sessionId: string,
    gen: number,
  ): void {
    this.stopTelemetryTimer();
    this.telemetryTimer = setInterval(() => {
      if (
        gen !== this.webrtcGen ||
        this.activeWebRtcSessionId !== sessionId ||
        !this.dataChannelOpen ||
        !this.modeActive ||
        !this.foregroundActive
      ) {
        this.stopTelemetryTimer();
        return;
      }
      const motion = this.readMotionSnapshot();
      const cliff = this.options.body?.latestCliffState?.() ?? null;
      const telemetry: EmbodiedTeleopTelemetryMessage = {
        type: "telemetry",
        headingDeg: motion.headingDeg,
        servoActive: Boolean(this.servoLease),
        cliffAny: Boolean(cliff?.anyTriggered),
        ts: Date.now(),
      };
      webrtc.sendTelemetry(sessionId, JSON.stringify(telemetry));
    }, TELEOP_TELEMETRY_INTERVAL_MS);
  }

  private stopTelemetryTimer(): void {
    if (this.telemetryTimer !== undefined) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = undefined;
    }
  }

  private async pulseBody(params: Record<string, unknown>): Promise<MobileBodyPulseResult> {
    const stage = "mobile.body.pulse";
    const body = this.requireBody(stage);
    const hadServo = Boolean(this.servoLease || this.servoAcquiringPromise);
    if (hadServo) {
      await this.releaseServo(true);
    }
    const action = params.action as EmbodiedBodyPulseAction;
    try {
      const receipt = await body.pulse({
        action,
        ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {}),
        ...(typeof params.headDegrees === "number" ? { headDegrees: params.headDegrees } : {}),
        ...(typeof params.brightness === "number" ? { brightness: params.brightness } : {}),
        ...(typeof params.speed === "number" ? { speed: params.speed } : {}),
        ...(typeof params.turn === "number" ? { turn: params.turn } : {}),
      });
      this.lastAction = `body.${action}`;
      this.emitStateChanged(`body_pulse_${action}`);
      return receipt as unknown as MobileBodyPulseResult;
    } catch (error) {
      if (hadServo) {
        this.emitStateChanged("servo_released_before_pulse_error");
      }
      throw toBridgeError(error, stage, "ERR_BODY_PULSE_FAILED");
    }
  }

  private async ensureServoLease(
    body: PluginBodyCapability,
    stage: string,
    expectedGen: number,
  ): Promise<BodyServoLease> {
    if (this.servoLease) return this.servoLease;
    if (this.servoAcquiringPromise) {
      const shared = await this.servoAcquiringPromise;
      if (expectedGen !== this.servoGen || !this.modeActive || !this.foregroundActive || this.servoLease !== shared) {
        throw new BridgeProtocolError({
          stage,
          code: "ERR_BODY_SERVO_ABORTED",
          reason: "Servo drive was aborted while acquiring motor lease",
        });
      }
      return shared;
    }

    const acquiring = body.acquireServo("background_companion", this.options.scope);
    this.servoAcquiringPromise = acquiring;
    let lease: BodyServoLease;
    try {
      lease = await acquiring;
    } catch (error) {
      if (this.servoAcquiringPromise === acquiring) {
        this.servoAcquiringPromise = undefined;
      }
      throw toBridgeError(error, stage, "ERR_BODY_SERVO_ACQUIRE_FAILED");
    }
    if (this.servoAcquiringPromise === acquiring) {
      this.servoAcquiringPromise = undefined;
    }

    if (expectedGen !== this.servoGen || !this.modeActive || !this.foregroundActive) {
      await lease.stopNow?.().catch(() => {});
      await lease.release().catch(() => {});
      throw new BridgeProtocolError({
        stage,
        code: "ERR_BODY_SERVO_ABORTED",
        reason: "Servo drive was aborted before motor lease could be activated",
      });
    }

    this.servoLease = lease;
    this.servoPreemptUnsub = lease.onPreempted((reason) => {
      if (this.servoLease !== lease) return;
      this.servoGen += 1;
      this.clearServoWatchdog();
      this.servoLease = undefined;
      this.servoPreemptUnsub = undefined;
      this.servoExpiresAtMs = null;
      this.lastAction = `servo.preempted:${reason}`;
      this.emitStateChanged(`servo_preempted_${reason}`);
    });
    return lease;
  }

  private async driveServo(params: {
    speed: number;
    turn: number;
    ttlMs: number;
  }): Promise<MobileBodyServoDriveResult> {
    const stage = "mobile.body.servo.drive";
    const body = this.requireBody(stage);
    const gen = this.servoGen;

    this.clearServoWatchdog();

    const lease = await this.ensureServoLease(body, stage, gen);
    if (gen !== this.servoGen || !this.modeActive || !this.foregroundActive || this.servoLease !== lease) {
      throw new BridgeProtocolError({
        stage,
        code: "ERR_BODY_SERVO_ABORTED",
        reason: "Servo drive was superseded or stopped before sending drive vector",
      });
    }

    try {
      await lease.setDriveVector(params.speed, params.turn);
    } catch (error) {
      if (this.servoLease === lease) {
        await this.releaseServo(false);
        this.emitStateChanged("servo_drive_failed");
      }
      throw toBridgeError(error, stage, "ERR_BODY_SERVO_DRIVE_FAILED");
    }

    if (gen !== this.servoGen || !this.modeActive || !this.foregroundActive || this.servoLease !== lease) {
      await lease.stopNow?.().catch(() => {});
      if (this.servoLease === lease) {
        await this.releaseServo(true);
        this.emitStateChanged("servo_aborted");
      }
      throw new BridgeProtocolError({
        stage,
        code: "ERR_BODY_SERVO_ABORTED",
        reason: "Servo drive was stopped while drive vector was in flight",
      });
    }

    const expiresAtMs = Date.now() + params.ttlMs;
    this.servoExpiresAtMs = expiresAtMs;
    this.clearServoWatchdog();
    const watchdogGen = this.servoGen;
    this.servoWatchdog = setTimeout(() => {
      this.servoWatchdog = undefined;
      if (watchdogGen !== this.servoGen || this.servoLease !== lease) return;
      void this.releaseServo(true).then(() => {
        if (this.servoGen !== watchdogGen + 1) return;
        this.lastAction = "servo.watchdog_stop";
        this.emitStateChanged("servo_watchdog_expired");
      });
    }, params.ttlMs);

    this.lastAction = `body.servo:${params.speed},${params.turn}`;
    this.emitStateChanged("servo_drive");

    return {
      active: true,
      speed: params.speed,
      turn: params.turn,
      ttlMs: params.ttlMs,
      expiresAtMs,
    };
  }

  private async stopBody(reason: string): Promise<MobileBodyStopResult> {
    const hadServo = Boolean(this.servoLease || this.servoAcquiringPromise);
    await this.releaseServo(true);
    let receipt: MobileBodyPulseResult | undefined;
    if (this.options.body) {
      try {
        receipt = (await this.options.body.pulse({ action: "stop" })) as unknown as MobileBodyPulseResult;
      } catch (error) {
        if (hadServo) {
          this.emitStateChanged("servo_released_before_stop_error");
        }
        throw toBridgeError(error, "mobile.body.stop", "ERR_BODY_STOP_FAILED");
      }
    }
    this.lastAction = `body.stop:${reason}`;
    this.emitStateChanged(reason);
    return {
      stopped: true,
      servoReleased: hadServo,
      ...(receipt ? { receipt } : {}),
      stoppedAtMs: Date.now(),
    };
  }

  private readHeading(resetHeadingDeg?: number): MobileMotionHeadingResult {
    const motion = this.options.motion;
    if (!motion || motion.availability() !== "available") {
      return {
        availability: "unavailable",
        headingDeg: null,
        deltaDeg: null,
        pitchDeg: null,
        rollDeg: null,
        monotonicMs: null,
      };
    }
    const sample =
      resetHeadingDeg !== undefined ? motion.resetHeading(resetHeadingDeg) : motion.latestSample();
    this.lastAction = resetHeadingDeg !== undefined ? `motion.reset:${resetHeadingDeg}` : "motion.heading";
    return this.formatMotionSample(sample);
  }

  private readMotionSnapshot(): MobileMotionHeadingResult {
    const motion = this.options.motion;
    if (!motion || motion.availability() !== "available") {
      return {
        availability: "unavailable",
        headingDeg: null,
        deltaDeg: null,
        pitchDeg: null,
        rollDeg: null,
        monotonicMs: null,
      };
    }
    return this.formatMotionSample(motion.latestSample());
  }

  private formatMotionSample(
    sample: ReturnType<PluginMotionCapability["latestSample"]>,
  ): MobileMotionHeadingResult {
    if (!sample) {
      return {
        availability: "available",
        headingDeg: null,
        deltaDeg: null,
        pitchDeg: null,
        rollDeg: null,
        monotonicMs: null,
      };
    }
    return {
      availability: "available",
      headingDeg: sample.headingDeg,
      deltaDeg: sample.deltaDeg,
      pitchDeg: sample.pitchDeg,
      rollDeg: sample.rollDeg,
      monotonicMs: sample.monotonicMs,
    };
  }

  private clearServoWatchdog(): void {
    if (this.servoWatchdog !== undefined) {
      clearTimeout(this.servoWatchdog);
      this.servoWatchdog = undefined;
    }
  }

  private async releaseServo(stopMotors: boolean): Promise<void> {
    this.servoGen += 1;
    this.clearServoWatchdog();
    this.servoExpiresAtMs = null;
    const lease = this.servoLease;
    const unsub = this.servoPreemptUnsub;
    this.servoLease = undefined;
    this.servoPreemptUnsub = undefined;
    try {
      unsub?.();
    } catch {
      // ignore
    }
    if (!lease) return;
    if (stopMotors) {
      try {
        await lease.stopNow?.();
      } catch {
        // ignore
      }
    }
    try {
      await lease.release();
    } catch {
      // ignore
    }
  }

  private async teardownHardware(reason: string, emit = true): Promise<void> {
    const hadActivity = Boolean(
      this.activeWebRtcSessionId || this.servoLease || this.servoAcquiringPromise,
    );
    await this.closeWebRtcInternal(reason, emit);
    await this.releaseServo(true);
    if (emit && hadActivity) {
      this.emitStateChanged(reason);
    }
  }

  private syncCameraPermission(trustHostStatus: boolean): EmbodiedCameraPermission {
    const raw = this.options.vision ? this.options.vision.permissionStatus() : "unavailable";
    if (
      !trustHostStatus &&
      raw === "undetermined" &&
      this.explicitPermissionKnown &&
      (this.cameraPermission === "denied" || this.cameraPermission === "unavailable")
    ) {
      return this.cameraPermission;
    }
    this.explicitPermissionKnown = false;
    this.cameraPermission = raw;
    return raw;
  }

  private emitWebRtcStateEvent(reason?: string): void {
    void this.options.onWebRtcStateEvent?.({
      sessionId: this.activeWebRtcSessionId,
      state: this.webrtcState,
      dataChannelOpen: this.dataChannelOpen,
      ...(reason ? { reason } : {}),
      updatedAtMs: Date.now(),
    });
  }

  private emitStateChanged(reason: string): void {
    const ui = this.getUiSnapshot();
    const event: MobileEmbodiedChangedEvent = {
      modeActive: ui.modeActive,
      streaming: ui.streaming,
      webrtcState: ui.webrtcState,
      facing: ui.facing,
      audioReceive: ui.audioReceive,
      audioSend: ui.audioSend,
      servoActive: ui.servoActive,
      reason,
      updatedAtMs: Date.now(),
    };
    this.options.onStateChanged(ui, event);
  }
}

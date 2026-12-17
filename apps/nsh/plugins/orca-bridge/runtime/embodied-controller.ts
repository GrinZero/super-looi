import {
  BridgeProtocolError,
  extractBridgeError,
  validateMobileEmbodiedCall,
  type EmbodiedBodyPulseAction,
  type EmbodiedCameraDimension,
  type EmbodiedCameraFacing,
  type MobileBodyPulseResult,
  type MobileBodyServoDriveResult,
  type MobileBodyStopResult,
  type MobileCameraFrameResult,
  type MobileCameraStreamState,
  type MobileEmbodiedChangedEvent,
  type MobileEmbodiedStatus,
  type MobileMotionHeadingResult,
} from "@super-looi/orca-bridge-protocol";
import type {
  BodyServoLease,
  EffectScope,
  PluginBodyCapability,
  PluginMotionCapability,
  PluginVisionCapability,
} from "../../../runtime/plugins/contracts.js";
import { uint8ArrayToBase64 } from "../../../runtime/plugins/embodied-drivers.js";

export interface EmbodiedUiSnapshot {
  readonly modeActive: boolean;
  readonly streaming: boolean;
  readonly facing: EmbodiedCameraFacing;
  readonly framesSent: number;
  readonly servoActive: boolean;
  readonly lastAction?: string;
}

export interface EmbodiedControllerOptions {
  readonly scope: EffectScope;
  readonly vision?: PluginVisionCapability;
  readonly body?: PluginBodyCapability;
  readonly motion?: PluginMotionCapability;
  readonly onFrameEvent: (frame: MobileCameraFrameResult, ui: EmbodiedUiSnapshot) => Promise<void> | void;
  readonly onStateChanged: (
    ui: EmbodiedUiSnapshot,
    event: MobileEmbodiedChangedEvent,
  ) => void;
}

const DEFAULT_FACING: EmbodiedCameraFacing = "front";
const DEFAULT_DIMENSION: EmbodiedCameraDimension = 640;
const DEFAULT_FPS = 5;

function toBridgeError(error: unknown, stage: string, fallbackCode: string): BridgeProtocolError {
  if (error instanceof BridgeProtocolError) return error;
  return new BridgeProtocolError(extractBridgeError(error, stage, fallbackCode));
}

export class EmbodiedBridgeController {
  private modeActive = false;
  private foregroundActive = true;
  private streamHandle?: { readonly previewSessionId: string; close(): void };
  private streamGen = 0;
  private streamFacing: EmbodiedCameraFacing = DEFAULT_FACING;
  private streamDimension: EmbodiedCameraDimension = DEFAULT_DIMENSION;
  private streamFps = DEFAULT_FPS;
  private framesSent = 0;
  private frameSeq = 0;
  private latestCapturedAtMs: number | null = null;
  private servoLease?: BodyServoLease;
  private servoAcquiringPromise?: Promise<BodyServoLease>;
  private servoPreemptUnsub?: () => void;
  private servoWatchdog?: ReturnType<typeof setTimeout>;
  private servoExpiresAtMs: number | null = null;
  private servoGen = 0;
  private lastAction?: string;

  constructor(private readonly options: EmbodiedControllerOptions) {
    options.scope.onDispose(() => {
      void this.teardownHardware("scope_disposed");
    });
  }

  getUiSnapshot(): EmbodiedUiSnapshot {
    return {
      modeActive: this.modeActive,
      streaming: Boolean(this.streamHandle),
      facing: this.streamFacing,
      framesSent: this.framesSent,
      servoActive: Boolean(this.servoLease),
      ...(this.lastAction ? { lastAction: this.lastAction } : {}),
    };
  }

  async setModeActive(active: boolean): Promise<EmbodiedUiSnapshot> {
    if (this.modeActive === active) {
      return this.getUiSnapshot();
    }
    this.modeActive = active;
    if (active) {
      if (this.options.vision && this.options.vision.permissionStatus() === "undetermined") {
        await this.options.vision.requestPermission().catch(() => {});
      }
      this.lastAction = "mode:enabled";
      this.emitStateChanged("mode_enabled");
      return this.getUiSnapshot();
    }
    await this.teardownHardware("mode_disabled", false);
    this.lastAction = "mode:disabled";
    this.emitStateChanged("mode_disabled");
    return this.getUiSnapshot();
  }

  async onForegroundChange(active: boolean): Promise<void> {
    this.foregroundActive = active;
    if (!active) {
      await this.teardownHardware("app_backgrounded");
    }
  }

  async onConnectionLost(reason: string): Promise<void> {
    await this.teardownHardware(`bridge_${reason}`);
  }

  async emergencyStop(reason = "user_emergency_stop"): Promise<MobileBodyStopResult> {
    const hadServo = Boolean(this.servoLease || this.servoAcquiringPromise);
    this.stopStreamInternal();
    await this.releaseServo(true);
    let receipt: MobileBodyPulseResult | undefined;
    if (this.options.body) {
      try {
        receipt = (await this.options.body.pulse({ action: "stop" })) as unknown as MobileBodyPulseResult;
      } catch {
        // Best-effort hard stop even if BLE is currently disconnected.
      }
    }
    this.lastAction = `stop:${reason}`;
    this.emitStateChanged(reason);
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
      case "mobile.camera.stream.stop":
        return this.stopStream("remote_stop");
      case "mobile.camera.capture":
        this.assertModeActive("mobile.camera.capture");
        return this.captureFrame({
          facing: params.facing as EmbodiedCameraFacing,
          maxDimension: params.maxDimension as EmbodiedCameraDimension,
        });
      case "mobile.camera.stream.start":
        this.assertModeActive("mobile.camera.stream.start");
        return this.startStream({
          facing: params.facing as EmbodiedCameraFacing,
          maxDimension: params.maxDimension as EmbodiedCameraDimension,
          maxFps: Number(params.maxFps),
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

    return {
      modeActive: this.modeActive,
      foregroundActive: this.foregroundActive,
      camera: {
        active: Boolean(this.streamHandle),
        facing: this.streamFacing,
        maxDimension: this.streamDimension,
        maxFps: this.streamFps,
        permission: vision ? vision.permissionStatus() : "unavailable",
        hfovDeg: vision?.cameraHfovDeg?.(this.streamFacing) ?? null,
        framesSent: this.framesSent,
        latestSeq: this.frameSeq,
        latestCapturedAtMs: this.latestCapturedAtMs,
      },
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
    try {
      const frame = await vision.captureFrame({
        facing: params.facing,
        maxDimension: params.maxDimension,
      });
      const seq = ++this.frameSeq;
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
    } catch (error) {
      throw toBridgeError(error, stage, "ERR_CAMERA_CAPTURE_FAILED");
    }
  }

  private async startStream(params: {
    facing: EmbodiedCameraFacing;
    maxDimension: EmbodiedCameraDimension;
    maxFps: number;
  }): Promise<MobileCameraStreamState> {
    const stage = "mobile.camera.stream.start";
    const vision = this.requireVision(stage);

    const hadOldStream = Boolean(this.streamHandle);
    this.stopStreamInternal();
    const gen = ++this.streamGen;
    this.streamFacing = params.facing;
    this.streamDimension = params.maxDimension;
    this.streamFps = params.maxFps;
    this.framesSent = 0;

    let handle: { readonly previewSessionId: string; close(): void };
    try {
      handle = await vision.subscribeFrames(
        {
          facing: params.facing,
          maxDimension: params.maxDimension,
          maxFps: params.maxFps,
          includeJpeg: true,
          scope: this.options.scope,
        },
        async (frame) => {
          if (gen !== this.streamGen || !this.modeActive || !this.foregroundActive) return;
          const seq = ++this.frameSeq;
          this.framesSent += 1;
          this.latestCapturedAtMs = frame.capturedAtMs;
          const payload: MobileCameraFrameResult = {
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
          await this.options.onFrameEvent(payload, this.getUiSnapshot());
        },
      );
    } catch (error) {
      if (hadOldStream) {
        this.emitStateChanged("stream_start_failed");
      }
      throw toBridgeError(error, stage, "ERR_CAMERA_STREAM_START_FAILED");
    }

    if (gen !== this.streamGen || !this.modeActive || !this.foregroundActive) {
      handle.close();
      if (hadOldStream) {
        this.emitStateChanged("stream_aborted");
      }
      throw new BridgeProtocolError({
        stage,
        code: "ERR_CAMERA_STREAM_ABORTED",
        reason: "Camera stream was aborted while opening",
      });
    }

    this.streamHandle = handle;
    this.lastAction = `camera.stream:${params.facing}@${params.maxFps}fps`;
    this.emitStateChanged("stream_started");
    return this.getStatus().camera;
  }

  private stopStream(reason: string): MobileCameraStreamState {
    const wasActive = Boolean(this.streamHandle);
    this.stopStreamInternal();
    if (wasActive) {
      this.lastAction = "camera.stream:stopped";
      this.emitStateChanged(reason);
    }
    return this.getStatus().camera;
  }

  private stopStreamInternal(): void {
    this.streamGen += 1;
    if (this.streamHandle) {
      try {
        this.streamHandle.close();
      } catch {
        // Best-effort release.
      }
      this.streamHandle = undefined;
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

  private async ensureServoLease(body: PluginBodyCapability, stage: string, expectedGen: number): Promise<BodyServoLease> {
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

    // Cancel any expiring watchdog before awaiting motor hardware so it cannot fire mid-command.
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
    const hadActivity = Boolean(this.streamHandle || this.servoLease || this.servoAcquiringPromise);
    this.stopStreamInternal();
    await this.releaseServo(true);
    if (emit && hadActivity) {
      this.emitStateChanged(reason);
    }
  }

  private emitStateChanged(reason: string): void {
    const ui = this.getUiSnapshot();
    const event: MobileEmbodiedChangedEvent = {
      modeActive: ui.modeActive,
      streaming: ui.streaming,
      facing: ui.facing,
      servoActive: ui.servoActive,
      reason,
      updatedAtMs: Date.now(),
    };
    this.options.onStateChanged(ui, event);
  }
}

import assert from "node:assert/strict";
import test from "node:test";
import { BodyRuntime, type NativeBlePort } from "../runtime/body.js";
import { MotionBroker, type NativeDeviceMotionPort, type NativeDeviceMotionSample } from "../runtime/device-motion.js";
import { LooiBodyAdapter } from "../runtime/wake-orientation/base-controller.js";
import { WakeOrientationCoordinator, type WakeDoaTelemetry } from "../runtime/wake-orientation/coordinator.js";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";
import type { Vault } from "../runtime/vault.js";

function createVault(initial: Record<string, string> = {}): Vault {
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

class FakeMotionPort implements NativeDeviceMotionPort {
  public available = true;
  public activeSessions = 0;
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
  private onTick?: (dtMs: number) => void;
  private waiters: Array<() => void> = [];

  setTickHook(hook?: (dtMs: number) => void): void {
    this.onTick = hook;
  }

  private wakeWaiters(): void {
    for (const wake of this.waiters.splice(0)) {
      wake();
    }
  }

  availability(): string {
    return this.available ? "available" : "unavailable";
  }

  async startSession(rateHz: number, sessionId: string): Promise<string> {
    this.activeSessions += 1;
    const stepMs = Math.max(10, Math.round(1000 / Math.max(10, rateHz)));
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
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
    while (this.activeSessions > 0 && this.sample.seq <= afterSeq) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    if (this.activeSessions <= 0) {
      throw Object.assign(new Error("Session stopped"), { code: "ERR_DEVICE_MOTION_SESSION_CLOSED" });
    }
    return this.sample;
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

function validDoa(azimuthDeg: number): WakeDoaTelemetry {
  return {
    status: "valid",
    azimuthDeg,
    confidence: 0.85,
    snrDb: 18,
    psr: 9.2,
    inlierRatio: 0.9,
    computeMs: 2.1,
    micGeometrySource: "android_mic_info",
    degradeCode: "",
    degradeReason: "",
  };
}

async function createSimBody(): Promise<BodyRuntime> {
  const body = new BodyRuntime({ vault: createVault() });
  await body.configure({ mode: "simulation" });
  await body.connect();
  return body;
}

test("IMU closed-loop turn executes speed=0 pure rotation, stops at brake margin, and records tracer span", async () => {
  const body = await createSimBody();
  const motionPort = new FakeMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  motionPort.setTickHook((dtMs) => {
    const snap = body.status();
    if (snap.motion.turn !== 0) {
      assert.equal(snap.motion.speed, 0, "speed must strictly remain 0 during wake turn");
      const omegaDegPerSec = -snap.motion.turn * 2.2;
      motionPort.sample = {
        ...motionPort.sample,
        headingDeg: motionPort.sample.headingDeg + (omegaDegPerSec * dtMs) / 1000,
      };
    }
  });

  const recordedSpans: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const fakeTracer = {
    start: (name: string) => ({
      end: (attrs: Record<string, unknown> = {}) => {
        recordedSpans.push({ name, attrs });
      },
    }),
  } as unknown as import("@super-looi/runtime/telemetry").LangfuseTracer;

  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    tracer: fakeTracer,
    config: { postTurnCooldownMs: 0 },
  });

  const outcome = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(52),
  });
  assert.equal(outcome.status, "turned");
  assert.equal(outcome.requestedYawDeg, 52);
  assert.ok(outcome.actualYawDeg >= 44 && outcome.actualYawDeg <= 56, `actualYaw=${outcome.actualYawDeg}`);
  assert.equal(body.status().motion.turn, 0);
  assert.equal(body.status().motion.speed, 0);
  assert.equal(motionPort.activeSessions, 0, "IMU session must close after turn");
  assert.equal(recordedSpans.length, 1);
  assert.equal(recordedSpans[0]!.name, "voice.wake_orient");
  assert.equal(recordedSpans[0]!.attrs["langfuse.observation.metadata.status"], "turned");

  const outcomeNeg = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(-48),
  });
  assert.equal(outcomeNeg.status, "turned");
  assert.equal(outcomeNeg.requestedYawDeg, -48);
  assert.ok(outcomeNeg.actualYawDeg <= -40 && outcomeNeg.actualYawDeg >= -52, `actualYawNeg=${outcomeNeg.actualYawDeg}`);

  coord.close();
  motion.close();
  body.close();
});

test("deadzone, disabled toggle, and missing IMU strictly skip without blind turn", async () => {
  const body = await createSimBody();
  const motionPort = new FakeMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { postTurnCooldownMs: 5000 },
  });

  // 1. Deadzone (<15 deg)
  const deadzoneRes = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(11),
  });
  assert.equal(deadzoneRes.status, "skipped");
  assert.equal(deadzoneRes.code, "SKIP_IN_DEADZONE");
  assert.equal(motionPort.activeSessions, 0);

  // 2. IMU unavailable -> ERR_IMU_UNAVAILABLE
  motionPort.available = false;
  const noImuRes = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(-45),
  });
  assert.equal(noImuRes.status, "skipped");
  assert.equal(noImuRes.code, "ERR_IMU_UNAVAILABLE");

  // 3. Disabled toggle
  motionPort.available = true;
  coord.setEnabled(false);
  const disabledRes = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(-45),
  });
  assert.equal(disabledRes.status, "skipped");
  assert.equal(disabledRes.code, "SKIP_DISABLED");

  coord.close();
  motion.close();
  body.close();
});

test("priority hierarchy: preempts background_companion, yields to foreground_stage", async () => {
  const body = await createSimBody();
  const motionPort = new FakeMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });
  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { maxTurnDurationMs: 1200, postTurnCooldownMs: 0 },
  });

  // 1. Background companion active -> wake_orientation preempts it
  const companionLease = await body.acquireServo({
    pluginId: "vision-person-tracker",
    priority: "background_companion",
  });
  const preemptedReasons: string[] = [];
  companionLease.onPreempted((r) => preemptedReasons.push(r));

  motionPort.setTickHook((dtMs) => {
    if (body.status().motion.turn !== 0) {
      motionPort.sample = {
        ...motionPort.sample,
        headingDeg: motionPort.sample.headingDeg - (120 * dtMs) / 1000,
      };
    }
  });

  const turnRes = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(40),
  });
  assert.equal(turnRes.status, "turned");
  assert.equal(preemptedReasons.length, 1);

  // Companion can re-acquire after wake turn finishes
  const companionAgain = await body.acquireServo({
    pluginId: "vision-person-tracker",
    priority: "background_companion",
  });
  await companionAgain.release();

  // 2. Foreground stage active -> wake_orientation is blocked cleanly
  const fgLease = await body.acquireServo({
    pluginId: "werewolf-judge",
    priority: "foreground_stage",
  });
  const blockedRes = await coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(50),
  });
  assert.equal(blockedRes.status, "skipped");
  assert.equal(blockedRes.code, "ERR_BODY_SERVO_BUSY_FOREGROUND");
  await fgLease.release();

  // 3. Foreground stage preempts an in-flight wake turn immediately
  motionPort.setTickHook(undefined);
  const inFlight = coord.handleWakeAsync({
    wakeWord: "Hey_LOOI",
    wakeDoa: validDoa(50),
  });
  await new Promise((r) => setTimeout(r, 80));
  const fgPreempt = await body.acquireServo({
    pluginId: "werewolf-judge",
    priority: "foreground_stage",
  });
  const preemptOutcome = await inFlight;
  assert.equal(preemptOutcome.status, "preempted");
  assert.equal(preemptOutcome.code, "ERR_TURN_PREEMPTED");
  await fgPreempt.release();

  coord.close();
  motion.close();
  body.close();
});

test("safety guards: undock, pickup tilt, stall, and timeout halt immediately", async () => {
  const body = await createSimBody();
  const motionPort = new FakeMotionPort();
  const motion = new MotionBroker();
  motion.attachNativePort(motionPort, { rateHz: 50 });

  // 1. Undock mid-turn
  const coord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { maxTurnDurationMs: 2200, stallDetectMs: 1200, postTurnCooldownMs: 0 },
  });
  const undockTurn = coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(60) });
  await new Promise((r) => setTimeout(r, 80));
  body.setSimulatedDock(false);
  const undockRes = await undockTurn;
  assert.ok(undockRes.status === "failed" || undockRes.status === "preempted");
  assert.equal(body.status().motion.turn, 0);

  // Re-dock for next tests
  body.setSimulatedDock(true);

  // 2. Hand pickup tilt (>14 deg pitch delta)
  const tiltTurn = coord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(-55) });
  await new Promise((r) => setTimeout(r, 80));
  motionPort.sample = { ...motionPort.sample, pitchDeg: 75 };
  const tiltRes = await tiltTurn;
  assert.equal(tiltRes.status, "failed");
  assert.equal(tiltRes.code, "ERR_USER_HANDLED");
  assert.equal(body.status().motion.turn, 0);

  // 3. Stall detection (>stallDetectMs without yaw motion)
  motionPort.sample = { ...motionPort.sample, pitchDeg: 55 };
  const stallCoord = new WakeOrientationCoordinator({
    base: new LooiBodyAdapter(body),
    motion,
    config: { stallDetectMs: 120, stallMinYawDeg: 3, maxTurnDurationMs: 1200, postTurnCooldownMs: 0 },
  });
  const stallRes = await stallCoord.handleWakeAsync({ wakeWord: "Hey_LOOI", wakeDoa: validDoa(60) });
  assert.equal(stallRes.status, "failed");
  assert.equal(stallRes.code, "ERR_BASE_STALLED");
  assert.equal(body.status().motion.turn, 0);

  stallCoord.close();
  coord.close();
  motion.close();
  body.close();
});

test("VoiceRuntime wakeAutoTurnEnabled persists and onWakeDetected never blocks voice startup", async () => {
  const vaultMap: Record<string, string> = {
    voice: JSON.stringify({ apiKey: "test-key" }),
  };
  const vault = createVault(vaultMap);
  let wakeDoaEnabledFlag = true;
  let wakeWord = "";
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    beginWake: () => 0,
    startWake: async () => true,
    stop: () => {},
    setCaptureMode: () => {},
    playReadyCue: () => {},
    setWakeDoaEnabled: (v) => {
      wakeDoaEnabledFlag = v;
    },
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    drainCapture: () => [],
    status: () => {
      const w = wakeWord;
      wakeWord = "";
      return {
        state: "running",
        permission: "granted",
        error: "",
        queuedPlaybackMs: 0,
        captureMode: "kws",
        wakeWord: w,
        kwsReady: true,
        wakeDoa: w
          ? {
              status: "degraded",
              azimuthDeg: 0,
              confidence: 0,
              snrDb: 0,
              psr: 0,
              inlierRatio: 0,
              computeMs: 0.4,
              micGeometrySource: "android_mic_info",
              degradeCode: "ERR_DOA_PSEUDO_STEREO",
              degradeReason: "Channels duplicated",
            }
          : null,
      };
    },
  };

  let receivedDoaCode = "";
  const sockets: Array<{ close: () => Promise<void> }> = [];
  const runtime = new VoiceRuntime({
    vault,
    audio,
    onState: () => {},
    onWakeDetected: (ev) => {
      receivedDoaCode = ev.wakeDoa?.degradeCode ?? "";
      throw new Error("Simulated wake orientation observer crash");
    },
    connect: async () => {
      const sock: VoiceSocket = {
        read: () => new Promise(() => {}),
        write: async () => {},
        close: async () => {},
      };
      sockets.push(sock);
      return sock;
    },
  });

  assert.equal(runtime.snapshot().wakeAutoTurnEnabled, true);
  assert.equal(wakeDoaEnabledFlag, true);
  runtime.setWakeAutoTurnEnabled(false);
  assert.equal(runtime.snapshot().wakeAutoTurnEnabled, false);
  assert.equal(wakeDoaEnabledFlag, false);
  assert.equal(JSON.parse(vault.get("voice")).wakeAutoTurnEnabled, false);

  await runtime.enterStandby();
  wakeWord = "Hey_LOOI";
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(receivedDoaCode, "ERR_DOA_PSEUDO_STEREO");
  assert.equal(sockets.length, 1, "VoiceRuntime must start session without delay even if onWakeDetected throws");

  runtime.close();
});

test("BodyRuntime deduplicates concurrent scans and preserves Android BLE throttle error code", async () => {
  let startScanCalls = 0;
  let scanState = "scanning";
  let scanError = "";
  const port: NativeBlePort = {
    permission: () => "granted",
    requestPermission: () => "granted",
    startScan: () => {
      startScanCalls += 1;
    },
    stopScan: () => {},
    scannedDevices: () => [],
    connect: () => {},
    disconnect: () => {},
    subscribe: () => {},
    write: () => {},
    read: () => {},
    drainEvents: () => [],
    status: () => ({
      state: scanState,
      permission: "granted",
      deviceId: "",
      deviceName: "",
      error: scanError,
    }),
  };

  const body = new BodyRuntime({ vault: createVault(), nativePort: port });
  await body.configure({ mode: "real_ble" });
  scanState = "error";
  scanError = "蓝牙扫描失败（错误码 6）";

  const [a, b] = await Promise.all([body.scan(4000), body.scan(4000)]);
  assert.equal(startScanCalls, 1, "Concurrent scan() calls must deduplicate into one native startScan");
  assert.equal(a.error, "蓝牙扫描失败（错误码 6）");
  assert.equal(b.error, "蓝牙扫描失败（错误码 6）");

  body.close();
});

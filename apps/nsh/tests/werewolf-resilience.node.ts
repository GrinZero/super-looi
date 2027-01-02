import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createDoubaoDuplexV3Protocol, createOpenAiRealtimeProtocol } from "@super-looi/runtime/voice";
import { visionPersonTrackerDefinition } from "../plugins/vision-person-tracker/runtime/index.js";
import {
  WEREWOLF_PLUGIN_ID,
  type WerewolfCommand,
  type WerewolfMatchRecord,
  type WerewolfPublicState,
} from "../plugins/werewolf-judge/contracts.js";
import { WerewolfEngine } from "../plugins/werewolf-judge/runtime/engine.js";
import { LanCompanionController } from "../plugins/werewolf-judge/runtime/lan-companion.js";
import { buildPresetRules } from "../plugins/werewolf-judge/runtime/presets.js";
import { werewolfJudgeDefinition } from "../plugins/werewolf-judge/runtime/index.js";
import { BodyRuntime } from "../runtime/body.js";
import { VisionBroker } from "../runtime/device-camera.js";
import { LanRoomBroker, createLanRoomCapability } from "../runtime/lan-room.js";
import type {
  DetectedCameraFace,
  NativeDeviceCameraFrame,
  NativeDeviceCameraPort,
  NativeLanHttpRequest,
  NativeLanRoomInfo,
  NativeLanRoomPort,
} from "../runtime/plugins/shared-types.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { createBodyCapability, createVisionCapability } from "../runtime/plugins/embodied-drivers.js";
import { PluginHost, type PluginHostAiBridge } from "../runtime/plugins/host.js";
import { VoiceRuntime, type VoiceAudioPort, type VoiceSocket } from "../runtime/voice.js";
import { LiveVoiceSession } from "../runtime/voice/live-session.js";

function makeMemoryVault(initial: Record<string, string> = {}) {
  const slots = new Map<string, string>(Object.entries(initial));
  return {
    slots,
    get: (key: string) => slots.get(key) ?? "",
    set: (key: string, value: string) => {
      slots.set(key, value);
    },
    remove: (key: string) => {
      slots.delete(key);
    },
  };
}

class MockCameraPort implements NativeDeviceCameraPort {
  foreground = true;
  readonly activeSessions = new Map<string, { seq: number; maxDim: number; maxFps: number }>();

  permission(): string {
    return "granted";
  }

  async requestPermission(): Promise<string> {
    return "granted";
  }

  async openSession(
    _facing: string,
    maxDimension: number,
    maxFps: number,
    sessionId: string,
  ): Promise<string> {
    this.activeSessions.set(sessionId, { seq: 0, maxDim: maxDimension, maxFps });
    return sessionId;
  }

  reconfigureSession(sessionId: string, maxDimension: number, maxFps: number): void {
    const s = this.activeSessions.get(sessionId);
    if (s) {
      s.maxDim = maxDimension;
      s.maxFps = maxFps;
    }
  }

  status(sessionId: string): string {
    return this.activeSessions.has(sessionId) ? "streaming" : "closed";
  }

  async captureFrame(
    sessionId: string,
    _maxDimension: number,
    afterSeq: number,
  ): Promise<NativeDeviceCameraFrame> {
    const s = this.activeSessions.get(sessionId);
    const seq = s ? ++s.seq : afterSeq + 1;
    const faces: DetectedCameraFace[] = [
      { trackId: 1, offsetX: 0.05, offsetY: 0, width: 0.3, height: 0.35, confidence: 0.95 },
    ];
    return {
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      width: 640,
      height: 360,
      facing: "front",
      capturedAtMs: Date.now(),
      seq,
      faces,
    };
  }

  closeSession(sessionId: string): void {
    this.activeSessions.delete(sessionId);
  }

  setForeground(active: boolean): void {
    this.foreground = active;
  }

  stopAll(): void {
    this.activeSessions.clear();
  }
}

class MockLanRoomPort implements NativeLanRoomPort {
  foreground = true;
  nextPort = 44200;
  readonly occupiedPorts = new Set<number>();
  readonly openPortLog: Array<{ roomId: string; preferredPort?: number; boundPort: number }> = [];
  readonly rooms = new Map<
    string,
    {
      roomId: string;
      port: number;
      lanIpv4: string;
      baseUrl: string;
      revision: number;
      pendingRequests: NativeLanHttpRequest[];
      waiters: Array<(req: NativeLanHttpRequest) => void>;
      rejecters: Array<(err: Error) => void>;
      responseResolvers: Map<
        string,
        (res: { status: number; contentType: string; cacheControl: string; body: string }) => void
      >;
    }
  >();

  async openRoom(roomId: string, preferredPort?: number): Promise<NativeLanRoomInfo> {
    if (!this.foreground) {
      throw new Error("[stage=lan.open code=ERR_LAN_ROOM_BACKGROUNDED] Backgrounded");
    }
    const inUse = new Set([...this.occupiedPorts, ...[...this.rooms.values()].map((r) => r.port)]);
    const port =
      preferredPort !== undefined && preferredPort > 0 && !inUse.has(preferredPort)
        ? preferredPort
        : this.nextPort++;
    const lanIpv4 = "192.168.50.10";
    const baseUrl = `http://${lanIpv4}:${port}`;
    this.openPortLog.push({ roomId, preferredPort, boundPort: port });
    this.rooms.set(roomId, {
      roomId,
      port,
      lanIpv4,
      baseUrl,
      revision: 0,
      pendingRequests: [],
      waiters: [],
      rejecters: [],
      responseResolvers: new Map(),
    });
    return { roomId, port, lanIpv4, baseUrl };
  }

  async nextRequest(roomId: string): Promise<NativeLanHttpRequest> {
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new Error(`[stage=lan.next code=ERR_LAN_ROOM_CLOSED] Closed ${roomId}`);
    }
    if (room.pendingRequests.length > 0) {
      return room.pendingRequests.shift()!;
    }
    return new Promise((resolve, reject) => {
      room.waiters.push(resolve);
      room.rejecters.push(reject);
    });
  }

  respondRequest(
    roomId: string,
    requestId: string,
    status: number,
    contentType: string,
    cacheControl: string,
    body: string,
  ): void {
    const room = this.rooms.get(roomId);
    const resolver = room?.responseResolvers.get(requestId);
    if (resolver) {
      room!.responseResolvers.delete(requestId);
      resolver({ status, contentType, cacheControl, body });
    }
  }

  notifyRevision(roomId: string, revision: number): void {
    const room = this.rooms.get(roomId);
    if (room) {
      room.revision = revision;
    }
  }

  refreshAddresses(roomId: string): NativeLanRoomInfo {
    const room = this.rooms.get(roomId);
    if (!room) {
      throw new Error(`[stage=lan.refresh code=ERR_LAN_ROOM_MISSING] Missing ${roomId}`);
    }
    return {
      roomId: room.roomId,
      port: room.port,
      lanIpv4: room.lanIpv4,
      baseUrl: room.baseUrl,
    };
  }

  closeRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.rooms.delete(roomId);
    for (const reject of room.rejecters) {
      reject(new Error("[stage=lan.close code=ERR_LAN_ROOM_CLOSED] Room closed"));
    }
  }

  setForeground(active: boolean): void {
    this.foreground = active;
  }

  stopAll(): void {
    for (const roomId of Array.from(this.rooms.keys())) {
      this.closeRoom(roomId);
    }
  }

  async simulateHttp(
    roomId: string,
    input: {
      method: "GET" | "POST";
      path: string;
      query?: Record<string, string>;
      body?: unknown;
    },
  ): Promise<{ status: number; contentType: string; json: any; text: string }> {
    const room = this.rooms.get(roomId);
    assert.ok(room, `Expected active LAN room ${roomId}`);
    const requestId = `req_${Math.random().toString(36).slice(2, 10)}`;
    const rawReq: NativeLanHttpRequest = {
      requestId,
      method: input.method,
      path: input.path,
      queryJson: JSON.stringify(input.query ?? {}),
      headersJson: JSON.stringify({ "user-agent": "ResilienceTestPhone/1.0" }),
      bodyText:
        input.body === undefined
          ? ""
          : typeof input.body === "string"
            ? input.body
            : JSON.stringify(input.body),
      remoteAddr: "192.168.50.101:55210",
    };

    const resPromise = new Promise<{
      status: number;
      contentType: string;
      cacheControl: string;
      body: string;
    }>((resolve) => {
      room.responseResolvers.set(requestId, resolve);
    });

    const waiter = room.waiters.shift();
    if (waiter) {
      room.rejecters.shift();
      waiter(rawReq);
    } else {
      room.pendingRequests.push(rawReq);
    }

    const res = await resPromise;
    let json: any = null;
    if (res.contentType.includes("json") && res.body) {
      json = JSON.parse(res.body);
    }
    return { status: res.status, contentType: res.contentType, json, text: res.body };
  }
}

async function createDockedBody(): Promise<BodyRuntime> {
  const vault = makeMemoryVault({
    body: JSON.stringify({
      mode: "simulation",
      savedDeviceId: "sim-dock-resilience",
      savedDeviceName: "Sim Dock",
      autoConnect: true,
    }),
  });
  const body = new BodyRuntime({ vault, dockGreetingLeadMs: 1, dockGreetingSettleMs: 1 });
  await body.connect({ deviceId: "sim-dock-resilience", deviceName: "Sim Dock" });
  body.setSimulatedDock(true);
  return body;
}

const FIXED_6P_ROLES = {
  1: "werewolf",
  2: "werewolf",
  3: "seer",
  4: "witch",
  5: "villager",
  6: "villager",
} as const;

async function createHarness(options: {
  db?: DatabaseSync;
  now?: () => number;
  speakerTickMs?: number;
  speakImpl?: PluginHostAiBridge["speak"];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  reviewImpl?: PluginHostAiBridge["runBackgroundTask"];
} = {}) {
  const db = options.db ?? new DatabaseSync(":memory:");
  const cameraPort = new MockCameraPort();
  const visionBroker = new VisionBroker();
  visionBroker.attachNativePort(cameraPort);
  const nativeLan = new MockLanRoomPort();
  const lanBroker = new LanRoomBroker();
  lanBroker.attachNativePort(nativeLan);
  const bodyRuntime = await createDockedBody();

  const host = new PluginHost(
    db,
    [
      visionPersonTrackerDefinition(),
      werewolfJudgeDefinition({
        now: options.now,
        sleep: options.sleep ?? (async () => {}),
        nightIntroDelayMs: 0,
        speakerTickMs: options.speakerTickMs ?? 250,
        fixedRolesBySeat: FIXED_6P_ROLES,
      }),
    ],
    {
      createBodyCapability: (manifest, scope) => createBodyCapability(manifest, scope, bodyRuntime),
      createVisionCapability: (manifest, scope) =>
        createVisionCapability(manifest, scope, visionBroker),
      createLanCapability: (manifest, scope) =>
        createLanRoomCapability(manifest, scope, lanBroker),
      aiBridge: {
        speak:
          options.speakImpl ??
          (async () => ({
            completed: true,
          })),
        runBackgroundTask: options.reviewImpl ?? (async () => ({ taskId: "t-mvp", answer: "MVP: 3号" })),
      },
    },
  );

  const send = (cmd: WerewolfCommand) =>
    host.sendCommand<WerewolfCommand, WerewolfPublicState>(WEREWOLF_PLUGIN_ID, cmd);
  const readState = () => host.snapshot(WEREWOLF_PLUGIN_ID).state as WerewolfPublicState;

  return {
    db,
    host,
    nativeLan,
    lanBroker,
    visionBroker,
    bodyRuntime,
    send,
    readState,
    readMatch: (matchId: string) =>
      host.sendCommand<WerewolfCommand, WerewolfMatchRecord>(
        WEREWOLF_PLUGIN_ID, { type: "read_match_replay", source: { matchId } },
      ),
    async dispose() {
      await host.close();
      lanBroker.close();
      visionBroker.close();
      bodyRuntime.close();
    },
  };
}

test("Dealing keeps Doubao connected during repeated card reveals on a slow socket", async (t) => {
  const h = await createHarness();
  t.after(async () => { await h.dispose(); h.db.close(); });
  await h.host.startAll();
  await h.send({ type: "open_lobby", presetId: "6p_joy" });

  const writes: { type: string; text?: string; session?: { instructions: string } }[] = [];
  const errors: string[] = [];
  let receive!: (raw: string | null) => void;
  let slowWrite: Promise<void> | undefined;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const session = new LiveVoiceSession({
    apiKey: "TEST_KEY", voiceId: "", fromWakeWord: false, initialLanguage: "zh-CN",
    initialMuted: true, initialPluginContext: h.host.ai.renderAmbientInstructions(),
    protocol: createDoubaoDuplexV3Protocol(),
    audio: {
      requestPermission: () => "granted", start: () => {}, stop: () => {},
      beginWake: () => 0, startWake: async () => true, setCaptureMode: () => {},
      playReadyCue: () => {}, enqueue: () => {}, clearPlayback: () => {},
      setMuted: () => {}, drainCapture: () => [],
      status: () => ({ state: "running", permission: "granted", error: "", queuedPlaybackMs: 0,
        captureMode: "conversation", wakeWord: "", kwsReady: true }),
    },
    connect: async () => ({
      read: () => new Promise((resolve) => { receive = resolve; }),
      write: async (raw) => { writes.push(JSON.parse(String(raw))); await slowWrite; },
      close: async () => { receive(null); },
    }),
    onStatePatch: () => {}, onSessionComplete: () => {},
    onSessionError: (error) => { errors.push(error); session.dispose("immediate"); },
  });
  t.after(() => session.dispose("immediate"));
  h.host.ai.setBridge({
    onVoiceContextUpdated: (text) => session.updatePluginContext(text, true),
    speak: ({ spokenText, contextNote }) => new Promise((onResult) => {
      session.enqueueNotice({ id: spokenText, spokenText, contextNote, onResult });
    }),
  });
  await session.open();
  receive(JSON.stringify({ type: "session.created" }));
  await flush();

  const blocked = Promise.withResolvers<void>();
  slowWrite = blocked.promise;
  try {
    await h.send({ type: "start_dealing" });
    for (let reveal = 0; reveal < 5; reveal++) {
      await h.send({ type: "set_deal_reveal", seat: 1, revealing: true });
      await h.send({ type: "set_deal_reveal", seat: 1, revealing: false });
    }
  } finally {
    blocked.resolve();
  }
  await flush();
  assert.deepEqual(errors, []);
  assert.equal(writes.filter((frame) => frame.type === "session.update").length, 2);
  assert.ok(writes.some((frame) => frame.type === "speech_text_buffer.commit" && /1 号玩家/.test(frame.text ?? "")));

  const beforeRename = writes.length;
  await h.send({ type: "set_seat_nickname", seat: 1, nickname: "小林" });
  await flush();
  const updates = writes.slice(beforeRename).filter((frame) => frame.type === "session.update");
  assert.equal(updates.length, 1);
  assert.match(updates[0]?.session?.instructions ?? "", /1号\(小林\)/);

  await h.send({ type: "exit_to_idle" });
  await flush();
  assert.doesNotMatch(writes.findLast((frame) => frame.type === "session.update")?.session?.instructions ?? "", /狼人杀公开台面状态/);
});

test("rapid dealing waits for audible speech and skips pending seats on the same connection", async (t) => {
  let releaseSeatPrompt: (() => void) | undefined;
  const h = await createHarness({
    sleep: (ms, signal) => {
      if (ms !== 250) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const finish = () => {
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        releaseSeatPrompt = finish;
        signal?.addEventListener("abort", finish, { once: true });
      });
    },
  });
  t.after(async () => { await h.dispose(); h.db.close(); });

  let connections = 0;
  let playbackBytes = 0;
  const errors: string[] = [];
  const writes: { type: string; text?: string }[] = [];
  let receive!: (raw: string | null) => void;
  const voice = new VoiceRuntime({
    vault: makeMemoryVault(),
    audio: {
      requestPermission: () => "granted", start: () => {}, stop: () => {},
      beginWake: () => 0, startWake: async () => true, setCaptureMode: () => {},
      playReadyCue: () => {}, enqueue: (pcm) => { playbackBytes += pcm.length; },
      clearPlayback: () => { playbackBytes = 0; },
      setMuted: () => {}, drainCapture: () => [],
      status: () => ({ state: "running", permission: "granted", error: "",
        queuedPlaybackMs: playbackBytes ? 100 : 0, captureMode: "conversation", wakeWord: "", kwsReady: true }),
    },
    connect: async () => {
      connections++;
      return {
        read: () => new Promise((resolve) => { receive = resolve; }),
        write: async (raw) => { writes.push(JSON.parse(String(raw))); },
        close: async () => { receive(null); },
      };
    },
    onState: (state) => { if (state.error) errors.push(state.error); },
    requestTask: async () => { throw new Error("unexpected voice task"); },
    cancelTask: () => {},
  });
  t.after(() => voice.close());
  voice.setWakeEnabled(false);
  voice.configure("TEST_KEY");
  await h.host.startAll();
  const calls: string[] = [];
  h.host.ai.setBridge({
    prepareBroadcast: (pluginId) => {
      calls.push("prepare");
      return voice.prepareBroadcast(pluginId);
    },
    releaseBroadcast: (pluginId) => voice.releaseBroadcast(pluginId),
    speak: (options) => {
      calls.push("speak");
      return voice.speak(options);
    },
    listenUntil: (deadlineMs, signal, receive, pluginId) => voice.listenUntil(deadlineMs, signal, receive, pluginId),
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const event = async (data: Record<string, unknown>) => {
    receive(JSON.stringify(data));
    await settle();
  };
  const spoken = () => writes.filter((frame) => frame.type === "speech_text_buffer.commit").map((frame) => frame.text);
  const cancelled = () => writes.filter((frame) => frame.type === "response.cancel").length;

  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await settle();
  assert.deepEqual(calls, ["prepare", "speak"]);
  assert.deepEqual(spoken(), []);
  await event({ type: "session.created" });
  assert.match(spoken().at(-1) ?? "", /欢迎/);
  assert.ok(writes.some((frame) => frame.type === "input_audio_mute.commit"));
  await event({ type: "response.created", response: { id: "welcome" } });
  await event({ type: "response.output_audio.delta", response_id: "welcome", delta: Buffer.alloc(4800, 1).toString("base64") });
  await event({ type: "response.output_audio.done", response_id: "welcome" });
  await event({ type: "response.done", response: { id: "welcome", status: "completed" } });
  writes.length = 0;
  await h.send({ type: "start_dealing" });
  await settle();
  assert.match(spoken().at(-1) ?? "", /1 号玩家/);
  await event({ type: "response.output_audio.delta", response_id: "seat1", delta: Buffer.alloc(9600, 1).toString("base64") });
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
  assert.ok(playbackBytes > 0, "opening announcement is audible");

  await h.send({ type: "confirm_seat_dealt", seat: 1 });
  assert.equal(h.readState().dealingCurrentSeat, 2, "confirm_seat_dealt must advance seat immediately without waiting on speech");
  assert.ok(playbackBytes > 0, "audible seat 1 speech must not be interrupted on instant advance");
  await h.send({ type: "confirm_seat_dealt", seat: 2 });
  assert.equal(h.readState().dealingCurrentSeat, 3);
  await h.send({ type: "step_back_deal" });
  assert.equal(h.readState().dealingCurrentSeat, 2);
  assert.equal(spoken().length, 1);
  assert.equal(cancelled(), 0);
  await event({ type: "response.output_audio.done", response_id: "seat1" });
  await event({ type: "response.done", response: { id: "seat1", status: "completed" } });
  playbackBytes = 0;
  const drainDeadline = Date.now() + 200;
  while (h.readState().voiceStatus.speaking && Date.now() < drainDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  releaseSeatPrompt?.();
  const promptDeadline = Date.now() + 200;
  while (spoken().length < 2 && Date.now() < promptDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(spoken().slice(1), ["已退回至 2 号玩家，请重新查看并确认底牌。"]);

  assert.equal(h.readState().voiceStatus.speaking, true);

  // The latest request was sent but the provider has yet to start producing it.
  await h.send({ type: "set_judge_voice_muted", muted: true });
  await settle();
  assert.equal(cancelled(), 1);
  await event({ type: "response.done", response: { id: "seat2", status: "cancelled" } });
  await h.send({ type: "confirm_seat_dealt", seat: 2 });
  assert.equal(spoken().length, 2);

  await h.send({ type: "set_judge_voice_muted", muted: false });
  for (let seat = 3; seat <= 6; seat++) {
    await h.send({ type: "confirm_seat_dealt", seat });
  }
  await settle();
  assert.deepEqual(spoken().slice(2), ["全员领牌完毕，请闭眼。"]);
  await event({ type: "response.created", response: { id: "all-dealt" } });
  await event({ type: "response.output_audio.delta", response_id: "all-dealt", delta: Buffer.alloc(4800, 1).toString("base64") });
  await event({ type: "response.output_audio.done", response_id: "all-dealt" });
  await event({ type: "response.done", response: { id: "all-dealt" } });
  await h.send({ type: "begin_first_night" });
  await settle();
  assert.match(spoken().at(-1) ?? "", /天黑|第一夜/);
  assert.equal(connections, 1);
  assert.deepEqual(errors, []);
  assert.equal(h.readState().voiceStatus.degradedToSubtitles, false);
});

test("muting or leaving the stage aborts audible speech and clears pending dealing prompts after instant seat advance", async (t) => {
  for (const interrupt of ["mute", "exit"]) {
    const started = Promise.withResolvers<void>();
    let speechAborted = false;
    const h = await createHarness({
      speakImpl: async ({ spokenText, signal }) => {
        if (!spokenText.includes("1 号")) {
          return { completed: true };
        }
        started.resolve();
        await new Promise<void>((resolve) => {
          if (signal!.aborted) {
            speechAborted = true;
            resolve();
          } else {
            signal!.addEventListener("abort", () => {
              speechAborted = true;
              resolve();
            }, { once: true });
          }
        });
        return { completed: false, interruptedReason: "preempted" };
      },
    });
    t.after(async () => { await h.dispose(); h.db.close(); });
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });
    await started.promise;
    await h.send({ type: "confirm_seat_dealt", seat: 1 });
    assert.equal(h.readState().dealingCurrentSeat, 2);
    assert.equal(speechAborted, false, "advancing seat should not cut off audible speech");
    if (interrupt === "mute") await h.send({ type: "set_judge_voice_muted", muted: true });
    else h.host.stage.exitPluginStage(WEREWOLF_PLUGIN_ID);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(speechAborted, true);
    assert.equal(h.readState().voiceStatus.speaking, false);
  }
});

test("the outgoing night role stays masked until its close-eyes line finishes", async (t) => {
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const h = await createHarness({
    speakImpl: async ({ spokenText }) => {
      if (spokenText === "狼人请闭眼。") {
        started.resolve();
        await finished.promise;
      }
      return { completed: true };
    },
  });
  t.after(async () => { finished.resolve(); await h.dispose(); h.db.close(); });
  await h.host.startAll();
  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await h.send({ type: "start_dealing" });
  for (let seat = 1; seat <= 6; seat++) await h.send({ type: "confirm_seat_dealt", seat });
  await h.send({ type: "begin_first_night" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const next = h.send({ type: "submit_wolf_action", targetSeat: null });
  await started.promise;
  assert.equal(h.readState().phase, "night_wolf");
  assert.equal(h.readState().nightPrompt, null);
  finished.resolve();
  await next;
  assert.equal(h.readState().phase, "night_witch");
});

async function advance6pMatchToDay(
  send: (cmd: WerewolfCommand) => Promise<WerewolfPublicState>,
  readState: () => WerewolfPublicState,
  poisonTargetSeat: number | null = null,
) {
  await send({ type: "open_lobby", presetId: "6p_joy" });
  await send({ type: "start_dealing" });
  for (let seat = 1; seat <= 6; seat += 1) {
    await send({ type: "confirm_seat_dealt", seat });
  }
  await send({ type: "begin_first_night" });
  const deadline = Date.now() + 200;
  while (readState().phase === "night_intro" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await send({ type: "submit_wolf_action", targetSeat: null });
  await send({ type: "submit_witch_action", save: false, poisonTargetSeat });
  await send({ type: "submit_seer_check", targetSeat: 1 });
  await send({ type: "finish_seer_turn" });
}

async function prepareHistoryMatch(h: Awaited<ReturnType<typeof createHarness>>) {
  await advance6pMatchToDay(h.send, h.readState, 1);
  if (h.readState().phase === "dawn_announce") {
    await h.send({ type: "acknowledge_dawn" });
  }
  while (h.readState().phase === "leave_resolution") {
    await h.send({ type: "finish_last_words" });
  }
  assert.equal(h.readState().phase, "day_discussion");
}

test("Host votes and LAN actions archive settled matches once across a database reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "werewolf-match-history-"));
  const path = join(dir, "plugin.sqlite");
  let nowMs = Date.UTC(2026, 10, 22, 11, 5);
  try {
    const db = new DatabaseSync(path);
    const h = await createHarness({ db, now: () => nowMs });
    let history: WerewolfPublicState["matchHistory"];
    try {
      await h.host.startAll();
      assert.deepEqual(h.readState().matchHistory, []);
      await h.send({ type: "set_seat_nickname", seat: 4, nickname: "小林" });
      await prepareHistoryMatch(h);
      assert.deepEqual(h.readState().matchHistory, []);
      await assert.rejects(h.host.sendCommand(WEREWOLF_PLUGIN_ID, {
        type: "read_match_replay", source: { current: true },
      }), { stage: "history.read", code: "ERR_WEREWOLF_MATCH_NOT_OVER" });

      await h.send({ type: "start_voting" });
      for (const [voterSeat, targetSeat] of [[2, 3], [3, 2], [4, 2], [5, 3], [6, null]] as const) {
        await h.send({ type: "cast_on_device_vote", voterSeat, targetSeat });
      }
      await h.send({ type: "finalize_votes" });
      assert.equal(h.readState().phase, "day_pk_speech");
      while (h.readState().phase === "day_pk_speech") {
        await h.send({ type: "advance_speaker" });
      }
      await h.send({ type: "cast_on_device_vote", voterSeat: 4, targetSeat: 2 });
      await h.send({ type: "finalize_votes" });
      const [first] = h.readState().matchHistory;
      assert.ok(first);
      assert.deepEqual(first, {
        id: first.id,
        endedAtMs: nowMs,
        presetId: "6p_joy",
        playerCount: 6,
        winner: "good",
        day: 1,
        highlight: { kind: "day_tie", day: 1 },
      });
      await h.send({ type: "play_again" });

      nowMs += 60_000;
      await h.send({ type: "update_rules", patch: { surfaceMode: "lan_companion" } });
      await prepareHistoryMatch(h);
      assert.deepEqual(h.readState().matchHistory, [first]);
      const [roomId] = h.nativeLan.rooms.keys();
      assert.ok(roomId);
      const claim = await h.nativeLan.simulateHttp(roomId, {
        method: "POST",
        path: "/api/claim",
        body: { seat: 2 },
      });
      assert.equal(claim.status, 200);
      const finish = await h.nativeLan.simulateHttp(roomId, {
        method: "POST",
        path: "/api/action",
        body: { action: "wolf_self_explode", seat: 2, token: claim.json.seatToken },
      });
      assert.equal(finish.status, 200);
      assert.equal(finish.json.view.phase, "game_over");
      assert.equal("matchHistory" in finish.json.view, false);
      assert.equal("replayEvents" in finish.json.view, false);
      history = h.readState().matchHistory;
      assert.equal(history.length, 2);
      assert.equal(history[0]?.endedAtMs, nowMs);
      assert.notEqual(history[0]?.id, first.id);
      assert.deepEqual(history[1], first);
      await h.send({ type: "play_again" });
      await h.host.setEnabled(WEREWOLF_PLUGIN_ID, false);
      assert.deepEqual(h.readState().matchHistory, history);
    } finally {
      await h.dispose();
      db.close();
    }

    const reopened = new DatabaseSync(path);
    const next = await createHarness({ db: reopened, now: () => nowMs });
    try {
      assert.equal(next.host.snapshot(WEREWOLF_PLUGIN_ID).enabled, false);
      assert.equal(next.readState().phase, "idle");
      assert.deepEqual(next.readState().matchHistory, history);
      await next.host.setEnabled(WEREWOLF_PLUGIN_ID, true);
      assert.deepEqual(next.readState().matchHistory, history);
      const firstReplay = (await next.readMatch(history[1]!.id)).replay;
      const secondReplay = (await next.readMatch(history[0]!.id)).replay;
      assert.ok(firstReplay && secondReplay);
      assert.equal(firstReplay.partialTimeline, false);
      assert.equal(firstReplay.seats[3]?.nickname, "小林");
      assert.equal(firstReplay.seats[3]?.role, "witch");
      assert.equal(firstReplay.seats[1]?.deathPhase, "vote");
      assert.match(firstReplay.winReason, /狼人/);
      assert.equal("replay" in history[0]!, false);
      const ballots = firstReplay.events.filter((event) => event.type === "ballot");
      assert.deepEqual(ballots.map(({ kind, outcome, votes }) => ({ kind, outcome, votes })), [
        { kind: "exile", outcome: "runoff", votes: { 2: 3, 3: 2, 4: 2, 5: 3, 6: null } },
        { kind: "exile_pk", outcome: "exiled", votes: { 4: 2, 5: null, 6: null } },
      ]);
      const poison = firstReplay.events.find((event) =>
        event.type === "event" && event.visibility === "postgame" && event.text.includes("毒药"),
      );
      const dawn = firstReplay.events.find((event) => event.type === "dawn");
      assert.ok(poison && dawn && poison.sequence < dawn.sequence);
      assert.equal(dawn.round, "night");
      assert.deepEqual(poison.seats, [1]);
      assert.equal(secondReplay.events.some((event) => event.type === "ballot"), false);
    } finally {
      await next.dispose();
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Reviews settle on the original match, and deleting it also survives late reviews and restart", async () => {
  type ReviewResponse = Awaited<ReturnType<PluginHostAiBridge["runBackgroundTask"]>>;
  const requests: {
    prompt: string;
    resolve: (result: ReviewResponse) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const db = new DatabaseSync(":memory:");
  const h = await createHarness({
    db,
    reviewImpl: ({ prompt }) => new Promise((resolve, reject) => requests.push({ prompt, resolve, reject })),
  });
  let survivor: string;
  let deleted: string;
  try {
    await h.host.startAll();
    async function finishMatch() {
      await prepareHistoryMatch(h);
      await h.send({ type: "start_voting" });
      await h.send({ type: "cast_on_device_vote", voterSeat: 4, targetSeat: 2 });
      await h.send({ type: "finalize_votes" });
      const id = h.readState().completedMatchId;
      assert.ok(id);
      return id;
    }
    survivor = await finishMatch();
    await h.send({ type: "select_preset", presetId: "12p_guard" });
    await h.send({ type: "regenerate_mvp_review" });
    assert.match(requests[1]!.prompt, /6人局/);
    assert.equal(requests[1]!.prompt, requests[0]!.prompt);
    await h.send({ type: "play_again" });
    deleted = await finishMatch();
    assert.equal(requests.length, 3);
    assert.equal((await h.readMatch(survivor)).replay?.review?.status, "generating");
    requests[1]!.resolve({ taskId: "new-review", answer: "第一局点评" });
    requests[0]!.resolve({ taskId: "old-review", answer: "过期点评" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await h.readMatch(survivor)).replay?.review?.text, "第一局点评");
    assert.equal(h.readState().aiMvpReview.status, "generating");

    const failure = { stage: "provider.review", code: "E_REVIEW", reason: "fixture review failure" };
    requests[2]!.reject(Object.assign(new Error(failure.reason), failure));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(h.host.snapshot(WEREWOLF_PLUGIN_ID).lastError, failure);
    assert.match((await h.readMatch(deleted)).replay?.review?.error ?? "", /E_REVIEW/);
    assert.deepEqual(h.host.snapshot(WEREWOLF_PLUGIN_ID).lastError, failure);
    await h.send({ type: "regenerate_mvp_review" });
    await h.send({ type: "delete_match_record", matchId: deleted });
    requests[3]!.resolve({ taskId: "late-review", answer: "已删除的点评" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await h.send({ type: "play_again" });
    assert.deepEqual(h.readState().matchHistory.map(({ id }) => id), [survivor]);
  } finally {
    await h.dispose();
  }

  const reopened = await createHarness({ db });
  try {
    await reopened.host.startAll();
    assert.equal((await reopened.readMatch(survivor)).replay?.review?.text, "第一局点评");
    await assert.rejects(reopened.readMatch(deleted), { code: "ERR_WEREWOLF_HISTORY_NOT_FOUND" });
  } finally {
    await reopened.dispose();
    db.close();
  }
});

test("Summary-only history and checkpoints saved before replays still open", async () => {
  const db = new DatabaseSync(":memory:");
  const h = await createHarness({ db });
  try {
    await h.host.startAll();
    await prepareHistoryMatch(h);
  } finally {
    await h.dispose();
  }
  const legacy: WerewolfMatchRecord = {
    id: "legacy-summary",
    endedAtMs: 0,
    presetId: "6p_joy",
    playerCount: 6,
    winner: "good",
    day: 1,
    highlight: null,
  };
  const checkpointRow = db.prepare("SELECT value FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?")
    .get(WEREWOLF_PLUGIN_ID, "match_checkpoint_v1") as { value: string };
  const { replayEvents: _events, partialReplayTimeline: _partial, ...legacyCheckpoint } = JSON.parse(checkpointRow.value);
  db.prepare("UPDATE plugin_kv_storage SET value = ? WHERE plugin_id = ? AND key = ?")
    .run(JSON.stringify(legacyCheckpoint), WEREWOLF_PLUGIN_ID, "match_checkpoint_v1");
  db.prepare("INSERT INTO plugin_kv_storage (plugin_id, key, value) VALUES (?, ?, ?)")
    .run(WEREWOLF_PLUGIN_ID, "match_history_v1", JSON.stringify([legacy]));

  const reopened = await createHarness({ db });
  try {
    await reopened.host.startAll();
    assert.deepEqual(await reopened.readMatch(legacy.id), legacy);
    assert.equal(reopened.readState().hostPaused, true);
    await reopened.send({ type: "resume_stage" });
    await reopened.send({ type: "start_voting" });
    await reopened.send({ type: "cast_on_device_vote", voterSeat: 4, targetSeat: 2 });
    await reopened.send({ type: "finalize_votes" });
    const [summary] = reopened.readState().matchHistory;
    assert.ok(summary);
    const resumed = (await reopened.readMatch(summary.id)).replay;
    assert.ok(resumed?.partialTimeline);
    assert.equal(resumed.seats.length, 6);
    assert.ok(resumed.events.some((event) => event.type === "ballot"));
    assert.equal(resumed.events.some((event) => event.round === "night"), false);
  } finally {
    await reopened.dispose();
    db.close();
  }
});

test("An archive write failure keeps the terminal checkpoint recoverable", async () => {
  const db = new DatabaseSync(":memory:");
  const h = await createHarness({ db });
  const checkpointRow = () => db
    .prepare("SELECT value FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?")
    .get(WEREWOLF_PLUGIN_ID, "match_checkpoint_v1") as { value: string } | undefined;
  try {
    try {
      await h.host.startAll();
      await prepareHistoryMatch(h);
      await h.send({ type: "start_voting" });
      await h.send({ type: "cast_on_device_vote", voterSeat: 4, targetSeat: 2 });
      db.exec(`
        CREATE TEMP TRIGGER reject_match_history BEFORE INSERT ON plugin_kv_storage
        WHEN NEW.key = 'match_history_v1'
        BEGIN
          SELECT RAISE(ABORT, 'history write fixture');
        END
      `);

      const failure = {
        stage: "history.write",
        code: "ERR_SQLITE_ERROR",
        message: "history write fixture",
      };
      await assert.rejects(h.send({ type: "finalize_votes" }), failure);
      assert.equal(h.readState().phase, "game_over");
      assert.deepEqual(h.readState().matchHistory, []);
      assert.deepEqual(h.host.snapshot(WEREWOLF_PLUGIN_ID).lastError, {
        stage: failure.stage,
        code: failure.code,
        reason: failure.message,
      });
      await assert.rejects(h.send({ type: "play_again" }), failure);
      assert.equal(h.readState().phase, "game_over");
      await h.send({ type: "select_preset", presetId: "12p_guard" });
      assert.ok(checkpointRow());
    } finally {
      await h.dispose();
    }

    const saved = checkpointRow();
    assert.ok(saved);
    const completed = JSON.parse(saved.value).completedMatch;
    assert.ok(completed.id);
    db.exec("DROP TRIGGER reject_match_history");
    const reopened = await createHarness({ db });
    try {
      await reopened.host.startAll();
      assert.equal(reopened.readState().phase, "idle");
      assert.deepEqual(reopened.readState().matchHistory, [completed]);
      const recovered = await reopened.readMatch(completed.id);
      assert.equal(recovered.replay?.seats.length, 6);
      assert.ok(recovered.replay?.events.some((event) => event.type === "ballot"));
      assert.equal(recovered.replay?.review?.text, "MVP: 3号");
      assert.equal(checkpointRow(), undefined);
    } finally {
      await reopened.dispose();
    }
  } finally {
    db.close();
  }
});

test("Scenario 1: Host exit pauses match, freezes speaker timer, populates resumable pill, and resume restores progress", async () => {
  const h = await createHarness({ speakerTickMs: 40 });
  try {
    await h.host.startAll();
    await advance6pMatchToDay(h.send, h.readState);
    assert.equal(h.readState().phase, "day_discussion");

    const beforePauseSec = h.readState().speakingRemainingSec;
    const beforeDay = h.readState().day;
    h.host.stage.exitPluginStage(WEREWOLF_PLUGIN_ID);

    const pauseDeadline = Date.now() + 200;
    while (!h.readState().hostPaused && Date.now() < pauseDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(h.host.stage.activePluginId(), null);
    assert.equal(h.readState().hostPaused, true);
    assert.equal(h.readState().hasResumableMatch, true);

    const pill = h.host.resumableStage();
    assert.ok(pill);
    assert.equal(pill.pluginId, WEREWOLF_PLUGIN_ID);
    assert.match(pill.title, /狼人杀/);

    const frozenSec = h.readState().speakingRemainingSec;
    assert.ok(frozenSec <= beforePauseSec);
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(
      h.readState().speakingRemainingSec,
      frozenSec,
      "Paused match must freeze speaking clock",
    );

    await h.host.resumePluginStage(WEREWOLF_PLUGIN_ID);
    assert.equal(h.host.stage.activePluginId(), WEREWOLF_PLUGIN_ID);
    assert.equal(h.host.resumableStage(), null);
    assert.equal(h.readState().hostPaused, false);
    assert.equal(h.readState().phase, "day_discussion");
    assert.equal(h.readState().day, beforeDay);

    await new Promise((r) => setTimeout(r, 120));
    assert.ok(
      h.readState().speakingRemainingSec < frozenSec,
      "Resumed daytime match should restart speaking countdown",
    );
  } finally {
    await h.dispose();
  }
});

test("Scenario 2: Cold reboot restores persisted match_checkpoint_v1 into hostPaused with masked cards/night gate without hijacking home", async () => {
  const sharedDb = new DatabaseSync(":memory:");

  // Reboot case A: Dealing checkpoint (Seat 1 revealed & dealt -> Seat 2 waiting, Seat 2 revealed before crash)
  const run1 = await createHarness({ db: sharedDb });
  try {
    await run1.host.startStartupPlugins();
    await run1.send({ type: "open_lobby", presetId: "6p_joy" });
    await run1.send({ type: "start_dealing" });
    await run1.send({ type: "capture_seat_portrait", seat: 1 });
    assert.match(run1.readState().seats[0]!.portraitDataUri ?? "", /^data:image\/jpeg/);
    await run1.send({ type: "confirm_seat_dealt", seat: 1 });
    await run1.send({ type: "set_deal_reveal", seat: 2, revealing: true });
    assert.equal(run1.readState().dealingRevealingSeat, 2);

    const row = sharedDb
      .prepare("SELECT value FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?")
      .get(WEREWOLF_PLUGIN_ID, "match_checkpoint_v1") as { value: string } | undefined;
    assert.ok(row?.value, "match_checkpoint_v1 should be persisted during dealing");
    const parsedCheckpoint = JSON.parse(row.value) as {
      seats: Array<{ portraitDataUri: string | null }>;
    };
    assert.equal(
      parsedCheckpoint.seats[0]?.portraitDataUri,
      null,
      "Persisted checkpoint must strip ephemeral base64 portraits",
    );
  } finally {
    await run1.dispose();
  }

  const run2 = await createHarness({ db: sharedDb });
  try {
    await run2.host.startStartupPlugins();
    assert.equal(
      run2.host.snapshot(WEREWOLF_PLUGIN_ID).lifecycle,
      "active",
      "werewolf-judge startup manifest must activate on cold boot",
    );
    assert.equal(
      run2.host.stage.activePluginId(),
      null,
      "Cold boot recovery must NOT hijack home stage immediately",
    );
    const restored = run2.readState();
    assert.equal(restored.phase, "dealing");
    assert.equal(restored.hostPaused, true);
    assert.equal(restored.hasResumableMatch, true);
    assert.equal(restored.dealingCurrentSeat, 2);
    assert.equal(restored.dealingRevealingSeat, null, "Revealed role must re-mask on restart");
    assert.equal(run2.host.resumableStage()?.pluginId, WEREWOLF_PLUGIN_ID);

    // Advance into night_witch (after confirming rest of dealing & wolf vote), close, and verify nightGateUnlocked masks on cold boot
    await run2.host.resumePluginStage(WEREWOLF_PLUGIN_ID);
    assert.equal(run2.readState().hostPaused, false);
    for (let s = 2; s <= 6; s += 1) {
      await run2.send({ type: "confirm_seat_dealt", seat: s });
    }
    await run2.send({ type: "begin_first_night" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await run2.send({ type: "submit_wolf_action", targetSeat: 5 });
    assert.equal(run2.readState().phase, "night_witch");
    await run2.send({ type: "set_night_gate", unlocked: true });
    assert.equal(run2.readState().nightPrompt?.gateUnlocked, true);
  } finally {
    await run2.dispose();
  }

  const run3 = await createHarness({ db: sharedDb });
  try {
    await run3.host.startStartupPlugins();
    const st3 = run3.readState();
    assert.equal(st3.phase, "night_witch");
    assert.equal(st3.hostPaused, true);
    assert.equal(st3.nightPrompt?.gateUnlocked, false, "Night gate must re-lock on recovery");
    await run3.host.resumePluginStage(WEREWOLF_PLUGIN_ID);
    assert.equal(run3.readState().phase, "night_witch");
    assert.equal(run3.readState().hostPaused, false);
  } finally {
    await run3.dispose();
    sharedDb.close();
  }
});

test("Scenario 3: Voice muted_broadcast + verbatim prompt + recovery after connection failure + standby auto-close", async (t) => {
  // 3A: OpenAI verbatim proactive speech prompt
  const openAi = createOpenAiRealtimeProtocol({ providerId: "openai" });
  const payloads = openAi.encodeProactiveSpeech({
    spokenText: "请 3 号玩家开始发言",
    verbatim: true,
  });
  const itemCreate = payloads.find((p) => p.type === "conversation.item.create") as any;
  const promptText = String(itemCreate?.item?.content?.[0]?.text ?? "");
  assert.match(promptText, /请 3 号玩家开始发言/);
  assert.match(promptText, /Verbatim|word-for-word/i);
  assert.ok(payloads.some((p) => p.type === "response.create"));

  // 3B: VoiceRuntime muted_broadcast, connection failure recovery, and closeToStandbyOnComplete
  let captureState = "idle";
  let captureMode = "idle";
  let mutedState: boolean[] = [];
  let failConnectOnce = true;

  const audio: VoiceAudioPort = {
    beginWake: () => 0,
    startWake: async () => {
      captureState = "running";
      captureMode = "kws";
      return true;
    },
    requestPermission: () => "granted",
    start: () => {
      captureState = "running";
      captureMode = "conversation";
    },
    setCaptureMode: (mode) => {
      captureState = "running";
      captureMode = mode;
    },
    playReadyCue: () => {},
    stop: () => {
      captureState = "idle";
      captureMode = "idle";
    },
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: (muted: boolean) => {
      mutedState.push(muted);
    },
    drainCapture: () => [],
    status: () => ({
      state: captureState,
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode,
      wakeWord: "",
      kwsReady: true,
    }),
  };

  let activeSocketPush: ((event: Record<string, unknown>) => void) | null = null;
  let socketWrites: Record<string, unknown>[] = [];
  const vault = makeMemoryVault();

  const voice = new VoiceRuntime({
    defaultLanguage: () => "zh-CN",
    vault,
    audio,
    connect: async () => {
      if (failConnectOnce) {
        failConnectOnce = false;
        throw Object.assign(new Error("simulated initial connect error"), { code: "ECONNREFUSED" });
      }
      const incoming: string[] = [];
      let reader: ((v: string | null) => void) | undefined;
      let closed = false;
      activeSocketPush = (ev) => {
        const raw = JSON.stringify(ev);
        if (reader) {
          const resolve = reader;
          reader = undefined;
          resolve(raw);
        } else {
          incoming.push(raw);
        }
      };
      const socket: VoiceSocket = {
        read: () =>
          incoming.length > 0
            ? Promise.resolve(incoming.shift()!)
            : closed
              ? Promise.resolve(null)
              : new Promise((resolve) => {
                  reader = resolve;
                }),
        write: async (raw) => {
          socketWrites.push(JSON.parse(raw));
        },
        close: async () => {
          closed = true;
          reader?.(null);
          reader = undefined;
        },
      };
      return socket;
    },
    onState: () => {},
    requestTask: async () => "ok",
    cancelTask: () => {},
  });
  t.after(() => voice.close());
  voice.setWakeEnabled(true);
  voice.configure("TEST_KEY");

  // Preparation reports the original handshake failure even when wake listening resumes.
  await assert.rejects(voice.prepareBroadcast(WEREWOLF_PLUGIN_ID), { stage: "websocket.connect", code: "ECONNREFUSED" });
  assert.equal(voice.snapshot().phase, "standby");
  assert.match(voice.snapshot().error, /websocket.connect/);
  assert.match(voice.snapshot().error, /ECONNREFUSED/);

  // Night muted_broadcast reconnects from standby and keeps the session muted.
  const nightSpeakPromise = voice.speak({
    spokenText: "天黑请闭眼",
    capturePolicy: "muted_broadcast",
    verbatim: true,
    closeToStandbyOnComplete: false,
  });

  const sockWait = Date.now() + 200;
  while (!activeSocketPush && Date.now() < sockWait) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(activeSocketPush);
  activeSocketPush!({ type: "session.created" });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(mutedState.includes(true), true, "muted_broadcast must mute microphone");
  assert.equal(voice.snapshot().muted, true);

  activeSocketPush!({ type: "response.created", response: { id: "resp-1" } });
  activeSocketPush!({ type: "response.output_audio.delta", response_id: "resp-1", delta: Buffer.alloc(4800, 1).toString("base64") });
  activeSocketPush!({ type: "response.output_audio.done", response_id: "resp-1" });
  activeSocketPush!({ type: "response.done", response: { id: "resp-1" } });
  const nightResult = await nightSpeakPromise;
  assert.equal(nightResult.completed, true);
  assert.equal(voice.snapshot().muted, true);
  assert.notEqual(voice.snapshot().phase, "standby");

  const countdownCapture = new AbortController();
  await voice.listenUntil(Date.now() + 10_000, countdownCapture.signal);
  assert.equal(voice.snapshot().muted, false);
  countdownCapture.abort();
  assert.equal(voice.snapshot().muted, true);

  const handshakes = () => socketWrites.filter((frame) => frame.type === "session.create").length;
  const seatTranscripts: string[] = [];
  for (const seat of [1, 2, 3]) {
    const controller = new AbortController();
    const turn = voice.listenUntil(Date.now() + 10_000, controller.signal, (text) => {
      seatTranscripts.push(seat + ":" + text);
      return true;
    });
    activeSocketPush!({ type: "input_audio_buffer.speech_started", item_id: String(seat) });
    activeSocketPush!({ type: "conversation.item.input_audio_transcription.completed", item_id: String(seat), text: "发言" + seat });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await turn;
  }
  assert.deepEqual(seatTranscripts, ["1:发言1", "2:发言2", "3:发言3"]);
  assert.equal(handshakes(), 1);

  // Day speak with closeToStandbyOnComplete=true automatically returns cleanly to standby with no error
  const daySpeakPromise = voice.speak({
    spokenText: "昨晚是个平安夜",
    capturePolicy: "muted_broadcast",
    verbatim: true,
    holdAliveMs: 25,
    closeToStandbyOnComplete: true,
  });
  await new Promise((r) => setTimeout(r, 15));
  activeSocketPush!({ type: "response.created", response: { id: "resp-2" } });
  activeSocketPush!({ type: "response.output_audio.delta", response_id: "resp-2", delta: Buffer.alloc(4800, 1).toString("base64") });
  activeSocketPush!({ type: "response.output_audio.done", response_id: "resp-2" });
  activeSocketPush!({ type: "response.done", response: { id: "resp-2" } });
  const dayResult = await daySpeakPromise;
  assert.equal(dayResult.completed, true);

  const standbyDeadline = Date.now() + 1000;
  while (voice.snapshot().phase !== "standby" && Date.now() < standbyDeadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(voice.snapshot().phase, "standby");
  assert.equal(voice.snapshot().error, "");

  const captureFromStandby = new AbortController();
  await voice.listenUntil(Date.now() + 10_000, captureFromStandby.signal);
  activeSocketPush!({ type: "session.created" });
  const listenDeadline = Date.now() + 200;
  while (voice.snapshot().phase !== "listening" && Date.now() < listenDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(voice.snapshot().phase, "listening");
  assert.equal(voice.snapshot().muted, false);
  captureFromStandby.abort();
  assert.equal(voice.snapshot().muted, true);
  const seatCapture = new AbortController();
  const heard: string[] = [];
  const seatListening = voice.listenUntil(Date.now() + 10_000, seatCapture.signal, (text) => {
    heard.push(text);
    return true;
  });
  voice.mute(true);
  voice.mute(false);
  activeSocketPush!({ type: "input_audio_buffer.speech_started", item_id: "seat-speech" });
  activeSocketPush!({ type: "conversation.item.input_audio_transcription.completed", item_id: "seat-speech", text: "蓝色雨伞" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(heard, ["蓝色雨伞"]);
  seatCapture.abort();
  await seatListening;
  voice.mute(true);
  const captureWithMutedMic = new AbortController();
  await voice.listenUntil(Date.now() + 10_000, captureWithMutedMic.signal);
  assert.equal(voice.snapshot().muted, true);
  captureWithMutedMic.abort();
  await voice.stop();

  // 3C: LiveVoiceSession extends idle hold beyond 12s IDLE_SLEEP_MS and excludes [Verbatim Announcement] history
  const recordedConversations: Array<Array<{ role: string; content: string }>> = [];
  const session = new LiveVoiceSession({
    apiKey: "TEST_KEY",
    voiceId: "",
    purpose: "conversation",
    initialLanguage: "zh-CN",
    fromWakeWord: false,
    initialMuted: true,
    protocol: createOpenAiRealtimeProtocol({ providerId: "openai" }),
    audio,
    connect: async () => ({
      read: async () => null,
      write: async () => {},
      close: async () => {},
    }),
    requestTask: async () => "",
    cancelTask: () => {},
    onConversation: (messages) => {
      recordedConversations.push(messages);
    },
    onStatePatch: () => {},
    onSessionComplete: () => {},
    onSessionError: () => {},
  });
  (session as unknown as { silenceSince: number }).silenceSince = Date.now();
  session.holdIdleFor(20_000);
  const remaining = (session as unknown as { remainingSilenceMs(): number }).remainingSilenceMs();
  assert.ok(remaining > 18_000, `Expected holdAliveMs > 12_000ms IDLE_SLEEP_MS, got ${remaining}`);

  (session as unknown as { publishHistory(items: unknown[]): void }).publishHistory([
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "现在几号发言" }],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "当前由 3 号玩家发言。" }],
    },
    {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: "[Verbatim Announcement] 严格原话朗读，不要增删改写任何字词：天黑请闭眼",
        },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "天黑请闭眼" }],
    },
  ]);
  const latestConv = recordedConversations.at(-1) ?? [];
  assert.deepEqual(latestConv, [
    { role: "user", content: "现在几号发言" },
    { role: "assistant", content: "当前由 3 号玩家发言。" },
  ]);
  session.dispose("immediate");
});

test("judge keeps the timed-out line as a subtitle and lets the host replay it once", async () => {
  const spoken: string[] = [];
  let replay = false;
  const h = await createHarness({
    speakImpl: async ({ spokenText }) => {
      spoken.push(spokenText);
      return replay ? { completed: true } : { completed: false, interruptedReason: "provider.audio_stop: playback_timeout" };
    },
  });
  try {
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });
    await new Promise(resolve => setTimeout(resolve, 400));
    const failed = h.readState().voiceStatus;
    assert.equal(failed.degradedToSubtitles, true);
    assert.equal(failed.lastInterruptedReason, "provider.audio_stop: playback_timeout");
    assert.equal(spoken.filter(text => text === failed.lastSpokenText).length, 1);
    replay = true;
    await h.send({ type: "replay_last_speech" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(spoken.filter(text => text === failed.lastSpokenText).length, 2);
    assert.equal(h.readState().voiceStatus.degradedToSubtitles, false);
  } finally {
    await h.dispose();
  }
});

test("Scenario 4: enqueueOperation mutex serialization + JudgeSpeechCoordinator retry, degraded error retention, mute, and replay", async () => {
  let speakAttempts = 0;
  let shouldFailSpeak = true;
  const spokenHistory: string[] = [];

  const h = await createHarness({
    speakImpl: async ({ spokenText }) => {
      speakAttempts += 1;
      if (shouldFailSpeak) {
        throw new Error("[stage=voice.connect code=ERR_NET] socket closed");
      }
      await new Promise((r) => setTimeout(r, 15));
      spokenHistory.push(spokenText);
      return { completed: true };
    },
  });

  try {
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });

    // Reset attempt counter after start_dealing's initial announcements settle, then trigger replay while failing -> 1 initial try + 1 retry
    await new Promise((r) => setTimeout(r, 20));
    speakAttempts = 0;
    await h.send({ type: "replay_last_speech" });
    const failDeadline = Date.now() + 300;
    while (
      (speakAttempts < 2 || !h.readState().voiceStatus.degradedToSubtitles || h.readState().voiceStatus.speaking) &&
      Date.now() < failDeadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(speakAttempts, 2);
    const failedVoice = h.readState().voiceStatus;
    assert.equal(failedVoice.degradedToSubtitles, true);
    assert.match(failedVoice.lastInterruptedReason ?? "", /socket closed/);

    // Concurrent commands fired back-to-back must serialize cleanly through enqueueOperation without dropping steps
    shouldFailSpeak = false;
    await Promise.all([
      h.send({ type: "confirm_seat_dealt", seat: 1 }),
      h.send({ type: "confirm_seat_dealt", seat: 2 }),
      h.send({ type: "confirm_seat_dealt", seat: 3 }),
    ]);
    assert.equal(h.readState().dealingCurrentSeat, 4);

    // Recover by replaying last speech
    await h.send({ type: "replay_last_speech" });
    const recoverDeadline = Date.now() + 300;
    while (
      (h.readState().voiceStatus.degradedToSubtitles || h.readState().voiceStatus.speaking) &&
      Date.now() < recoverDeadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(h.readState().voiceStatus.degradedToSubtitles, false);
    assert.ok(spokenHistory.length >= 1);

    // Host mute skips TTS calls while keeping subtitle text synchronized
    const countBeforeMute = spokenHistory.length;
    await h.send({ type: "set_judge_voice_muted", muted: true });
    assert.equal(h.readState().voiceStatus.mutedByHost, true);
    await h.send({ type: "confirm_seat_dealt", seat: 4 });
    assert.equal(spokenHistory.length, countBeforeMute);
    assert.ok((h.readState().voiceStatus.lastSpokenText ?? "").length > 0);
  } finally {
    await h.dispose();
  }
});

test("Scenario 5: Voice tool werewolf_open_lobby resumes active match instead of resetting to lobby", async () => {
  const h = await createHarness();
  try {
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });
    await h.send({ type: "confirm_seat_dealt", seat: 1 });
    h.host.stage.exitPluginStage(WEREWOLF_PLUGIN_ID);
    const pauseDeadline = Date.now() + 300;
    while (!h.readState().hostPaused && Date.now() < pauseDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(h.readState().hostPaused, true);

    const openTool = h.host.ai.voiceTools().find((t) => t.name === "werewolf_open_lobby");
    assert.ok(openTool);
    const result = (await openTool.execute(
      { presetId: "9p_standard" },
      { sessionId: "s-voice-1", signal: new AbortController().signal },
    )) as any;

    assert.equal(result.resumedExistingMatch, true);
    assert.equal(result.phase, "dealing");
    assert.equal(h.readState().rules.presetId, "6p_joy");
    assert.equal(h.readState().dealingCurrentSeat, 2);
    assert.equal(h.host.stage.activePluginId(), WEREWOLF_PLUGIN_ID);
  } finally {
    await h.dispose();
  }
});

test("Scenario 5b: Voice tool werewolf_open_lobby skips redundant broadcast speech and dealing toggles posture", async () => {
  const spokenHistory: string[] = [];
  const h = await createHarness({
    speakImpl: async ({ spokenText }) => {
      spokenHistory.push(spokenText);
      return { completed: true };
    },
  });
  try {
    await h.host.startAll();
    const openTool = h.host.ai.voiceTools().find((t) => t.name === "werewolf_open_lobby");
    assert.ok(openTool);
    const result = (await openTool.execute(
      { presetId: "6p_joy", surfaceMode: "on_device" },
      { sessionId: "s-voice-open", signal: new AbortController().signal },
    )) as any;

    assert.equal(result.phase, "lobby");
    assert.equal(result.playerCount, 6);
    assert.equal(result.surfaceMode, "on_device");
    assert.equal(spokenHistory.length, 0, "Voice tool must not barge over active LLM turn with muted_broadcast");
    assert.match(h.readState().voiceStatus.lastSpokenText ?? "", /欢迎来到狼人杀房间/);
    assert.equal(h.host.stage.presentationForPlugin(WEREWOLF_PLUGIN_ID)?.facePosture.kind, "floating_top");

    await h.send({ type: "start_dealing" });
    assert.equal(h.readState().dealingCurrentSeat, 1);
    assert.equal(
      h.host.stage.presentationForPlugin(WEREWOLF_PLUGIN_ID)?.facePosture.kind,
      "floating_top",
      "Active dealing yields left pane to portrait capture stage",
    );

    for (let seat = 1; seat <= 6; seat += 1) {
      await h.send({ type: "confirm_seat_dealt", seat });
    }
    assert.equal(h.readState().dealingCurrentSeat, null);
    assert.equal(
      h.host.stage.presentationForPlugin(WEREWOLF_PLUGIN_ID)?.facePosture.kind,
      "split_left",
      "All-confirmed countdown restores split_left RobotFace",
    );
  } finally {
    await h.dispose();
  }
});

test("Scenario 5c: Saying '天黑请闭眼' directly opens or resumes lobby without confirmation", async (t) => {
  const spokenHistory: string[] = [];
  const h = await createHarness({
    speakImpl: async ({ spokenText }) => {
      spokenHistory.push(spokenText);
      return { completed: true };
    },
  });
  t.after(async () => {
    await h.dispose();
    h.db.close();
  });
  await h.host.startAll();

  const openTool = h.host.ai.voiceTools().find((tool) => tool.name === "werewolf_open_lobby");
  assert.ok(openTool);
  assert.match(openTool.description, /天黑请闭眼/);
  assert.match(openTool.description, /without asking for confirmation/i);

  // Non-trigger question and parameterized prompt pass through to LLM / tool router
  assert.equal(
    await h.host.ai.evaluateUserTurn({ channel: "voice", text: "天黑请闭眼是什么意思？" }),
    undefined,
  );
  assert.equal(
    await h.host.ai.evaluateUserTurn({ channel: "voice", text: "天黑请闭眼，开九人标准局" }),
    undefined,
  );

  // 1. From idle via voice channel -> enters lobby immediately with saved defaults (9p_standard) and no muted_broadcast speech
  const firstEntry = await h.host.ai.evaluateUserTurn({
    channel: "voice",
    text: "天黑请闭眼",
  });
  assert.equal(firstEntry?.decision, "handled");
  assert.match(firstEntry?.spokenReply ?? "", /欢迎来到狼人杀房间/);
  assert.match(firstEntry?.answer ?? "", /欢迎来到狼人杀房间/);
  assert.equal(h.readState().phase, "lobby");
  assert.equal(h.readState().rules.presetId, "9p_standard");
  assert.equal(h.host.stage.activePluginId(), WEREWOLF_PLUGIN_ID);
  assert.equal(
    h.host.stage.presentationForPlugin(WEREWOLF_PLUGIN_ID)?.facePosture.kind,
    "floating_top",
  );
  assert.match(h.readState().voiceStatus.lastSpokenText ?? "", /欢迎来到狼人杀房间/);
  assert.equal(spokenHistory.length, 0);

  // Switch to 6p_joy (matching FIXED_6P_ROLES) and verify paused lobby preserves LAN claims
  await h.send({ type: "select_preset", presetId: "6p_joy" });
  await h.send({ type: "update_rules", patch: { surfaceMode: "lan_companion" } });
  const roomId = [...h.nativeLan.rooms.keys()][0]!;
  const claim = await h.nativeLan.simulateHttp(roomId, {
    method: "POST",
    path: "/api/claim",
    body: { seat: 1 },
  });
  assert.equal(claim.status, 200);
  h.host.stage.exitPluginStage(WEREWOLF_PLUGIN_ID);
  const lobbyPauseDeadline = Date.now() + 300;
  while (!h.readState().hostPaused && Date.now() < lobbyPauseDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const lobbyReentry = await h.host.ai.evaluateUserTurn({
    channel: "task",
    text: "LOOI，天黑请闭眼！",
  });
  assert.equal(lobbyReentry?.decision, "handled");
  assert.equal(h.readState().phase, "lobby");
  assert.equal(h.host.stage.activePluginId(), WEREWOLF_PLUGIN_ID);
  assert.deepEqual(h.readState().lan.claimedSeats, [1]);

  // 3. Active match: on-stage passes through; night blocks; paused resumes without resetting
  await h.send({ type: "update_rules", patch: { surfaceMode: "on_device" } });
  await h.send({ type: "start_dealing" });
  assert.equal(
    await h.host.ai.evaluateUserTurn({ channel: "voice", text: "天黑请闭眼" }),
    undefined,
  );
  h.host.stage.exitPluginStage(WEREWOLF_PLUGIN_ID);
  const dealingPauseDeadline = Date.now() + 300;
  while (!h.readState().hostPaused && Date.now() < dealingPauseDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const pausedResume = await h.host.ai.evaluateUserTurn({
    channel: "voice",
    text: "天黑，请闭眼。",
  });
  assert.equal(pausedResume?.decision, "handled");
  assert.match(pausedResume?.spokenReply ?? "", /回到进行中的狼人杀对局/);
  assert.equal(h.readState().phase, "dealing");
  assert.equal(h.host.stage.activePluginId(), WEREWOLF_PLUGIN_ID);

  for (let seat = 1; seat <= 6; seat += 1) {
    await h.send({ type: "confirm_seat_dealt", seat });
  }
  await h.send({ type: "begin_first_night" });
  const nightBlocked = await h.host.ai.evaluateUserTurn({
    channel: "voice",
    text: "天黑请闭眼",
  });
  assert.equal(nightBlocked?.decision, "block");
  assert.equal(nightBlocked?.code, "ERR_WEREWOLF_NIGHT_SILENCE");

  // 4. Host-muted keeps spokenReply undefined while still entering lobby directly
  await h.send({ type: "exit_to_idle" });
  await h.send({ type: "set_judge_voice_muted", muted: true });
  const mutedEntry = await h.host.ai.evaluateUserTurn({
    channel: "voice",
    text: "天黑请闭眼",
  });
  assert.equal(mutedEntry?.decision, "handled");
  assert.equal(mutedEntry?.spokenReply, undefined);
  assert.match(mutedEntry?.answer ?? "", /欢迎来到狼人杀房间/);
  assert.equal(h.readState().phase, "lobby");
});

test("Scenario 6: step_back_deal rewinds during dealing and after final seat before night, rejecting seat 1", async () => {
  const h = await createHarness();
  try {
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });

    assert.equal(h.readState().dealingCurrentSeat, 1);
    assert.equal(h.readState().canStepBackDeal, false);
    await assert.rejects(
      h.send({ type: "step_back_deal" }),
      /ERR_WEREWOLF_CANNOT_STEP_BACK/,
    );

    await h.send({ type: "confirm_seat_dealt", seat: 1 });
    await h.send({ type: "set_deal_reveal", seat: 2, revealing: true });
    assert.equal(h.readState().dealingCurrentSeat, 2);
    assert.equal(h.readState().canStepBackDeal, true);

    await h.send({ type: "step_back_deal" });
    assert.equal(h.readState().dealingCurrentSeat, 1);
    assert.equal(h.readState().seats[0]!.dealtConfirmed, false);
    assert.equal(h.readState().dealingRevealingSeat, null);
    assert.equal(h.readState().canStepBackDeal, false);

    for (let s = 1; s <= 6; s += 1) {
      await h.send({ type: "confirm_seat_dealt", seat: s });
    }
    assert.equal(h.readState().dealingCurrentSeat, null);
    assert.equal(h.readState().canStepBackDeal, true);

    await h.send({ type: "step_back_deal" });
    assert.equal(h.readState().dealingCurrentSeat, 6);
    assert.equal(h.readState().seats[5]!.dealtConfirmed, false);
  } finally {
    await h.dispose();
  }
});

test("First night waits for every seat, cancels on rewind, and starts automatically", { timeout: 20_000 }, async (t) => {
  const h = await createHarness();
  t.after(async () => { await h.dispose(); h.db.close(); });
  await h.host.startAll();
  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await h.send({ type: "start_dealing" });
  await assert.rejects(h.send({ type: "begin_first_night" }), {
    stage: "begin_first_night",
    code: "ERR_WEREWOLF_DEALING_INCOMPLETE",
  });
  assert.equal(h.readState().firstNightStartsAtMs, null);

  for (let seat = 1; seat <= 6; seat++) {
    await h.send({ type: "confirm_seat_dealt", seat });
  }
  assert.ok(h.readState().firstNightStartsAtMs);
  assert.equal(h.readState().phase, "dealing");
  await h.send({ type: "step_back_deal" });
  assert.equal(h.readState().firstNightStartsAtMs, null);
  assert.equal(h.readState().dealingCurrentSeat, 6);

  await h.send({ type: "confirm_seat_dealt", seat: 6 });
  const deadline = h.readState().firstNightStartsAtMs;
  assert.ok(deadline);
  await new Promise((resolve) => setTimeout(resolve, deadline - Date.now()));
  while (h.readState().phase !== "night_wolf" && Date.now() < deadline + 1_000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(h.readState().phase, "night_wolf");
  assert.equal(h.readState().firstNightStartsAtMs, null);
});

test("Final phone confirmation opens the countdown and the spoken start phrase advances it", async (t) => {
  const h = await createHarness();
  t.after(async () => { await h.dispose(); h.db.close(); });
  await h.host.startAll();
  let listeningSignal: AbortSignal | undefined;
  h.host.ai.setBridge({
    listenUntil: async (_deadlineMs, signal) => { listeningSignal = signal; },
  });
  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await h.send({ type: "update_rules", patch: { surfaceMode: "lan_companion" } });
  await h.send({ type: "set_judge_voice_muted", muted: true });
  await h.send({ type: "start_dealing" });
  const evaluateVoice = (text: string) => h.host.ai.evaluateUserTurn({ channel: "voice", text });
  assert.equal(await evaluateVoice("开始游戏"), undefined);

  const roomId = [...h.nativeLan.rooms.keys()][0]!;
  for (const seat of [6, 2, 1, 4, 3, 5]) {
    const claim = await h.nativeLan.simulateHttp(roomId, {
      method: "POST", path: "/api/claim", body: { seat },
    });
    assert.equal(claim.status, 200);
    const result = await h.nativeLan.simulateHttp(roomId, {
      method: "POST", path: "/api/action",
      body: { seat, token: claim.json.seatToken, action: "confirm_deal" },
    });
    assert.equal(result.status, 200);
  }
  assert.ok(h.readState().firstNightStartsAtMs);
  assert.equal(listeningSignal?.aborted, false);
  assert.equal(await evaluateVoice("怎么开始游戏？"), undefined);
  assert.equal((await evaluateVoice("开始游戏。"))?.decision, "handled");
  assert.equal(h.readState().firstNightStartsAtMs, null);
  assert.equal(listeningSignal?.aborted, true);
  assert.match(h.readState().phase, /^night_/);
  assert.equal((await evaluateVoice("开始游戏"))?.decision, "block");
});

test("Scenario 7: LanRoomBroker rebinds preferredPort and restores revision on foreground; mobile companion only clears localStorage on 401", async () => {
  const nativeLan = new MockLanRoomPort();
  const broker = new LanRoomBroker();
  broker.attachNativePort(nativeLan);

  const scope = createEffectScope("lan-resilience");
  const cap = createLanRoomCapability(
    {
      id: WEREWOLF_PLUGIN_ID,
      version: "1.0.0",
      minHostApiVersion: 2,
      category: "games_social",
      icon: "sparkles",
      name: { "zh-CN": "狼人杀", "en-US": "Werewolf" },
      summary: { "zh-CN": "狼人杀", "en-US": "Werewolf" },
      author: { name: "Test" },
      permissions: ["network.lan_room"],
    },
    scope,
    broker,
  )!;

  try {
    const session = await cap.openRoom({
      scope,
      onRequest: () => ({
        status: 200,
        contentType: "application/json",
        cacheControl: "no-store",
        body: "{}",
      }),
    });
    const firstPort = session.port;
    session.notifyRevision(19);

    broker.setForegroundActive(false);
    assert.equal(nativeLan.rooms.size, 0);

    broker.setForegroundActive(true);
    const refreshed = await session.refreshAddressesAsync!();
    assert.equal(refreshed.port, firstPort);
    assert.equal(nativeLan.openPortLog.length, 2);
    assert.equal(nativeLan.openPortLog[1]!.preferredPort, firstPort);
    assert.equal(nativeLan.openPortLog[1]!.boundPort, firstPort);
    assert.equal(nativeLan.rooms.get(session.roomId)?.revision, 19);

    // Companion inline HTML script policy assertions
    const engine = new WerewolfEngine({
      initialRules: buildPresetRules("6p_joy", { surfaceMode: "lan_companion" }),
    });
    engine.openLobby("6p_joy");
    const companion = new LanCompanionController({
      engine,
      onClaimsChanged: () => {},
      onAuthenticatedAction: () => {},
    });
    const htmlRes = await companion.handleHttpRequest({
      method: "GET",
      path: "/",
      query: {},
      headers: {},
      bodyText: "",
      remoteAddr: "127.0.0.1",
    });
    const html = htmlRes.body;
    assert.match(html, /err && err\.status === 401/);
    assert.match(html, /正在重连主持人设备/);
    assert.match(html, /await refresh\(\)/);
  } finally {
    await scope.dispose();
    broker.close();
  }
});

test("Scenario 8: release_lan_seat revokes old seat token (401) and allows immediate re-claim", async () => {
  const h = await createHarness();
  try {
    await h.host.startAll();
    await h.send({ type: "update_rules", patch: { surfaceMode: "lan_companion" } });
    await h.send({ type: "open_lobby", presetId: "6p_joy" });

    const roomId = [...h.nativeLan.rooms.keys()][0]!;
    const claimA = await h.nativeLan.simulateHttp(roomId, {
      method: "POST",
      path: "/api/claim",
      body: { seat: 3, nickname: "OldPhone" },
    });
    assert.equal(claimA.status, 200);
    const tokenA = claimA.json.seatToken as string;
    assert.deepEqual(h.readState().lan.claimedSeats, [3]);

    // Release seat 3 -> old token immediately rejected with 401
    await h.send({ type: "release_lan_seat", seat: 3 });
    assert.deepEqual(h.readState().lan.claimedSeats, []);
    assert.equal(h.readState().seats[2]!.lanClaimed, false);

    const staleAttempt = await h.nativeLan.simulateHttp(roomId, {
      method: "GET",
      path: "/api/state",
      query: { seat: "3", token: tokenA },
    });
    assert.equal(staleAttempt.status, 401);
    assert.equal(staleAttempt.json.code, "ERR_LAN_UNAUTHORIZED_TOKEN");

    // New phone can claim seat 3 immediately
    const claimB = await h.nativeLan.simulateHttp(roomId, {
      method: "POST",
      path: "/api/claim",
      body: { seat: 3, nickname: "NewPhone" },
    });
    assert.equal(claimB.status, 200);
    assert.notEqual(claimB.json.seatToken, tokenA);
    assert.deepEqual(h.readState().lan.claimedSeats, [3]);
  } finally {
    await h.dispose();
  }
});

test("Scenario 9: abort_match_to_lobby and exit_to_idle clear checkpoint, claims, and resumable session", async () => {
  const db = new DatabaseSync(":memory:");
  const h = await createHarness({ db });
  try {
    await h.host.startAll();
    await h.send({ type: "update_rules", patch: { surfaceMode: "lan_companion" } });
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });
    assert.equal(h.readState().hasResumableMatch, true);

    const beforeRow = db
      .prepare("SELECT value FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?")
      .get(WEREWOLF_PLUGIN_ID, "match_checkpoint_v1") as { value: string } | undefined;
    assert.ok(beforeRow?.value);

    // Abort to lobby clears checkpoint & resumable stage pill
    await h.send({ type: "abort_match_to_lobby" });
    assert.equal(h.readState().phase, "lobby");
    assert.equal(h.readState().hasResumableMatch, false);
    assert.equal(h.host.resumableStage(), null);
    const afterAbortRow = db
      .prepare("SELECT value FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?")
      .get(WEREWOLF_PLUGIN_ID, "match_checkpoint_v1");
    assert.equal(afterAbortRow, undefined);

    // Start again, claim LAN seat, then exit_to_idle clears claims, checkpoint, and active stage
    await h.send({ type: "start_dealing" });
    const roomId = [...h.nativeLan.rooms.keys()][0]!;
    await h.nativeLan.simulateHttp(roomId, {
      method: "POST",
      path: "/api/claim",
      body: { seat: 1, nickname: "Seat1" },
    });
    assert.deepEqual(h.readState().lan.claimedSeats, [1]);

    await h.send({ type: "exit_to_idle" });
    assert.equal(h.readState().phase, "idle");
    assert.equal(h.host.stage.activePluginId(), null);
    assert.equal(h.host.resumableStage(), null);
    assert.equal(h.nativeLan.rooms.size, 0);
    assert.deepEqual(h.readState().lan.claimedSeats, []);
  } finally {
    await h.dispose();
    db.close();
  }
});

test("Scenario 10: Foreground/background resumes night_intro cleanly without stranding night turns", async () => {
  let releaseSleep: (() => void) | null = null;
  let sleepCalls = 0;
  const h = await createHarness({
    sleep: async (_ms, signal) => {
      sleepCalls += 1;
      if (sleepCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseSleep = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  });
  try {
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    await h.send({ type: "start_dealing" });
    for (let seat = 1; seat <= 6; seat += 1) {
      await h.send({ type: "confirm_seat_dealt", seat });
    }
    await h.send({ type: "begin_first_night" });
    assert.equal(h.readState().phase, "night_intro");

    // Backgrounding aborts the in-flight night_intro wait without advancing behind the host's back
    h.host.setForegroundActive(false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.readState().phase, "night_intro");
    releaseSleep?.();

    // Returning to foreground reschedules night_intro and smoothly enters night_wolf
    h.host.setForegroundActive(true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.readState().phase, "night_wolf");
  } finally {
    await h.dispose();
  }
});

test("Scenario 11: extend_speaker_timer adds time with ceiling, and dealing reveal freezes wheel pivot", async () => {
  const h = await createHarness();
  try {
    await h.host.startAll();
    await h.send({ type: "open_lobby", presetId: "6p_joy" });

    // Non-speaking phase rejects extend_speaker_timer with explicit structured code
    await assert.rejects(
      () => h.send({ type: "extend_speaker_timer", deltaSeconds: 30 }),
      (err: any) => err?.code === "ERR_WEREWOLF_NO_ACTIVE_SPEAKER",
    );

    await h.send({ type: "start_dealing" });
    await h.send({ type: "set_deal_reveal", seat: 1, revealing: true });
    assert.equal(h.readState().dealingRevealingSeat, 1);
    await h.send({ type: "set_deal_reveal", seat: 1, revealing: false });

    for (let seat = 1; seat <= 6; seat += 1) {
      await h.send({ type: "confirm_seat_dealt", seat });
    }
    await h.send({ type: "begin_first_night" });
    await new Promise((r) => setTimeout(r, 40));
    await h.send({ type: "submit_wolf_action", targetSeat: null });
    await h.send({ type: "submit_witch_action", save: false, poisonTargetSeat: null });
    await h.send({ type: "submit_seer_check", targetSeat: 1 });
    await h.send({ type: "finish_seer_turn" });

    assert.equal(h.readState().phase, "day_discussion");
    const beforeSec = h.readState().speakingRemainingSec;
    await h.send({ type: "extend_speaker_timer", deltaSeconds: 30 });
    assert.equal(h.readState().speakingRemainingSec, Math.min(300, beforeSec + 30));
  } finally {
    await h.dispose();
  }
});

test("Scenario 12: LAN companion delivers board metadata, incremental shell, and Seer-only private notes", async () => {
  const h = await createHarness();
  try {
    await h.host.startAll();
    await h.send({ type: "update_rules", patch: { surfaceMode: "lan_companion" } });
    await h.send({ type: "open_lobby", presetId: "6p_joy" });
    const roomId = [...h.nativeLan.rooms.keys()][0]!;

    const htmlRes = await h.nativeLan.simulateHttp(roomId, { method: "GET", path: "/" });
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('id="role-shield"'));
    assert.ok(htmlRes.text.includes('id="action-zone"'));
    assert.ok(htmlRes.text.includes("fetchWithTimeout"));
    assert.ok(htmlRes.text.includes("actionPending"));
    assert.ok(htmlRes.text.includes("visibilitychange"));
    assert.ok(htmlRes.text.includes("peekingRole && Array.isArray(view.mySeerHistory)"));
    assert.ok(htmlRes.text.includes("prefers-reduced-motion: reduce"));

    const lobbyRes = await h.nativeLan.simulateHttp(roomId, { method: "GET", path: "/api/lobby" });
    assert.equal(lobbyRes.status, 200);
    assert.equal(lobbyRes.json.boardLabel, "6人欢乐屠城");
    assert.ok(String(lobbyRes.json.roleSummary).includes("预言家×1"));

    // Claim seat 3 (Seer) and seat 5 (Villager)
    const claimSeer = await h.nativeLan.simulateHttp(roomId, {
      method: "POST",
      path: "/api/claim",
      body: { seat: 3, nickname: "先知" },
    });
    const claimVillager = await h.nativeLan.simulateHttp(roomId, {
      method: "POST",
      path: "/api/claim",
      body: { seat: 5, nickname: "村民" },
    });

    await h.send({ type: "start_dealing" });
    for (let seat = 1; seat <= 6; seat += 1) {
      await h.send({ type: "confirm_seat_dealt", seat });
    }
    await h.send({ type: "begin_first_night" });
    await new Promise((r) => setTimeout(r, 40));
    await h.send({ type: "submit_wolf_action", targetSeat: null });
    await h.send({ type: "submit_witch_action", save: false, poisonTargetSeat: null });
    await h.send({ type: "submit_seer_check", targetSeat: 1 });
    await h.send({ type: "finish_seer_turn" });

    // Seer sees private seer history; Villager must NEVER see it
    const seerState = await h.nativeLan.simulateHttp(roomId, {
      method: "GET",
      path: "/api/state",
      query: { seat: "3", token: claimSeer.json.seatToken },
    });
    assert.equal(seerState.status, 200);
    assert.equal(seerState.json.view.mySeerHistory.length, 1);
    assert.deepEqual(seerState.json.view.mySeerHistory[0], { day: 1, targetSeat: 1, isWolf: true });

    const villagerState = await h.nativeLan.simulateHttp(roomId, {
      method: "GET",
      path: "/api/state",
      query: { seat: "5", token: claimVillager.json.seatToken },
    });
    assert.equal(villagerState.status, 200);
    assert.equal(villagerState.json.view.mySeerHistory, undefined);

    // Switching back to on_device in lobby auto-closes the LAN room cleanly
    await h.send({ type: "abort_match_to_lobby" });
    await h.send({ type: "update_rules", patch: { surfaceMode: "on_device" } });
    assert.equal(h.readState().lan.active, false);
    assert.equal(h.nativeLan.rooms.size, 0);
  } finally {
    await h.dispose();
  }
});

test("Scenario 13: VoiceRuntime.prepareBroadcast works on non-Doubao providers, renews idempotently, and speak aborts cleanly during slow connect", async (t) => {
  let connections = 0;
  let activePush: ((data: Record<string, unknown>) => void) | null = null;
  let holdConnect: Promise<void> | undefined;
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    stop: () => {},
    beginWake: () => 0,
    startWake: async () => true,
    setCaptureMode: () => {},
    playReadyCue: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "conversation",
      wakeWord: "",
      kwsReady: true,
    }),
  };

  const voice = new VoiceRuntime({
    vault: makeMemoryVault(),
    audio,
    protocol: createOpenAiRealtimeProtocol({ providerId: "openai" }),
    connect: async () => {
      if (holdConnect) await holdConnect;
      connections += 1;
      let reader: ((raw: string | null) => void) | undefined;
      const incoming: string[] = [];
      let closed = false;
      activePush = (data) => {
        const raw = JSON.stringify(data);
        if (reader) {
          const resolve = reader;
          reader = undefined;
          resolve(raw);
        } else {
          incoming.push(raw);
        }
      };
      return {
        read: () =>
          incoming.length > 0
            ? Promise.resolve(incoming.shift()!)
            : closed
              ? Promise.resolve(null)
              : new Promise((resolve) => { reader = resolve; }),
        write: async () => {},
        close: async () => {
          closed = true;
          reader?.(null);
          reader = undefined;
        },
      };
    },
    onState: () => {},
    requestTask: async () => "ok",
    cancelTask: () => {},
  });
  t.after(() => voice.close());
  voice.setWakeEnabled(false);
  voice.configure("TEST_OPENAI_KEY");

  // 1) prepareBroadcast opens OpenAI Realtime silently and resolves once session.updated arrives
  const prep = voice.prepareBroadcast(WEREWOLF_PLUGIN_ID, { holdAliveMs: 90_000 });
  const waitConn = Date.now() + 200;
  while (!activePush && Date.now() < waitConn) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(activePush, "prepareBroadcast should connect on non-Doubao realtime provider");
  activePush!({ type: "session.updated", session: { id: "oai-1" } });
  await prep;
  assert.equal(connections, 1);
  assert.equal(voice.snapshot().phase, "listening");
  assert.equal(voice.snapshot().muted, true);

  // 2) Calling prepareBroadcast again renews the hold timer idempotently without reconnecting
  await voice.prepareBroadcast(WEREWOLF_PLUGIN_ID, { holdAliveMs: 90_000 });
  assert.equal(connections, 1);

  // 3) Release and test speak() immediate abort while TCP/WS connect is stalled
  voice.releaseBroadcast(WEREWOLF_PLUGIN_ID);
  assert.equal(voice.snapshot().phase, "idle");

  const gate = Promise.withResolvers<void>();
  holdConnect = gate.promise;
  const ac = new AbortController();
  const speakPromise = voice.speak({
    pluginId: WEREWOLF_PLUGIN_ID,
    spokenText: "狼人请睁眼",
    capturePolicy: "muted_broadcast",
    verbatim: true,
    holdAliveMs: 90_000,
    signal: ac.signal,
  });
  await new Promise((r) => setTimeout(r, 15));
  ac.abort();
  const abortedResult = await speakPromise;
  assert.deepEqual(abortedResult, { completed: false, interruptedReason: "speech_cancelled" });
  gate.resolve();
  await new Promise((r) => setTimeout(r, 20));
});

test("Scenario 14: Connect/response ETIMEDOUT degrades without double-retry stall, preserves real stage, and auto-recovers via background re-warm", async (t) => {
  let speakCalls = 0;
  let prepareCalls = 0;
  let holdAliveSeen: number[] = [];
  let shouldTimeout = true;
  const rewarmGate = Promise.withResolvers<void>();
  let rewarmTriggered = false;

  const h = await createHarness({
    speakImpl: async ({ holdAliveMs }) => {
      speakCalls += 1;
      if (holdAliveMs !== undefined) holdAliveSeen.push(holdAliveMs);
      if (shouldTimeout) {
        return {
          completed: false,
          interruptedReason:
            '@looi:runtimeVoiceStageFailed|{"provider":"doubao","stage":"response.timeout","code":"ETIMEDOUT","detail":"Voice provider did not respond within 12000ms"}',
        };
      }
      return { completed: true };
    },
  });
  t.after(async () => { await h.dispose(); h.db.close(); });

  h.host.ai.setBridge({
    prepareBroadcast: async (_pluginId, opts) => {
      prepareCalls += 1;
      if (opts?.holdAliveMs !== undefined) holdAliveSeen.push(opts.holdAliveMs);
      if (prepareCalls >= 2) {
        rewarmTriggered = true;
        await rewarmGate.promise;
      }
    },
  });

  await h.host.startAll();
  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await new Promise((r) => setTimeout(r, 30));

  // Timeout must NOT trigger a second synchronous blocking retry (speakCalls === 1)
  assert.equal(speakCalls, 1);
  assert.ok(holdAliveSeen.every((ms) => ms === 90_000), `Expected 90000ms keep-alive, got ${holdAliveSeen.join(",")}`);
  assert.equal(h.readState().voiceStatus.degradedToSubtitles, true);
  assert.match(h.readState().voiceStatus.lastInterruptedReason ?? "", /ETIMEDOUT/);
  const failure = h.host.snapshot(WEREWOLF_PLUGIN_ID).lastError;
  assert.equal(failure?.stage, "judge_speech:response.timeout");
  assert.equal(failure?.code, "ETIMEDOUT");

  // Background re-warm should have been automatically queued
  assert.equal(rewarmTriggered, true);

  // Once background re-warm finishes, degraded flag clears automatically and next speech works
  shouldTimeout = false;
  rewarmGate.resolve();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.readState().voiceStatus.degradedToSubtitles, false);
  assert.equal(h.readState().voiceStatus.connectionState, "ready");

  await h.send({ type: "start_dealing" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.readState().voiceStatus.degradedToSubtitles, false);
  assert.equal(h.readState().voiceStatus.connectionState, "ready");
});

test("Scenario 15: Foreground resume, stage resume, and unmute proactively re-warm cloud voice; background releases cleanly", async (t) => {
  const events: string[] = [];
  const h = await createHarness({
    speakImpl: async () => ({ completed: true }),
  });
  t.after(async () => { await h.dispose(); h.db.close(); });

  h.host.ai.setBridge({
    prepareBroadcast: async (_pluginId, opts) => {
      events.push(`prepare:${opts?.holdAliveMs ?? "default"}`);
    },
    releaseBroadcast: () => {
      events.push("release");
    },
  });

  await h.host.startAll();
  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes("prepare:90000"));
  assert.equal(h.readState().voiceStatus.connectionState, "ready");

  // Backgrounding releases the connection and resets connectionState to idle
  events.length = 0;
  h.host.setForegroundActive(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes("release"));
  assert.equal(h.readState().voiceStatus.connectionState, "idle");

  // Returning to foreground proactively warms the connection back to ready
  events.length = 0;
  h.host.setForegroundActive(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes("prepare:90000"));
  assert.equal(h.readState().voiceStatus.connectionState, "ready");

  // Muting keeps connection warm for fast unmute; unmuting proactively refreshes keep-alive
  events.length = 0;
  await h.send({ type: "set_judge_voice_muted", muted: true });
  assert.equal(events.includes("release"), false);
  assert.equal(h.readState().voiceStatus.connectionState, "idle");
  events.length = 0;
  await h.send({ type: "set_judge_voice_muted", muted: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes("prepare:90000"));
  assert.equal(h.readState().voiceStatus.connectionState, "ready");
});

test("Scenario 16: prepareBroadcast returns false when unconfigured without clearing degraded status, and ready keep-alive does not consume failure re-warm cooldown", async (t) => {
  // Part A: Unconfigured VoiceRuntime.prepareBroadcast returns false
  const audio: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {},
    stop: () => {},
    beginWake: () => 0,
    startWake: async () => true,
    setCaptureMode: () => {},
    playReadyCue: () => {},
    enqueue: () => {},
    clearPlayback: () => {},
    setMuted: () => {},
    drainCapture: () => [],
    status: () => ({
      state: "running",
      permission: "granted",
      error: "",
      queuedPlaybackMs: 0,
      captureMode: "conversation",
      wakeWord: "",
      kwsReady: true,
    }),
  };
  const unconfigured = new VoiceRuntime({
    vault: makeMemoryVault(),
    audio,
    connect: async () => { throw new Error("should not connect"); },
    onState: () => {},
    requestTask: async () => "",
    cancelTask: () => {},
  });
  t.after(() => unconfigured.close());
  unconfigured.setWakeEnabled(false);
  assert.equal(await unconfigured.prepareBroadcast(WEREWOLF_PLUGIN_ID), false);

  // Part B: False prepareBroadcast must NOT clear degradedToSubtitles or falsely claim ready
  let prepareResult = false;
  let prepareCount = 0;
  let shouldTimeout = true;
  const h = await createHarness({
    speakImpl: async () =>
      shouldTimeout
        ? { completed: false, interruptedReason: "ETIMEDOUT: Voice connection was not ready within 8000ms" }
        : { completed: true },
  });
  t.after(async () => { await h.dispose(); h.db.close(); });

  h.host.ai.setBridge({
    prepareBroadcast: async () => {
      prepareCount += 1;
      return prepareResult;
    },
  });

  await h.host.startAll();
  await h.send({ type: "open_lobby", presetId: "6p_joy" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.readState().voiceStatus.degradedToSubtitles, true);
  assert.notEqual(h.readState().voiceStatus.connectionState, "ready");

  // Part C: Once ready, keep-alive touch on night gate unlock must NOT consume the 5s re-warm cooldown
  prepareResult = true;
  shouldTimeout = false;
  await h.send({ type: "start_dealing" });
  for (let seat = 1; seat <= 6; seat += 1) {
    await h.send({ type: "confirm_seat_dealt", seat });
  }
  await h.send({ type: "begin_first_night" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.readState().voiceStatus.connectionState, "ready");

  const countBeforeUnlock = prepareCount;
  await h.send({ type: "set_night_gate", unlocked: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(prepareCount > countBeforeUnlock, "night gate unlock should touch keep-alive");

  // Immediately fail next judge speech with timeout (< 5s after keep-alive touch): background re-warm MUST still fire!
  const countBeforeTimeout = prepareCount;
  shouldTimeout = true;
  await h.send({ type: "submit_wolf_action", targetSeat: null });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(prepareCount > countBeforeTimeout, "keep-alive touch must not consume post-failure re-warm cooldown");
});

function createFakeCompanionDom() {
  type Listener = (event: Record<string, unknown>) => void;
  class FakeElement {
    id: string;
    className = "";
    textContent = "";
    lang = "";
    title = "";
    hidden = false;
    value = "";
    onclick: (() => void) | null = null;
    parent: FakeElement | null = null;
    private _innerHTML = "";
    private readonly listeners = new Map<string, Listener[]>();
    private readonly childrenById = new Map<string, FakeElement>();

    constructor(id = "") {
      this.id = id;
    }

    get classList() {
      return {
        add: (...names: string[]) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(" ");
        },
        remove: (...names: string[]) => {
          const remove = new Set(names);
          this.className = this.className.split(/\s+/).filter((n) => n && !remove.has(n)).join(" ");
        },
        contains: (name: string) => this.className.split(/\s+/).includes(name),
      };
    }

    get innerHTML() {
      return this._innerHTML;
    }

    set innerHTML(html: string) {
      // Remove previously indexed descendant elements belonging to this subtree
      for (const oldId of this.childrenById.keys()) {
        if (elements.get(oldId)?.parent === this || this.isAncestorOf(elements.get(oldId) ?? null)) {
          elements.delete(oldId);
        }
      }
      this.childrenById.clear();
      this._innerHTML = html;

      // Index elements with id attributes and track nesting for closest()
      const stack: FakeElement[] = [this];
      const tagRe = /<\/?([a-z0-9]+)([^>]*)>/gi;
      let match: RegExpExecArray | null;
      while ((match = tagRe.exec(html)) !== null) {
        const raw = match[0];
        const tag = match[1]!.toLowerCase();
        const attrs = match[2] ?? "";
        const isClosing = raw.startsWith("</");
        const isSelfClosing = raw.endsWith("/>") || tag === "input" || tag === "br";
        if (isClosing) {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const idMatch = attrs.match(/\bid="([^"]+)"/);
        const classMatch = attrs.match(/\bclass="([^"]*)"/);
        const el = new FakeElement(idMatch?.[1] ?? "");
        el.className = classMatch?.[1] ?? "";
        el.parent = stack[stack.length - 1] ?? this;
        if (el.id) {
          elements.set(el.id, el);
          this.childrenById.set(el.id, el);
        }
        if (!isSelfClosing) {
          stack.push(el);
        }
      }
    }

    private isAncestorOf(node: FakeElement | null): boolean {
      let cur = node?.parent ?? null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }

    closest(selector: string): FakeElement | null {
      if (!selector.startsWith("#")) return null;
      const targetId = selector.slice(1);
      if (this.id === targetId) return this;
      let cur: FakeElement | null = this.parent;
      while (cur) {
        if (cur.id === targetId) return cur;
        cur = cur.parent;
      }
      return null;
    }

    querySelectorAll(): FakeElement[] {
      return [];
    }

    addEventListener(type: string, listener: Listener): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    dispatchEvent(type: string, eventInit: Record<string, unknown> = {}): void {
      let stopped = false;
      const event: Record<string, unknown> = {
        target: this,
        preventDefault() {},
        stopPropagation() {
          stopped = true;
        },
        ...eventInit,
      };
      for (const fn of this.listeners.get(type) ?? []) {
        fn(event);
      }
      let cur: FakeElement | null = this.parent;
      while (cur && !stopped) {
        for (const fn of cur.listeners.get(type) ?? []) {
          fn(event);
        }
        cur = cur.parent;
      }
    }
  }

  const elements = new Map<string, FakeElement>();
  const app = new FakeElement("app");
  elements.set("app", app);
  const body = new FakeElement("body");
  const documentElement = new FakeElement("html");
  const documentListeners = new Map<string, Listener[]>();
  const windowListeners = new Map<string, Listener[]>();

  const documentObj = {
    hidden: false,
    title: "",
    body,
    documentElement,
    getElementById: (id: string) => elements.get(id) ?? null,
    addEventListener: (type: string, fn: Listener) => {
      const list = documentListeners.get(type) ?? [];
      list.push(fn);
      documentListeners.set(type, list);
    },
    dispatchEvent: (type: string, ev: Record<string, unknown> = {}) => {
      for (const fn of documentListeners.get(type) ?? []) fn(ev);
    },
  };
  const windowObj = {
    addEventListener: (type: string, fn: Listener) => {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    dispatchEvent: (type: string, ev: Record<string, unknown> = {}) => {
      for (const fn of windowListeners.get(type) ?? []) fn(ev);
    },
  };

  return { elements, body, documentObj, windowObj };
}

async function mountCompanionScript(params: {
  html: string;
  seat: number;
  token: string;
  controller: LanCompanionController;
  actionLog: Array<{ action: string }>;
  interceptFetch?: (
    url: URL,
    opts?: { method?: string; body?: string },
  ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> | undefined;
}) {
  const scriptMatch = params.html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, "companion HTML must contain an inline <script>");
  const dom = createFakeCompanionDom();
  const storage = new Map<string, string>([
    ["looi_werewolf_seat_v1", JSON.stringify({ seat: params.seat, token: params.token })],
  ]);

  const fakeFetch = async (urlStr: string, opts?: { method?: string; body?: string }) => {
    const parsed = new URL(urlStr, "http://127.0.0.1");
    const intercepted = params.interceptFetch?.(parsed, opts);
    if (intercepted) return intercepted;
    if (parsed.pathname === "/api/wait") {
      return new Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>(() => {});
    }
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    const method = (opts?.method ?? "GET").toUpperCase() as "GET" | "POST";
    const bodyText = opts?.body ?? "";
    if (parsed.pathname === "/api/action" && bodyText) {
      const parsedBody = JSON.parse(bodyText) as { action?: string };
      if (parsedBody.action) params.actionLog.push({ action: parsedBody.action });
    }
    const res = await params.controller.handleHttpRequest({
      method,
      path: parsed.pathname,
      query,
      headers: {},
      bodyText,
      remoteAddr: "127.0.0.1",
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => JSON.parse(res.body),
    };
  };

  runInNewContext(scriptMatch[1]!, {
    document: dom.documentObj,
    window: dom.windowObj,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    fetch: fakeFetch,
    AbortController,
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = setTimeout(fn, ms, ...args);
      id.unref();
      return id;
    },
    clearTimeout,
    URL,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Promise,
    encodeURIComponent,
  });

  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  return dom;
}

test("Issue #27: LAN companion privacy shield hides explode-zone and Seer notes identically across roles and resets armed state", async () => {
  for (const locale of ["zh-CN", "en-US"] as const) {
    const engine = new WerewolfEngine({
      locale,
      initialRules: buildPresetRules("6p_joy", { surfaceMode: "lan_companion" }),
      fixedRolesBySeat: FIXED_6P_ROLES,
    });
    engine.openLobby("6p_joy");
    engine.startDealing({ fixedRolesBySeat: FIXED_6P_ROLES });
    for (let seat = 1; seat <= 6; seat += 1) {
      engine.confirmSeatDealt(seat);
    }
    engine.beginFirstNight();
    engine.advanceFromNightIntro();
    engine.submitWolfAction(null);
    engine.submitWitchAction({ save: false, poisonTargetSeat: null }, 4);
    engine.submitSeerCheck(1, 3);
    engine.finishSeerTurn(3);
    assert.equal(engine.getPhase(), "day_discussion");

    const actionLog: Array<{ action: string }> = [];
    const controller = new LanCompanionController({
      engine,
      getLocale: () => engine.getLocale(),
      onClaimsChanged: () => {},
      onAuthenticatedAction: (seat, payload) => {
        if (payload.action === "wolf_self_explode") {
          engine.triggerWolfExplode(seat, payload.whiteWolfTargetSeat);
        }
      },
    });

    const htmlRes = await controller.handleHttpRequest({
      method: "GET",
      path: "/",
      query: {},
      headers: {},
      bodyText: "",
      remoteAddr: "127.0.0.1",
    });
    assert.equal(htmlRes.status, 200);
    // explode-zone must be nested inside role-shield container, before action-card
    const shieldPos = htmlRes.body.indexOf('id="role-shield"');
    const explodePos = htmlRes.body.indexOf('id="explode-zone"');
    const actionCardPos = htmlRes.body.indexOf('id="action-card"');
    assert.ok(shieldPos > 0 && explodePos > shieldPos && actionCardPos > explodePos);

    const claim = async (seat: number) => {
      const res = await controller.handleHttpRequest({
        method: "POST",
        path: "/api/claim",
        query: {},
        headers: {},
        bodyText: JSON.stringify({ seat }),
        remoteAddr: "127.0.0.1",
      });
      assert.equal(res.status, 200);
      return JSON.parse(res.body) as { seatToken: string; view: { canSelfExplode: boolean; mySeerHistory?: unknown[] } };
    };

    const wolfClaim = await claim(1);
    const seerClaim = await claim(3);
    const villagerClaim = await claim(5);
    assert.equal(wolfClaim.view.canSelfExplode, true);
    assert.equal(villagerClaim.view.canSelfExplode, false);
    assert.equal(seerClaim.view.mySeerHistory?.length, 1);

    const wolfDom = await mountCompanionScript({
      html: htmlRes.body,
      seat: 1,
      token: wolfClaim.seatToken,
      controller,
      actionLog,
    });
    const seerDom = await mountCompanionScript({
      html: htmlRes.body,
      seat: 3,
      token: seerClaim.seatToken,
      controller,
      actionLog,
    });
    const villagerDom = await mountCompanionScript({
      html: htmlRes.body,
      seat: 5,
      token: villagerClaim.seatToken,
      controller,
      actionLog,
    });

    const shieldSnapshot = (dom: ReturnType<typeof createFakeCompanionDom>) => ({
      bodyClass: dom.body.className,
      shieldClass: dom.elements.get("role-shield")?.className,
      shieldBody: dom.elements.get("role-shield-body")?.innerHTML,
      explodeClass: dom.elements.get("explode-zone")?.className,
      explodeHtml: dom.elements.get("explode-zone")?.innerHTML,
      actionCardClass: dom.elements.get("action-card")?.className,
      actionHtml: dom.elements.get("action-zone")?.innerHTML,
      intelHtml: dom.elements.get("intel-card")?.innerHTML,
    });

    // Shielded state: Wolf, Seer (with inspection notes), and Villager must be indistinguishable
    const shieldedWolf = shieldSnapshot(wolfDom);
    const shieldedSeer = shieldSnapshot(seerDom);
    const shieldedVillager = shieldSnapshot(villagerDom);
    assert.equal(shieldedWolf.explodeClass, "hidden");
    assert.equal(shieldedWolf.explodeHtml, "");
    assert.deepEqual(shieldedWolf, shieldedVillager, `${locale}: shielded wolf must match villager`);
    assert.deepEqual(shieldedSeer, shieldedVillager, `${locale}: shielded seer must match villager`);

    const expectedArmText = locale === "zh-CN" ? "狼人拍刀自爆" : "Self-Explode";
    const expectedConfirmText = locale === "zh-CN" ? "确认拍刀自爆" : "Confirm Self-Explode";
    const expectedSeerBadge = locale === "zh-CN" ? "查杀 · 狼人" : "Werewolf";

    // Seer peek reveals notes; releasing hides them again
    const seerShield = seerDom.elements.get("role-shield")!;
    seerShield.dispatchEvent("pointerdown", { pointerId: 1 });
    assert.ok(seerDom.elements.get("role-shield-body")!.innerHTML.includes(expectedSeerBadge));
    assert.equal(seerDom.elements.get("explode-zone")!.innerHTML, "");
    seerShield.dispatchEvent("pointerup", { pointerId: 1 });
    assert.deepEqual(shieldSnapshot(seerDom), shieldedVillager);

    // Wolf peek reveals explode-zone and supports arming while held
    const wolfShield = wolfDom.elements.get("role-shield")!;
    wolfShield.dispatchEvent("pointerdown", { pointerId: 1 });
    assert.equal(wolfShield.className, "shield open faction-wolf");
    assert.equal(wolfDom.elements.get("explode-zone")!.className, "explode-panel");
    assert.ok(wolfDom.elements.get("explode-zone")!.innerHTML.includes(expectedArmText));

    // Secondary touch on explode button (pointerId 2) without native click must arm self-explode
    // and suppress any follow-up synthetic click on the arm or newly rendered confirm button.
    const armBtn = wolfDom.elements.get("act-explode-arm")!;
    assert.equal(armBtn.closest("#explode-zone")?.id, "explode-zone");
    armBtn.dispatchEvent("pointerdown", { pointerId: 2 });
    armBtn.dispatchEvent("pointerup", { pointerId: 2 });
    assert.equal(wolfShield.className, "shield open faction-wolf");
    assert.ok(wolfDom.elements.get("explode-zone")!.innerHTML.includes(expectedConfirmText));
    const confirmAfterArm = wolfDom.elements.get("act-explode-confirm")!;
    armBtn.onclick?.();
    confirmAfterArm.onclick?.();
    assert.deepEqual(actionLog, [], `${locale}: follow-up synthetic click must not double-trigger explode`);

    // Every re-shield trigger immediately hides explode-zone and resets armed confirmation state
    const reShieldCases: Array<() => void> = [
      () => wolfShield.dispatchEvent("pointerup", { pointerId: 1 }),
      () => wolfShield.dispatchEvent("pointercancel", { pointerId: 1 }),
      () => wolfShield.dispatchEvent("pointerleave", { pointerId: 1 }),
      // Primary pointer dragged onto explode-zone and released MUST still re-shield!
      () => wolfDom.elements.get("act-explode-confirm")!.dispatchEvent("pointerup", { pointerId: 1 }),
      () => {
        wolfDom.documentObj.hidden = true;
        wolfDom.documentObj.dispatchEvent("visibilitychange");
        wolfDom.documentObj.hidden = false;
      },
      () => wolfDom.windowObj.dispatchEvent("blur"),
    ];
    for (const triggerHide of reShieldCases) {
      triggerHide();
      assert.deepEqual(shieldSnapshot(wolfDom), shieldedVillager, `${locale}: re-shield must hide and match villager`);
      // Re-open and confirm armed state was reset to the initial arm button
      wolfShield.dispatchEvent("pointerdown", { pointerId: 1 });
      assert.ok(wolfDom.elements.get("act-explode-arm"), `${locale}: armed state must reset after re-shield`);
      assert.equal(wolfDom.elements.get("act-explode-confirm"), undefined);
      // Secondary pointercancel or pointer leaving the button must NOT arm explode or close shield
      wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerdown", { pointerId: 2 });
      wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointercancel", { pointerId: 2 });
      wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerup", { pointerId: 2 });
      assert.equal(wolfShield.className, "shield open faction-wolf");
      assert.equal(wolfDom.elements.get("act-explode-confirm"), undefined);
      // Valid secondary pointer tap arms confirm
      wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerdown", { pointerId: 2 });
      wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerup", { pointerId: 2 });
      assert.ok(wolfDom.elements.get("act-explode-confirm"));
    }

    // Multiple shield pointers: releasing only one keeps shield open until all are released
    wolfShield.dispatchEvent("pointerdown", { pointerId: 3 });
    wolfShield.dispatchEvent("pointerup", { pointerId: 1 });
    assert.equal(wolfShield.className, "shield open faction-wolf");
    wolfShield.dispatchEvent("pointerup", { pointerId: 3 });
    assert.deepEqual(shieldSnapshot(wolfDom), shieldedVillager);

    // Re-open and confirm self-explode using real pointerdown -> pointerup (no native click)
    wolfShield.dispatchEvent("pointerdown", { pointerId: 1 });
    wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerdown", { pointerId: 2 });
    wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerup", { pointerId: 2 });
    const confirmBtn = wolfDom.elements.get("act-explode-confirm")!;
    confirmBtn.dispatchEvent("pointerdown", { pointerId: 2 });
    confirmBtn.dispatchEvent("pointerup", { pointerId: 2 });
    // Follow-up click must be deduplicated
    confirmBtn.onclick?.();
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    assert.deepEqual(actionLog, [{ action: "wolf_self_explode" }]);
    assert.equal(wolfDom.elements.get("seat-error")!.textContent, "");
    assert.equal(engine.getPhase(), "night_intro");
    assert.equal(wolfDom.elements.get("explode-zone")!.className, "hidden");
    assert.equal(wolfDom.elements.get("explode-zone")!.innerHTML, "");
  }

  // Verify 401 while peeking immediately re-shields synchronously even if /api/lobby hangs forever
  {
    const engine = new WerewolfEngine({
      locale: "zh-CN",
      initialRules: buildPresetRules("6p_joy", { surfaceMode: "lan_companion" }),
      fixedRolesBySeat: FIXED_6P_ROLES,
    });
    engine.openLobby("6p_joy");
    engine.startDealing({ fixedRolesBySeat: FIXED_6P_ROLES });
    for (let seat = 1; seat <= 6; seat += 1) {
      engine.confirmSeatDealt(seat);
    }
    engine.beginFirstNight();
    engine.advanceFromNightIntro();
    engine.submitWolfAction(null);
    engine.submitWitchAction({ save: false, poisonTargetSeat: null }, 4);
    engine.submitSeerCheck(1, 3);
    engine.finishSeerTurn(3);

    const controller = new LanCompanionController({
      engine,
      getLocale: () => engine.getLocale(),
      onClaimsChanged: () => {},
      onAuthenticatedAction: () => {},
    });
    const htmlRes = await controller.handleHttpRequest({
      method: "GET",
      path: "/",
      query: {},
      headers: {},
      bodyText: "",
      remoteAddr: "127.0.0.1",
    });
    const claimRes = await controller.handleHttpRequest({
      method: "POST",
      path: "/api/claim",
      query: {},
      headers: {},
      bodyText: JSON.stringify({ seat: 1 }),
      remoteAddr: "127.0.0.1",
    });
    const { seatToken } = JSON.parse(claimRes.body) as { seatToken: string };

    let expireState = false;
    let lobbyRequested = false;
    const wolfDom = await mountCompanionScript({
      html: htmlRes.body,
      seat: 1,
      token: seatToken,
      controller,
      actionLog: [],
      interceptFetch: (url) => {
        if (expireState && url.pathname === "/api/state") {
          return Promise.resolve({
            ok: false,
            status: 401,
            json: async () => ({ ok: false, reason: "座位凭证已失效" }),
          });
        }
        if (expireState && url.pathname === "/api/lobby") {
          lobbyRequested = true;
          return new Promise(() => {});
        }
        return undefined;
      },
    });

    const wolfShield = wolfDom.elements.get("role-shield")!;
    const shieldedBody = wolfDom.elements.get("role-shield-body")!.innerHTML;
    wolfShield.dispatchEvent("pointerdown", { pointerId: 1 });
    wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerdown", { pointerId: 2 });
    wolfDom.elements.get("act-explode-arm")!.dispatchEvent("pointerup", { pointerId: 2 });
    assert.equal(wolfShield.className, "shield open faction-wolf");
    assert.ok(wolfDom.elements.get("act-explode-confirm"));

    // Trigger refresh() returning 401 while /api/lobby stays pending
    expireState = true;
    wolfDom.documentObj.hidden = false;
    wolfDom.documentObj.dispatchEvent("visibilitychange");
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(lobbyRequested, true);
    assert.equal(wolfShield.className, "shield");
    assert.equal(wolfDom.elements.get("role-shield-body")!.innerHTML, shieldedBody);
    assert.equal(wolfDom.elements.get("explode-zone")!.className, "hidden");
    assert.equal(wolfDom.elements.get("explode-zone")!.innerHTML, "");
  }
});

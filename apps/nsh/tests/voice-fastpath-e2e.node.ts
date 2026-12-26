import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { HomeStateSnapshot } from "@super-looi/contracts";
import { HomeRuntime, type HomeVault } from "../runtime/home.js";
import {
  HOST_PLUGIN_API_VERSION,
  type AiTurnDraft,
  type FastPathDomainPack,
  type FastPathEntitySpec,
  type PluginDefinition,
  type PluginManifest,
} from "../runtime/plugins/contracts.js";
import { PluginHost } from "../runtime/plugins/host.js";
import { CascadedVoiceSession } from "../runtime/voice/cascaded/session.js";
import { VoiceCredentialStore } from "../runtime/voice/credentials.js";
import { IntentRouter } from "../runtime/voice/intent-router.js";
import { VoiceRuntime } from "../runtime/voice/runtime.js";
import type {
  CascadedAudioEvent,
  FastPathAudioEvent,
  VoiceAudioPort,
  VoiceSocket,
} from "../runtime/voice/types.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await sleep(10);
  }
}

function makeVault(initial: Record<string, string> = {}): HomeVault {
  const slots = new Map<string, string>(Object.entries(initial));
  return {
    get: (k) => slots.get(k) ?? "",
    set: (k, v) => void slots.set(k, v),
    remove: (k) => void slots.delete(k),
  };
}

function makePcm16kPacket(
  markerByte0: number,
  markerByte1: number,
  amplitude = 4000,
): { pcm: Uint8Array; timestampMs: number; sampleRate: number } {
  const pcm = new Uint8Array(640);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < 320; i++) {
    view.setInt16(i * 2, Math.round(Math.sin(i * 0.2) * amplitude), true);
  }
  pcm[0] = markerByte0 & 0xff;
  pcm[1] = markerByte1 & 0xff;
  return { pcm, timestampMs: Date.now(), sampleRate: 16_000 };
}

class MockSocket implements VoiceSocket {
  readonly writes: Array<{ frame: Record<string, unknown>; atMs: number; inFlightAtStart: number }> = [];
  private incoming: Array<string | null> = [];
  private reader?: (value: string | null) => void;
  private closed = false;
  inFlightWrites = 0;
  maxConcurrentWrites = 0;
  writeDelayMs = 0;

  read(): Promise<string | null> {
    if (this.incoming.length > 0) {
      return Promise.resolve(this.incoming.shift()!);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      this.reader = resolve;
    });
  }

  async write(value: string | Uint8Array): Promise<void> {
    const inFlightAtStart = this.inFlightWrites;
    this.inFlightWrites += 1;
    this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.inFlightWrites);
    try {
      if (this.writeDelayMs > 0) {
        await sleep(this.writeDelayMs);
      }
      const parsed =
        typeof value === "string"
          ? (JSON.parse(value) as Record<string, unknown>)
          : { binaryLength: value.byteLength };
      this.writes.push({ frame: parsed, atMs: performance.now(), inFlightAtStart });
    } finally {
      this.inFlightWrites -= 1;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.push(null);
  }

  push(value: unknown): void {
    const raw = value === null ? null : JSON.stringify(value);
    if (this.reader) {
      const resolve = this.reader;
      this.reader = undefined;
      resolve(raw);
    } else {
      this.incoming.push(raw);
    }
  }
}

interface MockAudioHarness {
  readonly port: VoiceAudioPort;
  setWakeWord(word: string): void;
  pushCapturePacket(pkt: { pcm: Uint8Array; timestampMs: number; sampleRate: number }): void;
  setRewindPackets(
    packets: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }>,
  ): void;
  pushFastpathEvent(ev: FastPathAudioEvent): void;
  pushCascadedEvent(ev: CascadedAudioEvent): void;
  readonly pushedIndexes: string[];
  readonly holdCalls: boolean[];
  readonly systemTtsCalls: Array<{ utteranceId: string; text: string; lang: string }>;
  readonly cancelledAsrUtteranceIds: string[];
  get readyCueCount(): number;
  get wakeSoftCueCount(): number;
  get wakeAckPcmCount(): number;
  get clearPlaybackCount(): number;
  get lastRewindFromSample(): number | undefined;
}

function createMockAudioHarness(options?: {
  omitSpeakSystemTts?: boolean;
  transcribeLocal?: (wavOrPcm: Uint8Array, sampleRate: number) => Promise<string>;
  awaitLocalAsr?: (utteranceId: string) => Promise<string>;
}): MockAudioHarness {
  let state = "idle";
  let captureMode = "idle";
  let wakeWord = "";
  let muted = false;
  let queuedPlaybackMs = 0;
  let readyCueCount = 0;
  let wakeSoftCueCount = 0;
  let wakeAckPcmCount = 0;
  let clearPlaybackCount = 0;
  let lastRewindFromSample: number | undefined;

  const captureQueue: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  let rewindQueue: Array<{ pcm: Uint8Array; timestampMs: number; sampleRate: number }> = [];
  const fastpathEvents: FastPathAudioEvent[] = [];
  const cascadedEvents: CascadedAudioEvent[] = [];
  const pushedIndexes: string[] = [];
  const holdCalls: boolean[] = [];
  const systemTtsCalls: Array<{ utteranceId: string; text: string; lang: string }> = [];
  const cancelledAsrUtteranceIds: string[] = [];

  const port: VoiceAudioPort = {
    requestPermission: () => "granted",
    start: () => {
      state = "running";
    },
    beginWake: () => 1,
    startWake: async () => {
      state = "running";
      captureMode = "kws";
      return true;
    },
    stop: () => {
      state = "idle";
      captureMode = "idle";
      queuedPlaybackMs = 0;
    },
    enqueue: (pcm) => {
      queuedPlaybackMs += pcm.byteLength / 48;
    },
    clearPlayback: () => {
      clearPlaybackCount += 1;
      queuedPlaybackMs = 0;
    },
    setMuted: (val) => {
      muted = val;
    },
    setCaptureMode: (mode) => {
      if (state !== "running") state = "running";
      captureMode = mode;
      muted = false;
      wakeWord = "";
    },
    playReadyCue: () => {
      readyCueCount += 1;
    },
    playWakeSoftCue: () => {
      wakeSoftCueCount += 1;
    },
    playWakeAckPcm: () => {
      wakeAckPcmCount += 1;
    },
    ...(options?.omitSpeakSystemTts
      ? {}
      : {
          speakSystemTts: (utteranceId: string, text: string, lang: string) => {
            systemTtsCalls.push({ utteranceId, text, lang });
          },
        }),
    stopSystemTts: () => {},
    pushFastpathIndex: (indexJson: string) => {
      pushedIndexes.push(indexJson);
      return { ok: true };
    },
    setFastpathHold: (enabled: boolean) => {
      holdCalls.push(enabled);
    },
    drainFastpathEvents: () => fastpathEvents.splice(0),
    takeWakeRewindPackets: (fromSample16k: number) => {
      lastRewindFromSample = fromSample16k;
      return rewindQueue.splice(0);
    },
    drainCapture: () => captureQueue.splice(0),
    drainCascadedEvents: () => cascadedEvents.splice(0),
    cancelLocalAsr: (utteranceId: string) => {
      cancelledAsrUtteranceIds.push(utteranceId);
    },
    ...(options?.transcribeLocal ? { transcribeLocal: options.transcribeLocal } : {}),
    ...(options?.awaitLocalAsr ? { awaitLocalAsr: options.awaitLocalAsr } : {}),
    status: () => {
      const detected = wakeWord;
      wakeWord = "";
      return {
        state,
        permission: "granted",
        error: "",
        queuedPlaybackMs,
        captureMode,
        wakeWord: detected,
        kwsReady: true,
        ...(muted ? {} : {}),
      };
    },
  };

  return {
    port,
    setWakeWord: (word) => {
      wakeWord = word;
    },
    pushCapturePacket: (pkt) => {
      captureQueue.push(pkt);
    },
    setRewindPackets: (packets) => {
      rewindQueue = [...packets];
    },
    pushFastpathEvent: (ev) => {
      fastpathEvents.push(ev);
    },
    pushCascadedEvent: (ev) => {
      cascadedEvents.push(ev);
    },
    pushedIndexes,
    holdCalls,
    systemTtsCalls,
    cancelledAsrUtteranceIds,
    get readyCueCount() {
      return readyCueCount;
    },
    get wakeSoftCueCount() {
      return wakeSoftCueCount;
    },
    get wakeAckPcmCount() {
      return wakeAckPcmCount;
    },
    get clearPlaybackCount() {
      return clearPlaybackCount;
    },
    get lastRewindFromSample() {
      return lastRewindFromSample;
    },
  };
}

function makeSampleHomePack(
  execLog: Array<{
    entityId: string;
    controlId?: string;
    value?: unknown;
    utterance: string;
    generation: number;
    aborted: boolean;
  }>,
): FastPathDomainPack {
  const entities: FastPathEntitySpec[] = [
    {
      entityId: "switch.miot_dev_10",
      applianceId: "direct_miot:dev_10",
      name: "大厅灯",
      aliases: ["客厅灯"],
      room: "大厅",
      roomAliases: ["大厅", "客厅"],
      domain: "switch",
      semanticCategory: "light",
      riskTier: "safe_fast",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "light.bedroom_desk_lamp",
      applianceId: "app_bedroom_desk_lamp",
      name: "台灯",
      aliases: ["卧室台灯", "台灯"],
      room: "卧室",
      roomAliases: ["卧室", "主卧"],
      domain: "light",
      semanticCategory: "light",
      riskTier: "safe_fast",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "light.living_desk_lamp",
      applianceId: "app_living_desk_lamp",
      name: "台灯（大厅）",
      aliases: ["大厅台灯", "台灯"],
      room: "大厅",
      roomAliases: ["大厅", "客厅"],
      domain: "light",
      semanticCategory: "light",
      riskTier: "safe_fast",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "switch.miot_dev_32",
      applianceId: "direct_miot:dev_32",
      name: "冰箱",
      aliases: ["天台冰箱"],
      room: "天台",
      roomAliases: ["天台", "阳台"],
      domain: "switch",
      semanticCategory: "fridge",
      riskTier: "guard_cloud",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "switch.miot_dev_29",
      applianceId: "direct_miot:dev_29",
      name: "路由插座",
      aliases: ["路由器"],
      room: "大厅",
      roomAliases: ["大厅", "客厅"],
      domain: "switch",
      semanticCategory: "router",
      riskTier: "guard_cloud",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "switch.miot_dev_17",
      applianceId: "direct_miot:dev_17",
      name: "电脑",
      aliases: ["主机"],
      room: "大厅",
      roomAliases: ["大厅", "客厅"],
      domain: "switch",
      semanticCategory: "computer",
      riskTier: "guard_cloud",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "switch.miot_dev_35",
      applianceId: "direct_miot:dev_35",
      name: "水阀",
      aliases: ["阀门"],
      room: "天台",
      roomAliases: ["天台", "阳台"],
      domain: "switch",
      semanticCategory: "valve",
      riskTier: "guard_cloud",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "开关" }],
    },
    {
      entityId: "sensor.miot_dev_38_s5_p1_status",
      applianceId: "direct_miot:dev_38",
      name: "门锁",
      aliases: ["前门门锁"],
      room: "天台",
      roomAliases: ["天台", "阳台"],
      domain: "lock",
      semanticCategory: "lock",
      riskTier: "forbidden",
      controls: [{ id: "power", kind: "toggle", tier: "L1", label: "门锁" }],
    },
  ];

  return {
    packId: "home",
    version: "1.0.0",
    domain: "home",
    entities: () => entities,
    executeFastPath: async (match) => {
      execLog.push({
        entityId: match.entityId,
        controlId: match.controlId,
        value: match.value,
        utterance: match.utterance,
        generation: match.generation,
        aborted: match.signal.aborted,
      });
      return {
        attemptedWrite: true,
        handled: true,
        spokenReply: match.value === false ? "好的，已关闭大厅灯" : "好的，已打开大厅灯",
        receipt: { status: "verified", outcome: "applied" },
      };
    },
  };
}

function makeFastpathEvent(
  overrides: Partial<FastPathAudioEvent> & Pick<FastPathAudioEvent, "kind">,
): FastPathAudioEvent {
  return {
    utteranceId: "",
    actionKind: "",
    entityId: "",
    controlId: "",
    valueJson: "",
    topKJson: "",
    confidence: 0.95,
    earlyExit: true,
    rewindFromSample16k: 0,
    generation: 1,
    reason: "",
    ...overrides,
  };
}

async function withMockLlmServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void | Promise<void>,
): Promise<string> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body =
      chunks.length > 0
        ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
        : {};
    await handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}/v1`;
}

// ---------------------------------------------------------------------------
// 1. Initial Wake FastPathHit: Zero-session.create & wakeAck.cancel("fastpath_hit")
// ---------------------------------------------------------------------------
test("E2E 1: Initial wake FastPathHit cancels WakeAck, uses zero-WS local TTS, sends 0 session.create, and returns to standby", async (t) => {
  const execLog: Array<{
    entityId: string;
    controlId?: string;
    value?: unknown;
    utterance: string;
    generation: number;
    aborted: boolean;
  }> = [];
  const router = new IntentRouter();
  router.registerCorePack(makeSampleHomePack(execLog));

  const audio = createMockAudioHarness();
  const sockets: MockSocket[] = [];
  const vault = makeVault({
    voice: JSON.stringify({
      providerId: "doubao",
      apiKey: "test-doubao-key",
      wakeEnabled: true,
      wakeAckMode: "voice",
    }),
  });

  const voice = new VoiceRuntime({
    vault,
    audio: audio.port,
    intentRouter: router,
    wakeAckObserveWindowMs: 120,
    connect: async () => {
      const sock = new MockSocket();
      sockets.push(sock);
      return sock;
    },
    onState: () => {},
  });
  t.after(() => voice.close());

  await voice.enterStandby();
  assert.equal(voice.snapshot().phase, "standby");
  assert.equal(audio.pushedIndexes.length, 1, "pushFastpathIndex should fire on init");
  // Prewarmer opens 1 naked WS with ZERO frames written (0 session.create)
  await waitFor(() => sockets.length === 1, 500, "prewarmed naked socket");
  assert.equal(sockets[0]!.writes.length, 0);

  // Trigger initial wake word -> enters wake_eval, then emit fastpath_hit
  audio.setWakeWord("Hey_LOOI");
  await sleep(30);
  assert.equal(voice.snapshot().phase, "standby", "wake_eval stays in standby prior to session promotion");
  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_hit",
      utteranceId: "utt_wake_1",
      actionKind: "toggle",
      entityId: "switch.miot_dev_10",
      controlId: "power",
      valueJson: "true",
      generation: 1,
      reason: "打开大厅灯",
    }),
  );

  await waitFor(() => execLog.length === 1 && audio.systemTtsCalls.length === 1, 1_500);
  // Wait beyond wakeAckObserveWindowMs (120ms) to prove WakeAck was cancelled by "fastpath_hit"
  await sleep(150);

  assert.equal(execLog[0]?.entityId, "switch.miot_dev_10");
  assert.equal(execLog[0]?.value, true);
  assert.equal(audio.systemTtsCalls[0]?.text, "好的，已打开大厅灯");
  assert.equal(audio.wakeSoftCueCount, 0, "WakeAckController must be cancelled via fastpath_hit");
  assert.equal(audio.wakeAckPcmCount, 0);
  assert.equal(voice.snapshot().phase, "standby");

  const sessionCreateWrites = sockets.flatMap((s) =>
    s.writes.filter((w) => w.frame.type === "session.create"),
  );
  assert.equal(sessionCreateWrites.length, 0, "Zero session.create frames allowed on FastPathHit");
  assert.equal(sockets.length, 1, "No LiveVoiceSession socket opened on FastPathHit");
  assert.equal(sockets[0]!.writes.length, 0, "No muted_broadcast or WS writes on FastPathHit");

  // Fallback when speakSystemTts is absent -> local playReadyCue(), still 0 session.create
  const audioCueFallback = createMockAudioHarness({ omitSpeakSystemTts: true });
  const cueSockets: MockSocket[] = [];
  const cueVoice = new VoiceRuntime({
    vault: makeVault({
      voice: JSON.stringify({ providerId: "doubao", apiKey: "test-doubao-key", wakeEnabled: true }),
    }),
    audio: audioCueFallback.port,
    intentRouter: router,
    connect: async () => {
      const sock = new MockSocket();
      cueSockets.push(sock);
      return sock;
    },
    onState: () => {},
  });
  t.after(() => cueVoice.close());
  await cueVoice.enterStandby();
  audioCueFallback.setWakeWord("你好露伊");
  await sleep(30);
  audioCueFallback.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_hit",
      entityId: "switch.miot_dev_10",
      controlId: "power",
      valueJson: "false",
      generation: 2,
      reason: "关闭大厅灯",
    }),
  );
  await waitFor(() => audioCueFallback.readyCueCount === 1, 1_500);
  assert.equal(cueVoice.snapshot().phase, "standby");
  assert.equal(
    cueSockets.flatMap((s) => s.writes).length,
    0,
    "Fallback local cue must also use zero WebSocket writes",
  );
});

// ---------------------------------------------------------------------------
// 2. Lossless Doubao Duplex V3 Realtime Handoff (FastPathMiss & FastPathEnrich)
// ---------------------------------------------------------------------------
test("E2E 2: FastPathMiss & FastPathEnrich claim prewarmed WS, send session.create, paced-flush rewind (<=4/tick, pending<6), and inject Enrich Top-K", async (t) => {
  // Part A: FastPathMiss lossless rewind handoff
  {
    const router = new IntentRouter();
    router.registerCorePack(makeSampleHomePack([]));
    const audio = createMockAudioHarness();
    const sockets: MockSocket[] = [];
    const errors: string[] = [];

    const voice = new VoiceRuntime({
      vault: makeVault({
        voice: JSON.stringify({
          providerId: "doubao",
          apiKey: "test-doubao-key",
          wakeEnabled: true,
          wakeAckMode: "off",
        }),
      }),
      audio: audio.port,
      intentRouter: router,
      connect: async () => {
        const sock = new MockSocket();
        sock.writeDelayMs = 1;
        sockets.push(sock);
        return sock;
      },
      onState: (s) => {
        if (s.error) errors.push(s.error);
      },
    });
    t.after(() => voice.close());

    await voice.enterStandby();
    await waitFor(() => sockets.length === 1, 500, "prewarmed socket");

    // Prepare 10 distinct 20ms rewind packets (markers 0..9)
    const expectedPackets = Array.from({ length: 10 }, (_, idx) => makePcm16kPacket(0x50 + idx, idx));
    audio.setRewindPackets(expectedPackets);
    audio.setWakeWord("Hey_LOOI");
    await sleep(30);
    audio.pushFastpathEvent(
      makeFastpathEvent({
        kind: "fastpath_miss",
        rewindFromSample16k: 1600,
        generation: 1,
        reason: "today_weather",
      }),
    );

    await waitFor(
      () => sockets[0]!.writes.some((w) => w.frame.type === "session.create"),
      1_500,
      "session.create on claimed prewarmed WS",
    );
    assert.equal(sockets.length, 1, "Must claim prewarmed naked WS rather than opening a second WS");
    assert.equal(audio.lastRewindFromSample, 1600);

    sockets[0]!.push({ type: "session.created", session: { id: "sess_miss" } });

    await waitFor(
      () =>
        sockets[0]!.writes.filter((w) => w.frame.type === "input_audio_buffer.append").length >= 10,
      2_000,
      "all 10 rewind packets flushed",
    );

    const audioAppends = sockets[0]!.writes.filter(
      (w) => w.frame.type === "input_audio_buffer.append",
    );
    // Verify lossless byte-for-byte ordering of the first 10 packets
    for (let i = 0; i < 10; i++) {
      const decoded = Buffer.from(String(audioAppends[i]!.frame.audio), "base64");
      assert.equal(decoded.byteLength, 640);
      assert.equal(decoded[0], 0x50 + i, `Rewind packet #${i} order mismatch`);
      assert.equal(decoded[1], i);
    }

    // Group writes into tick bursts (writes separated by <= 10ms belong to the same 20ms tick batch)
    const bursts: number[] = [];
    let currentBurst = 0;
    let lastAt = -1;
    for (const w of audioAppends.slice(0, 10)) {
      if (lastAt < 0 || w.atMs - lastAt > 12) {
        if (currentBurst > 0) bursts.push(currentBurst);
        currentBurst = 1;
      } else {
        currentBurst += 1;
      }
      lastAt = w.atMs;
    }
    if (currentBurst > 0) bursts.push(currentBurst);
    assert.ok(
      bursts.every((b) => b <= 4),
      `Expected <= 4 frames/tick during rewind burst, got bursts=${JSON.stringify(bursts)}`,
    );
    assert.ok(
      sockets[0]!.maxConcurrentWrites < 6,
      `Expected pendingWrites < 6 (under cap 8), got max=${sockets[0]!.maxConcurrentWrites}`,
    );
    assert.deepEqual(errors, []);
  }

  // Part B: FastPathEnrich injects Top-K AiTurnDraft.contextBlocks into session.create
  {
    const router = new IntentRouter();
    router.registerCorePack(makeSampleHomePack([]));
    const audio = createMockAudioHarness();
    const sockets: MockSocket[] = [];

    const voice = new VoiceRuntime({
      vault: makeVault({
        voice: JSON.stringify({
          providerId: "doubao",
          apiKey: "test-doubao-key",
          wakeEnabled: true,
          wakeAckMode: "off",
        }),
      }),
      audio: audio.port,
      intentRouter: router,
      connect: async () => {
        const sock = new MockSocket();
        sockets.push(sock);
        return sock;
      },
      onState: () => {},
    });
    t.after(() => voice.close());

    await voice.enterStandby();
    await waitFor(() => sockets.length === 1, 500);

    const rewind6 = Array.from({ length: 6 }, (_, idx) => makePcm16kPacket(0x70 + idx, idx));
    audio.setRewindPackets(rewind6);
    audio.setWakeWord("Hey_LOOI");
    await sleep(30);
    audio.pushFastpathEvent(
      makeFastpathEvent({
        kind: "fastpath_enrich",
        utteranceId: "utt_enrich_wake",
        rewindFromSample16k: 3200,
        generation: 1,
        reason: "ambiguous_target",
        topKJson: JSON.stringify([
          { entityId: "light.bedroom_desk_lamp", controlId: "power", score: 0.91 },
          { entityId: "light.living_desk_lamp", controlId: "power", score: 0.89 },
        ]),
      }),
    );

    await waitFor(
      () => sockets[0]!.writes.some((w) => w.frame.type === "session.create"),
      1_500,
      "session.create with enrich blocks",
    );
    assert.equal(sockets.length, 1);
    const createFrame = sockets[0]!.writes.find((w) => w.frame.type === "session.create")!.frame;
    const instructions = String((createFrame.session as { instructions?: string }).instructions ?? "");
    assert.ok(instructions.includes("[FastPath Enrich #1 (ambiguous_target)]"));
    assert.ok(instructions.includes("applianceId=app_bedroom_desk_lamp"));
    assert.ok(instructions.includes("room=卧室"));
    assert.ok(instructions.includes("[FastPath Enrich #2 (ambiguous_target)]"));
    assert.ok(instructions.includes("applianceId=app_living_desk_lamp"));
    assert.ok(instructions.includes("room=大厅"));
    // Verify AiTurnDraft compatibility shape
    const draft: AiTurnDraft = {
      channel: "voice",
      userText: "打开台灯",
      contextBlocks: router.buildNativeEnrichBlocks(
        JSON.stringify([
          { entityId: "light.bedroom_desk_lamp", controlId: "power", score: 0.91 },
        ]),
      ),
      ephemeralImages: [],
    };
    assert.equal(draft.contextBlocks.length, 1);
  }
});

// ---------------------------------------------------------------------------
// 3. Open-Session Follow-Up FastPathHold Gating
// ---------------------------------------------------------------------------
test("E2E 3: Open-session FastPathHold drops held frames on FastPathHit and paced-flushes on FastPathMiss/Enrich", async (t) => {
  const execLog: Array<{
    entityId: string;
    controlId?: string;
    value?: unknown;
    utterance: string;
    generation: number;
    aborted: boolean;
  }> = [];
  const router = new IntentRouter();
  router.registerCorePack(makeSampleHomePack(execLog));

  const audio = createMockAudioHarness();
  const sockets: MockSocket[] = [];
  const voice = new VoiceRuntime({
    vault: makeVault({
      voice: JSON.stringify({
        providerId: "doubao",
        apiKey: "test-doubao-key",
        wakeEnabled: false,
      }),
    }),
    audio: audio.port,
    intentRouter: router,
    connect: async () => {
      const sock = new MockSocket();
      sockets.push(sock);
      return sock;
    },
    onState: () => {},
  });
  t.after(() => voice.close());

  await voice.start();
  await waitFor(() => sockets.length === 1, 500);
  const sock = sockets[0]!;
  sock.push({ type: "session.created", session: { id: "sess_open" } });
  await waitFor(() => voice.snapshot().phase === "listening", 1_000);

  // Turn 1: Speech onset activates FastPathHold -> suppresses audio.append -> FastPathHit drops held frames
  sock.push({ type: "input_audio_buffer.speech_started", item_id: "item_1" });
  await waitFor(() => audio.holdCalls.includes(true), 500, "setFastpathHold(true)");
  const appendsAtHoldStart = sock.writes.filter(
    (w) => w.frame.type === "input_audio_buffer.append",
  ).length;

  audio.pushCapturePacket(makePcm16kPacket(0xaa, 1));
  audio.pushCapturePacket(makePcm16kPacket(0xaa, 2));
  await sleep(65);
  const appendsDuringHold = sock.writes.filter(
    (w) => w.frame.type === "input_audio_buffer.append",
  ).length;
  assert.equal(
    appendsDuringHold,
    appendsAtHoldStart,
    "No input_audio_buffer.append frames may be sent while FastPathHold is active",
  );

  // Emit fastpath_hit during hold
  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_hit",
      utteranceId: "utt_open_hit",
      entityId: "switch.miot_dev_10",
      controlId: "power",
      valueJson: "false",
      generation: 1,
      reason: "关闭大厅灯",
    }),
  );
  await waitFor(
    () =>
      execLog.length === 1 &&
      audio.systemTtsCalls.length === 1 &&
      audio.holdCalls.includes(false),
    1_000,
    "FastPathHit executed, spoke local TTS, and released hold",
  );
  assert.equal(execLog[0]?.value, false);
  assert.equal(audio.systemTtsCalls[0]?.text, "好的，已关闭大厅灯");

  // Let tick() run several cycles past executeOpenSessionFastpathHit -> clearCapture() must have
  // dropped the held 0xaa packets so ZERO input_audio_buffer.append frames carry 0xaa payload.
  await sleep(65);
  const leaked0xaaAppends = sock.writes.filter((w) => {
    if (w.frame.type !== "input_audio_buffer.append" || typeof w.frame.audio !== "string") {
      return false;
    }
    const pcm = Buffer.from(w.frame.audio, "base64");
    return pcm[0] === 0xaa && (pcm[1] === 1 || pcm[1] === 2);
  });
  assert.equal(
    leaked0xaaAppends.length,
    0,
    "clearCapture() must drop held 0xaa frames on FastPathHit so 0 leak to input_audio_buffer.append",
  );

  // Late transcription completion from Doubao must NOT double-execute the already-handled turn
  sock.push({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_1",
    text: "关闭大厅灯",
  });
  await sleep(50);
  assert.equal(execLog.length, 1, "fastPathTurnResolved prevents late transcription double-execution");

  // Turn 2: Follow-up speech onset -> FastPathHold(true) -> FastPathEnrich -> FastPathHold(false) + paced flush
  const holdLenBeforeTurn2 = audio.holdCalls.length;
  sock.push({ type: "input_audio_buffer.speech_started", item_id: "item_2" });
  await waitFor(() => audio.holdCalls.slice(holdLenBeforeTurn2).includes(true), 500);
  const appendsBeforeTurn2Hold = sock.writes.filter(
    (w) => w.frame.type === "input_audio_buffer.append",
  ).length;
  audio.pushCapturePacket(makePcm16kPacket(0xbb, 1));
  audio.pushCapturePacket(makePcm16kPacket(0xbb, 2));
  await sleep(60);
  assert.equal(
    sock.writes.filter((w) => w.frame.type === "input_audio_buffer.append").length,
    appendsBeforeTurn2Hold,
  );

  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_enrich",
      utteranceId: "utt_open_enrich",
      generation: 2,
      reason: "ambiguous_target",
      topKJson: JSON.stringify([
        { entityId: "light.bedroom_desk_lamp", controlId: "power", score: 0.9 },
      ]),
    }),
  );
  await waitFor(
    () =>
      audio.holdCalls.slice(holdLenBeforeTurn2).includes(false) &&
      sock.writes.some(
        (w) =>
          w.frame.type === "session.update" &&
          String((w.frame.session as { instructions?: string })?.instructions ?? "").includes(
            "app_bedroom_desk_lamp",
          ),
      ),
    1_000,
    "FastPathEnrich releases hold and updates session instructions",
  );

  // Confirm audio append resumes flushing after hold release
  await waitFor(
    () =>
      sock.writes.filter((w) => w.frame.type === "input_audio_buffer.append").length >
      appendsBeforeTurn2Hold,
    1_000,
    "audio append resumes after hold release",
  );
});

// ---------------------------------------------------------------------------
// 4. Cascaded utteranceId Deduplication (Hit cancels ASR + Enrich binds Top-K)
// ---------------------------------------------------------------------------
test("E2E 4: Cascaded utteranceId dedup cancels activeAsrController & preemptive on FastPathHit and binds Enrich prior to resolveSpeculativeUserTurn", async (t) => {
  const llmRequests: Array<{ systemPrompt: string; userText: string }> = [];
  const llmUrl = await withMockLlmServer(t, async (_req, res, body) => {
    const msgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
    const systemMsg = msgs.find((m) => m.role === "system");
    const userMsg = [...msgs].reverse().find((m) => m.role === "user");
    const sysText =
      typeof systemMsg?.content === "string"
        ? systemMsg.content
        : Array.isArray(systemMsg?.content)
          ? systemMsg.content.map((c) => String((c as { text?: string }).text ?? "")).join("")
          : "";
    const usrText =
      typeof userMsg?.content === "string"
        ? userMsg.content
        : Array.isArray(userMsg?.content)
          ? userMsg.content.map((c) => String((c as { text?: string }).text ?? "")).join("")
          : "";
    llmRequests.push({ systemPrompt: sysText, userText: usrText });

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = {
      id: "chatcmpl_fp_test",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content: "请问您要开哪个房间的台灯？" }, finish_reason: null }],
    };
    const done = {
      id: "chatcmpl_fp_test",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify(done)}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const vault = makeVault({
    model: JSON.stringify({
      version: 3,
      deviceId: "dev_test",
      conversationId: "conv_test",
      tiers: { main: { providerId: "custom", modelId: "fast-model", authType: "api_key" } },
      custom: { api: "openai-completions", baseUrl: llmUrl, modelId: "fast-model" },
      credentials: { custom: { type: "api_key", key: "sk-test-only" } },
    }),
    voice: JSON.stringify({
      providerId: "cascaded",
      cascaded: { asrMode: "local", ttsSource: "system" },
    }),
  });
  const credentials = new VoiceCredentialStore(vault);

  const execLog: Array<{
    entityId: string;
    controlId?: string;
    value?: unknown;
    utterance: string;
    generation: number;
    aborted: boolean;
  }> = [];
  const router = new IntentRouter();
  router.registerCorePack(makeSampleHomePack(execLog));

  let resolveDelayedAsr!: (text: string) => void;
  let asrCallCount = 0;
  const audio = createMockAudioHarness({
    transcribeLocal: async () => {
      asrCallCount += 1;
      if (asrCallCount === 1) {
        return new Promise<string>((resolve) => {
          resolveDelayedAsr = resolve;
        });
      }
      return "打开台灯";
    },
  });
  audio.port.start(true);
  audio.port.setCaptureMode("cascaded");

  const session = new CascadedVoiceSession({
    config: credentials.cascadedConfig,
    credentials,
    vault,
    initialLanguage: "zh-CN",
    audio: audio.port,
    intentRouter: router,
    getAudioGeneration: () => 1,
    onStatePatch: () => {},
    onSessionComplete: () => {},
    onSessionError: (msg) => {
      throw new Error(`Unexpected cascaded session error: ${msg}`);
    },
  });
  t.after(() => session.dispose("immediate", "test_cleanup"));
  await session.open();

  // Part A: fastpath_hit cancels activeAsrController & preemptive and blocks late ASR execution
  audio.pushCascadedEvent({
    kind: "streaming_partial",
    pcm: new Uint8Array(0),
    durationMs: 400,
    rms: 0.2,
    text: "打开大厅灯",
    isEndpoint: true,
    stage: "",
    reason: "",
    utteranceId: "utt_hit_1",
    charOffset: 0,
    charLength: 0,
    cancelled: false,
  });
  audio.pushCascadedEvent({
    kind: "utterance_wav",
    pcm: new Uint8Array(640),
    durationMs: 600,
    rms: 0.2,
    text: "",
    isEndpoint: true,
    stage: "",
    reason: "",
    utteranceId: "utt_hit_1",
    charOffset: 0,
    charLength: 0,
    cancelled: false,
  });

  await waitFor(() => asrCallCount === 1, 500, "ASR started for utt_hit_1");

  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_hit",
      utteranceId: "utt_hit_1",
      entityId: "switch.miot_dev_10",
      controlId: "power",
      valueJson: "true",
      generation: 1,
      reason: "打开大厅灯",
    }),
  );

  await waitFor(
    () =>
      execLog.length === 1 &&
      audio.cancelledAsrUtteranceIds.includes("utt_hit_1") &&
      audio.systemTtsCalls.length === 1,
    1_000,
    "Cascaded fastpath_hit executed and cancelled local ASR",
  );
  const llmRequestsAfterHit = llmRequests.length;

  // Now resolve the late ASR transcript -> must NOT double-execute or call LLM
  resolveDelayedAsr("打开大厅灯");
  await sleep(80);
  assert.equal(execLog.length, 1, "Late ASR transcript must never double-execute utt_hit_1");
  assert.equal(
    llmRequests.length,
    llmRequestsAfterHit,
    "Late ASR after FastPathHit must not start an LLM turn",
  );

  // Part B: fastpath_enrich binds Top-K context to utt_enrich_1 prior to resolveSpeculativeUserTurn()
  const requestsBeforePartB = llmRequests.length;
  audio.pushCascadedEvent({
    kind: "streaming_partial",
    pcm: new Uint8Array(0),
    durationMs: 400,
    rms: 0.2,
    text: "打开台灯",
    isEndpoint: true,
    stage: "",
    reason: "",
    utteranceId: "utt_enrich_1",
    charOffset: 0,
    charLength: 0,
    cancelled: false,
  });
  await sleep(25);
  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_enrich",
      utteranceId: "utt_enrich_1",
      generation: 1,
      reason: "ambiguous_target",
      topKJson: JSON.stringify([
        { entityId: "light.bedroom_desk_lamp", controlId: "power", score: 0.92 },
        { entityId: "light.living_desk_lamp", controlId: "power", score: 0.88 },
      ]),
    }),
  );
  await sleep(25);
  audio.pushCascadedEvent({
    kind: "utterance_wav",
    pcm: new Uint8Array(640),
    durationMs: 600,
    rms: 0.2,
    text: "",
    isEndpoint: true,
    stage: "",
    reason: "",
    utteranceId: "utt_enrich_1",
    charOffset: 0,
    charLength: 0,
    cancelled: false,
  });

  await waitFor(
    () =>
      llmRequests
        .slice(requestsBeforePartB)
        .some((r) => r.systemPrompt.includes("app_bedroom_desk_lamp")),
    2_000,
    "Enriched LLM turn with Top-K context",
  );
  const enrichedReq = llmRequests
    .slice(requestsBeforePartB)
    .find((r) => r.systemPrompt.includes("app_bedroom_desk_lamp"))!;
  assert.ok(enrichedReq.systemPrompt.includes("app_living_desk_lamp"));
  assert.ok(enrichedReq.systemPrompt.includes("room=卧室"));
  assert.ok(enrichedReq.systemPrompt.includes("room=大厅"));
  assert.equal(execLog.length, 1, "Ambiguous enrich turn must not auto-execute device");
});

// ---------------------------------------------------------------------------
// 5. Same-Batch EmergencyStop Priority & generation Invalidation
// ---------------------------------------------------------------------------
test("E2E 5: Same-batch [fastpath_hit(gen=1), emergency_stop(gen=2)] runs E-stop first, calls emergencyStopBody(), skips stale hit, and fails queued HomeAction.canDispatch()", async (t) => {
  // Setup mock HomeRuntime with a slow first command so a second command queues behind it
  let resolveFirstWrite!: () => void;
  const deviceWrites: Array<{ entityId: string; service: string }> = [];
  let entityState = "off";

  const home = new HomeRuntime({
    vault: makeVault(),
    registry: async () =>
      new Map([
        [
          "switch.miot_dev_10",
          {
            device_id: "dev_10",
            device_name: "大厅灯",
            room: "大厅",
            power_control: true,
            control_restricted: false,
          },
        ],
      ]),
    fetch: async (input, init) => {
      const url = String(input);
      if (url.includes("/api/services/")) {
        const parts = url.split("/");
        const service = parts.at(-1) ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as { entity_id?: string };
        deviceWrites.push({ entityId: String(body.entity_id ?? ""), service });
        if (deviceWrites.length === 1) {
          await new Promise<void>((resolve) => {
            resolveFirstWrite = resolve;
          });
        }
        entityState = service === "turn_on" ? "on" : "off";
        return Response.json([]);
      }
      if (url.endsWith("/api/states")) {
        return Response.json([
          {
            entity_id: "switch.miot_dev_10",
            state: entityState,
            attributes: { friendly_name: "大厅灯", miot_device_online: true },
            last_changed: "2026-12-19T00:00:00.000Z",
            last_updated: "2026-12-19T00:00:00.000Z",
          },
        ]);
      }
      return Response.json({
        entity_id: "switch.miot_dev_10",
        state: entityState,
        attributes: { friendly_name: "大厅灯", miot_device_online: true },
        last_changed: "2026-12-19T00:00:00.000Z",
        last_updated: "2026-12-19T00:00:00.000Z",
      });
    },
  });
  t.after(() => home.close());

  await home.configure({
    mode: "external_ha",
    haUrl: "https://ha.anonymized.invalid",
    haToken: "anon_eval_token_fixture",
  });
  const conn = await home.connect();
  assert.ok(conn.connectionId);

  const execLog: Array<{
    entityId: string;
    controlId?: string;
    value?: unknown;
    utterance: string;
    generation: number;
    aborted: boolean;
  }> = [];
  const router = new IntentRouter();
  router.registerCorePack(makeSampleHomePack(execLog));

  const audio = createMockAudioHarness();
  const sockets: MockSocket[] = [];
  const bodyStops: string[] = [];

  const voice = new VoiceRuntime({
    vault: makeVault({
      voice: JSON.stringify({
        providerId: "doubao",
        apiKey: "test-doubao-key",
        wakeEnabled: true,
        wakeAckMode: "off",
      }),
    }),
    audio: audio.port,
    intentRouter: router,
    emergencyStopBody: () => {
      bodyStops.push("user_stop");
    },
    connect: async () => {
      const sock = new MockSocket();
      sockets.push(sock);
      return sock;
    },
    onState: () => {},
  });
  t.after(() => voice.close());

  // Part A: Same-batch in wake_eval + queued HomeAction.canDispatch()
  await voice.enterStandby();
  audio.setWakeWord("Hey_LOOI");
  await sleep(30);

  // Queue a gen=1 HomeAction behind an in-flight command on switch.miot_dev_10
  const firstAction = home.control(
    { entity_id: "switch.miot_dev_10", domain: "switch", service: "turn_on", service_data: {} },
    { connectionId: conn.connectionId!, requestId: "req_first_inflight" },
  );
  await waitFor(() => deviceWrites.length === 1, 500, "first in-flight home write");

  const queuedGen1Action = home.control(
    { entity_id: "switch.miot_dev_10", domain: "switch", service: "turn_off", service_data: {} },
    {
      connectionId: conn.connectionId!,
      requestId: "req_queued_gen1",
      canDispatch: () => voice.isFastPathGenerationCurrent(1),
    },
  );

  // Deliver [fastpath_hit(gen=1), emergency_stop(gen=2)] in ONE batch!
  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_hit",
      utteranceId: "utt_stale_1",
      entityId: "switch.miot_dev_10",
      controlId: "power",
      valueJson: "true",
      generation: 1,
      reason: "打开大厅灯",
    }),
  );
  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "emergency_stop",
      utteranceId: "utt_estop_2",
      generation: 2,
      reason: "别动，停！",
    }),
  );

  await waitFor(() => bodyStops.length === 1, 1_000, "emergencyStopBody invoked");
  assert.deepEqual(bodyStops, ["user_stop"]);
  assert.equal(voice.isFastPathGenerationCurrent(1), false, "gen=1 must be invalidated");
  assert.equal(execLog.length, 0, "Stale fastpath_hit(gen=1) in same batch must NOT execute");

  // Unblock first write and verify queued gen=1 HomeAction rejects via canDispatch() without invalidating HomeRuntime
  resolveFirstWrite();
  await firstAction;
  await assert.rejects(
    queuedGen1Action,
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string; stage?: string }).code === "home_action_cancelled" &&
      (err as { stage?: string }).stage === "home.dispatch",
  );
  assert.equal(deviceWrites.length, 1, "Queued gen=1 write must not reach transport");
  assert.ok(home.connection().connectionId, "canDispatch cancellation must NOT invalidate HomeRuntime");

  // Part B: Same-batch [fastpath_hit(gen=1), emergency_stop(gen=2)] inside an open LiveVoiceSession
  await voice.start();
  await waitFor(() => sockets.length >= 1, 500);
  const openSock = sockets.at(-1)!;
  openSock.push({ type: "session.created", session: { id: "sess_estop" } });
  await waitFor(() => voice.snapshot().phase === "listening", 1_000);
  openSock.push({ type: "response.created", response_id: "resp_active" });
  openSock.push({ type: "response.output_audio.started", response_id: "resp_active" });
  openSock.push({ type: "response.output_audio.delta", response_id: "resp_active", delta: "AAAAAA==" });
  await waitFor(() => voice.snapshot().phase === "speaking", 1_000);

  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "fastpath_hit",
      utteranceId: "utt_stale_open",
      entityId: "switch.miot_dev_10",
      controlId: "power",
      valueJson: "true",
      generation: 1,
      reason: "打开大厅灯",
    }),
  );
  audio.pushFastpathEvent(
    makeFastpathEvent({
      kind: "emergency_stop",
      utteranceId: "utt_estop_open",
      generation: 3,
      reason: "停下",
    }),
  );

  await waitFor(() => bodyStops.length === 2, 1_000, "E-stop interrupts open LiveVoiceSession");
  assert.equal(execLog.length, 0, "Stale fastpath_hit in open session batch must NOT execute");
  assert.ok(
    openSock.writes.some((w) => w.frame.type === "response.cancel"),
    "Active Realtime response must be interrupted on E-stop",
  );
});

// ---------------------------------------------------------------------------
// 6. High-Risk 0.00% Execution & Dynamic Plugin Pack Hot-Update
// ---------------------------------------------------------------------------
test("E2E 6: High-risk targets never execute in handled mode (0.00%) and dynamic FastPathDomainPack hot-updates IntentRouter + VoiceAudioPort", async (t) => {
  assert.equal(HOST_PLUGIN_API_VERSION, 12);

  const execLog: Array<{
    entityId: string;
    controlId?: string;
    value?: unknown;
    utterance: string;
    generation: number;
    aborted: boolean;
  }> = [];
  const router = new IntentRouter();
  router.registerCorePack(makeSampleHomePack(execLog));

  const audio = createMockAudioHarness();
  const voice = new VoiceRuntime({
    vault: makeVault({
      voice: JSON.stringify({ providerId: "doubao", apiKey: "test-doubao-key", wakeEnabled: false }),
    }),
    audio: audio.port,
    intentRouter: router,
    connect: async () => new MockSocket(),
    onState: () => {},
  });
  t.after(() => voice.close());

  const initialPushCount = audio.pushedIndexes.length;
  assert.ok(initialPushCount >= 1);

  // Wire PluginHost + DualLoopAiBus hot-update into IntentRouter (which triggers VoiceRuntime pushFastpathIndex)
  const db = new DatabaseSync(":memory:");
  const pluginExecs: string[] = [];
  const manifest: PluginManifest = {
    id: "ocean-soundscape",
    version: "1.0.0",
    minHostApiVersion: HOST_PLUGIN_API_VERSION,
    category: "utilities",
    icon: "music",
    name: { "zh-CN": "海浪白噪音", "en-US": "Ocean Soundscape" },
    summary: { "zh-CN": "白噪音插件", "en-US": "Ambient soundscape" },
    author: { name: "Test" },
    permissions: ["ai.tools"],
    activation: "startup",
  };
  const optionalPlugin: PluginDefinition = {
    manifest,
    initialState: () => ({}),
    create: (ctx) => ({
      async start() {
        ctx.ai?.useFastPathDomainPack?.({
          packId: "ocean-pack",
          version: "1.0.0",
          domain: "media",
          entities: () => [
            {
              entityId: "media.ocean_wave",
              name: "海浪白噪音",
              aliases: ["海浪声", "白噪音"],
              domain: "media",
              riskTier: "safe_fast",
              controls: [{ id: "play", kind: "action", tier: "L1", label: "播放" }],
            },
          ],
          intents: [
            {
              intentId: "play_ocean",
              actionKind: "trigger_action",
              phrases: ["播放海浪白噪音", "播放海浪声"],
            },
          ],
          executeFastPath: async (match) => {
            pluginExecs.push(match.entityId);
            return {
              attemptedWrite: false,
              handled: true,
              spokenReply: "正在播放海浪白噪音",
            };
          },
        });
      },
    }),
  };

  const host = new PluginHost(db, [optionalPlugin]);
  t.after(async () => {
    await host.close();
    db.close();
  });
  host.ai.setBridge({
    onFastPathPacksChanged: () => {
      router.syncPluginPacks(host.fastPathDomainPacks());
    },
  });

  await host.startStartupPlugins();
  assert.ok(
    audio.pushedIndexes.length > initialPushCount,
    "Hot-registering plugin pack must trigger pushFastpathIndex() without restart",
  );
  const latestIndex = JSON.parse(audio.pushedIndexes.at(-1)!) as {
    entities: Array<{ entityId: string; packId: string }>;
  };
  assert.ok(
    latestIndex.entities.some((e) => e.entityId === "media.ocean_wave" && e.packId === "ocean-pack"),
  );

  // Hot-registered plugin executes via IntentRouter without App restart
  const pluginHit = await router.executeNativeMatch({
    utterance: "播放海浪白噪音",
    entityId: "media.ocean_wave",
    controlId: "play",
    generation: 1,
  });
  assert.equal(pluginHit.mode, "handled");
  assert.deepEqual(pluginExecs, ["media.ocean_wave"]);

  // High-risk targets MUST NEVER execute in handled mode (0.00% false execution)
  const highRiskChecks = [
    { utterance: "关闭天台冰箱", entityId: "switch.miot_dev_32", value: false },
    { utterance: "关闭路由插座", entityId: "switch.miot_dev_29", value: false },
    { utterance: "关闭电脑", entityId: "switch.miot_dev_17", value: false },
    { utterance: "关闭水阀", entityId: "switch.miot_dev_35", value: false },
    { utterance: "打开门锁", entityId: "sensor.miot_dev_38_s5_p1_status", value: true },
  ];
  for (const item of highRiskChecks) {
    const byText = await router.routeTurn({ utterance: item.utterance });
    assert.notEqual(byText.mode, "handled", `routeTurn(${item.utterance}) must NEVER be handled`);
    const byNative = await router.executeNativeMatch({
      utterance: item.utterance,
      entityId: item.entityId,
      controlId: "power",
      value: item.value,
      generation: 2,
    });
    assert.equal(byNative.mode, "enrich", `executeNativeMatch(${item.entityId}) must enrich`);
  }
  assert.equal(execLog.length, 0, "0.00% high-risk false execution");

  // Disable plugin -> hot-removes pack and pushes updated index
  const pushCountBeforeDisable = audio.pushedIndexes.length;
  await host.setEnabled("ocean-soundscape", false);
  assert.ok(audio.pushedIndexes.length > pushCountBeforeDisable);
  const afterDisableIndex = JSON.parse(audio.pushedIndexes.at(-1)!) as {
    entities: Array<{ entityId: string }>;
  };
  assert.ok(!afterDisableIndex.entities.some((e) => e.entityId === "media.ocean_wave"));
  const afterDisableRoute = await router.routeTurn({ utterance: "播放海浪白噪音" });
  assert.equal(afterDisableRoute.mode, "pass");
});

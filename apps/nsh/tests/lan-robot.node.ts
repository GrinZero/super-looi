import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay, setImmediate as flush } from "node:timers/promises";
import type {
  EffectScope,
  PluginContext,
  PluginProactiveProposal,
  PluginVoiceTool,
  PluginWebSocketOptions,
  UserTurnBailResult,
} from "../runtime/plugins/contracts.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import definition from "../plugins/lan-robot/runtime/index.js";
import type { Command, State } from "../plugins/lan-robot/contracts.js";
import {
  computeFloorplanFit,
  floorplanTapToWorld,
  floorplanWorldToCanvas,
  isFloorplan,
  onFloor,
} from "../plugins/lan-robot/floorplan.js";

const peer = "ab".repeat(32);
const client = "hub:local:mobile:mine";
const pair = { type: "pair", address: "192.168.1.3", pin: "01234567" } as const;
const floor = {
  version: 1,
  edit_rev: 5,
  map_uid: "ground",
  align_deg: 37,
  outer_polys: [
    [
      [0, 0],
      [5, 0],
      [5, 5],
      [0, 5],
    ],
  ],
  island_polys: [
    [
      [1, 1],
      [2, 1],
      [2, 2],
      [1, 2],
    ],
  ],
  rooms: [],
  seams: [],
};

class Socket {
  private queue: (string | null)[] = [];
  private resume?: (packet: string | null) => void;
  droppedDataFrames = 0;
  tlsPeerSha256 = peer;
  frames: Record<string, any>[] = [];

  push(frame: unknown) {
    const packet = frame === null ? null : JSON.stringify(frame);
    if (!this.resume) return this.queue.push(packet);
    this.resume(packet);
    this.resume = undefined;
  }

  read() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise<string | null>((resolve) => {
      this.resume = resolve;
    });
  }

  async write(text: string) {
    const frame = JSON.parse(text);
    this.frames.push(frame);
    if (frame.op === "robot.map_snapshot") {
      this.push({ type: "rpc.res", id: frame.id, ok: true, data: { floorplan: floor } });
    }
  }

  async event(topic: string, data: object) {
    this.push({ type: "evt", topic, data });
    await flush();
  }
}

async function setup(t: TestContext, options: { claimed?: boolean; cert?: string; auth?: boolean } = {}) {
  const scope = createEffectScope("lan-robot");
  const config = definition();
  const vault = new Map<string, string>();
  const connections: PluginWebSocketOptions[] = [];
  const sockets: Socket[] = [];
  let state = config.initialState({} as never);
  let voice: (turn: { channel: string; text: string }) => UserTurnBailResult | Promise<UserTurnBailResult>;
  const spoken: PluginProactiveProposal[] = [];
  let pulse: PluginVoiceTool;
  let ble: (value: { connected: boolean }) => void;
  let foreground: (active: boolean) => void;
  const runtime = config.create({
    scope,
    forkScope: scope.fork,
    secrets: vault,
    getState: () => state,
    setState: (update: (prev: State) => State) => {
      state = update(state);
    },
    body: {
      status: () => ({ connected: false }),
      subscribeStatus: (fn: typeof ble) => {
        ble = fn;
      },
    },
    onAppForegroundChange: (fn: typeof foreground) => {
      foreground = fn;
    },
    stage: { usePresentation: () => () => {}, onHostExit: () => {} },
    ai: {
      async proposeAnnouncement(options: PluginProactiveProposal) {
        spoken.push(options);
        return { spoken: true };
      },
      interceptUserTurn: (fn: typeof voice) => {
        voice = fn;
      },
      useContribution: ({ voiceTools }: { voiceTools: PluginVoiceTool[] }) => {
        pulse = voiceTools[0]!;
      },
    },
    network: {
      async connectWebSocket(url: string, tls: PluginWebSocketOptions, child: EffectScope) {
        assert.match(url, /^wss:\/\/192\.168\.1\.3:18443\/ws\/hub\/v1\?lane=(ctrl|bulk)$/);
        connections.push(tls);
        const socket = new Socket();
        sockets.push(socket);
        child.onDispose(() => {
          socket.push(null);
        });
        socket.push({
          type: "challenge",
          proto_ver: 1,
          claimed: options.claimed ?? true,
          auth_required: options.auth ?? true,
          nonce: "nonce",
        });
        socket.push({
          type: "welcome",
          scoped_client_id: client,
          cert_sha256: options.cert ?? peer,
          issued_token: "paired-token",
          snapshot: {
            active_robot_id: "one",
            robots: [{ id: "one", connected: true, state: { companion_permitted: true } }],
          },
        });
        return socket;
      },
    },
  } as unknown as PluginContext<State>);
  await runtime.start();
  t.after(async () => {
    await runtime.stop?.("disabled");
    await scope.dispose();
  });
  return {
    state: () => state,
    spoken,
    connections,
    vault,
    sockets,
    send: (cmd: Command) => runtime.handleCommand!(cmd),
    voice: (text: string, channel = "voice") => voice({ text, channel }),
    pulse: (ttl_ms: number) =>
      pulse.execute(
        { speed: 0.4, turn: 0, ttl_ms },
        {
          sessionId: "test",
          signal: new AbortController().signal,
        },
      ),
    ble: (connected: boolean) => ble({ connected }),
    background: () => foreground(false),
    move: () => runtime.handleCommand!({ type: "joystick", speed: 70, turn: 0, reset: state.reset }),
  };
}

test("claim with 8 digits, store only verified credentials and suspend in background", async (t) => {
  const hub = await setup(t, { claimed: false });
  await hub.send({ ...pair, pin: "123" });
  await hub.send({ ...pair, address: "ws://host" });
  assert.equal(hub.connections.length, 0);
  await hub.send({ ...pair, claimCode: "523197" });
  assert.equal(hub.state().status, "online", hub.state().error);
  assert.deepEqual(hub.connections[0], { tlsTofu: true });
  const hello = hub.sockets[0]!.frames[0]!;
  assert.deepEqual(hello.auth, { scheme: "claim-code-v1", code: "523197", join_pin: pair.pin });
  assert.doesNotMatch(hub.vault.get("gateway")!, /01234567|523197/);
  assert.doesNotMatch(JSON.stringify(hub.state()), /01234567|paired-token/);
  hub.background();
  await hub.send({ type: "connect" });
  assert.equal(hub.connections.length, 1);
});

test("bulk lane and subsequent control connections use pinned HMAC authentication", async (t) => {
  const hub = await setup(t);
  await hub.send({ ...pair, fingerprint: peer.toUpperCase() });
  assert.deepEqual(hub.sockets[0]!.frames[0]!.auth, { scheme: "pair-code-v1", code: pair.pin });
  await hub.send({ type: "open" });
  await flush();
  const bulk = hub.sockets[1]!.frames[0]!;
  assert.equal(bulk.lane, "bulk");
  assert.equal(
    bulk.auth.proof,
    createHmac("sha256", "paired-token")
      .update(["deepano-ws-v1", "nonce", bulk.device_id, "bulk", "1.x"].join("\n"))
      .digest("hex"),
  );
  hub.sockets[0]!.droppedDataFrames = 2;
  await hub.sockets[0]!.event("robot.state", {});
  assert.equal(hub.state().status, "offline");
  assert.match(hub.state().error, /ERR_FRAME_LOSS/);
  await hub.send({ type: "connect" });
  assert.equal(hub.sockets[2]!.frames[0]!.auth.scheme, "hmac-sha256-v1");
  assert.deepEqual(hub.connections, Array(4).fill({ tlsPinnedSha256: peer }));
});

test("fail closed on mismatched pin, inconsistent welcome or disabled authentication", async (t) => {
  const hub = await setup(t, { cert: "af".repeat(32) });
  await hub.send({ ...pair, fingerprint: "af".repeat(32) });
  assert.equal(hub.sockets[0]!.frames.length, 0);
  await hub.send(pair);
  assert.match(hub.state().error, /ERR_TLS_PIN_MISMATCH/);
  assert.equal(hub.vault.size, 0);
  const disabled = await setup(t, { auth: false });
  await disabled.send(pair);
  assert.equal(disabled.sockets[0]!.frames.length, 0);
  assert.match(disabled.state().error, /ERR_AUTH_REQUIRED/);
});

test("rotate and invert a floor plan, reject obstacles and stale targets at command dispatch", async (t) => {
  assert.ok(isFloorplan(floor));
  const fit = computeFloorplanFit(floor, 450, 220)!;
  const point = floorplanWorldToCanvas(2.3, 4.1, fit);
  assert.deepEqual(floorplanTapToWorld(floor, point.x, point.y, 450, 220), { x: 2.3, y: 4.1 });
  assert.equal(onFloor(floor, 1.5, 1.8), false);
  const hub = await setup(t);
  await hub.send(pair);
  await hub.send({ type: "open" });
  await flush();
  const command = {
    type: "goto",
    reset: hub.state().reset,
    x: 2.3,
    y: 4.1,
    mapId: "ground",
    revision: 5,
  } as const;
  await assert.rejects(hub.send({ ...command, revision: 4 }));
  await assert.rejects(hub.send({ ...command, x: -1 }));
  const pending = hub.send(command);
  await hub.move();
  const ctrl = hub.sockets[0]!;
  const nav = ctrl.frames.at(-1)!;
  assert.equal(nav.op, "robot.nav.goto");
  assert.deepEqual(nav.params, { x: 2.3, y: 4.1 });
  ctrl.push({ type: "rpc.res", id: nav.id, ok: true, data: {} });
  await pending;
  await hub.move();
  assert.equal(hub.state().driving, false);
  await ctrl.event("robot.state", { robot_id: "one", state: { active_mode: "NAVIGATING" } });
  await hub.move();
  assert.equal(hub.state().driving, false);
  await ctrl.event("robot.state", { robot_id: "one", state: { active_mode: "IDLE" } });
  await hub.move();
  assert.equal(hub.state().driving, true);
});

test("crossing the joystick center stops keepalive and permits reversal in the same gesture", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  await hub.send({ type: "open" });
  const reset = hub.state().reset;
  const move = (speed: number) => hub.send({ type: "joystick", speed, turn: 0, reset });
  await move(127);
  await move(0);
  assert.equal(hub.state().driving, false);
  assert.equal(hub.state().reset, reset);
  await delay(120);
  await move(-127);
  assert.equal(hub.state().driving, true);
  const frames = hub.sockets[0]!.frames.filter((frame) => frame.op === "robot.teleop");
  assert.deepEqual(frames.map((frame) => frame.data.u_lin), [1, 0, -1]);
});

test("stop on own preemption or rejection within 200 ms without a reverse zero or stale gesture", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  await hub.send({ type: "open" });
  const ctrl = hub.sockets[0]!;
  await hub.move();
  await ctrl.event("lease.preempted", { preempted_client_id: "other" });
  assert.equal(hub.state().driving, true);
  assert.equal(ctrl.frames.at(-1)!.ttl_ms, 250);
  for (const [topic, data] of [
    ["lease.preempted", { preempted_client_id: client }],
    ["lease.rejected", { op: "robot.teleop", code: "LEASE_HELD" }],
  ] as const) {
    await hub.move();
    const reset = hub.state().reset;
    const sent = ctrl.frames.length;
    const start = performance.now();
    await ctrl.event(topic, data);
    assert.equal(hub.state().driving, false);
    assert.ok(performance.now() - start <= 200);
    await hub.send({ type: "joystick", speed: 127, turn: 0, reset });
    await hub.send({ type: "release", reset: hub.state().reset });
    await delay(180);
    assert.equal(ctrl.frames.length, sent);
  }
});

test("voice reflex writes immediately under 20 ms and holds off motion", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  await hub.send({ type: "open" });
  await hub.move();
  const ctrl = hub.sockets[0]!;
  assert.equal(hub.voice("停止播放"), undefined);
  assert.equal(hub.voice("快停下", "task"), undefined);
  const start = performance.now();
  const result = hub.voice("快停下！");
  const elapsed = performance.now() - start;
  assert.equal(ctrl.frames.at(-1)!.op, "robot.estop");
  assert.ok(elapsed < 20);
  assert.match((await result)?.spokenReply ?? "", /尚未确认/);
  await hub.move();
  assert.equal(hub.state().driving, false);
  await assert.rejects(hub.pulse(100));
  ctrl.push({
    type: "rpc.res",
    id: ctrl.frames.at(-1)!.id,
    ok: false,
    error: { stage: "control", code: "DENIED", reason: "not authorized" },
  });
  await flush();
  assert.match(hub.state().error, /control · DENIED · not authorized/);
  assert.match(hub.spoken[0]!.rawSummary, /未获确认/);
  assert.equal(hub.spoken[0]!.followUpExpected, false);
  assert.equal(hub.spoken[0]!.urgencyHint, "critical");
  const retry = hub.voice("急停");
  assert.equal(ctrl.frames.at(-1)!.op, "robot.estop");
  assert.equal(hub.spoken[0]!.signal?.aborted, true);
  ctrl.push({ type: "rpc.res", id: ctrl.frames.at(-1)!.id, ok: true, data: {} });
  assert.match((await retry)?.spokenReply ?? "", /网关已确认/);
});

test("a late voice stop failure cannot overwrite or announce over a confirmed retry", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  const ctrl = hub.sockets[0]!;
  await hub.voice("急停");
  const first = ctrl.frames.at(-1)!;
  await hub.send({ type: "stop" });
  const retry = ctrl.frames.at(-1)!;
  assert.notEqual(retry.id, first.id);
  ctrl.push({ type: "rpc.res", id: retry.id, ok: true, data: {} });
  await flush();
  ctrl.push({ type: "rpc.res", id: first.id, ok: false, error: { code: "DENIED", reason: "rejected" } });
  await flush();
  assert.match(hub.state().notice, /网关已确认/);
  assert.equal(hub.state().error, "");
  assert.deepEqual(hub.spoken, []);
});

test("a failed manual retry after an unconfirmed voice stop warns exactly once", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  const ctrl = hub.sockets[0]!;
  await hub.voice("急停");
  const first = ctrl.frames.at(-1)!;
  await hub.send({ type: "stop" });
  const retry = ctrl.frames.at(-1)!;
  for (const request of [first, retry]) {
    ctrl.push({ type: "rpc.res", id: request.id, ok: false, error: { code: "DENIED", reason: request.id } });
    await flush();
  }
  assert.equal(hub.spoken.length, 1);
  assert.match(hub.spoken[0]!.rawSummary, /未获确认/);
  assert.equal(hub.spoken[0]!.followUpExpected, false);
  assert.ok(hub.state().error.endsWith(retry.id));
  const queued = hub.spoken[0]!.signal;
  assert.equal(queued?.aborted, false);
  await hub.send({ type: "stop" });
  ctrl.push({ type: "rpc.res", id: ctrl.frames.at(-1)!.id, ok: true, data: {} });
  await flush();
  assert.match(hub.state().notice, /网关已确认/);
  assert.equal(queued?.aborted, true);
  assert.equal(hub.spoken.length, 1);
});

test("voice stop distinguishes gateway acknowledgement from an immediate write error", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  const ctrl = hub.sockets[0]!;
  const reply = hub.voice("急停");
  ctrl.push({ type: "rpc.res", id: ctrl.frames.at(-1)!.id, ok: true, data: {} });
  assert.match((await reply)?.spokenReply ?? "", /网关已确认/);
  ctrl.write = async () => {
    throw Object.assign(new Error("socket closed"), { stage: "ws.write", code: "EPIPE" });
  };
  assert.match((await hub.voice("急停"))?.spokenReply ?? "", /未获确认/);
  assert.match(hub.state().error, /ws.write · EPIPE · socket closed/);
  assert.deepEqual(hub.spoken, []);
});

test("drive pulses have bounded TTL and yield to BLE, navigation and manual control", async (t) => {
  const hub = await setup(t);
  await hub.send(pair);
  await hub.send({ type: "open" });
  const ctrl = hub.sockets[0]!;
  await hub.pulse(900);
  await hub.pulse(0);
  await delay(120);
  assert.deepEqual(
    ctrl.frames.filter((f) => f.op === "robot.drive").map((f) => f.ttl_ms),
    [500, 100],
  );
  await hub.move();
  await assert.rejects(hub.pulse(100));
  hub.ble(true);
  assert.equal(ctrl.frames.at(-1)!.data.u_lin, 0);
  await assert.rejects(hub.pulse(100));
  hub.ble(false);
  for (const active_mode of ["FOLLOW", "NAVIGATING", "MAPPING", "ROAM"]) {
    await ctrl.event("robot.state", { robot_id: "one", state: { active_mode } });
    await hub.move();
    assert.equal(hub.state().driving, false);
    await assert.rejects(hub.pulse(100));
  }
});

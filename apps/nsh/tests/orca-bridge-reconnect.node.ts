import assert from "node:assert/strict";
import test from "node:test";
import {
  decodePairingCode,
  encodePairingCode,
  generateKeyB64,
  generatePairToken,
  importAesGcmKey,
  openFrame,
  sealFrame,
  validateWireFrame,
  type BridgeEnvelope,
  type PairAckPayload,
  type PairHelloPayload,
} from "@super-looi/orca-bridge-protocol";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import type {
  PluginContext,
  PluginManagementCapability,
  PluginStorage,
  PluginVisionCapability,
  PluginWebSocketConnection,
} from "../runtime/plugins/contracts.js";
import { OrcaBridgeConnection, type PairedMacTarget } from "../plugins/orca-bridge/runtime/connection.js";
import { parseTargetAddress } from "../plugins/orca-bridge/runtime/handshake.js";
import { orcaBridgeDefinition, type OrcaBridgePlugin } from "../plugins/orca-bridge/runtime/index.js";
import type { OrcaBridgePluginState } from "../plugins/orca-bridge/contracts.js";
import { detectAdvertisableHost, listAdvertisableHosts, startLocalWebSocketServer } from "../../../integrations/orca-plugin/src/ws-server.js";

async function connectNativeWs(url: string): Promise<PluginWebSocketConnection> {
  const ws = new WebSocket(url);
  const queue: Array<string | Uint8Array | null> = [];
  const waiters: Array<(val: string | Uint8Array | null) => void> = [];
  let closed = false;
  let closeCode: number | null = null;
  let closeReason: string | null = null;

  const push = (val: string | Uint8Array | null) => {
    const w = waiters.shift();
    if (w) w(val);
    else queue.push(val);
  };
  ws.addEventListener("message", async (evt) => {
    if (typeof evt.data === "string") push(evt.data);
    else if (evt.data instanceof Blob) push(new Uint8Array(await evt.data.arrayBuffer()));
    else if (evt.data instanceof ArrayBuffer) push(new Uint8Array(evt.data));
  });
  ws.addEventListener("close", (evt) => {
    closed = true;
    closeCode = evt.code;
    closeReason = evt.reason || null;
    while (waiters.length > 0) waiters.shift()!(null);
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error(`WebSocket connect failed: ${url}`)), { once: true });
  });

  return {
    write: async (data) => ws.send(data as string),
    read: () => (queue.length > 0 ? Promise.resolve(queue.shift()!) : closed ? Promise.resolve(null) : new Promise((r) => waiters.push(r))),
    close: async (code = 1000, reason = "normal") => {
      if (!closed) ws.close(code, reason);
    },
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
  };
}

async function createMockMacServer(
  deviceKeyB64: string,
  pairToken: string,
  initialKeyB64: string,
  options?: { macId?: string; deviceName?: string },
) {
  const macId = options?.macId ?? "mac_test_1";
  const deviceName = options?.deviceName ?? "Test Mac";
  const initialKey = await importAesGcmKey(initialKeyB64);
  const deviceKey = await importAesGcmKey(deviceKeyB64);
  let activeHandle: { close(code?: number, reason?: string): void; sendText(data: string): void } | undefined;
  let authConnections = 0;
  let inboundSeq = 0;
  let activeMobileDeviceId = "mob_test_1";
  let authErrorCode: string | null = null;
  const embodiedEvents: Array<Record<string, unknown>> = [];
  const rpcResponses: Array<Record<string, unknown>> = [];

  const server = await startLocalWebSocketServer({
    bindHost: "127.0.0.1",
    port: 0,
    onClient: (client, reg) => {
      activeHandle = client;
      reg.setHandlers({
        onMessage: (raw) => {
          void (async () => {
            const wire = validateWireFrame(JSON.parse(raw));
            if (wire.phase === "pair" && authErrorCode) {
              client.sendText(JSON.stringify({
                phase: "auth_error",
                error: { stage: "mac.pair", code: authErrorCode, reason: "Pairing code expired" },
              }));
              return;
            }
            if (wire.phase === "pair") {
              const plain = await openFrame(initialKey, wire, "m2d", "pair", pairToken);
              const hello = JSON.parse(plain) as PairHelloPayload;
              assert.equal(hello.pairToken, pairToken);
              activeMobileDeviceId = hello.mobileDeviceId;
              const ack: PairAckPayload = {
                kind: "pair_ack",
                protocolVersion: 1,
                macId,
                deviceName,
                deviceKeyB64,
                pairedAt: Date.now(),
              };
              const frame = await sealFrame(initialKey, { phase: "pair", dir: "d2m", seq: 0, contextId: pairToken }, JSON.stringify(ack));
              client.sendText(JSON.stringify(frame));
            } else if (wire.phase === "auth") {
              const plain = await openFrame(deviceKey, wire, "m2d", "auth", activeMobileDeviceId);
              const hello = JSON.parse(plain) as { kind: string; mobileDeviceId: string };
              assert.equal(hello.kind, "auth_hello");
              activeMobileDeviceId = hello.mobileDeviceId;
              authConnections++;
              inboundSeq = 0;
              if (authErrorCode) {
                client.sendText(
                  JSON.stringify({
                    phase: "auth_error",
                    error: {
                      stage: "mac.auth",
                      code: authErrorCode,
                      reason: `Simulated auth rejection: ${authErrorCode}`,
                    },
                  }),
                );
                client.close(1008, authErrorCode);
                return;
              }
              const frame = await sealFrame(
                deviceKey,
                { phase: "auth", dir: "d2m", seq: 0, contextId: hello.mobileDeviceId },
                JSON.stringify({ kind: "auth_ack", protocolVersion: 1, macId, deviceName, acceptedAt: Date.now() }),
              );
              client.sendText(JSON.stringify(frame));
            } else if (wire.phase === "session") {
              const plain = await openFrame(deviceKey, wire, "m2d", "session", activeMobileDeviceId);
              const env = JSON.parse(plain) as BridgeEnvelope;
              if (env.kind === "event" && env.event === "mobile.embodied.changed") {
                embodiedEvents.push(env.payload);
              } else if (env.kind === "response") {
                rpcResponses.push(env as unknown as Record<string, unknown>);
              } else if (env.kind === "heartbeat" && env.role === "ping") {
                const frame = await sealFrame(
                  deviceKey,
                  { phase: "session", dir: "d2m", seq: ++inboundSeq, contextId: activeMobileDeviceId },
                  JSON.stringify({ kind: "heartbeat", role: "pong", id: env.id, sentAt: Date.now() }),
                );
                client.sendText(JSON.stringify(frame));
              }
            }
          })();
        },
        onClose: () => {},
        onError: () => {},
      });
    },
  });

  return {
    server,
    dropActiveClient: () => activeHandle?.close(1006, "simulated_drop"),
    getAuthConnections: () => authConnections,
    embodiedEvents,
    rpcResponses,
    setAuthErrorCode: (code: string | null) => {
      authErrorCode = code;
    },
    sendRequest: async (id: string, method: string, params: Record<string, unknown> = {}) => {
      if (!activeHandle) throw new Error("No active client");
      const frame = await sealFrame(
        deviceKey,
        { phase: "session", dir: "d2m", seq: ++inboundSeq, contextId: activeMobileDeviceId },
        JSON.stringify({ kind: "request", id, method, params, sentAt: Date.now() }),
      );
      activeHandle.sendText(JSON.stringify(frame));
    },
    sendHeartbeatPong: async (id: string) => {
      if (!activeHandle) return;
      const frame = await sealFrame(
        deviceKey,
        { phase: "session", dir: "d2m", seq: ++inboundSeq, contextId: activeMobileDeviceId },
        JSON.stringify({ kind: "heartbeat", role: "pong", id, sentAt: Date.now() }),
      );
      activeHandle.sendText(JSON.stringify(frame));
    },
    sendRemoteUnpair: async () => {
      if (!activeHandle) return;
      const frame = await sealFrame(
        deviceKey,
        { phase: "session", dir: "d2m", seq: ++inboundSeq, contextId: activeMobileDeviceId },
        JSON.stringify({ kind: "disconnect", reason: "unpaired", sentAt: Date.now() }),
      );
      activeHandle.sendText(JSON.stringify(frame));
    },
  };
}

test("OrcaBridgeConnection auto-reconnects after initial pair drop, supports updateTarget, and exits cleanly during backoff", async (t) => {
  const pairToken = generatePairToken();
  const initialKeyB64 = generateKeyB64();
  const deviceKeyB64 = generateKeyB64();

  const serverA = await createMockMacServer(deviceKeyB64, pairToken, initialKeyB64);
  const serverB = await createMockMacServer(deviceKeyB64, pairToken, initialKeyB64);
  t.after(async () => {
    await serverA.server.close();
    await serverB.server.close();
  });

  const scope = createEffectScope("plugin:orca-bridge:reconnect-test", "orca-bridge");
  t.after(async () => {
    await scope.dispose();
  });

  const secrets = new Map<string, string>();
  let savedTarget: PairedMacTarget | undefined;
  const states: string[] = [];

  const conn = new OrcaBridgeConnection({
    scope,
    mobileDeviceId: "mob_test_1",
    mobileDeviceName: "Test Phone",
    platform: "ios",
    network: { connectWebSocket: (url) => connectNativeWs(url) },
    secrets: {
      get: (k) => secrets.get(k),
      set: (k, v) => { secrets.set(k, v); },
      delete: (k) => { secrets.delete(k); },
      keys: () => [...secrets.keys()],
    },
    loadTarget: () => savedTarget,
    saveTarget: (target) => { savedTarget = target; },
    onStateChange: (s) => { states.push(s); },
    onMacEvent: () => {},
    onInboundRequest: async () => ({}),
  });

  const code = encodePairingCode({
    v: 1,
    host: "127.0.0.1",
    port: serverA.server.port,
    pairToken,
    initialKeyB64,
    macId: "mac_test_1",
    deviceName: "Test Mac",
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(decodePairingCode(code).port, serverA.server.port);

  // 1. Initial pairing succeeds
  await conn.pairWithCode(code);
  assert.equal(conn.getConnectionState(), "connected");

  // 2. Simulate Mac dropping the initial paired socket -> mobile must enter reconnecting and auto-reconnect
  serverA.dropActiveClient();
  for (let i = 0; i < 80; i++) {
    if (serverA.getAuthConnections() >= 1 && conn.getConnectionState() === "connected") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(states.includes("reconnecting"), `Expected reconnecting state, got: ${states.join(",")}`);
  assert.equal(conn.getConnectionState(), "connected");
  assert.ok(serverA.getAuthConnections() >= 1);

  // 3. Switch target to serverB using host:port string without unpairing
  const updated = await conn.updateTarget(`127.0.0.1:${serverB.server.port}`);
  assert.equal(updated.host, "127.0.0.1");
  assert.equal(updated.port, serverB.server.port);
  for (let i = 0; i < 60; i++) {
    if (serverB.getAuthConnections() >= 1 && conn.getConnectionState() === "connected") break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(conn.getConnectionState(), "connected");
  assert.ok(serverB.getAuthConnections() >= 1);

  // 4. Close serverB so mobile enters reconnect backoff sleep, then call disconnect() -> must resolve quickly (no hang)
  await serverB.server.close();
  for (let i = 0; i < 50; i++) {
    if (conn.getConnectionState() === "reconnecting") break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const t0 = Date.now();
  await conn.disconnect();
  assert.ok(Date.now() - t0 < 1500, "disconnect() should cancel reconnect sleep promptly without hanging");
  assert.equal(conn.getConnectionState(), "disconnected");
});

test("desktop listAdvertisableHosts prefers physical LAN over Tailscale and filters proxy fake-IP / link-local", () => {
  const ifaces = {
    lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    utun1500: [{ address: "198.18.0.1", netmask: "255.255.255.252", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "198.18.0.1/30" }],
    utun4: [{ address: "100.108.15.36", netmask: "255.255.255.255", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "100.108.15.36/32" }],
    utun9: [{ address: "172.16.8.2", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "172.16.8.2/24" }],
    en5: [{ address: "169.254.10.20", netmask: "255.255.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "169.254.10.20/16" }],
    en0: [{ address: "10.11.18.197", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "10.11.18.197/24" }],
  };

  const candidates = listAdvertisableHosts("0.0.0.0", ifaces);
  assert.deepEqual(
    candidates.map((c) => `${c.address}:${c.kind}:${c.interfaceName}`),
    ["10.11.18.197:lan:en0", "100.108.15.36:tailscale:utun4", "172.16.8.2:vpn:utun9"],
  );
  assert.equal(candidates[0]?.recommended, true);
  assert.equal(detectAdvertisableHost("0.0.0.0", ifaces), "10.11.18.197");
});

test("parseTargetAddress validates IPv4/IPv6 and honors explicitPort precedence", () => {
  assert.deepEqual(parseTargetAddress("10.11.18.197", undefined, 39417), { host: "10.11.18.197", port: 39417 });
  assert.deepEqual(parseTargetAddress("10.11.18.197:40000", undefined, 39417), { host: "10.11.18.197", port: 40000 });
  assert.deepEqual(parseTargetAddress("10.11.18.197:40000", 41000, 39417), { host: "10.11.18.197", port: 41000 });
  assert.deepEqual(parseTargetAddress("[::1]:40000", undefined, 39417), { host: "[::1]", port: 40000 });
  assert.deepEqual(parseTargetAddress("[::1]:40000", 41000, 39417), { host: "[::1]", port: 41000 });
  assert.throws(() => parseTargetAddress("[foo]:39417", undefined, 39417), /ERR_INVALID_TARGET/);
  assert.throws(() => parseTargetAddress("[::1]:0x50", undefined, 39417), /ERR_INVALID_TARGET/);
  assert.throws(() => parseTargetAddress("10.11.18.197]", undefined, 39417), /ERR_INVALID_TARGET/);
});

test("updateTarget recovers promptly while connectWebSocket is stalled on a blackholed old IP", async (t) => {
  const pairToken = generatePairToken();
  const initialKeyB64 = generateKeyB64();
  const deviceKeyB64 = generateKeyB64();
  const liveServer = await createMockMacServer(deviceKeyB64, pairToken, initialKeyB64);
  t.after(async () => {
    await liveServer.server.close();
  });

  const scope = createEffectScope("plugin:orca-bridge:stalled-test", "orca-bridge");
  t.after(async () => {
    await scope.dispose();
  });

  const secrets = new Map<string, string>([["device_key", deviceKeyB64]]);
  let savedTarget: PairedMacTarget | undefined = {
    host: "100.108.15.36",
    port: 39417,
    macId: "mac_test_1",
    macName: "Test Mac",
  };
  let releaseHungConnect: (() => void) | undefined;

  const conn = new OrcaBridgeConnection({
    scope,
    mobileDeviceId: "mob_test_1",
    mobileDeviceName: "Test Phone",
    platform: "ios",
    network: {
      connectWebSocket: (url) => {
        if (url.includes("100.108.15.36")) {
          return new Promise<PluginWebSocketConnection>((_resolve, reject) => {
            releaseHungConnect = () => reject(new Error("aborted"));
          });
        }
        return connectNativeWs(url);
      },
    },
    secrets: {
      get: (k) => secrets.get(k),
      set: (k, v) => { secrets.set(k, v); },
      delete: (k) => { secrets.delete(k); },
      keys: () => [...secrets.keys()],
    },
    loadTarget: () => savedTarget,
    saveTarget: (target) => { savedTarget = target; },
    onStateChange: () => {},
    onMacEvent: () => {},
    onInboundRequest: async () => ({}),
  });
  t.after(() => releaseHungConnect?.());

  await conn.restoreIfPaired();
  assert.equal(conn.getConnectionState(), "connecting");

  const t0 = Date.now();
  await conn.updateTarget(`127.0.0.1:${liveServer.server.port}`);
  assert.ok(Date.now() - t0 < 1000, "updateTarget must not block on stalled old IP connectWebSocket");

  for (let i = 0; i < 60; i++) {
    if (conn.getConnectionState() === "connected" && liveServer.getAuthConnections() >= 1) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(conn.getConnectionState(), "connected");
  assert.equal(savedTarget?.host, "127.0.0.1");
  assert.equal(savedTarget?.port, liveServer.server.port);
});

test("OrcaBridgePlugin syncs persisted embodied state once per connect, preserves across updateTarget/reconnect, and clears on switching macId or remote unpair", async (t) => {
  const tokenA = generatePairToken();
  const initKeyA = generateKeyB64();
  const devKeyA = generateKeyB64();
  const tokenB = generatePairToken();
  const initKeyB = generateKeyB64();
  const devKeyB = generateKeyB64();

  const macA = await createMockMacServer(devKeyA, tokenA, initKeyA, { macId: "mac_A", deviceName: "Mac A" });
  const macB = await createMockMacServer(devKeyB, tokenB, initKeyB, { macId: "mac_B", deviceName: "Mac B" });
  t.after(async () => {
    await macA.server.close();
    await macB.server.close();
  });

  const data = new Map<string, unknown>();
  const secretsMap = new Map<string, string>();
  const storage: PluginStorage = {
    get: <T>(k: string) => data.get(k) as T | undefined,
    set: (k: string, v: unknown) => {
      data.set(k, structuredClone(v));
    },
    delete: (k: string) => {
      data.delete(k);
    },
    keys: () => [...data.keys()],
  };
  const vision: PluginVisionCapability = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    captureFrame: async () => {
      throw new Error("unused");
    },
    subscribeFrames: async () => {
      throw new Error("unused");
    },
  };

  const buildPlugin = () => {
    const def = orcaBridgeDefinition();
    const scope = createEffectScope("plugin:orca-bridge:persist-reconnect", "orca-bridge");
    let state: OrcaBridgePluginState = def.initialState(storage);
    let fgListener: ((active: boolean) => void) | undefined;
    const ctx: PluginContext<OrcaBridgePluginState> = {
      manifest: def.manifest,
      scope,
      forkScope: (label) => scope.fork(label),
      services: { provide: () => () => {}, get: () => undefined, has: () => false, onChange: () => () => {} } as any,
      storage,
      paths: { dataDir: "/tmp/orca", cacheDir: "/tmp/orca/c", tempDir: "/tmp/orca/t" } as any,
      enabled: () => true,
      lifecycle: () => "running",
      ensureStarted: async () => {},
      onAppForegroundChange: (l) => {
        fgListener = l;
        return () => {};
      },
      getState: () => state,
      setState: (u) => {
        state = typeof u === "function" ? u(state) : u;
      },
      getAuth: () => undefined,
      setAuth: () => {},
      getLastError: () => undefined,
      setLastExecution: () => {},
      setLastError: () => {},
      markFailed: () => {},
      publish: () => {},
      network: { connectWebSocket: (url) => connectNativeWs(url) },
      secrets: {
        get: (k) => secretsMap.get(k),
        set: (k, v) => { secretsMap.set(k, v); },
        delete: (k) => { secretsMap.delete(k); },
        keys: () => [...secretsMap.keys()],
      },
      vision,
      telemetry: { record: () => {} } as any,
    };
    const plugin = def.create(ctx) as OrcaBridgePlugin;
    return { plugin, scope, getState: () => state, emitForeground: (active: boolean) => fgListener?.(active) };
  };

  const app1 = buildPlugin();
  t.after(async () => {
    await app1.plugin.stop();
    await app1.scope.dispose();
  });
  await app1.plugin.start();

  const codeA = encodePairingCode({
    v: 1,
    host: "127.0.0.1",
    port: macA.server.port,
    pairToken: tokenA,
    initialKeyB64: initKeyA,
    macId: "mac_A",
    deviceName: "Mac A",
    expiresAt: Date.now() + 60_000,
  });
  await app1.plugin.handleCommand({ type: "pair_with_code", code: codeA });
  assert.equal(app1.getState().connectionState, "connected");
  assert.equal(app1.getState().embodiedModeActive, false);

  // Enable embodied mode and wait for state event on macA.
  await app1.plugin.handleCommand({ type: "set_embodied_mode", active: true });
  assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_A", enabled: true });

  for (let i = 0; i < 40; i++) {
    if (macA.embodiedEvents.some((e) => e.reason === "mode_enabled" && e.modeActive === true)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const eventsBeforeHeartbeat = macA.embodiedEvents.length;
  // Simulate heartbeat pong while already connected -> must NOT re-push embodied state.
  await macA.sendHeartbeatPong("hb-fake-1");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(macA.embodiedEvents.length, eventsBeforeHeartbeat);

  // Simulate temporary drop -> auto-reconnect preserves modeActive and pushes once with bridge_connected.
  macA.dropActiveClient();
  for (let i = 0; i < 80; i++) {
    if (
      macA.getAuthConnections() >= 1 &&
      app1.getState().connectionState === "connected" &&
      macA.embodiedEvents.some((e) => e.reason === "bridge_connected" && e.modeActive === true)
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(app1.getState().connectionState, "connected");
  assert.equal(app1.getState().embodiedModeActive, true);
  assert.ok(macA.embodiedEvents.some((e) => e.reason === "bridge_connected" && e.modeActive === true));

  // Pair with a DIFFERENT macId (macB) -> must clear persisted grant and send modeActive=false to macB.
  const codeB = encodePairingCode({
    v: 1,
    host: "127.0.0.1",
    port: macB.server.port,
    pairToken: tokenB,
    initialKeyB64: initKeyB,
    macId: "mac_B",
    deviceName: "Mac B",
    expiresAt: Date.now() + 60_000,
  });
  await app1.plugin.handleCommand({ type: "pair_with_code", code: codeB });
  assert.equal(app1.getState().macId, "mac_B");
  assert.equal(app1.getState().embodiedModeActive, false);
  assert.equal(data.has("embodied_mode_grant"), false);
  for (let i = 0; i < 40; i++) {
    if (macB.embodiedEvents.length > 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(macB.embodiedEvents.length >= 1);
  assert.ok(macB.embodiedEvents.every((e) => e.modeActive === false));

  // Enable on macB, then simulate remote unpair disconnect -> grant must be cleared.
  await app1.plugin.handleCommand({ type: "set_embodied_mode", active: true });
  assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_B", enabled: true });
  await macB.sendRemoteUnpair();
  for (let i = 0; i < 40; i++) {
    if (app1.getState().connectionState === "unpaired") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(app1.getState().embodiedModeActive, false);
  assert.equal(data.has("embodied_mode_grant"), false);

  await app1.plugin.stop();
  await app1.scope.dispose();
});

test("offline unpair (ERR_DEVICE_NOT_PAIRED) clears persisted grant so re-pairing same macId defaults off; delayed capture does not leak across re-pair", async (t) => {
  const tokenA = generatePairToken();
  const initKeyA = generateKeyB64();
  const devKeyA = generateKeyB64();
  const tokenB = generatePairToken();
  const initKeyB = generateKeyB64();
  const devKeyB = generateKeyB64();

  const macA = await createMockMacServer(devKeyA, tokenA, initKeyA, { macId: "mac_A", deviceName: "Mac A" });
  const macB = await createMockMacServer(devKeyB, tokenB, initKeyB, { macId: "mac_B", deviceName: "Mac B" });
  t.after(async () => {
    await macA.server.close();
    await macB.server.close();
  });

  const data = new Map<string, unknown>();
  const secretsMap = new Map<string, string>();
  const storage: PluginStorage = {
    get: <T>(k: string) => data.get(k) as T | undefined,
    set: (k: string, v: unknown) => { data.set(k, structuredClone(v)); },
    delete: (k: string) => { data.delete(k); },
    keys: () => [...data.keys()],
  };
  let resolveDelayedCapture: ((frame: {
    jpeg: Uint8Array;
    width: number;
    height: number;
    facing: "front" | "back";
    capturedAtMs: number;
    faces: [];
  }) => void) | undefined;
  const vision: PluginVisionCapability = {
    permissionStatus: () => "granted",
    requestPermission: async () => "granted",
    captureFrame: () =>
      new Promise((resolve) => {
        resolveDelayedCapture = resolve;
      }),
    subscribeFrames: async () => {
      throw new Error("unused");
    },
  };

  const def = orcaBridgeDefinition();
  const scope = createEffectScope("plugin:orca-bridge:offline-unpair", "orca-bridge");
  const revoked: string[] = [];
  t.after(async () => {
    await scope.dispose();
  });
  let state: OrcaBridgePluginState = def.initialState(storage);
  const ctx: PluginContext<OrcaBridgePluginState> = {
    management: {
      subscribeTasks: () => {},
      revokePhone: (actor: string) => { revoked.push(actor); },
    } as PluginManagementCapability,
    manifest: def.manifest,
    scope,
    forkScope: (label) => scope.fork(label),
    services: { provide: () => () => {}, get: () => undefined, has: () => false, onChange: () => () => {} } as any,
    storage,
    paths: { dataDir: "/tmp/orca", cacheDir: "/tmp/orca/c", tempDir: "/tmp/orca/t" } as any,
    enabled: () => true,
    lifecycle: () => "running",
    ensureStarted: async () => {},
    onAppForegroundChange: () => () => {},
    getState: () => state,
    setState: (u) => { state = typeof u === "function" ? u(state) : u; },
    getAuth: () => undefined,
    setAuth: () => {},
    getLastError: () => undefined,
    setLastExecution: () => {},
    setLastError: () => {},
    markFailed: () => {},
    publish: () => {},
    network: { connectWebSocket: (url) => connectNativeWs(url) },
    secrets: {
      get: (k) => secretsMap.get(k),
      set: (k, v) => { secretsMap.set(k, v); },
      delete: (k) => { secretsMap.delete(k); },
      keys: () => [...secretsMap.keys()],
    },
    vision,
    telemetry: { record: () => {} } as any,
  };
  const plugin = def.create(ctx) as OrcaBridgePlugin;
  t.after(async () => {
    await plugin.stop();
  });
  await plugin.start();

  const codeA = encodePairingCode({
    v: 1,
    host: "127.0.0.1",
    port: macA.server.port,
    pairToken: tokenA,
    initialKeyB64: initKeyA,
    macId: "mac_A",
    deviceName: "Mac A",
    expiresAt: Date.now() + 60_000,
  });
  await plugin.handleCommand({ type: "pair_with_code", code: codeA });
  await plugin.handleCommand({ type: "set_embodied_mode", active: true });
  assert.equal(state.embodiedModeActive, true);
  assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_A", enabled: true });

  // 1. Delayed capture on macA must not leak JPEG to macB after switching pairing target.
  await macA.sendRequest("cap-leak-1", "mobile.camera.capture", { facing: "front", maxDimension: 640 });
  for (let i = 0; i < 40; i++) {
    if (resolveDelayedCapture) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(resolveDelayedCapture, "capture request should have reached vision.captureFrame");

  const codeB = encodePairingCode({
    v: 1,
    host: "127.0.0.1",
    port: macB.server.port,
    pairToken: tokenB,
    initialKeyB64: initKeyB,
    macId: "mac_B",
    deviceName: "Mac B",
    expiresAt: Date.now() + 60_000,
  });
  await plugin.handleCommand({ type: "pair_with_code", code: codeB });
  assert.equal(state.macId, "mac_B");
  assert.equal(state.embodiedModeActive, false);

  resolveDelayedCapture!({
    jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x77, 0xff, 0xd9]),
    width: 640,
    height: 480,
    facing: "front",
    capturedAtMs: Date.now(),
    faces: [],
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(macA.rpcResponses.length, 0, "aborted/old-session capture must not send JPEG to macA");
  assert.equal(macB.rpcResponses.length, 0, "old-session capture must never leak to newly paired macB");

  // 2. Re-pair macA, enable embodied mode, simulate offline unpair (ERR_DEVICE_NOT_PAIRED) -> clears grant.
  await plugin.handleCommand({ type: "pair_with_code", code: codeA });
  await plugin.handleCommand({ type: "set_embodied_mode", active: true });
  assert.deepEqual(data.get("embodied_mode_grant"), { macId: "mac_A", enabled: true });

  macA.setAuthErrorCode("ERR_DEVICE_NOT_PAIRED");
  macA.dropActiveClient();
  for (let i = 0; i < 80; i++) {
    if (state.connectionState === "error") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(state.connectionState, "error");
  assert.equal(state.embodiedModeActive, false);
  assert.equal(data.has("embodied_mode_grant"), false);

  // 3. Re-pairing the SAME macId (mac_A) after offline unpair MUST default embodied mode to false.
  macA.setAuthErrorCode(null);
  await plugin.handleCommand({ type: "pair_with_code", code: codeA });
  assert.equal(state.connectionState, "connected");
  assert.equal(state.embodiedModeActive, false);
  assert.equal(data.has("embodied_mode_grant"), false);

  // A rejection for a new QR code says nothing about the existing pair.
  revoked.length = 0;
  macB.setAuthErrorCode("ERR_DECRYPT_FAILED");
  await assert.rejects(plugin.handleCommand({ type: "pair_with_code", code: codeB }), /ERR_DECRYPT_FAILED/);
  assert.deepEqual(revoked, []);
  await plugin.handleCommand({ type: "pair_with_code", code: codeA });

  // Orca paired a different phone while this one was offline.
  macA.setAuthErrorCode("ERR_DECRYPT_FAILED");
  macA.dropActiveClient();
  for (let i = 0; i < 80 && revoked.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(revoked, ["mac_A"]);
});

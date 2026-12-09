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
  type PairAckPayload,
  type PairHelloPayload,
} from "@super-looi/orca-bridge-protocol";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import type { PluginWebSocketConnection } from "../runtime/plugins/contracts.js";
import { OrcaBridgeConnection, type PairedMacTarget } from "../plugins/orca-bridge/runtime/connection.js";
import { parseTargetAddress } from "../plugins/orca-bridge/runtime/handshake.js";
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

async function createMockMacServer(deviceKeyB64: string, pairToken: string, initialKeyB64: string) {
  const initialKey = await importAesGcmKey(initialKeyB64);
  const deviceKey = await importAesGcmKey(deviceKeyB64);
  let activeHandle: { close(code?: number, reason?: string): void } | undefined;
  let authConnections = 0;

  const server = await startLocalWebSocketServer({
    bindHost: "127.0.0.1",
    port: 0,
    onClient: (client, reg) => {
      activeHandle = client;
      reg.setHandlers({
        onMessage: (raw) => {
          void (async () => {
            const wire = validateWireFrame(JSON.parse(raw));
            if (wire.phase === "pair") {
              const plain = await openFrame(initialKey, wire, "m2d", "pair", pairToken);
              const hello = JSON.parse(plain) as PairHelloPayload;
              assert.equal(hello.pairToken, pairToken);
              const ack: PairAckPayload = {
                kind: "pair_ack",
                protocolVersion: 1,
                macId: "mac_test_1",
                deviceName: "Test Mac",
                deviceKeyB64,
                pairedAt: Date.now(),
              };
              const frame = await sealFrame(initialKey, { phase: "pair", dir: "d2m", seq: 0, contextId: pairToken }, JSON.stringify(ack));
              client.sendText(JSON.stringify(frame));
            } else if (wire.phase === "auth") {
              const plain = await openFrame(deviceKey, wire, "m2d", "auth", "mob_test_1");
              const hello = JSON.parse(plain) as { kind: string; mobileDeviceId: string };
              assert.equal(hello.kind, "auth_hello");
              authConnections++;
              const frame = await sealFrame(
                deviceKey,
                { phase: "auth", dir: "d2m", seq: 0, contextId: "mob_test_1" },
                JSON.stringify({ kind: "auth_ack", protocolVersion: 1, macId: "mac_test_1", deviceName: "Test Mac", acceptedAt: Date.now() }),
              );
              client.sendText(JSON.stringify(frame));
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

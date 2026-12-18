import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from "orca/testing";
import {
  decodePairingCode,
  openFrame,
  sealFrame,
  type AuthErrorFrame,
  type BridgeResponseEnvelope,
  type EncryptedWireFrame,
  type PairAckPayload,
} from "./generated/protocol.js";
import { renderQrPngDataUrl } from "./qr.js";
import * as main from "./worker.js";
import { __getActiveWorkbenchServerInfo, __setWorkerTestHooks } from "./worker.js";
import { detectAdvertisableHost, listAdvertisableHosts } from "./ws-server.js";

let worker: TestWorker | undefined;
const openSockets: WebSocket[] = [];
const execFileAsync = promisify(execFile);
process.env.SUPER_LOOI_BRIDGE_INFO_PATH = "off";

afterEach(async () => {
  for (const ws of openSockets.splice(0)) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  __setWorkerTestHooks({});
  if (worker) {
    await worker.deactivate();
    worker = undefined;
  }
});

async function connectWs(url: string): Promise<{ ws: WebSocket; nextJson: () => Promise<unknown> }> {
  const queue: unknown[] = [];
  let waiter: ((v: unknown) => void) | undefined;
  const ws = new WebSocket(url);
  openSockets.push(ws);
  ws.addEventListener("message", (evt) => {
    const data = JSON.parse(String(evt.data));
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(data);
    } else {
      queue.push(data);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (e) => reject(new Error(`WS error: ${String(e)}`)), { once: true });
  });
  return {
    ws,
    nextJson: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift())
        : new Promise((resolve) => {
            waiter = resolve;
          }),
  };
}

test("renderQrPngDataUrl produces a valid PNG data URI", () => {
  const url = renderQrPngDataUrl("looi-orca://pair/v1/sample-payload-12345");
  assert.ok(url.startsWith("data:image/png;base64,"));
  const bytes = Buffer.from(url.slice("data:image/png;base64,".length), "base64");
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

test("worker handles WebSocket pairing, AES-GCM L1/L2 execution, policy denies, and offline_backgrounded", async () => {
  const cliCalls: string[][] = [];
  __setWorkerTestHooks({
    cliRunner: async (args) => {
      cliCalls.push([...args]);
      return { stdout: JSON.stringify({ ok: true, result: { app: { running: true } } }), stderr: "" };
    },
  });

  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
    results: {
      "workspace.list": {
        workspaces: [{ id: "ws-1", kind: "worktree", name: "feat-49", path: "/repo", branch: "feat/49", hostId: "local" }],
        truncated: false,
      },
      "workspace.open": { opened: true },
      "workspace.readContext": { workspaceId: "ws-1", branch: "feat/49", displayName: "feat-49", terminals: [] },
      "agents.list": { agents: [] },
      "notifications.show": { delivered: true },
    },
  });

  worker = await mountWorker(main, { host });
  const pairingSnap = await worker.request("bridge.startPairing", {});
  assert.equal(pairingSnap.status, "waiting");
  assert.ok(pairingSnap.pairing?.code);
  const payload = decodePairingCode(pairingSnap.pairing!.code);

  const client = await connectWs(`ws://127.0.0.1:${pairingSnap.listeningPort}`);
  const pairHello = await sealFrame(
    payload.initialKeyB64,
    { phase: "pair", dir: "m2d", seq: 0, contextId: payload.pairToken },
    JSON.stringify({
      kind: "pair_hello",
      protocolVersion: 1,
      pairToken: payload.pairToken,
      mobileDeviceId: "mob-test-1",
      mobileDeviceName: "Pixel Test",
      platform: "android",
      sentAt: Date.now(),
    }),
  );
  client.ws.send(JSON.stringify(pairHello));

  const ackWire = (await client.nextJson()) as EncryptedWireFrame;
  const ack = JSON.parse(await openFrame(payload.initialKeyB64, ackWire, "d2m", "pair", payload.pairToken)) as PairAckPayload;
  assert.equal(ack.kind, "pair_ack");
  assert.ok(ack.deviceKeyB64);

  let seq = 0;
  const sendReq = async (method: string, params: Record<string, unknown> = {}): Promise<BridgeResponseEnvelope> => {
    const id = `req-${++seq}`;
    const frame = await sealFrame(
      ack.deviceKeyB64,
      { phase: "session", dir: "m2d", seq, contextId: "mob-test-1" },
      JSON.stringify({ kind: "request", id, method, params, sentAt: Date.now() }),
    );
    client.ws.send(JSON.stringify(frame));
    const respWire = (await client.nextJson()) as EncryptedWireFrame;
    const plain = await openFrame(ack.deviceKeyB64, respWire, "d2m", "session", "mob-test-1");
    return JSON.parse(plain) as BridgeResponseEnvelope;
  };

  // L1 Host API + L1 CLI
  const wsRes = await sendReq("mac.workspace.list", { includeStatus: true });
  assert.equal(wsRes.ok, true);
  assert.equal((wsRes.result as { workspaces: unknown[] }).workspaces.length, 1);

  const cliRes = await sendReq("mac.cli.status");
  assert.equal(cliRes.ok, true);
  assert.deepEqual(cliCalls[0], ["status", "--json"]);

  // L2 allowed initially
  const openRes = await sendReq("mac.workspace.open", { workspaceId: "ws-1" });
  assert.equal(openRes.ok, true);

  // L4 forbidden method rejected with structured code
  const deniedRes = await sendReq("mac.exec", { command: "rm -rf /" });
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.error?.code, "ERR_RISK_TIER_DENIED");

  // Disable allowRemoteControl -> L2 rejected
  await host.respond("settings.get", { settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: false } });
  const l2Blocked = await sendReq("mac.workspace.open", { workspaceId: "ws-1" });
  assert.equal(l2Blocked.ok, false);
  assert.equal(l2Blocked.error?.code, "ERR_REMOTE_CONTROL_DISABLED");

  // Push host event encrypted to mobile
  await worker.emit("agent.status.changed", {
    workspaceId: "ws-1",
    paneKey: "p1",
    terminalId: "t1",
    state: "working",
    receivedAt: Date.now(),
  });
  const pushedWire = (await client.nextJson()) as EncryptedWireFrame;
  const pushedEnv = JSON.parse(await openFrame(ack.deviceKeyB64, pushedWire, "d2m", "session", "mob-test-1"));
  assert.equal(pushedEnv.kind, "event");
  assert.equal(pushedEnv.event, "mac.agent.status.changed");

  // Explicit offline_backgrounded disconnect
  const bgFrame = await sealFrame(
    ack.deviceKeyB64,
    { phase: "session", dir: "m2d", seq: ++seq, contextId: "mob-test-1" },
    JSON.stringify({ kind: "disconnect", reason: "offline_backgrounded", sentAt: Date.now() }),
  );
  client.ws.send(JSON.stringify(bgFrame));
  await new Promise((r) => setTimeout(r, 40));

  const stateAfterBg = await worker.request("bridge.state");
  assert.equal(stateAfterBg.status, "backgrounded");
  assert.equal(stateAfterBg.disconnectReason, "offline_backgrounded");
  const statusUpdates = worker.host.callsOf("statusBar.update");
  assert.ok(statusUpdates.some((c) => (c as { text?: string } | undefined)?.text === "LOOI: 后台休眠"));
  assert.deepEqual(worker.refusals, []);
  void (undefined as unknown as AuthErrorFrame);
});

test("worker workbench.open creates a browser tab once and reuses it on subsequent opens", async () => {
  const cliCalls: string[][] = [];
  let createdUrl = "";

  __setWorkerTestHooks({
    cliRunner: async (args) => {
      cliCalls.push([...args]);
      if (args[0] === "tab" && args[1] === "list") {
        const tabs = createdUrl
          ? [{ index: 0, browserPageId: "page-42", title: "Super LOOI 工作台", url: createdUrl, active: false }]
          : [];
        return { stdout: JSON.stringify({ ok: true, result: { tabs } }), stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "create") {
        const urlIdx = args.indexOf("--url");
        const authUrl = urlIdx >= 0 ? args[urlIdx + 1]! : "";
        createdUrl = new URL(authUrl).origin + "/?tab=tasks";
        return { stdout: JSON.stringify({ ok: true, result: { browserPageId: "page-42" } }), stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "switch") {
        return { stdout: JSON.stringify({ ok: true, result: { switched: true } }), stderr: "" };
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
    },
  });

  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
    results: {
      "workspace.readContext": { workspaceId: "repo-1::/repo", branch: "feat/49", displayName: "feat-49", terminals: [] },
      "workspace.list": {
        workspaces: [{ id: "repo-1::/repo", kind: "worktree", name: "feat-49", path: "/repo", branch: "feat/49", hostId: "local" }],
        truncated: false,
      },
    },
  });
  worker = await mountWorker(main, { host });

  const info = await worker.request("workbench.info");
  const activeInfo = __getActiveWorkbenchServerInfo();
  assert.ok(activeInfo);
  assert.equal(info.url, activeInfo.url);

  const firstOpen = await worker.request("workbench.open", { tab: "tasks" });
  assert.equal(firstOpen.opened, true);
  assert.equal(firstOpen.reused, false);
  assert.ok(firstOpen.authUrl.includes("/auth?token="));
  assert.ok(firstOpen.authUrl.includes("tab=tasks"));
  assert.deepEqual(cliCalls[0], ["tab", "list", "--worktree", "id:repo-1::/repo", "--json"]);
  assert.equal(cliCalls[1]?.[0], "tab");
  assert.equal(cliCalls[1]?.[1], "create");
  assert.ok(cliCalls[1]?.includes("id:repo-1::/repo"));

  const secondOpen = await worker.request("workbench.open", { tab: "workspace" });
  assert.equal(secondOpen.opened, true);
  assert.equal(secondOpen.reused, true);
  assert.deepEqual(cliCalls[2], ["tab", "list", "--worktree", "id:repo-1::/repo", "--json"]);
  assert.deepEqual(cliCalls[3], [
    "tab",
    "switch",
    "--page",
    "page-42",
    "--worktree",
    "id:repo-1::/repo",
    "--focus",
    "--json",
  ]);
});

test("worker workbench.open passes --environment for remote runtime workspaces and disambiguates same-name hosts", async () => {
  const cliCalls: string[][] = [];
  let createdUrl = "";

  __setWorkerTestHooks({
    cliRunner: async (args) => {
      cliCalls.push([...args]);
      if (args[0] === "tab" && args[1] === "list") {
        const tabs = createdUrl
          ? [{ index: 0, browserPageId: "page-remote-1", title: "Super LOOI 工作台", url: createdUrl, active: false }]
          : [];
        return { stdout: JSON.stringify({ ok: true, result: { tabs } }), stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "create") {
        const urlIdx = args.indexOf("--url");
        const authUrl = urlIdx >= 0 ? args[urlIdx + 1]! : "";
        createdUrl = new URL(authUrl).origin + "/?tab=embodied";
        return { stdout: JSON.stringify({ ok: true, result: { browserPageId: "page-remote-1" } }), stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "switch") {
        return { stdout: JSON.stringify({ ok: true, result: { switched: true } }), stderr: "" };
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
    },
  });

  // Same displayName + branch exists on local first, but exact workspaceId points to the paired remote env.
  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
    results: {
      "workspace.readContext": {
        workspaceId: "folder:remote-folder-9",
        branch: "",
        displayName: "super-looi",
        terminals: [],
      },
      "workspace.list": {
        workspaces: [
          {
            id: "folder:local-folder-1",
            kind: "folder",
            name: "super-looi",
            path: "/Users/dev/super-looi",
            branch: null,
            hostId: "local",
          },
          {
            id: "folder:remote-folder-9",
            kind: "folder",
            name: "super-looi",
            path: "/srv/super-looi",
            branch: null,
            hostId: "runtime:env-prod-42",
          },
        ],
        truncated: false,
      },
    },
  });
  worker = await mountWorker(main, { host });

  const firstOpen = await worker.request("workbench.open", { tab: "embodied" });
  assert.equal(firstOpen.opened, true);
  assert.equal(firstOpen.reused, false);
  assert.deepEqual(cliCalls[0], [
    "tab",
    "list",
    "--environment",
    "env-prod-42",
    "--worktree",
    "folder:remote-folder-9",
    "--json",
  ]);
  assert.equal(cliCalls[1]?.[0], "tab");
  assert.equal(cliCalls[1]?.[1], "create");
  assert.deepEqual(cliCalls[1]?.slice(2, 4), ["--environment", "env-prod-42"]);
  assert.ok(cliCalls[1]?.includes("folder:remote-folder-9"));

  const secondOpen = await worker.request("workbench.open", { tab: "schedules" });
  assert.equal(secondOpen.opened, true);
  assert.equal(secondOpen.reused, true);
  assert.deepEqual(cliCalls[2], [
    "tab",
    "list",
    "--environment",
    "env-prod-42",
    "--worktree",
    "folder:remote-folder-9",
    "--json",
  ]);
  assert.deepEqual(cliCalls[3], [
    "tab",
    "switch",
    "--environment",
    "env-prod-42",
    "--page",
    "page-remote-1",
    "--worktree",
    "folder:remote-folder-9",
    "--focus",
    "--json",
  ]);
});

test("worker workbench.open prefers local host on name fallback and avoids double folder: prefix in worktree ps fallback", async () => {
  const cliCalls: string[][] = [];
  __setWorkerTestHooks({
    cliRunner: async (args) => {
      cliCalls.push([...args]);
      if (args[0] === "worktree" && args[1] === "ps") {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { worktrees: [{ worktreeId: "folder:abc-123", isActive: true }] },
          }),
          stderr: "",
        };
      }
      if (args[0] === "tab" && args[1] === "list") {
        return { stdout: JSON.stringify({ ok: true, result: { tabs: [] } }), stderr: "" };
      }
      if (args[0] === "tab" && args[1] === "create") {
        return { stdout: JSON.stringify({ ok: true, result: { browserPageId: "page-1" } }), stderr: "" };
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
    },
  });

  // 1) No workspaceId: remote appears before local with identical name+branch -> local wins.
  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
    results: {
      "workspace.readContext": {
        branch: "main",
        displayName: "super-looi",
        terminals: [],
      },
      "workspace.list": {
        workspaces: [
          {
            id: "repo-r::/srv/super-looi",
            kind: "worktree",
            name: "super-looi",
            path: "/srv/super-looi",
            branch: "main",
            hostId: "runtime:env-remote",
          },
          {
            id: "repo-l::/Users/dev/super-looi",
            kind: "worktree",
            name: "super-looi",
            path: "/Users/dev/super-looi",
            branch: "main",
            hostId: "local",
          },
        ],
        truncated: false,
      },
    },
  });
  worker = await mountWorker(main, { host });

  await worker.request("workbench.open", {});
  assert.deepEqual(cliCalls[0], ["tab", "list", "--worktree", "id:repo-l::/Users/dev/super-looi", "--json"]);
  assert.equal(cliCalls[0]?.includes("--environment"), false);

  // 2) No workspace match -> worktree ps returns folder:abc-123 -> must not emit id:folder:abc-123.
  cliCalls.length = 0;
  await host.respond("workspace.readContext", null);
  await host.respond("workspace.list", { workspaces: [], truncated: false });

  await worker.request("workbench.open", {});
  assert.deepEqual(cliCalls[0], ["worktree", "ps", "--json"]);
  assert.deepEqual(cliCalls[1], ["tab", "list", "--worktree", "folder:abc-123", "--json"]);
});

test("listAdvertisableHosts prioritizes physical LAN over Tailscale and filters fake-IP/link-local", () => {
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

test("bridge.setAdvertisedHost overrides pairing host, refreshes active pairing code, and resets to auto", async () => {
  const host = mockHost({
    settings: { port: 0, bindHost: "0.0.0.0", allowRemoteControl: true, pairingTtlSeconds: 300 },
  });
  worker = await mountWorker(main, { host });

  const initial = await worker.request("bridge.startPairing", { ttlSeconds: 120 });
  assert.ok(initial.pairing);

  const manual = await worker.request("bridge.setAdvertisedHost", { host: "10.11.18.197" });
  assert.equal(manual.advertisedHost, "10.11.18.197");
  assert.equal(manual.advertisedHostMode, "manual");
  assert.ok(manual.pairing);
  assert.equal(manual.pairing.host, "10.11.18.197");
  assert.equal(decodePairingCode(manual.pairing.code).host, "10.11.18.197");

  await assert.rejects(
    () => worker!.request("bridge.setAdvertisedHost", { host: "ws://10.11.18.197:39417" }),
    /ERR_INVALID_PARAMS/,
  );

  const autoAgain = await worker.request("bridge.setAdvertisedHost", { host: null });
  assert.equal(autoAgain.advertisedHostMode, "auto");
  assert.ok(autoAgain.pairing);
  assert.equal(decodePairingCode(autoAgain.pairing.code).host, autoAgain.advertisedHost);
});

test("worker writes 0600 local discovery file and super-looi-bridge CLI forwards mobile.schedules.create", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-discovery-"));
  const discoveryPath = path.join(tmpDir, "orca-bridge.json");
  const prevDiscovery = process.env.SUPER_LOOI_BRIDGE_INFO_PATH;
  process.env.SUPER_LOOI_BRIDGE_INFO_PATH = discoveryPath;

  try {
    const host = mockHost({
      settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
    });
    worker = await mountWorker(main, { host });

    assert.equal(fs.existsSync(discoveryPath), true);
    const stat = fs.statSync(discoveryPath);
    assert.equal(stat.mode & 0o777, 0o600);

    const pairingSnap = await worker.request("bridge.startPairing", {});
    const payload = decodePairingCode(pairingSnap.pairing!.code);
    const client = await connectWs(`ws://127.0.0.1:${pairingSnap.listeningPort}`);
    const pairHello = await sealFrame(
      payload.initialKeyB64,
      { phase: "pair", dir: "m2d", seq: 0, contextId: payload.pairToken },
      JSON.stringify({
        kind: "pair_hello",
        protocolVersion: 1,
        pairToken: payload.pairToken,
        mobileDeviceId: "mob-cli-1",
        mobileDeviceName: "CLI Test Phone",
        platform: "ios",
        sentAt: Date.now(),
      }),
    );
    client.ws.send(JSON.stringify(pairHello));
    const ackWire = (await client.nextJson()) as EncryptedWireFrame;
    const ack = JSON.parse(await openFrame(payload.initialKeyB64, ackWire, "d2m", "pair", payload.pairToken)) as PairAckPayload;

    // Mock mobile device replying to mobile.schedules.create from desktop CLI
    let mobileSeq = 0;
    const inboundTask = (async () => {
      const reqWire = (await client.nextJson()) as EncryptedWireFrame;
      const reqPlain = await openFrame(ack.deviceKeyB64, reqWire, "d2m", "session", "mob-cli-1");
      const req = JSON.parse(reqPlain) as { id: string; method: string; params: Record<string, unknown> };
      assert.equal(req.method, "mobile.schedules.create");
      assert.equal(req.params.id, "agent-rule");
      assert.equal(req.params.title, "Agent Added Rule");
      assert.equal(req.params.prompt, "--check CI every 10 minutes");
      assert.equal(req.params.stopOnMatch, true);
      const respWire = await sealFrame(
        ack.deviceKeyB64,
        { phase: "session", dir: "m2d", seq: ++mobileSeq, contextId: "mob-cli-1" },
        JSON.stringify({
          kind: "response",
          id: req.id,
          ok: true,
          result: {
            merged: false,
            workspaceRuleDir: "schedules/agent-rule",
            rule: { id: "agent-rule", title: "Agent Added Rule", enabled: true, state: "active" },
          },
          sentAt: Date.now(),
        }),
      );
      client.ws.send(JSON.stringify(respWire));
    })();

    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/super-looi-bridge.mjs");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        "schedules",
        "--stop-on-match",
        "create",
        "--id",
        "agent-rule",
        "--title",
        "Agent Added Rule",
        "--prompt",
        "--check CI every 10 minutes",
        "--interval",
        "600",
      ],
      { env: { ...process.env, SUPER_LOOI_BRIDGE_INFO_PATH: discoveryPath } },
    );
    await inboundTask;
    const cliOut = JSON.parse(stdout) as { workspaceRuleDir?: string; rule?: { id: string } };
    assert.equal(cliOut.workspaceRuleDir, "schedules/agent-rule");
    assert.equal(cliOut.rule?.id, "agent-rule");

    await worker.deactivate();
    worker = undefined;
    assert.equal(fs.existsSync(discoveryPath), false);
  } finally {
    process.env.SUPER_LOOI_BRIDGE_INFO_PATH = prevDiscovery;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("worker forwards WebRTC signaling RPCs and mobile.webrtc.ice / mobile.webrtc.state SSE events", async () => {
  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
  });
  worker = await mountWorker(main, { host });

  const pairingSnap = await worker.request("bridge.startPairing", {});
  const payload = decodePairingCode(pairingSnap.pairing!.code);
  const client = await connectWs(`ws://127.0.0.1:${pairingSnap.listeningPort}`);
  const pairHello = await sealFrame(
    payload.initialKeyB64,
    { phase: "pair", dir: "m2d", seq: 0, contextId: payload.pairToken },
    JSON.stringify({
      kind: "pair_hello",
      protocolVersion: 1,
      pairToken: payload.pairToken,
      mobileDeviceId: "mob-rtc-1",
      mobileDeviceName: "RTC iPhone",
      platform: "ios",
      sentAt: Date.now(),
    }),
  );
  client.ws.send(JSON.stringify(pairHello));
  const ackWire = (await client.nextJson()) as EncryptedWireFrame;
  const ack = JSON.parse(await openFrame(payload.initialKeyB64, ackWire, "d2m", "pair", payload.pairToken)) as PairAckPayload;

  // Authenticate to workbench web server and verify /api/camera/stream is 404.
  const wbInfo = await worker.request("workbench.info");
  const authRes = await fetch(wbInfo.authUrl, { redirect: "manual" });
  assert.equal(authRes.status, 302);
  const cookie = (authRes.headers.get("set-cookie") ?? "").split(";")[0]!;
  assert.equal((await fetch(`${wbInfo.url}/api/camera/stream`, { headers: { Cookie: cookie } })).status, 404);

  // Connect SSE stream to verify mobile.webrtc.ice and mobile.webrtc.state forwarding.
  const sseAc = new AbortController();
  const sseRes = await fetch(`${wbInfo.url}/api/events`, {
    headers: { Cookie: cookie },
    signal: sseAc.signal,
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = "";
  const firstSse = await sseReader.read();
  sseBuffer += decoder.decode(firstSse.value, { stream: true });

  let mobileSeq = 0;
  const receivedRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const replyNextMobileReq = async (result: unknown) => {
    const reqWire = (await client.nextJson()) as EncryptedWireFrame;
    const reqPlain = await openFrame(ack.deviceKeyB64, reqWire, "d2m", "session", "mob-rtc-1");
    const req = JSON.parse(reqPlain) as { id: string; method: string; params: Record<string, unknown> };
    receivedRequests.push({ method: req.method, params: req.params });
    const respWire = await sealFrame(
      ack.deviceKeyB64,
      { phase: "session", dir: "m2d", seq: ++mobileSeq, contextId: "mob-rtc-1" },
      JSON.stringify({ kind: "response", id: req.id, ok: true, result, sentAt: Date.now() }),
    );
    client.ws.send(JSON.stringify(respWire));
  };

  // 1. mobile.webrtc.offer
  const offerPromise = worker.request("mobile.webrtc.offer", {
    sessionId: "wb-sess-1",
    sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n",
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
  });
  await replyNextMobileReq({
    sessionId: "wb-sess-1",
    sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
    candidates: [],
    facing: "front",
    maxDimension: 1280,
    maxFps: 30,
    audioReceive: true,
    audioSend: true,
    videoCodec: "video/H264",
    audioCodec: "audio/opus",
  });
  const answer = await offerPromise;
  assert.equal(answer.sessionId, "wb-sess-1");
  assert.equal(answer.videoCodec, "video/H264");

  // 2. mobile.webrtc.ice
  const icePromise = worker.request("mobile.webrtc.ice", {
    sessionId: "wb-sess-1",
    candidate: "candidate:1 1 UDP 2122252543 192.168.1.5 54321 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  });
  await replyNextMobileReq({ accepted: true });
  assert.equal((await icePromise).accepted, true);

  // 3. mobile.webrtc.reconfigure
  const reconfigPromise = worker.request("mobile.webrtc.reconfigure", {
    sessionId: "wb-sess-1",
    facing: "back",
    maxDimension: 640,
    maxFps: 60,
  });
  await replyNextMobileReq({
    active: true,
    sessionId: "wb-sess-1",
    state: "connected",
    facing: "back",
    maxDimension: 640,
    maxFps: 60,
    audioReceive: true,
    audioSend: true,
    videoCodec: "video/H264",
    audioCodec: "audio/opus",
    dataChannelOpen: true,
    videoFramesSent: 10,
    audioFramesSent: 10,
    audioFramesReceived: 0,
    updatedAtMs: Date.now(),
  });
  assert.equal((await reconfigPromise).facing, "back");

  // 4. mobile.webrtc.close
  const closePromise = worker.request("mobile.webrtc.close", { sessionId: "wb-sess-1", reason: "done" });
  await replyNextMobileReq({
    active: false,
    sessionId: null,
    state: "closed",
    facing: "back",
    maxDimension: 640,
    maxFps: 60,
    audioReceive: false,
    audioSend: false,
    videoCodec: null,
    audioCodec: null,
    dataChannelOpen: false,
    videoFramesSent: 10,
    audioFramesSent: 10,
    audioFramesReceived: 0,
    updatedAtMs: Date.now(),
  });
  assert.equal((await closePromise).state, "closed");

  assert.deepEqual(
    receivedRequests.map((r) => r.method),
    ["mobile.webrtc.offer", "mobile.webrtc.ice", "mobile.webrtc.reconfigure", "mobile.webrtc.close"],
  );

  // 5. Mobile -> Desktop WebRTC events forwarded to Workbench SSE.
  const iceEventWire = await sealFrame(
    ack.deviceKeyB64,
    { phase: "session", dir: "m2d", seq: ++mobileSeq, contextId: "mob-rtc-1" },
    JSON.stringify({
      kind: "event",
      event: "mobile.webrtc.ice",
      payload: { sessionId: "wb-sess-1", candidate: "candidate:2 1 UDP 1 10.0.0.2 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
      sentAt: Date.now(),
    }),
  );
  client.ws.send(JSON.stringify(iceEventWire));

  const stateEventWire = await sealFrame(
    ack.deviceKeyB64,
    { phase: "session", dir: "m2d", seq: ++mobileSeq, contextId: "mob-rtc-1" },
    JSON.stringify({
      kind: "event",
      event: "mobile.webrtc.state",
      payload: { sessionId: "wb-sess-1", state: "connected", dataChannelOpen: true, updatedAtMs: 999 },
      sentAt: Date.now(),
    }),
  );
  client.ws.send(JSON.stringify(stateEventWire));

  while (!sseBuffer.includes("event: mobile.webrtc.state")) {
    const next = await sseReader.read();
    if (next.done) break;
    sseBuffer += decoder.decode(next.value, { stream: true });
  }
  assert.ok(sseBuffer.includes("event: mobile.webrtc.ice"));
  assert.ok(sseBuffer.includes("candidate:2 1 UDP 1 10.0.0.2 5000 typ host"));
  assert.ok(sseBuffer.includes("event: mobile.webrtc.state"));
  assert.ok(sseBuffer.includes('"dataChannelOpen":true'));

  sseAc.abort();
  await sseReader.cancel().catch(() => {});
});

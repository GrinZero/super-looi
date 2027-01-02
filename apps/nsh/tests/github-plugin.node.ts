import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  NativeLanHttpRequest,
  NativeLanRoomInfo,
  NativeLanRoomPort,
  PluginBackgroundTaskOptions,
  PluginSpeakOptions,
} from "../runtime/plugins/contracts.js";
import { LanRoomBroker, createLanRoomCapability } from "../runtime/lan-room.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { Vault } from "../runtime/vault.js";
import type { GitHubPluginCommand, GitHubPluginState } from "../plugins/github/contracts.js";
import { GITHUB_CONNECTOR_SERVICE_ID, GITHUB_PLUGIN_ID } from "../plugins/github/manifest.js";
import type { GitHubCliAccount, GitHubCliSyncResult } from "../plugins/github/runtime/guest-cli.js";
import { githubDefinition } from "../plugins/github/runtime/index.js";
import {
  clearGitHubToken,
  createGitHubPrStatusTool,
  GITHUB_VAULT_SLOT,
  readGitHubToken,
  saveGitHubToken,
} from "../runtime/tools/github-pr-status.js";

function createMemoryVault(): Vault {
  const store = new Map<string, string>();
  return {
    get: (key) => store.get(key) ?? null,
    set: (key, value) => {
      store.set(key, value);
    },
    remove: (key) => {
      store.delete(key);
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

class MockLanRoomPort implements NativeLanRoomPort {
  readonly rooms = new Map<
    string,
    {
      info: NativeLanRoomInfo;
      pending: NativeLanHttpRequest[];
      waiters: Array<{ resolve: (r: NativeLanHttpRequest) => void; reject: (e: Error) => void }>;
      responders: Map<string, (res: { status: number; json: any; text: string }) => void>;
    }
  >();

  async openRoom(roomId: string, preferredPort?: number): Promise<NativeLanRoomInfo> {
    const port = preferredPort ?? 18766;
    const info: NativeLanRoomInfo = {
      roomId,
      port,
      lanIpv4: "192.168.1.88",
      baseUrl: `http://192.168.1.88:${port}`,
    };
    this.rooms.set(roomId, { info, pending: [], waiters: [], responders: new Map() });
    return info;
  }

  async nextRequest(roomId: string): Promise<NativeLanHttpRequest> {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error("[stage=lan.next code=ERR_LAN_ROOM_CLOSED] Room closed");
    if (room.pending.length > 0) return room.pending.shift()!;
    return await new Promise((resolve, reject) => {
      room.waiters.push({ resolve, reject });
    });
  }

  respondRequest(
    roomId: string,
    requestId: string,
    status: number,
    _contentType: string,
    _cacheControl: string,
    body: string,
  ): void {
    const room = this.rooms.get(roomId);
    const responder = room?.responders.get(requestId);
    if (responder) {
      room!.responders.delete(requestId);
      let json: any;
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
      responder({ status, json, text: body });
    }
  }

  notifyRevision(): void {}

  refreshAddresses(roomId: string): NativeLanRoomInfo {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error("[stage=lan.refresh code=ERR_LAN_ROOM_MISSING] Missing");
    return room.info;
  }

  closeRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.rooms.delete(roomId);
    for (const w of room.waiters) {
      w.reject(new Error("[stage=lan.close code=ERR_LAN_ROOM_CLOSED] Closed"));
    }
    room.waiters.length = 0;
  }

  setForeground(): void {}

  stopAll(): void {
    for (const id of Array.from(this.rooms.keys())) this.closeRoom(id);
  }

  async sendHttp(input: {
    method: "GET" | "POST";
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  }): Promise<{ status: number; json: any; text: string }> {
    const [firstRoom] = this.rooms.values();
    assert.ok(firstRoom, "Expected active GitHub LAN room listener");
    const requestId = `req_${Math.random().toString(36).slice(2, 10)}`;
    const req: NativeLanHttpRequest = {
      requestId,
      method: input.method,
      path: input.path,
      queryJson: "{}",
      headersJson: JSON.stringify(input.headers ?? {}),
      bodyText:
        input.body === undefined
          ? ""
          : typeof input.body === "string"
            ? input.body
            : JSON.stringify(input.body),
      remoteAddr: "192.168.1.50:54321",
    };
    return await new Promise((resolve) => {
      firstRoom.responders.set(requestId, resolve);
      const waiter = firstRoom.waiters.shift();
      if (waiter) waiter.resolve(req);
      else firstRoom.pending.push(req);
    });
  }
}

test("GitHubPlugin handles PAT, Device Flow OAuth, HMAC webhooks, voice tool, and stop lifecycle", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-github-test-"));
  const dataDir = path.join(tempRoot, "plugin-data");
  const cacheDir = path.join(tempRoot, "plugin-cache");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const cliCalls: Array<{ op: "enable" | "disable" | "clear"; account?: GitHubCliAccount }> = [];
  const bgTasks: Array<{ pluginId: string; prompt: string; options?: PluginBackgroundTaskOptions }> = [];
  const spoken: PluginSpeakOptions[] = [];
  let nextBlocked: Array<{ toolName?: string; operation?: string }> | undefined;
  let holdBgGate: { promise: Promise<void>; release: () => void } | undefined;
  let oauthPollStep = 0;
  let failUserAuth = false;

  const syncCliMock = async (
    op: "enable" | "disable" | "clear",
    account?: GitHubCliAccount,
  ): Promise<GitHubCliSyncResult> => {
    cliCalls.push({ op, account });
    return { version: "2.106.1" };
  };

  const mockFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/login/device/code")) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_1",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/login/oauth/access_token")) {
      oauthPollStep += 1;
      if (oauthPollStep === 1) {
        return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
      }
      if (oauthPollStep === 2) {
        return new Response(JSON.stringify({ error: "slow_down", interval: 6 }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: "gho_oauth_token_456", scope: "repo" }), {
        status: 200,
      });
    }
    assert.equal(url, "https://github.corp.local/api/v3/user");
    if (failUserAuth) {
      return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.Authorization === "Bearer ghp_pat_valid_123") {
      return new Response(JSON.stringify({ id: 77, login: "looi-bot", name: "LOOI Bot" }), { status: 200 });
    }
    if (headers.Authorization === "Bearer gho_oauth_token_456") {
      return new Response(JSON.stringify({ id: 88, login: "oauth-user", name: "OAuth User" }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
  }) as typeof fetch;

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const vault = createMemoryVault();
  const nativeLan = new MockLanRoomPort();
  const lanBroker = new LanRoomBroker();
  lanBroker.attachNativePort(nativeLan);
  t.after(() => lanBroker.close());

  let consumerService: { getWebhookUrl(): string | undefined; isCliReady(): boolean } | undefined;
  let nowMs = 1_765_000_000_000;
  const createTestHost = () =>
    new PluginHost(
      db,
      [
        githubDefinition({
          syncCli: syncCliMock,
          fetcher: mockFetcher,
          now: () => nowMs,
          pollWait: async (_ms, signal) => {
            if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
          },
        }),
        {
          manifest: {
            id: "github-consumer-test",
            version: "1.0.0",
            minHostApiVersion: 4,
            category: "utilities",
            icon: "wrench",
            name: { "zh-CN": "消费测试", "en-US": "Consumer" },
            summary: { "zh-CN": "测试", "en-US": "Test" },
            author: { name: "Test" },
            permissions: [],
            dependencies: [{ service: GITHUB_CONNECTOR_SERVICE_ID, versionRange: "^1.0.0" }],
          },
          initialState: () => ({}),
          create: (ctx) => ({
            async start() {
              consumerService = ctx.services.get(GITHUB_CONNECTOR_SERVICE_ID);
            },
          }),
        },
      ],
      {
        vault,
        resolvePluginPaths: () => ({ dataDir, cacheDir }),
        createLanCapability: (manifest, scope) => createLanRoomCapability(manifest, scope, lanBroker),
        aiBridge: {
          isQuietHoursNow: () => false,
          speak: async (opts) => {
            spoken.push(opts);
            return { completed: true };
          },
          runBackgroundTask: async ({ pluginId, prompt, options }) => {
            bgTasks.push({ pluginId, prompt, options });
            if (holdBgGate) await holdBgGate.promise;
            if (options?.signal?.aborted) {
              throw Object.assign(new Error("aborted by stop"), { code: "ERR_PLUGIN_TASK_ABORTED" });
            }
            const blocked = nextBlocked;
            nextBlocked = undefined;
            return {
              taskId: `task_${bgTasks.length}`,
              sessionId: options?.sessionId ?? "s",
              answer: "Reviewed LGTM",
              ...(blocked ? { blockedApprovals: blocked } : {}),
            };
          },
        },
      },
    );

  const host1 = createTestHost();
  await host1.startAll();

  const snap1 = host1.snapshot(GITHUB_PLUGIN_ID);
  const st1 = snap1.state as GitHubPluginState;
  const secret = st1.webhook?.secret;
  assert.equal(st1.cliStatus, "ready");
  assert.deepEqual(st1.installedSkills, ["github-connector"]);
  assert.equal(fs.existsSync(path.join(dataDir, "skills", "github-connector", "SKILL.md")), true);
  assert.ok(secret?.startsWith("ghwh_"));
  assert.equal(Object.values(snap1.configuration).includes(secret!), false);

  // Device Flow OAuth lifecycle (pending -> slow_down -> authorized -> syncs CLI)
  const oauthStarted = await host1.sendCommand<GitHubPluginCommand, GitHubPluginState>(GITHUB_PLUGIN_ID, {
    type: "begin_oauth",
    instanceUrl: "https://github.corp.local",
    clientMode: "custom",
    clientId: "Iv1.custom123",
    scopePreset: "repo",
  });
  assert.equal(oauthStarted.oauth?.status, "authorizing");
  assert.equal(oauthStarted.oauth?.userCode, "ABCD-1234");
  await waitUntil(() => (host1.snapshot(GITHUB_PLUGIN_ID).state as GitHubPluginState).user?.login === "oauth-user");
  const afterOAuth = host1.snapshot(GITHUB_PLUGIN_ID).state as GitHubPluginState;
  assert.equal(afterOAuth.authMethod, "oauth");
  assert.equal(afterOAuth.oauth, undefined);
  assert.ok(cliCalls.some((c) => c.op === "enable" && c.account?.token === "gho_oauth_token_456"));

  // Switch to PAT on GHES + invalid port rejection
  await assert.rejects(
    () =>
      host1.sendCommand<GitHubPluginCommand, GitHubPluginState>(GITHUB_PLUGIN_ID, {
        type: "save_connection",
        instanceUrl: "https://github.corp.local",
        preferredPort: 99999,
      }),
    (err: any) => err?.code === "ERR_GITHUB_INVALID_PORT",
  );
  const savedPat = await host1.sendCommand<GitHubPluginCommand, GitHubPluginState>(GITHUB_PLUGIN_ID, {
    type: "save_connection",
    instanceUrl: "https://github.corp.local",
    token: "ghp_pat_valid_123",
    preferredPort: 19877,
    publicBaseUrl: "https://hook.example.com",
  });
  assert.equal(savedPat.authMethod, "pat");
  assert.equal(savedPat.connectionState, "connected");
  assert.equal(savedPat.user?.login, "looi-bot");
  assert.equal(savedPat.activeWebhookUrl, "https://hook.example.com/webhook/github");

  assert.equal((await nativeLan.sendHttp({ method: "GET", path: "/health" })).status, 200);
  assert.equal(
    (await nativeLan.sendHttp({ method: "POST", path: "/webhook/github", headers: { "x-hub-signature-256": "sha256=deadbeef" }, body: {} })).status,
    401,
  );

  // Ping event passes signature and returns 200 pong without cluttering logs
  const pingRaw = JSON.stringify({ zen: "Design for failure.", repository: { full_name: "org/app" } });
  const pingRes = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/github",
    headers: {
      "X-GitHub-Event": "ping",
      "X-GitHub-Delivery": "deliv-ping",
      "X-Hub-Signature-256": sign(secret!, pingRaw),
    },
    body: pingRaw,
  });
  assert.equal(pingRes.status, 200);
  assert.equal(pingRes.json.status, "pong");

  // Comment trigger with blockedApprovals surfaced
  nextBlocked = [{ toolName: "bash", operation: "bash" }];
  const commentRaw = JSON.stringify({
    action: "created",
    repository: { full_name: "org/app" },
    sender: { id: 9, login: "dev" },
    issue: { number: 11, title: "Bug report" },
    comment: { id: 301, body: "/looi reproduce" },
  });
  const queued = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/github",
    headers: {
      "X-GitHub-Event": "issue_comment",
      "X-GitHub-Delivery": "deliv-1",
      "X-Hub-Signature-256": sign(secret!, commentRaw),
    },
    body: commentRaw,
  });
  assert.equal(queued.status, 202);
  await waitUntil(() => (host1.snapshot(GITHUB_PLUGIN_ID).state as GitHubPluginState).recentTriggers.at(-1)?.outcome === "succeeded");
  assert.equal((host1.snapshot(GITHUB_PLUGIN_ID).state as GitHubPluginState).recentTriggers.at(-1)?.blockedApprovals?.[0]?.operation, "bash");

  // Self-actor loop prevention
  const selfRaw = JSON.stringify({
    action: "created",
    repository: { full_name: "org/app" },
    sender: { id: 77, login: "looi-bot" },
    issue: { number: 11, title: "Bug report" },
    comment: { id: 302, body: "/looi loop" },
  });
  const selfRes = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/github",
    headers: {
      "X-GitHub-Event": "issue_comment",
      "X-GitHub-Delivery": "deliv-self",
      "X-Hub-Signature-256": sign(secret!, selfRaw),
    },
    body: selfRaw,
  });
  assert.equal(selfRes.status, 200);
  assert.equal(selfRes.json.status, "ignored_self");

  // Service & deferred task tool exposure (voice channel stays clean)
  assert.equal(consumerService?.getWebhookUrl(), savedPat.activeWebhookUrl);
  assert.equal(consumerService?.isCliReady(), true);
  assert.deepEqual(
    host1.ai.voiceTools().filter((tool) => tool.name.startsWith("github_")),
    [],
  );
  const ghTaskContrib = host1.ai.taskContribution({
    taskId: "t_gh_1",
    workspaceRoot: "/workspace",
    approvalMode: "ask",
    commandTimeoutMs: 5000,
  });
  const ghStatusTool = ghTaskContrib.tools.find((tool) => tool.name === "github_connector_status");
  assert.ok(ghStatusTool);
  assert.equal(ghStatusTool.exposure, "deferred");
  const ghStatusRes = (await ghStatusTool.execute("tc_gh_1", { limit: 5 }, new AbortController().signal)) as {
    details: { recentTriggers: unknown[] };
  };
  assert.ok(ghStatusRes.details.recentTriggers.length >= 2);

  // Stop while in-flight task is aborted cleanly
  let releaseHold!: () => void;
  holdBgGate = { promise: new Promise<void>((r) => { releaseHold = r; }), release: () => releaseHold() };
  await host1.sendCommand(GITHUB_PLUGIN_ID, { type: "toggle_rule", ruleId: "rule_pr_review", enabled: true });
  const prRaw = JSON.stringify({
    action: "opened",
    number: 99,
    repository: { full_name: "org/app" },
    sender: { id: 9, login: "dev" },
    pull_request: { number: 99, title: "Stop test" },
  });
  await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/github",
    headers: {
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": "deliv-stop",
      "X-Hub-Signature-256": sign(secret!, prRaw),
    },
    body: prRaw,
  });
  await waitUntil(() => bgTasks.length === 2);
  releaseHold();
  holdBgGate = undefined;
  await host1.setEnabled(GITHUB_PLUGIN_ID, false);
  const afterDisable = host1.snapshot(GITHUB_PLUGIN_ID);
  assert.equal(afterDisable.lastError, undefined);
  assert.equal((afterDisable.state as GitHubPluginState).recentTriggers.find((l) => l.deliveryId === "deliv-stop")?.outcome, "running");
  assert.equal(fs.existsSync(path.join(dataDir, "skills")), false);

  // Re-enable with failing user verification preserves github.api.user error even when gh CLI sync succeeds.
  failUserAuth = true;
  await host1.setEnabled(GITHUB_PLUGIN_ID, true);
  const failedStartupSnap = host1.snapshot(GITHUB_PLUGIN_ID);
  assert.equal((failedStartupSnap.state as GitHubPluginState).connectionState, "error");
  assert.equal(failedStartupSnap.lastError?.stage, "github.api.user");
  failUserAuth = false;
  await host1.sendCommand(GITHUB_PLUGIN_ID, { type: "clear_credentials" });
  await host1.close();

  const host2 = createTestHost();
  await host2.startAll();
  const dupAfterRestart = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/github",
    headers: {
      "X-GitHub-Event": "issue_comment",
      "X-GitHub-Delivery": "deliv-1",
      "X-Hub-Signature-256": sign(secret!, commentRaw),
    },
    body: commentRaw,
  });
  assert.equal(dupAfterRestart.status, 200);
  assert.equal(dupAfterRestart.json.status, "deduplicated");

  // Cancelling OAuth prevents in-flight poll from applying credentials.
  oauthPollStep = 0;
  await host2.sendCommand(GITHUB_PLUGIN_ID, {
    type: "begin_oauth",
    instanceUrl: "https://github.corp.local",
    clientMode: "custom",
    clientId: "Iv1.custom123",
  });
  const afterCancel = await host2.sendCommand<GitHubPluginCommand, GitHubPluginState>(GITHUB_PLUGIN_ID, {
    type: "cancel_oauth",
  });
  assert.equal(afterCancel.oauth, undefined);
  assert.equal(afterCancel.hasToken, false);

  await host2.setEnabled(GITHUB_PLUGIN_ID, false);
  await host2.uninstall(GITHUB_PLUGIN_ID);
  await host2.close();
});

test("GitHub plugin shares plugin.github vault slot with github_pr_status, exposes ai.context slice, and provides github_connector_status", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-github-ctx-test-"));
  const dataDir = path.join(tempRoot, "plugin-data");
  const cacheDir = path.join(tempRoot, "plugin-cache");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const vault = createMemoryVault();

  const mockFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("Authorization");
    if (url.endsWith("/user")) {
      return new Response(JSON.stringify({ id: 7, login: "octocat", name: "Octo Cat" }), { status: 200 });
    }
    if (url.includes("/repos/org/priv/")) {
      if (auth !== "Bearer ghp_shared_slot_999") {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (url.endsWith("/pulls/12")) {
        return new Response(
          JSON.stringify({
            number: 12,
            title: "Shared Vault Slot",
            state: "open",
            head: { sha: "abc123", ref: "fix/slot" },
            base: { ref: "main" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/check-runs")) {
        return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200 });
      }
      if (url.includes("/status")) {
        return new Response(JSON.stringify({ state: "pending", total_count: 0, statuses: [] }), { status: 200 });
      }
      if (url.includes("/reviews")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }) as typeof fetch;

  const host = new PluginHost(
    db,
    [
      githubDefinition({
        syncCli: async () => ({ version: "2.106.1" }),
        fetcher: mockFetcher,
      }),
    ],
    {
      vault,
      resolvePluginPaths: () => ({ dataDir, cacheDir }),
    },
  );
  await host.startAll();

  // Vault currently holds only webhookSecret in plugin.github; readGitHubToken must return "" (not raw JSON!)
  assert.ok(vault.get(GITHUB_VAULT_SLOT)?.includes("webhookSecret"));
  assert.equal(readGitHubToken(vault), "");

  // Before login, ai.context slice announces plugin enabled + NOT signed in + /usr/local/bin/gh ready
  const beforeDraft = await host.ai.assembleTurn({ channel: "task", userText: "use github" });
  const beforeText = beforeDraft.contextBlocks.map((b) => b.text).join("\n");
  assert.match(beforeText, /\[GitHub Connector Plugin\] enabled/);
  assert.match(beforeText, /NOT signed in/);
  assert.match(beforeText, /\/usr\/local\/bin\/gh/);

  // Save PAT via plugin command -> github_pr_status reads same plugin.github slot!
  await host.sendCommand(GITHUB_PLUGIN_ID, {
    type: "save_connection",
    instanceUrl: "https://github.com",
    token: "ghp_shared_slot_999",
  });
  assert.equal(readGitHubToken(vault), "ghp_shared_slot_999");

  const prTool = createGitHubPrStatusTool({ vault, fetcher: mockFetcher });
  const prRes = await prTool.execute("c1", { owner: "org", repo: "priv", pullNumber: 12 }, new AbortController().signal);
  assert.equal((prRes as any).isError, undefined);
  assert.equal((prRes.details as any).authenticated, true);
  assert.equal((prRes.details as any).pr.title, "Shared Vault Slot");

  // After login, ai.context slice reflects @octocat + gh ready
  const afterDraft = await host.ai.assembleTurn({ channel: "task", userText: "use github" });
  const afterText = afterDraft.contextBlocks.map((b) => b.text).join("\n");
  assert.match(afterText, /signed in as @octocat/);
  assert.match(afterText, /\/usr\/local\/bin\/gh \(v2\.106\.1\) is ready/);

  // Task contribution exposes github_connector_status
  const taskContrib = host.contribution({
    taskId: "t1",
    workspaceRoot: tempRoot,
    approvalMode: "ask",
    commandTimeoutMs: 5000,
  });
  const statusTool = taskContrib.tools.find((tool) => tool.name === "github_connector_status");
  assert.ok(statusTool, "Expected github_connector_status task tool");
  const statusRes = await statusTool.execute("c2", {}, new AbortController().signal);
  assert.equal((statusRes.details as any).signedIn, true);
  assert.equal((statusRes.details as any).cliStatus, "ready");
  assert.equal((statusRes.details as any).user?.login, "octocat");

  // saveGitHubToken & clearGitHubToken preserve webhookSecret inside plugin.github
  saveGitHubToken(vault, "ghp_second_token");
  assert.equal(readGitHubToken(vault), "ghp_second_token");
  assert.ok(JSON.parse(vault.get(GITHUB_VAULT_SLOT)!).webhookSecret);
  clearGitHubToken(vault);
  assert.equal(readGitHubToken(vault), "");
  assert.ok(JSON.parse(vault.get(GITHUB_VAULT_SLOT)!).webhookSecret);

  await host.close();
});

import assert from "node:assert/strict";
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
import { PluginKernelError } from "../runtime/plugins/errors.js";
import { PluginHost } from "../runtime/plugins/host.js";
import type { Vault } from "../runtime/vault.js";
import type {
  GitLabPluginCommand,
  GitLabPluginState,
} from "../plugins/gitlab/contracts.js";
import { GITLAB_CONNECTOR_SERVICE_ID, GITLAB_PLUGIN_ID } from "../plugins/gitlab/manifest.js";
import type {
  GitLabCliAccount,
  GitLabCliSyncResult,
} from "../plugins/gitlab/runtime/guest-cli.js";
import { gitlabDefinition } from "../plugins/gitlab/runtime/index.js";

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
    const port = preferredPort ?? 18765;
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
  }

  setForeground(): void {}

  stopAll(): void {
    for (const id of [...this.rooms.keys()]) this.closeRoom(id);
  }

  async sendHttp(input: {
    method: "GET" | "POST";
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  }): Promise<{ status: number; json: any; text: string }> {
    const [firstRoom] = this.rooms.values();
    assert.ok(firstRoom, "Expected active GitLab LAN room listener");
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

test("GitLabPlugin provisions CLI & SKILLs, hides secret from configuration, handles webhooks & blockedApprovals, and isolates stop abort", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-gitlab-test-"));
  const dataDir = path.join(tempRoot, "plugin-data");
  const cacheDir = path.join(tempRoot, "plugin-cache");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const cliCalls: Array<{ op: "enable" | "disable" | "clear"; account?: GitLabCliAccount }> = [];
  const bgTasks: Array<{ pluginId: string; prompt: string; options?: PluginBackgroundTaskOptions }> = [];
  const spoken: PluginSpeakOptions[] = [];
  let quietHours = false;
  let nextBgError: Error | undefined;
  let nextBlocked: Array<{ toolName?: string; operation?: string }> | undefined;
  let holdBgGate: { promise: Promise<void>; release: () => void } | undefined;

  const OFFICIAL_SKILL = "---\nname: glab\ndescription: Official glab CLI skill\n---\n# Official glab\n";
  const syncCliMock = async (
    op: "enable" | "disable" | "clear",
    account?: GitLabCliAccount,
    _signal?: AbortSignal,
  ): Promise<GitLabCliSyncResult> => {
    cliCalls.push({ op, account });
    if (op === "enable") {
      return { version: "1.135.0", officialSkillMarkdown: OFFICIAL_SKILL };
    }
    return { version: "1.135.0" };
  };

  const mockFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    assert.equal(url, "https://git.example.com/api/v4/user");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers["PRIVATE-TOKEN"] !== "glpat-valid-secret-123") {
      return new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: 401 });
    }
    return new Response(JSON.stringify({ id: 77, username: "looi-bot", name: "LOOI Bot" }), {
      status: 200,
    });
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
        gitlabDefinition({ syncCli: syncCliMock, fetcher: mockFetcher, now: () => nowMs }),
        {
          manifest: {
            id: "gitlab-consumer-test",
            version: "1.0.0",
            minHostApiVersion: 4,
            category: "utilities",
            icon: "wrench",
            name: { "zh-CN": "消费测试", "en-US": "Consumer" },
            summary: { "zh-CN": "测试", "en-US": "Test" },
            author: { name: "Test" },
            permissions: [],
            dependencies: [{ service: GITLAB_CONNECTOR_SERVICE_ID, versionRange: "^1.0.0" }],
          },
          initialState: () => ({}),
          create: (ctx) => ({
            async start() {
              consumerService = ctx.services.get(GITLAB_CONNECTOR_SERVICE_ID);
            },
          }),
        },
      ],
      {
        vault,
        resolvePluginPaths: () => ({ dataDir, cacheDir }),
        createLanCapability: (manifest, scope) => createLanRoomCapability(manifest, scope, lanBroker),
        aiBridge: {
          isQuietHoursNow: () => quietHours,
          speak: async (opts) => {
            spoken.push(opts);
            return { completed: true };
          },
          runBackgroundTask: async ({ pluginId, prompt, options }) => {
            bgTasks.push({ pluginId, prompt, options });
            if (holdBgGate) {
              await holdBgGate.promise;
            }
            if (options?.signal?.aborted) {
              throw Object.assign(new Error("aborted by stop"), { code: "ERR_PLUGIN_TASK_ABORTED" });
            }
            if (nextBgError) {
              const err = nextBgError;
              nextBgError = undefined;
              throw err;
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

  const snap1 = host1.snapshot(GITLAB_PLUGIN_ID);
  const st1 = snap1.state as GitLabPluginState;
  const secret = st1.webhook?.secret;
  assert.equal(st1.cliStatus, "ready");
  assert.deepEqual(st1.installedSkills, ["glab", "gitlab-connector"]);
  assert.equal(fs.readFileSync(path.join(dataDir, "skills", "glab", "SKILL.md"), "utf8"), OFFICIAL_SKILL);
  assert.ok(secret?.startsWith("glwh_"));
  // Secret must NOT leak into public snapshot.configuration strings.
  assert.equal(Object.values(snap1.configuration).includes(secret!), false);

  const aiContrib = host1.ai.taskContribution({
    taskId: "t1",
    workspaceRoot: "/workspace",
    approvalMode: "ask",
    commandTimeoutMs: 300_000,
    isForegroundTask: false,
  });
  assert.ok(aiContrib.skillPaths.some((p) => p.endsWith("/skills/glab/SKILL.md")));
  assert.ok(aiContrib.skillPaths.some((p) => p.endsWith("/skills/gitlab-connector/SKILL.md")));

  // Without PAT, port and publicBaseUrl can still be saved cleanly while invalid port fails loudly.
  await assert.rejects(
    () =>
      host1.sendCommand<GitLabPluginCommand, GitLabPluginState>(GITLAB_PLUGIN_ID, {
        type: "save_connection",
        instanceUrl: "https://git.example.com",
        preferredPort: 99999,
      }),
    (err: any) => err?.code === "ERR_GITLAB_INVALID_PORT",
  );
  const noPatSaved = await host1.sendCommand<GitLabPluginCommand, GitLabPluginState>(GITLAB_PLUGIN_ID, {
    type: "save_connection",
    instanceUrl: "https://git.example.com",
    preferredPort: 19876,
    publicBaseUrl: "https://hook.example.com",
  });
  assert.equal(noPatSaved.connectionState, "listening");
  assert.equal(noPatSaved.activeWebhookUrl, "https://hook.example.com/webhook/gitlab");

  // Save instance + PAT -> authenticates user and syncs glab config.yml
  const saved = await host1.sendCommand<GitLabPluginCommand, GitLabPluginState>(GITLAB_PLUGIN_ID, {
    type: "save_connection",
    instanceUrl: "https://git.example.com",
    token: "glpat-valid-secret-123",
  });
  assert.equal(saved.connectionState, "connected");
  assert.equal(saved.user?.username, "looi-bot");
  assert.ok(cliCalls.some((c) => c.op === "enable" && c.account?.token === "glpat-valid-secret-123"));

  assert.equal((await nativeLan.sendHttp({ method: "GET", path: "/health" })).status, 200);
  assert.equal(
    (await nativeLan.sendHttp({ method: "POST", path: "/webhook/gitlab", headers: { "x-gitlab-token": "wrong" }, body: {} })).status,
    401,
  );

  // Trigger Note with blockedApprovals surfaced on log
  nextBlocked = [{ toolName: "bash", operation: "bash" }];
  const noteBody = {
    object_kind: "note",
    project: { id: 5, path_with_namespace: "team/app" },
    user: { id: 9, username: "dev" },
    issue: { iid: 11, title: "Bug report" },
    object_attributes: { id: 301, noteable_type: "Issue", note: "/looi reproduce", system: false },
  };
  const queued = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/gitlab",
    headers: { "X-Gitlab-Token": secret!, "X-Gitlab-Event": "Note Hook", "X-Gitlab-Event-UUID": "deliv-1" },
    body: noteBody,
  });
  assert.equal(queued.status, 202);
  await waitUntil(() => (host1.snapshot(GITLAB_PLUGIN_ID).state as GitLabPluginState).recentTriggers.at(-1)?.outcome === "succeeded");
  assert.equal((host1.snapshot(GITLAB_PLUGIN_ID).state as GitLabPluginState).recentTriggers.at(-1)?.blockedApprovals?.[0]?.operation, "bash");

  // Self-actor loop prevention
  const selfRes = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/gitlab",
    headers: { "x-gitlab-token": secret!, "x-gitlab-event": "Note Hook", "x-gitlab-event-uuid": "deliv-self" },
    body: {
      ...noteBody,
      user: { id: 77, username: "looi-bot" },
      object_attributes: { id: 302, noteable_type: "Issue", note: "/looi loop", system: false },
    },
  });
  assert.equal(selfRes.status, 200);
  assert.equal(selfRes.json.status, "ignored_self");

  // DAG service & deferred task tool exposure (voice channel stays clean)
  assert.equal(consumerService?.getWebhookUrl(), saved.activeWebhookUrl);
  assert.equal(consumerService?.isCliReady(), true);
  assert.deepEqual(
    host1.ai.voiceTools().filter((tool) => tool.name.startsWith("gitlab_")),
    [],
  );
  const glTaskContrib = host1.ai.taskContribution({
    taskId: "t_gl_1",
    workspaceRoot: "/workspace",
    approvalMode: "ask",
    commandTimeoutMs: 5000,
  });
  const glTool = glTaskContrib.tools.find((tool) => tool.name === "gitlab_recent_triggers");
  assert.ok(glTool);
  assert.equal(glTool.exposure, "deferred");
  const glRes = (await glTool.execute("tc_gl_1", { limit: 5 }, new AbortController().signal)) as {
    details: { items: unknown[] };
  };
  assert.ok(glRes.details.items.length >= 2);

  // Stop while an in-flight background task is aborted: must NOT overwrite clean stop state with failed log or lastError.
  let releaseHold!: () => void;
  holdBgGate = { promise: new Promise<void>((r) => { releaseHold = r; }), release: () => releaseHold() };
  await host1.sendCommand(GITLAB_PLUGIN_ID, { type: "toggle_rule", ruleId: "rule_mr_review", enabled: true });
  await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/gitlab",
    headers: { "x-gitlab-token": secret!, "x-gitlab-event": "Merge Request Hook", "x-gitlab-event-uuid": "deliv-stop" },
    body: {
      object_kind: "merge_request",
      project: { id: 5, path_with_namespace: "team/app" },
      user: { id: 9, username: "dev" },
      object_attributes: { iid: 99, title: "Stop test", action: "open" },
    },
  });
  await waitUntil(() => bgTasks.length === 2);
  releaseHold();
  holdBgGate = undefined;
  await host1.setEnabled(GITLAB_PLUGIN_ID, false);
  const afterDisable = host1.snapshot(GITLAB_PLUGIN_ID);
  assert.equal(afterDisable.lastError, undefined);
  assert.equal((afterDisable.state as GitLabPluginState).recentTriggers.find((l) => l.deliveryId === "deliv-stop")?.outcome, "running");
  assert.equal(fs.existsSync(path.join(dataDir, "skills")), false);

  // Re-enable recreates connector SKILL and shares SQLite dedupe across restarts
  await host1.setEnabled(GITLAB_PLUGIN_ID, true);
  assert.equal(fs.existsSync(path.join(dataDir, "skills", "gitlab-connector", "SKILL.md")), true);
  await host1.close();

  const host2 = createTestHost();
  await host2.startAll();
  const dupAfterRestart = await nativeLan.sendHttp({
    method: "POST",
    path: "/webhook/gitlab",
    headers: { "x-gitlab-token": secret!, "x-gitlab-event": "Note Hook", "x-gitlab-event-uuid": "deliv-1" },
    body: noteBody,
  });
  assert.equal(dupAfterRestart.status, 200);
  assert.equal(dupAfterRestart.json.status, "deduplicated");

  await host2.setEnabled(GITLAB_PLUGIN_ID, false);
  await host2.uninstall(GITLAB_PLUGIN_ID);
  await host2.close();
});

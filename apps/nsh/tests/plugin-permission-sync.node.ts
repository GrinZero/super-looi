import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createRemoteRuntimeBridge } from "../runtime/client/remote-runtime-adapter.js";
import {
  extractGuestCommandAuthError,
  parseGuestCommandInvocations,
} from "../runtime/plugins/guest-command.js";
import { PluginHost } from "../runtime/plugins/host.js";
import {
  updatePermissionPrompts,
  type PendingPluginPermission,
} from "../runtime/plugins/permission-prompts.js";
import type { PluginEvent, PluginPermissionRequest } from "../runtime/plugins/shared-types.js";
import type { RuntimeHydrationPayload } from "../runtime/rpc/protocol.js";
import { feishuDefinition } from "../plugins/feishu/runtime/index.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "super-looi-perm-sync-"));
}

function makeFakeVault(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    delete: (key: string) => {
      map.delete(key);
    },
  };
}

function createTestHost(dir: string, appId: string) {
  const db = new DatabaseSync(":memory:");
  const vault = makeFakeVault({
    "plugin.feishu": JSON.stringify({ appId, appSecret: "sec_test" }),
  });
  const host = new PluginHost(
    db,
    [
      feishuDefinition({
        syncCli: async () => {},
        fetcher: async () => Response.json({ code: 0, data: {} }),
      }),
    ],
    {
      vault,
      connectWebSocket: async () => ({
        send: () => {},
        close: () => {},
        onMessage: () => () => {},
        onClose: () => () => {},
      }),
      resolvePluginPaths: (id) => ({
        dataDir: path.join(dir, id),
        cacheDir: path.join(dir, id, "cache"),
      }),
    },
  );
  return { db, host };
}

function makeMinimalHydration(
  overrides: Partial<RuntimeHydrationPayload> = {},
): RuntimeHydrationPayload {
  return {
    uiSessionId: "uis_perm_1",
    watchesDevelopmentPackages: false,
    installedPluginUis: [],
    plugins: [],
    activeStage: null,
    resumableStage: null,
    llmCatalog: { active: null, models: [], providers: [] },
    decision: { routes: [], rules: [] },
    memoryDream: { enabled: false },
    activeTasks: [],
    taskPage: { items: [], hasMore: false, total: 0 },
    workItems: [],
    schedule: { rules: [], recentRuns: [], settings: { quietHours: [] } },
    scheduleExactAlarm: { supported: false, granted: true },
    pendingInteractions: [],
    homeConfiguration: {},
    homeConnection: { status: "disconnected" },
    homeDashboard: { rooms: [], summary: {} },
    bodyConfiguration: {},
    bodyStatus: { connected: false },
    voiceState: { phase: "idle" },
    voiceConfig: {},
    cascadedConfig: {},
    cascadedModels: {},
    appUpdate: { status: "idle" },
    videoLogin: null,
    videoAuth: null,
    systemPermissions: { calendar: "unknown", notification: "unknown", camera: "unknown" },
    toolInventory: { voice: [], foreground: [], background: [] },
    ...overrides,
  };
}

function makeFakeClient() {
  return {
    call: async () => undefined,
    onDelta: () => () => {},
    onUiRequest: () => () => {},
    detach: () => {},
  } as any;
}

function makePermissionRequest(overrides: Partial<PluginPermissionRequest> = {}): PluginPermissionRequest {
  return {
    key: "https://open.feishu.cn/cli_a1/im:message",
    actor: "admin",
    title: { "zh-CN": "飞书应用权限待开通", "en-US": "Feishu app permission required" },
    description: {
      "zh-CN": "请应用管理员用常用手机扫码，查看并开通此操作需要的飞书权限。",
      "en-US": "Ask the app administrator to scan with their phone and enable access for this operation.",
    },
    scopes: ["im:message"],
    url: "https://open.feishu.cn/page/scope-apply?clientID=cli_a1&scopes=im%3Amessage",
    copyText: {
      "zh-CN": "请为飞书应用 cli_a1 开通权限。\nim:message\nhttps://open.feishu.cn/page/scope-apply?clientID=cli_a1&scopes=im%3Amessage",
      "en-US": "Please enable access for Feishu app cli_a1.\nim:message\nhttps://open.feishu.cn/page/scope-apply?clientID=cli_a1&scopes=im%3Amessage",
    },
    ...overrides,
  };
}

test("remote bridge + store wiring restores initial permissions, syncs runtime 99991672 errors, preserves dismiss, and clears on success or reload", async () => {
  const dir = makeTempDir();
  const { db, host } = createTestHost(dir, "cli_test_99991672");

  try {
    await host.startStartupPlugins();
    await host.setEnabled("feishu", true);

    // 1. Seed a pending permission before UI hydration (simulates app reopen / re-subscribe).
    const cmd = "lark-cli im +messages-search --as bot --query hello";
    const err99991672 = JSON.stringify({
      ok: false,
      error: {
        type: "authorization",
        code: 99991672,
        subtype: "app_scope_not_applied",
        message: "Access denied. One of the following scopes is required: [im:message:readonly]",
        missing_scopes: ["im:message:readonly"],
        console_url: "https://open.feishu.cn/app/cli_test_99991672/auth",
      },
    });
    host.reportGuestCommand(cmd, 3, err99991672);

    const seededEvents = host.permissionEvents();
    assert.equal(seededEvents.length, 1);
    assert.equal(seededEvents[0]!.pluginId, "feishu");
    assert.equal(seededEvents[0]!.operation, "feishu.cli.im.+messages-search");
    assert.match(seededEvents[0]!.request!.url, /^https:\/\/open\.feishu\.cn\/page\/scope-apply\?/);

    // 2. Hydrate RemoteRuntimeBridge and mirror store.ts subscription logic.
    const bridge = createRemoteRuntimeBridge(
      makeFakeClient(),
      makeMinimalHydration({
        plugins: host.snapshots(),
        pluginPermissions: seededEvents,
      }),
    );

    let prompts: PendingPluginPermission[] = [];
    const activePrompt = () => prompts.find((item) => !item.dismissed);
    const setDismissed = (pluginId: string, key: string, dismissed: boolean) => {
      prompts = prompts.map((item) =>
        item.pluginId === pluginId && item.key === key ? { ...item, dismissed } : item,
      );
    };

    const unsub = bridge.runtime.plugins.subscribe((event: PluginEvent) => {
      if (event?.type === "permission_changed") {
        prompts = updatePermissionPrompts(prompts, event);
      }
    });

    // Initial pending permission is immediately restored for PluginPermissionPanel.
    assert.equal(prompts.length, 1);
    assert.equal(activePrompt()?.pluginId, "feishu");
    assert.deepEqual(activePrompt()?.scopes, ["im:message:readonly"]);

    // 3. Dismissing hides activePrompt; unrelated plugins.state_changed does NOT resurrect a ghost popup.
    setDismissed(activePrompt()!.pluginId, activePrompt()!.key, true);
    assert.equal(activePrompt(), undefined);
    bridge.applyDelta({
      type: "plugins.state_changed",
      snapshots: host.snapshots(),
      permissions: host.permissionEvents(),
      activeStage: null,
      resumableStage: null,
    });
    assert.equal(activePrompt(), undefined);
    assert.equal(prompts.length, 1);

    // 4. Runtime new permission error (another scope) arrives via plugins.state_changed and opens immediately.
    const cmd2 = "cd /workspace && FOO=1 lark-cli drive +file-read --as bot";
    const err2 = JSON.stringify({
      ok: false,
      error: {
        type: "authorization",
        code: 99991672,
        message: "Missing scope drive:drive:readonly",
        missing_scopes: ["drive:drive:readonly"],
      },
    });
    host.reportGuestCommand(cmd2, 3, err2);
    bridge.applyDelta({
      type: "plugins.state_changed",
      snapshots: host.snapshots(),
      permissions: host.permissionEvents(),
      activeStage: null,
      resumableStage: null,
    });
    assert.equal(prompts.length, 2);
    assert.deepEqual(activePrompt()?.scopes, ["drive:drive:readonly"]);

    // 5. Completing authorization (command succeeds) clears that prompt cleanly while keeping unrelated ones.
    host.reportGuestCommand("cd /workspace && lark-cli drive +file-read --as bot", 0, "");
    bridge.applyDelta({
      type: "plugins.state_changed",
      snapshots: host.snapshots(),
      permissions: host.permissionEvents(),
      activeStage: null,
      resumableStage: null,
    });
    assert.equal(prompts.length, 1);
    assert.equal(activePrompt(), undefined);

    // 6. Disabling/reloading plugin disposes permissions cleanly; rehydration leaves no ghost prompts.
    await host.setEnabled("feishu", false);
    assert.equal(host.permissionEvents().length, 0);
    bridge.applyDelta({
      type: "plugins.state_changed",
      snapshots: host.snapshots(),
      permissions: host.permissionEvents(),
      activeStage: null,
      resumableStage: null,
    });
    assert.deepEqual(prompts, []);

    // 7. Rehydration preserves unrelated pending prompt and introduces newly hydrated ones.
    const externalEv: Extract<PluginEvent, { type: "permission_changed" }> = {
      type: "permission_changed",
      pluginId: "github",
      operation: "github.cli.pr.view",
      request: makePermissionRequest({
        key: "https://github.com/scope/repo",
        url: "https://github.com/settings/tokens",
        scopes: ["repo"],
      }),
    };
    bridge.applyHydration(
      makeMinimalHydration({
        pluginPermissions: [externalEv],
      }),
    );
    assert.equal(prompts.length, 1);
    assert.equal(activePrompt()?.pluginId, "github");
    assert.equal(activePrompt()?.url, "https://github.com/settings/tokens");

    unsub();
  } finally {
    await host.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseGuestCommandInvocations handles env prefixes, compound chains, pipes, subshells, absolute paths, and avoids false positives", () => {
  const known = new Set(["lark-cli", "gh"]);

  // Env assignment prefixes & quoted values.
  const envPrefixed = parseGuestCommandInvocations(
    'FOO=1 BAR="hello world" lark-cli im +messages-search --as bot',
    known,
  );
  assert.deepEqual(envPrefixed, [
    {
      executable: "lark-cli",
      operation: "im.+messages-search",
      dryRunOrHelp: false,
      canClearOnZeroExit: true,
    },
  ]);

  // `env` wrapper + absolute path.
  const envWrapped = parseGuestCommandInvocations(
    "env -u DEBUG TENANT=cn /opt/custom/bin/lark-cli im +messages-search --as bot",
    known,
  );
  assert.equal(envWrapped.length, 1);
  assert.equal(envWrapped[0]!.executable, "lark-cli");
  assert.equal(envWrapped[0]!.operation, "im.+messages-search");
  assert.equal(envWrapped[0]!.canClearOnZeroExit, true);

  // Pure `&&` chain: safe to clear on exit code 0.
  const andChain = parseGuestCommandInvocations(
    "cd /workspace && /usr/local/bin/lark-cli im +chat-messages-list --as bot",
    known,
  );
  assert.equal(andChain.length, 1);
  assert.equal(andChain[0]!.operation, "im.+chat-messages-list");
  assert.equal(andChain[0]!.canClearOnZeroExit, true);

  // Pipe / `||` / `;` / subshell: recognized for error reporting, NEVER allowed to clear on exit code 0.
  for (const compound of [
    "lark-cli im +messages-search --as bot 2>&1 | head -n 50",
    "lark-cli im +messages-search --as bot || true",
    "echo start; lark-cli im +messages-search --as bot",
    "(lark-cli im +messages-search --as bot)",
    "out=$(lark-cli im +messages-search --as bot)",
  ]) {
    const parsed = parseGuestCommandInvocations(compound, known);
    assert.equal(parsed.length, 1, `expected 1 match for: ${compound}`);
    assert.equal(parsed[0]!.executable, "lark-cli");
    assert.equal(parsed[0]!.operation, "im.+messages-search");
    assert.equal(parsed[0]!.canClearOnZeroExit, false, `must not clear on zero exit for: ${compound}`);
  }

  // 1-segment subcommand & leading `--flag=value`.
  const oneSeg = parseGuestCommandInvocations("lark-cli --profile=work whoami", known);
  assert.equal(oneSeg.length, 1);
  assert.equal(oneSeg[0]!.operation, "whoami");
  assert.equal(oneSeg[0]!.canClearOnZeroExit, true);

  // `--dry-run` and `--help` never clear on zero exit.
  const dryRun = parseGuestCommandInvocations("lark-cli im +messages-search --dry-run", known);
  assert.equal(dryRun[0]!.dryRunOrHelp, true);
  assert.equal(dryRun[0]!.canClearOnZeroExit, false);

  // False-positive rejections: quoted strings, arguments to other tools, comments, heredocs, bare `--version`.
  for (const nonMatching of [
    'echo "lark-cli im +messages-search --as bot"',
    "grep lark-cli /tmp/output.log",
    "# lark-cli im +messages-search --as bot",
    "cat <<'EOF'\nlark-cli im +messages-search --as bot\nEOF",
    "lark-cli --version",
    "ls -la /usr/local/bin",
  ]) {
    const parsed = parseGuestCommandInvocations(nonMatching, known);
    assert.deepEqual(parsed, [], `expected no match for: ${nonMatching}`);
  }
});

test("extractGuestCommandAuthError extracts authorization envelopes surrounded by noisy stderr logs", () => {
  const noisy = [
    "[warn] failed to read {cached_config}",
    '{"ok":false,"error":{"type":"authorization","code":99991672,"message":"Access denied","missing_scopes":["im:message"]}}',
    "command exited with status 3",
  ].join("\n");
  const err = extractGuestCommandAuthError(noisy);
  assert.equal(err?.code, 99991672);
  assert.equal(err?.type, "authorization");
  assert.deepEqual(err?.missing_scopes, ["im:message"]);

  const nonAuth = JSON.stringify({ ok: false, error: { type: "network", code: 500 } });
  assert.equal(extractGuestCommandAuthError(nonAuth), undefined);
});

test("PluginHost.reportGuestCommand reports auth errors from compound commands and refuses false-positive clears", async () => {
  const dir = makeTempDir();
  const { db, host } = createTestHost(dir, "cli_compound");

  try {
    await host.startStartupPlugins();
    await host.setEnabled("feishu", true);

    const authErr = JSON.stringify({
      ok: false,
      error: {
        type: "authorization",
        code: 99991672,
        message: "Missing scope im:message",
        missing_scopes: ["im:message"],
      },
    });

    // Compound command with env prefix, `cd &&`, redirection, and pipe triggers permission event.
    host.reportGuestCommand(
      'cd /tmp && DEBUG=1 /usr/local/bin/lark-cli im +messages-search --as bot 2>&1 | head -n 20',
      3,
      `notice: retrying {1}\n${authErr}\ndone`,
    );
    assert.equal(host.permissionEvents().length, 1);
    assert.equal(host.permissionEvents()[0]!.operation, "feishu.cli.im.+messages-search");

    // `|| true` exiting 0 must NOT clear the pending permission!
    host.reportGuestCommand("lark-cli im +messages-search --as bot || true", 0, "");
    assert.equal(host.permissionEvents().length, 1);

    // Unrelated command containing `lark-cli` in quotes must NOT clear or alter permissions.
    host.reportGuestCommand('echo "lark-cli im +messages-search --as bot"', 0, "");
    assert.equal(host.permissionEvents().length, 1);

    // Pure `&&` chain exiting 0 DOES prove lark-cli succeeded and clears the pending permission.
    host.reportGuestCommand("cd /workspace && FOO=1 lark-cli im +messages-search --as bot", 0, "");
    assert.equal(host.permissionEvents().length, 0);
  } finally {
    await host.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

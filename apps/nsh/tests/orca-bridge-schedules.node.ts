import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ScheduleEngine } from "@super-looi/runtime/schedule";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { routeManagementRequest } from "../plugins/orca-bridge/runtime/management-router.js";
import { createManagementCapability, MobileManagementFacade } from "../runtime/management.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import type { PluginManifest } from "../runtime/plugins/shared-types.js";

test("Orca management routes create declarative workspace schedule rules, toggle, run, sync, and redact secrets", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-sched-mgmt-"));
  const workspace = path.join(root, "workspace");
  const schedulesDir = path.join(workspace, "schedules");
  const stateDir = path.join(root, "agent");
  fs.mkdirSync(schedulesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const db = new DatabaseSync(path.join(stateDir, "runtime.db"));
  const store = new SqliteRuntimeStore(db);
  const activityEvents: Array<{ kind: string; ruleId?: string; runId?: string }> = [];
  const activityListeners = new Set<(evt: { kind: string; ruleId?: string; runId?: string }) => void>();

  const engine = new ScheduleEngine({
    store,
    schedulesDir,
    getExecutor: () => ({
      run: async (prompt) => ({
        taskId: "task_sched_1",
        sessionId: "session_sched_1",
        answer: `Checked with secret sk-secret-999: ${prompt.slice(0, 40)}`,
        steps: [],
        toolCallsCount: 0,
        durationMs: 12,
        finishReason: "stop",
        runtimeExited: true,
      }),
      cancel: async () => ({ state: "cancelled", confirmed: true, runtimeExited: true }),
    }),
    onActivity: (evt) => {
      for (const listener of activityListeners) listener(evt);
    },
  });

  t.after(async () => {
    await engine.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const remoteActions: Array<{ action: string; targetId: string }> = [];
  const facade = new MobileManagementFacade({
    workspaceRoot: workspace,
    stateDirectory: stateDir,
    deviceName: "Test-iPhone",
    isClosed: () => false,
    redactSecrets: (s) => s.replaceAll("sk-secret-999", "[redacted]"),
    onRemoteAction: (entry) => remoteActions.push({ action: entry.action, targetId: entry.targetId }),
    agent: {
      defaultApprovalMode: () => "ask",
      activeConversationId: () => "session_main",
      isForegroundBusy: () => false,
      activeForegroundTaskId: () => undefined,
      activePluginTaskCount: () => 0,
      cancelTask: async () => ({ state: "cancelled", confirmed: true, runtimeExited: true }),
      history: {
        page: (offset = 0, limit = 10) => ({ total: 0, offset, limit, items: [] }),
        details: () => ({}),
        subscribe: () => () => {},
      },
    },
    schedule: {
      schedulesDir: engine.schedulesDir,
      snapshotSync: () => engine.snapshotSync(),
      listRuns: (ruleId, limit) => engine.listRuns(ruleId, limit),
      createRule: (input) => engine.createRule(input),
      updateRule: (id, patch) => engine.updateRule(id, patch),
      setRuleEnabled: (id, enabled) => engine.setRuleEnabled(id, enabled),
      deleteRule: (id) => engine.deleteRule(id),
      runRuleNow: (id) => engine.runNow(id),
      syncFromDisk: () => engine.syncFromDisk(),
      subscribeActivity: (listener) => {
        activityListeners.add(listener);
        return () => activityListeners.delete(listener);
      },
    },
  });

  const scope = createEffectScope("plugin:orca-bridge", "orca-bridge");
  const manifest: PluginManifest = {
    id: "orca-bridge",
    version: "0.2.0",
    minHostApiVersion: 6,
    category: "connectors",
    name: { zh: "Orca", en: "Orca" },
    description: { zh: "Orca", en: "Orca" },
    author: { name: "Super LOOI", verified: true },
    permissions: ["host.management"],
  };
  const management = createManagementCapability(manifest, scope, () => facade);
  assert.ok(management);

  management.subscribeSchedules((evt) => activityEvents.push(evt), scope);

  // Create rule with precheck script via bridge router -> writes /workspace/schedules/ci-watch/*
  const created = (await routeManagementRequest({
    management,
    method: "mobile.schedules.create",
    rawParams: {
      id: "ci-watch",
      title: "CI Watch sk-secret-999",
      prompt: "Inspect build with token sk-secret-999",
      trigger: { kind: "interval", everySeconds: 300 },
      executionPolicy: "check_only",
      precheck: { kind: "script", entry: "check.py", runtime: "python3", timeoutSeconds: 10 },
      precheckScript: "#!/usr/bin/env python3\nprint('{\"matched\": false}')\n",
    },
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { rule: { id: string; title: string; prompt: string }; workspaceRuleDir?: string };

  assert.equal(created.rule.id, "ci-watch");
  assert.equal(created.workspaceRuleDir, "schedules/ci-watch");
  assert.equal(created.rule.title.includes("[redacted]"), true);
  assert.equal(created.rule.prompt.includes("sk-secret-999"), false);
  assert.equal(fs.existsSync(path.join(schedulesDir, "ci-watch/rule.json")), true);
  assert.equal(fs.existsSync(path.join(schedulesDir, "ci-watch/prompt.md")), true);
  assert.equal(fs.existsSync(path.join(schedulesDir, "ci-watch/check.py")), true);

  // Overview exposes schedule stats
  const overview = (await routeManagementRequest({
    management,
    method: "mobile.overview.get",
    rawParams: {},
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { schedules?: { total: number; active: number; running: number } };
  assert.equal(overview.schedules?.total, 1);
  assert.equal(overview.schedules?.active, 1);

  // Pause & resume
  const paused = (await routeManagementRequest({
    management,
    method: "mobile.schedules.setEnabled",
    rawParams: { ruleId: "ci-watch", enabled: false },
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { rule: { enabled: boolean; state: string } };
  assert.equal(paused.rule.enabled, false);
  assert.equal(paused.rule.state, "paused");

  // Update rule (remove precheck so manual run hits executor directly)
  const updated = (await routeManagementRequest({
    management,
    method: "mobile.schedules.update",
    rawParams: {
      ruleId: "ci-watch",
      patch: { title: "CI Watch V2", enabled: true, precheck: null },
    },
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { rule: { title: string; precheck?: unknown } };
  assert.equal(updated.rule.title, "CI Watch V2");
  assert.equal(updated.rule.precheck, undefined);

  // Run now and check runs list
  const runRes = (await routeManagementRequest({
    management,
    method: "mobile.schedules.runNow",
    rawParams: { ruleId: "ci-watch" },
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { run: { id: string; ruleId: string; status: string; summary?: string } };
  assert.equal(runRes.run.ruleId, "ci-watch");
  assert.equal(runRes.run.status, "succeeded");
  assert.equal(runRes.run.summary?.includes("sk-secret-999"), false);

  const runsList = (await routeManagementRequest({
    management,
    method: "mobile.schedules.runs.list",
    rawParams: { ruleId: "ci-watch", limit: 10 },
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { runs: Array<{ id: string }> };
  assert.equal(runsList.runs.length, 1);

  // Sync from disk
  const syncRes = (await routeManagementRequest({
    management,
    method: "mobile.schedules.sync",
    rawParams: {},
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { synced: number; removed: number; errors: unknown[] };
  assert.equal(syncRes.errors.length, 0);

  // Delete rule removes disk directory
  const delRes = (await routeManagementRequest({
    management,
    method: "mobile.schedules.delete",
    rawParams: { ruleId: "ci-watch" },
    actorId: "mac-local",
    sessionId: "sess-1",
  })) as { deleted: boolean };
  assert.equal(delRes.deleted, true);
  assert.equal(fs.existsSync(path.join(schedulesDir, "ci-watch")), false);
  assert.ok(activityEvents.some((e) => e.kind === "rule_created"));
  assert.ok(remoteActions.some((a) => a.action === "create_schedule_rule" && a.targetId === "ci-watch"));

  await scope.dispose();
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { PiAgentExecutor } from "../src/agent/core/pi-executor.js";
import {
  ScheduleEngine,
  parsePrecheckStdout,
  resolvePrecheckEntryPath,
  type NativeSchedulePort,
  type ScheduleDeliveryContext,
} from "../src/schedule/index.js";
import { SqliteRuntimeStore } from "../src/storage/sqlite.js";

function createHarness(initialTimeMs = Date.parse("2026-12-04T08:00:00.000Z")) {
  const root = mkdtempSync(join(tmpdir(), "looi-sched-precheck-"));
  const dbPath = join(root, "looi.sqlite");
  const schedulesDir = join(root, "workspace", "schedules");
  let currentTimeMs = initialTimeMs;
  const now = () => new Date(currentTimeMs);
  const store = new SqliteRuntimeStore(new DatabaseSync(dbPath), { now });

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const notifications: Array<{ title: string; body: string; silent: boolean }> = [];
  const settledDeliveries: ScheduleDeliveryContext[] = [];
  const nativePort: NativeSchedulePort = {
    permissionStatus: () => ({ notification: "granted", exactAlarmAllowed: true }),
    requestPermission: () => ({ notification: "granted", exactAlarmAllowed: true }),
    syncUpcomingAlarms: () => {},
    cancelAlarm: () => {},
    syncQuietHours: () => {},
    postNotification: (n) => {
      notifications.push({ title: n.title, body: n.body, silent: n.silent });
    },
    setAndroidKeepAlive: () => {},
    beginIosBackgroundGrace: () => "grace_precheck",
    endIosBackgroundGrace: () => {},
    drainEvents: () => [],
  };

  let executor: PiAgentExecutor | undefined = new PiAgentExecutor({
    stateDirectory: join(root, "state"),
    workspaceRoot: join(root, "workspace"),
    modelsRegistry: models,
    modelSpec: faux.getModel(),
    streamFn: models.streamSimple.bind(models),
    settings: { retry: { enabled: false } },
  });

  const engine = new ScheduleEngine({
    store,
    schedulesDir,
    getExecutor: () => executor,
    nativePort,
    now,
    redactSecrets: (text) => text.replaceAll("SECRET_TOKEN_XYZ", "[redacted]"),
    onRunSettled: (ctx) => {
      settledDeliveries.push(ctx);
    },
  });

  return {
    root,
    dbPath,
    schedulesDir,
    store,
    faux,
    engine,
    notifications,
    settledDeliveries,
    get executor() {
      return executor;
    },
    setExecutor(next: PiAgentExecutor | undefined) {
      executor = next;
    },
    advanceMs(ms: number) {
      currentTimeMs += ms;
    },
    async close() {
      await engine.close();
      await executor?.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("declarative folder sync, legacy SQLite migration, fallback prompt.md, and malformed manifest isolation", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-sched-mig-"));
  const dbPath = join(root, "looi.sqlite");
  const schedulesDir = join(root, "schedules");
  const now = () => new Date("2026-12-04T08:00:00.000Z");

  // Simulate legacy SQLite database without new precheck/manifest columns.
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE schedule_rules (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, origin TEXT NOT NULL,
      dedupe_key TEXT, trigger_kind TEXT NOT NULL, trigger_json TEXT NOT NULL,
      execution_policy TEXT NOT NULL, enabled INTEGER NOT NULL, state TEXT NOT NULL,
      active_run_id TEXT, next_run_at TEXT, last_run_at TEXT, last_run_id TEXT,
      source_session_id TEXT, source_task_id TEXT, root_rule_id TEXT NOT NULL,
      follow_up_count INTEGER NOT NULL DEFAULT 0, max_follow_ups INTEGER NOT NULL DEFAULT 3,
      misfire_grace_seconds INTEGER NOT NULL, expires_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE schedule_runs (
      id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, rule_title TEXT NOT NULL,
      task_id TEXT, session_id TEXT, trigger_reason TEXT NOT NULL,
      scheduled_for TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
      status TEXT NOT NULL, side_effect_dispatched INTEGER NOT NULL DEFAULT 0,
      report_source TEXT, importance TEXT, summary TEXT, error TEXT,
      tool_failures TEXT, follow_up_rule_id TEXT
    );
    CREATE TABLE schedule_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), settings_json TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO schedule_rules VALUES (
      'legacy-1', 'Legacy reminder', 'Check legacy item', 'user', NULL,
      'interval', '{"kind":"interval","everySeconds":600}', 'check_only', 1, 'active',
      NULL, '2026-12-04T08:10:00.000Z', NULL, NULL, NULL, NULL, 'legacy-1', 0, 3,
      3600, NULL, '2026-12-04T08:00:00.000Z', '2026-12-04T08:00:00.000Z'
    );
  `);
  rawDb.close();

  const store = new SqliteRuntimeStore(new DatabaseSync(dbPath), { now });

  // External rule with inline prompt (no prompt.md) + broken directory on disk.
  mkdirSync(join(schedulesDir, "external-inline"), { recursive: true });
  writeFileSync(
    join(schedulesDir, "external-inline", "rule.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "external-inline",
      title: "External inline rule",
      prompt: "Inline prompt fallback",
      origin: "agent_inferred",
      executionPolicy: "authorized_action",
      enabled: true,
      trigger: { kind: "interval", everySeconds: 120 },
    }),
  );
  mkdirSync(join(schedulesDir, "broken-rule"), { recursive: true });
  writeFileSync(join(schedulesDir, "broken-rule", "rule.json"), "{broken json");

  const engine = new ScheduleEngine({ store, schedulesDir, getExecutor: () => undefined, now });
  try {
    // Legacy rule auto-exported to disk.
    assert.ok(existsSync(join(schedulesDir, "legacy-1", "rule.json")));
    assert.equal(readFileSync(join(schedulesDir, "legacy-1", "prompt.md"), "utf8").trim(), "Check legacy item");

    const snap = engine.snapshotSync();
    assert.equal(snap.loadErrors?.length, 1);
    assert.equal(snap.loadErrors?.[0]?.ruleId, "broken-rule");
    assert.equal(snap.loadErrors?.[0]?.error.stage, "schedule.manifest.parse");

    const ext = engine.getRule("external-inline");
    assert.ok(ext);
    assert.equal(ext.prompt, "Inline prompt fallback");
    assert.equal(ext.executionPolicy, "check_only", "agent_inferred must remain locked to check_only");

    // External edit & external delete sync properly.
    writeFileSync(join(schedulesDir, "external-inline", "prompt.md"), "Updated via prompt.md\n");
    rmSync(join(schedulesDir, "legacy-1"), { recursive: true, force: true });
    const syncRes = engine.syncFromDisk();
    assert.equal(syncRes.synced, 1);
    assert.equal(syncRes.removed, 1);
    assert.equal(engine.getRule("external-inline")?.prompt, "Updated via prompt.md");
    assert.equal(engine.getRule("legacy-1")?.state, "cancelled");

    // Path traversal rejection.
    assert.throws(
      () => resolvePrecheckEntryPath(join(schedulesDir, "external-inline"), "../escape.py"),
      /escapes rule directory/,
    );
  } finally {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("real python3 and sh precheck end-to-end: unmatched skips LLM, state.json persists, matched injects context and stopOnMatch completes", async () => {
  const h = createHarness();
  try {
    // Verify mixed stdout log + final JSON parsing helper directly.
    const parsedMixed = parsePrecheckStdout('debug line\n{"trigger": true, "summary": "ok"}\n');
    assert.equal(parsedMixed.trigger, true);
    assert.equal(parsedMixed.summary, "ok");

    // Create a python3 watcher rule that reads state.json and fires on second check.
    const { rule } = h.engine.createRule({
      id: "py-state-watcher",
      title: "Python 状态监控",
      prompt: "Report the detected release.",
      origin: "user",
      executionPolicy: "check_only",
      stopOnMatch: true,
      trigger: { kind: "interval", everySeconds: 60 },
      precheck: { kind: "script", entry: "precheck.py", timeoutSeconds: 20 },
      precheckScript: `
import json, os, pathlib

meta = json.loads(os.environ["LOOI_PRECHECK_META"])
state_file = pathlib.Path(os.environ["LOOI_SCHEDULE_STATE_FILE"])
cwd = pathlib.Path.cwd()
assert str(cwd) == os.environ["LOOI_SCHEDULE_DIR"]

prev = json.loads(state_file.read_text()) if state_file.exists() else {"count": 0}
count = prev["count"] + 1
state_file.write_text(json.dumps({"count": count}))

print("stdout log line before json")
if count < 2:
    print(json.dumps({"trigger": False, "summary": f"poll #{count} still unchanged"}))
else:
    print(json.dumps({
        "trigger": True,
        "summary": f"threshold reached at #{count}",
        "context": {"count": count, "ruleId": meta["ruleId"]}
    }))
`,
    });

    // Dry-run works and advances state.json? Reset state.json to test from clean count=0.
    const stateFile = join(h.schedulesDir, rule.id, "state.json");
    assert.ok(!existsSync(stateFile));

    // Poll #1 (60s elapsed): unmatched -> 0 LLM calls, 0 runs recorded for interval rule.
    h.advanceMs(60_000);
    const runs1 = await h.engine.reconcileDueRules();
    assert.equal(runs1.length, 0);
    assert.equal(h.engine.listRuns(rule.id).length, 0);
    const after1 = h.engine.getRule(rule.id)!;
    assert.equal(after1.state, "active");
    assert.equal(after1.precheckState?.lastOutcome, "unmatched");
    assert.equal(after1.precheckState?.consecutiveUnmatched, 1);
    assert.equal(after1.precheckState?.lastSummary, "poll #1 still unchanged");
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).count, 1);

    // Poll #2 (another 60s): matched -> wakes Agent with [Precheck Matched], stopOnMatch sets state=completed.
    let seenPrompt = "";
    h.faux.setResponses([
      (ctx) => {
        seenPrompt = ctx.messages
          .filter((m) => m.role === "user")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : m.content.map((c) => ("text" in c ? c.text : "")).join("\n"),
          )
          .join("\n");
        return fauxAssistantMessage(
          fauxToolCall("schedule_report", {
            outcome: "ok",
            importance: "notify",
            summary: "Detected threshold reached at #2",
          }),
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("Reported."),
    ]);

    h.advanceMs(60_000);
    const runs2 = await h.engine.reconcileDueRules();
    assert.equal(runs2.length, 1);
    assert.equal(runs2[0]?.status, "succeeded");
    assert.equal(runs2[0]?.precheck?.outcome, "matched");
    assert.match(seenPrompt, /\[Precheck Matched\]/);
    assert.match(seenPrompt, /threshold reached at #2/);
    assert.match(seenPrompt, /"count":2/);

    const after2 = h.engine.getRule(rule.id)!;
    assert.equal(after2.state, "completed", "stopOnMatch should complete recurring rule after matched succeeded run");
    assert.equal(after2.nextRunAt, null);
    assert.equal(after2.precheckState?.consecutiveUnmatched, 0);

    // Verify /bin/sh runtime works too via testPrecheck.
    const shRule = h.engine.createRule({
      id: "sh-check",
      title: "Shell check",
      prompt: "Handle sh match",
      trigger: { kind: "once", runAt: "2026-12-04T09:00:00.000Z" },
      precheck: { kind: "script", entry: "check.sh" },
      precheckScript: '#!/bin/sh\nprintf \'{"trigger":false,"summary":"sh unmatched"}\\n\'\n',
    }).rule;
    const drySh = await h.engine.testPrecheck({ ruleId: shRule.id });
    assert.equal(drySh.outcome, "unmatched");
    assert.equal(drySh.runtime, "sh");
    assert.equal(drySh.summary, "sh unmatched");

    // Once rule unmatched records status='precheck_unmatched'.
    h.advanceMs(3_600_000);
    const onceRuns = await h.engine.reconcileDueRules();
    assert.equal(onceRuns.length, 1);
    assert.equal(onceRuns[0]?.status, "precheck_unmatched");
    assert.equal(onceRuns[0]?.importance, "silent");
    assert.equal(h.engine.getRule(shRule.id)?.state, "completed");

    // Deleting rule removes directory on disk.
    assert.ok(await h.engine.deleteRule(shRule.id));
    assert.ok(!existsSync(join(h.schedulesDir, shRule.id)));
  } finally {
    await h.close();
  }
});

test("precheck errors preserve stage/code/redacted reason and escalate to notify every 3 consecutive failures", async () => {
  const h = createHarness();
  try {
    const { rule } = h.engine.createRule({
      id: "err-escalation",
      title: "故障升级测试",
      prompt: "Should not wake on error",
      trigger: { kind: "interval", everySeconds: 60 },
      precheck: { kind: "script", entry: "precheck.py" },
      precheckScript: 'import sys\nsys.stderr.write("boom with SECRET_TOKEN_XYZ\\n")\nsys.exit(2)\n',
    });

    for (let i = 1; i <= 3; i++) {
      h.advanceMs(60_000);
      const runs = await h.engine.reconcileDueRules();
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, "failed");
      assert.equal(runs[0]?.error?.stage, "schedule.precheck.exec");
      assert.equal(runs[0]?.error?.code, 2);
      assert.ok(runs[0]?.error?.reason.includes("[redacted]"));
      assert.ok(!runs[0]?.error?.reason.includes("SECRET_TOKEN_XYZ"));
      assert.equal(runs[0]?.importance, i === 3 ? "notify" : "silent");
    }

    const updated = h.engine.getRule(rule.id)!;
    assert.equal(updated.precheckState?.consecutiveErrors, 3);
    assert.equal(updated.precheckState?.lastOutcome, "error");
    assert.equal(h.notifications.length, 0); // foregroundActive=true

    // Also test manual_now unmatched produces precheck_unmatched without modifying recurring nextRunAt.
    const { rule: manualRule } = h.engine.createRule({
      id: "manual-unmatched",
      title: "手动测试未命中",
      prompt: "Notify",
      trigger: { kind: "interval", everySeconds: 300 },
      precheck: { kind: "script", entry: "precheck.py" },
      precheckScript: 'print(\'{"trigger": false, "summary": "still idle"}\')\n',
    });
    const prevNext = manualRule.nextRunAt;
    const manualRun = await h.engine.runNow(manualRule.id);
    assert.equal(manualRun.status, "precheck_unmatched");
    assert.equal(manualRun.summary, "still idle");
    assert.equal(h.engine.getRule(manualRule.id)?.nextRunAt, prevNext);
  } finally {
    await h.close();
  }
});

test("precheck.description normalizes, persists to rule.json, survives reload, and updates without overwriting script", async () => {
  const h = createHarness();
  try {
    const longDesc = `  当 PR #42 的\n所有检查通过且无阻塞评论时触发  `;
    const { rule } = h.engine.createRule({
      id: "desc-roundtrip",
      title: "条件描述持久化",
      prompt: "Check status",
      trigger: { kind: "interval", everySeconds: 120 },
      precheck: {
        kind: "script",
        entry: "precheck.py",
        description: longDesc,
      },
      precheckScript: 'print(\'{"trigger": false, "summary": "ok"}\')\n',
    });

    assert.equal(rule.precheck?.description, "当 PR #42 的 所有检查通过且无阻塞评论时触发");
    const manifestPath = join(h.schedulesDir, rule.id, "rule.json");
    const manifestJson = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      precheck?: { description?: string };
    };
    assert.equal(
      manifestJson.precheck?.description,
      "当 PR #42 的 所有检查通过且无阻塞评论时触发",
    );

    const updated = h.engine.updateRule(rule.id, {
      precheck: {
        ...rule.precheck!,
        description: "当 CI 通过且至少有 1 个 approve 时触发",
      },
    });
    assert.equal(updated.precheck?.description, "当 CI 通过且至少有 1 个 approve 时触发");
    assert.equal(
      readFileSync(join(h.schedulesDir, rule.id, "precheck.py"), "utf8"),
      'print(\'{"trigger": false, "summary": "ok"}\')\n',
    );

    h.engine.syncFromDisk();
    assert.equal(
      h.engine.getRule(rule.id)?.precheck?.description,
      "当 CI 通过且至少有 1 个 approve 时触发",
    );

    const cleared = h.engine.updateRule(rule.id, {
      precheck: {
        ...updated.precheck!,
        description: "   ",
      },
    });
    assert.equal(cleared.precheck?.description, undefined);
  } finally {
    await h.close();
  }
});

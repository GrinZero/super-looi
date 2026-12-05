import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteRuntimeStore } from "../src/storage/sqlite.js";
import {
  WorkItemError,
  WorkItemStore,
  formatWorkItemsContextBlock,
} from "../src/work-items/index.js";

test("WorkItemStore persists items, criteria, sessions, and activities across SQLite restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-wi-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  let tick = 1000;
  const now = () => new Date(1_765_000_000_000 + tick++ * 1000);

  const db1 = new DatabaseSync(dbPath);
  try {
    const sqlite1 = new SqliteRuntimeStore(db1, { now });
    const store1 = new WorkItemStore(sqlite1.workItems, { now });
    const events: string[] = [];
    store1.subscribe((ev) => events.push(`${ev.kind}:${ev.workItemId}`));

    const created = store1.create({
      id: "wi_cloud_feature",
      title: "打通 Codex Cloud 多轮续聊",
      state: "in_progress",
      acceptanceCriteria: ["支持 exec --cloud 启动", "支持 resume 续聊"],
      sessions: [{ kind: "main_chat", id: "session_main_1", label: "主对话" }],
      nextAction: "用 video2rig 跑首轮验证",
    });

    assert.equal(created.state, "in_progress");
    assert.equal(created.acceptanceCriteria.length, 2);
    assert.equal(created.sessions.length, 1);
    assert.equal(created.activities.length, 1);
    assert.equal(created.activities[0]!.kind, "created");

    const criterionId = created.acceptanceCriteria[0]!.id;
    store1.toggleCriterion(created.id, criterionId, true, "codex-plugin.node.ts passed");
    store1.linkSession(created.id, {
      kind: "codex_cloud",
      id: "thread_cloud_99",
      environmentId: "asenvcfg_video2rig",
      environmentName: "video2rig",
    });
    // Re-linking the same (kind, id) updates metadata idempotently without duplicating the ref.
    store1.linkSession(created.id, {
      kind: "codex_cloud",
      id: "thread_cloud_99",
      label: "video2rig 主任务",
      url: "https://chatgpt.com/codex/tasks/thread_cloud_99",
    });
    store1.update(created.id, {
      state: "waiting_cloud",
      summary: "已向 video2rig 派发修复测试轮次",
      activityKind: "cloud_turn",
      activitySummary: "提交第 1 轮 Cloud 执行",
    });
    assert.ok(events.some((e) => e === "created:wi_cloud_feature"));
    assert.ok(events.some((e) => e === "updated:wi_cloud_feature"));
  } finally {
    db1.close();
  }

  // Reopen the SQLite file to verify full recovery after App restart.
  const db2 = new DatabaseSync(dbPath);
  try {
    const sqlite2 = new SqliteRuntimeStore(db2, { now });
    const store2 = new WorkItemStore(sqlite2.workItems, { now });
    const summaries = store2.list("active");
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.criteriaDone, 1);
    assert.equal(summaries[0]!.criteriaTotal, 2);
    assert.equal(summaries[0]!.latestActivitySummary, "提交第 1 轮 Cloud 执行");

    const full = store2.get("wi_cloud_feature")!;
    assert.equal(full.state, "waiting_cloud");
    assert.equal(full.sessions.length, 2);
    const cloudRef = full.sessions.find((s) => s.kind === "codex_cloud")!;
    assert.equal(cloudRef.id, "thread_cloud_99");
    assert.equal(cloudRef.environmentName, "video2rig");
    assert.equal(cloudRef.label, "video2rig 主任务");
    assert.equal(full.activities[0]!.summary, "提交第 1 轮 Cloud 执行");
    assert.ok(full.activities.some((a) => a.kind === "verification"));
    assert.ok(full.activities.some((a) => a.kind === "state_changed"));

    const block = store2.contextSummary();
    assert.ok(block.includes("wi_cloud_feature"));
    assert.ok(block.includes("codex_cloud:thread_cloud_99@video2rig"));
    assert.ok(block.includes("支持 resume 续聊"));
    assert.ok(!block.includes("支持 exec --cloud 启动"));
  } finally {
    db2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkItem state machine enforces valid transitions and prioritizes needs_user in context summary", () => {
  const db = new DatabaseSync(":memory:");
  let tick = 1;
  const now = () => new Date(1_765_000_100_000 + tick++ * 1000);
  try {
    const sqlite = new SqliteRuntimeStore(db, { now });
    const store = new WorkItemStore(sqlite.workItems, { now });

    const todoItem = store.create({ title: "待开始任务", state: "todo" });
    const blockedItem = store.create({
      title: "需要用户拍板的发布任务",
      state: "in_progress",
      acceptanceCriteria: ["确认版本号"],
    });
    store.update(blockedItem.id, {
      state: "needs_user",
      blocker: "请确认先发 alpha 还是等正式版",
      nextAction: "收到回复后触发发布",
    });

    const context = formatWorkItemsContextBlock(store.list("active"));
    const blockedPos = context.indexOf(blockedItem.id);
    const todoPos = context.indexOf(todoItem.id);
    assert.ok(blockedPos >= 0 && todoPos > blockedPos);
    assert.ok(context.includes("请确认先发 alpha 还是等正式版"));

    // Mark todoItem done, then verify invalid terminal transitions fail explicitly.
    const doneItem = store.update(todoItem.id, { state: "done" });
    assert.ok(doneItem.completedAt);
    assert.throws(
      () => store.update(doneItem.id, { state: "waiting_cloud" }),
      (error: unknown) =>
        error instanceof WorkItemError &&
        error.stage === "work_item.transition" &&
        error.code === "ERR_INVALID_WORK_ITEM_TRANSITION",
    );

    // Reopening from done -> in_progress is allowed and clears completedAt.
    const reopened = store.update(doneItem.id, { state: "in_progress" });
    assert.equal(reopened.completedAt, undefined);

    assert.equal(store.delete(reopened.id), true);
    assert.equal(store.get(reopened.id), undefined);
  } finally {
    db.close();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { WorkItemStore } from "@super-looi/runtime/work-items";
import { createWorkItemTools } from "../runtime/tools/work-item-tools.js";
import { createWorkItemsFacade } from "../runtime/work-items-facade.js";
import type { PluginController } from "../runtime/plugins/controller.js";

const parsePayload = (result: any) =>
  JSON.parse(result.content.find((part: any) => part.type === "text").text);

test("manage_work_item and list_work_items handle creation, linking, criteria, and check_only constraints", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const storage = new SqliteRuntimeStore(db);
    const store = new WorkItemStore(storage.workItems);
    const [listTool, manageTool] = createWorkItemTools({
      workItems: store,
      taskId: "task_fg_1",
      sessionId: "session_main_1",
      checkOnly: false,
    });

    const createdRes = await manageTool.execute("wi-1", {
      action: "create",
      title: "修复 Android 编译缓存命中",
      acceptanceCriteria: ["核查 Cargo 配置", "提交验证 PR"],
      session: {
        kind: "codex_cloud",
        id: "thread_cloud_abc",
        environmentId: "asenvcfg_looi",
        environmentName: "super-looi",
      },
      nextAction: "检查首轮测试结果",
    });
    assert.equal(createdRes.isError, false);
    const created = parsePayload(createdRes).item;
    assert.equal(created.state, "in_progress");
    assert.equal(created.sessions.length, 3);
    assert.ok(created.sessions.some((s: any) => s.kind === "main_chat" && s.id === "session_main_1"));
    assert.ok(created.sessions.some((s: any) => s.kind === "agent_run" && s.id === "task_fg_1"));
    assert.ok(created.sessions.some((s: any) => s.kind === "codex_cloud" && s.id === "thread_cloud_abc"));

    const criterionId = created.acceptanceCriteria[0].id;
    const toggled = await manageTool.execute("wi-2", {
      action: "toggle_criterion",
      id: created.id,
      criterionId,
      done: true,
      evidence: "kache stats 92%",
    });
    assert.equal(toggled.isError, false);
    assert.equal(parsePayload(toggled).item.acceptanceCriteria[0].done, true);

    const listed = parsePayload(await listTool.execute("wi-3", { filter: "active" }));
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].criteriaDone, 1);

    // Background check_only turn may add activity and advance status to waiting_cloud/needs_user/done,
    // while structural edits or creating new items are denied explicitly.
    const [, checkManage] = createWorkItemTools({
      workItems: store,
      taskId: "task_sched_1",
      checkOnly: true,
    });

    const deniedCreate = await checkManage.execute("wi-4", { action: "create", title: "Forbidden" });
    assert.equal(deniedCreate.isError, true);
    assert.equal(parsePayload(deniedCreate).error.code, "ERR_WORK_ITEM_CHECK_ONLY_DENIED");

    const allowedActivity = await checkManage.execute("wi-5", {
      action: "add_activity",
      id: created.id,
      activityKind: "cloud_turn",
      activitySummary: "巡检确认 Cloud 线程仍在运行",
    });
    assert.equal(allowedActivity.isError, false);

    const allowedStatus = await checkManage.execute("wi-6", {
      action: "update",
      id: created.id,
      state: "needs_user",
      blocker: "PR 需确认合并分支",
    });
    assert.equal(allowedStatus.isError, false);
    assert.equal(parsePayload(allowedStatus).item.state, "needs_user");

    // Invalid activityKind must fail explicitly instead of silently coercing
    const badKind = await manageTool.execute("wi-7", {
      action: "add_activity",
      id: created.id,
      activityKind: "bogus_kind",
      activitySummary: "Should fail",
    });
    assert.equal(badKind.isError, true);
    assert.equal(parsePayload(badKind).error.code, "ERR_INVALID_ARGUMENT");

    // Invalid extra session during update must fail before mutating the work item
    const beforeInvalidUpdate = store.get(created.id)!;
    const badUpdate = await manageTool.execute("wi-8", {
      action: "update",
      id: created.id,
      title: "Should not apply partially",
      session: { kind: "codex_cloud", id: "" },
    });
    assert.equal(badUpdate.isError, true);
    assert.equal(parsePayload(badUpdate).error.code, "ERR_INVALID_ARGUMENT");
    assert.equal(store.get(created.id)!.title, beforeInvalidUpdate.title);
  } finally {
    db.close();
  }
});

test("WorkItemsFacade enforces UI action guards and refreshes linked Codex Cloud status", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const storage = new SqliteRuntimeStore(db);
    const store = new WorkItemStore(storage.workItems);
    let guardChecks = 0;
    const fakeAction = {
      event_id: "evt_1",
      ui_session_id: "ui_1",
      kind: "tap" as const,
      captured_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const fakePlugins = {
      contribution: () => ({
        tools: [
          {
            name: "codex_cloud_status",
            label: "Codex Cloud Status",
            description: "status",
            parameters: {} as any,
            execute: async () => ({
              content: [{ type: "text" as const, text: "{}" }],
              details: {
                taskId: "thread_cloud_xyz",
                outcome: "ok",
                statusText: JSON.stringify({
                  status: "completed",
                  messages: ["All tests passed on branch main."],
                }),
              },
              isError: false,
            }),
          },
        ],
        skillPaths: [],
      }),
    } as unknown as PluginController;

    const facade = createWorkItemsFacade({
      store,
      plugins: fakePlugins,
      assertUiAction: () => {
        guardChecks += 1;
      },
    });

    const created = facade.create(
      {
        title: "检查云端构建结果",
        sessions: [{ kind: "codex_cloud", id: "thread_cloud_xyz", environmentName: "video2rig" }],
      },
      fakeAction,
    );
    facade.addCriterion(created.id, "构建成功", fakeAction);
    const refreshed = await facade.refreshCloudStatus(created.id, fakeAction);
    assert.equal(guardChecks, 3);
    assert.ok(refreshed.activities[0]!.summary.includes("completed"));
    assert.ok(refreshed.activities[0]!.summary.includes("All tests passed"));
  } finally {
    db.close();
  }
});

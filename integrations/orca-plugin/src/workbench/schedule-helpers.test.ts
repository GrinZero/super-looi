import { assert, test } from "orca/testing";
import {
  buildCreateInputFromDraft,
  buildUpdatePatchFromDraft,
  createEditScheduleFormDraft,
  createEmptyScheduleFormDraft,
  filterScheduleRules,
  filterScheduleRuns,
  formatDurationMs,
  formatRuleState,
  formatScheduleTrigger,
} from "./schedule-helpers.ts";
import type { MobileScheduleRule, MobileScheduleRunRecord } from "../generated/protocol.js";

const SAMPLE_RULE: MobileScheduleRule = {
  id: "daily-brief",
  title: "每日简报",
  prompt: "汇总今日日程和未读邮件",
  origin: "user",
  trigger: { kind: "cron", expr: "30 8 * * *" },
  executionPolicy: "check_only",
  enabled: true,
  state: "active",
  nextRunAt: "2026-12-10T00:30:00.000Z",
  chain: { rootRuleId: "daily-brief", followUpCount: 0, maxFollowUps: 3 },
  misfireGraceSeconds: 3600,
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
};

const SAMPLE_RUN: MobileScheduleRunRecord = {
  id: "run-1",
  ruleId: "daily-brief",
  ruleTitle: "每日简报",
  taskId: "task-99",
  triggerReason: "scheduled",
  scheduledFor: "2026-12-09T00:30:00.000Z",
  startedAt: "2026-12-09T00:30:01.000Z",
  finishedAt: "2026-12-09T00:30:06.500Z",
  status: "succeeded",
  sideEffectDispatched: false,
  summary: "今日 3 场会议，无紧急告警",
};

test("schedule helpers format triggers, states, durations, and filter rules/runs", () => {
  assert.equal(formatScheduleTrigger(SAMPLE_RULE.trigger), "每日 08:30");
  assert.equal(formatScheduleTrigger({ kind: "interval", everySeconds: 900 }), "每 15 分钟");
  assert.equal(formatRuleState(SAMPLE_RULE).label, "已启用");
  assert.equal(formatDurationMs(SAMPLE_RUN.startedAt, SAMPLE_RUN.finishedAt), "5.5 s");

  assert.equal(filterScheduleRules([SAMPLE_RULE], "active", "简报").length, 1);
  assert.equal(filterScheduleRules([SAMPLE_RULE], "paused", "").length, 0);
  assert.equal(filterScheduleRuns([SAMPLE_RUN], "succeeded", "会议").length, 1);
  assert.equal(filterScheduleRuns([SAMPLE_RUN], "failed", "").length, 0);
});

test("schedule form draft builds create and update payloads with optional precheck script", () => {
  const draft = {
    ...createEmptyScheduleFormDraft(),
    id: "pr-monitor",
    title: "PR 监控",
    prompt: "检查 PR 评论",
    triggerKind: "interval" as const,
    intervalMinutes: "10",
    precheckEnabled: true,
    precheckEntry: "check.py",
    precheckRuntime: "python3" as const,
    precheckScript: "print('{\"matched\": true}')",
  };
  const created = buildCreateInputFromDraft(draft);
  assert.equal(created.id, "pr-monitor");
  assert.deepEqual(created.trigger, { kind: "interval", everySeconds: 600 });
  assert.equal(created.precheck?.entry, "check.py");
  assert.equal(created.precheckScript, "print('{\"matched\": true}')");

  const editDraft = createEditScheduleFormDraft(SAMPLE_RULE);
  const patch = buildUpdatePatchFromDraft({ ...editDraft, precheckEnabled: false });
  assert.equal(patch.title, "每日简报");
  assert.equal(patch.precheck, null);

  // Default once timestamp uses local time and stays ~30 min in the future
  const onceDraft = {
    ...createEmptyScheduleFormDraft(),
    title: "一次性提醒",
    prompt: "提醒我",
    triggerKind: "once" as const,
  };
  const onceCreated = buildCreateInputFromDraft(onceDraft);
  assert.equal(onceCreated.trigger.kind, "once");
  if (onceCreated.trigger.kind === "once") {
    const deltaMs = Date.parse(onceCreated.trigger.runAt) - Date.now();
    assert.ok(deltaMs > 25 * 60_000 && deltaMs < 35 * 60_000, `Unexpected once delta: ${deltaMs}`);
  }
});

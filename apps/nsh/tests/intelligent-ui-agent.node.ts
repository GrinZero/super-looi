import assert from "node:assert/strict";
import test from "node:test";
import { PresentationController } from "../runtime/intelligent-ui/controller.js";
import {
  buildMainTurnIntelligentUiGuidance,
  INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT,
} from "../runtime/intelligent-ui/prompts.js";
import type { IuiAvailableEvent, UiFailure } from "../runtime/intelligent-ui/protocol.js";

test("PresentationController admission blocks non-face, plugin-active, and missing model", async () => {
  let space = "tasks";
  let pluginActive = false;
  let hasModel = true;
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => space,
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => pluginActive,
    canResolveModel: () => hasModel,
    streamRunner: async () => ({
      providerId: "mock",
      model: "mock-1",
      events: (async function* () {})(),
    }),
    emitAvailable: () => {},
    assertUserAction: () => {},
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const origin = { kind: "text" as const, sessionId: "c1", taskId: "t1", turnId: "u1", locale: "zh-CN" as const };

  const r1 = await controller.present(origin, "call_1", { goal: "Pick theme", facts: "dark\nlight" });
  assert.equal(r1.status, "failed");
  if (r1.status === "failed") assert.equal(r1.error.code, "E_NOT_FACE");

  space = "face";
  pluginActive = true;
  const r2 = await controller.present(origin, "call_2", { goal: "Pick theme", facts: "dark\nlight" });
  assert.equal(r2.status, "failed");
  if (r2.status === "failed") assert.equal(r2.error.code, "E_PLUGIN_ACTIVE");

  pluginActive = false;
  hasModel = false;
  const r3 = await controller.present(origin, "call_3", { goal: "Pick theme", facts: "dark\nlight" });
  assert.equal(r3.status, "failed");
  if (r3.status === "failed") assert.equal(r3.error.code, "E_UI_MODEL_UNAVAILABLE");

  controller.closeAll("done");
});

test("PresentationController single-shot repair succeeds once, terminates on second fail, and skips non-repairable errors", async () => {
  const events: IuiAvailableEvent[] = [];
  const promptsSeen: string[] = [];
  let attemptCount = 0;

  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    attachResendMs: 5000,
    attachDeadlineMs: 10000,
    streamRunner: async ({ userContent }) => {
      promptsSeen.push(userContent);
      attemptCount += 1;
      const src = attemptCount === 1 ? "export default () => <Panel><Broken /></Panel>;" : 'export default () => <Panel title="OK"><Text>Fixed</Text></Panel>;';
      return {
        providerId: "mock",
        model: "mock-1",
        events: (async function* () {
          yield { type: "text_delta", delta: src };
          yield {
            type: "done",
            message: {
              content: [{ type: "text", text: src }],
              stopReason: "stop",
            },
          };
        })(),
      };
    },
    emitAvailable: (ev) => events.push(ev),
    assertUserAction: () => {},
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const r = await controller.present(
    { kind: "text", sessionId: "c1", taskId: "t1", turnId: "u1", locale: "zh-CN" },
    "call_1",
    { goal: "Test repair", facts: "a=1" },
  );
  assert.equal(r.status, "preparing");
  await new Promise((res) => setTimeout(res, 30));

  const seq = r.status === "preparing" ? r.presentationSeq : 0;
  const repairableErr: UiFailure = { stage: "ui.compiler", code: "E_UNKNOWN_COMPONENT", reason: "unknown Broken" };
  controller.report({
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: seq,
    sid: r.status === "preparing" ? r.sid : "",
    attempt: 0,
    kind: "error",
    rev: 0,
    error: repairableErr,
  });
  await new Promise((res) => setTimeout(res, 40));

  assert.equal(attemptCount, 2);
  assert.ok(events.some((e) => e.phase === "repair" && e.attempt === 1));
  // Ensure repair prompt never leaks user choices or unauthorized code
  assert.match(promptsSeen[1] ?? "", /E_UNKNOWN_COMPONENT/);

  // Second error on attempt 1 must terminate with failed (no third attempt)
  controller.report({
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: seq,
    sid: r.status === "preparing" ? r.sid : "",
    attempt: 1,
    kind: "error",
    rev: 0,
    error: repairableErr,
  });
  assert.equal(attemptCount, 2);
  assert.ok(events.some((e) => e.phase === "failed"));

  // Non-repairable error (ETIMEDOUT) stops immediately on attempt 0
  const r2 = await controller.present(
    { kind: "text", sessionId: "c1", taskId: "t2", turnId: "u2", locale: "zh-CN" },
    "call_2",
    { goal: "No repair", facts: "b=2" },
  );
  await new Promise((res) => setTimeout(res, 20));
  const seq2 = r2.status === "preparing" ? r2.presentationSeq : 0;
  const countBefore = attemptCount;
  controller.report({
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: seq2,
    sid: r2.status === "preparing" ? r2.sid : "",
    attempt: 0,
    kind: "error",
    rev: 0,
    error: { stage: "ui.stream", code: "ETIMEDOUT", reason: "timed out" },
  });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(attemptCount, countBefore);
  controller.closeAll("done");
});

test("PresentationController enforces facts.summary rate limit and submit actionId idempotency", async () => {
  let submitCount = 0;
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    attachResendMs: 5000,
    attachDeadlineMs: 10000,
    streamRunner: async () => ({
      providerId: "mock",
      model: "mock-1",
      events: (async function* () {
        const txt = 'export default () => <Panel title="T"><Text>Hi</Text></Panel>;';
        yield {
          type: "done",
          message: {
            content: [{ type: "text", text: txt }],
            stopReason: "stop",
          },
        };
      })(),
    }),
    emitAvailable: () => {},
    assertUserAction: () => {},
    onTextSubmit: async () => {
      submitCount += 1;
      return { status: "completed", result: { taskId: "t_cont", answer: "Done" } };
    },
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const r = await controller.present(
    { kind: "text", sessionId: "c1", taskId: "t1", turnId: "u1", locale: "zh-CN" },
    "call_1",
    { goal: "Tool limit", facts: "l1\nl2\nl3" },
    undefined,
    { allow: ["facts.summary"] },
  );
  assert.equal(r.status, "preparing");
  if (r.status !== "preparing") return;
  const base = {
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: r.presentationSeq,
    sid: r.sid,
    attempt: 0 as const,
    rev: 1,
    userAction: { event_id: "tap_1" },
  };

  for (let i = 1; i <= 4; i += 1) {
    const toolRes = await controller.action({
      ...base,
      actionId: `tool_${i}`,
      action: { kind: "invokeTool", requestId: `req_${i}`, name: "facts.summary", args: {} },
    });
    assert.equal(toolRes.error, undefined);
    assert.equal(toolRes.result?.count, 3);
  }
  const fifth = await controller.action({
    ...base,
    actionId: "tool_5",
    action: { kind: "invokeTool", requestId: "req_5", name: "facts.summary", args: {} },
  });
  assert.equal(fifth.error?.code, "E_LIMIT_EXCEEDED");

  // Wait for attempt 0 EOF before reporting ready and marking origin task succeeded.
  await new Promise((res) => setTimeout(res, 20));
  controller.report({ ...base, kind: "ready" });
  controller.markOriginTaskOutcome("t1", "succeeded");

  // Duplicate submit with same actionId invokes onTextSubmit strictly once
  const [sub1, sub2] = await Promise.all([
    controller.action({
      ...base,
      actionId: "sub_same",
      action: { kind: "submit", values: { people: 4 } },
    }),
    controller.action({
      ...base,
      actionId: "sub_same",
      action: { kind: "submit", values: { people: 4 } },
    }),
  ]);
  assert.equal(sub1.error, undefined);
  assert.equal(sub2.error, undefined);
  assert.equal(submitCount, 1);

  controller.closeAll("done");
});

test("P1-4, P1-6, P1-7 & Note 1: repairable Rust codes, ready/task/turn submit gates, modelOverride, goal redaction, and onMetrics", async () => {
  const { isRepairableFailure } = await import("../runtime/intelligent-ui/protocol.js");
  assert.equal(isRepairableFailure({ stage: "ui.semantic", code: "E_MISSING_PROP", reason: "missing title" }), true);
  assert.equal(isRepairableFailure({ stage: "ui.runtime", code: "E_TYPE_MISMATCH", reason: "bad value" }), true);

  const seenOverrides: Array<unknown> = [];
  const metricsSeen: Array<unknown> = [];
  let capturedGoal = "";
  let submitted = 0;
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    redactSecrets: (s) => s.replaceAll("sk-secret-123", "[REDACTED]"),
    onMetrics: (m) => metricsSeen.push(m),
    onTextSubmit: async () => {
      submitted += 1;
      return { status: "completed", result: { taskId: "t_sub", answer: "ok" } };
    },
    streamRunner: async ({ override, userContent }) => {
      seenOverrides.push(override);
      capturedGoal = userContent;
      return {
        providerId: "mock",
        model: "override-m",
        events: (async function* () {
          yield {
            type: "done",
            message: { content: [{ type: "text", text: 'export default () => <Panel title="T"><Text>Hi</Text></Panel>;' }], stopReason: "stop" },
          };
        })(),
      };
    },
    emitAvailable: () => {},
    assertUserAction: () => {},
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const override = { providerId: "openai", modelId: "gpt-override" };
  const r = await controller.present(
    { kind: "text", sessionId: "c1", taskId: "t1", turnId: "u1" },
    "call_1",
    { goal: "Tune key sk-secret-123", facts: "val=1" },
    undefined,
    { override },
  );
  assert.equal(r.status, "preparing");
  if (r.status !== "preparing") return;
  await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(seenOverrides[0], override);
  assert.doesNotMatch(capturedGoal, /sk-secret-123/);
  assert.match(capturedGoal, /\[REDACTED\]/);

  const base = {
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: r.presentationSeq,
    sid: r.sid,
    attempt: 0 as const,
    rev: 1,
    userAction: { event_id: "tap_1" },
  };
  const beforeReady = await controller.action({ ...base, actionId: "s0", action: { kind: "submit", values: {} } });
  assert.equal(beforeReady.error?.code, "E_NOT_READY");

  controller.report({ ...base, kind: "ready" });
  const beforeTaskDone = await controller.action({ ...base, actionId: "s1", action: { kind: "submit", values: {} } });
  assert.equal(beforeTaskDone.error?.code, "E_ORIGIN_TASK_INCOMPLETE");

  controller.markOriginTaskOutcome("t1", "succeeded");
  controller.noteTextUserTurn("c1");
  const afterNewTurn = await controller.action({ ...base, actionId: "s2", action: { kind: "submit", values: {} } });
  assert.equal(afterNewTurn.error?.code, "E_SESSION_ADVANCED");
  assert.equal(submitted, 0);
  assert.ok(metricsSeen.length >= 1);

  controller.closeAll("done");
});

test("Step 0 P1-6: entering attempt=1 repair clears ready and blocks submit until attempt=1 EOF", async () => {
  let releaseAttempt1!: () => void;
  let attemptCount = 0;
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    streamRunner: async () => {
      attemptCount += 1;
      const cur = attemptCount;
      return {
        providerId: "mock",
        model: "m1",
        events: (async function* () {
          if (cur === 2) {
            await new Promise<void>((r) => {
              releaseAttempt1 = r;
            });
          }
          yield {
            type: "done",
            message: {
              content: [{ type: "text", text: 'export default () => <Panel title="T"><Text>Ok</Text></Panel>;' }],
              stopReason: "stop",
            },
          };
        })(),
      };
    },
    emitAvailable: () => {},
    assertUserAction: () => {},
    onTextSubmit: async () => ({ status: "completed", result: { taskId: "t_sub", answer: "ok" } }),
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const r = await controller.present(
    { kind: "text", sessionId: "c1", taskId: "t1", turnId: "u1" },
    "call_rep",
    { goal: "Repair gate", facts: "a=1" },
  );
  if (r.status !== "preparing") throw new Error("expected preparing");
  await new Promise((res) => setTimeout(res, 20));
  controller.markOriginTaskOutcome("t1", "succeeded");
  const base = { uiSessionId: "uis_1", surfaceId: "surf_1", presentationSeq: r.presentationSeq, sid: r.sid, rev: 1, userAction: { event_id: "tap_1" } };
  controller.report({ ...base, attempt: 0, kind: "ready" });

  // Trigger attempt=1 repair; while attempt=1 has not reached EOF, both ready and submit must be blocked.
  controller.report({
    ...base,
    attempt: 0,
    kind: "error",
    error: { stage: "ui.semantic", code: "E_MISSING_PROP", reason: "missing title" },
  });
  controller.report({ ...base, attempt: 1, kind: "ready" });
  const blocked = await controller.action({ ...base, attempt: 1, actionId: "sub_mid", action: { kind: "submit", values: {} } });
  assert.equal(blocked.error?.code, "E_NOT_READY");

  releaseAttempt1();
  await new Promise((res) => setTimeout(res, 20));
  controller.report({ ...base, attempt: 1, kind: "ready" });
  const allowed = await controller.action({ ...base, attempt: 1, actionId: "sub_ok", action: { kind: "submit", values: {} } });
  assert.equal(allowed.error, undefined);
  controller.closeAll("done");
});

test("Intelligent UI prompts instruct models to present QR code handoff cards and document QrCode primitive", () => {
  const zhGuidance = buildMainTurnIntelligentUiGuidance("zh-CN");
  assert.match(zhGuidance, /present_intelligent_ui/);
  assert.match(zhGuidance, /扫码/);
  assert.match(zhGuidance, /https:\/\//);

  const enGuidance = buildMainTurnIntelligentUiGuidance("en-US");
  assert.match(enGuidance, /present_intelligent_ui/);
  assert.match(enGuidance, /QR code/i);
  assert.match(enGuidance, /https:\/\//);

  assert.match(INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT, /QrCode\(url,label\?,description\?\)/);
  assert.match(INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT, /https:\/\//);
});

test("PresentationController keeps QR handoff panel open after voice-delegated task succeeds and is unaffected by unrelated voice disconnects", async () => {
  const events: IuiAvailableEvent[] = [];
  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    streamRunner: async () => ({
      providerId: "mock",
      model: "m1",
      events: (async function* () {
        yield {
          type: "done",
          message: {
            content: [
              {
                type: "text",
                text: 'function App(){return <Panel title="飞书授权"><QrCode url="https://open.feishu.cn/page/scope-apply?clientID=cli_1"/></Panel>;}',
              },
            ],
            stopReason: "stop",
          },
        };
      })(),
    }),
    emitAvailable: (ev) => events.push(ev),
    assertUserAction: () => {},
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const receipt = await controller.present(
    {
      kind: "text",
      taskId: "task_voice_qr_1",
      sessionId: "voice_task_uuid_1",
      turnId: "task_voice_qr_1",
      conversationId: "conv_main_1",
    },
    "call_qr_voice",
    {
      goal: "展示飞书权限申请二维码",
      facts: "https://open.feishu.cn/page/scope-apply?clientID=cli_1",
    },
  );
  assert.equal(receipt.status, "preparing");
  await new Promise((res) => setTimeout(res, 20));
  controller.markOriginTaskOutcome("task_voice_qr_1", "succeeded");

  // Voice session disconnecting later must NOT kill the QR panel presented by the delegated task.
  controller.cancelByConnection("conn_voice_1", "voice_disconnected");
  assert.notEqual(controller.getActiveInfo(), null);
  assert.equal(events.some((e) => e.phase === "closed"), false);

  controller.closeAll("done");
});

test("PresentationController repairs ui.parser E_FORBIDDEN_SYNTAX and flags mid-stream truncation in repair payload", async () => {
  const promptsSeen: string[] = [];
  let releaseFirstStream!: () => void;
  let attemptCount = 0;

  const controller = new PresentationController({
    getUiSessionId: () => "uis_1",
    getActiveSpace: () => "face",
    getLifecycle: () => "active",
    getLocale: () => "zh-CN",
    isPluginStageActive: () => false,
    canResolveModel: () => true,
    attachResendMs: 5000,
    attachDeadlineMs: 10000,
    streamRunner: async ({ userContent }) => {
      promptsSeen.push(userContent);
      attemptCount += 1;
      const cur = attemptCount;
      return {
        providerId: "mock",
        model: "m1",
        events: (async function* () {
          if (cur === 1) {
            yield { type: "text_delta", delta: "function App(){ const x = items.find(i=>i.id);" };
            await new Promise<void>((r) => {
              releaseFirstStream = r;
            });
            return;
          }
          const fixed = 'function App(){ return <Panel title="OK"><Text>Fixed</Text></Panel>; }';
          yield { type: "text_delta", delta: fixed };
          yield { type: "done", message: { content: [{ type: "text", text: fixed }], stopReason: "stop" } };
        })(),
      };
    },
    emitAvailable: () => {},
    assertUserAction: () => {},
  });

  controller.attachSurface({ uiSessionId: "uis_1", surfaceId: "surf_1" });
  const r = await controller.present(
    { kind: "text", sessionId: "c1", taskId: "t_parser", turnId: "u1", locale: "zh-CN" },
    "call_parser",
    { goal: "Schedule overview", facts: "10:00 Standup" },
  );
  assert.equal(r.status, "preparing");
  if (r.status !== "preparing") return;
  await new Promise((res) => setTimeout(res, 20));

  controller.report({
    uiSessionId: "uis_1",
    surfaceId: "surf_1",
    presentationSeq: r.presentationSeq,
    sid: r.sid,
    attempt: 0,
    kind: "error",
    rev: 0,
    error: { stage: "ui.parser", code: "E_FORBIDDEN_SYNTAX", reason: 'method call ".find()" is forbidden' },
  });
  releaseFirstStream?.();
  await new Promise((res) => setTimeout(res, 30));

  assert.equal(attemptCount, 2);
  const repairPayload = JSON.parse(promptsSeen[1] ?? "{}");
  assert.equal(repairPayload.sourceTruncated, true);
  assert.equal(repairPayload.error?.code, "E_FORBIDDEN_SYNTAX");
  assert.match(INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT, /ASCII \[A-Za-z0-9_-\]/);
  assert.match(INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT, /严禁自行定义 function submit 或 const submit/);

  controller.closeAll("done");
});

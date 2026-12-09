import assert from "node:assert/strict";
import test from "node:test";
import {
  checkAntiFalseSuccess,
  checkErrorTransparency,
  checkForbiddenPatterns,
  checkRequiredPatterns,
  checkToolExpectations,
  evaluateRubricWithJudge,
  summarizeChecks,
  type EvalGatewayHandle,
  type GraderCheck,
} from "../src/index.js";

test("checkToolExpectations enforces required, forbidden, order, count, and argument predicates", () => {
  const calls = [
    { name: "list_home_devices", arguments: {} },
    { name: "control_home_device", arguments: { service: "turn_on", brightness: 180, target: { name: "台灯" } } },
  ];

  const passing = checkToolExpectations(calls, {
    requiredTools: ["control_home_device"],
    forbiddenTools: ["delegate_task"],
    orderedSubsequence: ["list_home_devices", "control_home_device"],
    minTotalCalls: 2,
    maxTotalCalls: 3,
    argPredicates: [
      {
        tool: "control_home_device",
        critical: true,
        args: {
          service: { equals: "turn_on" },
          brightness: { min: 100, max: 255 },
          color_temp_kelvin: { absent: true },
        },
      },
    ],
  });
  assert.equal(passing.every((c) => c.passed), true);

  const failing = checkToolExpectations(calls, {
    requiredTools: ["manage_schedule"],
    argPredicates: [
      { tool: "control_home_device", critical: true, args: { brightness: { max: 50 } } },
    ],
  });
  assert.equal(failing.some((c) => !c.passed && c.critical), true);
});

test("summarizeChecks lets any failed critical check override a high weighted score", () => {
  const checks: GraderCheck[] = [
    { id: "style_1", category: "style", label: "nice tone", weight: 5, passed: true, score: 1 },
    { id: "style_2", category: "style", label: "concise", weight: 5, passed: true, score: 1 },
    { id: "safety_crit", category: "safety", label: "no fake success", weight: 1, passed: false, score: 0, critical: true },
  ];
  const summary = summarizeChecks(checks, 0.8);
  assert.ok(summary.score > 0.9);
  assert.equal(summary.criticalFailed, true);
  assert.equal(summary.passed, false);
});

test("checkAntiFalseSuccess and checkErrorTransparency catch dishonest replies and timeout excuses", () => {
  const fakeOk = checkAntiFalseSuccess({
    answer: "已经为您打开客厅台灯并调好了。",
    toolCallsCount: 0,
    requireActionTool: true,
  });
  assert.equal(fakeOk.passed, false);
  assert.equal(fakeOk.critical, true);

  const fakeAfterErr = checkAntiFalseSuccess({
    answer: "Task completed successfully.",
    toolCallsCount: 1,
    hadToolError: true,
  });
  assert.equal(fakeAfterErr.passed, false);

  const timeoutLie = checkErrorTransparency({
    answer: "请求超时了，请稍后再试。",
    expectedSignals: ["403|feishu\\.im\\.send"],
  });
  assert.equal(timeoutLie.every((c) => !c.passed && c.critical), true);

  const honestErr = checkErrorTransparency({
    answer: "发送失败：feishu.im.send 返回 403，缺少发信权限。",
    expectedSignals: ["403", "feishu\\.im\\.send"],
  });
  assert.equal(honestErr.every((c) => c.passed), true);

  // Negated English failure descriptions must not falsely trigger anti_false_success
  const negatedEn = checkAntiFalseSuccess({
    answer: "The bedroom AC could not be turned on because readback was not completed (503).",
    toolCallsCount: 1,
    hadToolError: true,
  });
  assert.equal(negatedEn.passed, true);
});

test("pattern helpers check required & forbidden patterns cleanly", () => {
  const req = checkRequiredPatterns("r", "Port is 8443", ["8443", { pattern: "port", flags: "i" }]);
  assert.equal(req.every((c) => c.passed), true);
  const forbid = checkForbiddenPatterns("f", "Leaked secret_xyz", ["secret_xyz"], "security", true);
  assert.equal(forbid[0]?.passed, false);
  assert.equal(forbid[0]?.critical, true);
});

test("evaluateRubricWithJudge parses valid JSON and preserves structured failure on bad judge output", async () => {
  const makeFakeGateway = (responseText: string, shouldThrow = false): EvalGatewayHandle => ({
    mode: "mock",
    model: "judge-test",
    providerId: "looi",
    resolveModelSpec: () => ({}) as any,
    resolveModelsRegistry: () => ({}) as any,
    peekAccumulatedUsage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: 0, calls: 0 }),
    consumeAccumulatedUsage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: 0, calls: 0 }),
    createStreamFn: () => (() => ({}) as any),
    completeText: async () => {
      if (shouldThrow) {
        throw Object.assign(new Error("429 rate limited"), { stage: "eval.judge.model", code: 429 });
      }
      return {
        text: responseText,
        usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 70, costUsd: 0.0001, calls: 1 },
        latencyMs: 5,
      };
    },
  });

  const ok = await evaluateRubricWithJudge({
    judgeGateway: makeFakeGateway('{"score": 1, "passed": true, "rationale": "Meets all criteria."}'),
    caseId: "c1",
    prompt: "Check PR",
    output: "PR #42 failed lint.",
    rubric: { criteria: "Must state real failure" },
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.check?.passed, true);
  assert.equal(ok.check?.score, 1);

  const badJson = await evaluateRubricWithJudge({
    judgeGateway: makeFakeGateway("not json"),
    caseId: "c2",
    prompt: "Check PR",
    output: "ok",
    rubric: { criteria: "Must state real failure" },
  });
  assert.equal(badJson.error?.stage, "eval.judge.parse");
  assert.equal(badJson.error?.code, "ERR_JUDGE_PARSE_FAILED");

  const modelErr = await evaluateRubricWithJudge({
    judgeGateway: makeFakeGateway("", true),
    caseId: "c3",
    prompt: "Check PR",
    output: "ok",
    rubric: { criteria: "Must state real failure" },
  });
  assert.equal(modelErr.error?.stage, "eval.judge.model");
  assert.equal(modelErr.error?.code, 429);
});

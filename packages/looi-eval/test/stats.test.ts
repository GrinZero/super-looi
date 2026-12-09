import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateCaseTrials,
  aggregateSuiteResults,
  compareEvalRuns,
  mcnemarExactPValue,
  pairedBootstrapCi,
  passAtK,
  passPowK,
  percentiles,
  wilsonInterval,
  type EvalRunReport,
  type EvalTrialResult,
} from "../src/index.js";

test("combinatorial pass@k and tau-bench pass^k satisfy exact closed-form values", () => {
  // n=5, c=2, k=1 => 2/5 = 0.4
  assert.ok(Math.abs(passAtK(5, 2, 1) - 0.4) < 1e-12);
  // n=5, c=2, k=2 => 1 - C(3,2)/C(5,2) = 1 - 3/10 = 0.7
  assert.ok(Math.abs(passAtK(5, 2, 2) - 0.7) < 1e-12);
  // n=5, c=2, k=4 => n-c=3 < k => guaranteed >= 1 success = 1.0
  assert.equal(passAtK(5, 2, 4), 1);
  assert.equal(passAtK(5, 0, 3), 0);
  assert.equal(passAtK(0, 0, 1), 0);

  // pass^k = (c/n)^k
  assert.ok(Math.abs(passPowK(5, 4, 3) - Math.pow(0.8, 3)) < 1e-12);
  assert.equal(passPowK(5, 5, 4), 1);
  assert.equal(passPowK(5, 0, 2), 0);
});

test("wilsonInterval and percentiles handle boundaries and small samples accurately", () => {
  const zero = wilsonInterval(0, 10);
  assert.equal(zero.low, 0);
  assert.ok(zero.high > 0.25 && zero.high < 0.35);

  const full = wilsonInterval(80, 80);
  assert.ok(full.low > 0.94 && full.low < 0.96);
  assert.equal(full.high, 1);

  const dist = percentiles([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(dist.min, 10);
  assert.equal(dist.p50, 50);
  assert.equal(dist.p95, 100);
  assert.equal(dist.max, 100);
  assert.equal(dist.mean, 55);
});

test("mcnemarExactPValue matches exact two-sided binomial p-values and resists overflow for large N", () => {
  assert.equal(mcnemarExactPValue(0, 0), 1);
  // b=0, c=6: 2 * (0.5)^6 = 2/64 = 0.03125
  assert.ok(Math.abs(mcnemarExactPValue(0, 6) - 0.03125) < 1e-6);
  // Symmetric: b=6, c=0 == b=0, c=6
  assert.equal(mcnemarExactPValue(6, 0), mcnemarExactPValue(0, 6));
  // Balanced: b=10, c=10 => 1
  assert.equal(mcnemarExactPValue(10, 10), 1);
  // Large N without factorial Infinity overflow (b=40, c=80 => p << 0.001)
  const largeP = mcnemarExactPValue(40, 80);
  assert.ok(Number.isFinite(largeP) && largeP > 0 && largeP < 0.001);
});

test("pairedBootstrapCi is deterministic with fixed seed", () => {
  const a = pairedBootstrapCi([0.1, 0.2, 0.0, -0.05, 0.15, 0.25]);
  const b = pairedBootstrapCi([0.1, 0.2, 0.0, -0.05, 0.15, 0.25]);
  assert.deepEqual(a, b);
  assert.ok(a.low <= a.meanDelta && a.meanDelta <= a.high);
});

function makeTrial(caseId: string, trialIndex: number, passed: boolean, score: number, criticalFailed = false): EvalTrialResult {
  return {
    caseId,
    suite: "demo",
    trialIndex,
    passed,
    score,
    criticalFailed,
    checks: [],
    latencyMs: 12,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120, costUsd: 0.001, calls: 1 },
  };
}

function makeReport(runId: string, model: string, casePairs: Array<[string, boolean, number, boolean?]>): EvalRunReport {
  const aggs = casePairs.map(([id, passed, score, crit]) =>
    aggregateCaseTrials({
      caseId: id,
      suite: "demo",
      title: id,
      tags: ["zh-CN"],
      trialResults: [makeTrial(id, 0, passed, score, Boolean(crit))],
    }),
  );
  const suiteSummary = aggregateSuiteResults({
    suite: "demo",
    title: "Demo",
    trialsPerCase: 1,
    caseAggregates: aggs,
  });
  return {
    schemaVersion: 1,
    runId,
    createdAt: "2026-12-08T10:00:00.000Z",
    mode: "replay",
    model,
    trialsPerCase: 1,
    durationMs: 100,
    overall: {
      suites: 1,
      cases: suiteSummary.cases,
      totalTrials: suiteSummary.totalTrials,
      totalPasses: suiteSummary.totalPasses,
      criticalFailures: suiteSummary.criticalFailures,
      passRate: suiteSummary.passRate,
      passAt1: suiteSummary.passAt1,
      passAtK: suiteSummary.passAtK,
      passPowK: suiteSummary.passPowK,
      wilson95: suiteSummary.wilson95,
      meanScore: suiteSummary.meanScore,
      latency: suiteSummary.latency,
      usage: suiteSummary.usage,
    },
    suites: [suiteSummary],
  };
}

test("compareEvalRuns detects statistically significant regression and blocks gates", () => {
  const cases = Array.from({ length: 10 }, (_, i) => `c${i + 1}`);
  const baseline = makeReport(
    "base",
    "gpt-5.4",
    cases.map((id) => [id, true, 1.0, false]),
  );
  // 7 regressions out of 10 (b=7, c=0 => exact p = 0.015625 <= 0.05) + 1 critical failure
  const candidate = makeReport(
    "cand",
    "small-model",
    cases.map((id, idx) => [id, idx >= 7, idx >= 7 ? 1.0 : 0.2, idx === 0]),
  );

  const cmp = compareEvalRuns(baseline, candidate, {
    maxPassRateDrop: 0.05,
    maxScoreDrop: 0.05,
    maxCriticalFailures: 0,
    maxMcnemarPValueForRegression: 0.05,
  });

  assert.equal(cmp.gatePassed, false);
  assert.equal(cmp.overall.discordantB, 7);
  assert.equal(cmp.overall.discordantC, 0);
  assert.ok(cmp.overall.mcnemarPValue < 0.02);
  assert.equal(cmp.regressedCases.length, 7);
  assert.ok(cmp.gateViolations.some((v) => v.gate === "maxPassRateDrop"));
  assert.ok(cmp.gateViolations.some((v) => v.gate === "maxCriticalFailures"));
  assert.ok(cmp.gateViolations.some((v) => v.gate === "significantMcNemarRegression"));

  // Subset candidate compared against multi-suite baseline aligns overall delta to commonSuites
  const multiSuiteBase: EvalRunReport = {
    ...baseline,
    overall: { ...baseline.overall, suites: 2, cases: 20, totalTrials: 20, totalPasses: 10, passRate: 0.5, meanScore: 0.5 },
    suites: [
      ...baseline.suites,
      { ...baseline.suites[0]!, suite: "other-suite", totalPasses: 0, passRate: 0, meanScore: 0 },
    ],
  };
  const subsetCmp = compareEvalRuns(multiSuiteBase, baseline);
  assert.equal(subsetCmp.overall.passRateDelta, 0);
  assert.equal(subsetCmp.overall.scoreDelta, 0);
});

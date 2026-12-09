import { mcnemarExactPValue, pairedBootstrapCi } from "./stats.js";
import type {
  CaseComparisonDelta,
  EvalComparisonReport,
  EvalRunReport,
  RegressionGateConfig,
  RegressionGateViolation,
  SuiteComparisonDelta,
} from "./types.js";

/**
 * Compares baseline vs candidate evaluation runs with paired McNemar exact p-value,
 * deterministic paired bootstrap 95% CI, and configurable regression gates aligned on matched suites.
 */
export function compareEvalRuns(
  baseline: EvalRunReport,
  candidate: EvalRunReport,
  gates: RegressionGateConfig = {},
): EvalComparisonReport {
  const baseSuites = new Map(baseline.suites.map((s) => [s.suite, s]));
  const candSuites = new Map(candidate.suites.map((s) => [s.suite, s]));
  const commonSuites = [...candSuites.keys()].filter((id) => baseSuites.has(id)).sort();

  const suiteDeltas: SuiteComparisonDelta[] = [];
  const allRegressed: CaseComparisonDelta[] = [];
  const allImproved: CaseComparisonDelta[] = [];
  const overallScoreDiffs: number[] = [];
  const overallPassDiffs: number[] = [];
  let overallB = 0;
  let overallC = 0;
  let baseMatchedCost = 0;
  let candMatchedCost = 0;
  let matchedCandCritical = 0;

  for (const suiteId of commonSuites) {
    const base = baseSuites.get(suiteId)!;
    const cand = candSuites.get(suiteId)!;
    const baseCases = new Map(base.caseAggregates.map((c) => [c.caseId, c]));
    const candCases = new Map(cand.caseAggregates.map((c) => [c.caseId, c]));

    let b = 0;
    let c = 0;
    const scoreDiffs: number[] = [];
    let matchedCases = 0;

    for (const [caseId, candAgg] of candCases) {
      const baseAgg = baseCases.get(caseId);
      if (!baseAgg) continue;
      matchedCases++;
      const scoreDelta = Number((candAgg.meanScore - baseAgg.meanScore).toFixed(4));
      const passRateDelta = Number((candAgg.passRate - baseAgg.passRate).toFixed(4));
      scoreDiffs.push(scoreDelta);
      overallScoreDiffs.push(scoreDelta);
      overallPassDiffs.push(passRateDelta);
      if (candAgg.criticalFailures > 0) matchedCandCritical += candAgg.criticalFailures;

      const pairedTrials = Math.min(baseAgg.trialResults.length, candAgg.trialResults.length);
      for (let i = 0; i < pairedTrials; i++) {
        const bp = baseAgg.trialResults[i]?.passed ?? false;
        const cp = candAgg.trialResults[i]?.passed ?? false;
        if (bp && !cp) b++;
        else if (!bp && cp) c++;
      }

      if (passRateDelta < -0.0001 || scoreDelta < -0.05) {
        allRegressed.push({
          suite: suiteId,
          caseId,
          title: candAgg.title,
          baselinePassRate: baseAgg.passRate,
          candidatePassRate: candAgg.passRate,
          passRateDelta,
          baselineScore: baseAgg.meanScore,
          candidateScore: candAgg.meanScore,
          scoreDelta,
          status: "regressed",
        });
      } else if (passRateDelta > 0.0001 || scoreDelta > 0.05) {
        allImproved.push({
          suite: suiteId,
          caseId,
          title: candAgg.title,
          baselinePassRate: baseAgg.passRate,
          candidatePassRate: candAgg.passRate,
          passRateDelta,
          baselineScore: baseAgg.meanScore,
          candidateScore: candAgg.meanScore,
          scoreDelta,
          status: "improved",
        });
      }
    }

    overallB += b;
    overallC += c;
    baseMatchedCost += base.usage.costUsd;
    candMatchedCost += cand.usage.costUsd;
    suiteDeltas.push({
      suite: suiteId,
      matchedCases,
      baselinePassRate: base.passRate,
      candidatePassRate: cand.passRate,
      passRateDelta: Number((cand.passRate - base.passRate).toFixed(4)),
      baselineScore: base.meanScore,
      candidateScore: cand.meanScore,
      scoreDelta: Number((cand.meanScore - base.meanScore).toFixed(4)),
      discordantB: b,
      discordantC: c,
      mcnemarPValue: mcnemarExactPValue(b, c),
      bootstrapScoreDelta95: pairedBootstrapCi(scoreDiffs),
      p95LatencyDeltaMs: Number((cand.latency.p95 - base.latency.p95).toFixed(2)),
      costDeltaUsd: Number((cand.usage.costUsd - base.usage.costUsd).toFixed(6)),
    });
  }

  const avg = (arr: readonly number[]) =>
    arr.length > 0 ? Number((arr.reduce((x, y) => x + y, 0) / arr.length).toFixed(4)) : 0;
  const fullOverlap =
    commonSuites.length === baseline.suites.length && commonSuites.length === candidate.suites.length;
  const passRateDelta = fullOverlap
    ? Number((candidate.overall.passRate - baseline.overall.passRate).toFixed(4))
    : avg(overallPassDiffs);
  const scoreDelta = fullOverlap
    ? Number((candidate.overall.meanScore - baseline.overall.meanScore).toFixed(4))
    : avg(overallScoreDiffs);
  const critActual = fullOverlap ? candidate.overall.criticalFailures : matchedCandCritical;
  const mcnemarP = mcnemarExactPValue(overallB, overallC);

  const violations: RegressionGateViolation[] = [];
  if (gates.maxPassRateDrop !== undefined && -passRateDelta > gates.maxPassRateDrop) {
    violations.push({
      gate: "maxPassRateDrop",
      actual: Number((-passRateDelta).toFixed(4)),
      limit: gates.maxPassRateDrop,
      message: `Pass rate dropped by ${(-passRateDelta * 100).toFixed(2)}% (limit ${(gates.maxPassRateDrop * 100).toFixed(2)}%)`,
    });
  }
  if (gates.maxScoreDrop !== undefined && -scoreDelta > gates.maxScoreDrop) {
    violations.push({
      gate: "maxScoreDrop",
      actual: Number((-scoreDelta).toFixed(4)),
      limit: gates.maxScoreDrop,
      message: `Mean score dropped by ${(-scoreDelta).toFixed(4)} (limit ${gates.maxScoreDrop})`,
    });
  }
  if (gates.maxCriticalFailures !== undefined && critActual > gates.maxCriticalFailures) {
    violations.push({
      gate: "maxCriticalFailures",
      actual: critActual,
      limit: gates.maxCriticalFailures,
      message: `Critical failures (${critActual}) exceeded limit (${gates.maxCriticalFailures})`,
    });
  }
  if (
    gates.maxMcnemarPValueForRegression !== undefined &&
    overallB > overallC &&
    mcnemarP <= gates.maxMcnemarPValueForRegression
  ) {
    violations.push({
      gate: "significantMcNemarRegression",
      actual: mcnemarP,
      limit: gates.maxMcnemarPValueForRegression,
      message: `Statistically significant regression detected (McNemar b=${overallB}, c=${overallC}, p=${mcnemarP})`,
    });
  }

  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    baselineRunId: baseline.runId,
    candidateRunId: candidate.runId,
    baselineModel: baseline.model,
    candidateModel: candidate.model,
    overall: {
      matchedCases: overallScoreDiffs.length,
      passRateDelta,
      scoreDelta,
      discordantB: overallB,
      discordantC: overallC,
      mcnemarPValue: mcnemarP,
      bootstrapScoreDelta95: pairedBootstrapCi(overallScoreDiffs),
      costDeltaUsd: Number(
        (fullOverlap
          ? candidate.overall.usage.costUsd - baseline.overall.usage.costUsd
          : candMatchedCost - baseMatchedCost
        ).toFixed(6),
      ),
      latencyP95DeltaMs: Number((candidate.overall.latency.p95 - baseline.overall.latency.p95).toFixed(2)),
    },
    suites: suiteDeltas,
    regressedCases: allRegressed,
    improvedCases: allImproved,
    gatePassed: violations.length === 0,
    gateViolations: violations,
  };
}

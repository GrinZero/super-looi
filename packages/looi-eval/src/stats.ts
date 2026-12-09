import type {
  ConfidenceInterval,
  EvalCaseAggregate,
  EvalClassificationCounts,
  EvalClassificationMetrics,
  EvalSliceMetrics,
  EvalSuiteSummary,
  EvalTrialResult,
  EvalUsage,
  LatencyDistribution,
} from "./types.js";

const EMPTY_USAGE: EvalUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  calls: 0,
};

export function sumUsage(items: readonly EvalUsage[]): EvalUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let calls = 0;
  for (const item of items) {
    inputTokens += item.inputTokens;
    outputTokens += item.outputTokens;
    cacheReadTokens += item.cacheReadTokens;
    cacheWriteTokens += item.cacheWriteTokens;
    totalTokens += item.totalTokens;
    costUsd += item.costUsd;
    calls += item.calls;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd: Number(costUsd.toFixed(6)),
    calls,
  };
}

/**
 * Unbiased combinatorial pass@k: `1 - C(n - c, k) / C(n, k)` computed safely in log-free product form.
 */
export function passAtK(n: number, c: number, k: number): number {
  if (n <= 0 || k <= 0) return 0;
  const clampedK = Math.min(k, n);
  const clampedC = Math.max(0, Math.min(c, n));
  if (clampedC === 0) return 0;
  if (n - clampedC < clampedK) return 1;
  let failAllRatio = 1;
  for (let i = 0; i < clampedK; i++) {
    failAllRatio *= (n - clampedC - i) / (n - i);
  }
  return Math.max(0, Math.min(1, 1 - failAllRatio));
}

/** tau-bench reliability metric `(c / n)^k` measuring probability of k consecutive successes. */
export function passPowK(n: number, c: number, k: number): number {
  if (n <= 0 || k <= 0) return 0;
  const clampedC = Math.max(0, Math.min(c, n));
  return Math.pow(clampedC / n, k);
}

/** Wilson score 95% confidence interval for binomial proportions without normal-approx boundary clipping. */
export function wilsonInterval(
  successes: number,
  total: number,
  z = 1.959963984540054,
): ConfidenceInterval {
  if (total <= 0) return { low: 0, high: 0 };
  const p = Math.max(0, Math.min(1, successes / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    low: Number(Math.max(0, center - margin).toFixed(4)),
    high: Number(Math.min(1, center + margin).toFixed(4)),
  };
}

export function percentiles(values: readonly number[]): LatencyDistribution {
  if (values.length === 0) {
    return { min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number((sorted[idx] ?? 0).toFixed(2));
  };
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  return {
    min: Number((sorted[0] ?? 0).toFixed(2)),
    mean: Number(mean.toFixed(2)),
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

function logBinomialPmf(k: number, n: number, p: number): number {
  let logCoeff = 0;
  for (let i = 1; i <= k; i++) {
    logCoeff += Math.log(n - k + i) - Math.log(i);
  }
  return logCoeff + k * Math.log(p) + (n - k) * Math.log(1 - p);
}

/**
 * Exact two-sided McNemar binomial p-value for paired discordant outcomes (b, c).
 * Avoids chi-squared approximation failure on sparse discordant pairs and overflow on large N.
 */
export function mcnemarExactPValue(b: number, c: number): number {
  const n = b + c;
  if (n <= 0) return 1;
  const kMin = Math.min(b, c);
  let oneSided = 0;
  for (let i = 0; i <= kMin; i++) {
    oneSided += Math.exp(logBinomialPmf(i, n, 0.5));
  }
  return Number(Math.min(1, 2 * oneSided).toFixed(6));
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic paired bootstrap 95% confidence interval for mean score/rate deltas. */
export function pairedBootstrapCi(
  diffs: readonly number[],
  iterations = 2000,
  seed = 20261208,
): ConfidenceInterval & { readonly meanDelta: number } {
  if (diffs.length === 0) return { meanDelta: 0, low: 0, high: 0 };
  const n = diffs.length;
  const meanDelta = diffs.reduce((a, b) => a + b, 0) / n;
  if (n === 1) {
    const rounded = Number(meanDelta.toFixed(4));
    return { meanDelta: rounded, low: rounded, high: rounded };
  }
  const rand = mulberry32(seed);
  const sampleMeans: number[] = [];
  for (let iter = 0; iter < iterations; iter++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += diffs[Math.floor(rand() * n)] ?? 0;
    }
    sampleMeans.push(sum / n);
  }
  sampleMeans.sort((a, b) => a - b);
  const lowIdx = Math.floor(0.025 * (iterations - 1));
  const highIdx = Math.ceil(0.975 * (iterations - 1));
  return {
    meanDelta: Number(meanDelta.toFixed(4)),
    low: Number((sampleMeans[lowIdx] ?? meanDelta).toFixed(4)),
    high: Number((sampleMeans[highIdx] ?? meanDelta).toFixed(4)),
  };
}

export function aggregateCaseTrials(input: {
  readonly caseId: string;
  readonly suite: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly priority?: "p0" | "p1" | "p2";
  readonly trialResults: readonly EvalTrialResult[];
}): EvalCaseAggregate {
  const trials = input.trialResults.length;
  const passes = input.trialResults.filter((t) => t.passed).length;
  const criticalFailures = input.trialResults.filter((t) => t.criticalFailed).length;
  const passRate = trials > 0 ? Number((passes / trials).toFixed(4)) : 0;
  const meanScore =
    trials > 0
      ? Number(
          (
            input.trialResults.reduce((acc, t) => acc + t.score, 0) / trials
          ).toFixed(4),
        )
      : 0;
  return {
    caseId: input.caseId,
    suite: input.suite,
    title: input.title,
    tags: input.tags,
    ...(input.priority ? { priority: input.priority } : {}),
    trials,
    passes,
    criticalFailures,
    passRate,
    passAt1: Number(passAtK(trials, passes, 1).toFixed(4)),
    passAtK: Number(passAtK(trials, passes, trials).toFixed(4)),
    passPowK: Number(passPowK(trials, passes, trials).toFixed(4)),
    wilson95: wilsonInterval(passes, trials),
    meanScore,
    latency: percentiles(input.trialResults.map((t) => t.latencyMs)),
    usage: sumUsage(input.trialResults.map((t) => t.usage)),
    trialResults: input.trialResults,
  };
}

function computeClassification(trials: readonly EvalTrialResult[]): EvalClassificationMetrics | undefined {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let hasAny = false;
  for (const trial of trials) {
    if (!trial.classification) continue;
    hasAny = true;
    if (trial.classification === "tp") tp++;
    else if (trial.classification === "fp") fp++;
    else if (trial.classification === "tn") tn++;
    else if (trial.classification === "fn") fn++;
  }
  if (!hasAny) return undefined;
  const counts: EvalClassificationCounts = { tp, fp, tn, fn };
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  return {
    counts,
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    falsePositiveRate: Number(fpr.toFixed(4)),
  };
}

export function computeTagSlices(caseAggregates: readonly EvalCaseAggregate[]): EvalSliceMetrics[] {
  const byTag = new Map<string, EvalCaseAggregate[]>();
  for (const agg of caseAggregates) {
    for (const tag of agg.tags) {
      const list = byTag.get(tag) ?? [];
      list.push(agg);
      byTag.set(tag, list);
    }
  }
  const slices: EvalSliceMetrics[] = [];
  for (const [tag, cases] of [...byTag.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const trials = cases.reduce((acc, c) => acc + c.trials, 0);
    const passes = cases.reduce((acc, c) => acc + c.passes, 0);
    const meanScore =
      cases.length > 0
        ? cases.reduce((acc, c) => acc + c.meanScore, 0) / cases.length
        : 0;
    const meanPassAtK =
      cases.length > 0
        ? cases.reduce((acc, c) => acc + c.passAtK, 0) / cases.length
        : 0;
    const meanPassPowK =
      cases.length > 0
        ? cases.reduce((acc, c) => acc + c.passPowK, 0) / cases.length
        : 0;
    const latencies = cases.flatMap((c) => c.trialResults.map((t) => t.latencyMs));
    slices.push({
      tag,
      cases: cases.length,
      trials,
      passRate: trials > 0 ? Number((passes / trials).toFixed(4)) : 0,
      passAtK: Number(meanPassAtK.toFixed(4)),
      passPowK: Number(meanPassPowK.toFixed(4)),
      wilson95: wilsonInterval(passes, trials),
      meanScore: Number(meanScore.toFixed(4)),
      p95LatencyMs: percentiles(latencies).p95,
    });
  }
  return slices;
}

export function aggregateSuiteResults(input: {
  readonly suite: string;
  readonly title: string;
  readonly trialsPerCase: number;
  readonly caseAggregates: readonly EvalCaseAggregate[];
}): EvalSuiteSummary {
  const allTrials = input.caseAggregates.flatMap((c) => c.trialResults);
  const totalTrials = allTrials.length;
  const totalPasses = allTrials.filter((t) => t.passed).length;
  const criticalFailures = allTrials.filter((t) => t.criticalFailed).length;
  const cases = input.caseAggregates.length;
  const avg = (fn: (c: EvalCaseAggregate) => number) =>
    cases > 0 ? Number((input.caseAggregates.reduce((a, c) => a + fn(c), 0) / cases).toFixed(4)) : 0;

  return {
    suite: input.suite,
    title: input.title,
    cases,
    trialsPerCase: input.trialsPerCase,
    totalTrials,
    totalPasses,
    criticalFailures,
    passRate: totalTrials > 0 ? Number((totalPasses / totalTrials).toFixed(4)) : 0,
    passAt1: avg((c) => c.passAt1),
    passAtK: avg((c) => c.passAtK),
    passPowK: avg((c) => c.passPowK),
    wilson95: wilsonInterval(totalPasses, totalTrials),
    meanScore: avg((c) => c.meanScore),
    latency: percentiles(allTrials.map((t) => t.latencyMs)),
    usage: totalTrials > 0 ? sumUsage(allTrials.map((t) => t.usage)) : EMPTY_USAGE,
    classification: computeClassification(allTrials),
    slices: computeTagSlices(input.caseAggregates),
    caseAggregates: input.caseAggregates,
  };
}

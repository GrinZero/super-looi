import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLangfuseTracer, NOOP_TRACER } from "@super-looi/runtime/telemetry";
import { CassetteStore, emptyUsage } from "./cassette.js";
import { scanForPrivacyRisks, type PrivacyRiskFinding } from "./distill.js";
import { EvalModelGateway, runWithConcurrency } from "./gateway.js";
import { evaluateRubricWithJudge, summarizeChecks } from "./graders.js";
import {
  exportLangfuseExperimentBundle,
  prepareLangfuseExperiments,
  syncReportToLangfuse,
  type LangfuseSyncConfig,
  type PreparedLangfuseSession,
} from "./langfuse-sync.js";
import {
  aggregateCaseTrials,
  aggregateSuiteResults,
  percentiles,
  sumUsage,
  wilsonInterval,
} from "./stats.js";
import type {
  EvalCaseBase,
  EvalDatasetSplit,
  EvalModelMode,
  EvalModelTarget,
  EvalRunReport,
  EvalSuiteAdapter,
  EvalSuiteSummary,
  EvalTrialResult,
  GraderCheck,
} from "./types.js";

export interface DatasetValidationResult {
  readonly suite: string;
  readonly datasetPath: string;
  readonly count: number;
  readonly errors: readonly string[];
  readonly privacyWarnings: readonly PrivacyRiskFinding[];
}

export function loadDatasetJsonl<TInput = unknown, TExpected = unknown>(
  filePath: string,
  expectedSuite?: string,
): EvalCaseBase<TInput, TExpected>[] {
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error(`Dataset file not found: ${filePath}`), {
      stage: "eval.dataset.load",
      code: "ERR_DATASET_NOT_FOUND",
    });
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const cases: EvalCaseBase<TInput, TExpected>[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line || line.startsWith("#")) continue;
    let parsed: EvalCaseBase<TInput, TExpected>;
    try {
      parsed = JSON.parse(line) as EvalCaseBase<TInput, TExpected>;
    } catch (error) {
      throw Object.assign(
        new Error(
          `Invalid JSON at ${filePath}:${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
        ),
        { stage: "eval.dataset.parse", code: "ERR_DATASET_PARSE_FAILED" },
      );
    }
    if (!parsed.id || typeof parsed.id !== "string") {
      throw Object.assign(new Error(`Missing case id at ${filePath}:${i + 1}`), {
        stage: "eval.dataset.validate",
        code: "ERR_DATASET_INVALID_CASE",
      });
    }
    if (seenIds.has(parsed.id)) {
      throw Object.assign(new Error(`Duplicate case id "${parsed.id}" at ${filePath}:${i + 1}`), {
        stage: "eval.dataset.validate",
        code: "ERR_DATASET_DUPLICATE_ID",
      });
    }
    seenIds.add(parsed.id);
    if (expectedSuite && parsed.suite !== expectedSuite) {
      throw Object.assign(
        new Error(`Case "${parsed.id}" has suite="${parsed.suite}", expected "${expectedSuite}"`),
        { stage: "eval.dataset.validate", code: "ERR_DATASET_SUITE_MISMATCH" },
      );
    }
    if (!Array.isArray(parsed.tags)) {
      throw Object.assign(new Error(`Case "${parsed.id}" missing tags array at ${filePath}:${i + 1}`), {
        stage: "eval.dataset.validate",
        code: "ERR_DATASET_INVALID_CASE",
      });
    }
    cases.push(parsed);
  }

  return cases;
}

export function validateSuitesDatasets(
  adapters: readonly EvalSuiteAdapter<any, any>[],
  resolvePath: (relOrAbs: string) => string = (p) => path.resolve(p),
): DatasetValidationResult[] {
  return adapters.map((adapter) => {
    const datasetPath = resolvePath(adapter.defaultDatasetPath);
    const errors: string[] = [];
    let cases: EvalCaseBase[] = [];
    try {
      cases = loadDatasetJsonl(datasetPath, adapter.id);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      return {
        suite: adapter.id,
        datasetPath,
        count: 0,
        errors,
        privacyWarnings: [],
      };
    }

    const privacyWarnings: PrivacyRiskFinding[] = [];
    cases.forEach((c, idx) => {
      if (!c.title || typeof c.title !== "string") {
        errors.push(`Case ${c.id} missing non-empty title`);
      }
      if (adapter.validateCase) {
        for (const msg of adapter.validateCase(c, idx)) {
          errors.push(`Case ${c.id}: ${msg}`);
        }
      }
      privacyWarnings.push(...scanForPrivacyRisks(c, `${adapter.id}:${c.id}`));
    });

    return {
      suite: adapter.id,
      datasetPath,
      count: cases.length,
      errors,
      privacyWarnings,
    };
  });
}

export interface RunEvalSessionOptions {
  readonly runId?: string;
  readonly label?: string;
  readonly datasetSplit?: EvalDatasetSplit;
  readonly datasetVersion?: string;
  readonly suites: readonly EvalSuiteAdapter<any, any>[];
  readonly resolveDatasetPath?: (adapter: EvalSuiteAdapter<any, any>) => string;
  readonly caseIds?: readonly string[];
  readonly tags?: readonly string[];
  readonly limitPerSuite?: number;
  readonly mode: EvalModelMode;
  readonly target: EvalModelTarget;
  readonly judgeTarget?: EvalModelTarget;
  readonly trials?: number;
  readonly concurrency?: number;
  readonly cassettePath?: string;
  readonly recordCassettePath?: string;
  readonly strictDigest?: boolean;
  readonly secrets?: readonly string[];
  readonly langfuse?: LangfuseSyncConfig;
  readonly exportLangfusePath?: string;
  readonly onProgress?: (event: { suite: string; caseId: string; trialIndex: number; passed: boolean }) => void;
}

export async function runEvalSession(options: RunEvalSessionOptions): Promise<EvalRunReport> {
  const startedAt = performance.now();
  const runId = options.runId ?? `eval_${new Date().toISOString().replace(/[:.]/g, "-")}_${randomUUID().slice(0, 6)}`;
  const trialsPerCase = Math.max(1, options.trials ?? 1);
  const concurrency = Math.max(1, options.concurrency ?? 4);

  const replayCassette =
    options.mode === "replay" && options.cassettePath
      ? CassetteStore.loadFromFile(options.cassettePath)
      : undefined;

  const recordCassette = options.recordCassettePath
    ? fs.existsSync(options.recordCassettePath)
      ? CassetteStore.loadFromFile(options.recordCassettePath)
      : new CassetteStore()
    : undefined;

  const tracer = options.langfuse
    ? createLangfuseTracer({
        baseUrl: options.langfuse.baseUrl,
        publicKey: options.langfuse.publicKey,
        secretKey: options.langfuse.secretKey,
        fetch: options.langfuse.fetch,
        serviceName: "super-looi-eval",
      })
    : NOOP_TRACER;
  for (const s of options.secrets ?? []) tracer.registerSecret(s);
  if (options.target.apiKey) tracer.registerSecret(options.target.apiKey);
  if (options.judgeTarget?.apiKey) tracer.registerSecret(options.judgeTarget.apiKey);

  const suiteSummaries: EvalSuiteSummary[] = [];
  const casesBySuite = new Map<string, EvalCaseBase[]>();
  const resolvedSuites: Array<{
    readonly adapter: EvalSuiteAdapter<any, any>;
    readonly cases: EvalCaseBase[];
  }> = [];

  for (const adapter of options.suites) {
    const datasetPath = options.resolveDatasetPath
      ? options.resolveDatasetPath(adapter)
      : path.resolve(adapter.defaultDatasetPath);
    let cases = loadDatasetJsonl(datasetPath, adapter.id);

    if (options.caseIds && options.caseIds.length > 0) {
      const allow = new Set(options.caseIds);
      cases = cases.filter((c) => allow.has(c.id));
    }
    if (options.tags && options.tags.length > 0) {
      const requiredTags = new Set(options.tags);
      cases = cases.filter((c) => c.tags.some((t) => requiredTags.has(t)));
    }
    if (options.limitPerSuite && options.limitPerSuite > 0) {
      cases = cases.slice(0, options.limitPerSuite);
    }
    casesBySuite.set(adapter.id, cases);
    if (cases.length > 0) {
      resolvedSuites.push({ adapter, cases });
    }
  }

  let preparedLangfuse: PreparedLangfuseSession | undefined;
  if (options.langfuse && resolvedSuites.length > 0) {
    preparedLangfuse = await prepareLangfuseExperiments({
      runId,
      label: options.label,
      model: options.target.model,
      mode: options.mode,
      suites: resolvedSuites.map((entry) => ({
        suite: entry.adapter.id,
        title: entry.adapter.title,
        cases: entry.cases,
      })),
      config: {
        ...options.langfuse,
        datasetSplit: options.langfuse.datasetSplit ?? options.datasetSplit,
        datasetVersion: options.langfuse.datasetVersion ?? options.datasetVersion,
      },
    });
  }

  try {
    for (const { adapter, cases } of resolvedSuites) {
      const preparedSuite = preparedLangfuse?.bySuite.get(adapter.id);

      const caseAggregates = await runWithConcurrency(cases, concurrency, async (evalCase) => {
        const trialResults: EvalTrialResult[] = [];

        for (let trialIndex = 0; trialIndex < trialsPerCase; trialIndex++) {
          const trialStarted = performance.now();
          const gateway = new EvalModelGateway({
            mode: options.mode,
            target: options.target,
            suite: adapter.id,
            caseId: evalCase.id,
            cassette: replayCassette,
            recordCassette,
            strictDigest: options.strictDigest,
            secrets: options.secrets,
          });

          const itemId = preparedSuite?.itemIdsByCaseId.get(evalCase.id);
          const experimentAttrs =
            preparedSuite && itemId
              ? {
                  "langfuse.experiment.id": preparedSuite.experimentId,
                  "langfuse.experiment.name": preparedSuite.experimentName,
                  "langfuse.experiment.description": preparedSuite.experimentDescription,
                  "langfuse.experiment.dataset.id": preparedSuite.datasetId,
                  "langfuse.experiment.item.id": itemId,
                  "langfuse.experiment.item.expected_output": evalCase.expected,
                  "langfuse.experiment.metadata": {
                    runId,
                    suite: adapter.id,
                    mode: options.mode,
                    model: options.target.model,
                    ...(options.datasetSplit ? { split: options.datasetSplit } : {}),
                    ...(options.datasetVersion ? { version: options.datasetVersion } : {}),
                  },
                }
              : {};

          const rootSpan = tracer.enabled
            ? tracer.start(`eval.${adapter.id}.${evalCase.id}`, "agent", undefined, {
                ...experimentAttrs,
                "langfuse.observation.input": evalCase.input,
                "langfuse.observation.metadata.suite": adapter.id,
                "langfuse.observation.metadata.caseId": evalCase.id,
                "langfuse.observation.metadata.trialIndex": trialIndex,
                "langfuse.observation.metadata.mode": options.mode,
                "langfuse.observation.metadata.model": options.target.model,
                ...(options.datasetSplit
                  ? { "langfuse.observation.metadata.datasetSplit": options.datasetSplit }
                  : {}),
                ...(options.datasetVersion
                  ? { "langfuse.observation.metadata.datasetVersion": options.datasetVersion }
                  : {}),
              })
            : undefined;
          const experimentLinkedInOtel = Boolean(rootSpan && preparedSuite && itemId);

          try {
            const exec = await adapter.runTrial({
              evalCase,
              trialIndex,
              gateway,
              tracer,
              traceContext: rootSpan?.context,
            });
            const checks: GraderCheck[] = [...exec.checks];
            let usage = gateway.consumeAccumulatedUsage();
            let judgeError = exec.error;

            if (options.judgeTarget && evalCase.rubric) {
              const judgeGateway = new EvalModelGateway({
                mode: options.mode === "mock" ? "mock" : options.mode,
                target: options.judgeTarget,
                suite: `${adapter.id}:judge`,
                caseId: evalCase.id,
                cassette: replayCassette,
                recordCassette,
                strictDigest: options.strictDigest,
                secrets: options.secrets,
              });
              const judged = await evaluateRubricWithJudge({
                judgeGateway,
                caseId: evalCase.id,
                prompt: evalCase.title,
                output: exec.output,
                rubric: evalCase.rubric,
              });
              if (judged.usage) usage = sumUsage([usage, judged.usage]);
              if (judged.check) checks.push(judged.check);
              if (judged.error) {
                judgeError = judged.error;
                checks.push({
                  id: "llm_judge_error",
                  category: "judge",
                  label: "Calibrated LLM Judge execution",
                  weight: 1.5,
                  passed: false,
                  score: 0,
                  critical: true,
                  detail: `${judged.error.stage} [${String(judged.error.code ?? "")}]: ${judged.error.reason}`,
                });
              }
            }

            const threshold = exec.passThreshold ?? adapter.defaultPassThreshold ?? 0.8;
            const summary = summarizeChecks(checks, threshold);
            const latencyMs =
              exec.latencyOverrideMs ??
              Number((performance.now() - trialStarted).toFixed(2));

            rootSpan?.end({
              "langfuse.observation.output": exec.output,
              "langfuse.observation.metadata.passed": summary.passed,
              "langfuse.observation.metadata.score": summary.score,
              ...(exec.failureStage
                ? { "langfuse.observation.metadata.failure_stage": exec.failureStage }
                : {}),
              ...(exec.funnelScores
                ? { "langfuse.observation.metadata.funnel_scores": exec.funnelScores }
                : {}),
              ...(exec.correlation
                ? { "langfuse.observation.metadata.correlation": exec.correlation }
                : {}),
              ...(usage.totalTokens > 0
                ? {
                    "langfuse.observation.usage_details": {
                      input: usage.inputTokens,
                      output: usage.outputTokens,
                      total: usage.totalTokens,
                    },
                  }
                : {}),
              ...(!summary.passed
                ? {
                    "langfuse.observation.level": "ERROR",
                    "langfuse.observation.status_message":
                      judgeError?.reason ?? exec.failureStage ?? "eval_trial_failed",
                  }
                : {}),
            });

            const trial: EvalTrialResult = {
              caseId: evalCase.id,
              suite: adapter.id,
              trialIndex,
              passed: summary.passed,
              score: summary.score,
              criticalFailed: summary.criticalFailed,
              checks,
              latencyMs,
              usage,
              ...(rootSpan?.context.traceId ? { traceId: rootSpan.context.traceId } : {}),
              ...(rootSpan?.spanId ? { rootSpanId: rootSpan.spanId } : {}),
              ...(experimentLinkedInOtel ? { experimentLinkedInOtel: true } : {}),
              ...(judgeError ? { error: judgeError } : {}),
              ...(exec.output !== undefined ? { output: exec.output } : {}),
              ...(exec.classification ? { classification: exec.classification } : {}),
              ...(exec.funnelScores ? { funnelScores: exec.funnelScores } : {}),
              ...(exec.categoricalScores ? { categoricalScores: exec.categoricalScores } : {}),
              ...(exec.failureStage ? { failureStage: exec.failureStage } : {}),
              ...(exec.correlation ? { correlation: exec.correlation } : {}),
            };
            trialResults.push(trial);
            options.onProgress?.({
              suite: adapter.id,
              caseId: evalCase.id,
              trialIndex,
              passed: trial.passed,
            });
          } catch (error) {
            const errObj = error as { stage?: string; code?: string | number };
            const failure = {
              stage: errObj?.stage ?? "eval.trial.run",
              code: errObj?.code ?? "ERR_EVAL_TRIAL_THREW",
              reason: error instanceof Error ? error.message : String(error),
            };
            rootSpan?.end({
              "langfuse.observation.level": "ERROR",
              "langfuse.observation.status_message": failure.reason,
              "langfuse.observation.metadata.failure_stage": "TRIAL_EXCEPTION",
            });
            const trial: EvalTrialResult = {
              caseId: evalCase.id,
              suite: adapter.id,
              trialIndex,
              passed: false,
              score: 0,
              criticalFailed: true,
              checks: [
                {
                  id: "trial_exception",
                  category: "reliability",
                  label: "Trial completed without unhandled exception",
                  weight: 3,
                  passed: false,
                  score: 0,
                  critical: true,
                  detail: `${failure.stage} [${String(failure.code)}]: ${failure.reason}`,
                },
              ],
              latencyMs: Number((performance.now() - trialStarted).toFixed(2)),
              usage: gateway.consumeAccumulatedUsage(),
              ...(rootSpan?.context.traceId ? { traceId: rootSpan.context.traceId } : {}),
              ...(rootSpan?.spanId ? { rootSpanId: rootSpan.spanId } : {}),
              ...(experimentLinkedInOtel ? { experimentLinkedInOtel: true } : {}),
              failureStage: "TRIAL_EXCEPTION",
              error: failure,
            };
            trialResults.push(trial);
            options.onProgress?.({
              suite: adapter.id,
              caseId: evalCase.id,
              trialIndex,
              passed: false,
            });
          }
        }

        return aggregateCaseTrials({
          caseId: evalCase.id,
          suite: adapter.id,
          title: evalCase.title,
          tags: evalCase.tags,
          priority: evalCase.priority,
          trialResults,
        });
      });

      suiteSummaries.push(
        aggregateSuiteResults({
          suite: adapter.id,
          title: adapter.title,
          trialsPerCase,
          caseAggregates,
        }),
      );
    }
  } finally {
    await tracer.flush().catch(() => {});
    await tracer.shutdown().catch(() => {});
    if (recordCassette && options.recordCassettePath) {
      recordCassette.saveToFile(options.recordCassettePath);
    }
  }

  const allCases = suiteSummaries.flatMap((s) => s.caseAggregates);
  const allTrials = allCases.flatMap((c) => c.trialResults);
  const totalPasses = allTrials.filter((t) => t.passed).length;
  const criticalFailures = allTrials.filter((t) => t.criticalFailed).length;
  const avgCase = (fn: (c: (typeof allCases)[number]) => number) =>
    allCases.length > 0
      ? Number((allCases.reduce((acc, c) => acc + fn(c), 0) / allCases.length).toFixed(4))
      : 0;

  let report: EvalRunReport = {
    schemaVersion: 1,
    runId,
    ...(options.label ? { label: options.label } : {}),
    ...(options.datasetSplit ? { datasetSplit: options.datasetSplit } : {}),
    ...(options.datasetVersion ? { datasetVersion: options.datasetVersion } : {}),
    createdAt: new Date().toISOString(),
    mode: options.mode,
    model: options.target.model,
    ...(options.judgeTarget ? { judgeModel: options.judgeTarget.model } : {}),
    trialsPerCase,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
    overall: {
      suites: suiteSummaries.length,
      cases: allCases.length,
      totalTrials: allTrials.length,
      totalPasses,
      criticalFailures,
      passRate: allTrials.length > 0 ? Number((totalPasses / allTrials.length).toFixed(4)) : 0,
      passAt1: avgCase((c) => c.passAt1),
      passAtK: avgCase((c) => c.passAtK),
      passPowK: avgCase((c) => c.passPowK),
      wilson95: wilsonInterval(totalPasses, allTrials.length),
      meanScore: avgCase((c) => c.meanScore),
      latency: percentiles(allTrials.map((t) => t.latencyMs)),
      usage: allTrials.length > 0 ? sumUsage(allTrials.map((t) => t.usage)) : emptyUsage(),
    },
    suites: suiteSummaries,
  };

  if (options.langfuse) {
    const langfuseSync = await syncReportToLangfuse(
      report,
      casesBySuite,
      {
        ...options.langfuse,
        datasetSplit: options.langfuse.datasetSplit ?? options.datasetSplit,
        datasetVersion: options.langfuse.datasetVersion ?? options.datasetVersion,
        exportPath: options.langfuse.exportPath ?? options.exportLangfusePath,
      },
      preparedLangfuse,
    );
    report = { ...report, langfuseSync };
  } else if (options.exportLangfusePath) {
    exportLangfuseExperimentBundle({
      filePath: options.exportLangfusePath,
      report,
      casesBySuite,
    });
  }

  return report;
}

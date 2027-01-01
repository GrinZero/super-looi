import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  EvalCaseBase,
  EvalDatasetSplit,
  EvalFailure,
  EvalRunReport,
  EvalTrialResult,
  LangfuseSyncSummary,
} from "./types.js";

export interface LangfuseSyncConfig {
  readonly baseUrl: string;
  readonly publicKey: string;
  readonly secretKey: string;
  readonly datasetSplit?: EvalDatasetSplit;
  readonly datasetVersion?: string;
  readonly experimentName?: string;
  readonly experimentDescription?: string;
  readonly exportPath?: string;
  readonly fetch?: typeof fetch;
}

export interface PreparedLangfuseSuite {
  readonly suite: string;
  readonly datasetName: string;
  readonly datasetId: string;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly experimentDescription: string;
  readonly itemIdsByCaseId: ReadonlyMap<string, string>;
}

export interface PreparedLangfuseSession {
  readonly bySuite: ReadonlyMap<string, PreparedLangfuseSuite>;
  readonly syncedDatasets: number;
  readonly syncedItems: number;
  readonly errors: readonly EvalFailure[];
}

export interface LangfuseExperimentExportBundle {
  readonly schemaVersion: 1;
  readonly apiVersion: "v4";
  readonly exportedAt: string;
  readonly datasetSplit?: EvalDatasetSplit;
  readonly datasetVersion?: string;
  readonly report: EvalRunReport;
  readonly casesBySuite: Record<
    string,
    Array<{
      readonly id: string;
      readonly title?: string;
      readonly tags?: readonly string[];
      readonly priority?: "p0" | "p1" | "p2";
      readonly input: unknown;
      readonly expected: unknown;
    }>
  >;
}

interface HttpJsonResult<T = Record<string, unknown>> {
  readonly ok: boolean;
  readonly data?: T;
  readonly failure?: EvalFailure;
}

function buildAuthHeader(publicKey: string, secretKey: string): string {
  return `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`;
}

export function buildLangfuseDatasetName(suite: string, split?: EvalDatasetSplit): string {
  return split ? `super-looi-eval/${suite}/${split}` : `super-looi-eval/${suite}`;
}

export function buildLangfuseDatasetItemId(
  suite: string,
  caseId: string,
  split?: EvalDatasetSplit,
): string {
  return split ? `${suite}:${split}:${caseId}` : `${suite}:${caseId}`;
}

export function buildLangfuseExperimentId(
  runId: string,
  suite: string,
  split?: EvalDatasetSplit,
): string {
  const raw = `${runId}:${suite}:${split ?? "default"}`;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return `exp_${suite}_${split ?? "all"}_${digest}`.slice(0, 96);
}

function normalizeHexId(raw: string | undefined, expectedLen: number): string {
  if (raw && new RegExp(`^[0-9a-f]{${expectedLen}}$`, "i").test(raw)) {
    return raw.toLowerCase();
  }
  return randomBytes(expectedLen / 2).toString("hex");
}

function toOtlpAnyValue(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return { stringValue: JSON.stringify(value) };
}

async function requestJson<T = Record<string, unknown>>(
  fetchImpl: typeof fetch,
  url: string,
  options: {
    readonly method: "GET" | "POST";
    readonly authHeader: string;
    readonly body?: unknown;
    readonly extraHeaders?: Record<string, string>;
    readonly stage: string;
  },
): Promise<HttpJsonResult<T>> {
  try {
    const res = await fetchImpl(url, {
      method: options.method,
      headers: {
        Authorization: options.authHeader,
        "Content-Type": "application/json",
        ...(options.extraHeaders ?? {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await res.text().catch(() => "");
    if (res.ok) {
      let data: T | undefined;
      if (text.trim()) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = undefined;
        }
      }
      return { ok: true, data };
    }
    return {
      ok: false,
      failure: {
        stage: options.stage,
        code: res.status,
        reason: `Langfuse HTTP ${res.status}: ${text.slice(0, 240) || res.statusText}`,
      },
    };
  } catch (error) {
    return {
      ok: false,
      failure: {
        stage: options.stage,
        code: "ERR_LANGFUSE_NETWORK",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function upsertLangfuseDataset(
  fetchImpl: typeof fetch,
  base: string,
  authHeader: string,
  params: {
    readonly suite: string;
    readonly title: string;
    readonly split?: EvalDatasetSplit;
    readonly version?: string;
  },
): Promise<{ readonly ok: true; readonly datasetId: string; readonly datasetName: string } | { readonly ok: false; readonly datasetName: string; readonly failure: EvalFailure }> {
  const datasetName = buildLangfuseDatasetName(params.suite, params.split);
  const res = await requestJson<{ id?: string; name?: string }>(
    fetchImpl,
    `${base}/api/public/v2/datasets`,
    {
      method: "POST",
      authHeader,
      body: {
        name: datasetName,
        description: `${params.title}${params.split ? ` [${params.split}]` : ""}${params.version ? ` (${params.version})` : ""}`,
        metadata: {
          suite: params.suite,
          ...(params.split ? { split: params.split } : {}),
          ...(params.version ? { version: params.version } : {}),
        },
      },
      stage: "eval.langfuse.create_dataset",
    },
  );
  if (!res.ok) {
    return { ok: false, datasetName, failure: res.failure! };
  }
  let datasetId = res.data?.id;
  if (!datasetId) {
    const getRes = await requestJson<{ id?: string }>(
      fetchImpl,
      `${base}/api/public/v2/datasets/${encodeURIComponent(datasetName)}`,
      {
        method: "GET",
        authHeader,
        stage: "eval.langfuse.get_dataset",
      },
    );
    datasetId = getRes.data?.id ?? datasetName;
  }
  return { ok: true, datasetId, datasetName };
}

/**
 * Prepares Langfuse v4 Datasets and Dataset Items before trial execution so each trial's
 * live OTel root span can directly carry `langfuse.experiment.*` attributes.
 */
export async function prepareLangfuseExperiments(params: {
  readonly runId: string;
  readonly label?: string;
  readonly model: string;
  readonly mode: string;
  readonly suites: ReadonlyArray<{
    readonly suite: string;
    readonly title: string;
    readonly cases: readonly EvalCaseBase[];
  }>;
  readonly config: LangfuseSyncConfig;
}): Promise<PreparedLangfuseSession> {
  const fetchImpl = params.config.fetch ?? fetch;
  const base = params.config.baseUrl.replace(/\/$/, "");
  const authHeader = buildAuthHeader(params.config.publicKey, params.config.secretKey);
  const split = params.config.datasetSplit;
  const version = params.config.datasetVersion;
  const baseRunName =
    params.config.experimentName ??
    `${params.runId}${params.label ? ` [${params.label}]` : ""} (${params.model})`;
  const description =
    params.config.experimentDescription ??
    `Super-LOOI eval mode=${params.mode} model=${params.model}${split ? ` split=${split}` : ""}${version ? ` version=${version}` : ""}`;

  const bySuite = new Map<string, PreparedLangfuseSuite>();
  const errors: EvalFailure[] = [];
  let syncedDatasets = 0;
  let syncedItems = 0;

  for (const suiteEntry of params.suites) {
    const dsRes = await upsertLangfuseDataset(fetchImpl, base, authHeader, {
      suite: suiteEntry.suite,
      title: suiteEntry.title,
      split,
      version,
    });
    if (!dsRes.ok) {
      errors.push(dsRes.failure);
      continue;
    }
    syncedDatasets++;

    const itemIdsByCaseId = new Map<string, string>();
    for (const c of suiteEntry.cases) {
      const itemId = buildLangfuseDatasetItemId(suiteEntry.suite, c.id, split);
      const itemRes = await requestJson<{ id?: string }>(
        fetchImpl,
        `${base}/api/public/dataset-items`,
        {
          method: "POST",
          authHeader,
          body: {
            id: itemId,
            datasetName: dsRes.datasetName,
            input: c.input,
            expectedOutput: c.expected,
            metadata: {
              suite: suiteEntry.suite,
              caseId: c.id,
              title: c.title,
              tags: c.tags,
              ...(c.priority ? { priority: c.priority } : {}),
              ...(split ? { split } : {}),
              ...(version ? { version } : {}),
            },
          },
          stage: "eval.langfuse.upsert_item",
        },
      );
      if (itemRes.ok) {
        syncedItems++;
        itemIdsByCaseId.set(c.id, itemRes.data?.id ?? itemId);
      } else if (itemRes.failure) {
        errors.push(itemRes.failure);
      }
    }

    const experimentId = buildLangfuseExperimentId(params.runId, suiteEntry.suite, split);
    bySuite.set(suiteEntry.suite, {
      suite: suiteEntry.suite,
      datasetName: dsRes.datasetName,
      datasetId: dsRes.datasetId,
      experimentId,
      experimentName: baseRunName,
      experimentDescription: description,
      itemIdsByCaseId,
    });
  }

  return {
    bySuite,
    syncedDatasets,
    syncedItems,
    errors,
  };
}

async function emitSyntheticExperimentSpanV4(params: {
  readonly fetchImpl: typeof fetch;
  readonly base: string;
  readonly authHeader: string;
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly suite: string;
  readonly caseId: string;
  readonly trial: EvalTrialResult;
  readonly rawInput: unknown;
  readonly rawExpected: unknown;
  readonly prepared: PreparedLangfuseSuite;
  readonly itemId: string;
  readonly report: EvalRunReport;
}): Promise<HttpJsonResult> {
  const nowMs = Date.now();
  const durationMs = Math.max(1, Math.round(params.trial.latencyMs || 1));
  const startMs = nowMs - durationMs;
  const startNano = String(BigInt(startMs) * 1_000_000n);
  const endNano = String(BigInt(nowMs) * 1_000_000n);
  const attrs: Record<string, unknown> = {
    "langfuse.observation.type": "agent",
    "langfuse.trace.name": `eval.${params.suite}.${params.caseId}`,
    "langfuse.experiment.id": params.prepared.experimentId,
    "langfuse.experiment.name": params.prepared.experimentName,
    "langfuse.experiment.description": params.prepared.experimentDescription,
    "langfuse.experiment.dataset.id": params.prepared.datasetId,
    "langfuse.experiment.item.id": params.itemId,
    "langfuse.experiment.item.root_observation_id": params.rootSpanId,
    "langfuse.experiment.item.expected_output": JSON.stringify(params.rawExpected ?? {}),
    "langfuse.experiment.metadata": JSON.stringify({
      runId: params.report.runId,
      suite: params.suite,
      mode: params.report.mode,
      model: params.report.model,
      ...(params.report.datasetSplit ? { split: params.report.datasetSplit } : {}),
      ...(params.report.datasetVersion ? { version: params.report.datasetVersion } : {}),
    }),
    "langfuse.observation.input": JSON.stringify(params.rawInput ?? { caseId: params.caseId }),
    "langfuse.observation.output": JSON.stringify(params.trial.output ?? { passed: params.trial.passed }),
    "langfuse.observation.model.name": params.report.model,
    "langfuse.observation.usage_details": JSON.stringify({
      input: params.trial.usage.inputTokens,
      output: params.trial.usage.outputTokens,
      total: params.trial.usage.totalTokens,
    }),
    "langfuse.observation.metadata.suite": params.suite,
    "langfuse.observation.metadata.caseId": params.caseId,
    "langfuse.observation.metadata.trialIndex": params.trial.trialIndex,
    "langfuse.observation.metadata.mode": params.report.mode,
    "langfuse.observation.metadata.model": params.report.model,
    "langfuse.observation.metadata.passed": params.trial.passed,
    "langfuse.observation.metadata.score": params.trial.score,
    ...(params.trial.failureStage
      ? { "langfuse.observation.metadata.failure_stage": params.trial.failureStage }
      : {}),
    ...(params.trial.correlation
      ? { "langfuse.observation.metadata.correlation": JSON.stringify(params.trial.correlation) }
      : {}),
    ...(params.trial.passed
      ? {}
      : {
          "langfuse.observation.level": "ERROR",
          "langfuse.observation.status_message":
            params.trial.error?.reason ?? params.trial.failureStage ?? "eval_failed",
        }),
  };

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "super-looi-eval" } }],
        },
        scopeSpans: [
          {
            scope: { name: "super-looi-eval" },
            spans: [
              {
                traceId: params.traceId,
                spanId: params.rootSpanId,
                name: `eval.${params.suite}.${params.caseId}`,
                kind: 1,
                startTimeUnixNano: startNano,
                endTimeUnixNano: endNano,
                attributes: Object.entries(attrs).map(([key, value]) => ({
                  key,
                  value: toOtlpAnyValue(value),
                })),
                status: params.trial.passed
                  ? { code: 1 }
                  : {
                      code: 2,
                      message: params.trial.error?.reason ?? params.trial.failureStage ?? "eval_failed",
                    },
              },
            ],
          },
        ],
      },
    ],
  };

  return requestJson(params.fetchImpl, `${params.base}/api/public/otel/v1/traces`, {
    method: "POST",
    authHeader: params.authHeader,
    body: payload,
    extraHeaders: { "x-langfuse-ingestion-version": "4" },
    stage: "eval.langfuse.otel_experiment_span",
  });
}

function buildTrialScorePayloads(params: {
  readonly suite: string;
  readonly caseId: string;
  readonly trial: EvalTrialResult;
  readonly traceId: string;
  readonly rootSpanId?: string;
  readonly report: EvalRunReport;
}): Array<Record<string, unknown>> {
  const { suite, caseId, trial, traceId, rootSpanId, report } = params;
  const baseMeta = {
    suite,
    caseId,
    trialIndex: trial.trialIndex,
    mode: report.mode,
    model: report.model,
    ...(report.datasetSplit ? { split: report.datasetSplit } : {}),
    ...(report.datasetVersion ? { version: report.datasetVersion } : {}),
    ...(trial.failureStage ? { failureStage: trial.failureStage } : {}),
  };
  const comment = `suite=${suite} case=${caseId} trial=${trial.trialIndex}${trial.failureStage ? ` stage=${trial.failureStage}` : ""}`;
  const obsField = rootSpanId ? { observationId: rootSpanId } : {};

  const payloads: Array<Record<string, unknown>> = [
    {
      traceId,
      ...obsField,
      name: "eval_pass",
      value: trial.passed ? 1 : 0,
      dataType: "NUMERIC",
      comment,
      metadata: baseMeta,
    },
    {
      traceId,
      ...obsField,
      name: "eval_score",
      value: trial.score,
      dataType: "NUMERIC",
      comment,
      metadata: baseMeta,
    },
    {
      traceId,
      ...obsField,
      name: "eval_critical_pass",
      value: trial.criticalFailed ? 0 : 1,
      dataType: "NUMERIC",
      comment,
      metadata: baseMeta,
    },
  ];

  if (trial.funnelScores) {
    for (const [metricName, value] of Object.entries(trial.funnelScores)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      payloads.push({
        traceId,
        ...obsField,
        name: metricName,
        value,
        dataType: "NUMERIC",
        comment,
        metadata: baseMeta,
      });
    }
  }

  let hasExplicitFailureStage = false;
  if (trial.categoricalScores) {
    for (const [metricName, value] of Object.entries(trial.categoricalScores)) {
      if (typeof value !== "string" || !value.trim()) continue;
      if (metricName === "failure_stage") hasExplicitFailureStage = true;
      payloads.push({
        traceId,
        ...obsField,
        name: metricName,
        value,
        dataType: "CATEGORICAL",
        comment,
        metadata: baseMeta,
      });
    }
  }

  if (trial.failureStage && !hasExplicitFailureStage) {
    payloads.push({
      traceId,
      ...obsField,
      name: "failure_stage",
      value: trial.failureStage,
      dataType: "CATEGORICAL",
      comment,
      metadata: baseMeta,
    });
  }

  return payloads;
}

export function exportLangfuseExperimentBundle(params: {
  readonly filePath: string;
  readonly report: EvalRunReport;
  readonly casesBySuite: ReadonlyMap<
    string,
    ReadonlyArray<{
      readonly id: string;
      readonly title?: string;
      readonly tags?: readonly string[];
      readonly priority?: "p0" | "p1" | "p2";
      readonly input: unknown;
      readonly expected: unknown;
    }>
  >;
}): string {
  const bundle: LangfuseExperimentExportBundle = {
    schemaVersion: 1,
    apiVersion: "v4",
    exportedAt: new Date().toISOString(),
    ...(params.report.datasetSplit ? { datasetSplit: params.report.datasetSplit } : {}),
    ...(params.report.datasetVersion ? { datasetVersion: params.report.datasetVersion } : {}),
    report: params.report,
    casesBySuite: Object.fromEntries(
      [...params.casesBySuite.entries()].map(([suite, items]) => [
        suite,
        items.map((item) => ({
          id: item.id,
          ...(item.title ? { title: item.title } : {}),
          ...(item.tags ? { tags: item.tags } : {}),
          ...(item.priority ? { priority: item.priority } : {}),
          input: item.input,
          expected: item.expected,
        })),
      ]),
    ),
  };
  fs.mkdirSync(path.dirname(params.filePath), { recursive: true });
  fs.writeFileSync(params.filePath, JSON.stringify(bundle, null, 2) + "\n", "utf8");
  return params.filePath;
}

export async function replayLangfuseExperimentBundle(
  bundlePath: string,
  config: LangfuseSyncConfig,
): Promise<LangfuseSyncSummary> {
  const raw = JSON.parse(fs.readFileSync(bundlePath, "utf8")) as LangfuseExperimentExportBundle;
  if (raw?.schemaVersion !== 1 || !raw.report || !raw.casesBySuite) {
    throw Object.assign(new Error(`Invalid Langfuse experiment bundle: ${bundlePath}`), {
      stage: "eval.langfuse.replay",
      code: "ERR_INVALID_LANGFUSE_BUNDLE",
    });
  }
  // Reset experimentLinkedInOtel when replaying so synthetic v4 OTel spans are emitted cleanly.
  const replayedReport: EvalRunReport = {
    ...raw.report,
    suites: raw.report.suites.map((s) => ({
      ...s,
      caseAggregates: s.caseAggregates.map((c) => ({
        ...c,
        trialResults: c.trialResults.map((t) => ({
          ...t,
          experimentLinkedInOtel: false,
        })),
      })),
    })),
  };
  const casesMap = new Map(Object.entries(raw.casesBySuite));
  return syncReportToLangfuse(replayedReport, casesMap, {
    ...config,
    datasetSplit: config.datasetSplit ?? raw.datasetSplit,
    datasetVersion: config.datasetVersion ?? raw.datasetVersion,
  });
}

/**
 * Syncs an eval run to Langfuse v4 (`docker-compose.langfuse.yml`, `events_only` mode):
 * - Datasets via `POST /api/public/v2/datasets` (split-isolated `dev` / `holdout`)
 * - Dataset items via `POST /api/public/dataset-items`
 * - Native v4 Experiments via OTel `langfuse.experiment.*` spans (`/api/public/otel/v1/traces`, header `x-langfuse-ingestion-version: 4`)
 * - Funnel numeric scores & `failure_stage` categorical labels via `POST /api/public/scores`
 */
export async function syncReportToLangfuse(
  report: EvalRunReport,
  casesBySuite: ReadonlyMap<
    string,
    ReadonlyArray<{
      readonly id: string;
      readonly title?: string;
      readonly tags?: readonly string[];
      readonly priority?: "p0" | "p1" | "p2";
      readonly input: unknown;
      readonly expected: unknown;
    }>
  >,
  config: LangfuseSyncConfig,
  preparedSession?: PreparedLangfuseSession,
): Promise<LangfuseSyncSummary> {
  const fetchFn = config.fetch ?? fetch;
  const base = config.baseUrl.replace(/\/$/, "");
  const authHeader = buildAuthHeader(config.publicKey, config.secretKey);
  const split = config.datasetSplit ?? report.datasetSplit;
  const version = config.datasetVersion ?? report.datasetVersion;
  const runName =
    config.experimentName ??
    `${report.runId}${report.label ? ` [${report.label}]` : ""} (${report.model})`;

  let exportPath: string | undefined;
  if (config.exportPath) {
    exportPath = exportLangfuseExperimentBundle({
      filePath: config.exportPath,
      report,
      casesBySuite,
    });
  }

  let syncedDatasets = preparedSession?.syncedDatasets ?? 0;
  let syncedItems = preparedSession?.syncedItems ?? 0;
  let syncedRunItems = 0;
  let syncedScores = 0;
  const errors: EvalFailure[] = [...(preparedSession?.errors ?? [])];
  const datasetIds: Record<string, string> = {};
  const experimentIds: Record<string, string> = {};

  for (const suiteSummary of report.suites) {
    let prepared = preparedSession?.bySuite.get(suiteSummary.suite);
    const caseMap = new Map(
      (casesBySuite.get(suiteSummary.suite) ?? []).map((c) => [c.id, c]),
    );

    if (!prepared) {
      const dsRes = await upsertLangfuseDataset(fetchFn, base, authHeader, {
        suite: suiteSummary.suite,
        title: suiteSummary.title,
        split,
        version,
      });
      if (!dsRes.ok) {
        errors.push(dsRes.failure);
        continue;
      }
      syncedDatasets++;

      const itemIdsByCaseId = new Map<string, string>();
      for (const agg of suiteSummary.caseAggregates) {
        const rawCase = caseMap.get(agg.caseId);
        const itemId = buildLangfuseDatasetItemId(suiteSummary.suite, agg.caseId, split);
        const itemRes = await requestJson<{ id?: string }>(
          fetchFn,
          `${base}/api/public/dataset-items`,
          {
            method: "POST",
            authHeader,
            body: {
              id: itemId,
              datasetName: dsRes.datasetName,
              input: rawCase?.input ?? { caseId: agg.caseId },
              expectedOutput: rawCase?.expected ?? {},
              metadata: {
                suite: suiteSummary.suite,
                caseId: agg.caseId,
                title: agg.title,
                tags: agg.tags,
                ...(agg.priority ? { priority: agg.priority } : {}),
                ...(split ? { split } : {}),
                ...(version ? { version } : {}),
              },
            },
            stage: "eval.langfuse.upsert_item",
          },
        );
        if (itemRes.ok) {
          syncedItems++;
          itemIdsByCaseId.set(agg.caseId, itemRes.data?.id ?? itemId);
        } else if (itemRes.failure) {
          errors.push(itemRes.failure);
        }
      }

      prepared = {
        suite: suiteSummary.suite,
        datasetName: dsRes.datasetName,
        datasetId: dsRes.datasetId,
        experimentId: buildLangfuseExperimentId(report.runId, suiteSummary.suite, split),
        experimentName: runName,
        experimentDescription:
          config.experimentDescription ??
          `Super-LOOI eval mode=${report.mode} model=${report.model}${split ? ` split=${split}` : ""}`,
        itemIdsByCaseId,
      };
    }

    datasetIds[suiteSummary.suite] = prepared.datasetId;
    experimentIds[suiteSummary.suite] = prepared.experimentId;

    for (const agg of suiteSummary.caseAggregates) {
      const rawCase = caseMap.get(agg.caseId);
      const itemId =
        prepared.itemIdsByCaseId.get(agg.caseId) ??
        buildLangfuseDatasetItemId(suiteSummary.suite, agg.caseId, split);

      for (const trial of agg.trialResults) {
        if (trial.experimentLinkedInOtel && !trial.traceId) continue;
        const traceId = normalizeHexId(trial.traceId, 32);
        const rootSpanId = normalizeHexId(trial.rootSpanId, 16);

        if (trial.experimentLinkedInOtel) {
          syncedRunItems++;
        } else {
          const otelRes = await emitSyntheticExperimentSpanV4({
            fetchImpl: fetchFn,
            base,
            authHeader,
            traceId,
            rootSpanId,
            suite: suiteSummary.suite,
            caseId: agg.caseId,
            trial,
            rawInput: rawCase?.input,
            rawExpected: rawCase?.expected,
            prepared,
            itemId,
            report,
          });
          if (otelRes.ok) syncedRunItems++;
          else if (otelRes.failure) errors.push(otelRes.failure);
        }

        const scorePayloads = buildTrialScorePayloads({
          suite: suiteSummary.suite,
          caseId: agg.caseId,
          trial,
          traceId,
          rootSpanId,
          report,
        });
        for (const payload of scorePayloads) {
          const scoreRes = await requestJson(fetchFn, `${base}/api/public/scores`, {
            method: "POST",
            authHeader,
            body: payload,
            stage: "eval.langfuse.post_score",
          });
          if (scoreRes.ok) syncedScores++;
          else if (scoreRes.failure) errors.push(scoreRes.failure);
        }
      }
    }
  }

  return {
    enabled: true,
    apiVersion: "v4",
    runName,
    datasetIds,
    experimentIds,
    ...(exportPath ? { exportPath } : {}),
    syncedDatasets,
    syncedItems,
    syncedRunItems,
    syncedScores,
    errors,
  };
}

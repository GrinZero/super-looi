import type { EvalFailure, EvalRunReport, LangfuseSyncSummary } from "./types.js";

export interface LangfuseSyncConfig {
  readonly baseUrl: string;
  readonly publicKey: string;
  readonly secretKey: string;
  readonly fetch?: typeof fetch;
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  authHeader: string,
  body: unknown,
  stage: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly failure: EvalFailure }> {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return { ok: true };
    const text = await res.text().catch(() => "");
    return {
      ok: false,
      failure: {
        stage,
        code: res.status,
        reason: `Langfuse HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`,
      },
    };
  } catch (error) {
    return {
      ok: false,
      failure: {
        stage,
        code: "ERR_LANGFUSE_NETWORK",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Syncs an offline eval run's datasets, dataset items, trace run links, and numeric scores
 * to a self-hosted Langfuse instance (`docker-compose.langfuse.yml`) using Public API v2.
 */
export async function syncReportToLangfuse(
  report: EvalRunReport,
  casesBySuite: ReadonlyMap<string, ReadonlyArray<{ readonly id: string; readonly input: unknown; readonly expected: unknown }>>,
  config: LangfuseSyncConfig,
): Promise<LangfuseSyncSummary> {
  const fetchImpl = config.fetch ?? fetch;
  const base = config.baseUrl.replace(/\/$/, "");
  const authHeader = `Basic ${Buffer.from(`${config.publicKey}:${config.secretKey}`).toString("base64")}`;
  const runName = `${report.runId} (${report.model})`;

  let syncedDatasets = 0;
  let syncedItems = 0;
  let syncedRunItems = 0;
  let syncedScores = 0;
  const errors: EvalFailure[] = [];

  for (const suiteSummary of report.suites) {
    const datasetName = `super-looi-eval/${suiteSummary.suite}`;
    const dsRes = await postJson(
      fetchImpl,
      `${base}/api/public/v2/datasets`,
      authHeader,
      {
        name: datasetName,
        description: suiteSummary.title,
        metadata: { suite: suiteSummary.suite },
      },
      "eval.langfuse.create_dataset",
    );
    if (dsRes.ok) syncedDatasets++;
    else errors.push(dsRes.failure);

    const caseMap = new Map(
      (casesBySuite.get(suiteSummary.suite) ?? []).map((c) => [c.id, c]),
    );

    for (const agg of suiteSummary.caseAggregates) {
      const rawCase = caseMap.get(agg.caseId);
      const itemId = `${suiteSummary.suite}:${agg.caseId}`;
      const itemRes = await postJson(
        fetchImpl,
        `${base}/api/public/dataset-items`,
        authHeader,
        {
          id: itemId,
          datasetName,
          input: rawCase?.input ?? { caseId: agg.caseId },
          expectedOutput: rawCase?.expected ?? {},
          metadata: { tags: agg.tags, title: agg.title, priority: agg.priority },
        },
        "eval.langfuse.upsert_item",
      );
      if (itemRes.ok) syncedItems++;
      else errors.push(itemRes.failure);

      for (const trial of agg.trialResults) {
        if (!trial.traceId) continue;
        const runItemRes = await postJson(
          fetchImpl,
          `${base}/api/public/dataset-run-items`,
          authHeader,
          {
            runName,
            datasetItemId: itemId,
            traceId: trial.traceId,
            metadata: {
              trialIndex: trial.trialIndex,
              mode: report.mode,
              model: report.model,
            },
          },
          "eval.langfuse.link_run_item",
        );
        if (runItemRes.ok) syncedRunItems++;
        else errors.push(runItemRes.failure);

        const scores = [
          { name: "eval_pass", value: trial.passed ? 1 : 0 },
          { name: "eval_score", value: trial.score },
          { name: "eval_critical_pass", value: trial.criticalFailed ? 0 : 1 },
        ];
        for (const s of scores) {
          const scoreRes = await postJson(
            fetchImpl,
            `${base}/api/public/scores`,
            authHeader,
            {
              traceId: trial.traceId,
              name: s.name,
              value: s.value,
              dataType: "NUMERIC",
              comment: `suite=${suiteSummary.suite} case=${agg.caseId} trial=${trial.trialIndex}`,
            },
            "eval.langfuse.post_score",
          );
          if (scoreRes.ok) syncedScores++;
          else errors.push(scoreRes.failure);
        }
      }
    }
  }

  return {
    enabled: true,
    runName,
    syncedDatasets,
    syncedItems,
    syncedRunItems,
    syncedScores,
    errors,
  };
}

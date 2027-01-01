import type { EvalComparisonReport, EvalRunReport, EvalSuiteSummary } from "./types.js";

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function signedPct(delta: number): string {
  const val = (delta * 100).toFixed(1);
  return delta > 0 ? `+${val}%` : `${val}%`;
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : " ".repeat(width - text.length) + text;
}

export function formatTerminalScorecard(
  report: EvalRunReport,
  comparison?: EvalComparisonReport,
): string {
  const lines: string[] = [];
  lines.push("");
  lines.push("================ Super-LOOI Offline Evaluation Scorecard ================");
  lines.push(
    `Run: ${report.runId}${report.label ? ` (${report.label})` : ""} | Mode: ${report.mode} | Model: ${report.model} | Trials/Case: ${report.trialsPerCase}`,
  );
  lines.push(
    `Overall: ${report.overall.totalPasses}/${report.overall.totalTrials} passed (${pct(report.overall.passRate)}, 95% CI [${pct(report.overall.wilson95.low)}, ${pct(report.overall.wilson95.high)}]) | Score: ${report.overall.meanScore.toFixed(3)} | Critical Failures: ${report.overall.criticalFailures}`,
  );
  lines.push(
    `Reliability: pass@1=${pct(report.overall.passAt1)}, pass@${report.trialsPerCase}=${pct(report.overall.passAtK)}, pass^${report.trialsPerCase}=${pct(report.overall.passPowK)} | P50/P95=${report.overall.latency.p50}/${report.overall.latency.p95}ms | Tokens=${report.overall.usage.totalTokens} | Cost=$${report.overall.usage.costUsd.toFixed(4)}`,
  );
  lines.push("-------------------------------------------------------------------------");
  lines.push(
    [
      padRight("Suite", 20),
      padLeft("Cases", 6),
      padLeft("Pass%", 7),
      padLeft("pass^k", 7),
      padLeft("Score", 7),
      padLeft("Crit", 5),
      padLeft("P95ms", 8),
      padLeft("Tokens", 8),
    ].join(" | "),
  );
  lines.push("-------------------------------------------------------------------------");

  for (const s of report.suites) {
    lines.push(
      [
        padRight(s.suite, 20),
        padLeft(String(s.cases), 6),
        padLeft(pct(s.passRate), 7),
        padLeft(pct(s.passPowK), 7),
        padLeft(s.meanScore.toFixed(3), 7),
        padLeft(String(s.criticalFailures), 5),
        padLeft(String(s.latency.p95), 8),
        padLeft(String(s.usage.totalTokens), 8),
      ].join(" | "),
    );
    if (s.classification) {
      const c = s.classification;
      lines.push(
        `  └─ Binary F1=${c.f1.toFixed(3)} (Precision=${c.precision.toFixed(3)}, Recall=${c.recall.toFixed(3)}, FPR=${pct(c.falsePositiveRate)}, TP=${c.counts.tp}/FP=${c.counts.fp}/TN=${c.counts.tn}/FN=${c.counts.fn})`,
      );
    }
    const trials = s.caseAggregates.flatMap((c) => c.trialResults);
    const funnelKeys = new Set<string>();
    const failureCounts = new Map<string, number>();
    for (const t of trials) {
      if (t.funnelScores) {
        for (const k of Object.keys(t.funnelScores)) funnelKeys.add(k);
      }
      if (t.failureStage && t.failureStage !== "NONE") {
        failureCounts.set(t.failureStage, (failureCounts.get(t.failureStage) ?? 0) + 1);
      }
    }
    if (funnelKeys.size > 0) {
      const parts = [...funnelKeys].map((k) => {
        const vals = trials
          .map((t) => t.funnelScores?.[k])
          .filter((v): v is number => typeof v === "number");
        const mean = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
        if (k.endsWith("_bytes")) return `${k}=${Math.round(mean)}B`;
        if (k.endsWith("_ms")) return `${k}=${Math.round(mean)}ms`;
        return `${k}=${pct(mean)}`;
      });
      lines.push(`  └─ Funnel: ${parts.join(" | ")}`);
    }
    if (failureCounts.size > 0) {
      const top = [...failureCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([stage, count]) => `${stage}:${count}`)
        .join(", ");
      lines.push(`  └─ Failure stages: ${top}`);
    }
  }

  const failedCases = report.suites.flatMap((s) =>
    s.caseAggregates.filter((c) => c.passes < c.trials),
  );
  if (failedCases.length > 0) {
    lines.push("-------------------------------------------------------------------------");
    lines.push(`Failed / Flaky Cases (${failedCases.length}):`);
    for (const c of failedCases.slice(0, 20)) {
      const firstFailedCheck = c.trialResults
        .flatMap((t) => t.checks)
        .find((chk) => !chk.passed);
      lines.push(
        `  - [${c.suite}] ${c.caseId} (${c.passes}/${c.trials} pass, score=${c.meanScore.toFixed(3)})${firstFailedCheck ? ` -> ${firstFailedCheck.id}: ${firstFailedCheck.detail ?? firstFailedCheck.label}` : ""}`,
      );
    }
  }

  if (comparison) {
    lines.push("-------------------------------------------------------------------------");
    lines.push(
      `A/B Diff vs ${comparison.baselineRunId} (${comparison.baselineModel} -> ${comparison.candidateModel}):`,
    );
    lines.push(
      `  Pass Rate Delta: ${signedPct(comparison.overall.passRateDelta)} | Score Delta: ${comparison.overall.scoreDelta >= 0 ? "+" : ""}${comparison.overall.scoreDelta.toFixed(4)} (95% Boot CI [${comparison.overall.bootstrapScoreDelta95.low.toFixed(4)}, ${comparison.overall.bootstrapScoreDelta95.high.toFixed(4)}])`,
    );
    lines.push(
      `  McNemar Discordant (b=${comparison.overall.discordantB}, c=${comparison.overall.discordantC}) exact p=${comparison.overall.mcnemarPValue} | Gate: ${comparison.gatePassed ? "PASS" : "BLOCKED"}`,
    );
    for (const v of comparison.gateViolations) {
      lines.push(`  ! Gate Violation [${v.gate}]: ${v.message}`);
    }
  }

  if (report.langfuseSync?.enabled) {
    const lf = report.langfuseSync;
    lines.push("-------------------------------------------------------------------------");
    lines.push(
      `Langfuse Sync: run="${lf.runName}" datasets=${lf.syncedDatasets} items=${lf.syncedItems} runItems=${lf.syncedRunItems} scores=${lf.syncedScores} errors=${lf.errors.length}`,
    );
  }
  lines.push("=========================================================================");
  return lines.join("\n");
}

function escapeInlineHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderSliceRows(suites: readonly EvalSuiteSummary[]): string[] {
  const rows: string[] = [];
  for (const s of suites) {
    for (const slice of s.slices) {
      rows.push(
        `| \`${s.suite}\` | \`${slice.tag}\` | ${slice.cases} | ${pct(slice.passRate)} | ${pct(slice.passPowK)} | ${slice.meanScore.toFixed(3)} | ${slice.p95LatencyMs} ms |`,
      );
    }
  }
  return rows;
}

export function formatMarkdownReport(
  report: EvalRunReport,
  comparison?: EvalComparisonReport,
): string {
  const md: string[] = [];
  md.push(`# Super-LOOI 离线评估报告（Offline Eval Report）`);
  md.push("");
  md.push(
    `- **Run ID**: \`${report.runId}\`${report.label ? ` (${report.label})` : ""}`,
  );
  md.push(`- **时间**: \`${report.createdAt}\` | **模式**: \`${report.mode}\` | **模型**: \`${report.model}\``);
  md.push(
    `- **总览**: **${report.overall.totalPasses}/${report.overall.totalTrials}** 通过（**${pct(report.overall.passRate)}**, 95% Wilson CI \`[${pct(report.overall.wilson95.low)}, ${pct(report.overall.wilson95.high)}]\`），平均分 **${report.overall.meanScore.toFixed(3)}**，关键熔断失败 **${report.overall.criticalFailures}**`,
  );
  md.push(
    `- **可靠性与成本**: \`pass@1=${pct(report.overall.passAt1)}\` · \`pass^${report.trialsPerCase}=${pct(report.overall.passPowK)}\` · P50/P95 \`${report.overall.latency.p50} / ${report.overall.latency.p95} ms\` · Tokens \`${report.overall.usage.totalTokens}\` · 估算成本 \`$${report.overall.usage.costUsd.toFixed(4)}\``,
  );
  md.push("");

  md.push("## 各套件得分（Suite Summary）");
  md.push("");
  md.push("| 套件 (Suite) | 用例数 | 通过率 (Pass%) | 95% Wilson CI | `pass^k` | 平均分 | 关键失败 | P95 延迟 | Tokens |");
  md.push("| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |");
  for (const s of report.suites) {
    md.push(
      `| \`${s.suite}\` | ${s.cases} | ${pct(s.passRate)} | [${pct(s.wilson95.low)}, ${pct(s.wilson95.high)}] | ${pct(s.passPowK)} | ${s.meanScore.toFixed(3)} | ${s.criticalFailures} | ${s.latency.p95} ms | ${s.usage.totalTokens} |`,
    );
  }
  md.push("");

  if (comparison) {
    md.push("## A/B 回归对比（Baseline vs Candidate）");
    md.push("");
    md.push(
      `- **基线**: \`${comparison.baselineRunId}\` (\`${comparison.baselineModel}\`) → **候选**: \`${comparison.candidateRunId}\` (\`${comparison.candidateModel}\`)`,
    );
    md.push(
      `- **总体变化**: 通过率 \`${signedPct(comparison.overall.passRateDelta)}\` | 分数均值 \`${comparison.overall.scoreDelta >= 0 ? "+" : ""}${comparison.overall.scoreDelta.toFixed(4)}\`（95% Bootstrap CI \`[${comparison.overall.bootstrapScoreDelta95.low.toFixed(4)}, ${comparison.overall.bootstrapScoreDelta95.high.toFixed(4)}]\`）`,
    );
    md.push(
      `- **McNemar 精确检验**: \`b=${comparison.overall.discordantB}, c=${comparison.overall.discordantC}, p=${comparison.overall.mcnemarPValue}\` | **回归门禁**: ${comparison.gatePassed ? "**PASS**" : "**BLOCKED**"}`,
    );
    md.push("");
    md.push("| Suite | Matched | Baseline | Candidate | Delta | McNemar p | Boot 95% CI |");
    md.push("| --- | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const s of comparison.suites) {
      md.push(
        `| \`${s.suite}\` | ${s.matchedCases} | ${pct(s.baselinePassRate)} | ${pct(s.candidatePassRate)} | ${signedPct(s.passRateDelta)} | ${s.mcnemarPValue} | [${s.bootstrapScoreDelta95.low.toFixed(3)}, ${s.bootstrapScoreDelta95.high.toFixed(3)}] |`,
      );
    }
    md.push("");
    if (comparison.gateViolations.length > 0) {
      md.push("### 门禁拦截项（Gate Violations）");
      for (const v of comparison.gateViolations) {
        md.push(`- **${v.gate}**: ${v.message}`);
      }
      md.push("");
    }
  }

  const sliceRows = renderSliceRows(report.suites);
  if (sliceRows.length > 0) {
    md.push("<details>");
    md.push("<summary>按标签分切片统计（Tag Slices）</summary>");
    md.push("");
    md.push("| Suite | Tag | Cases | Pass% | `pass^k` | Mean Score | P95 Latency |");
    md.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    md.push(...sliceRows);
    md.push("");
    md.push("</details>");
    md.push("");
  }

  const failed = report.suites.flatMap((s) =>
    s.caseAggregates.filter((c) => c.passes < c.trials),
  );
  if (failed.length > 0) {
    md.push(`## 失败与波动用例（${failed.length}）`);
    md.push("");
    for (const c of failed) {
      md.push(`<details>`);
      md.push(
        `<summary>[<code>${escapeInlineHtml(c.suite)}</code>] <code>${escapeInlineHtml(c.caseId)}</code> — ${escapeInlineHtml(c.title)} (${c.passes}/${c.trials}, score=${c.meanScore.toFixed(3)})</summary>`,
      );
      md.push("");
      for (const trial of c.trialResults) {
        md.push(`- Trial #${trial.trialIndex}: passed=${trial.passed}, score=${trial.score}`);
        for (const chk of trial.checks.filter((k) => !k.passed)) {
          md.push(`  - [${chk.critical ? "CRITICAL" : "CHECK"}] \`${chk.id}\`: ${chk.detail ?? chk.label}`);
        }
      }
      md.push("</details>");
      md.push("");
    }
  }

  return md.join("\n");
}

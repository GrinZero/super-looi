import type { EvalComparisonReport, EvalRunReport } from "./types.js";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeEmbeddedJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * Generates a self-contained offline interactive HTML5 evaluation dashboard
 * with zero external CDN dependencies, suite/tag/status filtering, and check-level diagnostics.
 */
export function renderHtmlDashboard(
  report: EvalRunReport,
  comparison?: EvalComparisonReport,
): string {
  const payload = safeEmbeddedJson({ report, comparison });
  const title = `Super-LOOI Eval Dashboard · ${escapeHtml(report.runId)}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root {
    --bg: #0b0e14;
    --panel: #131823;
    --panel-2: #19202e;
    --border: #252f42;
    --text: #e6ecf5;
    --muted: #8b9bb4;
    --accent: #38bdf8;
    --ok: #34d399;
    --warn: #fbbf24;
    --bad: #f87171;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  [data-theme="light"] {
    --bg: #f4f6fa;
    --panel: #ffffff;
    --panel-2: #f8fafc;
    --border: #dce3ee;
    --text: #0f172a;
    --muted: #64748b;
    --accent: #0284c7;
    --ok: #059669;
    --warn: #d97706;
    --bad: #dc2626;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); line-height: 1.5; }
  .wrap { max-width: 1280px; margin: 0 auto; padding: 24px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 20px; }
  h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
  .meta { color: var(--muted); font-size: 13px; font-family: var(--mono); }
  .btn { background: var(--panel); color: var(--text); border: 1px solid var(--border); padding: 7px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; }
  .btn:hover { border-color: var(--accent); }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .card-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .card-val { font-size: 24px; font-weight: 700; margin-top: 4px; font-family: var(--mono); }
  .card-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .section { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 20px; }
  .section h2 { margin: 0 0 12px; font-size: 15px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  .num { text-align: right; font-family: var(--mono); }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
  select, input[type="search"] { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px; font-size: 13px; }
  input[type="search"] { min-width: 240px; flex: 1; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; font-family: var(--mono); }
  .pill-ok { background: rgba(52,211,153,0.15); color: var(--ok); }
  .pill-bad { background: rgba(248,113,113,0.15); color: var(--bad); }
  .pill-warn { background: rgba(251,191,36,0.15); color: var(--warn); }
  .pill-tag { background: var(--panel-2); color: var(--muted); border: 1px solid var(--border); margin-right: 4px; }
  .case-row { cursor: pointer; }
  .case-row:hover { background: var(--panel-2); }
  .detail-box { background: var(--panel-2); padding: 12px; border-radius: 8px; margin: 6px 0; font-size: 12px; }
  pre { margin: 8px 0 0; white-space: pre-wrap; word-break: break-word; font-family: var(--mono); font-size: 11px; color: var(--muted); }
  .ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Super-LOOI 离线评估看板（Offline Evaluation Dashboard）</h1>
      <div class="meta" id="run-meta"></div>
    </div>
    <button class="btn" id="theme-toggle" type="button">切换浅/深色主题</button>
  </header>

  <div class="cards" id="kpi-cards"></div>
  <div class="section" id="ab-section" style="display:none"></div>
  <div class="section">
    <h2>套件概览（Suites）</h2>
    <table>
      <thead>
        <tr>
          <th>Suite</th><th class="num">Cases</th><th class="num">Pass%</th><th>95% Wilson CI</th>
          <th class="num">pass^k</th><th class="num">Mean Score</th><th class="num">Critical</th>
          <th class="num">P95 ms</th><th class="num">Tokens</th><th class="num">Cost $</th>
        </tr>
      </thead>
      <tbody id="suites-tbody"></tbody>
    </table>
  </div>

  <div class="section">
    <h2>用例明细与归因（Case Diagnostics）</h2>
    <div class="controls">
      <select id="filter-suite"><option value="all">全部 Suite</option></select>
      <select id="filter-status">
        <option value="all">全部状态</option>
        <option value="failed">仅失败 / 波动</option>
        <option value="critical">仅关键熔断失败</option>
        <option value="passed">仅全部通过</option>
      </select>
      <select id="filter-tag"><option value="all">全部标签</option></select>
      <input type="search" id="filter-q" placeholder="搜索 caseId / title / check..." />
    </div>
    <table>
      <thead>
        <tr>
          <th>Suite</th><th>Case ID</th><th>标题 & 标签</th>
          <th class="num">Pass</th><th class="num">Score</th><th class="num">P95 ms</th><th>状态</th>
        </tr>
      </thead>
      <tbody id="cases-tbody"></tbody>
    </table>
  </div>
</div>

<script id="eval-data" type="application/json">${payload}</script>
<script>
(function(){
  const data = JSON.parse(document.getElementById("eval-data").textContent);
  const report = data.report;
  const cmp = data.comparison;
  const esc = (s) => String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
  const pct = (v) => (Number(v || 0) * 100).toFixed(1) + "%";

  document.getElementById("theme-toggle").onclick = () => {
    const root = document.documentElement;
    root.setAttribute("data-theme", root.getAttribute("data-theme") === "light" ? "dark" : "light");
  };

  document.getElementById("run-meta").textContent =
    "Run: " + report.runId + " · Mode: " + report.mode + " · Model: " + report.model +
    " · Trials/Case: " + report.trialsPerCase + " · Generated: " + report.createdAt;

  const o = report.overall;
  const kpis = [
    ["总通过率 (Pass Rate)", pct(o.passRate), o.totalPasses + "/" + o.totalTrials + " trials · 95% CI [" + pct(o.wilson95.low) + ", " + pct(o.wilson95.high) + "]"],
    ["稳定性 pass^" + report.trialsPerCase, pct(o.passPowK), "能力上限 pass@k = " + pct(o.passAtK)],
    ["加权平均分", o.meanScore.toFixed(3), "关键熔断失败: " + o.criticalFailures],
    ["P95 延迟", o.latency.p95 + " ms", "P50=" + o.latency.p50 + "ms · Max=" + o.latency.max + "ms"],
    ["Token 与估算成本", o.usage.totalTokens.toLocaleString(), "$" + o.usage.costUsd.toFixed(4) + " (" + o.usage.calls + " calls)"]
  ];
  document.getElementById("kpi-cards").innerHTML = kpis.map(([label, val, sub]) =>
    '<div class="card"><div class="card-label">' + esc(label) + '</div><div class="card-val">' + esc(val) + '</div><div class="card-sub">' + esc(sub) + '</div></div>'
  ).join("");

  if (cmp) {
    const ab = document.getElementById("ab-section");
    ab.style.display = "block";
    ab.innerHTML = '<h2>A/B 对比（vs ' + esc(cmp.baselineRunId) + ' · ' + esc(cmp.baselineModel) + ' → ' + esc(cmp.candidateModel) + '）</h2>' +
      '<p>Pass Delta: <strong>' + esc((cmp.overall.passRateDelta * 100).toFixed(1) + "%") + '</strong> · Score Delta: <strong>' +
      esc(cmp.overall.scoreDelta.toFixed(4)) + '</strong> (95% Boot CI [' + esc(cmp.overall.bootstrapScoreDelta95.low) + ', ' + esc(cmp.overall.bootstrapScoreDelta95.high) +
      ']) · McNemar p=' + esc(cmp.overall.mcnemarPValue) + ' · Gate: <span class="pill ' + (cmp.gatePassed ? 'pill-ok' : 'pill-bad') + '">' + (cmp.gatePassed ? 'PASS' : 'BLOCKED') + '</span></p>';
  }

  document.getElementById("suites-tbody").innerHTML = report.suites.map((s) =>
    '<tr><td><code>' + esc(s.suite) + '</code><br><span class="meta">' + esc(s.title) + '</span></td>' +
    '<td class="num">' + s.cases + '</td><td class="num">' + pct(s.passRate) + '</td>' +
    '<td>[' + pct(s.wilson95.low) + ', ' + pct(s.wilson95.high) + ']</td>' +
    '<td class="num">' + pct(s.passPowK) + '</td><td class="num">' + s.meanScore.toFixed(3) + '</td>' +
    '<td class="num ' + (s.criticalFailures ? 'bad' : 'ok') + '">' + s.criticalFailures + '</td>' +
    '<td class="num">' + s.latency.p95 + '</td><td class="num">' + s.usage.totalTokens + '</td>' +
    '<td class="num">$' + s.usage.costUsd.toFixed(4) + '</td></tr>'
  ).join("");

  const allCases = report.suites.flatMap((s) => s.caseAggregates);
  const suiteSel = document.getElementById("filter-suite");
  report.suites.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.suite; opt.textContent = s.suite + " (" + s.cases + ")";
    suiteSel.appendChild(opt);
  });
  const tagSet = new Set();
  allCases.forEach((c) => c.tags.forEach((t) => tagSet.add(t)));
  const tagSel = document.getElementById("filter-tag");
  [...tagSet].sort().forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t; opt.textContent = t;
    tagSel.appendChild(opt);
  });

  const statusSel = document.getElementById("filter-status");
  const qInput = document.getElementById("filter-q");
  const expanded = new Set();

  function renderCases() {
    const suiteF = suiteSel.value;
    const statusF = statusSel.value;
    const tagF = tagSel.value;
    const q = qInput.value.trim().toLowerCase();
    const filtered = allCases.filter((c) => {
      if (suiteF !== "all" && c.suite !== suiteF) return false;
      if (tagF !== "all" && !c.tags.includes(tagF)) return false;
      if (statusF === "failed" && c.passes === c.trials) return false;
      if (statusF === "critical" && c.criticalFailures === 0) return false;
      if (statusF === "passed" && c.passes < c.trials) return false;
      if (q) {
        const hay = (c.caseId + " " + c.title + " " + c.tags.join(" ") + " " + JSON.stringify(c.trialResults)).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const rows = [];
    for (const c of filtered) {
      const key = c.suite + "::" + c.caseId;
      const badge = c.criticalFailures > 0
        ? '<span class="pill pill-bad">CRITICAL FAIL</span>'
        : c.passes < c.trials
          ? '<span class="pill pill-warn">FAILED</span>'
          : '<span class="pill pill-ok">PASS</span>';
      const tagsHtml = c.tags.map((t) => '<span class="pill pill-tag">' + esc(t) + '</span>').join("");
      rows.push(
        '<tr class="case-row" data-key="' + esc(key) + '"><td><code>' + esc(c.suite) + '</code></td><td><code>' + esc(c.caseId) + '</code></td><td>' +
        esc(c.title) + '<div style="margin-top:4px">' + tagsHtml + '</div></td><td class="num">' + c.passes + '/' + c.trials +
        '</td><td class="num">' + c.meanScore.toFixed(3) + '</td><td class="num">' + c.latency.p95 + '</td><td>' + badge + '</td></tr>'
      );
      if (expanded.has(key)) {
        const details = c.trialResults.map((t) => {
          const chks = t.checks.map((k) =>
            '<div><span class="' + (k.passed ? 'ok' : 'bad') + '">' + (k.passed ? '✓' : '✗') + '</span> <code>' + esc(k.id) + '</code>' +
            (k.critical ? ' <span class="pill pill-bad">CRITICAL</span>' : '') + ' — ' + esc(k.label) +
            (k.detail ? ' <span class="meta">(' + esc(k.detail) + ')</span>' : '') + '</div>'
          ).join("");
          return '<div class="detail-box"><strong>Trial #' + t.trialIndex + '</strong> (score=' + t.score + ', latency=' + t.latencyMs + 'ms)' +
            chks + '<pre>' + esc(JSON.stringify(t.output ?? {}, null, 2).slice(0, 1200)) + '</pre></div>';
        }).join("");
        rows.push('<tr><td colspan="7">' + details + '</td></tr>');
      }
    }
    const tbody = document.getElementById("cases-tbody");
    tbody.innerHTML = rows.join("") || '<tr><td colspan="7" class="meta">无匹配用例</td></tr>';
    tbody.querySelectorAll(".case-row").forEach((tr) => {
      tr.onclick = () => {
        const k = tr.getAttribute("data-key");
        if (expanded.has(k)) expanded.delete(k); else expanded.add(k);
        renderCases();
      };
    });
  }

  suiteSel.onchange = renderCases;
  statusSel.onchange = renderCases;
  tagSel.onchange = renderCases;
  qInput.oninput = renderCases;
  renderCases();
})();
</script>
</body>
</html>
`;
}

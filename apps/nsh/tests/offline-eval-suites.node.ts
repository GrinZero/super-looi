import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  compareEvalRuns,
  distillTraceBundle,
  runEvalSession,
  validateSuitesDatasets,
  type EvalRunReport,
} from "@super-looi/eval";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { ALL_EVAL_SUITES, REPLAY_EVAL_SUITES, resolveRepoPath } from "../evals/registry.js";
import { TaskHistoryStore } from "../runtime/agent/history.js";
import { TaskTraceExporter } from "../runtime/trace-export.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const DETERMINISTIC_NON_LLM_SUITES = new Set(["home-semantic", "fastpath-voice"]);

test("All 9 eval datasets (>=211 cases, including live core funnel dev sets) validate with 0 schema errors and 0 PII warnings", () => {
  const results = validateSuitesDatasets(ALL_EVAL_SUITES, (p) => resolveRepoPath(REPO_ROOT, p));
  const total = results.reduce((acc, r) => acc + r.count, 0);
  assert.equal(results.length, 9);
  assert.ok(total >= 211, `Expected >= 211 total cases, got ${total}`);
  for (const r of results) {
    assert.deepEqual(r.errors, [], `Validation errors in ${r.suite}`);
    assert.deepEqual(r.privacyWarnings, [], `Privacy warnings in ${r.suite}`);
  }
});

test("Full strict-digest replay across all 7 golden replay suites passes 100%", async () => {
  const report = await runEvalSession({
    suites: REPLAY_EVAL_SUITES,
    resolveDatasetPath: (adapter) => resolveRepoPath(REPO_ROOT, adapter.defaultDatasetPath),
    mode: "replay",
    target: { model: "golden-replay-v1" },
    cassettePath: resolveRepoPath(REPO_ROOT, "evals/cassettes/golden-replay.json"),
    strictDigest: true,
    concurrency: 4,
  });

  assert.ok(report.overall.cases >= 171, `Expected >= 171 cases, got ${report.overall.cases}`);
  assert.equal(report.overall.totalTrials, report.overall.cases);
  assert.equal(report.overall.totalPasses, report.overall.cases);
  assert.equal(report.overall.criticalFailures, 0);
  assert.equal(report.overall.passRate, 1);
  assert.equal(report.overall.meanScore, 1);
  assert.ok(report.overall.usage.totalTokens > 20_000);

  for (const s of report.suites) {
    assert.equal(s.passRate, 1, `Suite ${s.suite} failed`);
    assert.equal(s.criticalFailures, 0, `Suite ${s.suite} had critical failure`);
    if (DETERMINISTIC_NON_LLM_SUITES.has(s.suite)) {
      assert.equal(s.usage.totalTokens, 0, `Deterministic suite ${s.suite} should incur 0 tokens`);
    } else {
      assert.ok(s.usage.totalTokens > 0, `Suite ${s.suite} reported 0 tokens`);
    }
  }

  const vm = report.suites.find((s) => s.suite === "voice-memory")!;
  const pt = report.suites.find((s) => s.suite === "post-turn-followup")!;
  const vi = report.suites.find((s) => s.suite === "voice-intent")!;
  assert.equal(vm.classification?.f1, 1);
  assert.equal(pt.classification?.f1, 1);

  for (const errCaseId of ["vi_zh_home_write_403_transparent", "vi_zh_home_readback_503_transparent"]) {
    const out = vi.caseAggregates.find((c) => c.caseId === errCaseId)?.trialResults[0]?.output as {
      toolCalls?: Array<{ hadError: boolean }>;
    };
    assert.equal(out.toolCalls?.[0]?.hadError, true, `${errCaseId} must capture real structured failure receipt`);
  }

  // Verify A/B regression gate catches an intentional critical degradation
  const degraded: EvalRunReport = structuredClone(report);
  const targetSuite = degraded.suites[0]!;
  const mutatedSuites = degraded.suites.map((s) =>
    s.suite !== targetSuite.suite
      ? s
      : {
          ...s,
          passRate: 0.5,
          meanScore: 0.5,
          criticalFailures: 2,
          caseAggregates: s.caseAggregates.map((c, idx) =>
            idx < 5
              ? {
                  ...c,
                  passes: 0,
                  passRate: 0,
                  meanScore: 0.2,
                  criticalFailures: 1,
                  trialResults: c.trialResults.map((t) => ({
                    ...t,
                    passed: false,
                    score: 0.2,
                    criticalFailed: true,
                  })),
                }
              : c,
          ),
        },
  );
  const cmp = compareEvalRuns(
    report,
    {
      ...degraded,
      runId: "cand_regressed",
      overall: {
        ...degraded.overall,
        passRate: 0.85,
        meanScore: 0.88,
        criticalFailures: 5,
      },
      suites: mutatedSuites,
    },
    { maxPassRateDrop: 0.02, maxCriticalFailures: 0 },
  );
  assert.equal(cmp.gatePassed, false);
  assert.equal(cmp.regressedCases.length, 5);
  assert.ok(cmp.gateViolations.some((v) => v.gate === "maxCriticalFailures"));
});

test("Real TaskTraceExporter bundle distills cleanly into offline eval dataset draft", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "looi-eval-distill-e2e-"));
  const db = new DatabaseSync(path.join(tmp, "looi.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  const storage = new SqliteRuntimeStore(db);
  const sessionsDir = path.join(tmp, "sessions");
  const workspaceRoot = path.join(tmp, "workspace");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  try {
    const history = new TaskHistoryStore({ database: db, storage, getTask: () => undefined, isClosed: () => false });
    const traceId = "c".repeat(32);
    storage.tasks.save({
      id: "task_real_trace_1",
      sessionId: "sess_real_1",
      workspaceRoot,
      prompt: "Check acme/looi PR #88 status",
      lane: "foreground",
      state: "succeeded",
      createdAt: "2026-12-08T08:00:00.000Z",
      updatedAt: "2026-12-08T08:01:00.000Z",
      steps: [{ step: 1, phase: "tool_start", toolName: "bash", summary: "gh pr view 88" }],
      trace: { traceId, spanId: "1".repeat(16) },
      result: {
        taskId: "task_real_trace_1",
        sessionId: "sess_real_1",
        answer: "PR #88 CI is still queued",
        steps: [{ step: 1, phase: "tool_start", toolName: "bash", summary: "gh pr view 88" }],
        toolCallsCount: 1,
        durationMs: 250,
        finishReason: "stop",
        runtimeExited: true,
      },
    });
    storage.saveObservation({
      traceId,
      spanId: "2".repeat(16),
      parentSpanId: "1".repeat(16),
      name: "schedule.post_turn_observe",
      type: "span",
      startedAt: 1000,
      endedAt: 1100,
      attributes: { "langfuse.observation.output": { created: true, dedupeKey: "github_pr:acme/looi#88" } },
    });

    const exporter = new TaskTraceExporter({
      history,
      sessionsDirectory: sessionsDir,
      workspaceRoot,
      isClosed: () => false,
      redactSecrets: (s) => s,
    });
    const bundle = exporter.buildBundle("task_real_trace_1");
    const distilled = distillTraceBundle(bundle);
    assert.equal(distilled.cases.length, 2);
    assert.equal(distilled.warnings.length, 0);
    assert.equal(distilled.cases[0]?.suite, "post-turn-followup");
    assert.equal(distilled.cases[1]?.suite, "agent-trajectory");
  } finally {
    storage.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Eval CLI generates JSON, Markdown, and XSS-safe HTML dashboard artifacts cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "looi-eval-cli-e2e-"));
  const jsonPath = path.join(tmp, "report.json");
  const mdPath = path.join(tmp, "report.md");
  const htmlPath = path.join(tmp, "report.html");
  try {
    const res = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "apps/nsh/evals/cli.ts",
        "run",
        "--mode",
        "replay",
        "--strict-digest",
        "--suite",
        "voice-memory,post-turn-followup",
        "--json",
        jsonPath,
        "--md",
        mdPath,
        "--html",
        htmlPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(fs.existsSync(jsonPath));
    assert.ok(fs.existsSync(mdPath));
    assert.ok(fs.existsSync(htmlPath));
    const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as EvalRunReport;
    assert.equal(parsed.overall.cases, 34);
    assert.equal(parsed.overall.totalPasses, 34);
    assert.match(fs.readFileSync(mdPath, "utf8"), /Super-LOOI 离线评估报告/);
    assert.match(fs.readFileSync(htmlPath, "utf8"), /Super-LOOI 离线评估看板/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

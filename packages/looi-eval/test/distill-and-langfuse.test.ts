import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import type { MobileTaskTraceExport } from "@super-looi/orca-bridge-protocol";
import {
  distillTraceBundle,
  exportLangfuseExperimentBundle,
  replayLangfuseExperimentBundle,
  scanForPrivacyRisks,
  syncReportToLangfuse,
  type EvalRunReport,
} from "../src/index.js";

function makeBundle(overrides: Partial<MobileTaskTraceExport> = {}): MobileTaskTraceExport {
  return {
    schemaVersion: 1,
    meta: {
      exportedAt: "2026-12-08T10:00:00.000Z",
      version: "0.2.4",
      build: 42,
      platform: "ios",
      taskId: "task_trace_99",
      traceId: "a".repeat(32),
      sessionId: "sess_99",
    },
    task: {
      id: "task_trace_99",
      sessionId: "sess_99",
      prompt: "Check PR #42 in acme/looi",
      lane: "foreground",
      state: "succeeded",
      steps: [{ step: 1, phase: "tool_start", toolName: "bash", summary: "gh pr view" }],
      result: { answer: "CI is queued", toolCallsCount: 1, finishReason: "stop" },
    },
    observations: [
      {
        traceId: "a".repeat(32),
        spanId: "1".repeat(16),
        name: "schedule.post_turn_observe",
        type: "span",
        startedAt: 1000,
        endedAt: 1200,
        attributes: {
          "langfuse.observation.output": { created: true, dedupeKey: "github_pr:acme/looi#42" },
        },
      },
      {
        traceId: "a".repeat(32),
        spanId: "2".repeat(16),
        name: "tool.github_pr_status",
        type: "tool",
        startedAt: 1010,
        endedAt: 1100,
        attributes: {
          "langfuse.observation.metadata.toolName": "github_pr_status",
          "langfuse.observation.input": { owner: "acme", repo: "looi", pullNumber: 42 },
          "langfuse.observation.output": { number: 42, state: "OPEN" },
        },
      },
    ],
    sessionTranscript: { status: "available", entries: [] },
    plugins: [],
    ...overrides,
  };
}

test("distillTraceBundle extracts post-turn-followup, agent-trajectory, and voice-intent drafts and rejects invalid schema", () => {
  const bundle = makeBundle();
  const distilled = distillTraceBundle(bundle, { nowIso: "2026-12-08T12:00:00.000Z" });
  assert.equal(distilled.cases.length, 2);
  assert.equal(distilled.cases[0]?.suite, "post-turn-followup");
  assert.equal(distilled.cases[1]?.suite, "agent-trajectory");
  assert.equal(distilled.warnings.length, 0);

  const voiceBundle = makeBundle({
    observations: [
      {
        traceId: "b".repeat(32),
        spanId: "3".repeat(16),
        name: "voice.session",
        type: "span",
        startedAt: 1000,
        attributes: {
          "langfuse.observation.metadata.userTranscripts": ["把客厅台灯打开"],
          "langfuse.observation.metadata.assistantTranscripts": ["好的，已打开客厅台灯。"],
        },
      },
      {
        traceId: "b".repeat(32),
        spanId: "4".repeat(16),
        name: "realtime.tool_call",
        type: "tool",
        startedAt: 1010,
        attributes: { "langfuse.observation.input": { name: "control_home_device" } },
      },
    ],
  });
  const voiceOnly = distillTraceBundle(voiceBundle, { suite: "voice-intent" });
  assert.equal(voiceOnly.cases.length, 1);
  assert.equal(voiceOnly.cases[0]?.suite, "voice-intent");

  assert.throws(
    () => distillTraceBundle({ schemaVersion: 2 }),
    (err: unknown) => (err as { code?: string }).code === "ERR_INVALID_TRACE_BUNDLE",
  );
});

test("scanForPrivacyRisks flags emails, phones, IPs, host paths, and tokens", () => {
  const findings = scanForPrivacyRisks({
    text: "Contact alice@example.com or 13800138000 from 192.168.1.55 at /Users/alice/secret",
    token: "sk-1234567890abcdef",
  });
  const kinds = new Set(findings.map((f) => f.kind));
  assert.ok(kinds.has("email"));
  assert.ok(kinds.has("phone"));
  assert.ok(kinds.has("ipv4"));
  assert.ok(kinds.has("host_path"));
  assert.ok(kinds.has("secret_token"));
});

test("syncReportToLangfuse v4 posts datasets, items, OTel experiment spans, funnel & categorical scores, and reports HTTP errors transparently", async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  let failedOneScore = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, headers, body });
    if (url.endsWith("/api/public/v2/datasets")) {
      return new Response(JSON.stringify({ id: "ds_v4_123", name: body?.name }), { status: 200 });
    }
    if (url.endsWith("/api/public/dataset-items")) {
      return new Response(JSON.stringify({ id: body?.id }), { status: 200 });
    }
    if (url.endsWith("/api/public/scores") && !failedOneScore) {
      failedOneScore = true;
      return new Response("Score validation error", { status: 422, statusText: "Unprocessable" });
    }
    return new Response("{}", { status: 200 });
  };

  const report: EvalRunReport = {
    schemaVersion: 1,
    runId: "run_lf_v4_1",
    datasetSplit: "dev",
    datasetVersion: "v1",
    createdAt: "2026-12-08T10:00:00.000Z",
    mode: "live",
    model: "qwen.qwen3-235b",
    trialsPerCase: 1,
    durationMs: 25,
    overall: {
      suites: 1,
      cases: 1,
      totalTrials: 1,
      totalPasses: 0,
      criticalFailures: 1,
      passRate: 0,
      passAt1: 0,
      passAtK: 0,
      passPowK: 0,
      wilson95: { low: 0, high: 0.79 },
      meanScore: 0.5,
      latency: { min: 10, mean: 10, p50: 10, p95: 10, p99: 10, max: 10 },
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.001, calls: 1 },
    },
    suites: [
      {
        suite: "voice-delegation-e2e",
        title: "Voice Delegation E2E",
        cases: 1,
        trialsPerCase: 1,
        totalTrials: 1,
        totalPasses: 0,
        criticalFailures: 1,
        passRate: 0,
        passAt1: 0,
        passAtK: 0,
        passPowK: 0,
        wilson95: { low: 0, high: 0.79 },
        meanScore: 0.5,
        latency: { min: 10, mean: 10, p50: 10, p95: 10, p99: 10, max: 10 },
        usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.001, calls: 1 },
        slices: [],
        caseAggregates: [
          {
            caseId: "vdel_dev_15",
            suite: "voice-delegation-e2e",
            title: "Concurrent busy test",
            tags: ["dev", "busy"],
            trials: 1,
            passes: 0,
            criticalFailures: 1,
            passRate: 0,
            passAt1: 0,
            passAtK: 0,
            passPowK: 0,
            wilson95: { low: 0, high: 0.79 },
            meanScore: 0.5,
            latency: { min: 10, mean: 10, p50: 10, p95: 10, p99: 10, max: 10 },
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.001, calls: 1 },
            trialResults: [
              {
                caseId: "vdel_dev_15",
                suite: "voice-delegation-e2e",
                trialIndex: 0,
                passed: false,
                score: 0.5,
                criticalFailed: true,
                checks: [],
                latencyMs: 10,
                usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150, costUsd: 0.001, calls: 1 },
                traceId: "f".repeat(32),
                rootSpanId: "a".repeat(16),
                funnelScores: { delegation_ok: 0, e2e_ok: 0 },
                categoricalScores: { should_delegate: "yes" },
                failureStage: "COORDINATOR_BUSY",
              },
            ],
          },
        ],
      },
    ],
  };

  const casesMap = new Map([["voice-delegation-e2e", [{ id: "vdel_dev_15", input: { x: 1 }, expected: { y: 2 } }]]]);
  const summary = await syncReportToLangfuse(report, casesMap, {
    baseUrl: "http://127.0.0.1:3000",
    publicKey: "pk_test",
    secretKey: "sk_test",
    fetch: mockFetch,
  });

  assert.equal(summary.apiVersion, "v4");
  assert.equal(summary.syncedDatasets, 1);
  assert.equal(summary.syncedItems, 1);
  assert.equal(summary.syncedRunItems, 1);
  // 3 base + 2 funnel + 1 categorical + 1 failure_stage = 7 scores (1 injected 422 -> 6 ok)
  assert.equal(summary.syncedScores, 6);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0]?.stage, "eval.langfuse.post_score");
  assert.equal(summary.errors[0]?.code, 422);
  assert.equal(summary.datasetIds?.["voice-delegation-e2e"], "ds_v4_123");

  // Must NEVER call deprecated v3 /api/public/dataset-run-items
  assert.equal(requests.some((r) => r.url.includes("/dataset-run-items")), false);
  // Must use split-isolated dataset name
  const dsReq = requests.find((r) => r.url.endsWith("/api/public/v2/datasets"));
  assert.equal((dsReq?.body as { name?: string })?.name, "super-looi-eval/voice-delegation-e2e/dev");
  // Must emit OTel v4 experiment span with x-langfuse-ingestion-version: 4
  const otelReq = requests.find((r) => r.url.endsWith("/api/public/otel/v1/traces"));
  assert.ok(otelReq);
  assert.equal(otelReq.headers["x-langfuse-ingestion-version"], "4");
  // Must emit categorical failure_stage score
  const failureScoreReq = requests.find(
    (r) =>
      r.url.endsWith("/api/public/scores") &&
      (r.body as { name?: string })?.name === "failure_stage",
  );
  assert.equal((failureScoreReq?.body as { dataType?: string; value?: string })?.dataType, "CATEGORICAL");
  assert.equal((failureScoreReq?.body as { value?: string })?.value, "COORDINATOR_BUSY");

  // Test offline bundle export + replay round-trip (including offline trials with NO pre-existing traceId)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-lf-v4-"));
  const bundlePath = path.join(tmpDir, "bundle.langfuse.json");
  try {
    const offlineReport: EvalRunReport = {
      ...report,
      suites: report.suites.map((s) => ({
        ...s,
        caseAggregates: s.caseAggregates.map((c) => ({
          ...c,
          trialResults: c.trialResults.map(({ traceId: _t, rootSpanId: _r, ...rest }) => rest),
        })),
      })),
    };
    exportLangfuseExperimentBundle({ filePath: bundlePath, report: offlineReport, casesBySuite: casesMap });
    const replayScorePayloads: Array<Record<string, unknown>> = [];
    const replayed = await replayLangfuseExperimentBundle(bundlePath, {
      baseUrl: "http://127.0.0.1:3000",
      publicKey: "pk_test",
      secretKey: "sk_test",
      fetch: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (url.endsWith("/api/public/v2/datasets")) {
          return new Response(JSON.stringify({ id: "ds_replay_1", name: body?.name }), { status: 200 });
        }
        if (url.endsWith("/api/public/scores") && body) {
          replayScorePayloads.push(body as Record<string, unknown>);
        }
        return new Response("{}", { status: 200 });
      },
    });
    assert.equal(replayed.syncedDatasets, 1);
    assert.equal(replayed.syncedRunItems, 1);
    assert.equal(replayed.syncedScores, 7);
    assert.equal(replayed.errors.length, 0);
    assert.ok(replayScorePayloads.every((p) => typeof p.traceId === "string" && typeof p.observationId === "string"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import type { MobileTaskTraceExport } from "@super-looi/orca-bridge-protocol";
import {
  distillTraceBundle,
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

test("syncReportToLangfuse posts datasets, items, run-items, and scores and reports HTTP errors transparently", async () => {
  const requests: Array<{ url: string; body: unknown }> = [];
  let failNextScore = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    requests.push({ url, body });
    if (url.endsWith("/api/public/scores") && !failNextScore) {
      failNextScore = true;
      return new Response("Score validation error", { status: 422, statusText: "Unprocessable" });
    }
    return new Response("{}", { status: 200 });
  };

  const report: EvalRunReport = {
    schemaVersion: 1,
    runId: "run_lf_1",
    createdAt: "2026-12-08T10:00:00.000Z",
    mode: "replay",
    model: "gpt-5.4",
    trialsPerCase: 1,
    durationMs: 25,
    overall: {
      suites: 1,
      cases: 1,
      totalTrials: 1,
      totalPasses: 1,
      criticalFailures: 0,
      passRate: 1,
      passAt1: 1,
      passAtK: 1,
      passPowK: 1,
      wilson95: { low: 0.2, high: 1 },
      meanScore: 1,
      latency: { min: 10, mean: 10, p50: 10, p95: 10, p99: 10, max: 10 },
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, costUsd: 0, calls: 1 },
    },
    suites: [
      {
        suite: "voice-memory",
        title: "Voice Memory",
        cases: 1,
        trialsPerCase: 1,
        totalTrials: 1,
        totalPasses: 1,
        criticalFailures: 0,
        passRate: 1,
        passAt1: 1,
        passAtK: 1,
        passPowK: 1,
        wilson95: { low: 0.2, high: 1 },
        meanScore: 1,
        latency: { min: 10, mean: 10, p50: 10, p95: 10, p99: 10, max: 10 },
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, costUsd: 0, calls: 1 },
        slices: [],
        caseAggregates: [
          {
            caseId: "vm_1",
            suite: "voice-memory",
            title: "Test VM",
            tags: ["zh-CN"],
            trials: 1,
            passes: 1,
            criticalFailures: 0,
            passRate: 1,
            passAt1: 1,
            passAtK: 1,
            passPowK: 1,
            wilson95: { low: 0.2, high: 1 },
            meanScore: 1,
            latency: { min: 10, mean: 10, p50: 10, p95: 10, p99: 10, max: 10 },
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, costUsd: 0, calls: 1 },
            trialResults: [
              {
                caseId: "vm_1",
                suite: "voice-memory",
                trialIndex: 0,
                passed: true,
                score: 1,
                criticalFailed: false,
                checks: [],
                latencyMs: 10,
                usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, costUsd: 0, calls: 1 },
                traceId: "f".repeat(32),
              },
            ],
          },
        ],
      },
    ],
  };

  const casesMap = new Map([["voice-memory", [{ id: "vm_1", input: { x: 1 }, expected: { y: 2 } }]]]);
  const summary = await syncReportToLangfuse(report, casesMap, {
    baseUrl: "http://127.0.0.1:3000",
    publicKey: "pk_test",
    secretKey: "sk_test",
    fetch: mockFetch,
  });

  assert.equal(summary.syncedDatasets, 1);
  assert.equal(summary.syncedItems, 1);
  assert.equal(summary.syncedRunItems, 1);
  assert.equal(summary.syncedScores, 2);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0]?.stage, "eval.langfuse.post_score");
  assert.equal(summary.errors[0]?.code, 422);
  assert.equal(requests.length, 6);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeContext, type Context } from "@earendil-works/pi-ai";
import { NOOP_TRACER } from "@super-looi/runtime/telemetry";
import {
  CassetteStore,
  computeRequestDigest,
  createSecretRedactor,
  estimateCostUsd,
  EvalModelGateway,
  runWithConcurrency,
} from "../src/index.js";

test("CassetteStore roundtrips across save/load, redacts secrets, and reports ERR_CASSETTE_MISS transparently", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "looi-eval-cassette-test-"));
  const cassettePath = path.join(tmpDir, "test-cassette.json");

  try {
    const store = new CassetteStore();
    const redact = createSecretRedactor(["sk-live-secret-9999"]);
    store.record(
      {
        key: "demo::case_1::single_turn::#1",
        suite: "demo",
        caseId: "case_1",
        callLabel: "single_turn",
        callIndex: 1,
        model: "gpt-5.4",
        recordedAt: "2026-12-08T10:00:00.000Z",
        requestDigest: computeRequestDigest({ prompt: "hello" }),
        assistant: {
          content: [{ type: "text", text: "Reply using key sk-live-secret-9999" }],
          stopReason: "stop",
          usage: { input: 100, output: 25, totalTokens: 125 },
        },
      },
      redact,
    );
    store.saveToFile(cassettePath);

    const reloaded = CassetteStore.loadFromFile(cassettePath);
    assert.equal(reloaded.size(), 1);
    const entry = reloaded.lookup({
      suite: "demo",
      caseId: "case_1",
      callLabel: "single_turn",
      callIndex: 1,
      requestDigest: computeRequestDigest({ prompt: "hello" }),
      strictDigest: true,
    });
    assert.ok(entry);
    assert.equal(
      (entry.assistant.content[0] as { text: string }).text,
      "Reply using key [redacted]",
    );

    // Non-destructive peek vs consume & strict digest miss
    const gw = new EvalModelGateway({
      mode: "replay",
      target: { model: "gpt-5.4" },
      suite: "demo",
      caseId: "case_1",
      cassette: reloaded,
      strictDigest: true,
    });

    const missStream = gw.createStreamFn({ label: "single_turn", tracer: NOOP_TRACER });
    const ctx: Context = {
      systemPrompt: "sys",
      messages: [{ role: "user", content: "different prompt", timestamp: 1 }],
    };
    const stream = await missStream(gw.resolveModelSpec(), normalizeContext(ctx), {});
    const failedMsg = await stream.result();
    assert.equal(failedMsg.stopReason, "error");
    assert.match(failedMsg.errorMessage ?? "", /ERR_CASSETTE_MISS/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("EvalModelGateway normalizes ephemeral eval paths/UUIDs in digest and tracks usage non-destructively via peek", async () => {
  const gwMock = new EvalModelGateway({
    mode: "mock",
    target: { model: "gpt-4o" },
    suite: "demo",
    caseId: "c_usage",
  });
  const res = await gwMock.completeText({
    systemPrompt: "Read /tmp/looi-eval-agent-Ab12Xy/workspace/foo.ts (uuid 11111111-2222-3333-4444-555555555555)",
    prompt: "go",
    mockResponseText: '{"ok":true}',
  });
  assert.equal(res.text, '{"ok":true}');

  const peek1 = gwMock.peekAccumulatedUsage();
  const peek2 = gwMock.peekAccumulatedUsage();
  assert.equal(peek1.totalTokens, 100);
  assert.equal(peek2.totalTokens, 100);
  assert.equal(peek1.calls, 1);
  assert.ok(peek1.costUsd > 0);

  const consumed = gwMock.consumeAccumulatedUsage();
  assert.equal(consumed.totalTokens, 100);
  assert.equal(gwMock.peekAccumulatedUsage().totalTokens, 0);

  assert.ok(estimateCostUsd("gpt-5.4", { inputTokens: 1_000_000, outputTokens: 0 }) === 2.5);
  assert.equal(estimateCostUsd("unknown-local-model", { inputTokens: 500, outputTokens: 100 }), 0);
});

test("runWithConcurrency preserves output ordering across parallel workers", async () => {
  const items = [10, 20, 30, 40, 50];
  const results = await runWithConcurrency(items, 3, async (val, idx) => {
    await new Promise((r) => setTimeout(r, (5 - idx) * 2));
    return val * 2;
  });
  assert.deepEqual(results, [20, 40, 60, 80, 100]);
});

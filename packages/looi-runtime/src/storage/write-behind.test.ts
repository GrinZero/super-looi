import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AgentTask } from "../agent/executor.js";
import type { TraceObservation } from "../telemetry/langfuse.js";
import { SqliteRuntimeStore } from "./sqlite.js";

function makeTask(id: string, state: AgentTask["state"], stepCount: number): AgentTask {
  return {
    id,
    sessionId: "session-1",
    workspaceRoot: "/tmp/looi-test",
    prompt: "Check lights",
    state,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: `2026-12-09T00:00:${String(stepCount).padStart(2, "0")}.000Z`,
    steps: Array.from({ length: stepCount }, (_, i) => ({
      step: i + 1,
      phase: "thinking",
      summary: `Step ${i + 1}`,
      timestamp: `2026-12-09T00:00:${String(i).padStart(2, "0")}.000Z`,
    })),
  };
}

function makeObservation(spanId: string, traceId: string, endedAt?: number): TraceObservation {
  return {
    traceId,
    spanId,
    name: "agent.step",
    type: "span",
    startedAt: 1000,
    ...(endedAt !== undefined ? { endedAt } : {}),
    attributes: {},
  };
}

test("SqliteRuntimeStore write-behind coalesces same-state task steps and flushes state transitions immediately", async () => {
  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db, { writeBehindDelayMs: 60 });

  // Transition queued -> running flushes immediately each time.
  store.tasks.save(makeTask("task-1", "queued", 0));
  assert.equal(store.writeBehindStats().flushCount, 1);
  assert.equal(store.writeBehindStats().bufferedCount, 0);

  store.tasks.save(makeTask("task-1", "running", 1));
  assert.equal(store.writeBehindStats().flushCount, 2);

  // 20 rapid same-state step updates should buffer without hitting SQLite synchronously.
  for (let step = 2; step <= 21; step += 1) {
    store.tasks.save(makeTask("task-1", "running", step));
  }
  assert.equal(store.writeBehindStats().flushCount, 2);
  assert.equal(store.writeBehindStats().bufferedCount, 1);

  // Wait for the 60ms timer to batch-commit once.
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(store.writeBehindStats().flushCount, 3);
  assert.equal(store.writeBehindStats().bufferedCount, 0);

  // Reading guarantees the latest step snapshot is persisted.
  const persisted = store.task("task-1");
  assert.equal(persisted?.steps.length, 21);

  // Terminal state transition flushes synchronously without waiting for timer.
  store.tasks.save(makeTask("task-1", "succeeded", 22));
  assert.equal(store.writeBehindStats().flushCount, 4);
  assert.equal(store.writeBehindStats().bufferedCount, 0);

  store.close();
});

test("SqliteRuntimeStore write-behind coalesces observations and flushes before read or close", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db, { writeBehindDelayMs: 500 });

  // Multiple updates to same span + sibling spans stay buffered until read or timer.
  store.saveObservation(makeObservation("span-1", "trace-1"));
  store.saveObservation(makeObservation("span-1", "trace-1", 1200));
  store.saveObservation(makeObservation("span-2", "trace-1", 1300));
  assert.equal(store.writeBehindStats().flushCount, 0);
  assert.equal(store.writeBehindStats().bufferedCount, 2);

  // Read-your-writes triggers synchronous single-transaction flush.
  const obs = store.traceObservations("trace-1");
  assert.equal(obs.length, 2);
  assert.equal(obs.find((o) => o.spanId === "span-1")?.endedAt, 1200);
  assert.equal(store.writeBehindStats().flushCount, 1);
  assert.equal(store.writeBehindStats().bufferedCount, 0);

  // Buffered writes before close() are flushed before closing the DB.
  store.saveObservation(makeObservation("span-3", "trace-1", 1400));
  assert.equal(store.writeBehindStats().bufferedCount, 1);
  store.close();
  assert.equal(store.writeBehindStats().flushCount, 2);
});

test("SqliteRuntimeStore write-behind rejects oversized poison task synchronously without wedging reads or close", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db, { writeBehindDelayMs: 100 });

  store.tasks.save(makeTask("task-ok", "running", 1));
  const poison = makeTask("task-ok", "running", 2);
  poison.prompt = "x".repeat(2_200_000);

  assert.throws(() => store.tasks.save(poison), /capacity exceeded/i);
  assert.equal(store.writeBehindStats().bufferedCount, 0);
  assert.equal(store.task("task-ok")?.steps.length, 1);
  store.close();
});

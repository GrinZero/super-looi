import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AgentTask, AgentTaskState } from "../src/agent/executor.js";
import { AgentTaskStore, type TaskPersistence } from "../src/agent/memory/task-store.js";
import { SqliteRuntimeStore } from "../src/storage/sqlite.js";

const RECOVERY_ERROR = "Runtime restarted before execution completed.";

function makeTask(
  id: string,
  state: AgentTaskState,
  overrides: Partial<AgentTask> = {},
): AgentTask {
  return {
    id,
    sessionId: "session-1",
    workspaceRoot: "/tmp/looi-test",
    prompt: `Task ${id}`,
    state,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:10.000Z",
    steps: [{ step: 1, phase: "thinking", summary: "Step 1" }],
    ...overrides,
  };
}

test("AgentTaskStore loads terminal tasks without calling persistence.save", () => {
  const terminalTasks: AgentTask[] = [
    makeTask("task-succeeded", "succeeded"),
    makeTask("task-failed", "failed", { error: "upstream error" }),
    makeTask("task-cancelled", "cancelled"),
    makeTask("task-unknown", "unknown", { error: RECOVERY_ERROR }),
  ];
  const saved: AgentTask[] = [];
  const persistence: TaskPersistence = {
    load: () => terminalTasks.map((task) => structuredClone(task)),
    save: (task) => {
      saved.push(structuredClone(task));
    },
  };

  const store = new AgentTaskStore("/unused", persistence);

  assert.equal(saved.length, 0);
  assert.equal(store.list().length, terminalTasks.length);
  for (const expected of terminalTasks) {
    assert.deepEqual(store.get(expected.id), expected);
  }
});

test("AgentTaskStore loads terminal tasks from disk without rewriting files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "looi-task-store-terminal-"));
  try {
    const terminalTasks: AgentTask[] = [
      makeTask("disk-succeeded", "succeeded"),
      makeTask("disk-failed", "failed", { error: "boom" }),
      makeTask("disk-cancelled", "cancelled"),
      makeTask("disk-unknown", "unknown", { error: RECOVERY_ERROR }),
    ];
    for (const task of terminalTasks) {
      writeFileSync(path.join(dir, `${task.id}.json`), JSON.stringify(task), "utf8");
    }

    const writeMock = t.mock.method(fs, "writeFileSync");
    const renameMock = t.mock.method(fs, "renameSync");

    const store = new AgentTaskStore(dir);

    assert.equal(writeMock.mock.callCount(), 0);
    assert.equal(renameMock.mock.callCount(), 0);
    assert.equal(store.list().length, terminalTasks.length);
    for (const expected of terminalTasks) {
      assert.deepEqual(store.get(expected.id), expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentTaskStore recovers all five non-terminal states and persists only recovered tasks", () => {
  const nonTerminalStates: AgentTaskState[] = [
    "queued",
    "running",
    "awaiting_approval",
    "awaiting_input",
    "cancelling",
  ];
  const terminalTasks: AgentTask[] = [
    makeTask("term-succeeded", "succeeded"),
    makeTask("term-failed", "failed", { error: "kept" }),
    makeTask("term-cancelled", "cancelled"),
    makeTask("term-unknown", "unknown", { error: "prior" }),
  ];
  const nonTerminalTasks: AgentTask[] = nonTerminalStates.map((state) =>
    makeTask(`rec-${state}`, state, {
      interaction: {
        id: `int-${state}`,
        kind: state === "awaiting_input" ? "question" : "approval",
        details: { prompt: "confirm" },
        expiresAt: "2026-12-09T01:00:00.000Z",
      },
    }),
  );

  const saved: AgentTask[] = [];
  const persistence: TaskPersistence = {
    load: () => [...terminalTasks, ...nonTerminalTasks].map((task) => structuredClone(task)),
    save: (task) => {
      saved.push(structuredClone(task));
    },
  };

  const store = new AgentTaskStore("/unused", persistence);

  assert.equal(saved.length, nonTerminalStates.length);
  assert.deepEqual(
    saved.map((task) => task.id),
    nonTerminalTasks.map((task) => task.id),
  );
  for (const recovered of saved) {
    assert.equal(recovered.state, "unknown");
    assert.equal(recovered.error, RECOVERY_ERROR);
    assert.equal("interaction" in recovered, false);
    assert.deepEqual(store.get(recovered.id), recovered);
  }
  for (const terminal of terminalTasks) {
    assert.deepEqual(store.get(terminal.id), terminal);
  }
  assert.equal(store.list().length, terminalTasks.length + nonTerminalTasks.length);
});

test("AgentTaskStore still validates task ids before inserting unchanged tasks", () => {
  const persistence: TaskPersistence = {
    load: () => [makeTask("../bad-id", "succeeded")],
    save: () => {
      throw new Error("save should not be called for invalid id");
    },
  };

  assert.throws(() => new AgentTaskStore("/unused", persistence), /Invalid task id/);
});

test("SqliteRuntimeStore 500-task fixture triggers zero write-behind flushes when no tasks need recovery", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "looi-task-store-sqlite-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  try {
    const seedStore = new SqliteRuntimeStore(new DatabaseSync(dbPath), {
      writeBehindDelayMs: 100,
    });
    const terminalStates: AgentTaskState[] = [
      "succeeded",
      "failed",
      "cancelled",
      "unknown",
    ];
    for (let i = 0; i < 500; i += 1) {
      seedStore.tasks.save(
        makeTask(`task-${String(i).padStart(4, "0")}`, terminalStates[i % terminalStates.length]),
      );
    }
    seedStore.close();

    const reopened = new SqliteRuntimeStore(new DatabaseSync(dbPath), {
      writeBehindDelayMs: 100,
    });
    try {
      const taskStore = new AgentTaskStore(path.join(dir, "tasks"), reopened.tasks);

      assert.equal(taskStore.list().length, 500);
      assert.equal(taskStore.get("task-0000")?.state, "succeeded");
      assert.equal(taskStore.get("task-0499")?.state, "unknown");
      assert.equal(reopened.writeBehindStats().flushCount, 0);
      assert.equal(reopened.writeBehindStats().bufferedCount, 0);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SqliteRuntimeStore persists only recovered tasks during AgentTaskStore construction", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "looi-task-store-sqlite-rec-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  try {
    const seedStore = new SqliteRuntimeStore(new DatabaseSync(dbPath), {
      writeBehindDelayMs: 100,
    });
    for (let i = 0; i < 20; i += 1) {
      seedStore.tasks.save(makeTask(`done-${i}`, "succeeded"));
    }
    seedStore.tasks.save(makeTask("interrupted-1", "running"));
    seedStore.close();

    const reopened = new SqliteRuntimeStore(new DatabaseSync(dbPath), {
      writeBehindDelayMs: 100,
    });
    try {
      const taskStore = new AgentTaskStore(path.join(dir, "tasks"), reopened.tasks);

      assert.equal(taskStore.list().length, 21);
      assert.equal(taskStore.get("interrupted-1")?.state, "unknown");
      assert.equal(taskStore.get("interrupted-1")?.error, RECOVERY_ERROR);
      // Only the single recovered task transitioned running -> unknown and flushed once.
      assert.equal(reopened.writeBehindStats().flushCount, 1);
      assert.equal(reopened.writeBehindStats().bufferedCount, 0);
      assert.equal(reopened.task("interrupted-1")?.state, "unknown");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

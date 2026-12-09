import assert from "node:assert/strict";
import test from "node:test";
import {
  appendTaskShellOutput,
  areActiveTasksEqual,
  formatElapsedDuration,
  isTaskActiveState,
  selectPrimaryActiveTask,
  taskLaneBadgeLabel,
} from "../ui/task-live-model.ts";

test("appendTaskShellOutput keeps concurrent task streams isolated and resets on new callId", () => {
  let state = appendTaskShellOutput({}, {
    taskId: "task_a",
    callId: "call_1",
    command: "codex exec",
    stream: "stdout",
    chunk: "line 1\n",
  });
  state = appendTaskShellOutput(state, {
    taskId: "task_b",
    callId: "call_2",
    command: "npm test",
    stream: "stdout",
    chunk: "running\n",
  });
  state = appendTaskShellOutput(state, {
    taskId: "task_a",
    callId: "call_1",
    command: "codex exec",
    stream: "stdout",
    chunk: "line 2\n",
  });

  assert.equal(state.task_a?.text, "line 1\nline 2\n");
  assert.equal(state.task_b?.text, "running\n");

  state = appendTaskShellOutput(state, {
    taskId: "task_a",
    callId: "call_3",
    command: "git diff",
    stream: "stdout",
    chunk: "fresh\n",
  });
  assert.equal(state.task_a?.command, "git diff");
  assert.equal(state.task_a?.text, "fresh\n");
  assert.equal(state.task_b?.text, "running\n");
});

test("selectPrimaryActiveTask prioritizes tasks waiting on user input/approval", () => {
  const chosen = selectPrimaryActiveTask([
    {
      id: "t_run",
      sessionId: "s1",
      lane: "plugin",
      state: "running",
      prompt: "background job",
      createdAt: "2026-12-09T11:00:00.000Z",
      updatedAt: "2026-12-09T11:02:00.000Z",
      stepCount: 4,
    },
    {
      id: "t_wait",
      sessionId: "s2",
      lane: "schedule",
      state: "awaiting_approval",
      prompt: "needs ok",
      createdAt: "2026-12-09T11:01:00.000Z",
      updatedAt: "2026-12-09T11:01:30.000Z",
      stepCount: 2,
    },
  ]);

  assert.equal(chosen?.id, "t_wait");
});

test("formatElapsedDuration and isTaskActiveState handle hours and terminal states", () => {
  const base = Date.parse("2026-12-09T11:00:00.000Z");
  assert.equal(formatElapsedDuration("2026-12-09T11:00:00.000Z", base + 42_000), "00:42");
  assert.equal(formatElapsedDuration("2026-12-09T11:00:00.000Z", base + 3_725_000), "1:02:05");
  assert.equal(isTaskActiveState("running"), true);
  assert.equal(isTaskActiveState("awaiting_approval"), true);
  assert.equal(isTaskActiveState("succeeded"), false);
  assert.equal(isTaskActiveState("cancelled"), false);
});

test("areActiveTasksEqual detects step or state changes without churning on equal snapshots", () => {
  const base = [
    {
      id: "t1",
      sessionId: "s1",
      lane: "plugin" as const,
      state: "running" as const,
      prompt: "run",
      createdAt: "2026-12-09T11:00:00.000Z",
      updatedAt: "2026-12-09T11:00:05.000Z",
      stepCount: 2,
      latestStep: { step: 1, phase: "tool_start" as const, toolName: "bash", summary: "Pi · bash" },
    },
  ];
  assert.equal(areActiveTasksEqual([], []), true);
  assert.equal(areActiveTasksEqual(base, structuredClone(base)), true);
  assert.equal(
    areActiveTasksEqual(base, [{ ...base[0]!, stepCount: 3 }]),
    false,
  );
});

test("taskLaneBadgeLabel maps voice, plugin, and schedule lanes distinctly", () => {
  assert.equal(taskLaneBadgeLabel("foreground"), undefined);
  assert.ok(taskLaneBadgeLabel("voice"));
  assert.ok(taskLaneBadgeLabel("plugin"));
  assert.ok(taskLaneBadgeLabel("schedule"));
  assert.notEqual(taskLaneBadgeLabel("voice"), taskLaneBadgeLabel("plugin"));
  assert.notEqual(taskLaneBadgeLabel("voice"), taskLaneBadgeLabel("schedule"));
});

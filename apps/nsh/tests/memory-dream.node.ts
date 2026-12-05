import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { UserActionRef } from "@super-looi/contracts";
import { assertFreshUiAction } from "@super-looi/runtime/agent";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { createLangfuseTracer } from "@super-looi/runtime/telemetry";
import { AgentRuntime, type AgentRuntimeOptions } from "../runtime/agent.js";
import {
  MemoryDreamScheduler,
  nextScheduledDreamAt,
} from "../runtime/agent/memory-dream.js";
import { createMemoryTool } from "../runtime/agent/memory-tool.js";
import { parseMemoryIndex, personalMemoryContext } from "../runtime/agent/memory.js";

function sseResponse(events: Array<unknown | "[DONE]">): Response {
  const body = events
    .map((event) =>
      event === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function openAiTextChunk(content: string, id = "chat_dream"): Array<unknown | "[DONE]"> {
  return [
    {
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    "[DONE]",
  ];
}

function makeAction(uiSessionId: string): UserActionRef {
  const now = Date.now();
  return {
    event_id: `evt_${randomUUID()}`,
    ui_session_id: uiSessionId,
    kind: "tap",
    captured_at: new Date(now).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(),
  };
}

function setupRuntime(
  t: { after: (fn: () => void | Promise<void>) => void },
  overrides: Partial<AgentRuntimeOptions> & { database?: DatabaseSync } = {},
) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-memory-dream-"));
  const stateDirectory = path.join(tempRoot, "agent");
  const workspaceRoot = path.join(tempRoot, "workspace");
  fs.mkdirSync(stateDirectory, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const slots = new Map<string, string>();
  let closed = false;
  const ownsDatabase = !overrides.database;
  const database = overrides.database ?? new DatabaseSync(path.join(tempRoot, "looi.sqlite"));
  database.exec(
    "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  database.exec(
    "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  const storage = new SqliteRuntimeStore(database);
  const uiSessionId = `ui_${randomUUID()}`;
  const tracer = createLangfuseTracer({});

  const agent = new AgentRuntime({
    vault: {
      get: (key) => slots.get(key) ?? "",
      set: (key, value) => slots.set(key, value),
      remove: (key) => {
        slots.delete(key);
      },
    },
    database,
    storage,
    tracer,
    uiSessionId,
    stateDirectory,
    workspaceRoot,
    assertUiAction: (action) => {
      assert.equal(closed, false);
      assertFreshUiAction(action);
      if (action.ui_session_id !== uiSessionId) {
        throw new Error("@looi:runtimeThisPageExpiredOpenItAgain");
      }
    },
    redactSecrets: (text) => text.replaceAll("sk-secret-value", "[redacted]"),
    isClosed: () => closed,
    ...overrides,
  });

  t.after(async () => {
    closed = true;
    await agent.close();
    if (ownsDatabase) storage.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  return {
    tempRoot,
    stateDirectory,
    workspaceRoot,
    database,
    agent,
    action: () => makeAction(uiSessionId),
  };
}

test("memory.md keeps only updated header, prepends dated newest-first lines, and protects header and untouched entries", async (t) => {
  const { stateDirectory } = setupRuntime(t);
  let current = new Date(2026, 11, 5, 9, 0, 0);
  const memoryDir = path.join(stateDirectory, "memory");
  const tool = createMemoryTool(stateDirectory, { now: () => current });
  const run = (input: Parameters<typeof tool.execute>[1]) => tool.execute("mem", input);

  // view(".") on uninitialized directory returns empty directory label; whitespace path fails EINVAL
  assert.deepEqual((await run({ command: "view", path: "." })).content, [{ type: "text", text: "（空目录）" }]);
  assert.equal((await run({ command: "view", path: " memory.md " })).details.failure.code, "EINVAL");

  // insert(insert_line: 0) creates header automatically and places newest entry first
  await run({
    command: "insert",
    path: "Memory.md",
    insert_line: 0,
    insert_text: "2026-12-01 旧条目（已有日期前缀应被替换为当天且不双写）",
  });
  current = new Date(2026, 11, 6, 10, 0, 0);
  await run({
    command: "insert",
    path: "memory.md",
    insert_line: 0,
    insert_text: "Super LOOI 的 Orca 插件需要中间大屏工作台",
  });

  let indexRaw = fs.readFileSync(path.join(memoryDir, "memory.md"), "utf8");
  assert.match(indexRaw, /^---\nupdated: 2026-12-06\n---\n/);
  assert.doesNotMatch(indexRaw, /created:/);
  assert.ok(indexRaw.includes(memoryDir), "memory.md header should explain physical virtual location");
  assert.equal(
    parseMemoryIndex(indexRaw).body,
    [
      "2026-12-06 Super LOOI 的 Orca 插件需要中间大屏工作台",
      "2026-12-05 旧条目（已有日期前缀应被替换为当天且不双写）",
    ].join("\n"),
  );

  // Updating a single line with boundary newlines updates ONLY that line and top updated header
  current = new Date(2026, 11, 7, 11, 0, 0);
  await run({
    command: "str_replace",
    path: "memory.md",
    old_str: "2026-12-06 Super LOOI 的 Orca 插件需要中间大屏工作台\n",
    new_str: "Super LOOI 的 Orca 插件（local.super-looi）确认需要中间大屏工作台\n",
  });
  indexRaw = fs.readFileSync(path.join(memoryDir, "memory.md"), "utf8");
  assert.match(indexRaw, /^---\nupdated: 2026-12-07\n---\n/);
  assert.equal(
    parseMemoryIndex(indexRaw).body,
    [
      "2026-12-07 Super LOOI 的 Orca 插件（local.super-looi）确认需要中间大屏工作台",
      "2026-12-05 旧条目（已有日期前缀应被替换为当天且不双写）",
    ].join("\n"),
  );

  // Deleting trailing line with leading newline preserves previous line's old date
  current = new Date(2026, 11, 8, 12, 0, 0);
  await run({
    command: "str_replace",
    path: "memory.md",
    old_str: "\n2026-12-05 旧条目（已有日期前缀应被替换为当天且不双写）",
    new_str: "",
  });
  indexRaw = fs.readFileSync(path.join(memoryDir, "memory.md"), "utf8");
  assert.equal(
    parseMemoryIndex(indexRaw).body,
    "2026-12-07 Super LOOI 的 Orca 插件（local.super-looi）确认需要中间大屏工作台",
  );

  // Cannot match or corrupt frontmatter via str_replace
  const badHeaderEdit = await run({
    command: "str_replace",
    path: "memory.md",
    old_str: "updated: 2026-12-08",
    new_str: "updated: 1999-01-01",
  });
  assert.equal(badHeaderEdit.isError, true);
  assert.equal(badHeaderEdit.details.failure.code, "EINVAL");
});

test("topic files auto-maintain created/updated dates across days and personalMemoryContext stays pure", async (t) => {
  const { stateDirectory } = setupRuntime(t);
  let current = new Date(2026, 11, 5, 9, 0, 0);
  const tool = createMemoryTool(stateDirectory, { now: () => current });
  const run = (input: Parameters<typeof tool.execute>[1]) => tool.execute("mem", input);

  await run({
    command: "insert",
    path: "memory.md",
    insert_line: 0,
    insert_text: "[照明偏好](偏好/照明.md) — 睡前灯光控制前查阅",
  });
  await run({
    command: "create",
    path: "偏好/照明.md",
    file_text: "---\ncreated: 2000-01-01\n---\n睡前把台灯调到 20%",
  });
  current = new Date(2026, 11, 9, 20, 0, 0);
  await run({
    command: "str_replace",
    path: "偏好/照明.md",
    old_str: "20%",
    new_str: "15%",
  });

  const topicRaw = fs.readFileSync(path.join(stateDirectory, "memory/偏好/照明.md"), "utf8");
  assert.equal(
    topicRaw,
    "---\ncreated: 2026-12-05\nupdated: 2026-12-09\n---\n睡前把台灯调到 15%\n",
  );

  // Even on a different day, personalMemoryContext must not inject dynamic today date or topic timestamps
  const ctx = personalMemoryContext(stateDirectory, {
    now: () => new Date(2026, 11, 15, 10, 0, 0),
  });
  assert.ok(ctx.includes("2026-12-05 [照明偏好](偏好/照明.md)"), "existing memory.md entry should be present");
  assert.ok(!ctx.includes("2026-12-15"), "context must not dynamically inject today's date");
  assert.ok(!ctx.includes("2026-12-09"), "context must not dynamically inject topic updated dates");
});

async function configureDreamModel(agent: AgentRuntime, action: () => UserActionRef) {
  await agent.models.saveApiKey(
    {
      providerId: "custom",
      apiKey: "sk-mock",
      modelId: "mock-gpt",
      custom: {
        api: "openai-completions",
        baseUrl: "https://mock-agent.local/v1",
        modelId: "mock-gpt",
      },
      setActive: true,
    },
    action(),
  );
  await agent.models.setTierModel(
    { tier: "small", binding: { providerId: "custom", modelId: "mock-gpt", authType: "api_key" } },
    action(),
  );
}

test("MemoryDreamScheduler schedules 03:00 local time, skips empty/unchanged with 0 tokens, isolates to memory tool only, and persists toggle", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-dream-persist-"));
  const dbPath = path.join(tempRoot, "looi.sqlite");
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    try { db.close(); } catch {}
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const { agent, action, stateDirectory } = setupRuntime(t, {
    database: db,
    now: () => new Date(2026, 11, 5, 3, 1, 0),
  });
  await configureDreamModel(agent, action);

  // Default enabled at 03:00
  const initial = agent.memoryDreamSettings();
  assert.equal(initial.enabled, true);
  assert.equal(initial.hour, 3);
  assert.equal(initial.minute, 0);

  let fetchCalls = 0;
  const seenToolNames: string[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    fetchCalls++;
    const body = JSON.parse(String(init.body));
    seenToolNames.push((body.tools ?? []).map((tool: { function?: { name?: string }; name?: string }) => tool.function?.name ?? tool.name));
    return sseResponse(openAiTextChunk("无需整理"));
  });

  // Empty memory -> 0 token skip
  const emptyOutcome = await agent.memoryDream.runDreamPass();
  assert.equal(emptyOutcome.status, "skipped_empty");
  assert.equal(fetchCalls, 0);

  // Add memory content, then run dream pass -> strict ["memory"] tool only
  const memTool = createMemoryTool(stateDirectory, { now: () => new Date(2026, 11, 5, 2, 0, 0) });
  await memTool.execute("seed", {
    command: "insert",
    path: "memory.md",
    insert_line: 0,
    insert_text: "用户喜欢安静的暖白桌面灯光",
  });
  const ran = await agent.memoryDream.runDreamPass();
  assert.equal(ran.status, "succeeded");
  assert.equal(fetchCalls, 1);
  assert.deepEqual(seenToolNames[0], ["memory"]);

  // Running again on the same day or unchanged memory -> 0 token skip
  const sameDay = await agent.memoryDream.runDreamPass();
  assert.equal(sameDay.status, "skipped_already_ran");
  assert.equal(fetchCalls, 1);

  // Next day (2026-12-06) with unchanged memory -> still 0 token skip via SHA-256 fingerprint
  let current = new Date(2026, 11, 5, 3, 1, 0);
  const crossDayRt = setupRuntime(t, {
    database: db,
    stateDirectory,
    now: () => current,
  });
  await configureDreamModel(crossDayRt.agent, crossDayRt.action);
  current = new Date(2026, 11, 6, 3, 0, 0);
  const unchangedNextDay = await crossDayRt.agent.memoryDream.runDreamPass();
  assert.equal(unchangedNextDay.status, "skipped_unchanged");
  assert.equal(fetchCalls, 1);

  // Toggle persisted across SQLite restart
  const disabled = agent.setMemoryDreamEnabled(false, action());
  assert.equal(disabled.enabled, false);
  const disabledOutcome = await agent.memoryDream.runDreamPass();
  assert.equal(disabledOutcome.status, "skipped_disabled");

  const db2 = new DatabaseSync(dbPath);
  t.after(() => {
    try { db2.close(); } catch {}
  });
  const { agent: restarted } = setupRuntime(t, { database: db2 });
  assert.equal(restarted.memoryDreamSettings().enabled, false);
});

test("MemoryDreamScheduler never catches up missed 03:00 windows and preserves redacted failure details", async (t) => {
  // Verify nextScheduledDreamAt never schedules in the past
  const afterThree = new Date(2026, 11, 5, 3, 20, 0);
  const next = nextScheduledDreamAt(afterThree, 3, 0);
  assert.equal(next.getFullYear(), 2026);
  assert.equal(next.getMonth(), 11);
  assert.equal(next.getDate(), 6);
  assert.equal(next.getHours(), 3);
  assert.equal(next.getMinutes(), 0);

  // Verify missed window timer callback does not catch up
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "looi-dream-missed-"));
  const db = new DatabaseSync(path.join(tempRoot, "looi.sqlite"));
  let current = new Date(2026, 11, 5, 2, 55, 0);
  let scheduledCallback: (() => void) | undefined;
  const scheduledDelays: number[] = [];
  let dreamRan = false;
  const scheduler = new MemoryDreamScheduler({
    database: db,
    stateDirectory: path.join(tempRoot, "agent"),
    getExecutor: () => ({
      run: async () => {
        dreamRan = true;
        const { AgentExecutionError } = await import("@super-looi/runtime/agent");
        throw new AgentExecutionError("lane busy", "dream_busy", { stage: "agent.admission", code: "ERR_AGENT_LANE_BUSY" });
      },
      cancel: async () => ({ state: "cancelled", runtimeExited: true, confirmed: true }),
    }) as any,
    isForegroundBusy: () => false,
    isClosed: () => false,
    defaultLanguage: () => "zh-CN",
    redactSecrets: (text) => text,
    now: () => current,
    setTimer: (cb, ms) => {
      scheduledCallback = cb;
      scheduledDelays.push(ms);
      return 1;
    },
    clearTimer: () => {},
  });
  scheduler.armTimer();
  assert.ok(scheduledCallback);
  // Device wakes up at 03:25 (> 10min grace window) -> never catches up, schedules tomorrow (> 20h)
  current = new Date(2026, 11, 5, 3, 25, 0);
  scheduledCallback!();
  assert.equal(dreamRan, false);
  assert.ok((scheduledDelays.at(-1) ?? 0) > 20 * 3600_000);

  // Early jitter wake (500ms before 03:00 on next day) does not spin re-arming same day
  current = new Date(2026, 11, 6, 2, 59, 59, 500);
  scheduledCallback!();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok((scheduledDelays.at(-1) ?? 0) > 20 * 3600_000);

  // Schedule-lane busy admission maps to skipped_busy instead of overwriting lastStatus with failed
  const statusBeforeBusy = scheduler.settings().lastStatus;
  const busyTool = createMemoryTool(path.join(tempRoot, "agent"), { now: () => current });
  await busyTool.execute("busy_seed", { command: "insert", path: "memory.md", insert_line: 0, insert_text: "busy item" });
  const busyOutcome = await scheduler.runDreamPass();
  assert.equal(busyOutcome.status, "skipped_busy");
  assert.equal(scheduler.settings().lastStatus, statusBeforeBusy);
  assert.notEqual(scheduler.settings().lastStatus, "failed");
  await scheduler.close();
  db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });

  // Verify failed dream pass records redacted failure details and respects foreground cancellation
  const rt = setupRuntime(t, { now: () => new Date(2026, 11, 5, 3, 0, 0) });
  await configureDreamModel(rt.agent, rt.action);
  const memTool = createMemoryTool(rt.stateDirectory, { now: () => new Date(2026, 11, 5, 2, 0, 0) });
  await memTool.execute("seed", {
    command: "insert",
    path: "memory.md",
    insert_line: 0,
    insert_text: "记住一个待整理事实",
  });
  t.mock.method(globalThis, "fetch", async () => {
    return new Response("upstream failure with sk-secret-value", { status: 400 });
  });
  const failed = await rt.agent.memoryDream.runDreamPass();
  assert.equal(failed.status, "failed");
  const snap = rt.agent.memoryDreamSettings();
  assert.equal(snap.lastStatus, "failed");
  assert.ok(snap.lastError);
  assert.ok(!snap.lastError.includes("sk-secret-value"));
  assert.ok(snap.lastError.includes("[redacted]"));
});

test("Foreground user turn gracefully cancels an in-flight memory dream pass without write races", async (t) => {
  const { agent, action, stateDirectory } = setupRuntime(t, {
    now: () => new Date(2026, 11, 5, 3, 0, 0),
  });
  await configureDreamModel(agent, action);
  const memTool = createMemoryTool(stateDirectory, { now: () => new Date(2026, 11, 5, 2, 0, 0) });
  await memTool.execute("seed", {
    command: "insert",
    path: "memory.md",
    insert_line: 0,
    insert_text: "测试并发安全记忆条目",
  });

  let dreamRequestStarted!: () => void;
  const dreamStarted = new Promise<void>((resolve) => {
    dreamRequestStarted = resolve;
  });
  let dreamSeenAbort = false;

  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const toolNames = (body.tools ?? []).map((tool: { function?: { name?: string }; name?: string }) => tool.function?.name ?? tool.name);
    if (toolNames.length === 1 && toolNames[0] === "memory") {
      dreamRequestStarted();
      await new Promise<void>((resolve) => {
        if (init.signal?.aborted) {
          dreamSeenAbort = true;
          resolve();
          return;
        }
        init.signal?.addEventListener(
          "abort",
          () => {
            dreamSeenAbort = true;
            resolve();
          },
          { once: true },
        );
      });
      throw new DOMException("Aborted by foreground", "AbortError");
    }
    return sseResponse(openAiTextChunk("前台回复正常完成"));
  });

  const dreamPromise = agent.memoryDream.runDreamPass();
  await dreamStarted;

  const fgResult = await agent.run("你好", action(), () => {}, { approvalMode: "yolo" });
  assert.equal(fgResult.answer, "前台回复正常完成");

  const dreamOutcome = await dreamPromise;
  assert.equal(dreamSeenAbort, true);
  assert.equal(dreamOutcome.status, "cancelled");
  assert.equal(agent.memoryDreamSettings().lastStatus, "cancelled");
});

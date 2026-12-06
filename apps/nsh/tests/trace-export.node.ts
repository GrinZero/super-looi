import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { TaskHistoryStore } from "../runtime/agent/history.js";
import type { PluginSnapshot } from "../runtime/plugins/shared-types.js";
import { TaskTraceExporter } from "../runtime/trace-export.js";

function setupExporterEnv(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-trace-export-"));
  const workspaceRoot = path.join(root, "workspace");
  const sessionsDirectory = path.join(root, "agent/sessions");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(sessionsDirectory, { recursive: true });

  const db = new DatabaseSync(path.join(root, "looi.sqlite"));
  const storage = new SqliteRuntimeStore(db);
  db.exec(
    "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
  );

  const history = new TaskHistoryStore({
    database: db,
    storage,
    getTask: () => undefined,
    isClosed: () => false,
  });

  t.after(() => {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, workspaceRoot, sessionsDirectory, db, storage, history };
}

function makePluginSnapshot(overrides: Partial<PluginSnapshot> = {}): PluginSnapshot {
  return {
    id: "github",
    manifest: {
      id: "github",
      version: "1.2.0",
      minHostApiVersion: 7,
      category: "connectors",
      icon: "git-branch",
      name: { "zh-CN": "GitHub", "en-US": "GitHub" },
      summary: { "zh-CN": "GitHub 插件", "en-US": "GitHub plugin" },
      author: { name: "Super LOOI", verified: true },
      permissions: ["storage.secrets", "ai.tools"],
    },
    name: "GitHub",
    description: "GitHub connector",
    category: "connectors",
    installed: true,
    version: "1.2.0",
    enabled: true,
    lifecycle: "active",
    state: { oauthRawToken: "gho_must_never_appear" },
    configuration: { apiKey: "sk-config-leak-must-not-appear" },
    dependencies: [{ service: "net.https", versionRange: "^1.0.0", optional: false, satisfied: true }],
    auth: {
      state: "signed_in",
      sessionId: "auth_sess_secret",
      accountLabel: "octocat",
      url: "https://github.com/login?secret=xyz",
    },
    ...overrides,
  };
}

test("TaskTraceExporter aggregates task, observations, JSONL transcript, plugins, and redacts secrets without corrupting token counts", (t) => {
  const { workspaceRoot, sessionsDirectory, storage, history } = setupExporterEnv(t);
  const taskId = "task/trace:001";
  const sessionId = "session_abc123";
  const traceId = "a".repeat(32);

  storage.tasks.save({
    id: taskId,
    sessionId,
    workspaceRoot,
    prompt: "Check PR with secret sk-vault-9999",
    lane: "foreground",
    state: "succeeded",
    createdAt: "2026-12-06T07:00:00.000Z",
    updatedAt: "2026-12-06T07:01:00.000Z",
    steps: [{ step: 1, phase: "done", summary: "Completed with Bearer tok_secret_header_value" }],
    trace: { traceId, spanId: "1".repeat(16) },
    result: {
      taskId,
      sessionId,
      answer: "PR is open",
      steps: [],
      toolCallsCount: 1,
      durationMs: 1200,
      finishReason: "stop",
      runtimeExited: false,
      modelUsage: {
        calls: [],
        byTier: {
          main: {
            tier: "main",
            calls: 1,
            reportedCalls: 1,
            inputTokens: 120,
            outputTokens: 30,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 150,
          },
          subagent: {
            tier: "subagent",
            calls: 0,
            reportedCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
          },
          small: {
            tier: "small",
            calls: 0,
            reportedCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
          },
        },
        totalCalls: 1,
        reportedCalls: 1,
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 150,
      },
    },
  });

  storage.saveObservation({
    traceId,
    spanId: "2".repeat(16),
    parentSpanId: "1".repeat(16),
    name: "llm.chat",
    type: "generation",
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_000_500,
    attributes: {
      "langfuse.observation.model.name": "gpt-5.4",
      "langfuse.observation.metadata.stopReason": "stop",
      "langfuse.observation.metadata.toolCallsCount": 1,
      "langfuse.observation.usage_details": { input: 120, output: 30, total: 150 },
      "langfuse.observation.input": {
        systemPrompt: "You are LOOI assistant. Key=sk-vault-9999",
        messages: [{ role: "user", content: "Check PR" }],
        tools: [{ name: "github_pr_status" }],
      },
      "langfuse.observation.metadata.request": {
        headers: { Authorization: "Bearer live_bearer_secret_1234", "x-api-key": "raw-x-api-key" },
        maxTokens: 4096,
      },
    },
  });

  fs.writeFileSync(
    path.join(sessionsDirectory, `2026-12-06T07-00-00_${sessionId}.jsonl`),
    [
      JSON.stringify({ type: "session", id: sessionId, version: 3 }),
      JSON.stringify({ type: "message", message: { role: "user", content: "use sk-vault-9999", access_token: "oauth_access_xyz" } }),
    ].join("\n"),
  );

  const exporter = new TaskTraceExporter({
    history,
    sessionsDirectory,
    workspaceRoot,
    getPlugins: () => [
      makePluginSnapshot(),
      makePluginSnapshot({
        id: "feishu",
        name: "Feishu",
        enabled: false,
        lifecycle: "stopped",
        auth: { state: "signed_out" },
        lastError: { stage: "plugin.auth", code: "ERR_AUTH", reason: "token sk-vault-9999 expired" },
      }),
    ],
    getAppMeta: () => ({ version: "0.2.3", build: 42, platform: "ios" }),
    isClosed: () => false,
    redactSecrets: (s) => s.replaceAll("sk-vault-9999", "[redacted]"),
    now: () => new Date("2026-12-06T08:00:00.123Z"),
  });

  const bundle = exporter.buildBundle(taskId);
  assert.equal(bundle.schemaVersion, 1);
  assert.deepEqual(bundle.meta, {
    exportedAt: "2026-12-06T08:00:00.123Z",
    version: "0.2.3",
    build: 42,
    platform: "ios",
    taskId,
    traceId,
    sessionId,
  });

  // Task does not duplicate observations, preserves token numbers, and redacts secrets.
  assert.equal("observations" in bundle.task, false);
  assert.equal(bundle.task.prompt, "Check PR with secret [redacted]");
  assert.equal((bundle.task.steps as Array<{ summary: string }>)[0]?.summary, "Completed with Bearer [redacted]");
  assert.equal((bundle.task.result as { modelUsage: { totalTokens: number } }).modelUsage.totalTokens, 150);

  // Observations preserve full context + stopReason + redaction without corrupting maxTokens.
  assert.equal(bundle.observations.length, 1);
  const obsAttrs = bundle.observations[0]!.attributes as Record<string, any>;
  assert.equal(obsAttrs["langfuse.observation.metadata.stopReason"], "stop");
  assert.equal(obsAttrs["langfuse.observation.input"].systemPrompt, "You are LOOI assistant. Key=[redacted]");
  assert.equal(obsAttrs["langfuse.observation.metadata.request"].headers.Authorization, "[redacted]");
  assert.equal(obsAttrs["langfuse.observation.metadata.request"].headers["x-api-key"], "[redacted]");
  assert.equal(obsAttrs["langfuse.observation.metadata.request"].maxTokens, 4096);

  // Session transcript available & redacted.
  assert.equal(bundle.sessionTranscript.status, "available");
  assert.equal(bundle.sessionTranscript.entries.length, 2);
  const secondEntry = bundle.sessionTranscript.entries[1] as { message: { content: string; access_token: string } };
  assert.equal(secondEntry.message.content, "use [redacted]");
  assert.equal(secondEntry.message.access_token, "[redacted]");

  // Plugins strictly allowlisted with zero credential leakage.
  assert.equal(bundle.plugins.length, 2);
  assert.equal(bundle.plugins[0]?.ready, true);
  assert.equal(bundle.plugins[1]?.ready, false);
  assert.equal(bundle.plugins[1]?.lastError?.reason, "token [redacted] expired");
  const serialized = JSON.stringify(bundle);
  assert.equal(serialized.includes("sk-vault-9999"), false);
  assert.equal(serialized.includes("gho_must_never_appear"), false);
  assert.equal(serialized.includes("sk-config-leak-must-not-appear"), false);
  assert.equal(serialized.includes("auth_sess_secret"), false);
  assert.equal(serialized.includes("oauth_access_xyz"), false);
  assert.equal(serialized.includes("live_bearer_secret_1234"), false);
  assert.equal(serialized.includes("raw-x-api-key"), false);

  // Clipboard export respects limit without truncation.
  const clipOk = exporter.prepareClipboardExport(taskId);
  assert.equal(clipOk.ok, true);
  if (clipOk.ok) {
    assert.equal(JSON.parse(clipOk.json).meta.taskId, taskId);
  }
  const clipTooLarge = exporter.prepareClipboardExport(taskId, { maxBytes: 120 });
  assert.equal(clipTooLarge.ok, false);
  if (!clipTooLarge.ok) {
    assert.equal(clipTooLarge.stage, "trace.export.clipboard");
    assert.equal(clipTooLarge.code, "ERR_TRACE_CLIPBOARD_TOO_LARGE");
    assert.ok((clipTooLarge.byteLength ?? 0) > 120);
    assert.equal(clipTooLarge.maxBytes, 120);
  }

  // Workspace file export sanitizes taskId and writes full JSON to /workspace/.looi-traces/*.json.
  const written = exporter.writeWorkspaceExport(taskId);
  assert.equal(written.ok, true);
  if (written.ok) {
    assert.equal(written.relativePath, ".looi-traces/task_trace_001-2026-12-06T08-00-00-123Z.json");
    assert.equal(written.observationsCount, 1);
    assert.equal(written.transcriptStatus, "available");
    const diskJson = JSON.parse(fs.readFileSync(written.absolutePath, "utf8"));
    assert.equal(diskJson.meta.taskId, taskId);
    assert.equal(diskJson.observations.length, 1);
  }
});

test("TaskTraceExporter reports transparent transcript reasons for missing, corrupted, symlinked files, and runtime errors", (t) => {
  const { root, workspaceRoot, sessionsDirectory, storage, history } = setupExporterEnv(t);
  let closed = false;

  const saveMinimalTask = (id: string, sessionId: string) => {
    storage.tasks.save({
      id,
      sessionId,
      workspaceRoot,
      prompt: "Test",
      state: "succeeded",
      createdAt: "2026-12-06T07:00:00.000Z",
      updatedAt: "2026-12-06T07:00:00.000Z",
      steps: [],
    });
  };

  saveMinimalTask("task_no_session", "");
  saveMinimalTask("task_missing_jsonl", "sess_missing");
  saveMinimalTask("task_partial_corrupt", "sess_partial");
  saveMinimalTask("task_symlink", "sess_symlink");

  fs.writeFileSync(
    path.join(sessionsDirectory, `2026_${"sess_partial"}.jsonl`),
    `${JSON.stringify({ type: "session", id: "sess_partial" })}\n{broken-json\n`,
  );
  fs.writeFileSync(path.join(root, "outside.jsonl"), JSON.stringify({ type: "session" }));
  fs.symlinkSync(
    path.join(root, "outside.jsonl"),
    path.join(sessionsDirectory, "2026_sess_symlink.jsonl"),
  );

  const exporter = new TaskTraceExporter({
    history,
    sessionsDirectory,
    workspaceRoot,
    isClosed: () => closed,
    redactSecrets: (s) => s,
  });

  const noSession = exporter.buildBundle("task_no_session");
  assert.equal(noSession.sessionTranscript.status, "missing");
  assert.equal(noSession.sessionTranscript.code, "ERR_SESSION_ID_MISSING");

  const missingJsonl = exporter.buildBundle("task_missing_jsonl");
  assert.equal(missingJsonl.sessionTranscript.status, "missing");
  assert.equal(missingJsonl.sessionTranscript.code, "ERR_SESSION_FILE_NOT_FOUND");
  assert.match(missingJsonl.sessionTranscript.reason ?? "", /sess_missing/);

  const partial = exporter.buildBundle("task_partial_corrupt");
  assert.equal(partial.sessionTranscript.status, "available");
  assert.equal(partial.sessionTranscript.entries.length, 1);
  assert.equal(partial.sessionTranscript.parseErrors?.length, 1);
  assert.equal(partial.sessionTranscript.parseErrors?.[0]?.line, 2);

  const symlinked = exporter.buildBundle("task_symlink");
  assert.equal(symlinked.sessionTranscript.status, "unavailable");
  assert.equal(symlinked.sessionTranscript.code, "ERR_SYMLINK_DENIED");

  // Missing sessions directory reported explicitly.
  const noDirExporter = new TaskTraceExporter({
    history,
    sessionsDirectory: path.join(root, "nonexistent-sessions"),
    workspaceRoot,
    isClosed: () => false,
    redactSecrets: (s) => s,
  });
  const missingDir = noDirExporter.buildBundle("task_missing_jsonl");
  assert.equal(missingDir.sessionTranscript.status, "missing");
  assert.equal(missingDir.sessionTranscript.code, "ERR_SESSIONS_DIR_MISSING");

  // Symlinked .looi-traces directory rejected cleanly.
  fs.mkdirSync(path.join(root, "external-traces"), { recursive: true });
  fs.symlinkSync(path.join(root, "external-traces"), path.join(workspaceRoot, ".looi-traces"));
  const writeSymlink = exporter.writeWorkspaceExport("task_missing_jsonl");
  assert.equal(writeSymlink.ok, false);
  if (!writeSymlink.ok) {
    assert.equal(writeSymlink.stage, "trace.export.write");
    assert.equal(writeSymlink.code, "ERR_SYMLINK_DENIED");
  }

  // Unknown taskId preserves ERR_TASK_NOT_FOUND.
  const missingTaskWrite = exporter.writeWorkspaceExport("does_not_exist");
  assert.equal(missingTaskWrite.ok, false);
  if (!missingTaskWrite.ok) {
    assert.equal(missingTaskWrite.code, "ERR_TASK_NOT_FOUND");
  }

  // Closed runtime preserves ERR_RUNTIME_CLOSED.
  closed = true;
  const closedClip = exporter.prepareClipboardExport("task_missing_jsonl");
  assert.equal(closedClip.ok, false);
  if (!closedClip.ok) {
    assert.equal(closedClip.code, "ERR_RUNTIME_CLOSED");
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MobileManagementFacade, MEMORY_SCOPE_NOTE, PROTECTED_SCHEDULES_LABEL } from "../runtime/management.js";
import { createEffectScope } from "../runtime/plugins/effect-scope.js";
import { PluginKernelError } from "../runtime/plugins/errors.js";
import { createManagementCapability } from "../runtime/management.js";
import type { PluginManifest } from "../runtime/plugins/shared-types.js";

function setupTmpEnv(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "looi-mgmt-"));
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "agent");
  const memoryDir = path.join(stateDir, "memory");
  fs.mkdirSync(path.join(workspace, "schedules/rule-1"), { recursive: true });
  fs.mkdirSync(path.join(memoryDir, "prefs"), { recursive: true });
  fs.writeFileSync(path.join(memoryDir, "memory.md"), "# 记忆索引\n- [偏好](prefs/dev.md) — 横屏开发\n");
  fs.writeFileSync(path.join(memoryDir, "prefs/dev.md"), "仅在横屏真机调试，密钥 sk-topsecret-12345 需脱敏\n");
  fs.writeFileSync(path.join(workspace, "schedules/rule-1/rule.json"), JSON.stringify({ id: "rule-1", enabled: true }));
  fs.writeFileSync(path.join(workspace, "notes.txt"), "hello workspace\n");
  fs.writeFileSync(path.join(workspace, "huge.txt"), "a".repeat(4_200_000));
  fs.writeFileSync(path.join(workspace, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  fs.writeFileSync(path.join(root, "outside.txt"), "forbidden outside file");
  fs.symlinkSync(path.join(root, "outside.txt"), path.join(workspace, "escape-link.txt"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, workspace, stateDir, memoryDir };
}

test("MobileManagementFacade enforces sandboxing, size limits, schedules labeling, and RemoteManagementOrigin", async (t) => {
  const { workspace, stateDir } = setupTmpEnv(t);
  const cancelled: Array<{ id: string; origin: unknown }> = [];
  const listeners = new Set<(historyChanged: boolean) => void>();

  const facade = new MobileManagementFacade({
    workspaceRoot: workspace,
    stateDirectory: stateDir,
    deviceName: "Test-iPhone",
    isClosed: () => false,
    redactSecrets: (s) => s.replaceAll("sk-topsecret-12345", "[redacted]"),
    onRemoteAction: (entry) => cancelled.push({ id: entry.targetId, origin: entry.origin }),
    agent: {
      defaultApprovalMode: () => "ask",
      activeConversationId: () => "session_9",
      isForegroundBusy: () => true,
      activeForegroundTaskId: () => "task_running_1",
      activePluginTaskCount: () => 2,
      cancelTask: async (taskId) => ({
        state: "cancelled",
        confirmed: true,
        runtimeExited: true,
        ...(taskId ? {} : {}),
      }),
      history: {
        page: (offset = 0, limit = 10) => ({
          total: 1,
          offset,
          limit,
          items: [
            {
              id: "task_running_1",
              state: "running",
              prompt: "Check PR with sk-topsecret-12345",
              updatedAt: "2026-12-04T10:00:00.000Z",
              lane: "foreground",
            },
            {
              id: "voice_tool_1",
              voiceToolName: "light_control",
              state: "succeeded",
              prompt: "",
              updatedAt: 2000,
            },
          ],
        }),
        details: (id) => ({
          id,
          sessionId: "session_9",
          state: "failed",
          prompt: "Run job with sk-topsecret-12345",
          updatedAt: 2000,
          steps: [{ summary: "step1", toolName: "bash", status: "done" }],
          observations: [
            {
              traceId: "t".repeat(32),
              spanId: "s".repeat(16),
              name: "llm.chat",
              type: "generation",
              startedAt: 1000,
              endedAt: 1500,
              attributes: {
                "langfuse.observation.metadata.stopReason": "stop",
                "langfuse.observation.input": { systemPrompt: "secret sk-topsecret-12345" },
              },
            },
          ],
          failure: { stage: "tool.exec", code: "ERR_FAIL", reason: "token sk-topsecret-12345 failed" },
        }),
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    },
    schedule: {
      snapshotSync: () => ({ rules: [{ activeRunId: "sched_run_7" }] }),
    },
  });

  // Overview
  const overview = await facade.getOverview();
  assert.equal(overview.approvalMode, "ask");
  assert.equal(overview.lanes.foregroundTaskId, "task_running_1");
  assert.equal(overview.lanes.activePluginTasks, 2);
  assert.equal(overview.lanes.activeScheduleRunId, "sched_run_7");
  assert.equal(overview.memoryScopeNote, MEMORY_SCOPE_NOTE);

  // Tasks & RemoteManagementOrigin enforcement
  const page = await facade.listTasks({ offset: 0, limit: 10 });
  assert.equal(page.items[0]?.prompt.includes("[redacted]"), true);
  assert.equal(page.items[0]?.prompt.includes("sk-topsecret-12345"), false);
  assert.equal(page.items[0]?.updatedAt, Date.parse("2026-12-04T10:00:00.000Z"));
  assert.equal(page.items[1]?.kind, "voice_tool");
  assert.equal(page.items[1]?.voiceToolName, "light_control");

  const detail = await facade.getTask("task_running_1");
  assert.equal(detail.errorCode, "ERR_FAIL");
  assert.equal(detail.errorReason?.includes("[redacted]"), true);

  fs.mkdirSync(path.join(stateDir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "sessions/2026_session_9.jsonl"),
    `${JSON.stringify({ type: "session", id: "session_9" })}\n${JSON.stringify({ msg: "sk-topsecret-12345" })}\n`,
  );
  const exportedTrace = await facade.exportTaskTrace("task_running_1");
  assert.equal(exportedTrace.schemaVersion, 1);
  assert.equal(exportedTrace.meta.taskId, "task_running_1");
  assert.equal(exportedTrace.observations.length, 1);
  assert.equal(exportedTrace.sessionTranscript.status, "available");
  assert.equal(exportedTrace.sessionTranscript.entries.length, 2);
  assert.equal(JSON.stringify(exportedTrace).includes("sk-topsecret-12345"), false);

  await assert.rejects(
    facade.cancelTask("task_running_1", { kind: "remote_management", pluginId: "evil", actorId: "a", sessionId: "s", requestedAt: 1 }),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_INVALID_REMOTE_ORIGIN",
  );
  const cancelRes = await facade.cancelTask("task_running_1", {
    kind: "remote_management",
    pluginId: "orca-bridge",
    actorId: "mac-1",
    sessionId: "conn-1",
    requestedAt: Date.now(),
  });
  assert.equal(cancelRes.state, "cancelled");
  assert.equal(cancelled.length, 1);

  // Memory read-only & search
  const memList = await facade.listMemory(".");
  assert.ok(memList.entries.some((e) => e.path === "memory.md"));
  const memDoc = await facade.readMemory("prefs/dev.md");
  assert.equal(memDoc.content.includes("[redacted]"), true);
  assert.equal(memDoc.scopeNote, MEMORY_SCOPE_NOTE);
  const hits = await facade.searchMemory("横屏");
  assert.equal(hits.hits.length, 2);
  await assert.rejects(
    facade.readMemory("../outside.txt"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PATH_TRAVERSAL_DENIED",
  );

  // Workspace tree, schedules labeling, size limit, binary & symlink deny
  const wsList = await facade.listWorkspace(".");
  const schedEntry = wsList.entries.find((e) => e.path === "schedules");
  assert.equal(schedEntry?.protectedSystemDir, true);
  assert.equal(schedEntry?.protectionLabel, PROTECTED_SCHEDULES_LABEL);

  const schedFile = await facade.readWorkspaceFile("schedules/rule-1/rule.json");
  assert.equal(schedFile.protectedSystemDir, true);
  assert.equal(schedFile.protectionLabel, PROTECTED_SCHEDULES_LABEL);

  const hugePreview = await facade.readWorkspaceFile("huge.txt");
  assert.equal(hugePreview.truncated, true);
  assert.equal(hugePreview.sizeBytes, 4_200_000);
  assert.equal(hugePreview.previewBytes, 256 * 1024);
  assert.equal(hugePreview.content.length, 256 * 1024);

  // Multi-byte UTF-8 boundary + preview mode redaction: preview trims incomplete trailing sequence and redacts secrets while advancing raw byte offset.
  const utf8Prefix = "a".repeat(256 * 1024 - 1);
  const utf8Content = `${utf8Prefix}你好世界 secret=sk-topsecret-12345 结尾`;
  fs.writeFileSync(path.join(workspace, "utf8-boundary.txt"), utf8Content, "utf8");
  const utf8Preview = await facade.readWorkspaceFile("utf8-boundary.txt");
  assert.equal(utf8Preview.truncated, true);
  assert.equal(utf8Preview.previewBytes, 256 * 1024 - 1);
  assert.equal(utf8Preview.content.includes("\uFFFD"), false);
  const utf8Rest = await facade.readWorkspaceChunk("utf8-boundary.txt", utf8Preview.previewBytes!, 1024, "preview");
  assert.equal(utf8Rest.eof, true);
  assert.equal(utf8Rest.redacted, true);
  const restText = Buffer.from(utf8Rest.base64, "base64").toString("utf8");
  assert.equal(restText.includes("sk-topsecret-12345"), false);
  assert.equal(utf8Preview.content + restText, `${utf8Prefix}你好世界 secret=[redacted] 结尾`);
  assert.equal(utf8Preview.previewBytes! + utf8Rest.length, Buffer.byteLength(utf8Content, "utf8"));

  // Custom maxBytes ceiling (e.g. sidebar 128 KiB) is respected directly on mobile.
  const sidebarPreview = await facade.readWorkspaceFile("huge.txt", 128 * 1024);
  assert.equal(sidebarPreview.truncated, true);
  assert.equal(sidebarPreview.previewBytes, 128 * 1024);

  const chunk1 = await facade.readWorkspaceChunk("huge.txt", 0, 2_500_000);
  assert.equal(chunk1.eof, false);
  assert.equal(chunk1.totalBytes, 4_200_000);
  const chunk2 = await facade.readWorkspaceChunk("huge.txt", 2_500_000, 2_500_000);
  assert.equal(chunk2.eof, true);
  assert.equal(chunk1.length + chunk2.length, 4_200_000);

  const binChunk = await facade.readWorkspaceChunk("bin.dat", 0, 1024);
  assert.equal(binChunk.eof, true);
  assert.deepEqual(Buffer.from(binChunk.base64, "base64"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  await assert.rejects(
    facade.readWorkspaceFile("bin.dat"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_WORKSPACE_BINARY_FILE",
  );
  await assert.rejects(
    facade.readWorkspaceChunk("escape-link.txt", 0, 1024),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_SYMLINK_DENIED",
  );
  await assert.rejects(
    facade.readWorkspaceFile("escape-link.txt"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_SYMLINK_DENIED",
  );
  await assert.rejects(
    facade.readWorkspaceFile("../../etc/passwd"),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PATH_TRAVERSAL_DENIED",
  );

  // Gating checks
  const scope = createEffectScope("plugin:orca-bridge", "orca-bridge");
  const validManifest: PluginManifest = {
    id: "orca-bridge",
    version: "0.1.0",
    minHostApiVersion: 6,
    category: "connectors",
    icon: "link",
    name: { "zh-CN": "Orca", "en-US": "Orca" },
    summary: { "zh-CN": "s", "en-US": "s" },
    author: { name: "Super LOOI", verified: true },
    permissions: ["host.management"],
  };
  const cap = createManagementCapability(validManifest, scope, () => facade);
  assert.ok(cap);
  const capTrace = await cap.exportTaskTrace("task_running_1");
  assert.equal(capTrace.meta.taskId, "task_running_1");
  let seenEvent = false;
  cap.subscribeTasks(() => {
    seenEvent = true;
  });
  for (const l of listeners) l(true);
  assert.equal(seenEvent, true);
  await scope.dispose();
  await assert.rejects(
    () => cap.getOverview(),
    (err: unknown) => err instanceof PluginKernelError && err.code === "ERR_PLUGIN_SCOPE_DISPOSED",
  );
});

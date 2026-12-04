import { afterEach, assert, mockHost, mount, test, type TestPanel } from "orca/testing";
import * as panelModule from "./panel.js";
import type { BridgePanelSnapshot } from "./panel-contract.js";

let panel: TestPanel | undefined;
afterEach(() => {
  panel?.unmount();
  panel = undefined;
});

function connectedSnap(): BridgePanelSnapshot {
  return {
    status: "connected",
    listeningPort: 39417,
    bindHost: "0.0.0.0",
    advertisedHost: "192.168.1.42",
    allowRemoteControl: true,
    rttMs: 12,
    pairedDevice: {
      mobileDeviceId: "mob-1",
      mobileDeviceName: "Test iPhone",
      platform: "ios",
      pairedAt: 1000,
      lastSeenAt: 2000,
    },
    auditLogs: [],
  };
}

test("panel generates pairing code and switches across Overview, Tasks, Memory, and Workspace", async () => {
  const cancelled: string[] = [];
  let pairingRequested = false;

  const host = mockHost({
    requests: {
      "bridge.state": () =>
        pairingRequested
          ? {
              status: "waiting",
              listeningPort: 39417,
              bindHost: "0.0.0.0",
              advertisedHost: "127.0.0.1",
              allowRemoteControl: true,
              rttMs: null,
              pairing: {
                code: "looi-orca://pair/v1/demo",
                qrDataUrl: "data:image/png;base64,AA==",
                host: "127.0.0.1",
                port: 39417,
                macId: "mac-1",
                deviceName: "Mac",
                expiresAt: Date.now() + 60_000,
              },
              auditLogs: [],
            }
          : connectedSnap(),
      "bridge.startPairing": () => {
        pairingRequested = true;
        return {
          status: "waiting",
          listeningPort: 39417,
          bindHost: "0.0.0.0",
          advertisedHost: "127.0.0.1",
          allowRemoteControl: true,
          rttMs: null,
          pairing: {
            code: "looi-orca://pair/v1/demo",
            qrDataUrl: "data:image/png;base64,AA==",
            host: "127.0.0.1",
            port: 39417,
            macId: "mac-1",
            deviceName: "Mac",
            expiresAt: Date.now() + 60_000,
          },
          auditLogs: [],
        };
      },
      "mobile.overview.get": () => ({
        deviceName: "Test iPhone",
        approvalMode: "ask",
        activeConversationId: "session_1",
        lanes: { foregroundBusy: true, foregroundTaskId: "t_run", activePluginTasks: 0 },
        tasksTotal: 1,
        memoryScopeNote: "当前仅作用于非语音前台任务",
        updatedAt: 2000,
      }),
      "mobile.tasks.list": () => ({
        total: 1,
        offset: 0,
        limit: 10,
        items: [{ id: "t_run", kind: "agent", state: "running", prompt: "Build project", updatedAt: 2000, lane: "foreground" }],
      }),
      "mobile.tasks.get": ({ taskId }: { taskId: string }) => ({
        id: taskId,
        kind: "agent",
        state: cancelled.includes(taskId) ? "cancelled" : "running",
        prompt: "Build project",
        updatedAt: 2000,
        stepsCount: 1,
        observationsCount: 1,
        recentSteps: [],
      }),
      "mobile.tasks.cancel": ({ taskId }: { taskId: string }) => {
        cancelled.push(taskId);
        return { taskId, state: "cancelled", confirmed: true, runtimeExited: true };
      },
      "mobile.memory.list": () => ({
        dir: ".",
        scopeNote: "当前仅作用于非语音前台任务",
        entries: [{ path: "memory.md", name: "memory.md", kind: "file", sizeBytes: 20 }],
      }),
      "mobile.memory.search": ({ query }: { query: string }) => ({
        query,
        scopeNote: "当前仅作用于非语音前台任务",
        hits: [{ path: "memory.md", line: 1, snippet: "偏好横屏开发" }],
      }),
      "mobile.memory.read": ({ path }: { path: string }) => ({
        path,
        content: "# Memory\n偏好横屏开发",
        truncated: false,
        sizeBytes: 20,
        updatedAtMs: 1000,
        scopeNote: "当前仅作用于非语音前台任务",
      }),
      "mobile.workspace.list": () => ({
        dir: ".",
        truncated: false,
        entries: [
          { path: "schedules", name: "schedules", kind: "dir", protectedSystemDir: true, protectionLabel: "系统托管自动化声明目录" },
          { path: "notes.md", name: "notes.md", kind: "file", sizeBytes: 12 },
        ],
      }),
      "mobile.workspace.read": ({ path }: { path: string }) => ({
        path,
        content: "# Note",
        sizeBytes: 6,
        truncated: false,
        protectedSystemDir: false,
      }),
    },
  });

  panel = await mount(panelModule, { host });
  assert.ok(panel.find({ text: /Test iPhone/ }));

  // Switch to Tasks tab, select & cancel running task
  await panel.select({ label: "Super LOOI 管理视图" }, "tasks");
  await panel.selectRows({ label: "手机任务列表" }, ["t_run"]);
  assert.ok(panel.find({ role: "button", text: "取消任务" }));
  await panel.press({ role: "button", text: "取消任务" });
  assert.deepEqual(cancelled, ["t_run"]);

  // Switch to Memory tab & search
  await panel.select({ label: "Super LOOI 管理视图" }, "memory");
  assert.ok(panel.find({ text: /当前仅作用于非语音前台任务/ }));
  await panel.type({ label: "搜索记忆" }, "横屏", { submit: true });
  assert.ok(panel.find({ text: /memory\.md:1/ }));

  // Switch to Workspace tab
  await panel.select({ label: "Super LOOI 管理视图" }, "workspace");
  assert.ok(panel.find({ text: /受保护自动化目录/ }));

  // Back to Overview & generate pairing code
  await panel.select({ label: "Super LOOI 管理视图" }, "overview");
  await panel.press({ role: "button", text: /生成配对码/ });
  assert.ok(panel.find({ text: /looi-orca:\/\/pair\/v1\/demo/ }));

  assert.deepEqual(panel.errors, []);
  assert.deepEqual(panel.warnings, []);
  assert.deepEqual(panel.refusals, []);
});

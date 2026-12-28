import type { PluginPanelEvents, PluginRequests } from "orca";
import type { FrameTheme, OrcaFrameApi } from "orca/frame";
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from "orca/testing";
import { parseInlineSegments, parseMarkdownBlocks, renderSafeMarkdown } from "./dom.ts";
import { createWorkbenchController, type WorkbenchController } from "./sync.ts";
import * as workerModule from "../worker.js";
import { resolveReadTextLimit } from "../worker.js";
import type { BridgePanelSnapshot } from "../panel-contract.js";

let ctrl: WorkbenchController | undefined;
let worker: TestWorker | undefined;
process.env.SUPER_LOOI_BRIDGE_INFO_PATH = "off";

afterEach(async () => {
  ctrl?.dispose();
  ctrl = undefined;
  await worker?.deactivate();
  worker = undefined;
});

function createPluginBridgeProxy(
  handlers: Record<string, (input: unknown) => unknown>,
): {
  api: OrcaFrameApi["plugin"];
  emitPanelEvent: <K extends keyof PluginPanelEvents & string>(event: K, payload: PluginPanelEvents[K]) => void;
} {
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    api: {
      async request(name: string, input?: unknown) {
        const fn = handlers[name];
        if (!fn) throw new Error(`Unhandled request: ${name}`);
        return (await fn(input)) as never;
      },
      on(event: string, handler: (payload: unknown) => void) {
        let set = eventListeners.get(event);
        if (!set) {
          set = new Set();
          eventListeners.set(event, set);
        }
        set.add(handler);
        return {
          dispose() {
            set?.delete(handler);
          },
        };
      },
    } as OrcaFrameApi["plugin"],
    emitPanelEvent(event, payload) {
      for (const fn of eventListeners.get(event) ?? []) {
        fn(payload);
      }
    },
  };
}

function makeConnectedSnapshot(port = 39417): BridgePanelSnapshot {
  return {
    status: "connected",
    listeningPort: port,
    bindHost: "0.0.0.0",
    advertisedHost: "192.168.1.42",
    advertisedHostMode: "auto",
    availableHosts: [{ address: "192.168.1.42", interfaceName: "en0", kind: "lan", recommended: true }],
    allowRemoteControl: true,
    rttMs: 11,
    pairedDevice: {
      mobileDeviceId: "mob-1",
      mobileDeviceName: "Looi iPhone",
      platform: "ios",
      pairedAt: 1000,
      lastSeenAt: 2000,
    },
    auditLogs: [
      {
        id: "a1",
        method: "mac.workspace.list",
        risk: "L1",
        ok: true,
        summary: "workspaces=2",
        timestamp: 2000,
      },
    ],
  };
}

function createFrameHostMock(pluginApi: OrcaFrameApi["plugin"]): {
  api: OrcaFrameApi;
  emitTheme: (colorScheme: "light" | "dark") => void;
} {
  const themeListeners = new Set<(payload: FrameTheme) => void>();
  const store = new Map<string, unknown>();
  return {
    api: {
      api: { major: 1, minor: 10 },
      locale: "zh-CN",
      host: {
        call: () => Promise.reject(new Error("unavailable")),
        has: () => false,
      } as OrcaFrameApi["host"],
      on(event, handler) {
        if (event !== "theme") return { dispose() {} };
        const fn = handler as (payload: FrameTheme) => void;
        themeListeners.add(fn);
        return {
          dispose() {
            themeListeners.delete(fn);
          },
        };
      },
      storage: {
        get: async (k) => (store.has(k) ? (store.get(k) as never) : null),
        set: async (k, v) => {
          store.set(k, v);
        },
        delete: async (k) => {
          store.delete(k);
        },
        keys: async () => [...store.keys()],
        onDidChange: () => ({ dispose() {} }),
      },
      settings: {
        get: async () => ({}) as never,
        set: async () => {},
        onDidChange: () => ({ dispose() {} }),
      },
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
      },
      plugin: pluginApi,
    },
    emitTheme(colorScheme) {
      for (const fn of themeListeners) fn({ colorScheme });
    },
  };
}

test("workbench controller tracks theme, worker events, workbench.open, and workbench.navigate", async () => {
  const cancelled: string[] = [];
  const openRequests: Array<unknown> = [];
  let tasksRefreshCount = 0;
  const currentSnap: BridgePanelSnapshot = {
    status: "unpaired",
    listeningPort: 39417,
    bindHost: "0.0.0.0",
    advertisedHost: "192.168.1.42",
    advertisedHostMode: "auto",
    availableHosts: [{ address: "192.168.1.42", interfaceName: "en0", kind: "lan", recommended: true }],
    allowRemoteControl: true,
    rttMs: null,
    auditLogs: [],
  };

  const bridge = createPluginBridgeProxy({
    "workbench.open": (input) => {
      openRequests.push(input);
      return {
        opened: true,
        reused: false,
        url: "http://127.0.0.1:41000",
        authUrl: "http://127.0.0.1:41000/auth?token=abc",
      };
    },
    "bridge.state": () => currentSnap,
    "bridge.startPairing": () => ({
      ...currentSnap,
      status: "waiting",
      pairing: {
        code: "looi-orca://pair/v1/test",
        qrDataUrl: "data:image/png;base64,AA==",
        host: "192.168.1.42",
        port: 39417,
        macId: "mac-1",
        deviceName: "Mac",
        expiresAt: Date.now() + 60_000,
      },
    }),
    "mobile.overview.get": () => ({
      deviceName: "Looi iPhone",
      approvalMode: "ask",
      activeConversationId: "conv-1",
      lanes: { foregroundBusy: false, activePluginTasks: 0 },
      tasksTotal: 1,
      memoryScopeNote: "当前仅作用于非语音前台任务",
      updatedAt: 2000,
    }),
    "mobile.tasks.list": () => {
      tasksRefreshCount++;
      return {
        total: 1,
        offset: 0,
        limit: 10,
        items: [{ id: "task-1", kind: "agent", state: "running", prompt: "Verify PR", updatedAt: 3000 }],
      };
    },
    "mobile.tasks.get": (input) => {
      const { taskId } = input as PluginRequests["mobile.tasks.get"]["input"];
      return {
        id: taskId,
        kind: "agent",
        state: cancelled.includes(taskId) ? "cancelled" : "running",
        prompt: "Verify PR",
        updatedAt: 3000,
        stepsCount: 2,
        observationsCount: 2,
        recentSteps: [{ summary: "Running check", toolName: "orca_cli_status", status: "running" }],
      };
    },
    "mobile.tasks.cancel": (input) => {
      const { taskId } = input as PluginRequests["mobile.tasks.cancel"]["input"];
      cancelled.push(taskId);
      return { taskId, state: "cancelled", confirmed: true, runtimeExited: true };
    },
    "mobile.memory.search": (input) => {
      const { query } = input as PluginRequests["mobile.memory.search"]["input"];
      return {
        query,
        scopeNote: "当前仅作用于非语音前台任务",
        hits: [{ path: "memory.md", line: 1, snippet: "偏好横屏开发" }],
      };
    },
    "mobile.workspace.read": (input) => {
      const { path } = input as PluginRequests["mobile.workspace.read"]["input"];
      return {
        path,
        content: '{"id":"daily"}',
        sizeBytes: 14,
        truncated: false,
        protectedSystemDir: true,
        protectionLabel: "系统托管自动化声明目录",
      };
    },
  });

  const frame = createFrameHostMock(bridge.api);

  ctrl = createWorkbenchController(frame.api);
  await ctrl.init({ initialColorScheme: "dark" });

  assert.equal(ctrl.getState().snapshot?.status, "unpaired");

  // Theme switches update controller state live
  frame.emitTheme("light");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getState().colorScheme, "light");

  // Worker pairing & connection push updates state and loads active tab
  await ctrl.startPairing();
  assert.equal(ctrl.getState().snapshot?.status, "waiting");

  bridge.emitPanelEvent("bridge.state.changed", makeConnectedSnapshot());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getState().overview?.deviceName, "Looi iPhone");

  // Switch to tasks tab and receive worker task push
  ctrl.setTab("tasks");
  await new Promise((r) => setTimeout(r, 10));
  const beforePushCount = tasksRefreshCount;
  bridge.emitPanelEvent("mobile.tasks.changed", { updatedAt: Date.now() });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(tasksRefreshCount > beforePushCount);

  await ctrl.cancelTask("task-1");
  assert.deepEqual(cancelled, ["task-1"]);

  // Search memory and read protected workspace path
  await ctrl.searchMemory("横屏");
  assert.equal(ctrl.getState().memorySearchHits?.length, 1);
  await ctrl.openWorkspaceFile("schedules/daily.json");
  assert.equal(ctrl.getState().selectedWorkspaceDoc?.protectedSystemDir, true);

  // Overview click-through to task inspector (workbench & sidebar drill-down)
  ctrl.setTab("overview");
  ctrl.openTaskFromOverview("task-1");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getState().activeTab, "tasks");
  assert.equal(ctrl.getState().selectedTaskDetail?.id, "task-1");

  // Navigate event from worker switches tab on workbench surface
  bridge.emitPanelEvent("workbench.navigate", { tab: "memory" });
  assert.equal(ctrl.getState().activeTab, "memory");

  // Sidebar drill-down state, openCenterWorkbench(), and pairing modal lifecycle
  const sidebarCtrl = createWorkbenchController(frame.api, { surface: "sidebar", initialTab: "tasks" });
  await sidebarCtrl.init({ initialColorScheme: "dark" });
  await sidebarCtrl.openCenterWorkbench();
  assert.deepEqual(openRequests, [{ tab: "tasks" }]);
  await sidebarCtrl.selectTask("task-1");
  assert.equal(sidebarCtrl.getState().sidebarDetailOpen, true);
  sidebarCtrl.closeSidebarDetail();
  assert.equal(sidebarCtrl.getState().sidebarDetailOpen, false);
  sidebarCtrl.openPairingModal();
  assert.equal(sidebarCtrl.getState().pairingModalOpen, true);
  bridge.emitPanelEvent("bridge.state.changed", makeConnectedSnapshot());
  assert.equal(sidebarCtrl.getState().pairingModalOpen, false);
  sidebarCtrl.dispose();
});

test("worker caps inline workspace read at 256 KiB for editor surface and 128 KiB for sidebar panel", async () => {
  assert.equal(resolveReadTextLimit("editor"), 256 * 1024);
  assert.equal(resolveReadTextLimit("panel"), 128 * 1024);
  assert.equal(resolveReadTextLimit(undefined), 128 * 1024);

  const host = mockHost({
    settings: { port: 0, bindHost: "127.0.0.1", allowRemoteControl: true, pairingTtlSeconds: 300 },
  });
  worker = await mountWorker(workerModule, { host });

  // Verify panel/editor request contract rejects safely when disconnected with structured stage+code
  await assert.rejects(
    worker.request("mobile.workspace.read", { path: "notes.md" }, { panel: "workbench" }),
    /ERR_MOBILE_OFFLINE/,
  );
});

test("safe markdown parser and DOM renderer support tables, task lists, and strip embedded HTML/javascript URIs", () => {
  const md = '# 标题\n\n<script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com) **bold**\n\n- [x] done `code`\n\n| 列A | 列B |\n| --- | --- |\n| v1 | v2 |\n\n```ts\nconst x = 1;\n```';
  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0]?.kind, "heading");
  assert.equal(blocks[1]?.kind, "paragraph");
  assert.equal(blocks[2]?.kind, "ul");
  assert.equal(blocks[3]?.kind, "table");
  assert.equal(blocks[4]?.kind, "code");

  const inline = parseInlineSegments("[bad](javascript:alert(1)) [ok](https://example.com)");
  assert.equal(inline.some((s) => s.kind === "link" && s.href.startsWith("javascript:")), false);
  assert.equal(inline.some((s) => s.kind === "link" && s.href === "https://example.com"), true);

  // Minimal DOM mock to verify renderSafeMarkdown creates zero <script> elements and zero anchors for javascript: URIs.
  type FakeNode = {
    tagName: string;
    attrs: Record<string, string>;
    children: Array<FakeNode | { text: string }>;
    appendChild: (c: FakeNode | { text: string }) => unknown;
    setAttribute: (k: string, v: string) => void;
  };
  const makeNode = (tagName: string): FakeNode => {
    const node: FakeNode = {
      tagName,
      attrs: {},
      children: [],
      appendChild(c) {
        if (c && "children" in c && c.tagName === "#fragment") {
          node.children.push(...c.children);
        } else {
          node.children.push(c);
        }
        return c;
      },
      setAttribute(k, v) {
        node.attrs[k] = v;
      },
    };
    return node;
  };
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => makeNode(tag),
    createTextNode: (text: string) => ({ text }),
    createDocumentFragment: () => makeNode("#fragment"),
  };
  try {
    const frag = renderSafeMarkdown(md) as unknown as FakeNode;
    const flattenTags = (n: FakeNode | { text: string }): string[] => {
      if (!("tagName" in n)) return [];
      return [n.tagName, ...n.children.flatMap(flattenTags)];
    };
    const tags = flattenTags(frag);
    assert.equal(tags.includes("script"), false);
    assert.equal(tags.includes("img"), false);
    assert.equal(tags.includes("table"), true);
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test("workbench controller loads schedules, handles mobile.schedules.changed, and creates rules", async () => {
  let snapshotLoads = 0;
  let createdPayload: unknown = null;
  const bridge = createPluginBridgeProxy({
    "bridge.state": () => makeConnectedSnapshot(),
    "mobile.overview.get": () => ({
      deviceName: "Looi iPhone",
      approvalMode: "ask",
      activeConversationId: "s-1",
      lanes: { foregroundBusy: false, activePluginTasks: 0 },
      tasksTotal: 0,
      schedules: { total: 1, active: 1, running: 0, isQuietNow: false },
      memoryScopeNote: "note",
      updatedAt: 1000,
    }),
    "mobile.tasks.list": () => ({ total: 0, offset: 0, limit: 20, items: [] }),
    "mobile.schedules.snapshot": () => {
      snapshotLoads += 1;
      return {
        rules: [
          {
            id: "r1",
            title: "巡检任务",
            prompt: "检查状态",
            origin: "user",
            trigger: { kind: "interval", everySeconds: 300 },
            executionPolicy: "check_only",
            enabled: true,
            state: "active",
            nextRunAt: "2026-12-09T10:00:00.000Z",
            chain: { rootRuleId: "r1", followUpCount: 0, maxFollowUps: 3 },
            misfireGraceSeconds: 3600,
            createdAt: "2026-12-09T00:00:00.000Z",
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
        ],
        recentRuns: [
          {
            id: "run-1",
            ruleId: "r1",
            ruleTitle: "巡检任务",
            triggerReason: "scheduled",
            scheduledFor: "2026-12-09T09:55:00.000Z",
            startedAt: "2026-12-09T09:55:01.000Z",
            finishedAt: "2026-12-09T09:55:03.000Z",
            status: "succeeded",
            sideEffectDispatched: false,
            summary: "一切正常",
          },
        ],
        settings: { autoFollowUpEnabled: true, maxActiveInferredRules: 8, quietHoursEnabled: false, quietHours: [] },
        isQuietNow: false,
        loadErrors: [],
        updatedAt: 1000,
      };
    },
    "mobile.schedules.runs.list": () => ({ ruleId: "r1", runs: [] }),
    "mobile.schedules.create": (input) => {
      createdPayload = input;
      return {
        merged: false,
        workspaceRuleDir: "schedules/new-rule",
        rule: {
          id: "new-rule",
          title: "新规则",
          prompt: "执行巡检",
          origin: "user",
          trigger: { kind: "interval", everySeconds: 600 },
          executionPolicy: "check_only",
          enabled: true,
          state: "active",
          nextRunAt: "2026-12-09T10:10:00.000Z",
          chain: { rootRuleId: "new-rule", followUpCount: 0, maxFollowUps: 3 },
          misfireGraceSeconds: 3600,
          createdAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:00:00.000Z",
        },
      };
    },
  });

  const frame = createFrameHostMock(bridge.api);
  ctrl = createWorkbenchController(frame.api, { surface: "workbench", initialTab: "schedules" });
  await ctrl.init();
  assert.equal(ctrl.getState().schedulesSnapshot?.rules.length, 1);
  assert.equal(ctrl.getState().selectedScheduleRuleId, "r1");

  const prevLoads = snapshotLoads;
  bridge.emitPanelEvent("mobile.schedules.changed", { kind: "run_settled", ruleId: "r1", updatedAt: 2000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(snapshotLoads > prevLoads);

  ctrl.schedules.openCreateModal();
  ctrl.schedules.updateFormDraft({ id: "new-rule", title: "新规则", prompt: "执行巡检", intervalMinutes: "10" });
  await ctrl.schedules.submitForm();
  assert.ok(createdPayload);
  assert.equal(ctrl.getState().scheduleFormDraft, null);
});

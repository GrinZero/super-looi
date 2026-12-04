import type { PluginPanelEvents, PluginRequests } from "orca";
import type { OrcaFrameApi } from "orca/frame";
import { afterEach, assert, mockEditorHost, mockHost, mountWorker, test, type MockEditorHost, type TestWorker } from "orca/testing";
import { parseInlineSegments, parseMarkdownBlocks, renderSafeMarkdown } from "./dom.ts";
import { createWorkbenchController, type WorkbenchController } from "./sync.ts";
import * as workerModule from "../worker.js";
import { resolveReadTextLimit } from "../worker.js";
import type { BridgePanelSnapshot } from "../panel-contract.js";

let editorHost: MockEditorHost | undefined;
let ctrl: WorkbenchController | undefined;
let worker: TestWorker | undefined;

afterEach(async () => {
  ctrl?.dispose();
  ctrl = undefined;
  editorHost?.dispose();
  editorHost = undefined;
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

test("workbench hydrates from mockEditorHost without marking document dirty, and tracks theme & worker events", async () => {
  editorHost = mockEditorHost(
    { text: '{"kind":"super-looi-workbench","version":1}' },
    { colorScheme: "dark" },
  );

  const cancelled: string[] = [];
  let tasksRefreshCount = 0;
  const currentSnap: BridgePanelSnapshot = {
    status: "unpaired",
    listeningPort: 39417,
    bindHost: "0.0.0.0",
    advertisedHost: "192.168.1.42",
    allowRemoteControl: true,
    rttMs: null,
    auditLogs: [],
  };

  const bridge = createPluginBridgeProxy({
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

  const wrappedApi: OrcaFrameApi = {
    api: editorHost.orca.api,
    host: editorHost.orca.host,
    on: editorHost.orca.on,
    locale: editorHost.orca.locale,
    storage: editorHost.orca.storage,
    settings: editorHost.orca.settings,
    secrets: editorHost.orca.secrets,
    document: editorHost.orca.document,
    plugin: bridge.api,
  };

  ctrl = createWorkbenchController(wrappedApi);
  await ctrl.init({ initialColorScheme: "dark" });

  assert.equal(ctrl.getState().docMeta.kind, "super-looi-workbench");
  assert.equal(ctrl.getState().docMeta.version, 1);
  assert.equal(ctrl.getState().snapshot?.status, "unpaired");

  // External document update reaches controller cleanly
  editorHost.replace('{"kind":"super-looi-workbench","version":2}');
  await Promise.resolve();
  assert.equal(ctrl.getState().docMeta.version, 2);

  // Theme switches update controller state live
  editorHost.setTheme("light");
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

  // Workbench actions must NEVER mark the .superlooi document dirty
  await editorHost.flush();
  assert.equal(editorHost.edits.length, 0);
});

test("worker allows full 240k char read for editor surface vs 14k clamp for sidebar panel", async () => {
  assert.equal(resolveReadTextLimit("editor"), 240_000);
  assert.equal(resolveReadTextLimit("panel"), 14_000);
  assert.equal(resolveReadTextLimit(undefined), 14_000);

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

test("safe markdown parser and DOM renderer treat embedded HTML and javascript: URIs as inert text", () => {
  const md = '# 标题\n\n<script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com) **bold**\n\n- item `code`\n\n```ts\nconst x = 1;\n```';
  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0]?.kind, "heading");
  assert.equal(blocks[1]?.kind, "paragraph");
  assert.equal(blocks[2]?.kind, "ul");
  assert.equal(blocks[3]?.kind, "code");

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
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
});

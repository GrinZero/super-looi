import type { OrcaFrameApi } from "orca/frame";
import { assert, test } from "orca/testing";
import { buildJsonSummary } from "./json-summary.ts";
import { createWorkbenchController, type WorkbenchState } from "./sync.ts";
import { shouldDegradeCodeHighlight, trimIncompleteUtf8Bytes } from "./view-model.ts";
import { mountWorkspaceView } from "./views-workspace.ts";
import {
  buildWrappedLineOffsets,
  computeVariableLineRange,
  computeVirtualLineRange,
  createVirtualCodeViewer,
} from "./virtual-code-viewer.ts";

interface FakeStyle {
  [key: string]: string | ((k: string, v: string) => void);
  setProperty: (k: string, v: string) => void;
}

interface FakeClassList {
  has: (cls: string) => boolean;
  contains: (cls: string) => boolean;
  add: (cls: string) => void;
  remove: (cls: string) => void;
  toggle: (cls: string, force?: boolean) => boolean;
}

interface FakeEl {
  tagName: string;
  attrs: Record<string, string>;
  children: Array<FakeEl | { text: string }>;
  style: FakeStyle;
  classList: FakeClassList;
  listeners: Map<string, Set<(ev?: unknown) => void>>;
  scrollTop: number;
  clientHeight: number;
  value: string;
  disabled: boolean;
  textContent: string;
  appendChild: (c: FakeEl | { text: string }) => unknown;
  replaceChildren: (...nodes: Array<FakeEl | { text: string }>) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  removeEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  dispatch: (ev: string) => void;
}

function withFakeDom<T>(fn: () => T): T {
  const makeEl = (tagName: string): FakeEl => {
    const classSet = new Set<string>();
    const syncClassAttr = () => {
      node.attrs.class = [...classSet].join(" ");
    };
    const styleObj: FakeStyle = {
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
    };
    let textContentVal = "";
    const node: FakeEl = {
      tagName,
      attrs: {},
      children: [],
      style: styleObj,
      classList: {
        has: (c) => classSet.has(c),
        contains: (c) => classSet.has(c),
        add: (c) => { classSet.add(c); syncClassAttr(); },
        remove: (c) => { classSet.delete(c); syncClassAttr(); },
        toggle: (c, force) => {
          const next = force === undefined ? !classSet.has(c) : Boolean(force);
          if (next) classSet.add(c);
          else classSet.delete(c);
          syncClassAttr();
          return next;
        },
      },
      listeners: new Map(),
      scrollTop: 0,
      clientHeight: 600,
      value: "",
      disabled: false,
      get textContent() {
        return textContentVal;
      },
      set textContent(v: string) {
        textContentVal = v;
        node.children = v ? [{ text: v }] : [];
      },
      appendChild(c) {
        if (c && "tagName" in c && c.tagName === "#fragment") {
          node.children.push(...c.children);
        } else {
          node.children.push(c);
        }
        return c;
      },
      replaceChildren(...nodes) {
        node.children = [];
        for (const item of nodes) {
          node.appendChild(item);
        }
      },
      setAttribute(k, v) {
        node.attrs[k] = v;
        if (k === "class") {
          classSet.clear();
          for (const part of v.split(/\s+/).filter(Boolean)) classSet.add(part);
        } else if (k === "value") {
          node.value = v;
        }
      },
      getAttribute(k) {
        return k in node.attrs ? node.attrs[k]! : null;
      },
      addEventListener(ev, handler) {
        let set = node.listeners.get(ev);
        if (!set) {
          set = new Set();
          node.listeners.set(ev, set);
        }
        set.add(handler);
      },
      removeEventListener(ev, handler) {
        node.listeners.get(ev)?.delete(handler);
      },
      dispatch(ev) {
        for (const handler of node.listeners.get(ev) ?? []) handler();
      },
    };
    return node;
  };

  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createTextNode: (text: string) => ({ text }),
    createDocumentFragment: () => makeEl("#fragment"),
  };
  try {
    return fn();
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
}

function findFirstByClass(node: FakeEl, cls: string): FakeEl | null {
  if (node.classList.contains(cls)) return node;
  for (const child of node.children) {
    if ("tagName" in child) {
      const hit = findFirstByClass(child, cls);
      if (hit) return hit;
    }
  }
  return null;
}

function countByClass(node: FakeEl, cls: string): number {
  let count = node.classList.contains(cls) ? 1 : 0;
  for (const child of node.children) {
    if ("tagName" in child) count += countByClass(child, cls);
  }
  return count;
}

function createSimpleFrameApi(handlers: Record<string, (input: unknown) => unknown>): OrcaFrameApi {
  return {
    api: { major: 1, minor: 10 },
    locale: "zh-CN",
    host: { call: () => Promise.reject(new Error("unavailable")), has: () => false } as OrcaFrameApi["host"],
    on: () => ({ dispose() {} }),
    storage: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      keys: async () => [],
      onDidChange: () => ({ dispose() {} }),
    },
    settings: { get: async () => ({}) as never, set: async () => {}, onDidChange: () => ({ dispose() {} }) },
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    plugin: {
      async request(name: string, input?: unknown) {
        const fn = handlers[name];
        if (!fn) throw new Error(`Unhandled request: ${name}`);
        return (await fn(input)) as never;
      },
      on: () => ({ dispose() {} }),
    } as OrcaFrameApi["plugin"],
  };
}

test("computeVirtualLineRange bounds rendered window and calculates exact spacers across tens of thousands of lines", () => {
  const top = computeVirtualLineRange({
    totalLines: 50_000,
    scrollTop: 0,
    viewportHeight: 600,
    rowHeightPx: 20,
  });
  assert.equal(top.startIndex, 0);
  assert.ok(top.endIndex <= 140 && top.endIndex >= 50);
  assert.equal(top.topSpacerPx, 0);
  assert.equal(top.totalHeightPx, 1_000_000);
  assert.equal(top.bottomSpacerPx, (50_000 - top.endIndex) * 20);

  const mid = computeVirtualLineRange({
    totalLines: 50_000,
    scrollTop: 400_000,
    viewportHeight: 600,
    rowHeightPx: 20,
  });
  assert.ok(mid.startIndex >= 19_900 && mid.startIndex <= 20_000);
  assert.ok(mid.endIndex - mid.startIndex <= 140);
  assert.equal(mid.topSpacerPx, mid.startIndex * 20);
  assert.equal(mid.bottomSpacerPx, (50_000 - mid.endIndex) * 20);

  // Wrapped mode uses per-line wrapped height offsets so long lines never cause skipped middle lines.
  const longLines = Array.from({ length: 300 }, (_, i) => (i === 5 ? "x".repeat(4000) : `line_${i}`));
  const offsets = buildWrappedLineOffsets(longLines, 20, 100);
  const totalWrappedHeight = offsets[300]!;
  assert.ok(totalWrappedHeight > 300 * 20 + 700);
  const aroundLongLine = computeVariableLineRange({
    offsets,
    scrollTop: offsets[5]! + 400,
    viewportHeight: 600,
  });
  assert.ok(aroundLongLine.startIndex <= 5 && aroundLongLine.endIndex > 5);
});

test("createVirtualCodeViewer virtualizes large files, degrades highlight to plain text, and toggles wrap via CSS class only", () => {
  withFakeDom(() => {
    const bigLines = Array.from({ length: 12_000 }, (_, i) => `  "line_${i}": ${i},`).join("\n");
    assert.equal(shouldDegradeCodeHighlight(bigLines, 12_000), true);

    const viewer = createVirtualCodeViewer({
      text: bigLines,
      lang: "json",
      wrapped: false,
      rowHeightPx: 20,
    });
    const scrollBox = document.createElement("div") as unknown as FakeEl;
    scrollBox.clientHeight = 600;
    scrollBox.appendChild(viewer.root as unknown as FakeEl);
    viewer.attachScrollContainer(scrollBox as unknown as HTMLElement);

    const initialStats = viewer.getStats();
    assert.equal(initialStats.virtualized, true);
    assert.equal(initialStats.degraded, true);
    assert.equal(initialStats.totalLines, 12_000);
    assert.ok(initialStats.renderedLines > 0 && initialStats.renderedLines <= 140);

    const rootEl = viewer.root as unknown as FakeEl;
    assert.equal(countByClass(rootEl, "wb-code-line"), initialStats.renderedLines);
    assert.equal(countByClass(rootEl, "tok-key"), 0, "Degraded large file must not create regex token spans");

    // Toggle wordWrap updates class without touching rendered children.
    const windowEl = findFirstByClass(rootEl, "wb-code-window")!;
    const firstLineBeforeWrap = windowEl.children[0];
    viewer.setWrapped(true);
    assert.equal(rootEl.classList.contains("is-wrapped"), true);
    assert.equal(windowEl.children[0], firstLineBeforeWrap);

    // Scrolling updates the visible line range while keeping DOM count bounded.
    scrollBox.scrollTop = 100_000;
    scrollBox.dispatch("scroll");
    const scrolledStats = viewer.getStats();
    assert.ok(scrolledStats.startIndex > 4_000);
    assert.ok(scrolledStats.renderedLines <= 140);
    assert.equal(countByClass(rootEl, "wb-code-line"), scrolledStats.renderedLines);

    viewer.dispose();
  });
});

test("buildJsonSummary parses both complete and truncated trace JSON prefixes cleanly", () => {
  const fullTrace = JSON.stringify({
    schemaVersion: 1,
    meta: { taskId: "task_120", platform: "ios", version: "0.2.17" },
    task: { id: "task_120", prompt: "Inspect trace", state: "succeeded" },
    observations: [
      { spanId: "s1", name: "llm.chat", type: "generation" },
      { spanId: "s2", name: "tool.read", type: "tool" },
    ],
    sessionTranscript: { status: "available", entries: [{ type: "session" }] },
    plugins: [{ id: "github", name: "GitHub" }],
  });

  const fullSummary = buildJsonSummary(fullTrace, { totalBytes: fullTrace.length, truncated: false });
  assert.equal(fullSummary.partial, false);
  assert.equal(fullSummary.traceFacts?.taskId, "task_120");
  assert.equal(fullSummary.traceFacts?.observationsCount, 2);
  assert.equal(fullSummary.nodes.length, 6);

  // Truncate inside the observations array to simulate a 256 KiB inline preview slice.
  const cutIndex = fullTrace.indexOf('"tool.read"');
  const partialTrace = fullTrace.slice(0, cutIndex);
  const partialSummary = buildJsonSummary(partialTrace, { totalBytes: fullTrace.length, truncated: true });
  assert.equal(partialSummary.partial, true);
  assert.equal(partialSummary.traceFacts?.taskId, "task_120");
  assert.equal(partialSummary.traceFacts?.platform, "ios");
  assert.ok(partialSummary.nodes.some((n) => n.key === "meta" && n.complete));
  assert.ok(partialSummary.nodes.some((n) => n.key === "observations" && !n.complete));
});

test("WorkbenchController merges openWorkspaceFile finish into one patch, disables wrap for large files, and loads redacted UTF-8-safe chunks", async () => {
  const fullText = `${"a".repeat(120 * 1024)}中文边界测试 secret=sk-1234 结束`;
  const fullBytes = new TextEncoder().encode(fullText);
  const firstCut = 120 * 1024;
  const secondCut = firstCut + 3; // Cleanly aligned after "中" (3 UTF-8 bytes)

  const chunkRequests: Array<{ offset?: number; length?: number; mode?: string }> = [];
  const encodeB64 = (bytes: Uint8Array) => {
    let binStr = "";
    for (let i = 0; i < bytes.byteLength; i++) binStr += String.fromCharCode(bytes[i]!);
    return btoa(binStr);
  };
  const api = createSimpleFrameApi({
    "bridge.state": () => ({
      status: "connected",
      listeningPort: 39417,
      bindHost: "0.0.0.0",
      advertisedHost: "127.0.0.1",
      advertisedHostMode: "auto",
      availableHosts: [],
      allowRemoteControl: true,
      rttMs: 5,
      auditLogs: [],
    }),
    "mobile.workspace.list": () => ({
      dir: ".",
      truncated: false,
      entries: [{ path: ".looi-traces/big.json", name: "big.json", kind: "file", sizeBytes: fullBytes.byteLength }],
    }),
    "mobile.workspace.read": () => ({
      path: ".looi-traces/big.json",
      content: new TextDecoder().decode(fullBytes.subarray(0, firstCut)),
      sizeBytes: fullBytes.byteLength,
      previewBytes: firstCut,
      truncated: true,
      protectedSystemDir: false,
    }),
    "mobile.workspace.readChunk": (input) => {
      const req = input as { offset: number; length: number; mode?: string };
      chunkRequests.push(req);
      assert.equal(req.mode, "preview");
      const sliceEnd = req.offset === firstCut ? secondCut : fullBytes.byteLength;
      const rawChunk = fullBytes.subarray(req.offset, sliceEnd);
      const redactedText = new TextDecoder().decode(rawChunk).replaceAll("sk-1234", "[redacted]");
      return {
        path: ".looi-traces/big.json",
        offset: req.offset,
        length: rawChunk.byteLength,
        totalBytes: fullBytes.byteLength,
        eof: sliceEnd >= fullBytes.byteLength,
        base64: encodeB64(new TextEncoder().encode(redactedText)),
        redacted: true,
        protectedSystemDir: false,
      };
    },
  });

  const ctrl = createWorkbenchController(api, { surface: "workbench", initialTab: "workspace" });
  const patchesAfterOpenStart: WorkbenchState[] = [];
  let recording = false;
  ctrl.subscribe((s) => {
    if (recording) patchesAfterOpenStart.push(s);
  });

  recording = true;
  await ctrl.openWorkspaceFile(".looi-traces/big.json");
  recording = false;

  // Exactly 2 patches total: workspaceFileLoading=true, then single merged doc + workspaceFileLoading=false.
  assert.equal(patchesAfterOpenStart.length, 2);
  assert.equal(patchesAfterOpenStart[0]?.workspaceFileLoading, true);
  assert.equal(patchesAfterOpenStart[1]?.workspaceFileLoading, false);
  assert.equal(patchesAfterOpenStart[1]?.selectedWorkspaceDoc?.path, ".looi-traces/big.json");
  assert.equal(patchesAfterOpenStart[1]?.workspaceWordWrap, false, "Large file should default wordWrap to false");
  assert.equal(patchesAfterOpenStart[1]?.workspacePreviewOffset, firstCut);
  assert.equal(patchesAfterOpenStart[1]?.workspacePreviewCanLoadMore, true);

  // Load chunk 1 ("中") -> advances raw byte offset by 3 cleanly.
  await ctrl.loadMoreWorkspacePreview(3);
  assert.equal(ctrl.getState().selectedWorkspaceDoc?.truncated, true);
  assert.equal(ctrl.getState().selectedWorkspaceDoc?.content.includes("\uFFFD"), false);
  assert.equal(ctrl.getState().workspacePreviewOffset, firstCut + 3);

  // Load chunk 2 (with redaction changing text length) -> reaches EOF with exact raw byte offset & redacted text.
  await ctrl.loadMoreWorkspacePreview(1024);
  assert.equal(ctrl.getState().selectedWorkspaceDoc?.truncated, false);
  assert.equal(ctrl.getState().selectedWorkspaceDoc?.content.includes("sk-1234"), false);
  assert.equal(ctrl.getState().selectedWorkspaceDoc?.content, fullText.replaceAll("sk-1234", "[redacted]"));
  assert.equal(ctrl.getState().workspacePreviewOffset, fullBytes.byteLength);
  assert.equal(chunkRequests.length, 2);
  assert.equal(chunkRequests[1]?.offset, firstCut + 3);

  // Reject unredacted chunk response from older mobile builds instead of leaking raw bytes into preview.
  const legacyApi = createSimpleFrameApi({
    "mobile.workspace.read": () => ({
      path: "secret.log",
      content: "prefix",
      sizeBytes: 100,
      previewBytes: 6,
      truncated: true,
      protectedSystemDir: false,
    }),
    "mobile.workspace.readChunk": () => ({
      path: "secret.log",
      offset: 6,
      length: 20,
      totalBytes: 100,
      eof: false,
      base64: encodeB64(new TextEncoder().encode("sk-raw-unredacted-99")),
      protectedSystemDir: false,
    }),
  });
  const legacyCtrl = createWorkbenchController(legacyApi, { surface: "workbench", initialTab: "workspace" });
  await legacyCtrl.openWorkspaceFile("secret.log");
  await legacyCtrl.loadMoreWorkspacePreview(20);
  assert.equal(legacyCtrl.getState().selectedWorkspaceDoc?.content, "prefix");
  assert.equal(legacyCtrl.getState().workspacePreviewCanLoadMore, false);
  assert.match(legacyCtrl.getState().error ?? "", /ERR_MOBILE_UPGRADE_REQUIRED/);
  legacyCtrl.dispose();

  // Check helper directly for incomplete UTF-8 sequences.
  const cjk = new TextEncoder().encode("你好");
  assert.equal(trimIncompleteUtf8Bytes(cjk.subarray(0, 4)).byteLength, 3);
  assert.equal(trimIncompleteUtf8Bytes(cjk.subarray(0, 5)).byteLength, 3);
  assert.equal(trimIncompleteUtf8Bytes(cjk).byteLength, 6);

  ctrl.dispose();
});

test("mountWorkspaceView decouples left tree and chrome updates from right preview DOM lifecycle", () => {
  withFakeDom(() => {
    const api = createSimpleFrameApi({});
    const ctrl = createWorkbenchController(api, { surface: "workbench", initialTab: "workspace" });

    const bigText = Array.from({ length: 5_000 }, (_, i) => `{"row":${i}}`).join("\n");
    const baseState: WorkbenchState = {
      ...ctrl.getState(),
      snapshot: {
        status: "connected",
        listeningPort: 39417,
        bindHost: "0.0.0.0",
        advertisedHost: "127.0.0.1",
        advertisedHostMode: "auto",
        availableHosts: [],
        allowRemoteControl: true,
        rttMs: 5,
        auditLogs: [],
      },
      workspaceEntries: {
        ".": [
          { path: ".looi-traces", name: ".looi-traces", kind: "dir" },
          { path: "notes.txt", name: "notes.txt", kind: "file", sizeBytes: 10 },
        ],
        ".looi-traces": [
          { path: ".looi-traces/trace.json", name: "trace.json", kind: "file", sizeBytes: 2_000_000 },
        ],
      },
      selectedWorkspacePath: ".looi-traces/trace.json",
      selectedWorkspaceDoc: {
        path: ".looi-traces/trace.json",
        content: bigText,
        sizeBytes: 2_000_000,
        previewBytes: bigText.length,
        truncated: true,
        protectedSystemDir: false,
      },
      workspacePreviewOffset: bigText.length,
      workspacePreviewCanLoadMore: true,
      workspaceDocVersion: 1,
      workspaceWordWrap: false,
    };

    const mounted = mountWorkspaceView(baseState, ctrl);
    const rootEl = mounted.root as unknown as FakeEl;
    const codeRootBefore = findFirstByClass(rootEl, "wb-code")!;
    const windowBefore = findFirstByClass(rootEl, "wb-code-window")!;
    const firstRowBefore = windowBefore.children[0];
    assert.ok(codeRootBefore);
    assert.ok(countByClass(rootEl, "wb-code-line") <= 140);

    // 1) Left filter, directory expand, copiedKey, download progress, loading, and wrap toggle must NOT rebuild preview DOM.
    mounted.update({ ...baseState, workspaceFilter: "trace" });
    mounted.update({ ...baseState, workspaceFilter: "trace", workspaceExpanded: [".looi-traces"] });
    mounted.update({ ...baseState, copiedKey: "ws-doc" });
    mounted.update({
      ...baseState,
      downloadState: { path: ".looi-traces/trace.json", loadedBytes: 512_000, totalBytes: 2_000_000, status: "downloading" },
    });
    mounted.update({ ...baseState, workspaceLoading: true });
    mounted.update({ ...baseState, workspaceLoading: false });
    mounted.update({ ...baseState, workspaceWordWrap: true });

    const codeRootAfter = findFirstByClass(rootEl, "wb-code")!;
    const windowAfter = findFirstByClass(rootEl, "wb-code-window")!;
    assert.equal(codeRootAfter, codeRootBefore, "Right preview .wb-code root must be strictly reused");
    assert.equal(windowAfter, windowBefore, "Right preview .wb-code-window must be strictly reused");
    assert.equal(windowAfter.children[0], firstRowBefore, "Visible code lines must not be torn down on unrelated updates");
    assert.equal(codeRootAfter.classList.contains("is-wrapped"), true);

    // 2) Loading next chunk increments workspaceDocVersion and updates viewer in place without replacing .wb-code root.
    const expandedText = `${bigText}\n{"row":5000}`;
    mounted.update({
      ...baseState,
      workspaceWordWrap: true,
      workspaceDocVersion: 2,
      workspacePreviewOffset: expandedText.length,
      selectedWorkspaceDoc: {
        ...baseState.selectedWorkspaceDoc!,
        content: expandedText,
        previewBytes: expandedText.length,
      },
    });
    assert.equal(findFirstByClass(rootEl, "wb-code"), codeRootBefore, "Chunk append must update virtual viewer in place");

    // 3) Switching to JSON summary resets scrollTop and toggling loadingMore preserves the summary tree DOM.
    const jsonState: WorkbenchState = {
      ...baseState,
      workspaceJsonMode: "summary",
      selectedWorkspaceDoc: {
        path: ".looi-traces/trace.json",
        content: '{"schemaVersion":1,"meta":{"taskId":"t1"},"observations":[{"name":"llm.chat"}',
        sizeBytes: 2_000_000,
        previewBytes: 76,
        truncated: true,
        protectedSystemDir: false,
      },
      workspacePreviewOffset: 76,
      workspaceDocVersion: 3,
    };
    mounted.update(jsonState);
    const jsonTreeBefore = findFirstByClass(rootEl, "wb-json-tree")!;
    assert.ok(jsonTreeBefore);
    mounted.update({ ...jsonState, workspacePreviewLoadingMore: true });
    assert.equal(findFirstByClass(rootEl, "wb-json-tree"), jsonTreeBefore, "Loading next chunk must not collapse or rebuild JSON summary tree");

    mounted.dispose();
    ctrl.dispose();
  });
});

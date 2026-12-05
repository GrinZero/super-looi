import type { MobileMemoryEntry } from "../generated/protocol.js";
import { el, formatBytes, renderSafeMarkdown } from "./dom.ts";
import { createIcon } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBreadcrumbs, makeBtn, makeCopyBtn, makeEmptyCenter, makeIconBtn } from "./ui-helpers.ts";

function renderMemoryTreeNodes(
  dir: string,
  depth: number,
  state: WorkbenchState,
  ctrl: WorkbenchController,
): HTMLElement[] {
  const entries: readonly MobileMemoryEntry[] = state.memoryEntries[dir] ?? [];
  const nodes: HTMLElement[] = [];

  for (const entry of entries) {
    const isDir = entry.kind === "dir";
    const isExpanded = state.memoryExpanded.includes(entry.path);
    const isSelected = state.selectedMemoryPath === entry.path;

    const iconNode = isDir
      ? createIcon(isExpanded ? "folder-open" : "folder", 14)
      : createIcon("file-text", 14);
    const chevron = isDir
      ? el("span", { class: `wb-tree-chevron${isExpanded ? " is-open" : ""}` }, createIcon("chevron", 12))
      : el("span", { style: "width:12px;flex-shrink:0;" });

    const btn = el(
      "button",
      {
        type: "button",
        class: `wb-tree-row${isSelected ? " is-selected" : ""}`,
        style: `padding-left:${10 + depth * 14}px;`,
        title: entry.path,
      },
      el(
        "span",
        { class: "wb-row", style: "gap:6px;min-width:0;" },
        chevron,
        iconNode,
        el("span", { class: "wb-truncate" }, entry.name),
      ),
      entry.path === "memory.md"
        ? el("span", { class: "wb-pill wb-pill-accent", style: "height:17px;font-size:10px;" }, "索引")
        : entry.sizeBytes !== undefined
          ? el("span", { class: "wb-muted wb-num", style: "font-size:11px;flex-shrink:0;" }, formatBytes(entry.sizeBytes))
          : null,
    );

    btn.addEventListener("click", () => {
      if (isDir) void ctrl.toggleMemoryDir(entry.path);
      else void ctrl.openMemoryFile(entry.path);
    });
    nodes.push(btn);

    if (isDir && isExpanded) {
      nodes.push(...renderMemoryTreeNodes(entry.path, depth + 1, state, ctrl));
    }
  }

  return nodes;
}

function renderMemoryReader(state: WorkbenchState, ctrl: WorkbenchController, isSidebar: boolean): HTMLElement {
  const doc = state.selectedMemoryDoc;
  const backBtn = isSidebar
    ? makeBtn({ label: "返回目录", icon: "arrow-left", variant: "ghost", size: "sm", onClick: () => ctrl.closeSidebarDetail() })
    : null;

  if (!doc) {
    const empty = makeEmptyCenter({
      icon: "memory",
      title: "选择记忆文档阅读",
      description: "支持只读浏览 /home/agent/memory/ 下的 Markdown 索引与分类记忆文件（单文件支持至 4 MiB）。",
    });
    if (!isSidebar) return el("section", { class: "wb-pane-right" }, empty);
    return el("div", { class: "sb-drill-wrap" }, el("div", { class: "sb-drill-head" }, backBtn), empty);
  }

  const head = el(
    "div",
    { class: isSidebar ? "sb-drill-head" : "wb-pane-header" },
    el(
      "div",
      { class: "wb-row", style: "gap:8px;min-width:0;flex:1;" },
      backBtn,
      makeBreadcrumbs("memory", doc.path),
      doc.truncated ? el("span", { class: "wb-pill wb-pill-warning" }, "已截断至 4 MiB") : null,
    ),
    el(
      "div",
      { class: "wb-row", style: "gap:6px;flex-shrink:0;" },
      isSidebar ? null : el("span", { class: "wb-muted wb-num", style: "font-size:11.5px;" }, `${formatBytes(doc.sizeBytes)} · ${new Date(doc.updatedAtMs).toLocaleDateString()}`),
      makeCopyBtn({ copyKey: "memory-doc", text: doc.content, label: isSidebar ? "" : "复制", iconOnly: isSidebar, state, ctrl }),
      makeIconBtn({ icon: "download", label: "导出 Markdown", size: "sm", onClick: () => void ctrl.downloadSelectedMemoryFile() }),
    ),
  );

  const md = el("article", { class: "wb-prose" });
  md.appendChild(renderSafeMarkdown(doc.content || "（空文件）"));

  const body = el(
    "div",
    { class: isSidebar ? "sb-drill-body" : "wb-pane-body", "data-scroll-key": "memory-doc" },
    el("div", { class: "wb-prose-wrap" }, md),
  );

  return el(isSidebar ? "div" : "section", { class: isSidebar ? "sb-drill-wrap" : "wb-pane-right" }, head, body);
}

export function renderMemoryView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const isSidebar = state.surface === "sidebar";
  if (state.snapshot?.status !== "connected") {
    return makeEmptyCenter({
      icon: "memory",
      title: "手机尚未连接",
      description: "连接配对手机后，可检索与阅读非语音前台任务积累的个人记忆文档。",
      action: makeBtn({ label: "前往总览配对", icon: "qrcode", variant: "primary", onClick: () => ctrl.setTab("overview") }),
    });
  }

  if (isSidebar && state.sidebarDetailOpen && state.selectedMemoryPath) {
    return renderMemoryReader(state, ctrl, true);
  }

  const searchInput = el("input", {
    type: "search",
    class: "wb-input",
    placeholder: "搜索个人记忆关键字 (按 / 聚焦)...",
    value: state.memorySearchQuery,
    "aria-label": "搜索个人记忆",
    "data-preserve-focus": "memory-search",
  });
  let composing = false;
  searchInput.addEventListener("compositionstart", () => { composing = true; });
  searchInput.addEventListener("compositionend", () => {
    composing = false;
    ctrl.setMemorySearchQuery(searchInput.value);
  });
  searchInput.addEventListener("input", () => {
    if (!composing) ctrl.setMemorySearchQuery(searchInput.value);
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.isComposing) void ctrl.searchMemory(searchInput.value);
  });

  const searchWrap = el(
    "div",
    { class: "wb-search-wrap" },
    el("span", { class: "wb-search-icon" }, createIcon("search", 13)),
    searchInput,
    state.memorySearchQuery
      ? el("span", { class: "wb-input-clear" }, makeIconBtn({ icon: "x", label: "清空搜索", size: "sm", onClick: () => ctrl.setMemorySearchQuery("") }))
      : null,
  );

  const toolbar = el(
    "div",
    { class: "wb-pane-toolbar" },
    el(
      "div",
      { class: "wb-row", style: "gap:6px;" },
      searchWrap,
      makeBtn({ label: "搜索", variant: "subtle", size: "sm", disabled: state.memoryLoading, onClick: () => void ctrl.searchMemory(searchInput.value) }),
      makeIconBtn({ icon: "refresh", label: "刷新目录", size: "sm", disabled: state.memoryLoading, onClick: () => void ctrl.loadMemoryDir(".") }),
    ),
  );

  const treeBody = el("div", { class: "wb-pane-body", "data-scroll-key": "memory-tree" });
  if (state.memorySearchHits !== null) {
    treeBody.appendChild(
      el(
        "div",
        { class: "wb-row-between", style: "padding:8px 12px;border-bottom:1px solid var(--wb-border);" },
        el("span", { class: "wb-muted wb-num", style: "font-size:11.5px;" }, `搜索命中 ${state.memorySearchHits.length} 条`),
        makeBtn({ label: "返回目录", variant: "ghost", size: "sm", onClick: () => ctrl.setMemorySearchQuery("") }),
      ),
    );
    if (state.memorySearchHits.length === 0) {
      treeBody.appendChild(makeEmptyCenter({ icon: "search", title: "未命中记忆条目", description: "尝试换一个关键词，或返回文件目录直接浏览。" }));
    } else {
      for (const hit of state.memorySearchHits) {
        const hitBtn = el(
          "button",
          { type: "button", class: `wb-task-row${state.selectedMemoryPath === hit.path ? " is-selected" : ""}` },
          el("span", { class: "wb-mono wb-muted", style: "font-size:11px;" }, `${hit.path}:${hit.line}`),
          el("span", { class: "wb-task-title" }, hit.snippet),
        );
        hitBtn.addEventListener("click", () => void ctrl.openMemoryFile(hit.path));
        treeBody.appendChild(hitBtn);
      }
    }
  } else {
    const nodes = renderMemoryTreeNodes(".", 0, state, ctrl);
    if (nodes.length === 0) {
      treeBody.appendChild(
        makeEmptyCenter({
          icon: "memory",
          title: state.memoryLoading ? "正在加载记忆目录..." : "暂无个人记忆文件",
          description: "非语音前台任务产生长期记忆后将保存在 /home/agent/memory/，总索引 memory.md 受只读保护。",
        }),
      );
    } else {
      for (const node of nodes) treeBody.appendChild(node);
    }
  }

  const footer = el(
    "div",
    { class: "wb-pane-foot" },
    el("span", { class: "wb-truncate" }, "当前仅作用于非语音前台任务 · 只读"),
    el("span", { class: "wb-muted wb-num" }, "≤ 4 MiB"),
  );

  if (isSidebar) {
    return el("div", { class: "sb-drill-wrap" }, toolbar, treeBody, footer);
  }

  const leftPane = el("aside", { class: "wb-pane-left", style: "--wb-split-left:295px;" }, toolbar, treeBody, footer);
  const rightPane = renderMemoryReader(state, ctrl, false);
  return el("div", { class: "wb-split-flush", style: "--wb-split-left:295px;" }, leftPane, rightPane);
}

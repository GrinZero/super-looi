import type { MobileMemoryEntry } from "../generated/protocol.js";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { el, formatBytes, renderSafeMarkdown } from "./dom.ts";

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

    const btn = el(
      "button",
      {
        type: "button",
        class: `wb-tree-node${isSelected ? " is-selected" : ""}`,
        style: `padding-left:${8 + depth * 14}px`,
      },
      el(
        "span",
        { class: "wb-row", style: "gap:6px;" },
        el("span", { class: "wb-mono" }, isDir ? (isExpanded ? "▾" : "▸") : "•"),
        el("span", null, entry.name),
      ),
      entry.path === "memory.md" ? el("span", { class: "wb-badge wb-badge-accent" }, "索引") : null,
    );

    btn.addEventListener("click", () => {
      if (isDir) {
        void ctrl.toggleMemoryDir(entry.path);
      } else {
        void ctrl.openMemoryFile(entry.path);
      }
    });
    nodes.push(btn);

    if (isDir && isExpanded) {
      nodes.push(...renderMemoryTreeNodes(entry.path, depth + 1, state, ctrl));
    }
  }

  return nodes;
}

export function renderMemoryView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  if (state.snapshot?.status !== "connected") {
    return el(
      "div",
      { class: "wb-empty" },
      el("h3", null, "手机未连接"),
      el("p", null, "连接配对手机后，可在此宽屏浏览器中检索与阅读 /home/agent/memory/ 个人记忆（只读）。"),
    );
  }

  const banner = el(
    "div",
    { class: "wb-callout wb-callout-accent" },
    el("div", { class: "wb-callout-title" }, "Memory 适用范围说明"),
    el("div", { class: "wb-callout-body" }, "当前个人记忆仅作用于非语音前台任务；P0 为只读浏览与关键字搜索，总索引 memory.md 禁止删除。"),
  );

  const searchInput = el("input", {
    type: "search",
    class: "wb-input",
    placeholder: "搜索 memory.md 与分类记忆文件内容...",
    value: state.memorySearchQuery,
    "aria-label": "搜索个人记忆",
    "data-preserve-focus": "memory-search",
  });
  searchInput.addEventListener("input", () => ctrl.setMemorySearchQuery(searchInput.value));
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") void ctrl.searchMemory(searchInput.value);
  });

  const searchBtn = el("button", { type: "button", class: "wb-btn wb-btn-primary", disabled: state.memoryLoading }, "搜索");
  searchBtn.addEventListener("click", () => void ctrl.searchMemory(searchInput.value));

  const refreshBtn = el("button", { type: "button", class: "wb-btn", disabled: state.memoryLoading }, "刷新目录");
  refreshBtn.addEventListener("click", () => void ctrl.loadMemoryDir("."));

  const searchBar = el("div", { class: "wb-row" }, searchInput, searchBtn, refreshBtn);

  const leftPane = el(
    "aside",
    { class: "wb-card wb-pane-scroll", "data-scroll-key": "memory-tree" },
    el("div", { class: "wb-card-head" }, el("h2", { class: "wb-card-title" }, "记忆索引与目录")),
  );

  if (state.memorySearchHits) {
    const hitsBox = el("div", { class: "wb-list" });
    leftPane.appendChild(el("div", { class: "wb-muted", style: "font-size:12px;" }, `搜索命中 (${state.memorySearchHits.length})`));
    if (state.memorySearchHits.length === 0) {
      hitsBox.appendChild(el("p", { class: "wb-muted" }, "未命中任何记忆条目"));
    } else {
      for (const hit of state.memorySearchHits.slice(0, 25)) {
        const hitBtn = el(
          "button",
          {
            type: "button",
            class: `wb-list-item${state.selectedMemoryPath === hit.path ? " is-selected" : ""}`,
          },
          el("span", { class: "wb-mono", style: "font-size:11px;" }, `${hit.path}:${hit.line}`),
          el("span", null, hit.snippet),
        );
        hitBtn.addEventListener("click", () => void ctrl.openMemoryFile(hit.path));
        hitsBox.appendChild(hitBtn);
      }
    }
    leftPane.appendChild(hitsBox);
  }

  const treeBox = el("div", { class: "wb-stack", style: "gap:2px;" }, ...renderMemoryTreeNodes(".", 0, state, ctrl));
  if (treeBox.childElementCount === 0) {
    treeBox.appendChild(el("p", { class: "wb-muted" }, state.memoryLoading ? "正在加载目录..." : "暂无记忆文件"));
  }
  leftPane.appendChild(treeBox);

  const rightPane = el("section", { class: "wb-card wb-pane-scroll", "data-scroll-key": "memory-doc" });
  const doc = state.selectedMemoryDoc;
  if (!doc) {
    rightPane.appendChild(
      el("div", { class: "wb-empty" }, el("h3", null, "选择左侧记忆文档"), el("p", null, "右侧将安全渲染 Markdown 正文内容。")),
    );
  } else {
    rightPane.appendChild(
      el(
        "div",
        { class: "wb-card-head" },
        el(
          "div",
          null,
          el("h2", { class: "wb-card-title wb-mono" }, doc.path),
          el(
            "p",
            { class: "wb-card-desc" },
            `${formatBytes(doc.sizeBytes)} · 更新于 ${new Date(doc.updatedAtMs).toLocaleString()}`,
          ),
        ),
        doc.truncated ? el("span", { class: "wb-badge wb-badge-warning" }, "正文已截断预览") : null,
      ),
    );
    const mdContainer = el("div", { class: "wb-md" });
    mdContainer.appendChild(renderSafeMarkdown(doc.content || "（空文件）"));
    rightPane.appendChild(mdContainer);
  }

  return el("div", { class: "wb-stack", style: "flex:1;min-height:0;" }, banner, searchBar, el("div", { class: "wb-split" }, leftPane, rightPane));
}

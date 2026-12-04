import type { MobileWorkspaceEntry } from "../generated/protocol.js";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { el, formatBytes, renderSafeMarkdown } from "./dom.ts";

function isSchedulesPath(path: string, entry?: MobileWorkspaceEntry): boolean {
  return Boolean(entry?.protectedSystemDir || path === "schedules" || path.startsWith("schedules/"));
}

function renderWorkspaceTreeNodes(
  dir: string,
  depth: number,
  state: WorkbenchState,
  ctrl: WorkbenchController,
): HTMLElement[] {
  const entries: readonly MobileWorkspaceEntry[] = state.workspaceEntries[dir] ?? [];
  const nodes: HTMLElement[] = [];

  for (const entry of entries) {
    const isDir = entry.kind === "dir";
    const isExpanded = state.workspaceExpanded.includes(entry.path);
    const isSelected = state.selectedWorkspacePath === entry.path;
    const isProtected = isSchedulesPath(entry.path, entry);

    const btn = el(
      "button",
      {
        type: "button",
        class: `wb-tree-node${isSelected ? " is-selected" : ""}`,
        style: `padding-left:${8 + depth * 14}px`,
      },
      el(
        "span",
        { class: "wb-row", style: "gap:6px;min-width:0;" },
        el("span", { class: "wb-mono" }, isDir ? (isExpanded ? "▾" : "▸") : "•"),
        el("span", { style: "overflow:hidden;text-overflow:ellipsis;" }, entry.name),
      ),
      isProtected
        ? el("span", { class: "wb-badge wb-badge-warning" }, "系统托管自动化目录 · 受保护")
        : entry.sizeBytes !== undefined
          ? el("span", { class: "wb-muted", style: "font-size:11px;" }, formatBytes(entry.sizeBytes))
          : null,
    );

    btn.addEventListener("click", () => {
      if (isDir) {
        void ctrl.toggleWorkspaceDir(entry.path);
      } else {
        void ctrl.openWorkspaceFile(entry.path);
      }
    });
    nodes.push(btn);

    if (isDir && isExpanded) {
      nodes.push(...renderWorkspaceTreeNodes(entry.path, depth + 1, state, ctrl));
    }
  }

  return nodes;
}

function renderCodeLines(text: string): HTMLElement {
  const viewer = el("div", { class: "wb-code-viewer" });
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    viewer.appendChild(
      el(
        "div",
        { class: "wb-code-line" },
        el("span", { class: "wb-code-num" }, String(i + 1)),
        el("span", { class: "wb-code-text" }, lines[i] ?? ""),
      ),
    );
  }
  return viewer;
}

export function renderWorkspaceView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  if (state.snapshot?.status !== "connected") {
    return el(
      "div",
      { class: "wb-empty" },
      el("h3", null, "手机未连接"),
      el("p", null, "连接配对手机后，可在此只读浏览沙盒 /workspace 文件树并宽屏预览文件内容（单文件上限 256 KiB）。"),
    );
  }

  const refreshBtn = el("button", { type: "button", class: "wb-btn wb-btn-sm", disabled: state.workspaceLoading }, "刷新根目录");
  refreshBtn.addEventListener("click", () => void ctrl.loadWorkspaceDir("."));

  const banner = el(
    "div",
    { class: "wb-callout wb-callout-warning" },
    el(
      "div",
      { class: "wb-row-between" },
      el("div", { class: "wb-callout-title" }, "/workspace 沙盒目录（只读 · 单文件预览上限 256 KiB）"),
      refreshBtn,
    ),
    el("div", { class: "wb-callout-body" }, "其中 /workspace/schedules/ 为系统托管自动化目录（受保护），仅供只读核查，禁止擅自修改或删除。"),
  );

  const leftPane = el(
    "aside",
    { class: "wb-card wb-pane-scroll", "data-scroll-key": "ws-tree" },
    el("div", { class: "wb-card-head" }, el("h2", { class: "wb-card-title" }, "/workspace 文件树")),
  );
  const treeNodes = renderWorkspaceTreeNodes(".", 0, state, ctrl);
  if (treeNodes.length === 0) {
    leftPane.appendChild(el("p", { class: "wb-muted" }, state.workspaceLoading ? "正在读取文件树..." : "工作区为空"));
  } else {
    leftPane.appendChild(el("div", { class: "wb-stack", style: "gap:2px;" }, ...treeNodes));
  }

  const rightPane = el("section", { class: "wb-card wb-pane-scroll", "data-scroll-key": "ws-preview" });
  const doc = state.selectedWorkspaceDoc;
  if (!doc) {
    rightPane.appendChild(
      el("div", { class: "wb-empty" }, el("h3", null, "选择左侧文件进行宽屏预览"), el("p", null, "支持文本/代码行号浏览及 Markdown 渲染，单文件上限 256 KiB。")),
    );
  } else {
    const badges = el("div", { class: "wb-row" });
    if (doc.protectedSystemDir) {
      badges.appendChild(el("span", { class: "wb-badge wb-badge-warning" }, doc.protectionLabel ?? "系统托管自动化目录 · 受保护"));
    }
    if (doc.truncated) {
      badges.appendChild(el("span", { class: "wb-badge wb-badge-accent" }, "超过 256 KiB 限制 · 已截断预览"));
    }

    rightPane.appendChild(
      el(
        "div",
        { class: "wb-card-head" },
        el(
          "div",
          null,
          el("h2", { class: "wb-card-title wb-mono" }, doc.path),
          el("p", { class: "wb-card-desc" }, `文件大小：${formatBytes(doc.sizeBytes)}`),
        ),
        badges.childElementCount > 0 ? badges : null,
      ),
    );

    if (doc.path.endsWith(".md")) {
      const md = el("div", { class: "wb-md" });
      md.appendChild(renderSafeMarkdown(doc.content || "（空文件）"));
      rightPane.appendChild(md);
    } else {
      rightPane.appendChild(renderCodeLines(doc.content));
    }
  }

  return el("div", { class: "wb-stack", style: "flex:1;min-height:0;" }, banner, el("div", { class: "wb-split" }, leftPane, rightPane));
}

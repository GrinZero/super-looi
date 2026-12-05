import type { MobileWorkspaceEntry } from "../generated/protocol.js";
import { el, formatBytes, renderSafeMarkdown } from "./dom.ts";
import { createIcon, type IconId } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import {
  makeBreadcrumbs,
  makeBtn,
  makeCopyBtn,
  makeDownloadBar,
  makeEmptyCenter,
  makeIconBtn,
  makeSegmented,
} from "./ui-helpers.ts";
import { classifyWorkspaceFile, inferFileLanguage, tokenizeCodeLine, type FileLanguage } from "./view-model.ts";

function entryIcon(kind: ReturnType<typeof classifyWorkspaceFile>["kind"], isExpanded: boolean): IconId {
  if (kind === "protected-dir") return "shield";
  if (kind === "dir") return isExpanded ? "folder-open" : "folder";
  if (kind === "archive") return "archive";
  if (kind === "markdown") return "file-text";
  if (kind === "code") return "file-code";
  return "file";
}

function renderWorkspaceTreeNodes(
  dir: string,
  depth: number,
  state: WorkbenchState,
  ctrl: WorkbenchController,
): HTMLElement[] {
  const entries: readonly MobileWorkspaceEntry[] = state.workspaceEntries[dir] ?? [];
  const filter = state.workspaceFilter.trim().toLowerCase();
  const nodes: HTMLElement[] = [];

  for (const entry of entries) {
    const info = classifyWorkspaceFile(entry);
    const isDir = entry.kind === "dir";
    if (!isDir && filter && !entry.name.toLowerCase().includes(filter) && !entry.path.toLowerCase().includes(filter)) {
      continue;
    }
    const isExpanded = state.workspaceExpanded.includes(entry.path);
    const isSelected = state.selectedWorkspacePath === entry.path;

    const chevron = isDir
      ? el("span", { class: `wb-tree-chevron${isExpanded ? " is-open" : ""}` }, createIcon("chevron", 12))
      : el("span", { style: "width:12px;flex-shrink:0;" });

    const rightTag = info.kind === "protected-dir"
      ? el("span", { class: "wb-pill wb-pill-warning", style: "height:17px;font-size:10px;" }, "受保护")
      : entry.sizeBytes !== undefined
        ? el("span", { class: "wb-muted wb-num", style: "font-size:11px;flex-shrink:0;" }, formatBytes(entry.sizeBytes))
        : null;

    const btn = el(
      "button",
      {
        type: "button",
        class: `wb-tree-row${isSelected ? " is-selected" : ""}`,
        style: `padding-left:${10 + depth * 14}px;${info.kind === "protected-dir" ? "color:var(--wb-amber-fg);" : ""}`,
        title: entry.path,
      },
      el("span", { class: "wb-row", style: "gap:6px;min-width:0;" }, chevron, createIcon(entryIcon(info.kind, isExpanded), 14), el("span", { class: "wb-truncate" }, entry.name)),
      rightTag,
    );

    btn.addEventListener("click", () => {
      if (isDir) void ctrl.toggleWorkspaceDir(entry.path);
      else void ctrl.openWorkspaceFile(entry.path);
    });
    nodes.push(btn);

    if (isDir && isExpanded) {
      nodes.push(...renderWorkspaceTreeNodes(entry.path, depth + 1, state, ctrl));
    }
  }

  return nodes;
}

function renderCodeLines(text: string, lang: FileLanguage, wrapped: boolean): HTMLElement {
  const viewer = el("div", { class: `wb-code${wrapped ? " is-wrapped" : ""}` });
  const lines = text.split("\n");
  const frag = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i++) {
    const lineEl = el("div", { class: "wb-code-line" }, el("span", { class: "wb-code-num" }, String(i + 1)));
    const textEl = el("span", { class: "wb-code-text" });
    const tokens = tokenizeCodeLine(lines[i] ?? "", lang);
    for (const tok of tokens) {
      if (tok.kind === "plain") textEl.appendChild(document.createTextNode(tok.text));
      else textEl.appendChild(el("span", { class: `tok-${tok.kind}` }, tok.text));
    }
    lineEl.appendChild(textEl);
    frag.appendChild(lineEl);
  }
  viewer.appendChild(frag);
  return viewer;
}

function renderBinaryOrLargeInspector(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const info = state.workspaceBinaryInfo!;
  const meta = state.selectedWorkspaceMeta;
  const cls = classifyWorkspaceFile({
    path: info.path,
    name: info.path.split("/").pop() ?? info.path,
    kind: "file",
    sizeBytes: info.sizeBytes ?? meta?.sizeBytes,
    protectedSystemDir: meta?.protectedSystemDir,
  });
  const isDownloading = state.downloadState?.path === info.path && state.downloadState.status === "downloading";

  return el(
    "div",
    { class: "wb-pane-body", style: "display:flex;" },
    el(
      "div",
      { class: "wb-binary-card" },
      el(
        "div",
        { class: "wb-row", style: "gap:12px;" },
        el("div", { class: "wb-empty-icon" }, createIcon(cls.kind === "archive" ? "archive" : "file", 20)),
        el(
          "div",
          { style: "min-width:0;flex:1;" },
          el("div", { class: "wb-mono wb-truncate", style: "font-size:13px;font-weight:600;" }, info.path),
          el("div", { class: "wb-muted wb-num", style: "font-size:12px;" }, `大小：${formatBytes(info.sizeBytes)}`),
        ),
      ),
      el(
        "p",
        { class: "wb-muted", style: "margin:0;font-size:12.5px;" },
        cls.exceedsDownloadLimit
          ? "该文件超过 64 MiB 单次在线下载上限（受桌面宿主保存接口限制），建议在手机端本地处理或打包分卷。"
          : "该文件为二进制或压缩归档格式，可直接通过端到端加密通道分片下载至本机 Mac。",
      ),
      makeDownloadBar(state.downloadState, info.path, ctrl),
      el(
        "div",
        { class: "wb-row" },
        makeBtn({
          label: isDownloading ? "正在传输..." : "分片下载到本地",
          icon: "download",
          variant: "primary",
          disabled: cls.exceedsDownloadLimit || isDownloading,
          onClick: () => void ctrl.downloadSelectedWorkspaceFile(),
        }),
      ),
    ),
  );
}

function renderWorkspacePreview(state: WorkbenchState, ctrl: WorkbenchController, isSidebar: boolean): HTMLElement {
  const doc = state.selectedWorkspaceDoc;
  const bin = state.workspaceBinaryInfo;
  const targetPath = doc?.path ?? bin?.path ?? state.selectedWorkspacePath;
  const backBtn = isSidebar
    ? makeBtn({ label: "返回文件树", icon: "arrow-left", variant: "ghost", size: "sm", onClick: () => ctrl.closeSidebarDetail() })
    : null;

  if (!targetPath || (!doc && !bin)) {
    const empty = makeEmptyCenter({
      icon: "workspace",
      title: "选择沙盒文件预览或下载",
      description: "支持语法高亮代码阅读（≤ 4 MiB）与任意文本/二进制文件分片下载（≤ 64 MiB）。",
    });
    if (!isSidebar) return el("section", { class: "wb-pane-right" }, empty);
    return el("div", { class: "sb-drill-wrap" }, el("div", { class: "sb-drill-head" }, backBtn), empty);
  }

  const lang = inferFileLanguage(targetPath);
  const isMd = lang === "markdown" && Boolean(doc);
  const isDownloading = state.downloadState?.path === targetPath && state.downloadState.status === "downloading";

  const head = el(
    "div",
    { class: isSidebar ? "sb-drill-head" : "wb-pane-header" },
    el(
      "div",
      { class: "wb-row", style: "gap:8px;min-width:0;flex:1;" },
      backBtn,
      makeBreadcrumbs("workspace", targetPath),
      doc ? el("span", { class: "wb-pill wb-mono" }, lang.toUpperCase()) : null,
      isSidebar || !doc ? null : el("span", { class: "wb-muted wb-num", style: "font-size:11.5px;flex-shrink:0;" }, formatBytes(doc.sizeBytes)),
    ),
    el(
      "div",
      { class: "wb-row", style: "gap:6px;flex-shrink:0;" },
      isMd
        ? makeSegmented({
            items: [{ id: "preview", label: "预览" }, { id: "source", label: "源码" }],
            activeId: state.workspaceMarkdownMode,
            onSelect: (m) => ctrl.setWorkspaceMarkdownMode(m),
          })
        : null,
      doc && (!isMd || state.workspaceMarkdownMode === "source")
        ? makeIconBtn({ icon: "wrap", label: state.workspaceWordWrap ? "关闭自动换行" : "开启自动换行", size: "sm", active: state.workspaceWordWrap, onClick: () => ctrl.toggleWorkspaceWordWrap() })
        : null,
      doc ? makeCopyBtn({ copyKey: "ws-doc", text: doc.content, iconOnly: isSidebar, state, ctrl }) : null,
      makeIconBtn({ icon: "download", label: "下载保存到本机", size: "sm", disabled: isDownloading, onClick: () => void ctrl.downloadSelectedWorkspaceFile() }),
    ),
  );

  const strips: HTMLElement[] = [];
  if (doc?.protectedSystemDir || doc?.truncated) {
    const msgs: string[] = [];
    if (doc.protectedSystemDir) msgs.push(doc.protectionLabel ?? "系统托管自动化目录 · 受保护（仅供只读核查）");
    if (doc.truncated) msgs.push("已预览前 4 MiB，点击右上角下载图标获取完整文件");
    strips.push(el("div", { class: "wb-context-strip" }, createIcon("shield", 14), el("span", null, msgs.join(" · "))));
  }
  const dlBar = makeDownloadBar(state.downloadState, targetPath, ctrl);
  if (dlBar) strips.push(el("div", { style: "padding:8px 16px 0;" }, dlBar));

  let body: HTMLElement;
  if (bin) {
    body = renderBinaryOrLargeInspector(state, ctrl);
  } else if (doc && isMd && state.workspaceMarkdownMode === "preview") {
    const md = el("article", { class: "wb-prose" });
    md.appendChild(renderSafeMarkdown(doc.content || "（空文件）"));
    body = el("div", { class: isSidebar ? "sb-drill-body" : "wb-pane-body", "data-scroll-key": "ws-preview" }, el("div", { class: "wb-prose-wrap" }, md));
  } else {
    body = el(
      "div",
      { class: isSidebar ? "sb-drill-body" : "wb-pane-body", "data-scroll-key": "ws-preview" },
      renderCodeLines(doc?.content ?? "", lang, state.workspaceWordWrap),
    );
  }

  return el(isSidebar ? "div" : "section", { class: isSidebar ? "sb-drill-wrap" : "wb-pane-right" }, head, ...strips, body);
}

export function renderWorkspaceView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const isSidebar = state.surface === "sidebar";
  if (state.snapshot?.status !== "connected") {
    return makeEmptyCenter({
      icon: "workspace",
      title: "手机尚未连接",
      description: "连接配对手机后，可浏览 /workspace 沙盒文件树、查看代码高亮预览并分片下载大文件。",
      action: makeBtn({ label: "前往总览配对", icon: "qrcode", variant: "primary", onClick: () => ctrl.setTab("overview") }),
    });
  }

  if (isSidebar && state.sidebarDetailOpen && state.selectedWorkspacePath) {
    return renderWorkspacePreview(state, ctrl, true);
  }

  const filterInput = el("input", {
    type: "search",
    class: "wb-input",
    placeholder: "过滤文件名...",
    value: state.workspaceFilter,
    "aria-label": "过滤工作区文件",
    "data-preserve-focus": "ws-filter",
  });
  let composing = false;
  filterInput.addEventListener("compositionstart", () => { composing = true; });
  filterInput.addEventListener("compositionend", () => {
    composing = false;
    ctrl.setWorkspaceFilter(filterInput.value);
  });
  filterInput.addEventListener("input", () => {
    if (!composing) ctrl.setWorkspaceFilter(filterInput.value);
  });

  const searchWrap = el(
    "div",
    { class: "wb-search-wrap" },
    el("span", { class: "wb-search-icon" }, createIcon("search", 13)),
    filterInput,
    state.workspaceFilter
      ? el("span", { class: "wb-input-clear" }, makeIconBtn({ icon: "x", label: "清空过滤", size: "sm", onClick: () => ctrl.setWorkspaceFilter("") }))
      : null,
  );

  const toolbar = el(
    "div",
    { class: "wb-pane-toolbar" },
    el(
      "div",
      { class: "wb-row", style: "gap:6px;" },
      searchWrap,
      makeIconBtn({ icon: "refresh", label: "刷新根目录", size: "sm", disabled: state.workspaceLoading, onClick: () => void ctrl.loadWorkspaceDir(".") }),
    ),
  );

  const treeBody = el("div", { class: "wb-pane-body", "data-scroll-key": "ws-tree" });
  const nodes = renderWorkspaceTreeNodes(".", 0, state, ctrl);
  if (nodes.length === 0) {
    treeBody.appendChild(
      makeEmptyCenter({
        icon: "workspace",
        title: state.workspaceLoading ? "正在读取工作区..." : state.workspaceFilter ? "无匹配文件" : "工作区为空",
        description: state.workspaceFilter ? "请清空过滤关键字后重试。" : "/workspace 沙盒目录当前没有文件。",
      }),
    );
  } else {
    for (const n of nodes) treeBody.appendChild(n);
  }

  const footer = el(
    "div",
    { class: "wb-pane-foot" },
    el("span", { class: "wb-truncate" }, "预览 ≤ 4 MiB · 下载 ≤ 64 MiB"),
    el("span", { class: "wb-pill wb-pill-warning", style: "height:17px;font-size:10px;" }, "只读"),
  );

  if (isSidebar) {
    return el("div", { class: "sb-drill-wrap" }, toolbar, treeBody, footer);
  }

  const leftPane = el("aside", { class: "wb-pane-left", style: "--wb-split-left:305px;" }, toolbar, treeBody, footer);
  const rightPane = renderWorkspacePreview(state, ctrl, false);
  return el("div", { class: "wb-split-flush", style: "--wb-split-left:305px;" }, leftPane, rightPane);
}

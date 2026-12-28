import type { MobileWorkspaceEntry } from "../generated/protocol.js";
import { copyTextToClipboard, el, formatBytes, renderSafeMarkdown } from "./dom.ts";
import { createIcon, type IconId } from "./icons.ts";
import { renderJsonSummaryView, type RenderedJsonSummary } from "./json-summary.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import {
  makeBreadcrumbs,
  makeBtn,
  makeDownloadBar,
  makeEmptyCenter,
  makeIconBtn,
  makeSegmented,
} from "./ui-helpers.ts";
import {
  PREVIEW_BYTES_LIMIT,
  PREVIEW_CHUNK_BYTES,
  SIDEBAR_PREVIEW_BYTES_LIMIT,
  classifyWorkspaceFile,
  inferFileLanguage,
  shouldDegradeCodeHighlight,
} from "./view-model.ts";
import { createVirtualCodeViewer, type VirtualCodeViewer } from "./virtual-code-viewer.ts";

export interface MountedWorkspaceView {
  readonly root: HTMLElement;
  update(state: WorkbenchState): void;
  dispose(): void;
}

type PreviewBodyMode = "empty" | "loading" | "binary" | "markdown-preview" | "json-summary" | "code";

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

function renderBinaryOrLargeInspector(
  state: WorkbenchState,
  ctrl: WorkbenchController,
): { readonly root: HTMLElement; readonly updateDownload: (next: WorkbenchState) => void } {
  const info = state.workspaceBinaryInfo!;
  const meta = state.selectedWorkspaceMeta;
  const cls = classifyWorkspaceFile({
    path: info.path,
    name: info.path.split("/").pop() ?? info.path,
    kind: "file",
    sizeBytes: info.sizeBytes ?? meta?.sizeBytes,
    protectedSystemDir: meta?.protectedSystemDir,
  });

  const dlSlot = el("div", null);
  const btnSlot = el("div", { class: "wb-row" });

  const updateDownload = (next: WorkbenchState) => {
    const isDownloading = next.downloadState?.path === info.path && next.downloadState.status === "downloading";
    const bar = makeDownloadBar(next.downloadState, info.path, ctrl);
    dlSlot.replaceChildren(...(bar ? [bar] : []));
    btnSlot.replaceChildren(
      makeBtn({
        label: isDownloading ? "正在传输..." : "分片下载到本地",
        icon: "download",
        variant: "primary",
        disabled: cls.exceedsDownloadLimit || isDownloading,
        onClick: () => void ctrl.downloadSelectedWorkspaceFile(),
      }),
    );
  };

  updateDownload(state);

  const root = el(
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
    dlSlot,
    btnSlot,
  );

  return { root, updateDownload };
}

function createLeftTreePane(
  initialState: WorkbenchState,
  ctrl: WorkbenchController,
  isSidebar: boolean,
): { readonly root: HTMLElement; readonly update: (state: WorkbenchState) => void } {
  const filterInput = el("input", {
    type: "search",
    class: "wb-input",
    placeholder: "过滤文件名...",
    value: initialState.workspaceFilter,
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

  const clearSlot = el("span", { class: "wb-input-clear" });
  const clearBtn = makeIconBtn({
    icon: "x",
    label: "清空过滤",
    size: "sm",
    onClick: () => ctrl.setWorkspaceFilter(""),
  });
  clearSlot.appendChild(clearBtn);

  const refreshBtn = makeIconBtn({
    icon: "refresh",
    label: "刷新根目录",
    size: "sm",
    disabled: initialState.workspaceLoading,
    onClick: () => void ctrl.loadWorkspaceDir("."),
  });

  const searchWrap = el(
    "div",
    { class: "wb-search-wrap" },
    el("span", { class: "wb-search-icon" }, createIcon("search", 13)),
    filterInput,
    clearSlot,
  );

  const toolbar = el(
    "div",
    { class: "wb-pane-toolbar" },
    el("div", { class: "wb-row", style: "gap:6px;" }, searchWrap, refreshBtn),
  );

  const treeBody = el("div", { class: "wb-pane-body", "data-scroll-key": "ws-tree" });
  const previewLimit = isSidebar ? SIDEBAR_PREVIEW_BYTES_LIMIT : PREVIEW_BYTES_LIMIT;
  const footer = el(
    "div",
    { class: "wb-pane-foot" },
    el("span", { class: "wb-truncate" }, `首屏 ≤ ${formatBytes(previewLimit)} · 下载 ≤ 64 MiB`),
    el("span", { class: "wb-pill wb-pill-warning", style: "height:17px;font-size:10px;" }, "只读"),
  );

  const root = isSidebar
    ? el("div", { class: "sb-drill-wrap" }, toolbar, treeBody, footer)
    : el("aside", { class: "wb-pane-left", style: "--wb-split-left:305px;" }, toolbar, treeBody, footer);

  let prevEntries: WorkbenchState["workspaceEntries"] | null = null;
  let prevExpanded: WorkbenchState["workspaceExpanded"] | null = null;
  let prevFilter: string | null = null;
  let prevSelectedPath: string | null | undefined = undefined;
  let prevLoading: boolean | null = null;

  const update = (state: WorkbenchState) => {
    if (filterInput.value !== state.workspaceFilter) {
      filterInput.value = state.workspaceFilter;
    }
    if (clearSlot.style) {
      clearSlot.style.display = state.workspaceFilter ? "" : "none";
    }
    refreshBtn.disabled = state.workspaceLoading;

    const treeChanged =
      prevEntries !== state.workspaceEntries ||
      prevExpanded !== state.workspaceExpanded ||
      prevFilter !== state.workspaceFilter ||
      prevSelectedPath !== state.selectedWorkspacePath ||
      (prevLoading !== state.workspaceLoading && Object.keys(state.workspaceEntries).length === 0);

    if (!treeChanged) return;
    prevEntries = state.workspaceEntries;
    prevExpanded = state.workspaceExpanded;
    prevFilter = state.workspaceFilter;
    prevSelectedPath = state.selectedWorkspacePath;
    prevLoading = state.workspaceLoading;

    const nodes = renderWorkspaceTreeNodes(".", 0, state, ctrl);
    if (nodes.length === 0) {
      treeBody.replaceChildren(
        makeEmptyCenter({
          icon: "workspace",
          title: state.workspaceLoading ? "正在读取工作区..." : state.workspaceFilter ? "无匹配文件" : "工作区为空",
          description: state.workspaceFilter ? "请清空过滤关键字后重试。" : "/workspace 沙盒目录当前没有文件。",
        }),
      );
    } else {
      treeBody.replaceChildren(...nodes);
    }
  };

  update(initialState);
  return { root, update };
}

function createRightPreviewPane(
  initialState: WorkbenchState,
  ctrl: WorkbenchController,
  isSidebar: boolean,
): { readonly root: HTMLElement; readonly update: (state: WorkbenchState) => void; readonly dispose: () => void } {
  const headSlot = el("div", { class: isSidebar ? "sb-drill-head" : "wb-pane-header" });
  const stripsSlot = el("div", { class: "wb-preview-strips" });
  const bodySlot = el("div", {
    class: isSidebar ? "sb-drill-body" : "wb-pane-body",
    "data-scroll-key": "ws-preview",
  });
  const loadMoreSlot = el("div", { class: "wb-code-load-bar-slot" });

  const root = el(
    isSidebar ? "div" : "section",
    { class: isSidebar ? "sb-drill-wrap" : "wb-pane-right" },
    headSlot,
    stripsSlot,
    bodySlot,
    loadMoreSlot,
  );

  let activeViewer: VirtualCodeViewer | null = null;
  let activeBinaryUpdater: ((s: WorkbenchState) => void) | null = null;
  let activeJsonSummary: RenderedJsonSummary | null = null;

  let prevHeadKey = "";
  let prevStripsKey = "";
  let prevLoadMoreKey = "";
  let prevBodyMode: PreviewBodyMode | null = null;
  let prevBodyPath: string | null = null;
  let prevBodyVersion = -1;
  let prevBinaryCode: string | null = null;
  let prevSummaryKey = "";
  let prevCopied = false;
  let prevEditorTypography: WorkbenchState["editorTypography"] = initialState.editorTypography;

  // Stable references inside header so toggling wordWrap / copiedKey / download state never touches preview body.
  let wrapBtnRef: HTMLButtonElement | null = null;
  let copyBtnRef: HTMLButtonElement | null = null;
  let downloadBtnRef: HTMLButtonElement | null = null;
  let copyTextSource = "";

  const disposeViewer = () => {
    if (activeViewer) {
      activeViewer.dispose();
      activeViewer = null;
    }
  };

  const resolveMode = (state: WorkbenchState): PreviewBodyMode => {
    const doc = state.selectedWorkspaceDoc;
    const bin = state.workspaceBinaryInfo;
    const targetPath = doc?.path ?? bin?.path ?? state.selectedWorkspacePath;
    if (!targetPath) return "empty";
    if (bin) return "binary";
    if (!doc) return state.workspaceFileLoading ? "loading" : "empty";
    const lang = inferFileLanguage(targetPath);
    if (lang === "markdown" && state.workspaceMarkdownMode === "preview") return "markdown-preview";
    if (lang === "json" && state.workspaceJsonMode === "summary") return "json-summary";
    return "code";
  };

  const syncHeaderActionStates = (state: WorkbenchState, targetPath: string | null) => {
    const isDownloading = Boolean(targetPath && state.downloadState?.path === targetPath && state.downloadState.status === "downloading");
    if (downloadBtnRef) {
      downloadBtnRef.disabled = isDownloading;
    }
    if (wrapBtnRef) {
      const label = state.workspaceWordWrap ? "关闭自动换行" : "开启自动换行";
      wrapBtnRef.setAttribute("aria-label", label);
      wrapBtnRef.setAttribute("title", label);
      if (wrapBtnRef.classList) {
        wrapBtnRef.classList.toggle("is-active", state.workspaceWordWrap);
      } else {
        wrapBtnRef.setAttribute("class", `wb-icon-btn wb-icon-btn-sm${state.workspaceWordWrap ? " is-active" : ""}`);
      }
    }
    const isCopied = state.copiedKey === "ws-doc";
    if (copyBtnRef && isCopied !== prevCopied) {
      prevCopied = isCopied;
      const label = isCopied ? "已复制" : "复制";
      if (copyBtnRef.classList) {
        copyBtnRef.classList.toggle("is-active", isCopied);
      }
      if (isSidebar) {
        copyBtnRef.setAttribute("aria-label", label);
        copyBtnRef.setAttribute("title", label);
        copyBtnRef.replaceChildren(createIcon(isCopied ? "check" : "copy", 13));
      } else {
        copyBtnRef.replaceChildren(createIcon(isCopied ? "check" : "copy", 13), el("span", null, label));
      }
    }
  };

  const updateHeader = (state: WorkbenchState, mode: PreviewBodyMode) => {
    const doc = state.selectedWorkspaceDoc;
    const bin = state.workspaceBinaryInfo;
    const targetPath = doc?.path ?? bin?.path ?? state.selectedWorkspacePath;
    copyTextSource = doc?.content ?? "";

    const showHead = Boolean(targetPath && (doc || bin || state.workspaceFileLoading));
    if (headSlot.style) {
      headSlot.style.display = showHead || isSidebar ? "" : "none";
    }

    const lang = targetPath ? inferFileLanguage(targetPath) : "text";
    const isMd = lang === "markdown" && Boolean(doc);
    const isJson = lang === "json" && Boolean(doc);
    const showWrap = Boolean(doc && mode === "code");
    const degraded = Boolean(doc && mode === "code" && shouldDegradeCodeHighlight(doc.content));
    const headKey = [
      targetPath ?? "",
      doc ? "doc" : bin ? "bin" : state.workspaceFileLoading ? "loading" : "empty",
      doc?.sizeBytes ?? bin?.sizeBytes ?? 0,
      doc?.truncated ? "t" : "f",
      isMd ? state.workspaceMarkdownMode : "",
      isJson ? state.workspaceJsonMode : "",
      showWrap ? "w" : "",
      degraded ? "plain" : "",
    ].join("|");

    if (headKey === prevHeadKey) {
      syncHeaderActionStates(state, targetPath);
      return;
    }
    prevHeadKey = headKey;
    wrapBtnRef = null;
    copyBtnRef = null;
    downloadBtnRef = null;
    prevCopied = state.copiedKey === "ws-doc";

    const backBtn = isSidebar
      ? makeBtn({ label: "返回文件树", icon: "arrow-left", variant: "ghost", size: "sm", onClick: () => ctrl.closeSidebarDetail() })
      : null;

    if (!targetPath || (!doc && !bin && !state.workspaceFileLoading)) {
      headSlot.replaceChildren(...(backBtn ? [backBtn] : []));
      return;
    }

    if (showWrap) {
      wrapBtnRef = makeIconBtn({
        icon: "wrap",
        label: state.workspaceWordWrap ? "关闭自动换行" : "开启自动换行",
        size: "sm",
        active: state.workspaceWordWrap,
        onClick: () => ctrl.toggleWorkspaceWordWrap(),
      });
    }

    if (doc) {
      const isCopied = state.copiedKey === "ws-doc";
      const copyLabel = isCopied ? "已复制" : "复制";
      const onCopy = () => {
        void copyTextToClipboard(copyTextSource).then((ok) => {
          if (ok) ctrl.markCopiedKey("ws-doc");
        });
      };
      copyBtnRef = isSidebar
        ? makeIconBtn({ icon: isCopied ? "check" : "copy", label: copyLabel, size: "sm", active: isCopied, onClick: onCopy })
        : makeBtn({ label: copyLabel, icon: isCopied ? "check" : "copy", variant: "subtle", size: "sm", active: isCopied, onClick: onCopy });
    }

    downloadBtnRef = makeIconBtn({
      icon: "download",
      label: "下载保存到本机",
      size: "sm",
      disabled: Boolean(state.downloadState?.path === targetPath && state.downloadState.status === "downloading"),
      onClick: () => void ctrl.downloadSelectedWorkspaceFile(),
    });

    headSlot.replaceChildren(
      el(
        "div",
        { class: "wb-row", style: "gap:8px;min-width:0;flex:1;" },
        backBtn,
        makeBreadcrumbs("workspace", targetPath),
        doc ? el("span", { class: "wb-pill wb-mono" }, lang.toUpperCase()) : null,
        degraded ? el("span", { class: "wb-pill", title: "大文件已自动跳过正则高亮以保证流畅滚动" }, "纯文本加速") : null,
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
        isJson
          ? makeSegmented({
              items: [{ id: "source", label: "源码" }, { id: "summary", label: "结构摘要" }],
              activeId: state.workspaceJsonMode,
              onSelect: (m) => ctrl.setWorkspaceJsonMode(m),
            })
          : null,
        wrapBtnRef,
        copyBtnRef,
        downloadBtnRef,
      ),
    );
  };

  const updateStrips = (state: WorkbenchState) => {
    const doc = state.selectedWorkspaceDoc;
    const bin = state.workspaceBinaryInfo;
    const targetPath = doc?.path ?? bin?.path ?? state.selectedWorkspacePath;
    const dl = state.downloadState && state.downloadState.path === targetPath ? state.downloadState : null;
    const stripsKey = [
      targetPath ?? "",
      doc?.protectedSystemDir ? "p" : "",
      doc?.protectionLabel ?? "",
      doc?.truncated ? "t" : "",
      state.workspacePreviewCanLoadMore ? "m" : "",
      doc ? state.workspacePreviewOffset : 0,
      doc?.sizeBytes ?? 0,
      state.workspacePreviewLoadingMore ? "lm" : "",
      dl ? `${dl.status}:${dl.loadedBytes}/${dl.totalBytes}:${dl.error ?? ""}` : "",
    ].join("|");

    if (stripsKey === prevStripsKey) return;
    prevStripsKey = stripsKey;

    const strips: HTMLElement[] = [];
    if (doc?.protectedSystemDir || doc?.truncated) {
      const msgs: string[] = [];
      if (doc.protectedSystemDir) msgs.push(doc.protectionLabel ?? "系统托管自动化目录 · 受保护（仅供只读核查）");
      if (doc.truncated) {
        msgs.push(`已加载 ${formatBytes(state.workspacePreviewOffset)} / ${formatBytes(doc.sizeBytes)}（首屏分片预览）`);
      }
      strips.push(
        el(
          "div",
          { class: "wb-context-strip", style: "justify-content:space-between;flex-wrap:wrap;gap:8px;" },
          el("span", { class: "wb-row", style: "gap:6px;min-width:0;" }, createIcon("shield", 14), el("span", null, msgs.join(" · "))),
          doc.truncated
            ? el(
                "span",
                { class: "wb-row", style: "gap:6px;flex-shrink:0;" },
                state.workspacePreviewCanLoadMore
                  ? makeBtn({
                      label: state.workspacePreviewLoadingMore ? "加载中..." : `加载下一段 (+${formatBytes(PREVIEW_CHUNK_BYTES)})`,
                      size: "sm",
                      variant: "subtle",
                      disabled: state.workspacePreviewLoadingMore,
                      onClick: () => void ctrl.loadMoreWorkspacePreview(),
                    })
                  : null,
                makeBtn({
                  label: "下载原文件",
                  icon: "download",
                  size: "sm",
                  variant: "ghost",
                  disabled: dl?.status === "downloading",
                  onClick: () => void ctrl.downloadSelectedWorkspaceFile(),
                }),
              )
            : null,
        ),
      );
    }
    if (targetPath && !bin) {
      const dlBar = makeDownloadBar(state.downloadState, targetPath, ctrl);
      if (dlBar) strips.push(el("div", { style: "padding:8px 16px 0;" }, dlBar));
    }
    stripsSlot.replaceChildren(...strips);
  };

  const updateLoadMoreFooter = (state: WorkbenchState, mode: PreviewBodyMode) => {
    const doc = state.selectedWorkspaceDoc;
    const show = Boolean(doc && doc.truncated && mode === "code");
    const isDownloading = Boolean(doc && state.downloadState?.path === doc.path && state.downloadState.status === "downloading");
    const key = show
      ? `${doc!.path}|${state.workspacePreviewOffset}|${doc!.sizeBytes}|${state.workspacePreviewCanLoadMore ? "m" : "n"}|${state.workspacePreviewLoadingMore ? "1" : "0"}|${isDownloading ? "d" : "i"}`
      : "hidden";
    if (key === prevLoadMoreKey) return;
    prevLoadMoreKey = key;

    if (!show || !doc) {
      loadMoreSlot.replaceChildren();
      return;
    }
    const remainBytes = Math.max(0, doc.sizeBytes - state.workspacePreviewOffset);
    loadMoreSlot.replaceChildren(
      el(
        "div",
        { class: "wb-code-load-bar" },
        el(
          "span",
          { class: "wb-num" },
          `已展示前 ${formatBytes(state.workspacePreviewOffset)}，剩余 ${formatBytes(remainBytes)} 未加载`,
        ),
        el(
          "div",
          { class: "wb-row", style: "gap:6px;flex-shrink:0;" },
          state.workspacePreviewCanLoadMore
            ? makeBtn({
                label: state.workspacePreviewLoadingMore ? "正在加载下一段..." : "继续加载更多",
                size: "sm",
                variant: "primary",
                disabled: state.workspacePreviewLoadingMore,
                onClick: () => void ctrl.loadMoreWorkspacePreview(),
              })
            : null,
          makeBtn({
            label: isDownloading ? "正在下载..." : "下载原文件",
            icon: "download",
            size: "sm",
            variant: "subtle",
            disabled: isDownloading,
            onClick: () => void ctrl.downloadSelectedWorkspaceFile(),
          }),
        ),
      ),
    );
  };

  const updateBody = (state: WorkbenchState, mode: PreviewBodyMode) => {
    const doc = state.selectedWorkspaceDoc;
    const bin = state.workspaceBinaryInfo;
    const targetPath = doc?.path ?? bin?.path ?? state.selectedWorkspacePath ?? null;
    const previewLimit = isSidebar ? SIDEBAR_PREVIEW_BYTES_LIMIT : PREVIEW_BYTES_LIMIT;

    if (mode === "empty") {
      if (prevBodyMode === "empty") return;
      disposeViewer();
      activeBinaryUpdater = null;
      activeJsonSummary = null;
      prevBodyMode = "empty";
      prevBodyPath = null;
      prevBodyVersion = -1;
      prevBinaryCode = null;
      if (bodySlot.style) bodySlot.style.display = "flex";
      bodySlot.replaceChildren(
        makeEmptyCenter({
          icon: "workspace",
          title: "选择沙盒文件预览或下载",
          description: `支持大文件分片预览（首屏 ${formatBytes(previewLimit)}、虚拟滚动按需续载）与原文件分片下载（≤ 64 MiB）。`,
        }),
      );
      return;
    }

    if (mode === "loading") {
      if (prevBodyMode === "loading" && prevBodyPath === targetPath) return;
      disposeViewer();
      activeBinaryUpdater = null;
      activeJsonSummary = null;
      prevBodyMode = "loading";
      prevBodyPath = targetPath;
      prevBodyVersion = -1;
      prevBinaryCode = null;
      if (bodySlot.style) bodySlot.style.display = "flex";
      bodySlot.replaceChildren(
        makeEmptyCenter({
          icon: "workspace",
          title: "正在读取文件首屏...",
          description: targetPath ?? "",
        }),
      );
      return;
    }

    if (mode === "binary" && bin) {
      if (prevBodyMode === "binary" && prevBodyPath === bin.path && prevBinaryCode === bin.code && activeBinaryUpdater) {
        activeBinaryUpdater(state);
        return;
      }
      disposeViewer();
      activeJsonSummary = null;
      prevBodyMode = "binary";
      prevBodyPath = bin.path;
      prevBodyVersion = state.workspaceDocVersion;
      prevBinaryCode = bin.code;
      const inspector = renderBinaryOrLargeInspector(state, ctrl);
      activeBinaryUpdater = inspector.updateDownload;
      if (bodySlot.style) bodySlot.style.display = "flex";
      bodySlot.replaceChildren(inspector.root);
      return;
    }

    if (!doc) return;
    if (bodySlot.style) bodySlot.style.display = "";
    activeBinaryUpdater = null;
    prevBinaryCode = null;

    if (mode === "markdown-preview") {
      if (prevBodyMode === "markdown-preview" && prevBodyPath === doc.path && prevBodyVersion === state.workspaceDocVersion) {
        return;
      }
      disposeViewer();
      activeJsonSummary = null;
      prevBodyMode = "markdown-preview";
      prevBodyPath = doc.path;
      prevBodyVersion = state.workspaceDocVersion;
      const md = el("article", { class: "wb-prose" });
      md.appendChild(renderSafeMarkdown(doc.content || "（空文件）"));
      bodySlot.replaceChildren(el("div", { class: "wb-prose-wrap" }, md));
      bodySlot.scrollTop = 0;
      return;
    }

    if (mode === "json-summary") {
      const isDownloading = Boolean(state.downloadState?.path === doc.path && state.downloadState.status === "downloading");
      const summaryKey = `${doc.path}|${state.workspaceDocVersion}|${doc.truncated ? "t" : "f"}|${state.workspacePreviewCanLoadMore ? "m" : "n"}`;
      if (prevBodyMode === "json-summary" && summaryKey === prevSummaryKey && activeJsonSummary) {
        activeJsonSummary.setLoadingMore(state.workspacePreviewLoadingMore);
        activeJsonSummary.setDownloading(isDownloading);
        return;
      }
      const shouldResetScroll = prevBodyMode !== "json-summary" || prevBodyPath !== doc.path;
      disposeViewer();
      prevBodyMode = "json-summary";
      prevBodyPath = doc.path;
      prevBodyVersion = state.workspaceDocVersion;
      prevSummaryKey = summaryKey;
      const rendered = renderJsonSummaryView(
        doc.content,
        {
          loadedBytes: state.workspacePreviewOffset,
          totalBytes: doc.sizeBytes,
          truncated: doc.truncated,
          canLoadMore: state.workspacePreviewCanLoadMore,
          loadingMore: state.workspacePreviewLoadingMore,
          downloading: isDownloading,
        },
        {
          onSwitchSource: () => ctrl.setWorkspaceJsonMode("source"),
          onLoadMore: doc.truncated && state.workspacePreviewCanLoadMore ? () => void ctrl.loadMoreWorkspacePreview() : undefined,
          onDownload: () => void ctrl.downloadSelectedWorkspaceFile(),
        },
      );
      activeJsonSummary = rendered;
      bodySlot.replaceChildren(rendered.root);
      if (shouldResetScroll) bodySlot.scrollTop = 0;
      return;
    }

    // Code mode with virtual scrolling and strict DOM reuse.
    activeJsonSummary = null;
    const lang = inferFileLanguage(doc.path);
    if (prevBodyMode === "code" && prevBodyPath === doc.path && activeViewer) {
      if (prevBodyVersion !== state.workspaceDocVersion) {
        prevBodyVersion = state.workspaceDocVersion;
        activeViewer.updateContent(doc.content, lang);
      }
      activeViewer.setWrapped(state.workspaceWordWrap);
      if (prevEditorTypography !== state.editorTypography) {
        prevEditorTypography = state.editorTypography;
        activeViewer.refresh();
      }
      return;
    }

    disposeViewer();
    prevBodyMode = "code";
    prevBodyPath = doc.path;
    prevBodyVersion = state.workspaceDocVersion;
    prevEditorTypography = state.editorTypography;

    const viewer = createVirtualCodeViewer({
      text: doc.content,
      lang,
      wrapped: state.workspaceWordWrap,
    });
    activeViewer = viewer;
    bodySlot.scrollTop = 0;
    bodySlot.replaceChildren(viewer.root);
    viewer.attachScrollContainer(bodySlot);
  };

  const update = (state: WorkbenchState) => {
    const mode = resolveMode(state);
    updateHeader(state, mode);
    updateStrips(state);
    updateBody(state, mode);
    updateLoadMoreFooter(state, mode);
  };

  update(initialState);
  return {
    root,
    update,
    dispose: () => {
      disposeViewer();
      activeBinaryUpdater = null;
      activeJsonSummary = null;
    },
  };
}

export function mountWorkspaceView(
  initialState: WorkbenchState,
  ctrl: WorkbenchController,
): MountedWorkspaceView {
  const isSidebar = initialState.surface === "sidebar";
  if (initialState.snapshot?.status !== "connected") {
    const empty = makeEmptyCenter({
      icon: "workspace",
      title: "手机尚未连接",
      description: "连接配对手机后，可浏览 /workspace 沙盒文件树、分片预览大文件并下载原文件。",
      action: makeBtn({ label: "前往总览配对", icon: "qrcode", variant: "primary", onClick: () => ctrl.setTab("overview") }),
    });
    return {
      root: empty,
      update: () => {},
      dispose: () => {},
    };
  }

  if (isSidebar) {
    if (initialState.sidebarDetailOpen && initialState.selectedWorkspacePath) {
      const preview = createRightPreviewPane(initialState, ctrl, true);
      return preview;
    }
    const left = createLeftTreePane(initialState, ctrl, true);
    return {
      root: left.root,
      update: left.update,
      dispose: () => {},
    };
  }

  const left = createLeftTreePane(initialState, ctrl, false);
  const right = createRightPreviewPane(initialState, ctrl, false);
  const root = el("div", { class: "wb-split-flush", style: "--wb-split-left:305px;" }, left.root, right.root);

  return {
    root,
    update(nextState: WorkbenchState) {
      left.update(nextState);
      right.update(nextState);
    },
    dispose() {
      right.dispose();
    },
  };
}

let activeWorkspaceMount: MountedWorkspaceView | null = null;

export function releaseWorkspaceView(): void {
  if (activeWorkspaceMount) {
    activeWorkspaceMount.dispose();
    activeWorkspaceMount = null;
  }
}

export function renderWorkspaceView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  releaseWorkspaceView();
  activeWorkspaceMount = mountWorkspaceView(state, ctrl);
  return activeWorkspaceMount.root;
}

export function updateWorkspaceView(state: WorkbenchState): void {
  activeWorkspaceMount?.update(state);
}

import type { MobileTaskDetail, MobileTaskSummary } from "../generated/protocol.js";
import { el, formatRelativeTime } from "./dom.ts";
import { createIcon } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeCopyBtn, makeEmptyCenter, makeIconBtn, makeSegmented } from "./ui-helpers.ts";
import {
  filterTasks,
  formatLaneLabel,
  formatTaskState,
  formatTaskTitle,
  shortenId,
  type TaskFilterId,
} from "./view-model.ts";

const TASK_FILTERS: ReadonlyArray<{ id: TaskFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "运行中" },
  { id: "succeeded", label: "已完成" },
  { id: "failed", label: "异常" },
];

function renderTaskRow(item: MobileTaskSummary, selected: boolean, ctrl: WorkbenchController): HTMLButtonElement {
  const st = formatTaskState(item.state);
  const dotClass =
    st.tone === "accent"
      ? "is-accent is-live"
      : st.tone === "success"
        ? "is-success"
        : st.tone === "danger"
          ? "is-danger"
          : st.tone === "warning"
            ? "is-warning"
            : "";

  const btn = el(
    "button",
    { type: "button", class: `wb-task-row${selected ? " is-selected" : ""}` },
    el(
      "div",
      { class: "wb-row-between" },
      el(
        "div",
        { class: "wb-row", style: "gap:6px;" },
        el("span", { class: `wb-dot ${dotClass}` }),
        el("span", { class: `wb-pill wb-pill-${st.tone}`, style: "height:18px;font-size:10.5px;" }, st.label),
        el("span", { class: "wb-pill", style: "height:18px;font-size:10.5px;" }, formatLaneLabel(item.lane, item.kind)),
      ),
      el("span", { class: "wb-muted wb-num", style: "font-size:11px;flex-shrink:0;" }, formatRelativeTime(item.updatedAt)),
    ),
    el("div", { class: "wb-task-title" }, formatTaskTitle(item)),
  );
  btn.addEventListener("click", () => void ctrl.selectTask(item.id));
  return btn;
}

function renderTaskDetailInspector(
  detail: MobileTaskDetail | null,
  state: WorkbenchState,
  ctrl: WorkbenchController,
  isSidebar: boolean,
): HTMLElement {
  const backBtn = isSidebar
    ? makeBtn({
        label: "返回列表",
        icon: "arrow-left",
        variant: "ghost",
        size: "sm",
        onClick: () => ctrl.closeSidebarDetail(),
      })
    : null;

  if (!detail) {
    const empty = makeEmptyCenter({
      icon: "tasks",
      title: "选择左侧任务查看详情",
      description: "查看完整指令、执行车道、耗时统计、失败诊断与纵向执行步骤时间线。",
    });
    if (!isSidebar) return el("section", { class: "wb-pane-right" }, empty);
    return el("div", { class: "sb-drill-wrap" }, el("div", { class: "sb-drill-head" }, backBtn), empty);
  }

  const st = formatTaskState(detail.state);
  const headBar = el(
    "div",
    { class: isSidebar ? "sb-drill-head" : "wb-pane-header" },
    el(
      "div",
      { class: "wb-row", style: "gap:6px;min-width:0;" },
      backBtn,
      el("span", { class: `wb-pill wb-pill-${st.tone}` }, st.label),
      el("span", { class: "wb-mono wb-muted wb-truncate", style: "font-size:11.5px;" }, shortenId(detail.id, 10, 6)),
      makeCopyBtn({ copyKey: "task-id", text: detail.id, state, ctrl, iconOnly: true, size: "sm" }),
    ),
    st.active
      ? makeBtn({
          label: "取消任务",
          variant: "danger-soft",
          size: "sm",
          disabled: state.tasksLoading,
          onClick: () => void ctrl.cancelTask(detail.id),
        })
      : null,
  );

  const metaGrid = el(
    "div",
    { class: "wb-meta-ribbon" },
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "任务类型"), el("span", { class: "wb-meta-val" }, detail.kind === "voice_tool" ? "语音工具" : "Agent 任务")),
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "执行车道"), el("span", { class: "wb-meta-val" }, formatLaneLabel(detail.lane, detail.kind))),
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "步骤 / 观测"), el("span", { class: "wb-meta-val wb-num" }, `${detail.stepsCount} / ${detail.observationsCount}`)),
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "更新时间"), el("span", { class: "wb-meta-val wb-num" }, detail.updatedAt > 0 ? new Date(detail.updatedAt).toLocaleString() : "—")),
  );

  const promptText = detail.prompt.trim();
  const promptSection = el(
    "section",
    { class: "wb-stack", style: "gap:6px;" },
    el(
      "div",
      { class: "wb-row-between" },
      el("h3", { class: "wb-section-title" }, "任务指令 (Prompt)"),
      promptText ? makeCopyBtn({ copyKey: "task-prompt", text: promptText, label: "复制指令", state, ctrl }) : null,
    ),
    el("div", { class: "wb-prompt-box" }, promptText || (detail.voiceToolName ? `直接语音工具调用：${detail.voiceToolName}` : "（无文本指令）")),
  );

  const errorSection = detail.errorReason
    ? el(
        "section",
        { class: "wb-panel-box", style: "padding:11px 14px;border-color:color-mix(in srgb,var(--wb-red) 40%,transparent);background:var(--wb-red-bg);color:var(--wb-red-fg);font-size:12px;" },
        el("strong", null, `失败详情 · ${detail.errorStage ?? "task"} (${detail.errorCode ?? "ERR"})`),
        el("div", { style: "margin-top:4px;white-space:pre-wrap;word-break:break-word;" }, detail.errorReason),
      )
    : null;

  const timelineSection = el(
    "section",
    { class: "wb-stack", style: "gap:8px;" },
    el("h3", { class: "wb-section-title" }, `执行步骤轨迹 (${detail.recentSteps.length})`),
    detail.recentSteps.length === 0
      ? el("div", { class: "wb-empty-inline" }, el("span", null, "暂无步骤记录"))
      : el(
          "div",
          { class: "wb-timeline" },
          ...detail.recentSteps.map((step) =>
            el(
              "div",
              { class: "wb-tl-item" },
              el("span", { class: "wb-tl-dot" }),
              el(
                "div",
                { class: "wb-tl-card" },
                el(
                  "div",
                  { class: "wb-row-between" },
                  el("span", { class: "wb-mono", style: "font-size:11px;font-weight:600;" }, step.toolName ?? "step"),
                  step.status ? el("span", { class: "wb-pill", style: "height:18px;font-size:10px;" }, step.status) : null,
                ),
                el("div", { style: "font-size:12px;word-break:break-word;" }, step.summary),
              ),
            ),
          ),
        ),
  );

  const body = el(
    "div",
    { class: isSidebar ? "sb-drill-body" : "wb-pane-body", "data-scroll-key": "tasks-detail" },
    el(
      "div",
      { class: "wb-inspector-body" },
      metaGrid,
      detail.sessionId
        ? el(
            "div",
            { class: "wb-row-between wb-muted", style: "font-size:11.5px;" },
            el("span", { class: "wb-mono wb-truncate" }, `会话 ${detail.sessionId}`),
            makeCopyBtn({ copyKey: "task-session", text: detail.sessionId, state, ctrl, iconOnly: true, size: "sm" }),
          )
        : null,
      promptSection,
      errorSection,
      timelineSection,
    ),
  );

  return el(isSidebar ? "div" : "section", { class: isSidebar ? "sb-drill-wrap" : "wb-pane-right" }, headBar, body);
}

export function renderTasksView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const isSidebar = state.surface === "sidebar";
  if (state.snapshot?.status !== "connected") {
    return makeEmptyCenter({
      icon: "tasks",
      title: "手机尚未连接",
      description: "连接配对手机后，可分页检索移动端的历史任务、查看执行轨迹并一键中止运行中任务。",
      action: makeBtn({ label: "前往总览配对", icon: "qrcode", variant: "primary", onClick: () => ctrl.setTab("overview") }),
    });
  }

  if (isSidebar && state.sidebarDetailOpen && state.selectedTaskId) {
    return renderTaskDetailInspector(state.selectedTaskDetail, state, ctrl, true);
  }

  const page = state.tasksPage;
  const limit = page?.limit || 20;
  const total = page?.total ?? 0;
  const offset = page?.offset ?? state.tasksOffset;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.floor(offset / limit) + 1;
  const hasPrev = offset > 0;
  const hasNext = page ? offset + page.items.length < total : false;

  const searchInput = el("input", {
    type: "search",
    class: "wb-input",
    placeholder: "筛选当前页任务或指令关键字...",
    value: state.taskSearchQuery,
    "aria-label": "筛选任务",
    "data-preserve-focus": "tasks-search",
  });
  let composing = false;
  searchInput.addEventListener("compositionstart", () => { composing = true; });
  searchInput.addEventListener("compositionend", () => {
    composing = false;
    ctrl.setTaskSearchQuery(searchInput.value);
  });
  searchInput.addEventListener("input", () => {
    if (!composing) ctrl.setTaskSearchQuery(searchInput.value);
  });

  const searchWrap = el(
    "div",
    { class: "wb-search-wrap" },
    el("span", { class: "wb-search-icon" }, createIcon("search", 13)),
    searchInput,
    state.taskSearchQuery
      ? el(
          "span",
          { class: "wb-input-clear" },
          makeIconBtn({ icon: "x", label: "清空搜索", size: "sm", onClick: () => ctrl.setTaskSearchQuery("") }),
        )
      : null,
  );

  const filteredItems = filterTasks(page?.items ?? [], state.taskFilter, state.taskSearchQuery);
  const listBody = el("div", { class: "wb-pane-body", "data-scroll-key": "tasks-list" });
  if (!page) {
    listBody.appendChild(makeEmptyCenter({ icon: "tasks", title: state.tasksLoading ? "正在拉取任务..." : "暂无任务数据", description: "点击下方刷新按钮同步手机端最新任务。" }));
  } else if (filteredItems.length === 0) {
    listBody.appendChild(makeEmptyCenter({ icon: "search", title: "当前页无匹配任务", description: "切换筛选条件、清空搜索关键字或翻页查看更多历史任务。" }));
  } else {
    for (const item of filteredItems) {
      listBody.appendChild(renderTaskRow(item, state.selectedTaskId === item.id, ctrl));
    }
  }

  const toolbar = el(
    "div",
    { class: "wb-pane-toolbar" },
    el("div", { class: "wb-row-between" }, searchWrap, makeIconBtn({ icon: "refresh", label: "刷新任务列表", size: "sm", disabled: state.tasksLoading, onClick: () => void ctrl.loadTasksPage(offset) })),
    el("div", { class: "wb-row-between" }, makeSegmented({ items: TASK_FILTERS, activeId: state.taskFilter, onSelect: (f) => ctrl.setTaskFilter(f) })),
  );

  const pager = el(
    "div",
    { class: "wb-pane-foot" },
    el("span", { class: "wb-num" }, `第 ${currentPage} / ${totalPages} 页 · 共 ${total} 条`),
    el(
      "div",
      { class: "wb-row", style: "gap:4px;" },
      makeBtn({ label: "上一页", size: "sm", variant: "subtle", disabled: state.tasksLoading || !hasPrev, onClick: () => void ctrl.loadTasksPage(Math.max(0, offset - limit)) }),
      makeBtn({ label: "下一页", size: "sm", variant: "subtle", disabled: state.tasksLoading || !hasNext, onClick: () => void ctrl.loadTasksPage(offset + limit) }),
    ),
  );

  if (isSidebar) {
    return el("div", { class: "sb-drill-wrap" }, toolbar, listBody, pager);
  }

  const leftPane = el("aside", { class: "wb-pane-left", style: "--wb-split-left:340px;" }, toolbar, listBody, pager);
  const rightPane = renderTaskDetailInspector(state.selectedTaskDetail, state, ctrl, false);
  return el("div", { class: "wb-split-flush", style: "--wb-split-left:340px;" }, leftPane, rightPane);
}

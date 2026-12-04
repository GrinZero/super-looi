import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { el, formatRelativeTime } from "./dom.ts";

const ACTIVE_STATES = new Set(["queued", "running", "waiting_interaction", "waiting_approval"]);

function taskBadgeClass(taskState: string): string {
  if (ACTIVE_STATES.has(taskState)) return "wb-badge-accent";
  if (taskState === "succeeded") return "wb-badge-success";
  if (taskState === "failed") return "wb-badge-danger";
  if (taskState === "cancelled") return "wb-badge-warning";
  return "";
}

export function renderTasksView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  if (state.snapshot?.status !== "connected") {
    return el(
      "div",
      { class: "wb-empty" },
      el("h3", null, "手机未连接"),
      el("p", null, "连接配对手机后，可在此宽屏 Master-Detail 视图中浏览任务与执行步骤，并一键取消运行中任务。"),
    );
  }

  const page = state.tasksPage;
  const total = page?.total ?? 0;
  const offset = page?.offset ?? state.tasksOffset;
  const hasPrev = offset > 0;
  const hasNext = page ? offset + page.items.length < total : false;

  const prevBtn = el("button", { type: "button", class: "wb-btn wb-btn-sm", disabled: state.tasksLoading || !hasPrev }, "上一页");
  prevBtn.addEventListener("click", () => void ctrl.loadTasksPage(Math.max(0, offset - 10)));

  const nextBtn = el("button", { type: "button", class: "wb-btn wb-btn-sm", disabled: state.tasksLoading || !hasNext }, "下一页");
  nextBtn.addEventListener("click", () => void ctrl.loadTasksPage(offset + 10));

  const refreshBtn = el("button", { type: "button", class: "wb-btn wb-btn-sm", disabled: state.tasksLoading }, "刷新");
  refreshBtn.addEventListener("click", () => void ctrl.loadTasksPage(offset));

  const listContainer = el("div", { class: "wb-list" });
  if (!page || page.items.length === 0) {
    listContainer.appendChild(
      el("div", { class: "wb-empty" }, el("p", null, state.tasksLoading ? "正在加载任务列表..." : "暂无任务记录")),
    );
  } else {
    for (const item of page.items) {
      const btn = el(
        "button",
        {
          type: "button",
          class: `wb-list-item${state.selectedTaskId === item.id ? " is-selected" : ""}`,
        },
        el(
          "div",
          { class: "wb-row-between" },
          el(
            "div",
            { class: "wb-row" },
            el("span", { class: `wb-badge ${taskBadgeClass(item.state)}` }, item.state),
            el("span", { class: "wb-badge" }, item.lane ?? item.kind),
          ),
          el("span", { class: "wb-muted", style: "font-size:11px;" }, formatRelativeTime(item.updatedAt)),
        ),
        el("div", { style: "font-weight:500;" }, item.prompt.slice(0, 120) || item.id),
      );
      btn.addEventListener("click", () => void ctrl.selectTask(item.id));
      listContainer.appendChild(btn);
    }
  }

  const leftPane = el(
    "section",
    { class: "wb-card wb-pane-scroll", "data-scroll-key": "tasks-list" },
    el(
      "div",
      { class: "wb-card-head" },
      el("span", { class: "wb-muted" }, page ? `共 ${total} 条 · 第 ${Math.floor(offset / 10) + 1} 页` : "任务列表"),
      el("div", { class: "wb-row" }, prevBtn, nextBtn, refreshBtn),
    ),
    listContainer,
  );

  const rightPane = el("section", { class: "wb-card wb-pane-scroll", "data-scroll-key": "tasks-detail" });
  const detail = state.selectedTaskDetail;
  if (!detail) {
    rightPane.appendChild(
      el("div", { class: "wb-empty" }, el("h3", null, "选择左侧任务查看详情"), el("p", null, "包含完整 Prompt、步骤轨迹与错误原因。")),
    );
  } else {
    const canCancel = ACTIVE_STATES.has(detail.state);
    const cancelBtn = el(
      "button",
      { type: "button", class: "wb-btn wb-btn-danger wb-btn-sm", disabled: state.tasksLoading },
      "取消任务",
    );
    cancelBtn.addEventListener("click", () => void ctrl.cancelTask(detail.id));

    const dl = el(
      "dl",
      { class: "wb-kv" },
      el("dt", null, "任务 ID"),
      el("dd", { class: "wb-mono" }, detail.id),
      el("dt", null, "类型 / 车道"),
      el("dd", null, `${detail.kind} / ${detail.lane ?? "foreground"}`),
      el("dt", null, "会话 ID"),
      el("dd", { class: "wb-mono" }, detail.sessionId ?? "—"),
      el("dt", null, "步骤 / 观测"),
      el("dd", null, `${detail.stepsCount} / ${detail.observationsCount}`),
      el("dt", null, "最近更新"),
      el("dd", null, new Date(detail.updatedAt).toLocaleString()),
    );

    rightPane.appendChild(
      el(
        "div",
        { class: "wb-card-head" },
        el(
          "div",
          { class: "wb-row" },
          el("h2", { class: "wb-card-title" }, "任务详情"),
          el("span", { class: `wb-badge ${taskBadgeClass(detail.state)}` }, detail.state),
        ),
        canCancel ? cancelBtn : null,
      ),
    );
    rightPane.appendChild(dl);
    rightPane.appendChild(el("strong", { style: "font-size:12px;" }, "完整 Prompt"));
    rightPane.appendChild(el("div", { class: "wb-code-box", style: "max-height:200px;" }, detail.prompt || "（空）"));

    if (detail.errorReason) {
      rightPane.appendChild(
        el(
          "div",
          { class: "wb-callout wb-callout-danger" },
          el("div", { class: "wb-callout-title" }, `失败详情 · ${detail.errorStage ?? "task"} (${detail.errorCode ?? "ERR"})`),
          el("div", { class: "wb-callout-body" }, detail.errorReason),
        ),
      );
    }

    rightPane.appendChild(el("strong", { style: "font-size:12px;" }, `最近执行步骤 / 结果摘要 (${detail.recentSteps.length})`));
    if (detail.recentSteps.length === 0) {
      rightPane.appendChild(el("p", { class: "wb-muted" }, "暂无步骤记录"));
    } else {
      const stepsList = el("div", { class: "wb-list" });
      for (const step of detail.recentSteps) {
        stepsList.appendChild(
          el(
            "div",
            { class: "wb-callout" },
            el(
              "div",
              { class: "wb-row-between" },
              el("span", { class: "wb-mono", style: "font-size:11px;" }, step.toolName ?? "step"),
              step.status ? el("span", { class: "wb-badge" }, step.status) : null,
            ),
            el("div", { class: "wb-callout-body" }, step.summary),
          ),
        );
      }
      rightPane.appendChild(stepsList);
    }
  }

  return el("div", { class: "wb-split" }, leftPane, rightPane);
}

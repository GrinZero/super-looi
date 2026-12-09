import type {
  MobileScheduleRule,
  MobileSchedulesSnapshot,
} from "../generated/protocol.js";
import { el } from "./dom.ts";
import { createIcon } from "./icons.ts";
import {
  filterScheduleRules,
  filterScheduleRuns,
  formatExecutionPolicy,
  formatQuietWindow,
  formatRuleState,
  formatScheduleTrigger,
  type ScheduleRuleFilterId,
  type ScheduleRunFilterId,
  type ScheduleViewMode,
} from "./schedule-helpers.ts";
import { renderRunCard } from "./schedule-run-card.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeCopyBtn, makeEmptyCenter, makeIconBtn, makeSegmented } from "./ui-helpers.ts";
import { shortenId } from "./view-model.ts";

const VIEW_MODES: ReadonlyArray<{ id: ScheduleViewMode; label: string }> = [
  { id: "rules", label: "规则配置" },
  { id: "runs", label: "全部运行记录" },
];

const RULE_FILTERS: ReadonlyArray<{ id: ScheduleRuleFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "启用" },
  { id: "paused", label: "暂停" },
  { id: "other", label: "其他" },
];

const RUN_FILTERS: ReadonlyArray<{ id: ScheduleRunFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "succeeded", label: "成功" },
  { id: "failed", label: "失败" },
  { id: "other", label: "其他" },
];

function formatIsoTime(iso?: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : iso;
}

function renderRuleRow(rule: MobileScheduleRule, selected: boolean, ctrl: WorkbenchController): HTMLButtonElement {
  const st = formatRuleState(rule);
  const dotCls = st.live ? "is-accent is-live" : st.tone === "success" ? "is-success" : st.tone === "warning" ? "is-warning" : "";
  const nextMs = rule.nextRunAt ? Date.parse(rule.nextRunAt) : NaN;
  const nextLabel = Number.isFinite(nextMs) ? `下次 ${new Date(nextMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "无下次";

  const btn = el(
    "button",
    { type: "button", class: `wb-task-row${selected ? " is-selected" : ""}` },
    el(
      "div",
      { class: "wb-row-between" },
      el(
        "div",
        { class: "wb-row", style: "gap:5px;min-width:0;" },
        el("span", { class: `wb-dot ${dotCls}` }),
        el("span", { class: `wb-pill wb-pill-${st.tone}`, style: "height:18px;font-size:10.5px;" }, st.label),
        el("span", { class: "wb-pill wb-truncate", style: "height:18px;font-size:10.5px;max-width:130px;" }, formatScheduleTrigger(rule.trigger)),
        rule.precheck ? el("span", { class: "wb-pill wb-mono", style: "height:18px;font-size:10px;" }, "预检") : null,
      ),
      el("span", { class: "wb-muted wb-num", style: "font-size:11px;flex-shrink:0;" }, nextLabel),
    ),
    el("div", { class: "wb-task-title" }, rule.title || rule.id),
  );
  btn.addEventListener("click", () => void ctrl.schedules.selectRule(rule.id, true));
  return btn;
}

function renderSettingsBanner(snap: MobileSchedulesSnapshot): HTMLElement {
  const quiet = snap.settings.quietHoursEnabled
    ? snap.settings.quietHours.filter((w) => w.enabled).map(formatQuietWindow).join("、") || "已开启（未配置时段）"
    : "未开启";
  const errNote =
    snap.loadErrors.length > 0
      ? el(
          "div",
          {
            class: "wb-panel-box",
            style: "padding:8px 10px;border-color:color-mix(in srgb,var(--wb-red) 40%,transparent);background:var(--wb-red-bg);color:var(--wb-red-fg);font-size:11.5px;",
          },
          el("strong", null, `工作区规则加载异常 (${snap.loadErrors.length})`),
          ...snap.loadErrors.slice(0, 3).map((e) =>
            el("div", { class: "wb-mono", style: "margin-top:2px;word-break:break-word;" }, `${e.ruleId}: [${e.error.stage}] ${e.error.reason}`),
          ),
        )
      : null;

  return el(
    "div",
    { class: "wb-stack", style: "gap:6px;" },
    el(
      "div",
      { class: "wb-panel-box", style: "padding:8px 12px;font-size:11.5px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;" },
      el(
        "div",
        { class: "wb-row-wrap", style: "gap:8px;" },
        el("span", { class: `wb-pill ${snap.isQuietNow ? "wb-pill-warning" : ""}` }, snap.isQuietNow ? "当前静音时段中" : `静音时段：${quiet}`),
        el("span", { class: "wb-pill" }, `自动跟进：${snap.settings.autoFollowUpEnabled ? "开" : "关"} (上限 ${snap.settings.maxActiveInferredRules})`),
      ),
      snap.schedulesDir ? el("span", { class: "wb-mono wb-muted" }, "/workspace/schedules") : null,
    ),
    errNote,
  );
}

function renderRuleInspector(
  rule: MobileScheduleRule | null,
  snap: MobileSchedulesSnapshot,
  state: WorkbenchState,
  ctrl: WorkbenchController,
  isSidebar: boolean,
): HTMLElement {
  const backBtn = isSidebar
    ? makeBtn({ label: "返回列表", icon: "arrow-left", variant: "ghost", size: "sm", onClick: () => ctrl.closeSidebarDetail() })
    : null;

  if (!rule) {
    const empty = makeEmptyCenter({
      icon: "clock",
      title: "选择自动化规则查看详情",
      description: "查看触发器、执行策略、Prompt、预检脚本与历史运行记录；也可新建或用本地 Agent CLI 直接向手机工作区写入规则。",
      action: makeBtn({ label: "新建自动化规则", icon: "plus", variant: "primary", onClick: () => ctrl.schedules.openCreateModal() }),
    });
    return isSidebar ? el("div", { class: "sb-drill-wrap" }, el("div", { class: "sb-drill-head" }, backBtn), empty) : el("section", { class: "wb-pane-right" }, empty);
  }

  const st = formatRuleState(rule);
  const canToggle = rule.state === "active" || rule.state === "paused";
  const confirmingDelete = state.scheduleDeleteConfirmId === rule.id;
  const runs = state.selectedRuleRuns ?? snap.recentRuns.filter((r) => r.ruleId === rule.id);

  const headBar = el(
    "div",
    { class: isSidebar ? "sb-drill-head" : "wb-pane-header" },
    el(
      "div",
      { class: "wb-row", style: "gap:6px;min-width:0;" },
      backBtn,
      el("span", { class: `wb-pill wb-pill-${st.tone}` }, st.label),
      el("span", { class: "wb-mono wb-muted wb-truncate", style: "font-size:11.5px;" }, shortenId(rule.id, 14, 6)),
      makeCopyBtn({ copyKey: `sched-id-${rule.id}`, text: rule.id, state, ctrl, iconOnly: true, size: "sm" }),
    ),
    el(
      "div",
      { class: "wb-row", style: "gap:5px;flex-wrap:wrap;" },
      makeBtn({
        label: "立即运行",
        icon: "play",
        variant: "primary",
        size: "sm",
        disabled: state.schedulesLoading || rule.state === "running",
        onClick: () => void ctrl.schedules.runRuleNow(rule.id),
      }),
      canToggle
        ? makeBtn({
            label: rule.enabled ? "暂停" : "启用",
            icon: rule.enabled ? "pause" : "zap",
            variant: "subtle",
            size: "sm",
            disabled: state.schedulesLoading,
            onClick: () => void ctrl.schedules.setRuleEnabled(rule.id, !rule.enabled),
          })
        : null,
      makeBtn({
        label: "编辑",
        icon: "edit",
        variant: "subtle",
        size: "sm",
        disabled: state.schedulesLoading,
        onClick: () => ctrl.schedules.openEditModal(rule.id),
      }),
      confirmingDelete
        ? makeBtn({
            label: "确认删除",
            icon: "trash",
            variant: "danger-soft",
            size: "sm",
            disabled: state.schedulesLoading,
            onClick: () => void ctrl.schedules.deleteRule(rule.id),
          })
        : makeIconBtn({
            icon: "trash",
            label: "删除规则",
            size: "sm",
            disabled: state.schedulesLoading,
            onClick: () => ctrl.schedules.setDeleteConfirmId(rule.id),
          }),
    ),
  );

  const metaGrid = el(
    "div",
    { class: "wb-meta-ribbon" },
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "触发方式"), el("span", { class: "wb-meta-val" }, formatScheduleTrigger(rule.trigger))),
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "执行策略"), el("span", { class: "wb-meta-val" }, formatExecutionPolicy(rule.executionPolicy))),
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "下次运行"), el("span", { class: "wb-meta-val wb-num" }, formatIsoTime(rule.nextRunAt))),
    el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "上次运行"), el("span", { class: "wb-meta-val wb-num" }, formatIsoTime(rule.lastRunAt))),
  );

  const promptSection = el(
    "section",
    { class: "wb-stack", style: "gap:6px;" },
    el(
      "div",
      { class: "wb-row-between" },
      el("h3", { class: "wb-section-title" }, "规则指令 (Prompt)"),
      makeCopyBtn({ copyKey: `sched-prompt-${rule.id}`, text: rule.prompt, label: "复制指令", state, ctrl }),
    ),
    el("div", { class: "wb-prompt-box" }, rule.prompt),
  );

  const precheckSection = rule.precheck
    ? el(
        "section",
        { class: "wb-stack", style: "gap:6px;" },
        el(
          "div",
          { class: "wb-row-between" },
          el("h3", { class: "wb-section-title" }, `脚本预检 · ${rule.precheck.entry}`),
          el("span", { class: "wb-pill wb-mono" }, `${rule.precheck.runtime ?? "auto"} · ${rule.precheck.timeoutSeconds ?? 30}s`),
        ),
        rule.precheckState
          ? el(
              "div",
              { class: "wb-panel-box", style: "padding:8px 12px;font-size:12px;" },
              el("div", { class: "wb-row-between" }, el("span", null, `最近结果：${rule.precheckState.lastOutcome ?? "未检查"}`), el("span", { class: "wb-muted wb-num" }, `未命中 ${rule.precheckState.consecutiveUnmatched} · 错误 ${rule.precheckState.consecutiveErrors}`)),
              rule.precheckState.lastSummary ? el("div", { class: "wb-muted", style: "margin-top:4px;" }, rule.precheckState.lastSummary) : null,
              rule.precheckState.lastError ? el("div", { style: "margin-top:4px;color:var(--wb-red-fg);" }, `[${rule.precheckState.lastError.stage}] ${rule.precheckState.lastError.reason}`) : null,
            )
          : null,
        state.selectedRulePrecheckCode !== null
          ? el("pre", { class: "wb-prompt-box wb-mono", style: "margin:0;overflow-x:auto;font-size:11.5px;" }, state.selectedRulePrecheckCode)
          : null,
      )
    : null;

  const runsSection = el(
    "section",
    { class: "wb-stack", style: "gap:8px;" },
    el("h3", { class: "wb-section-title" }, `运行记录 (${runs.length})`),
    runs.length === 0
      ? el("div", { class: "wb-empty-inline" }, el("span", null, "该规则暂无运行记录，可点击上方「立即运行」测试。"))
      : el("div", { class: "wb-timeline" }, ...runs.map((r) => renderRunCard(r, ctrl, false))),
  );

  const body = el(
    "div",
    { class: isSidebar ? "sb-drill-body" : "wb-pane-body", "data-scroll-key": "schedules-detail" },
    el(
      "div",
      { class: "wb-inspector-body" },
      el("h2", { style: "margin:0;font-size:15px;font-weight:600;" }, rule.title),
      metaGrid,
      el(
        "div",
        { class: "wb-row-wrap wb-muted", style: "gap:8px;font-size:11.5px;" },
        el("span", null, `来源：${rule.origin === "agent_inferred" ? "自动跟进推断" : "用户创建"}`),
        el("span", { class: "wb-mono" }, `目录：/workspace/schedules/${rule.id}`),
        rule.stopOnMatch ? el("span", { class: "wb-pill" }, "命中后停止") : null,
        rule.expiresAt ? el("span", { class: "wb-num" }, `过期：${formatIsoTime(rule.expiresAt)}`) : null,
      ),
      promptSection,
      precheckSection,
      runsSection,
    ),
  );

  return el(isSidebar ? "div" : "section", { class: isSidebar ? "sb-drill-wrap" : "wb-pane-right" }, headBar, body);
}

export function renderSchedulesView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const isSidebar = state.surface === "sidebar";
  if (state.snapshot?.status !== "connected") {
    return makeEmptyCenter({
      icon: "clock",
      title: "手机尚未连接",
      description: "连接配对手机后，可查看与控制手机端自动化规则、运行记录与预检脚本，也可通过本地 Agent CLI 向工作区写入规则。",
      action: makeBtn({ label: "前往总览配对", icon: "qrcode", variant: "primary", onClick: () => ctrl.setTab("overview") }),
    });
  }

  const snap = state.schedulesSnapshot;
  if (!snap) {
    const mobileOutdated = Boolean(
      state.error &&
        state.error.includes("ERR_UNKNOWN_METHOD") &&
        state.error.includes("mobile.schedules."),
    );
    return makeEmptyCenter({
      icon: "clock",
      title: mobileOutdated
        ? "手机端尚未升级到自动化桥接版本"
        : state.schedulesLoading
          ? "正在同步自动化配置与运行记录..."
          : "暂无自动化数据",
      description: mobileOutdated
        ? "当前已连接的手机 App 版本还不支持 mobile.schedules.* 管理接口。请更新手机端 App（及内置 orca-bridge 协议）后点击刷新；或先前往「工作区 → schedules」只读查看现有声明文件。"
        : "点击刷新从手机端读取规则配置与最近运行记录。",
      action: mobileOutdated
        ? el(
            "div",
            { class: "wb-row", style: "gap:8px;" },
            makeBtn({ label: "前往工作区查看", icon: "workspace", variant: "subtle", onClick: () => ctrl.setTab("workspace") }),
            makeBtn({ label: "重试同步", icon: "refresh", variant: "primary", onClick: () => void ctrl.schedules.loadSnapshot() }),
          )
        : makeBtn({ label: "立即同步", icon: "refresh", variant: "primary", onClick: () => void ctrl.schedules.loadSnapshot() }),
    });
  }

  const selectedRule = snap.rules.find((r) => r.id === state.selectedScheduleRuleId) ?? null;
  if (isSidebar && state.sidebarDetailOpen && state.scheduleViewMode === "rules" && selectedRule) {
    return renderRuleInspector(selectedRule, snap, state, ctrl, true);
  }

  const searchInput = el("input", {
    type: "search",
    class: "wb-input",
    placeholder: state.scheduleViewMode === "rules" ? "筛选规则标题、ID 或指令..." : "筛选运行记录、摘要或错误...",
    value: state.scheduleSearchQuery,
    "aria-label": "筛选自动化",
    "data-preserve-focus": "schedules-search",
  }) as HTMLInputElement;
  let composing = false;
  searchInput.addEventListener("compositionstart", () => { composing = true; });
  searchInput.addEventListener("compositionend", () => {
    composing = false;
    ctrl.schedules.setSearchQuery(searchInput.value);
  });
  searchInput.addEventListener("input", () => {
    if (!composing) ctrl.schedules.setSearchQuery(searchInput.value);
  });

  const searchWrap = el(
    "div",
    { class: "wb-search-wrap" },
    el("span", { class: "wb-search-icon" }, createIcon("search", 13)),
    searchInput,
    state.scheduleSearchQuery
      ? el("span", { class: "wb-input-clear" }, makeIconBtn({ icon: "x", label: "清空搜索", size: "sm", onClick: () => ctrl.schedules.setSearchQuery("") }))
      : null,
  );

  const actionRow = el(
    "div",
    { class: "wb-row-between", style: "gap:6px;" },
    makeSegmented({ items: VIEW_MODES, activeId: state.scheduleViewMode, onSelect: (m) => ctrl.schedules.setViewMode(m) }),
    el(
      "div",
      { class: "wb-row", style: "gap:4px;" },
      makeBtn({ label: "新建", icon: "plus", variant: "primary", size: "sm", onClick: () => ctrl.schedules.openCreateModal() }),
      makeIconBtn({ icon: "refresh", label: "同步工作区磁盘规则", size: "sm", disabled: state.schedulesLoading, onClick: () => void ctrl.schedules.syncFromDisk() }),
    ),
  );

  if (state.scheduleViewMode === "runs") {
    const runs = filterScheduleRuns(snap.recentRuns, state.scheduleRunFilter, state.scheduleSearchQuery);
    const toolbar = el(
      "div",
      { class: "wb-pane-toolbar" },
      actionRow,
      el("div", { class: "wb-row-between", style: "gap:8px;flex-wrap:wrap;" }, searchWrap, makeSegmented({ items: RUN_FILTERS, activeId: state.scheduleRunFilter, onSelect: (f) => ctrl.schedules.setRunFilter(f) })),
    );
    const body = el(
      "div",
      { class: "wb-stage-scroll", "data-scroll-key": "schedules-runs" },
      renderSettingsBanner(snap),
      runs.length === 0
        ? makeEmptyCenter({ icon: "activity", title: "暂无匹配的运行记录", description: "切换筛选条件，或在规则页手动触发一次立即运行。" })
        : el("div", { class: "wb-timeline" }, ...runs.map((r) => renderRunCard(r, ctrl, true))),
    );
    return el("div", { class: "sb-drill-wrap" }, toolbar, body);
  }

  const filteredRules = filterScheduleRules(snap.rules, state.scheduleRuleFilter, state.scheduleSearchQuery);
  const toolbar = el(
    "div",
    { class: "wb-pane-toolbar" },
    actionRow,
    searchWrap,
    makeSegmented({ items: RULE_FILTERS, activeId: state.scheduleRuleFilter, onSelect: (f) => ctrl.schedules.setRuleFilter(f) }),
  );

  const listBody = el("div", { class: "wb-pane-body", "data-scroll-key": "schedules-list" });
  listBody.appendChild(el("div", { style: "padding:8px 10px 4px;" }, renderSettingsBanner(snap)));
  if (filteredRules.length === 0) {
    listBody.appendChild(
      makeEmptyCenter({
        icon: "clock",
        title: snap.rules.length === 0 ? "还没有自动化规则" : "没有匹配的规则",
        description: snap.rules.length === 0 ? "点击「新建」直接写入手机 /workspace/schedules/，或让本地 Agent 调用 super-looi-bridge CLI 新增规则。" : "尝试切换状态筛选或清空搜索关键词。",
      }),
    );
  } else {
    for (const rule of filteredRules) {
      listBody.appendChild(renderRuleRow(rule, rule.id === state.selectedScheduleRuleId, ctrl));
    }
  }

  if (isSidebar) {
    return el("div", { class: "sb-drill-wrap" }, toolbar, listBody);
  }

  const leftPane = el("aside", { class: "wb-pane-left", style: "--wb-split-left:360px;" }, toolbar, listBody);
  const rightPane = renderRuleInspector(selectedRule, snap, state, ctrl, false);
  return el("div", { class: "wb-split-flush", style: "--wb-split-left:360px;" }, leftPane, rightPane);
}

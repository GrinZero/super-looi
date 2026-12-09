import type { MacAuditEntry, MobileTaskSummary } from "../generated/protocol.js";
import { el, formatRelativeTime, statusMeta } from "./dom.ts";
import { createIcon } from "./icons.ts";
import { renderHostSelector } from "./pairing-modal.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeCopyBtn, makeSegmented } from "./ui-helpers.ts";
import {
  filterAuditLogs,
  formatApprovalMode,
  formatCountdown,
  formatLaneLabel,
  formatTaskState,
  formatTaskTitle,
  isPairingActive,
  shortenId,
  type AuditFilterId,
} from "./view-model.ts";

const AUDIT_FILTERS: ReadonlyArray<{ id: AuditFilterId; label: string }> = [
  { id: "all", label: "全部" },
  { id: "L1", label: "L1" },
  { id: "L2", label: "L2" },
  { id: "DENIED", label: "拦截" },
];

function riskPillClass(risk: MacAuditEntry["risk"]): string {
  if (risk === "DENIED") return "wb-pill-danger";
  if (risk === "L2") return "wb-pill-warning";
  return "wb-pill-accent";
}

function renderAuditSection(state: WorkbenchState, ctrl: WorkbenchController, isSidebar: boolean): HTMLElement {
  const allLogs = state.snapshot?.auditLogs ?? [];
  const filtered = filterAuditLogs(allLogs, state.auditFilter);

  const head = el(
    "div",
    { class: "wb-section-head" },
    el("div", { class: "wb-row" }, el("h2", { class: "wb-section-title" }, "远程控制审计"), el("span", { class: "wb-pill wb-num" }, String(allLogs.length))),
    allLogs.length > 0 ? makeSegmented({ items: AUDIT_FILTERS, activeId: state.auditFilter, onSelect: (f) => ctrl.setAuditFilter(f) }) : null,
  );

  if (allLogs.length === 0) {
    return el(
      "section",
      { class: "wb-stack", style: "gap:8px;" },
      head,
      el("div", { class: "wb-empty-inline" }, el("span", null, "暂无远程调用记录 · L1/L2 安全策略守卫中")),
    );
  }

  if (filtered.length === 0) {
    return el("section", { class: "wb-stack", style: "gap:8px;" }, head, el("div", { class: "wb-empty-inline" }, el("span", null, "当前筛选条件下无审计记录")));
  }

  const list = el("div", { class: "wb-panel-box" });
  const maxShow = isSidebar ? 12 : 8;
  for (const entry of filtered.slice(0, maxShow)) {
    list.appendChild(
      el(
        "div",
        { class: "sb-audit-item" },
        el(
          "div",
          { class: "wb-row-between" },
          el("span", { class: "wb-mono wb-truncate", style: "font-weight:600;" }, entry.method),
          el(
            "div",
            { class: "wb-row", style: "gap:4px;" },
            el("span", { class: `wb-pill ${riskPillClass(entry.risk)}`, style: "height:18px;font-size:10px;" }, entry.risk),
            el("span", { class: `wb-pill ${entry.ok ? "wb-pill-success" : "wb-pill-danger"}`, style: "height:18px;font-size:10px;" }, entry.ok ? "OK" : entry.errorCode ?? "ERR"),
          ),
        ),
        el(
          "div",
          { class: "wb-row-between wb-muted", style: "font-size:11px;" },
          el("span", { class: "wb-truncate" }, entry.summary),
          el("span", { class: "wb-num", style: "flex-shrink:0;" }, formatRelativeTime(entry.timestamp)),
        ),
      ),
    );
  }
  return el("section", { class: "wb-stack", style: "gap:8px;" }, head, list);
}

function renderRecentTaskFeed(
  items: readonly MobileTaskSummary[],
  total: number,
  loading: boolean,
  maxItems: number,
  ctrl: WorkbenchController,
): HTMLElement {
  const head = el(
    "div",
    { class: "wb-section-head" },
    el("div", { class: "wb-row" }, el("h2", { class: "wb-section-title" }, "最近任务动态"), el("span", { class: "wb-pill wb-num" }, String(total))),
    makeBtn({ label: "全部任务", icon: "arrow-right", size: "sm", variant: "ghost", onClick: () => ctrl.setTab("tasks") }),
  );

  if (items.length === 0) {
    return el(
      "section",
      { class: "wb-stack", style: "gap:8px;" },
      head,
      el("div", { class: "wb-empty-inline" }, el("span", null, loading ? "正在同步最近任务..." : "暂无任务执行记录")),
    );
  }

  const box = el("div", { class: "wb-panel-box" });
  for (const item of items.slice(0, maxItems)) {
    const st = formatTaskState(item.state);
    const dotCls = st.tone === "accent" ? "is-accent is-live" : st.tone === "success" ? "is-success" : st.tone === "danger" ? "is-danger" : "is-warning";
    const row = el(
      "button",
      { type: "button", class: "wb-feed-row" },
      el(
        "div",
        { class: "wb-row-between" },
        el(
          "div",
          { class: "wb-row", style: "gap:6px;" },
          el("span", { class: `wb-dot ${dotCls}` }),
          el("span", { class: `wb-pill wb-pill-${st.tone}`, style: "height:18px;font-size:10.5px;" }, st.label),
          el("span", { class: "wb-pill", style: "height:18px;font-size:10.5px;" }, formatLaneLabel(item.lane, item.kind)),
        ),
        el("span", { class: "wb-muted wb-num", style: "font-size:11px;flex-shrink:0;" }, formatRelativeTime(item.updatedAt)),
      ),
      el("div", { class: "wb-task-title" }, formatTaskTitle(item)),
    );
    row.addEventListener("click", () => ctrl.openTaskFromOverview(item.id));
    box.appendChild(row);
  }
  return el("section", { class: "wb-stack", style: "gap:8px;" }, head, box);
}

function renderOnboardingView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot!;
  const isSidebar = state.surface === "sidebar";
  const meta = statusMeta(snap.status);
  const activePairing = isPairingActive(snap.pairing) ? snap.pairing! : null;

  const errorBlock = snap.lastError
    ? el(
        "div",
        { class: "wb-panel-box", style: "padding:10px 12px;border-color:color-mix(in srgb,var(--wb-red) 40%,transparent);background:var(--wb-red-bg);color:var(--wb-red-fg);font-size:12px;" },
        el("strong", null, `${snap.lastError.stage} · ${snap.lastError.code}`),
        el("div", { style: "margin-top:3px;" }, snap.lastError.reason),
      )
    : null;

  const countdown = activePairing ? formatCountdown(activePairing.expiresAt) : null;
  const title = activePairing
    ? "扫码连接 Super LOOI"
    : snap.status === "backgrounded"
      ? "手机端当前处于后台休眠"
      : snap.pairedDevice
        ? `等待 ${snap.pairedDevice.mobileDeviceName} 重连`
        : "连接 Super LOOI 手机端";

  const qrPlate = activePairing
    ? el("div", { class: "wb-qr-plate" }, el("img", { class: "wb-qr-img", src: activePairing.qrDataUrl, alt: "Super LOOI 配对二维码" }))
    : el("div", { class: "wb-empty-icon", style: "width:56px;height:56px;border-radius:14px;" }, createIcon("looi", 26));

  const actionRow = el(
    "div",
    { class: "wb-row-wrap", style: isSidebar ? "justify-content:center;" : undefined },
    activePairing ? makeCopyBtn({ copyKey: "pair-code", text: activePairing.code, label: "复制配对码", variant: "primary", state, ctrl }) : null,
    makeBtn({ label: activePairing ? "刷新配对码" : "生成配对码", icon: "qrcode", variant: activePairing ? "subtle" : "primary", disabled: state.busy, onClick: () => void ctrl.startPairing() }),
    snap.pairedDevice ? makeBtn({ label: "管理已配对设备", variant: "ghost", size: "sm", onClick: () => ctrl.openPairingModal() }) : null,
  );

  const body = el(
    "div",
    { class: "wb-onboard-body", style: isSidebar ? "align-items:center;" : undefined },
    el(
      "div",
      { class: "wb-row-wrap", style: isSidebar ? "justify-content:center;" : undefined },
      el("h2", { class: "wb-onboard-title" }, title),
      el("span", { class: `wb-pill ${meta.toneClass}` }, meta.text),
      activePairing && countdown ? el("span", { class: "wb-pill wb-pill-accent wb-num", "data-pairing-countdown": String(activePairing.expiresAt) }, `剩余 ${countdown.text}`) : null,
    ),
    errorBlock,
    renderHostSelector(state, ctrl),
    activePairing
      ? el(
          "div",
          { class: "wb-stack", style: "gap:8px;width:100%;" },
          el(
            "ol",
            { class: "wb-steps", style: isSidebar ? "text-align:left;" : undefined },
            el("li", null, el("span", { class: "wb-step-num" }, "1"), el("span", null, "在手机端打开 Super LOOI → 设置 → Orca 桥接")),
            el("li", null, el("span", { class: "wb-step-num" }, "2"), el("span", null, "扫描二维码或粘贴下方一次性配对码")),
            el("li", null, el("span", { class: "wb-step-num" }, "3"), el("span", null, "建立端到端 AES-GCM 加密通道")),
          ),
          el("div", { class: "wb-code-box" }, activePairing.code),
          el("div", { class: "wb-muted wb-mono", style: "font-size:11px;" }, `监听 ${activePairing.host}:${activePairing.port} · ${activePairing.deviceName}`),
        )
      : el(
          "p",
          { class: "wb-muted", style: "margin:0;font-size:12.5px;" },
          snap.pairedDevice
            ? `已配对设备：${snap.pairedDevice.mobileDeviceName}（最近活跃 ${formatRelativeTime(snap.pairedDevice.lastSeenAt)}）。回到手机前台后将自动恢复连接，或重新生成配对码。`
            : `本地桥接服务已在 ${snap.advertisedHost}:${snap.listeningPort || "—"} 就绪，生成配对码后即可安全查看手机任务、个人记忆与沙盒文件。`,
        ),
    actionRow,
  );

  if (isSidebar) {
    return el("div", { class: "sb-scroll", "data-scroll-key": "overview" }, el("div", { class: "sb-onboard-card" }, qrPlate, body), snap.auditLogs.length > 0 ? renderAuditSection(state, ctrl, true) : null);
  }
  return el("div", { class: "wb-onboard-wrap", "data-scroll-key": "overview" }, el("div", { class: "wb-stack", style: "width:min(760px,100%);gap:18px;" }, el("div", { class: "wb-onboard" }, qrPlate, body), snap.auditLogs.length > 0 ? renderAuditSection(state, ctrl, false) : null));
}

function renderLanesBox(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const ov = state.overview;
  const fgBusy = Boolean(ov?.lanes.foregroundBusy);
  const bgCount = ov?.lanes.activePluginTasks ?? 0;
  const schedId = ov?.lanes.activeScheduleRunId;

  return el(
    "div",
    { class: "wb-panel-box" },
    el(
      "div",
      { class: "wb-lane-row" },
      el("span", { class: "wb-row" }, el("span", { class: `wb-dot ${fgBusy ? "is-accent is-live" : "is-success"}` }), el("span", null, "前台交互车道")),
      fgBusy && ov?.lanes.foregroundTaskId
        ? makeBtn({ label: shortenId(ov.lanes.foregroundTaskId, 8, 4), size: "sm", variant: "ghost", onClick: () => ctrl.openTaskFromOverview(ov.lanes.foregroundTaskId!) })
        : el("span", { class: "wb-muted" }, fgBusy ? "占用中" : "空闲"),
    ),
    el(
      "div",
      { class: "wb-lane-row" },
      el("span", { class: "wb-row" }, el("span", { class: `wb-dot ${bgCount > 0 ? "is-accent is-live" : ""}` }), el("span", null, "插件后台车道")),
      el("span", { class: "wb-num wb-muted" }, bgCount > 0 ? `${bgCount} 个运行中` : "空闲"),
    ),
    el(
      "div",
      { class: "wb-lane-row" },
      el("span", { class: "wb-row" }, el("span", { class: `wb-dot ${schedId ? "is-accent is-live" : ""}` }), el("span", null, "自动化调度车道")),
      makeBtn({
        label: schedId
          ? `运行中 · ${shortenId(schedId, 8, 4)}`
          : ov?.schedules
            ? `${ov.schedules.active} / ${ov.schedules.total} 规则启用`
            : "查看自动化",
        size: "sm",
        variant: "ghost",
        onClick: () => ctrl.setTab("schedules"),
      }),
    ),
  );
}

function renderConnectedOverview(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot!;
  const ov = state.overview;
  const isSidebar = state.surface === "sidebar";
  const devName = ov?.deviceName || snap.pairedDevice?.mobileDeviceName || "Super LOOI";
  const platform = snap.pairedDevice?.platform ?? "mobile";
  const approval = ov ? formatApprovalMode(ov.approvalMode) : null;
  const tasksTotal = state.tasksPage?.total ?? ov?.tasksTotal ?? 0;

  if (isSidebar) {
    const tasksBtn = el(
      "button",
      { type: "button", class: "sb-kpi", style: "text-align:left;cursor:pointer;" },
      el("div", { class: "sb-kpi-head" }, el("span", { class: "sb-kpi-label" }, "累计任务"), createIcon("arrow-right", 12)),
      el("span", { class: "sb-kpi-val wb-num" }, ov ? String(tasksTotal) : "—"),
      el("span", { class: "sb-kpi-sub", style: "color:var(--wb-blue-fg);" }, ov?.lanes.foregroundBusy ? "前台执行中" : "点击查看任务"),
    );
    tasksBtn.addEventListener("click", () => ctrl.setTab("tasks"));

    const kpiGrid = el(
      "div",
      { class: "sb-kpi-grid" },
      el(
        "div",
        { class: "sb-kpi" },
        el("div", { class: "sb-kpi-head" }, el("span", { class: "sb-kpi-label" }, "已连接设备")),
        el("span", { class: "sb-kpi-val wb-truncate" }, devName),
        el("span", { class: "sb-kpi-sub wb-num" }, `${platform} · ${snap.rttMs !== null ? `${snap.rttMs} ms` : "在线"}`),
      ),
      el(
        "div",
        { class: "sb-kpi" },
        el("div", { class: "sb-kpi-head" }, el("span", { class: "sb-kpi-label" }, "权限与审批"), approval ? el("span", { class: `wb-pill wb-pill-${approval.tone} wb-mono`, style: "height:17px;font-size:10px;" }, approval.tag) : null),
        el("span", { class: "sb-kpi-val wb-truncate" }, approval ? approval.label : "加载中..."),
        el("span", { class: "sb-kpi-sub" }, snap.allowRemoteControl ? "L2 远程调度已开启" : "仅 L1 只读"),
      ),
      tasksBtn,
      el(
        "div",
        { class: "sb-kpi" },
        el("div", { class: "sb-kpi-head" }, el("span", { class: "sb-kpi-label" }, "活跃会话"), ov ? makeCopyBtn({ copyKey: "session", text: ov.activeConversationId, state, ctrl, iconOnly: true, size: "sm" }) : null),
        el("span", { class: "sb-kpi-val wb-mono wb-truncate", style: "font-size:12.5px;" }, ov ? shortenId(ov.activeConversationId, 8, 4) : "—"),
        el("span", { class: "sb-kpi-sub wb-truncate" }, ov?.memoryScopeNote ?? "非语音前台记忆"),
      ),
    );

    return el(
      "div",
      { class: "sb-scroll", "data-scroll-key": "overview" },
      kpiGrid,
      el("section", { class: "wb-stack", style: "gap:6px;" }, el("h2", { class: "wb-section-title" }, "三车道运行态"), renderLanesBox(state, ctrl)),
      renderRecentTaskFeed(state.tasksPage?.items ?? [], tasksTotal, state.tasksLoading, 4, ctrl),
      renderAuditSection(state, ctrl, true),
    );
  }

  const strip = el(
    "section",
    { class: "wb-telemetry-strip" },
    el(
      "div",
      { class: "wb-tel-cell" },
      el("div", { class: "wb-tel-head" }, el("span", { class: "wb-tel-label" }, "已连接设备"), el("span", { class: "wb-pill wb-pill-success wb-num", style: "height:18px;font-size:10.5px;" }, snap.rttMs !== null ? `${snap.rttMs} ms` : "在线")),
      el("div", { class: "wb-tel-val wb-truncate" }, devName),
      el("div", { class: "wb-tel-sub wb-num wb-truncate" }, `${platform} · 活跃于 ${formatRelativeTime(snap.pairedDevice?.lastSeenAt)}`),
    ),
    el(
      "div",
      { class: "wb-tel-cell" },
      el("div", { class: "wb-tel-head" }, el("span", { class: "wb-tel-label" }, "审批与控制"), approval ? el("span", { class: `wb-pill wb-pill-${approval.tone} wb-mono`, style: "height:18px;font-size:10.5px;" }, approval.tag) : null),
      el("div", { class: "wb-tel-val wb-truncate" }, approval ? approval.label : "同步中"),
      el("div", { class: "wb-tel-sub wb-truncate" }, snap.allowRemoteControl ? "L2 远程调度已开启" : "仅 L1 只读观测"),
    ),
    el(
      "div",
      { class: "wb-tel-cell" },
      el("div", { class: "wb-tel-head" }, el("span", { class: "wb-tel-label" }, "累计任务"), makeBtn({ label: "查看", icon: "arrow-right", size: "sm", variant: "ghost", onClick: () => ctrl.setTab("tasks") })),
      el("div", { class: "wb-tel-val wb-num" }, ov ? String(tasksTotal) : "—"),
      el("div", { class: "wb-tel-sub wb-truncate" }, ov?.lanes.foregroundBusy ? "前台正在执行任务" : "当前无阻塞任务"),
    ),
    el(
      "div",
      { class: "wb-tel-cell" },
      el("div", { class: "wb-tel-head" }, el("span", { class: "wb-tel-label" }, "活跃会话"), ov ? makeCopyBtn({ copyKey: "session", text: ov.activeConversationId, state, ctrl, iconOnly: true, size: "sm" }) : null),
      el("div", { class: "wb-tel-val wb-mono wb-truncate", style: "font-size:13px;" }, ov ? shortenId(ov.activeConversationId, 11, 5) : "—"),
      el("div", { class: "wb-tel-sub wb-truncate" }, ov?.memoryScopeNote ?? "Memory 仅非语音前台"),
    ),
  );

  const quickSched = el(
    "button",
    { type: "button", class: "wb-quick-btn" },
    createIcon("clock", 16),
    el("div", { style: "min-width:0;" }, el("div", { style: "font-weight:600;font-size:12.5px;" }, "自动化规则"), el("div", { class: "wb-muted wb-truncate", style: "font-size:11px;" }, ov?.schedules ? `${ov.schedules.active} 启用 / ${ov.schedules.total} 条规则` : "配置与运行记录")),
  );
  quickSched.addEventListener("click", () => ctrl.setTab("schedules"));

  const quickMem = el(
    "button",
    { type: "button", class: "wb-quick-btn" },
    createIcon("memory", 16),
    el("div", { style: "min-width:0;" }, el("div", { style: "font-weight:600;font-size:12.5px;" }, "个人记忆"), el("div", { class: "wb-muted wb-truncate", style: "font-size:11px;" }, "/home/agent/memory")),
  );
  quickMem.addEventListener("click", () => ctrl.setTab("memory"));

  const quickWs = el(
    "button",
    { type: "button", class: "wb-quick-btn" },
    createIcon("workspace", 16),
    el("div", { style: "min-width:0;" }, el("div", { style: "font-weight:600;font-size:12.5px;" }, "沙盒工作区"), el("div", { class: "wb-muted wb-truncate", style: "font-size:11px;" }, "/workspace · ≤ 64 MiB")),
  );
  quickWs.addEventListener("click", () => ctrl.setTab("workspace"));

  const leftCol = el(
    "div",
    { class: "wb-cockpit-col" },
    renderRecentTaskFeed(state.tasksPage?.items ?? [], tasksTotal, state.tasksLoading, 8, ctrl),
  );

  const rightCol = el(
    "div",
    { class: "wb-cockpit-col" },
    el(
      "section",
      { class: "wb-stack", style: "gap:8px;" },
      el("div", { class: "wb-section-head" }, el("h2", { class: "wb-section-title" }, "三车道实时监视"), makeBtn({ label: "刷新", icon: "refresh", size: "sm", variant: "ghost", onClick: () => void ctrl.refreshCurrent() })),
      renderLanesBox(state, ctrl),
    ),
    renderAuditSection(state, ctrl, false),
    el("section", { class: "wb-stack", style: "gap:8px;" }, el("h2", { class: "wb-section-title" }, "快捷浏览"), el("div", { class: "wb-quick-grid" }, quickSched, quickMem, quickWs)),
  );

  return el("div", { class: "wb-stage-scroll", "data-scroll-key": "overview" }, strip, el("div", { class: "wb-cockpit" }, leftCol, rightCol));
}

export function renderOverviewView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  if (!state.snapshot) {
    return el("div", { class: "wb-empty-center" }, el("p", { class: "wb-muted" }, "正在连接本地桥接 Worker..."));
  }
  if (state.snapshot.status !== "connected") {
    return renderOnboardingView(state, ctrl);
  }
  return renderConnectedOverview(state, ctrl);
}

import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { copyTextToClipboard, el, formatRelativeTime, statusMeta } from "./dom.ts";

function buildKvList(rows: ReadonlyArray<{ label: string; value: string; mono?: boolean }>): HTMLElement {
  const dl = el("dl", { class: "wb-kv" });
  for (const row of rows) {
    dl.appendChild(el("dt", null, row.label));
    dl.appendChild(el("dd", row.mono ? { class: "wb-mono" } : null, row.value));
  }
  return dl;
}

function renderPairingAndConnectionCard(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot;
  if (!snap) {
    return el("div", { class: "wb-card" }, el("p", { class: "wb-muted" }, "正在等待 Worker 返回连接态..."));
  }

  const meta = statusMeta(snap.status);
  const card = el(
    "section",
    { class: "wb-card" },
    el(
      "div",
      { class: "wb-card-head" },
      el(
        "div",
        null,
        el("h2", { class: "wb-card-title" }, "连接与配对"),
        el("p", { class: "wb-card-desc wb-mono" }, `监听 ${snap.advertisedHost}:${snap.listeningPort || "—"}`),
      ),
      el(
        "div",
        { class: "wb-row" },
        el("span", { class: `wb-badge ${meta.toneClass}` }, meta.text),
        snap.rttMs !== null ? el("span", { class: "wb-badge" }, `${snap.rttMs} ms`) : null,
      ),
    ),
  );

  const actions = el(
    "div",
    { class: "wb-row" },
    el(
      "button",
      {
        type: "button",
        class: "wb-btn wb-btn-primary",
        disabled: state.busy,
        id: "wb-btn-pair",
      },
      snap.pairing ? "刷新配对码" : "生成配对码",
    ),
    snap.status === "connected"
      ? el("button", { type: "button", class: "wb-btn", disabled: state.busy, id: "wb-btn-disconnect" }, "断开连接")
      : null,
    snap.pairedDevice
      ? el("button", { type: "button", class: "wb-btn wb-btn-danger", disabled: state.busy, id: "wb-btn-unpair" }, "解绑手机")
      : null,
  );

  actions.querySelector("#wb-btn-pair")?.addEventListener("click", () => void ctrl.startPairing());
  actions.querySelector("#wb-btn-disconnect")?.addEventListener("click", () => void ctrl.disconnect());
  actions.querySelector("#wb-btn-unpair")?.addEventListener("click", () => void ctrl.unpair());
  card.appendChild(actions);

  if (snap.lastError) {
    card.appendChild(
      el(
        "div",
        { class: "wb-callout wb-callout-danger" },
        el("div", { class: "wb-callout-title" }, `最近错误 · ${snap.lastError.stage} (${snap.lastError.code})`),
        el("div", { class: "wb-callout-body" }, snap.lastError.reason),
      ),
    );
  }

  if (snap.pairing) {
    const copiedRecently = state.copiedAt !== null && Date.now() - state.copiedAt < 3000;
    const copyBtn = el(
      "button",
      { type: "button", class: "wb-btn wb-btn-sm", id: "wb-btn-copy-pair" },
      copiedRecently ? "已复制配对码" : "一键复制配对码",
    );
    copyBtn.addEventListener("click", async () => {
      await copyTextToClipboard(snap.pairing!.code);
      ctrl.markCopied();
    });

    card.appendChild(
      el(
        "div",
        { class: "wb-qr-panel" },
        el("img", {
          class: "wb-qr-img",
          src: snap.pairing.qrDataUrl,
          alt: "Super LOOI 手机端配对二维码",
        }),
        el(
          "div",
          { class: "wb-stack", style: "flex:1;min-width:220px;" },
          el("div", { class: "wb-row-between" }, el("strong", null, "扫描二维码或复制配对码"), copyBtn),
          el("div", { class: "wb-code-box" }, snap.pairing.code),
          buildKvList([
            { label: "配对地址", value: `${snap.pairing.host}:${snap.pairing.port}`, mono: true },
            { label: "Mac 主机", value: snap.pairing.deviceName },
            { label: "过期时间", value: new Date(snap.pairing.expiresAt).toLocaleTimeString() },
          ]),
        ),
      ),
    );
  }

  if (snap.pairedDevice) {
    card.appendChild(
      buildKvList([
        { label: "已配对设备", value: snap.pairedDevice.mobileDeviceName },
        { label: "手机平台", value: snap.pairedDevice.platform },
        { label: "允许远程 L2 调度", value: snap.allowRemoteControl ? "已开启" : "已关闭（仅只读 L1）" },
        { label: "最近活跃", value: formatRelativeTime(snap.pairedDevice.lastSeenAt) },
      ]),
    );
  } else {
    card.appendChild(
      buildKvList([
        { label: "远程 L2 调度开关", value: snap.allowRemoteControl ? "已开启" : "已关闭（仅只读 L1）" },
      ]),
    );
  }

  return card;
}

function renderMobileRuntimeCard(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot;
  const overview = state.overview;
  const refreshBtn = el("button", { type: "button", class: "wb-btn wb-btn-sm", id: "wb-btn-refresh-overview" }, "刷新运行态");
  refreshBtn.addEventListener("click", () => void ctrl.loadOverview());

  const card = el(
    "section",
    { class: "wb-card" },
    el(
      "div",
      { class: "wb-card-head" },
      el(
        "div",
        null,
        el("h2", { class: "wb-card-title" }, "Mobile Runtime 运行态"),
        el("p", { class: "wb-card-desc" }, "Super LOOI 审批模式与三车道实时占用"),
      ),
      snap?.status === "connected" ? refreshBtn : null,
    ),
  );

  if (snap?.status !== "connected") {
    card.appendChild(
      el(
        "div",
        { class: "wb-empty" },
        el("h3", null, "尚未连接手机"),
        el("p", null, "在手机端 Super LOOI「Orca 桥接」设置中扫码或粘贴配对码即可建立端到端加密通道。"),
      ),
    );
    return card;
  }

  if (!overview) {
    card.appendChild(el("p", { class: "wb-muted" }, "正在拉取手机运行态..."));
    return card;
  }

  card.appendChild(
    buildKvList([
      { label: "手机设备", value: overview.deviceName },
      { label: "审批模式 (只读)", value: overview.approvalMode, mono: true },
      { label: "活跃会话", value: overview.activeConversationId, mono: true },
      {
        label: "前台交互车道",
        value: overview.lanes.foregroundBusy ? `占用 (${overview.lanes.foregroundTaskId ?? "运行中"})` : "空闲",
      },
      { label: "插件后台车道", value: `${overview.lanes.activePluginTasks} 个后台任务运行中` },
      {
        label: "自动化调度车道",
        value: overview.lanes.activeScheduleRunId ? `执行中 (${overview.lanes.activeScheduleRunId})` : "空闲",
      },
      { label: "累计任务数", value: String(overview.tasksTotal) },
      { label: "Memory 范围", value: overview.memoryScopeNote },
    ]),
  );

  return card;
}

function renderAuditTableCard(state: WorkbenchState): HTMLElement {
  const logs = state.snapshot?.auditLogs ?? [];
  const card = el(
    "section",
    { class: "wb-card" },
    el(
      "div",
      { class: "wb-card-head" },
      el(
        "div",
        null,
        el("h2", { class: "wb-card-title" }, "最近 Mac 控制审计日志"),
        el("p", { class: "wb-card-desc" }, "手机端远程调用本机 Orca 能力与策略拦截全量记录"),
      ),
      el("span", { class: "wb-badge" }, `${logs.length} 条记录`),
    ),
  );

  if (logs.length === 0) {
    card.appendChild(el("div", { class: "wb-empty" }, el("p", null, "暂无远程调用审计记录")));
    return card;
  }

  const tbody = el("tbody");
  for (const entry of logs.slice(0, 30)) {
    const riskBadgeClass =
      entry.risk === "DENIED" ? "wb-badge-danger" : entry.risk === "L2" ? "wb-badge-warning" : "wb-badge-accent";
    const resultBadgeClass = entry.ok ? "wb-badge-success" : "wb-badge-danger";
    tbody.appendChild(
      el(
        "tr",
        null,
        el("td", { class: "wb-mono" }, entry.method),
        el("td", null, el("span", { class: `wb-badge ${riskBadgeClass}` }, entry.risk)),
        el(
          "td",
          null,
          el("span", { class: `wb-badge ${resultBadgeClass}` }, entry.ok ? "OK" : entry.errorCode ?? "ERR"),
        ),
        el("td", null, entry.summary),
        el("td", { class: "wb-muted" }, formatRelativeTime(entry.timestamp)),
      ),
    );
  }

  const table = el(
    "div",
    { class: "wb-table-wrap" },
    el(
      "table",
      { class: "wb-table" },
      el(
        "thead",
        null,
        el("tr", null, el("th", null, "方法"), el("th", null, "分级"), el("th", null, "结果"), el("th", null, "摘要"), el("th", null, "时间")),
      ),
      tbody,
    ),
  );
  card.appendChild(table);
  return card;
}

export function renderOverviewView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  return el(
    "div",
    { class: "wb-stack" },
    el(
      "div",
      { class: "wb-grid-2" },
      renderPairingAndConnectionCard(state, ctrl),
      renderMobileRuntimeCard(state, ctrl),
    ),
    renderAuditTableCard(state),
  );
}

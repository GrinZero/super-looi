import { toggleBrowserColorScheme } from "./browser-host.ts";
import { copyTextToClipboard, el, statusMeta } from "./dom.ts";
import { createIcon, type IconId } from "./icons.ts";
import { renderPairingModal } from "./pairing-modal.ts";
import { renderScheduleFormModal } from "./schedule-modal.ts";
import type { WorkbenchController, WorkbenchState, WorkbenchTabId } from "./sync.ts";
import { makeBtn, makeIconBtn, replaceSlotPreservingFocus } from "./ui-helpers.ts";

export interface NavItemDef {
  readonly id: WorkbenchTabId;
  readonly label: string;
  readonly icon: IconId;
  readonly kbd: string;
}

export const WORKBENCH_NAV_ITEMS: readonly NavItemDef[] = [
  { id: "overview", label: "总览", icon: "overview", kbd: "⌘1" },
  { id: "embodied", label: "具身", icon: "eye", kbd: "⌘2" },
  { id: "tasks", label: "任务", icon: "tasks", kbd: "⌘3" },
  { id: "schedules", label: "自动化", icon: "clock", kbd: "⌘4" },
  { id: "memory", label: "记忆", icon: "memory", kbd: "⌘5" },
  { id: "workspace", label: "工作区", icon: "workspace", kbd: "⌘6" },
  { id: "phone", label: "手机操控", icon: "phone", kbd: "⌘7" },
];

export interface MountedShell {
  readonly stage: HTMLElement;
  updateChrome(state: WorkbenchState): void;
  updateModal(state: WorkbenchState): void;
  dispose(): void;
}

export function createWorkbenchShell(root: HTMLElement, ctrl: WorkbenchController): MountedShell {
  const statusDot = el("span", { class: "wb-dot" });
  const statusLabel = el("span", { class: "wb-truncate" }, "初始化");
  const statusPill = el("span", { class: "wb-pill wb-num" }, statusDot, statusLabel);

  const navBtns = new Map<WorkbenchTabId, { btn: HTMLButtonElement; badge: HTMLSpanElement }>();
  const nav = el("nav", { class: "wb-cmd-tabs", "aria-label": "工作台主导航" });
  for (const item of WORKBENCH_NAV_ITEMS) {
    const badge = el("span", { class: "wb-pill wb-num", style: "display:none;height:17px;font-size:10.5px;padding:0 5px;" });
    const btn = el(
      "button",
      { type: "button", class: "wb-cmd-tab", title: `${item.label} (${item.kbd})` },
      createIcon(item.icon, 14),
      el("span", null, item.label),
      badge,
    );
    btn.addEventListener("click", () => ctrl.setTab(item.id));
    navBtns.set(item.id, { btn, badge });
    nav.appendChild(btn);
  }

  const endpointText = el("span", { class: "wb-num" }, "—:—");
  const endpointIconSlot = el("span", { style: "display:inline-flex;flex-shrink:0;" }, createIcon("copy", 11));
  const endpointBtn = el(
    "button",
    { type: "button", class: "wb-cmd-endpoint", title: "点击复制桥接地址" },
    endpointText,
    endpointIconSlot,
  );
  endpointBtn.addEventListener("click", () => {
    const snap = ctrl.getState().snapshot;
    if (!snap) return;
    void copyTextToClipboard(`${snap.advertisedHost}:${snap.listeningPort}`).then((ok) => {
      if (ok) ctrl.markCopiedKey("endpoint");
    });
  });

  const pairSlot = el("div", { class: "wb-row", style: "gap:6px;" });
  const isBrowserHost = typeof document !== "undefined" && document.documentElement.dataset.host === "browser";
  let lastThemeBtnScheme: "light" | "dark" | "" = "";
  const themeBtn = isBrowserHost
    ? makeIconBtn({
        icon: "sun",
        label: "切换浅色/深色主题",
        size: "sm",
        onClick: () => {
          toggleBrowserColorScheme(ctrl.getState().colorScheme);
        },
      })
    : null;
  const refreshBtn = makeIconBtn({
    icon: "refresh",
    label: "刷新当前视图",
    size: "sm",
    onClick: () => void ctrl.refreshCurrent(),
  });

  const cmdbar = el(
    "header",
    { class: "wb-cmdbar" },
    el(
      "div",
      { class: "wb-cmd-left" },
      el("div", { class: "wb-cmd-brand" }, createIcon("looi", 15), el("span", null, "Super LOOI")),
      statusPill,
    ),
    nav,
    el("div", { class: "wb-cmd-right" }, endpointBtn, pairSlot, themeBtn, refreshBtn),
  );

  const alertText = el("span", { class: "wb-truncate" });
  const alertClose = makeIconBtn({
    icon: "x",
    label: "关闭错误提示",
    size: "sm",
    onClick: () => ctrl.dismissError(),
  });
  const alertStrip = el(
    "div",
    { class: "wb-alert-strip", style: "display:none;" },
    el("div", { class: "wb-row", style: "min-width:0;" }, createIcon("alert", 14), alertText),
    alertClose,
  );

  const stage = el("div", { class: "wb-stage" });
  const modalSlot = el("div");

  const shell = el("div", { class: "wb-shell" }, cmdbar, alertStrip, stage, modalSlot);
  root.replaceChildren(shell);

  let lastPairBtnKey = "";
  let lastModalKey = "";

  return {
    stage,
    updateChrome(state: WorkbenchState) {
      const snap = state.snapshot;
      const meta = statusMeta(snap?.status);
      statusDot.className = `wb-dot ${meta.dotClass}`;
      statusPill.className = `wb-pill wb-num ${meta.toneClass}`;

      if (!snap) {
        statusLabel.textContent = "加载中";
      } else if (snap.status === "connected") {
        const dev = state.overview?.deviceName || snap.pairedDevice?.mobileDeviceName || "在线";
        statusLabel.textContent = snap.rttMs !== null ? `${dev} · ${snap.rttMs} ms` : dev;
      } else {
        statusLabel.textContent = meta.text;
      }

      const activeCount =
        (state.overview?.lanes.foregroundBusy ? 1 : 0) + (state.overview?.lanes.activePluginTasks ?? 0);
      const tasksTotal = state.tasksPage?.total ?? state.overview?.tasksTotal;

      const schedActive =
        state.schedulesSnapshot
          ? state.schedulesSnapshot.rules.filter((r) => r.state === "running" || (r.state === "active" && r.enabled)).length
          : state.overview?.schedules?.active;
      const schedRunning =
        state.schedulesSnapshot
          ? state.schedulesSnapshot.rules.filter((r) => r.state === "running").length
          : (state.overview?.schedules?.running ?? 0);

      for (const item of WORKBENCH_NAV_ITEMS) {
        const ref = navBtns.get(item.id)!;
        const active = state.activeTab === item.id;
        ref.btn.className = `wb-cmd-tab${active ? " is-active" : ""}`;
        if (active) ref.btn.setAttribute("aria-current", "page");
        else ref.btn.removeAttribute("aria-current");

        if (item.id === "tasks" && tasksTotal !== undefined && snap?.status === "connected") {
          ref.badge.style.display = "inline-flex";
          ref.badge.className = `wb-pill wb-num${activeCount > 0 ? " wb-pill-accent" : ""}`;
          ref.badge.textContent = activeCount > 0 ? `${activeCount} 运行` : String(tasksTotal);
        } else if (item.id === "schedules" && schedActive !== undefined && snap?.status === "connected") {
          ref.badge.style.display = "inline-flex";
          ref.badge.className = `wb-pill wb-num${schedRunning > 0 ? " wb-pill-accent" : ""}`;
          ref.badge.textContent = schedRunning > 0 ? `${schedRunning} 运行` : String(schedActive);
        } else {
          ref.badge.style.display = "none";
        }
      }

      const epCopied = state.copiedKey === "endpoint";
      endpointText.textContent = epCopied
        ? "已复制"
        : snap
          ? `${snap.advertisedHost}:${snap.listeningPort || "—"}`
          : "—:—";
      endpointIconSlot.replaceChildren(createIcon(epCopied ? "check" : "copy", 11));
      refreshBtn.disabled = state.busy;

      if (themeBtn && state.colorScheme !== lastThemeBtnScheme) {
        lastThemeBtnScheme = state.colorScheme;
        const themeLabel = state.colorScheme === "dark" ? "切换为浅色主题" : "切换为深色主题";
        themeBtn.title = themeLabel;
        themeBtn.setAttribute("aria-label", themeLabel);
        themeBtn.replaceChildren(createIcon(state.colorScheme === "dark" ? "sun" : "moon", 13));
      }

      const pairKey = `${snap?.status ?? ""}|${state.busy}`;
      if (pairKey !== lastPairBtnKey) {
        lastPairBtnKey = pairKey;
        pairSlot.replaceChildren(
          makeBtn({
            label: snap?.status === "connected" ? "管理设备" : "扫码配对",
            icon: "qrcode",
            variant: snap?.status === "connected" ? "subtle" : "primary",
            size: "sm",
            onClick: () => ctrl.openPairingModal(),
          }),
        );
      }

      if (state.error) {
        alertStrip.style.display = "flex";
        alertText.textContent = state.error;
      } else {
        alertStrip.style.display = "none";
      }
    },
    updateModal(state: WorkbenchState) {
      const snap = state.snapshot;
      const hostsKey = (snap?.availableHosts ?? []).map((h) => `${h.address}:${h.interfaceName}:${h.kind}`).join(",");
      const schedFormKey = state.scheduleFormDraft
        ? `sched|${state.scheduleFormDraft.mode}|${state.scheduleFormDraft.editingRuleId ?? ""}|${state.scheduleFormDraft.triggerKind}|${state.scheduleFormDraft.executionPolicy}|${state.scheduleFormDraft.enabled}|${state.scheduleFormDraft.stopOnMatch}|${state.scheduleFormDraft.precheckEnabled}|${state.scheduleFormDraft.precheckRuntime}|${state.scheduleFormError ?? ""}|${state.scheduleFormSubmitting}`
        : "";
      const modalKey = state.scheduleFormDraft
        ? schedFormKey
        : state.pairingModalOpen
          ? `open|${snap?.status}|${snap?.advertisedHost ?? ""}|${snap?.advertisedHostMode ?? ""}|${snap?.bindHost ?? ""}|${hostsKey}|${state.customHostEditing}|${state.error ?? ""}|${snap?.pairing?.code ?? ""}|${snap?.pairedDevice?.mobileDeviceId ?? ""}|${state.unpairConfirming}|${state.busy}|${state.copiedKey === "pair-code"}`
          : "closed";
      if (modalKey === lastModalKey) return;
      lastModalKey = modalKey;
      const node = state.scheduleFormDraft ? renderScheduleFormModal(state, ctrl) : renderPairingModal(state, ctrl);
      replaceSlotPreservingFocus(modalSlot, node);
    },
    dispose() {
      root.replaceChildren();
    },
  };
}

import { el, statusMeta } from "./dom.ts";
import { createIcon } from "./icons.ts";
import { renderPairingModal } from "./pairing-modal.ts";
import { renderScheduleFormModal } from "./schedule-modal.ts";
import { WORKBENCH_NAV_ITEMS, type MountedShell } from "./shell.ts";
import type { WorkbenchController, WorkbenchState, WorkbenchTabId } from "./sync.ts";
import { makeIconBtn, replaceSlotPreservingFocus } from "./ui-helpers.ts";

export function createSidebarShell(root: HTMLElement, ctrl: WorkbenchController): MountedShell {
  const statusDot = el("span", { class: "wb-dot", style: "width:6px;height:6px;box-shadow:none;" });
  const statusLabel = el("span", null, "未配对");
  const statusPill = el("span", { class: "wb-pill wb-num" }, statusDot, statusLabel);

  const openWorkbenchBtn = makeIconBtn({
    icon: "external-link",
    label: "在中间栏打开大屏工作台",
    size: "sm",
    onClick: () => void ctrl.openCenterWorkbench(),
  });
  const qrBtn = makeIconBtn({
    icon: "qrcode",
    label: "设备配对与管理",
    size: "sm",
    onClick: () => ctrl.openPairingModal(),
  });
  const refreshBtn = makeIconBtn({
    icon: "refresh",
    label: "刷新",
    size: "sm",
    onClick: () => void ctrl.refreshCurrent(),
  });

  const header = el(
    "header",
    { class: "sb-header" },
    el(
      "div",
      { class: "sb-brand" },
      createIcon("looi", 15),
      el("span", null, "Super LOOI"),
      statusPill,
    ),
    el("div", { class: "wb-row", style: "gap:2px;" }, openWorkbenchBtn, qrBtn, refreshBtn),
  );

  const tabRefs = new Map<WorkbenchTabId, { btn: HTMLButtonElement; count: HTMLSpanElement }>();
  const tabsBar = el("nav", { class: "sb-tabs", "aria-label": "Super LOOI 管理视图" });
  for (const item of WORKBENCH_NAV_ITEMS) {
    const count = el("span", { class: "sb-tab-count", style: "display:none;" });
    const btn = el(
      "button",
      { type: "button", class: "sb-tab" },
      el("span", null, item.label),
      count,
    );
    btn.addEventListener("click", () => ctrl.setTab(item.id));
    tabRefs.set(item.id, { btn, count });
    tabsBar.appendChild(btn);
  }

  const alertText = el("span", { class: "wb-truncate" });
  const alertClose = makeIconBtn({
    icon: "x",
    label: "关闭异常提示",
    size: "sm",
    onClick: () => ctrl.dismissError(),
  });
  const alertStrip = el(
    "div",
    { class: "wb-alert-strip", style: "display:none;padding:6px 10px;" },
    el("div", { class: "wb-row", style: "min-width:0;" }, createIcon("alert", 13), alertText),
    alertClose,
  );

  const stage = el("div", { class: "sb-stage" });

  const footerEp = el("span", { class: "wb-mono wb-truncate" }, "—");
  const footerModeLabel = el("span", null, "大屏工作台 ↗");
  const footerOpenBtn = el(
    "button",
    {
      type: "button",
      class: "sb-footer-link",
      title: "在 Orca 中间栏打开独立大屏工作台",
    },
    footerModeLabel,
  );
  footerOpenBtn.addEventListener("click", () => void ctrl.openCenterWorkbench());
  const footer = el("footer", { class: "sb-footer" }, footerEp, footerOpenBtn);

  const modalSlot = el("div");
  const shell = el("div", { class: "sb-shell" }, header, tabsBar, alertStrip, stage, footer, modalSlot);
  root.replaceChildren(shell);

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
        statusLabel.textContent = snap.rttMs !== null ? `在线 ${snap.rttMs}ms` : "在线";
      } else {
        statusLabel.textContent = meta.text;
      }

      refreshBtn.disabled = state.busy;

      const activeCount =
        (state.overview?.lanes.foregroundBusy ? 1 : 0) + (state.overview?.lanes.activePluginTasks ?? 0);
      const tasksTotal = state.tasksPage?.total ?? state.overview?.tasksTotal;

      const schedActive =
        state.schedulesSnapshot
          ? state.schedulesSnapshot.rules.filter((r) => r.state === "running" || (r.state === "active" && r.enabled)).length
          : state.overview?.schedules?.active;

      for (const item of WORKBENCH_NAV_ITEMS) {
        const ref = tabRefs.get(item.id)!;
        const active = state.activeTab === item.id;
        ref.btn.className = `sb-tab${active ? " is-active" : ""}`;
        if (active) ref.btn.setAttribute("aria-current", "page");
        else ref.btn.removeAttribute("aria-current");

        if (item.id === "tasks" && snap?.status === "connected" && tasksTotal !== undefined) {
          ref.count.style.display = "inline-block";
          ref.count.textContent = activeCount > 0 ? `${activeCount}` : String(tasksTotal);
        } else if (item.id === "schedules" && snap?.status === "connected" && schedActive !== undefined) {
          ref.count.style.display = "inline-block";
          ref.count.textContent = String(schedActive);
        } else {
          ref.count.style.display = "none";
        }
      }

      footerEp.textContent = snap ? `${snap.advertisedHost}:${snap.listeningPort || "—"}` : "—";
      footerModeLabel.textContent =
        snap?.status === "connected"
          ? `${snap.allowRemoteControl ? "L2 已开启" : "仅 L1 只读"} · 大屏 ↗`
          : "大屏工作台 ↗";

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

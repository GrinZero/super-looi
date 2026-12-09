import type { HostAddressKind } from "../panel-contract.js";
import { el, formatRelativeTime, statusMeta } from "./dom.ts";
import { createIcon } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeCopyBtn, makeIconBtn } from "./ui-helpers.ts";
import { formatCountdown, isPairingActive } from "./view-model.ts";

const CUSTOM_HOST_VALUE = "__custom__";

function hostKindLabel(kind: HostAddressKind): string {
  switch (kind) {
    case "lan":
      return "局域网";
    case "tailscale":
      return "Tailscale";
    case "vpn":
      return "VPN / 虚拟网卡";
    default:
      return "其他";
  }
}

export function renderHostSelector(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement | null {
  const snap = state.snapshot;
  if (!snap) return null;

  const candidates = snap.availableHosts ?? [];
  const recommended = candidates.find((c) => c.recommended) ?? candidates[0];
  const currentInList = candidates.some((c) => c.address === snap.advertisedHost);
  const isManualOutsideList = snap.advertisedHostMode === "manual" && !currentInList;
  const showCustomInput = state.customHostEditing || isManualOutsideList;
  const selectedValue = showCustomInput
    ? CUSTOM_HOST_VALUE
    : snap.advertisedHostMode === "auto"
      ? ""
      : snap.advertisedHost;

  const selectEl = el("select", {
    class: "wb-input wb-select",
    "aria-label": "选择配对 IP 地址",
    disabled: state.busy,
  }) as HTMLSelectElement;

  const autoOpt = el(
    "option",
    { value: "" },
    recommended
      ? `自动识别（推荐：${recommended.address} · ${recommended.interfaceName} ${hostKindLabel(recommended.kind)}）`
      : "自动识别",
  ) as HTMLOptionElement;
  selectEl.appendChild(autoOpt);

  for (const cand of candidates) {
    selectEl.appendChild(
      el(
        "option",
        { value: cand.address },
        `${cand.address} · ${cand.interfaceName}（${hostKindLabel(cand.kind)}）`,
      ),
    );
  }
  selectEl.appendChild(el("option", { value: CUSTOM_HOST_VALUE }, "自定义 IP / 主机名…"));
  selectEl.value = selectedValue;

  selectEl.addEventListener("change", () => {
    const val = selectEl.value;
    if (val === CUSTOM_HOST_VALUE) {
      ctrl.setCustomHostEditing(true, snap.advertisedHostMode === "manual" ? snap.advertisedHost : "");
      return;
    }
    ctrl.setCustomHostEditing(false, "");
    void ctrl.setAdvertisedHost(val || null);
  });

  const children: Array<HTMLElement | null> = [
    el(
      "div",
      { class: "wb-row-between", style: "gap:8px;" },
      el("span", { style: "font-size:12px;font-weight:600;" }, "配对地址 (IP)"),
      el(
        "span",
        { class: `wb-pill ${snap.advertisedHostMode === "manual" ? "wb-pill-accent" : ""}` },
        snap.advertisedHostMode === "manual" ? `手动 · ${snap.advertisedHost}` : `自动 · ${snap.advertisedHost}`,
      ),
    ),
    selectEl,
  ];

  if (showCustomInput) {
    const draft = state.customHostEditing ? state.customHostDraft : snap.advertisedHost;
    const inputEl = el("input", {
      class: "wb-input wb-input-plain wb-mono",
      type: "text",
      "data-preserve-focus": "custom-host",
      placeholder: "输入局域网 IP 或主机名，例如 192.168.1.20",
      value: draft,
      disabled: state.busy,
    }) as HTMLInputElement;
    inputEl.addEventListener("input", () => {
      if (!state.customHostEditing) ctrl.setCustomHostEditing(true, inputEl.value);
      else ctrl.setCustomHostDraft(inputEl.value);
    });
    const applyCustom = () => {
      const next = inputEl.value.trim();
      void ctrl.setAdvertisedHost(next || null);
    };
    inputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyCustom();
      }
    });
    children.push(
      el(
        "div",
        { class: "wb-row", style: "gap:6px;" },
        inputEl,
        makeBtn({
          label: "应用",
          variant: "primary",
          size: "sm",
          disabled: state.busy,
          onClick: applyCustom,
        }),
      ),
    );
  }

  if (snap.bindHost && snap.bindHost !== "0.0.0.0" && snap.bindHost !== "::") {
    children.push(
      el(
        "div",
        { class: "wb-muted", style: "font-size:11px;" },
        `当前设置 bindHost 仅监听 ${snap.bindHost}；如需跨网卡切换请将 bindHost 保持为 0.0.0.0。`,
      ),
    );
  }

  return el("div", { class: "wb-host-picker" }, ...children);
}

export function renderPairingModal(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement | null {
  if (!state.pairingModalOpen) return null;

  const snap = state.snapshot;
  const activePairing = snap && isPairingActive(snap.pairing) ? snap.pairing! : null;
  const meta = statusMeta(snap?.status);

  const closeBtn = makeIconBtn({
    icon: "x",
    label: "关闭弹窗",
    size: "sm",
    onClick: () => ctrl.closePairingModal(),
  });

  const bodyChildren: HTMLElement[] = [];
  if (state.error) {
    bodyChildren.push(
      el(
        "div",
        {
          class: "wb-panel-box",
          role: "alert",
          style: "padding:8px 10px;border-color:color-mix(in srgb,var(--wb-red) 45%,transparent);background:var(--wb-red-bg);color:var(--wb-red-fg);font-size:12px;",
        },
        state.error,
      ),
    );
  }
  const hostSelector = renderHostSelector(state, ctrl);
  if (hostSelector) bodyChildren.push(hostSelector);

  if (activePairing) {
    const countdown = formatCountdown(activePairing.expiresAt);
    const countdownBadge = el(
      "span",
      {
        class: `wb-pill wb-num ${countdown.expired ? "wb-pill-danger" : "wb-pill-accent"}`,
        "data-pairing-countdown": String(activePairing.expiresAt),
      },
      `剩余 ${countdown.text}`,
    );

    const qrLayout = el(
      "div",
      {
        class: state.surface === "sidebar" ? "wb-stack" : "wb-row",
        style: state.surface === "sidebar" ? "align-items:center;" : "align-items:flex-start;gap:16px;",
      },
      el(
        "div",
        { class: "wb-qr-plate" },
        el("img", {
          class: "wb-qr-img",
          src: activePairing.qrDataUrl,
          alt: "Super LOOI 配对二维码",
        }),
      ),
      el(
        "div",
        { class: "wb-stack", style: "flex:1;min-width:0;width:100%;" },
        el(
          "div",
          { class: "wb-row-between" },
          el("strong", { style: "font-size:13px;" }, "扫描或复制配对码"),
          countdownBadge,
        ),
        el("div", { class: "wb-code-box" }, activePairing.code),
        el(
          "div",
          { class: "wb-row-between wb-muted", style: "font-size:11.5px;" },
          el("span", { class: "wb-mono wb-truncate" }, `${activePairing.host}:${activePairing.port}`),
          el("span", { class: "wb-truncate" }, activePairing.deviceName),
        ),
        el(
          "div",
          { class: "wb-row" },
          makeCopyBtn({
            copyKey: "pair-code",
            text: activePairing.code,
            label: "复制配对码",
            variant: "primary",
            state,
            ctrl,
          }),
          makeBtn({
            label: "刷新配对码",
            icon: "refresh",
            variant: "subtle",
            size: "sm",
            disabled: state.busy,
            onClick: () => void ctrl.startPairing(),
          }),
        ),
      ),
    );
    bodyChildren.push(qrLayout);
  } else {
    bodyChildren.push(
      el(
        "div",
        { class: "wb-stack", style: "align-items:flex-start;padding:6px 0;" },
        el(
          "p",
          { class: "wb-muted", style: "margin:0;font-size:12.5px;" },
          snap?.pairedDevice
            ? "当前配对码已过期或尚未生成。如需重新配对其他手机，可点击下方生成新的一次性配对码。"
            : "生成一次性端到端加密配对码，并在手机端 Super LOOI「Orca 桥接」设置中扫码或粘贴连接。",
        ),
        makeBtn({
          label: "生成配对码",
          icon: "qrcode",
          variant: "primary",
          disabled: state.busy,
          onClick: () => void ctrl.startPairing(),
        }),
      ),
    );
  }

  let foot: HTMLElement | null = null;
  if (snap?.pairedDevice) {
    const dev = snap.pairedDevice;
    const actionRow = el("div", { class: "wb-row-between" });
    actionRow.appendChild(
      el(
        "div",
        { class: "wb-row", style: "min-width:0;" },
        el("span", { class: `wb-dot ${meta.dotClass}` }),
        el("span", { class: "wb-truncate", style: "font-weight:600;font-size:12.5px;" }, dev.mobileDeviceName),
        el("span", { class: "wb-pill" }, dev.platform),
        el("span", { class: "wb-muted wb-num", style: "font-size:11px;" }, formatRelativeTime(dev.lastSeenAt)),
      ),
    );

    const btns = el("div", { class: "wb-row" });
    if (snap.status === "connected") {
      btns.appendChild(
        makeBtn({
          label: "断开",
          icon: "unplug",
          variant: "subtle",
          size: "sm",
          disabled: state.busy,
          onClick: () => void ctrl.disconnect(),
        }),
      );
    }

    if (state.unpairConfirming) {
      btns.appendChild(
        makeBtn({
          label: "确认解绑",
          icon: "trash",
          variant: "danger-soft",
          size: "sm",
          disabled: state.busy,
          onClick: () => void ctrl.unpair(),
        }),
      );
      btns.appendChild(
        makeBtn({
          label: "取消",
          variant: "ghost",
          size: "sm",
          disabled: state.busy,
          onClick: () => ctrl.setUnpairConfirming(false),
        }),
      );
    } else {
      btns.appendChild(
        makeBtn({
          label: "解绑",
          icon: "trash",
          variant: "ghost",
          size: "sm",
          disabled: state.busy,
          onClick: () => ctrl.setUnpairConfirming(true),
        }),
      );
    }
    actionRow.appendChild(btns);
    foot = el("div", { class: "wb-modal-foot" }, actionRow);
  }

  const dialog = el(
    "div",
    { class: "wb-modal", role: "dialog", "aria-modal": "true", "aria-label": "设备与配对管理" },
    el(
      "div",
      { class: "wb-modal-head" },
      el("div", { class: "wb-row" }, createIcon("qrcode", 15), el("h2", { class: "wb-modal-title" }, "设备与配对管理")),
      closeBtn,
    ),
    el("div", { class: "wb-modal-body" }, ...bodyChildren),
    foot,
  );
  dialog.addEventListener("click", (ev) => ev.stopPropagation());

  const backdrop = el("div", { class: "wb-modal-backdrop" }, dialog);
  backdrop.addEventListener("click", () => ctrl.closePairingModal());
  return backdrop;
}

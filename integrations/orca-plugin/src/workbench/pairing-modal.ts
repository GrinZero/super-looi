import { el, formatRelativeTime, statusMeta } from "./dom.ts";
import { createIcon } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeCopyBtn, makeIconBtn } from "./ui-helpers.ts";
import { formatCountdown, isPairingActive } from "./view-model.ts";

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

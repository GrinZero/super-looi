import { copyTextToClipboard, el, formatBytes } from "./dom.ts";
import { createIcon, type IconId } from "./icons.ts";
import type { DownloadStatusState, WorkbenchController, WorkbenchState } from "./sync.ts";
import { splitBreadcrumbs } from "./view-model.ts";

export function makeBtn(options: {
  label: string;
  icon?: IconId;
  variant?: "primary" | "subtle" | "ghost" | "danger-soft" | "default";
  size?: "sm" | "md";
  disabled?: boolean;
  active?: boolean;
  title?: string;
  id?: string;
  onClick: () => void;
}): HTMLButtonElement {
  const variantCls =
    options.variant === "primary"
      ? " wb-btn-primary"
      : options.variant === "subtle"
        ? " wb-btn-subtle"
        : options.variant === "ghost"
          ? " wb-btn-ghost"
          : options.variant === "danger-soft"
            ? " wb-btn-danger-soft"
            : "";
  const sizeCls = options.size === "sm" ? " wb-btn-sm" : "";
  const activeCls = options.active ? " is-active" : "";
  const btn = el(
    "button",
    {
      type: "button",
      class: `wb-btn${variantCls}${sizeCls}${activeCls}`,
      disabled: options.disabled,
      title: options.title,
      id: options.id,
    },
    options.icon ? createIcon(options.icon, options.size === "sm" ? 13 : 14) : null,
    el("span", null, options.label),
  );
  btn.addEventListener("click", options.onClick);
  return btn;
}

export function makeIconBtn(options: {
  icon: IconId;
  label: string;
  size?: "sm" | "md";
  disabled?: boolean;
  active?: boolean;
  id?: string;
  onClick: () => void;
}): HTMLButtonElement {
  const cls = `wb-icon-btn${options.size === "sm" ? " wb-icon-btn-sm" : ""}${options.active ? " is-active" : ""}`;
  const btn = el(
    "button",
    {
      type: "button",
      class: cls,
      "aria-label": options.label,
      title: options.label,
      disabled: options.disabled,
      id: options.id,
    },
    createIcon(options.icon, options.size === "sm" ? 13 : 15),
  );
  btn.addEventListener("click", options.onClick);
  return btn;
}

export function makeCopyBtn(options: {
  copyKey: string;
  text: string;
  label?: string;
  copiedLabel?: string;
  state: WorkbenchState;
  ctrl: WorkbenchController;
  variant?: "primary" | "subtle" | "ghost" | "default";
  size?: "sm" | "md";
  iconOnly?: boolean;
}): HTMLButtonElement {
  const isCopied = options.state.copiedKey === options.copyKey;
  const label = isCopied ? (options.copiedLabel ?? "已复制") : (options.label ?? "复制");
  if (options.iconOnly) {
    return makeIconBtn({
      icon: isCopied ? "check" : "copy",
      label,
      size: options.size,
      active: isCopied,
      onClick: () => {
        void copyTextToClipboard(options.text).then((ok) => {
          if (ok) options.ctrl.markCopiedKey(options.copyKey);
        });
      },
    });
  }
  return makeBtn({
    label,
    icon: isCopied ? "check" : "copy",
    variant: options.variant ?? "subtle",
    size: options.size ?? "sm",
    active: isCopied,
    onClick: () => {
      void copyTextToClipboard(options.text).then((ok) => {
        if (ok) options.ctrl.markCopiedKey(options.copyKey);
      });
    },
  });
}

export function makeSegmented<T extends string>(options: {
  items: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  activeId: T;
  onSelect: (id: T) => void;
}): HTMLElement {
  const wrap = el("div", { class: "wb-segmented", role: "tablist" });
  for (const item of options.items) {
    const active = item.id === options.activeId;
    const btn = el(
      "button",
      {
        type: "button",
        role: "tab",
        class: `wb-seg-btn${active ? " is-active" : ""}`,
        "aria-selected": String(active),
      },
      item.label,
    );
    btn.addEventListener("click", () => options.onSelect(item.id));
    wrap.appendChild(btn);
  }
  return wrap;
}

export function makeBreadcrumbs(rootLabel: string, path: string): HTMLElement {
  const parts = splitBreadcrumbs(path);
  const wrap = el("div", { class: "wb-breadcrumbs wb-mono" });
  wrap.appendChild(el("span", { class: "wb-muted" }, rootLabel));
  for (let i = 0; i < parts.length; i++) {
    wrap.appendChild(el("span", { class: "wb-crumb-sep" }, "/"));
    const isLast = i === parts.length - 1;
    wrap.appendChild(
      el(
        "span",
        { class: isLast ? "wb-truncate" : "wb-muted wb-truncate", style: isLast ? "font-weight:600;" : undefined },
        parts[i]!,
      ),
    );
  }
  return wrap;
}

export function makeEmptyCenter(options: {
  icon: IconId;
  title: string;
  description: string;
  action?: HTMLElement | null;
}): HTMLElement {
  return el(
    "div",
    { class: "wb-empty-center" },
    el("div", { class: "wb-empty-icon" }, createIcon(options.icon, 20)),
    el("h3", { class: "wb-empty-title" }, options.title),
    el("p", { class: "wb-empty-desc" }, options.description),
    options.action ?? null,
  );
}

export function makeDownloadBar(dl: DownloadStatusState | null, targetPath: string, ctrl: WorkbenchController): HTMLElement | null {
  if (!dl || dl.path !== targetPath) return null;
  if (dl.status === "downloading") {
    const pct = dl.totalBytes > 0 ? Math.min(100, Math.round((dl.loadedBytes / dl.totalBytes) * 100)) : 0;
    return el(
      "div",
      { class: "wb-panel-box", style: "padding:10px 14px;display:flex;flex-direction:column;gap:7px;" },
      el(
        "div",
        { class: "wb-row-between" },
        el("span", { class: "wb-num", style: "font-size:12px;font-weight:500;" }, `正在从手机分片下载 · ${formatBytes(dl.loadedBytes)} / ${formatBytes(dl.totalBytes)} (${pct}%)`),
        makeBtn({ label: "取消", size: "sm", variant: "ghost", onClick: () => ctrl.cancelDownload() }),
      ),
      el("div", { class: "wb-progress" }, el("div", { class: "wb-progress-bar", style: `width:${pct}%` })),
    );
  }
  if (dl.status === "saved") {
    return el(
      "div",
      { class: "wb-empty-inline", style: "color:var(--wb-green-fg);background:var(--wb-green-bg);border-color:color-mix(in srgb,var(--wb-green) 30%,transparent);" },
      el("span", null, `已保存 ${dl.path.split("/").pop()} 至本地 (${formatBytes(dl.totalBytes)})`),
    );
  }
  if (dl.status === "error") {
    return el(
      "div",
      { class: "wb-empty-inline", style: "color:var(--wb-red-fg);background:var(--wb-red-bg);border-color:color-mix(in srgb,var(--wb-red) 30%,transparent);" },
      el("span", null, dl.error ?? "下载失败"),
    );
  }
  return null;
}

export function replaceSlotPreservingFocus(container: HTMLElement, nextNode: HTMLElement | null): void {
  const activeEl = document.activeElement as (HTMLInputElement | HTMLTextAreaElement) | null;
  const inContainer = Boolean(activeEl && container.contains(activeEl));
  const focusKey = inContainer ? activeEl?.getAttribute("data-preserve-focus") : null;
  const selStart = inContainer && activeEl && "selectionStart" in activeEl ? activeEl.selectionStart : null;
  const selEnd = inContainer && activeEl && "selectionEnd" in activeEl ? activeEl.selectionEnd : null;

  const scrollPositions = new Map<string, number>();
  for (const sc of Array.from(container.querySelectorAll<HTMLElement>("[data-scroll-key]"))) {
    const key = sc.getAttribute("data-scroll-key");
    if (key) scrollPositions.set(key, sc.scrollTop);
  }

  container.replaceChildren(...(nextNode ? [nextNode] : []));

  for (const [key, top] of scrollPositions) {
    const target = container.querySelector<HTMLElement>(`[data-scroll-key="${key}"]`);
    if (target) target.scrollTop = top;
  }

  if (focusKey) {
    const nextInput = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[data-preserve-focus="${focusKey}"]`,
    );
    if (nextInput) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          nextInput.setSelectionRange(selStart, selEnd);
        } catch {
          // Ignore inputs that do not support selection range.
        }
      }
    }
  }
}

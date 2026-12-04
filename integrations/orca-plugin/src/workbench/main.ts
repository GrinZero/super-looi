import { createWorkbenchController, type WorkbenchController, type WorkbenchState, type WorkbenchTabId } from "./sync.ts";
import { el, statusMeta } from "./dom.ts";
import { renderMemoryView } from "./views-memory.ts";
import { renderOverviewView } from "./views-overview.ts";
import { renderTasksView } from "./views-tasks.ts";
import { renderWorkspaceView } from "./views-workspace.ts";

const NAV_ITEMS: ReadonlyArray<{ id: WorkbenchTabId; label: string; subtitle: string }> = [
  { id: "overview", label: "总览与配对", subtitle: "连接、二维码、运行态与审计日志" },
  { id: "tasks", label: "任务", subtitle: "手机端执行历史与在线任务取消" },
  { id: "memory", label: "记忆", subtitle: "非语音前台个人记忆与搜索" },
  { id: "workspace", label: "工作区", subtitle: "/workspace 沙盒文件只读预览" },
];

function applyThemeClass(colorScheme: "light" | "dark"): void {
  document.documentElement.classList.remove("light", "dark");
  document.documentElement.classList.add(colorScheme);
}

function buildRail(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot;
  const meta = statusMeta(snap?.status);
  const hostPort = snap ? `${snap.advertisedHost}:${snap.listeningPort || "—"}` : "初始化中...";

  const nav = el("nav", { class: "wb-nav", "aria-label": "工作台主导航" });
  for (const item of NAV_ITEMS) {
    const badgeText =
      item.id === "tasks" && state.tasksPage ? String(state.tasksPage.total) : null;
    const btn = el(
      "button",
      {
        type: "button",
        class: `wb-nav-item${state.activeTab === item.id ? " is-active" : ""}`,
        "aria-current": state.activeTab === item.id ? "page" : undefined,
      },
      el("span", { class: "wb-nav-left" }, item.label),
      badgeText ? el("span", { class: "wb-badge" }, badgeText) : null,
    );
    btn.addEventListener("click", () => ctrl.setTab(item.id));
    nav.appendChild(btn);
  }

  const pairBtn = el(
    "button",
    { type: "button", class: "wb-btn wb-btn-primary wb-btn-block", disabled: state.busy },
    snap?.pairing ? "刷新配对码" : "生成配对码",
  );
  pairBtn.addEventListener("click", () => void ctrl.startPairing());

  const refreshBtn = el(
    "button",
    { type: "button", class: "wb-btn wb-btn-block", disabled: state.busy },
    "刷新",
  );
  refreshBtn.addEventListener("click", () => void ctrl.refreshCurrent());

  const disconnectBtn = el(
    "button",
    {
      type: "button",
      class: "wb-btn wb-btn-block",
      disabled: state.busy || snap?.status !== "connected",
    },
    "断开连接",
  );
  disconnectBtn.addEventListener("click", () => void ctrl.disconnect());

  return el(
    "aside",
    { class: "wb-rail" },
    el(
      "div",
      { class: "wb-rail-top" },
      el(
        "div",
        { class: "wb-brand" },
        el(
          "div",
          { class: "wb-brand-row" },
          el("h1", { class: "wb-brand-title" }, "Super LOOI"),
          el("span", { class: `wb-badge ${meta.toneClass}` }, meta.text),
        ),
        el(
          "div",
          { class: "wb-row", style: "gap:6px;" },
          snap?.rttMs !== null && snap?.rttMs !== undefined
            ? el("span", { class: "wb-badge" }, `RTT ${snap.rttMs} ms`)
            : null,
          snap?.pairedDevice
            ? el("span", { class: "wb-muted", style: "font-size:11px;" }, snap.pairedDevice.mobileDeviceName)
            : null,
        ),
        el("div", { class: "wb-brand-meta" }, hostPort),
      ),
      nav,
    ),
    el("div", { class: "wb-rail-actions" }, pairBtn, refreshBtn, disconnectBtn),
  );
}

function renderActiveView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  switch (state.activeTab) {
    case "tasks":
      return renderTasksView(state, ctrl);
    case "memory":
      return renderMemoryView(state, ctrl);
    case "workspace":
      return renderWorkspaceView(state, ctrl);
    default:
      return renderOverviewView(state, ctrl);
  }
}

function renderApp(root: HTMLElement, state: WorkbenchState, ctrl: WorkbenchController): void {
  const activeEl = document.activeElement as HTMLInputElement | null;
  const focusKey = activeEl?.getAttribute("data-preserve-focus");
  const selStart = activeEl?.selectionStart ?? null;
  const selEnd = activeEl?.selectionEnd ?? null;

  const scrollPositions = new Map<string, number>();
  for (const elWithScroll of Array.from(root.querySelectorAll<HTMLElement>("[data-scroll-key]"))) {
    const key = elWithScroll.getAttribute("data-scroll-key");
    if (key) scrollPositions.set(key, elWithScroll.scrollTop);
  }

  const navInfo = NAV_ITEMS.find((n) => n.id === state.activeTab) ?? NAV_ITEMS[0]!;
  const main = el(
    "main",
    { class: "wb-main", "data-scroll-key": "wb-main" },
    el(
      "header",
      { class: "wb-header" },
      el(
        "div",
        null,
        el("h2", { class: "wb-header-title" }, navInfo.label),
        el("p", { class: "wb-header-sub" }, navInfo.subtitle),
      ),
      el(
        "div",
        { class: "wb-row" },
        el("span", { class: "wb-badge" }, `${state.docMeta.kind} · v${state.docMeta.version}`),
        el("span", { class: "wb-badge" }, "主区大屏工作台"),
      ),
    ),
    state.error
      ? el(
          "div",
          { class: "wb-callout wb-callout-danger" },
          el("div", { class: "wb-callout-title" }, "操作异常"),
          el("div", { class: "wb-callout-body" }, state.error),
        )
      : null,
    renderActiveView(state, ctrl),
  );

  root.replaceChildren(el("div", { class: "wb-shell" }, buildRail(state, ctrl), main));

  for (const [key, top] of scrollPositions) {
    const target = root.querySelector<HTMLElement>(`[data-scroll-key="${key}"]`);
    if (target) target.scrollTop = top;
  }

  if (focusKey) {
    const nextInput = root.querySelector<HTMLInputElement>(`[data-preserve-focus="${focusKey}"]`);
    if (nextInput) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          nextInput.setSelectionRange(selStart, selEnd);
        } catch {
          // Non-selectable input type.
        }
      }
    }
  }
}

function boot(): void {
  const root = document.getElementById("app");
  if (!root || typeof window === "undefined" || !("orca" in window)) return;

  const ctrl = createWorkbenchController(window.orca);
  const initialScheme = document.documentElement.classList.contains("light") ? "light" : "dark";
  applyThemeClass(initialScheme);

  const unsubscribe = ctrl.subscribe((state) => {
    applyThemeClass(state.colorScheme);
    renderApp(root, state, ctrl);
  });

  window.addEventListener("pagehide", () => {
    unsubscribe();
    ctrl.dispose();
  });

  void ctrl.init({ initialColorScheme: initialScheme });
}

boot();

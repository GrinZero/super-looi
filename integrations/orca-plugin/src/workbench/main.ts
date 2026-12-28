import type { OrcaFrameApi } from "orca/frame";
import { createBrowserHostApi, getInitialBrowserColorScheme } from "./browser-host.ts";
import { createWorkbenchController, type SurfaceMode, type WorkbenchController, type WorkbenchState, type WorkbenchTabId } from "./sync.ts";
import { createWorkbenchShell, type MountedShell } from "./shell.ts";
import { createSidebarShell } from "./sidebar-shell.ts";
import { formatCountdown } from "./view-model.ts";
import { releaseEmbodiedVideo, renderEmbodiedView, updateEmbodiedLiveNodes } from "./views-embodied.ts";
import { renderMemoryView } from "./views-memory.ts";
import { renderOverviewView } from "./views-overview.ts";
import { renderPhone } from "./views-phone.ts";
import { renderSchedulesView } from "./views-schedules.ts";
import { renderTasksView } from "./views-tasks.ts";
import { releaseWorkspaceView, renderWorkspaceView, updateWorkspaceView } from "./views-workspace.ts";

function applyThemeClass(colorScheme: "light" | "dark"): void {
  document.documentElement.classList.remove("light", "dark");
  document.documentElement.classList.add(colorScheme);
}

function applyEditorTypography(state: WorkbenchState): void {
  const typo = state.editorTypography;
  if (!typo) return;
  const rootStyle = document.documentElement.style;
  if (typo.cssFontFamily) rootStyle.setProperty("--wb-editor-font", typo.cssFontFamily);
  if (typo.fontSize > 0) rootStyle.setProperty("--wb-editor-size", `${Math.max(11, Math.min(18, typo.fontSize))}px`);
  if (typo.lineHeight > 0) rootStyle.setProperty("--wb-editor-line-height", String(typo.lineHeight));
}

function renderActiveStage(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  if (state.activeTab !== "embodied") {
    releaseEmbodiedVideo();
  }
  if (state.activeTab !== "workspace") {
    releaseWorkspaceView();
  }
  switch (state.activeTab) {
    case "embodied":
      return renderEmbodiedView(state, ctrl);
    case "tasks":
      return renderTasksView(state, ctrl);
    case "phone":
      return renderPhone(state, ctrl);
    case "schedules":
      return renderSchedulesView(state, ctrl);
    case "memory":
      return renderMemoryView(state, ctrl);
    case "workspace":
      return renderWorkspaceView(state, ctrl);
    default:
      return renderOverviewView(state, ctrl);
  }
}

function computeStageKey(state: WorkbenchState): unknown[] {
  const snap = state.snapshot;
  if (state.activeTab === "workspace") {
    return [
      "workspace",
      state.surface,
      state.surface === "sidebar" ? Boolean(state.sidebarDetailOpen && state.selectedWorkspacePath) : false,
      snap?.status ?? null,
      snap?.pairedDevice?.mobileDeviceId ?? null,
    ];
  }
  const base = [
    state.activeTab,
    state.surface,
    state.sidebarDetailOpen,
    snap?.status ?? null,
    snap?.allowRemoteControl ?? null,
    snap?.pairing?.code ?? null,
    snap?.pairedDevice?.mobileDeviceId ?? null,
    snap?.lastError?.code ?? null,
    state.copiedKey,
  ];
  switch (state.activeTab) {
    case "phone":
      return [...base, state.phone, state.busy, state.error, snap?.pairedDevice?.mobileDeviceName];
    case "overview":
      return [
        ...base,
        snap?.advertisedHost ?? null,
        snap?.advertisedHostMode ?? null,
        snap?.bindHost ?? null,
        (snap?.availableHosts ?? []).map((h) => `${h.address}:${h.interfaceName}:${h.kind}`).join(","),
        state.customHostEditing,
        snap?.auditLogs,
        state.overview,
        state.tasksPage,
        state.tasksLoading,
        state.auditFilter,
        state.busy,
      ];
    case "embodied":
      return [
        ...base,
        state.embodiedStatus,
        state.embodiedServerInfo,
        state.embodiedSnapshotDataUrl,
        state.embodiedSnapshotMeta,
        state.embodiedFacing,
        state.embodiedDimension,
        state.embodiedFps,
        state.embodiedWebRtcState,
        state.embodiedWebRtcReason,
        state.embodiedWebRtcDataChannelOpen,
        state.embodiedSpeakerMuted,
        state.embodiedTalkbackMode,
        state.embodiedTalkbackActive,
        state.embodiedAudioError,
        state.embodiedControlMode,
        state.embodiedDriveSpeed,
        state.embodiedTurnSpeed,
        state.embodiedStepMs,
        state.embodiedActiveDrive,
        state.embodiedKeyboardEnabled,
        state.embodiedLoading,
      ];
    case "tasks":
      return [
        ...base,
        state.tasksPage,
        state.tasksOffset,
        state.taskFilter,
        state.taskSearchQuery,
        state.selectedTaskId,
        state.selectedTaskDetail,
        state.tasksLoading,
      ];
    case "schedules":
      return [
        ...base,
        state.schedulesSnapshot,
        state.scheduleViewMode,
        state.scheduleRuleFilter,
        state.scheduleRunFilter,
        state.scheduleSearchQuery,
        state.selectedScheduleRuleId,
        state.selectedRuleRuns,
        state.selectedRulePrecheckCode,
        state.scheduleDeleteConfirmId,
        state.schedulesLoading,
      ];
    case "memory":
      return [
        ...base,
        state.memoryEntries,
        state.memoryExpanded,
        state.selectedMemoryPath,
        state.selectedMemoryDoc,
        state.memorySearchHits,
        state.memoryLoading,
      ];
  }
}

function keysEqual(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function renderStageWithScroll(stage: HTMLElement, state: WorkbenchState, ctrl: WorkbenchController): void {
  const activeEl = document.activeElement as HTMLInputElement | null;
  const focusKey = activeEl?.getAttribute("data-preserve-focus");
  const selStart = activeEl?.selectionStart ?? null;
  const selEnd = activeEl?.selectionEnd ?? null;

  const scrollPositions = new Map<string, number>();
  for (const elWithScroll of Array.from(stage.querySelectorAll<HTMLElement>("[data-scroll-key]"))) {
    const key = elWithScroll.getAttribute("data-scroll-key");
    if (key) scrollPositions.set(key, elWithScroll.scrollTop);
  }

  stage.replaceChildren(renderActiveStage(state, ctrl));

  for (const [key, top] of scrollPositions) {
    const target = stage.querySelector<HTMLElement>(`[data-scroll-key="${key}"]`);
    if (target) target.scrollTop = top;
  }

  if (focusKey) {
    const nextInput = stage.querySelector<HTMLInputElement>(`[data-preserve-focus="${focusKey}"]`);
    if (nextInput) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          nextInput.setSelectionRange(selStart, selEnd);
        } catch {
          // Ignore non-selectable inputs.
        }
      }
    }
  }
}

function bindKeyboardShortcuts(ctrl: WorkbenchController): () => void {
  const tabs: readonly WorkbenchTabId[] = ["overview", "embodied", "tasks", "schedules", "memory", "workspace", "phone"];
  const pressedDriveKeys = new Set<string>();

  const computeDriveFromKeys = () => {
    const state = ctrl.getState();
    if (
      state.activeTab !== "embodied" ||
      !state.embodiedKeyboardEnabled ||
      state.snapshot?.status !== "connected" ||
      !state.embodiedStatus?.modeActive
    ) {
      if (pressedDriveKeys.size > 0) {
        pressedDriveKeys.clear();
        void ctrl.stopHoldDrive();
      }
      return;
    }
    let speedDir = 0;
    let turnDir = 0;
    if (pressedDriveKeys.has("w") || pressedDriveKeys.has("arrowup")) speedDir += 1;
    if (pressedDriveKeys.has("s") || pressedDriveKeys.has("arrowdown")) speedDir -= 1;
    if (pressedDriveKeys.has("a") || pressedDriveKeys.has("arrowleft")) turnDir += 1;
    if (pressedDriveKeys.has("d") || pressedDriveKeys.has("arrowright")) turnDir -= 1;

    if (speedDir === 0 && turnDir === 0) {
      void ctrl.stopHoldDrive();
      return;
    }
    const speed = speedDir * state.embodiedDriveSpeed;
    const turn = turnDir * (speedDir !== 0 ? Math.round(state.embodiedTurnSpeed * 0.7) : state.embodiedTurnSpeed);
    ctrl.startHoldDrive(speed, turn);
  };

  const isDriveKey = (k: string) =>
    k === "w" ||
    k === "a" ||
    k === "s" ||
    k === "d" ||
    k === "arrowup" ||
    k === "arrowdown" ||
    k === "arrowleft" ||
    k === "arrowright";

  const handler = (ev: KeyboardEvent) => {
    const target = ev.target as HTMLElement | null;
    const inInput = Boolean(
      target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable),
    );
    const state = ctrl.getState();

    if ((ev.metaKey || ev.ctrlKey) && ev.key >= "1" && ev.key <= String(tabs.length)) {
      ev.preventDefault();
      const idx = Number(ev.key) - 1;
      if (tabs[idx]) ctrl.setTab(tabs[idx]!);
      return;
    }

    if (ev.key === "Escape") {
      if (state.scheduleFormDraft) {
        ev.preventDefault();
        ctrl.schedules.closeFormModal();
      } else if (state.pairingModalOpen) {
        ev.preventDefault();
        ctrl.closePairingModal();
      } else if (state.surface === "sidebar" && state.sidebarDetailOpen) {
        ev.preventDefault();
        ctrl.closeSidebarDetail();
      }
      return;
    }

    if (inInput || state.pairingModalOpen || state.scheduleFormDraft) return;

    if (state.activeTab === "embodied" && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      const lower = ev.key.toLowerCase();
      if (lower === "v" && state.embodiedWebRtcState === "connected") {
        ev.preventDefault();
        if (!ev.repeat) {
          void ctrl.startPushToTalk();
        }
        return;
      }
      if (state.embodiedKeyboardEnabled) {
        if (ev.code === "Space" || ev.key === " ") {
          ev.preventDefault();
          pressedDriveKeys.clear();
          void ctrl.stopBody();
          return;
        }
        if (isDriveKey(lower)) {
          ev.preventDefault();
          if (!pressedDriveKeys.has(lower)) {
            pressedDriveKeys.add(lower);
            computeDriveFromKeys();
          }
          return;
        }
        if (!ev.repeat && state.embodiedStatus?.modeActive) {
          const curHead = Math.round(state.embodiedStatus.body.headDegrees ?? 45);
          if (lower === "q") {
            ev.preventDefault();
            void ctrl.sendBodyPulse({ action: "head_set", headDegrees: Math.min(90, curHead + 5) });
            return;
          }
          if (lower === "e") {
            ev.preventDefault();
            void ctrl.sendBodyPulse({ action: "head_set", headDegrees: Math.max(0, curHead - 5) });
            return;
          }
          if (lower === "l") {
            ev.preventDefault();
            void ctrl.sendBodyPulse({ action: state.embodiedStatus.body.lightOn ? "light_off" : "light_on" });
            return;
          }
        }
      }
    }

    if (ev.key === "/") {
      const searchTarget = document.querySelector<HTMLInputElement>(
        '[data-preserve-focus="schedules-search"], [data-preserve-focus="memory-search"], [data-preserve-focus="tasks-search"], [data-preserve-focus="ws-filter"]',
      );
      if (searchTarget) {
        ev.preventDefault();
        searchTarget.focus();
      }
      return;
    }

    if (state.activeTab === "tasks") {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ctrl.selectAdjacentTask(1);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ctrl.selectAdjacentTask(-1);
      }
    }
  };

  const keyupHandler = (ev: KeyboardEvent) => {
    const lower = ev.key.toLowerCase();
    if (lower === "v") {
      void ctrl.stopPushToTalk();
    }
    if (pressedDriveKeys.delete(lower)) {
      computeDriveFromKeys();
    }
  };

  const blurHandler = () => {
    void ctrl.stopPushToTalk();
    if (pressedDriveKeys.size > 0) {
      pressedDriveKeys.clear();
      void ctrl.stopHoldDrive();
    }
  };

  window.addEventListener("keydown", handler);
  window.addEventListener("keyup", keyupHandler);
  window.addEventListener("blur", blurHandler);
  return () => {
    window.removeEventListener("keydown", handler);
    window.removeEventListener("keyup", keyupHandler);
    window.removeEventListener("blur", blurHandler);
  };
}

function readInitialTabFromUrl(): WorkbenchTabId | undefined {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("tab") ?? window.location.hash.replace(/^#/, "");
  if (
    raw === "overview" ||
    raw === "embodied" ||
    raw === "tasks" ||
    raw === "phone" ||
    raw === "schedules" ||
    raw === "memory" ||
    raw === "workspace"
  ) {
    return raw;
  }
  return undefined;
}

function boot(): void {
  const root = document.getElementById("app");
  if (!root || typeof window === "undefined") return;

  const hasOrcaFrame = "orca" in window && Boolean((window as { orca?: OrcaFrameApi }).orca);
  if (!hasOrcaFrame) {
    document.documentElement.dataset.host = "browser";
  }
  const api = hasOrcaFrame ? (window as unknown as { orca: OrcaFrameApi }).orca : createBrowserHostApi();

  const surface: SurfaceMode = document.documentElement.dataset.surface === "sidebar" ? "sidebar" : "workbench";
  const initialTab = readInitialTabFromUrl();
  const ctrl = createWorkbenchController(api, { surface, initialTab });
  const initialScheme = hasOrcaFrame
    ? (document.documentElement.classList.contains("light") ? "light" : "dark")
    : getInitialBrowserColorScheme();
  applyThemeClass(initialScheme);

  const shell: MountedShell =
    surface === "sidebar" ? createSidebarShell(root, ctrl) : createWorkbenchShell(root, ctrl);

  let prevStageKey: unknown[] = [];

  const unsubscribe = ctrl.subscribe((state) => {
    applyThemeClass(state.colorScheme);
    applyEditorTypography(state);
    shell.updateChrome(state);
    shell.updateModal(state);

    const nextKey = computeStageKey(state);
    if (!keysEqual(prevStageKey, nextKey)) {
      prevStageKey = nextKey;
      renderStageWithScroll(shell.stage, state, ctrl);
    } else if (state.activeTab === "embodied") {
      updateEmbodiedLiveNodes(shell.stage, state);
    } else if (state.activeTab === "workspace") {
      updateWorkspaceView(state);
    }
  });

  const countdownTimer = window.setInterval(() => {
    const badges = document.querySelectorAll<HTMLElement>("[data-pairing-countdown]");
    for (const badge of Array.from(badges)) {
      const expiresAt = Number(badge.dataset.pairingCountdown);
      if (!Number.isFinite(expiresAt)) continue;
      const cd = formatCountdown(expiresAt);
      badge.textContent = cd.expired ? "已过期" : `剩余 ${cd.text}`;
      if (cd.expired) {
        badge.classList.remove("wb-pill-accent");
        badge.classList.add("wb-pill-danger");
      }
    }
  }, 1000);

  const unbindKeys = bindKeyboardShortcuts(ctrl);

  window.addEventListener("pagehide", () => {
    window.clearInterval(countdownTimer);
    releaseEmbodiedVideo();
    releaseWorkspaceView();
    unbindKeys();
    unsubscribe();
    shell.dispose();
    ctrl.dispose();
  });

  void ctrl.init({ initialColorScheme: initialScheme, initialTab });
}

boot();

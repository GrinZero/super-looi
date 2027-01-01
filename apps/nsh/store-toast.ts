import { computed, signal } from "nsh";

export type ToastTone = "info" | "success" | "warning" | "error";
export type ToastScope = "face" | "management" | "global";

export interface ToastAction {
  label: string;
  onPress: () => void;
}

export interface ActiveToast {
  id: number;
  text: string;
  tone: ToastTone;
  scope: ToastScope;
  /** Raw diagnostic string preserving full stage/code/reason for tap-to-inspect. */
  detail?: string;
  /** Optional inline action button (e.g. Undo / Retry). */
  action?: ToastAction;
}

export interface NotifyOptions {
  scope?: ToastScope;
  tone?: ToastTone;
  detail?: string;
  action?: ToastAction;
  durationMs?: number;
}

export type SemanticNotifyOptions = ToastScope | Omit<NotifyOptions, "tone">;

export interface UndoableActionOptions<T = void> {
  /** Short human-readable summary shown in the toast capsule. */
  label: string;
  /** Localized Undo button label (e.g. "撤销" / "Undo"). */
  undoLabel: string;
  /** Applied immediately before waiting for the undo window. */
  applyOptimistic: () => void;
  /** Restores optimistic state if user taps Undo or commit fails. */
  rollback: () => void;
  /** Executed after the undo window expires (or on explicit flush). */
  commit: () => Promise<T> | T;
  /** Called if deferred commit throws (after automatic rollback). */
  onCommitError?: (cause: unknown) => void;
  /** Toast scope; defaults to current scope. */
  scope?: ToastScope;
  /** Undo grace window in ms; defaults to 5000ms. */
  graceMs?: number;
}

const DEFAULT_TOAST_MS = 3200;
const ERROR_TOAST_MS = 6000;
const UNDO_TOAST_MS = 5000;

interface PendingUndo {
  id: number;
  timer: ReturnType<typeof setTimeout>;
  rollback: () => void;
  commit: () => Promise<unknown> | unknown;
  onCommitError?: (cause: unknown) => void;
  settled: boolean;
}

/** Detect structured diagnostic error payloads like `[stage code] reason`. */
export function hasDiagnosticPrefix(text: string): boolean {
  return /^\[[^\]]+\]\s+/.test(text);
}

/** Extract a concise headline from a diagnostic payload while preserving full raw text in `detail`. */
export function summarizeDiagnosticText(raw: string): { summary: string; detail?: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^\[([^\]]+)\]\s+([\s\S]+)$/);
  if (match) {
    const meta = match[1].trim();
    const reason = match[2].trim();
    const shortReason = reason.split(/\r?\n/)[0]?.trim() || reason;
    return {
      summary: `${shortReason} (${meta})`,
      detail: trimmed,
    };
  }
  if (trimmed.length > 72 || trimmed.includes("\n")) {
    const firstLine = trimmed.split(/\r?\n/)[0]?.trim() || trimmed;
    return {
      summary: firstLine,
      detail: trimmed,
    };
  }
  return { summary: trimmed };
}

/**
 * Self-contained toast & deferred-commit undo controller.
 * Keeps `store.ts` slim while guaranteeing:
 * - Explicit semantic tones (no false-red length heuristic)
 * - Full raw diagnostic detail preservation (Error Transparency)
 * - Deferred-commit Undo queue with automatic rollback on commit failure
 */
export function createToastController(getDefaultScope: () => ToastScope) {
  const activeToast = signal<ActiveToast | null>(null);
  let nextId = 1;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingUndo: PendingUndo | null = null;

  const clearToastTimer = () => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  };

  const commitPendingUndo = (entry: PendingUndo) => {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    if (pendingUndo === entry) pendingUndo = null;
    void Promise.resolve()
      .then(() => entry.commit())
      .catch((cause) => {
        try {
          entry.rollback();
        } catch {
          // Rollback must never mask the real commit error.
        }
        entry.onCommitError?.(cause);
      });
  };

  /** Commit any pending deferred undo action immediately (e.g. before a superseding action or shutdown). */
  const flushPendingUndo = () => {
    if (pendingUndo) {
      commitPendingUndo(pendingUndo);
    }
  };

  const dismiss = (onlyScope?: ToastScope) => {
    const current = activeToast();
    if (!current) return;
    if (onlyScope && current.scope !== onlyScope) return;
    // Never silently drop an active Undo toast on routine tab navigation.
    if (onlyScope && current.action && pendingUndo && pendingUndo.id === current.id) {
      return;
    }
    clearToastTimer();
    activeToast.set(null);
  };

  const notify = (text: string, scopeOrOptions?: ToastScope | NotifyOptions) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    // Commit any active deferred undo cleanly before replacing the toast capsule.
    if (pendingUndo) {
      flushPendingUndo();
    }
    clearToastTimer();

    const opts: NotifyOptions =
      typeof scopeOrOptions === "string"
        ? { scope: scopeOrOptions }
        : (scopeOrOptions ?? {});
    const scope = opts.scope ?? getDefaultScope();
    const inferredDiagnostic = hasDiagnosticPrefix(trimmed);
    const tone: ToastTone = opts.tone ?? (inferredDiagnostic ? "error" : "info");
    const parsed =
      tone === "error" || inferredDiagnostic
        ? summarizeDiagnosticText(trimmed)
        : { summary: trimmed, detail: opts.detail };
    const detail = opts.detail ?? parsed.detail;
    const durationMs =
      opts.durationMs ??
      (opts.action ? UNDO_TOAST_MS : tone === "error" ? ERROR_TOAST_MS : DEFAULT_TOAST_MS);

    const id = nextId++;
    const wrappedAction = opts.action
      ? (() => {
          const rawAction = opts.action;
          let fired = false;
          return {
            label: rawAction.label,
            onPress: () => {
              if (fired) return;
              fired = true;
              if (activeToast()?.id === id) {
                clearToastTimer();
                activeToast.set(null);
              }
              rawAction.onPress();
            },
          };
        })()
      : undefined;

    activeToast.set({
      id,
      text: parsed.summary,
      tone,
      scope,
      detail,
      action: wrappedAction,
    });
    toastTimer = setTimeout(() => {
      if (activeToast()?.id === id) {
        activeToast.set(null);
      }
      toastTimer = null;
    }, durationMs);
  };

  const withTone = (
    tone: ToastTone,
    scopeOrOptions?: SemanticNotifyOptions,
  ): NotifyOptions =>
    typeof scopeOrOptions === "string"
      ? { scope: scopeOrOptions, tone }
      : { ...scopeOrOptions, tone };

  const notifyError = (text: string, scopeOrOptions?: SemanticNotifyOptions) =>
    notify(text, withTone("error", scopeOrOptions));

  const notifyWarning = (text: string, scopeOrOptions?: SemanticNotifyOptions) =>
    notify(text, withTone("warning", scopeOrOptions));

  const notifySuccess = (text: string, scopeOrOptions?: SemanticNotifyOptions) =>
    notify(text, withTone("success", scopeOrOptions));

  const scheduleUndoableAction = <T = void>(options: UndoableActionOptions<T>) => {
    // Commit any earlier pending undoable action cleanly before scheduling the next one.
    flushPendingUndo();
    options.applyOptimistic();

    const graceMs = options.graceMs ?? UNDO_TOAST_MS;
    const id = nextId++;
    clearToastTimer();

    const entry: PendingUndo = {
      id,
      timer: setTimeout(() => {
        if (activeToast()?.id === id) {
          activeToast.set(null);
        }
        commitPendingUndo(entry);
      }, graceMs),
      rollback: options.rollback,
      commit: options.commit,
      onCommitError: options.onCommitError,
      settled: false,
    };
    pendingUndo = entry;

    const handleUndo = () => {
      if (entry.settled) return;
      entry.settled = true;
      clearTimeout(entry.timer);
      if (pendingUndo === entry) pendingUndo = null;
      if (activeToast()?.id === id) {
        activeToast.set(null);
      }
      options.rollback();
    };

    activeToast.set({
      id,
      text: options.label,
      tone: "info",
      scope: options.scope ?? getDefaultScope(),
      action: {
        label: options.undoLabel,
        onPress: handleUndo,
      },
    });
  };

  const toastText = computed(() => activeToast()?.text ?? "");
  const toastDetail = computed(() => activeToast()?.detail ?? activeToast()?.text ?? "");
  const faceToastItem = computed(() => {
    const item = activeToast();
    if (!item) return null;
    return item.scope === "face" || item.scope === "global" ? item : null;
  });
  const managementToastItem = computed(() => {
    const item = activeToast();
    if (!item) return null;
    return item.scope === "management" || item.scope === "global" ? item : null;
  });

  return {
    activeToast,
    toastText,
    toastDetail,
    faceToastItem,
    managementToastItem,
    faceToast: computed(() => faceToastItem()?.text ?? ""),
    managementToast: computed(() => managementToastItem()?.text ?? ""),
    notify,
    notifyError,
    notifyWarning,
    notifySuccess,
    scheduleUndoableAction,
    flushPendingUndo,
    dismiss,
  };
}

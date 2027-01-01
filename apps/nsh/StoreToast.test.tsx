import { expect, test } from "nsh/test";
import { createToastController, summarizeDiagnosticText } from "./store-toast";

test("summarizeDiagnosticText preserves raw stage/code in detail while keeping toast copy concise", () => {
  const short = summarizeDiagnosticText("已保存设置");
  expect(short.summary).toBe("已保存设置");
  expect(short.detail).toBeUndefined();

  const rawDiag =
    "[stage=rpc.call code=ECONNREFUSED] Failed to reach upstream service after handshake on port 8443: connection refused by peer";
  const diag = summarizeDiagnosticText(rawDiag);
  expect(diag.detail).toBe(rawDiag);
  expect(diag.summary.includes("Failed to reach upstream service")).toBe(true);
  expect(diag.summary.includes("stage=rpc.call code=ECONNREFUSED")).toBe(true);
});

test("createToastController respects explicit semantic tone instead of text length heuristics", () => {
  const ctrl = createToastController(() => "management");

  const longSuccess =
    "这是一条超过四十八个字符的成功通知提示，用来验证不会因为文本长度被误判为红色错误弹窗。";
  ctrl.notify(longSuccess, { tone: "success", durationMs: 60_000 });

  expect(ctrl.activeToast()?.tone).toBe("success");
  expect(ctrl.managementToastItem()?.tone).toBe("success");
  expect(ctrl.faceToastItem()).toBeNull();
  ctrl.dismiss();
});

test("scheduleUndoableAction applies immediately, rolls back on Undo, and skips commit", async () => {
  const ctrl = createToastController(() => "management");
  let items = ["a", "b"];
  let committed = 0;

  ctrl.scheduleUndoableAction({
    label: "已删除 a",
    undoLabel: "撤销",
    scope: "management",
    graceMs: 50,
    applyOptimistic: () => {
      items = ["b"];
    },
    rollback: () => {
      items = ["a", "b"];
    },
    commit: async () => {
      committed += 1;
    },
  });

  expect(items).toEqual(["b"]);
  const action = ctrl.managementToastItem()?.action;
  expect(Boolean(action)).toBe(true);

  action!.onPress();
  expect(items).toEqual(["a", "b"]);

  await new Promise((resolve) => setTimeout(resolve, 90));
  expect(committed).toBe(0);
  ctrl.dismiss();
});

test("scheduleUndoableAction commits after window and rolls back with transparent error on failure", async () => {
  const ctrl = createToastController(() => "management");
  let enabled = true;
  let capturedError = "";

  ctrl.scheduleUndoableAction({
    label: "已停用插件",
    undoLabel: "撤销",
    scope: "management",
    graceMs: 30,
    applyOptimistic: () => {
      enabled = false;
    },
    rollback: () => {
      enabled = true;
    },
    commit: async () => {
      throw new Error("[stage=plugin.disable code=EPERM] permission denied");
    },
    onCommitError: (cause) => {
      capturedError = cause instanceof Error ? cause.message : String(cause);
      ctrl.notify(capturedError, { tone: "error", scope: "management" });
    },
  });

  expect(enabled).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 75));

  expect(enabled).toBe(true);
  expect(capturedError).toBe("[stage=plugin.disable code=EPERM] permission denied");
  expect(ctrl.activeToast()?.tone).toBe("error");
  expect(ctrl.toastDetail()).toBe(
    "[stage=plugin.disable code=EPERM] permission denied",
  );
  ctrl.dismiss();
});

test("flushPendingUndo immediately commits pending action", async () => {
  const ctrl = createToastController(() => "management");
  let committed = 0;

  ctrl.scheduleUndoableAction({
    label: "已删除规则",
    undoLabel: "撤销",
    scope: "management",
    graceMs: 5_000,
    applyOptimistic: () => {},
    rollback: () => {},
    commit: async () => {
      committed += 1;
    },
  });

  ctrl.flushPendingUndo();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(committed).toBe(1);
  ctrl.dismiss();
});

test("notify action guards double-tap, dismisses on click, and flushes pending undo on supersede", async () => {
  const ctrl = createToastController(() => "management");
  let pendingCommitted = 0;
  let undoPressCount = 0;

  ctrl.scheduleUndoableAction({
    label: "已删除规则",
    undoLabel: "撤销",
    scope: "management",
    graceMs: 5_000,
    applyOptimistic: () => {},
    rollback: () => {},
    commit: async () => {
      pendingCommitted += 1;
    },
  });

  ctrl.notify("已开启客厅内 2 台设备", {
    tone: "info",
    scope: "management",
    action: {
      label: "撤销",
      onPress: () => {
        undoPressCount += 1;
      },
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(pendingCommitted).toBe(1);

  const action = ctrl.managementToastItem()?.action;
  expect(Boolean(action)).toBe(true);
  action!.onPress();
  action!.onPress();
  expect(undoPressCount).toBe(1);
  expect(ctrl.activeToast()).toBeNull();
});

test("notifyError, notifyWarning, and notifySuccess assign locked semantic tones and respect scope", () => {
  const ctrl = createToastController(() => "management");

  ctrl.notifyWarning("剪贴板为空，请先复制密钥。", { durationMs: 60_000 });
  expect(ctrl.activeToast()?.tone).toBe("warning");
  expect(ctrl.managementToastItem()?.tone).toBe("warning");
  expect(ctrl.faceToastItem()).toBeNull();

  ctrl.notifySuccess("已复制登录链接", "face");
  expect(ctrl.activeToast()?.tone).toBe("success");
  expect(ctrl.faceToastItem()?.tone).toBe("success");
  expect(ctrl.managementToastItem()).toBeNull();

  ctrl.notifyError("保存设置失败", "management");
  expect(ctrl.activeToast()?.tone).toBe("error");
  expect(ctrl.managementToastItem()?.tone).toBe("error");
  ctrl.dismiss();
});

test("notifyError uses 6000ms error timeout while notifyWarning and notifySuccess use 3200ms", () => {
  const ctrl = createToastController(() => "management");
  const scheduledDelays: number[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    scheduledDelays.push(Number(delay ?? 0));
    return originalSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;

  try {
    ctrl.notifyWarning("剪贴板为空");
    ctrl.notifySuccess("已保存");
    ctrl.notifyError("保存失败");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    ctrl.dismiss();
  }

  expect(scheduledDelays).toEqual([3200, 3200, 6000]);
});

test("notifyError summarizes diagnostic payloads and preserves full detail for inspection", () => {
  const ctrl = createToastController(() => "management");

  const bracketedError =
    "[stage=save.key code=EACCES] Keychain write denied while persisting API key for provider";
  ctrl.notifyError(bracketedError, { durationMs: 60_000 });
  expect(ctrl.activeToast()?.tone).toBe("error");
  expect(ctrl.activeToast()?.text).toBe(
    "Keychain write denied while persisting API key for provider (stage=save.key code=EACCES)",
  );
  expect(ctrl.activeToast()?.detail).toBe(bracketedError);
  expect(ctrl.toastDetail()).toBe(bracketedError);

  const multilineError =
    "Unable to open external documentation URL\nCaused by: No registered handler for https scheme";
  ctrl.notifyError(multilineError, { durationMs: 60_000 });
  expect(ctrl.activeToast()?.tone).toBe("error");
  expect(ctrl.activeToast()?.text).toBe("Unable to open external documentation URL");
  expect(ctrl.activeToast()?.detail).toBe(multilineError);
  expect(ctrl.toastDetail()).toBe(multilineError);
  ctrl.dismiss();
});

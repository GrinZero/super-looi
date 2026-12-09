import { el } from "./dom.ts";
import type { ScheduleFormDraft } from "./schedule-helpers.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeIconBtn, makeSegmented } from "./ui-helpers.ts";

const TRIGGER_OPTIONS: ReadonlyArray<{ id: ScheduleFormDraft["triggerKind"]; label: string }> = [
  { id: "interval", label: "按间隔" },
  { id: "cron", label: "Cron 定时" },
  { id: "once", label: "单次执行" },
];

const POLICY_OPTIONS: ReadonlyArray<{ id: ScheduleFormDraft["executionPolicy"]; label: string }> = [
  { id: "check_only", label: "只读检查" },
  { id: "authorized_action", label: "授权动作" },
];

function makeField(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return el(
    "label",
    { class: "wb-stack", style: "gap:5px;width:100%;" },
    el("span", { style: "font-size:12px;font-weight:600;" }, label),
    control,
    hint ? el("span", { class: "wb-muted", style: "font-size:11px;" }, hint) : null,
  );
}

function bindInput(input: HTMLInputElement | HTMLTextAreaElement, onChange: (val: string) => void): void {
  let composing = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => {
    composing = false;
    onChange(input.value);
  });
  input.addEventListener("input", () => {
    if (!composing) onChange(input.value);
  });
}

export function renderScheduleFormModal(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement | null {
  const draft = state.scheduleFormDraft;
  if (!draft) return null;
  const isEdit = draft.mode === "edit";
  const submitting = state.scheduleFormSubmitting;
  const update = (patch: Partial<ScheduleFormDraft>) => ctrl.schedules.updateFormDraft(patch);

  const titleInput = el("input", {
    type: "text",
    class: "wb-input wb-input-plain",
    placeholder: "例如：每小时巡检 GitHub PR",
    value: draft.title,
    disabled: submitting,
    "data-preserve-focus": "sched-form-title",
  }) as HTMLInputElement;
  bindInput(titleInput, (title) => update({ title }));

  const idInput = el("input", {
    type: "text",
    class: "wb-input wb-input-plain wb-mono",
    placeholder: "留空自动生成，如 pr-watch（将写入 /workspace/schedules/<id>/）",
    value: draft.id,
    disabled: isEdit || submitting,
    "data-preserve-focus": "sched-form-id",
  }) as HTMLInputElement;
  if (!isEdit) bindInput(idInput, (id) => update({ id }));

  const promptArea = el("textarea", {
    class: "wb-textarea",
    rows: "4",
    placeholder: "触发后交给手机端 Agent 执行的完整指令（保存为 prompt.md）...",
    disabled: submitting,
    "data-preserve-focus": "sched-form-prompt",
  }, draft.prompt) as HTMLTextAreaElement;
  bindInput(promptArea, (prompt) => update({ prompt }));

  let triggerField: HTMLElement;
  if (draft.triggerKind === "interval") {
    const minsInput = el("input", {
      type: "number",
      min: "1",
      class: "wb-input wb-input-plain wb-mono",
      value: draft.intervalMinutes,
      disabled: submitting,
      "data-preserve-focus": "sched-form-interval",
    }) as HTMLInputElement;
    bindInput(minsInput, (intervalMinutes) => update({ intervalMinutes }));
    triggerField = makeField("间隔分钟数（>= 1）", minsInput);
  } else if (draft.triggerKind === "cron") {
    const cronInput = el("input", {
      type: "text",
      class: "wb-input wb-input-plain wb-mono",
      placeholder: "例如：0 9 * * 1-5（工作日 09:00）",
      value: draft.cronExpr,
      disabled: submitting,
      "data-preserve-focus": "sched-form-cron",
    }) as HTMLInputElement;
    bindInput(cronInput, (cronExpr) => update({ cronExpr }));
    triggerField = makeField("5 段 Cron 表达式（分 时 日 月 周）", cronInput);
  } else {
    const onceInput = el("input", {
      type: "text",
      class: "wb-input wb-input-plain wb-mono",
      placeholder: "YYYY-MM-DD HH:mm 或 ISO-8601 时间",
      value: draft.onceRunAt,
      disabled: submitting,
      "data-preserve-focus": "sched-form-once",
    }) as HTMLInputElement;
    bindInput(onceInput, (onceRunAt) => update({ onceRunAt }));
    triggerField = makeField("触发时间", onceInput);
  }

  const enabledCheck = el("input", {
    type: "checkbox",
    checked: draft.enabled,
    disabled: submitting,
  }) as HTMLInputElement;
  enabledCheck.addEventListener("change", () => update({ enabled: enabledCheck.checked }));

  const stopOnMatchCheck = el("input", {
    type: "checkbox",
    checked: draft.stopOnMatch,
    disabled: submitting,
  }) as HTMLInputElement;
  stopOnMatchCheck.addEventListener("change", () => update({ stopOnMatch: stopOnMatchCheck.checked }));

  const precheckCheck = el("input", {
    type: "checkbox",
    checked: draft.precheckEnabled,
    disabled: submitting,
  }) as HTMLInputElement;
  precheckCheck.addEventListener("change", () => update({ precheckEnabled: precheckCheck.checked }));

  let precheckBox: HTMLElement | null = null;
  if (draft.precheckEnabled) {
    const entryInput = el("input", {
      type: "text",
      class: "wb-input wb-input-plain wb-mono",
      value: draft.precheckEntry,
      placeholder: "precheck.py",
      disabled: submitting,
      "data-preserve-focus": "sched-form-pc-entry",
    }) as HTMLInputElement;
    bindInput(entryInput, (precheckEntry) => update({ precheckEntry }));

    const runtimeSelect = el(
      "select",
      { class: "wb-input wb-select", disabled: submitting },
      el("option", { value: "python3", selected: draft.precheckRuntime === "python3" }, "python3"),
      el("option", { value: "sh", selected: draft.precheckRuntime === "sh" }, "sh"),
    ) as HTMLSelectElement;
    runtimeSelect.addEventListener("change", () => {
      update({ precheckRuntime: runtimeSelect.value === "sh" ? "sh" : "python3" });
    });

    const timeoutInput = el("input", {
      type: "number",
      min: "1",
      max: "60",
      class: "wb-input wb-input-plain wb-mono",
      value: draft.precheckTimeout,
      disabled: submitting,
      "data-preserve-focus": "sched-form-pc-timeout",
    }) as HTMLInputElement;
    bindInput(timeoutInput, (precheckTimeout) => update({ precheckTimeout }));

    const scriptArea = el("textarea", {
      class: "wb-textarea wb-mono",
      rows: "5",
      placeholder: "可选：直接写入预检脚本源码（退出码 0 且输出 JSON matched=true 才触发 Agent）",
      disabled: submitting,
      "data-preserve-focus": "sched-form-pc-script",
    }, draft.precheckScript) as HTMLTextAreaElement;
    bindInput(scriptArea, (precheckScript) => update({ precheckScript }));

    precheckBox = el(
      "div",
      { class: "wb-panel-box wb-stack", style: "padding:10px 12px;gap:8px;" },
      el(
        "div",
        { class: "wb-form-grid-3" },
        makeField("脚本入口", entryInput),
        makeField("运行时", runtimeSelect),
        makeField("超时 (秒)", timeoutInput),
      ),
      makeField("预检脚本源码（留空则保留现有文件）", scriptArea),
    );
  }

  const errorBanner = state.scheduleFormError
    ? el(
        "div",
        {
          class: "wb-panel-box",
          role: "alert",
          style: "padding:8px 10px;border-color:color-mix(in srgb,var(--wb-red) 45%,transparent);background:var(--wb-red-bg);color:var(--wb-red-fg);font-size:12px;",
        },
        state.scheduleFormError,
      )
    : null;

  const modal = el(
    "div",
    { class: "wb-modal wb-modal-wide", role: "dialog", "aria-modal": "true", "aria-label": isEdit ? "编辑自动化规则" : "新建自动化规则" },
    el(
      "div",
      { class: "wb-modal-head" },
      el("strong", null, isEdit ? `编辑自动化 · ${draft.editingRuleId}` : "新建自动化规则"),
      makeIconBtn({ icon: "x", label: "关闭弹窗", size: "sm", onClick: () => ctrl.schedules.closeFormModal() }),
    ),
    el(
      "div",
      { class: "wb-modal-body", style: "max-height:72vh;overflow-y:auto;", "data-scroll-key": "sched-modal-body" },
      errorBanner,
      el("div", { class: "wb-form-grid-2" }, makeField("规则标题", titleInput), makeField("规则目录 ID（可选）", idInput)),
      el(
        "div",
        { class: "wb-row-between wb-row-wrap", style: "gap:8px;" },
        el(
          "div",
          { class: "wb-stack", style: "gap:5px;" },
          el("span", { style: "font-size:12px;font-weight:600;" }, "触发方式"),
          makeSegmented({ items: TRIGGER_OPTIONS, activeId: draft.triggerKind, onSelect: (triggerKind) => update({ triggerKind }) }),
        ),
        el(
          "div",
          { class: "wb-stack", style: "gap:5px;" },
          el("span", { style: "font-size:12px;font-weight:600;" }, "执行策略"),
          makeSegmented({ items: POLICY_OPTIONS, activeId: draft.executionPolicy, onSelect: (executionPolicy) => update({ executionPolicy }) }),
        ),
      ),
      triggerField,
      makeField("执行指令 (Prompt)", promptArea, "将原子落盘至手机 /workspace/schedules/<id>/prompt.md 并立即同步生效"),
      el(
        "div",
        { class: "wb-row-wrap", style: "gap:14px;font-size:12px;" },
        el("label", { class: "wb-row", style: "gap:6px;cursor:pointer;" }, enabledCheck, el("span", null, "立即启用")),
        el("label", { class: "wb-row", style: "gap:6px;cursor:pointer;" }, stopOnMatchCheck, el("span", null, "命中后自动停止")),
        el("label", { class: "wb-row", style: "gap:6px;cursor:pointer;" }, precheckCheck, el("span", null, "启用本地脚本预检 (Precheck)")),
      ),
      precheckBox,
    ),
    el(
      "div",
      { class: "wb-modal-foot" },
      makeBtn({ label: "取消", variant: "ghost", size: "sm", onClick: () => ctrl.schedules.closeFormModal() }),
      makeBtn({
        label: submitting ? "保存中..." : isEdit ? "保存修改" : "写入工作区并生效",
        icon: "check",
        variant: "primary",
        size: "sm",
        disabled: submitting,
        onClick: () => void ctrl.schedules.submitForm(),
      }),
    ),
  );

  const backdrop = el("div", { class: "wb-modal-backdrop" }, modal);
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) ctrl.schedules.closeFormModal();
  });
  return backdrop;
}

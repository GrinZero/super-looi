import type { PhoneRecord, PhoneRequest } from "../generated/protocol.js";
import { el } from "./dom.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn } from "./ui-helpers.ts";

const states: Record<PhoneRecord["state"], string> = {
  authorizing: "请在手机上确认", scheduled: "已安排", running: "执行中", waiting: "等待接管",
  succeeded: "已完成", failed: "执行失败", unsupported: "设备不支持", cancelled: "已取消",
  outcome_unknown: "请核对手机上的结果",
};

function choice(values: Record<string, string>) {
  return el("select", { class: "wb-input wb-select" },
    Object.entries(values).map(([value, label]) => el("option", { value }, label)));
}

function phoneForm(state: WorkbenchState, ctrl: WorkbenchController, mobileDeviceId: string) {
  const status = state.phone!;
  const input = "wb-input wb-input-plain";
  const goal = choice({ rain: "读取今日降雨概率", timer: "填写计时器，暂不启动" });
  const display = choice({ virtual: "后台副屏", foreground: "切换到手机前台" });
  const frequency = choice({ daily: "每天", once: "指定日期执行一次" });
  const city = el("input", { class: input, value: "深圳", required: true, maxlength: 40 });
  const minutes = el("input", { class: input, type: "number", min: 1, max: 99, value: 10, required: true });
  const app = el("input", { class: input, placeholder: "自动选择" });
  const daily = el("input", { class: input, type: "time", value: "09:00", required: true });
  const once = el("input", { class: input, type: "datetime-local", required: true });
  const fields = el("div", { class: "wb-phone-fields" });
  const hint = el("span", { class: "wb-muted" });
  const submit = (scheduled: boolean) => {
    const timer = goal.value === "timer";
    if (!(timer ? minutes : city).reportValidity()) return;
    let schedule: PhoneRequest["schedule"];
    if (scheduled) {
      const everyDay = frequency.value === "daily";
      if (!(everyDay ? daily : once).reportValidity()) return;
      schedule = everyDay ? { daily: daily.value } : { once: new Date(once.value).getTime() };
    }
    void ctrl.phone({
      mobileDeviceId, taskId: crypto.randomUUID(), runId: crypto.randomUUID(),
      goal: timer ? { kind: "timer", minutes: minutes.valueAsNumber } : { kind: "rain", city: city.value.trim() },
      display: display.value === "virtual" ? "virtual" : "foreground",
      ...(app.value.trim() ? { app: app.value.trim() } : {}),
      ...(schedule ? { schedule } : {}),
    });
  };
  const create = makeBtn({ label: "创建计划", variant: "primary", onClick: () => submit(true) });
  const run = makeBtn({ label: "立即执行", variant: "subtle", onClick: () => submit(false) });
  const field = (label: string, control: HTMLElement) => el("label", { class: "wb-stack" }, label, control);
  const update = () => {
    const available = display.value === "virtual" ? status.virtual : status.foreground;
    create.disabled = run.disabled = state.busy || !available;
    hint.textContent = available ? "" : status.reason ?? "请在手机上检查操控权限";
    fields.replaceChildren(
      field("任务", goal), goal.value === "timer" ? field("时长（分钟）", minutes) : field("城市", city),
      field("显示方式", display), field("应用包名（可选）", app),
      field("重复", frequency), frequency.value === "daily" ? field("手机当地时间", daily) : field("电脑当地时间", once),
    );
  };
  // Retain edits when polling replaces the stage for this phone.
  const controls = { goal, city, minutes, display, app, frequency, daily, once };
  const prev = document.querySelector<HTMLElement>(".wb-phone-fields");
  fields.dataset.device = mobileDeviceId;
  for (const [key, control] of Object.entries(controls)) {
    control.dataset.preserveFocus = "phone-" + key;
    const old = prev?.querySelector<HTMLInputElement>('[data-preserve-focus="phone-' + key + '"]');
    if (old && prev?.dataset.device === mobileDeviceId) control.value = old.value;
  }
  for (const control of [goal, display, frequency]) control.addEventListener("change", update);
  update();
  return el("section", { class: "wb-panel-box wb-stack" }, fields,
    el("div", { class: "wb-row-wrap" }, create, run, hint));
}

export function renderPhone(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const device = state.snapshot?.pairedDevice;
  const connected = device && state.snapshot?.status === "connected";
  const status = state.phone;
  const root = el("div", { class: "wb-stack wb-phone" },
    el("div", { class: "wb-section-head" },
      el("h2", null, device?.mobileDeviceName ?? "手机操控"),
      makeBtn({ label: "刷新", icon: "refresh", variant: "ghost", disabled: state.busy, onClick: () => void ctrl.phone() })));
  if (connected && status?.enabled) root.append(phoneForm(state, ctrl, device.mobileDeviceId));
  else root.append(el("span", { class: "wb-muted" }, !connected
    ? "等待已配对的手机连接" : status?.reason ?? state.error ?? "正在读取手机状态…"));
  const history = el("section", { class: "wb-stack wb-phone-history" }, el("h2", null, "计划与执行记录"));
  for (const record of status?.records ?? []) {
    const stop = ["authorizing", "running", "waiting", "scheduled"].includes(record.state);
    const color = record.state === "succeeded" ? "success" : stop ? "accent" : "warning";
    history.append(el("article", { class: "wb-stack" },
      el("div", { class: "wb-row-between" },
        el("div", { class: "wb-row-wrap" }, el("strong", null, record.title),
          el("span", { class: "wb-pill wb-pill-" + color }, states[record.state])),
        stop && connected && makeBtn({ label: "取消", variant: "ghost", disabled: state.busy,
          onClick: () => void ctrl.phone({ taskId: record.taskId, runId: record.runId }) })),
      record.result ?? record.error?.reason,
      el("time", { class: "wb-muted" }, (record.nextAt ? "下次执行 " : "") +
        new Date(record.nextAt ?? record.updatedAt).toLocaleString()),
    ));
  }
  if (status?.records.length) root.append(history);
  return el("div", { class: "wb-stage-scroll", "data-scroll-key": "phone" }, root);
}

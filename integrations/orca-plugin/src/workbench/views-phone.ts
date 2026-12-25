import type { PhoneRecord, PhoneRequest } from "../generated/protocol.js";
import { el } from "./dom.ts";
import { createIcon, type IconId } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeIconBtn } from "./ui-helpers.ts";

const states = {
  authorizing: ["请在手机上确认", "shield", "warning"],
  scheduled: ["下次执行", "clock", "accent"],
  running: ["执行中", "activity", "accent"],
  waiting: ["请在手机上接管", "alert", "warning"],
  succeeded: ["已完成", "check", "success"],
  failed: ["执行失败", "alert", "danger"],
  unsupported: ["设备不支持", "unplug", "warning"],
  cancelled: ["已取消", "x", "muted"],
  outcome_unknown: ["请核对手机上的结果", "alert", "warning"],
} satisfies Record<PhoneRecord["state"], [string, IconId, string]>;

function isCurrent(record: PhoneRecord) {
  return ["authorizing", "running", "waiting"].includes(record.state);
}

function phoneForm(state: WorkbenchState, ctrl: WorkbenchController, mobileDeviceId: string) {
  const status = state.phone!;
  const occupied = status.records.some(isCurrent);
  const form = el("form", { class: "wb-panel-box wb-phone-form", "data-device": mobileDeviceId });
  const input = "wb-input wb-input-plain";
  const city = el("input", { class: input, value: "深圳", required: true, maxlength: 40, pattern: ".*\\S.*" });
  const minutes = el("input", { class: input, type: "number", min: 1, max: 99, value: 10, required: true });
  const daily = el("input", { class: input, type: "time", value: "09:00", required: true });
  const once = el("input", { class: input, type: "datetime-local", required: true });
  const display = el("select", { class: "wb-input wb-select" },
    el("option", { value: "virtual" }, "后台副屏 · 保持 LOOI 主屏"),
    el("option", { value: "foreground" }, "手机前台 · 切换到目标应用"));
  const radio = (name: string, value: string, checked = false) =>
    el("input", { type: "radio", name, value, checked });
  const rain = radio("goal", "rain", true);
  const timer = radio("goal", "timer");
  const now = radio("when", "now", true);
  const repeat = radio("when", "daily");
  const single = radio("when", "once");
  const field = (label: string, control: HTMLElement) =>
    el("label", { class: "wb-phone-field" }, label, control);
  const cityField = field("城市", city);
  const presets = [5, 10, 15, 25].map(value => makeBtn({
    label: String(value), title: value + " 分钟",
    onClick: () => {
      minutes.valueAsNumber = value;
      minutes.focus();
    },
  }));
  const minutesField = el("div", { class: "wb-phone-field" },
    el("label", { for: "phone-minutes" }, "时长（分钟）"),
    el("div", { class: "wb-row" }, minutes, presets));
  minutes.id = "phone-minutes";
  const dailyField = field("手机当地时间", daily);
  const onceField = field("电脑当地时间", once);
  const appInput = (label: string) => el("input", {
    class: input, "aria-label": label, placeholder: "留空自动选择", maxlength: 200,
  });
  const weatherApp = appInput("天气应用包名");
  const clockApp = appInput("时钟应用包名");
  const summary = el("summary", null);
  const customApp = el("details", null, summary, weatherApp, clockApp);
  const hint = el("div", { class: "wb-phone-hint", role: "status" });
  const submitLabel = el("span");
  const submit = el("button", { type: "submit", class: "wb-btn wb-btn-primary" },
    createIcon("arrow-right", 16), submitLabel);

  // Keep both task drafts through status updates, scoped to the paired phone.
  const previous = document.querySelector<HTMLFormElement>(".wb-phone-form");
  const samePhone = previous?.dataset.device === mobileDeviceId;
  const controls = { rain, timer, city, minutes, now, repeat, single, daily, once, display, weatherApp, clockApp };
  for (const [key, control] of Object.entries(controls)) {
    control.dataset.preserveFocus = "phone-" + key;
    if (!samePhone) continue;
    const old = previous.querySelector<HTMLInputElement>('[data-preserve-focus="phone-' + key + '"]');
    if (!old) continue;
    if (control instanceof HTMLInputElement && control.type === "radio") control.checked = old.checked;
    else control.value = old.value;
  }
  summary.dataset.preserveFocus = "phone-app";
  customApp.open = samePhone && !!previous.querySelector("details[open]");
  submit.dataset.preserveFocus = "phone-submit";

  const task = (option: HTMLInputElement, title: string, note: string) =>
    el("label", { class: "wb-phone-task" }, option,
      el("img", { src: "./phone-" + option.value + ".webp", alt: "" }),
      el("strong", null, title), el("span", { class: "wb-muted" }, note));
  const when = (option: HTMLInputElement, label: string) =>
    el("label", { class: "wb-seg-btn" }, option, label);
  form.append(
    el("h2", null, "新建任务"),
    el("div", { class: "wb-phone-tasks", role: "group", "aria-label": "任务类型" },
      task(rain, "查降雨", "读取今日降雨概率"), task(timer, "填计时器", "只填时长，暂不启动")),
    cityField, minutesField,
    el("div", { class: "wb-phone-field", role: "group", "aria-label": "执行时间" }, "执行时间",
      el("div", { class: "wb-segmented" }, when(now, "立即"), when(repeat, "每天"), when(single, "指定日期"))),
    dailyField, onceField,
    field("显示方式", display), hint, customApp, submit,
  );
  const update = () => {
    cityField.hidden = city.disabled = !rain.checked;
    minutesField.hidden = minutes.disabled = !timer.checked;
    dailyField.hidden = daily.disabled = !repeat.checked;
    onceField.hidden = once.disabled = !single.checked;
    weatherApp.hidden = weatherApp.disabled = !rain.checked;
    clockApp.hidden = clockApp.disabled = !timer.checked;
    const app = timer.checked ? clockApp : weatherApp;
    summary.textContent = app.value.trim() ? "应用包名 · " + app.value.trim() : "指定应用包名";
    const available = display.value === "virtual" ? status.virtual : status.foreground;
    hint.hidden = available;
    hint.textContent = available ? "" : status.reason || "请在手机上检查操控权限";
    submit.disabled = state.busy || occupied || !available;
    submitLabel.textContent = occupied ? "手机正在执行任务"
      : now.checked ? (timer.checked ? "填写计时器" : "查询降雨概率")
      : repeat.checked ? "创建每日计划" : "创建一次性计划";
  };
  form.addEventListener("change", update);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (submit.disabled) return;
    const app = (timer.checked ? clockApp : weatherApp).value.trim();
    let schedule: PhoneRequest["schedule"];
    if (repeat.checked) schedule = { daily: daily.value };
    if (single.checked) schedule = { once: new Date(once.value).getTime() };
    void ctrl.phone({
      mobileDeviceId, taskId: crypto.randomUUID(), runId: crypto.randomUUID(),
      goal: timer.checked ? { kind: "timer", minutes: minutes.valueAsNumber } : { kind: "rain", city: city.value.trim() },
      display: display.value === "virtual" ? "virtual" : "foreground",
      ...(app ? { app } : {}),
      ...(schedule ? { schedule } : {}),
    });
  });
  update();
  return form;
}

function recordRow(record: PhoneRecord, ctrl: WorkbenchController, busy: boolean, canStop: boolean) {
  const [label, icon, tone] = states[record.state];
  const scheduled = record.state === "scheduled";
  const date = new Date(record.nextAt ?? record.updatedAt);
  const timestamp = date.toLocaleString("zh-CN", {
    year: date.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const error = record.error;
  const result = record.result || record.title;
  const stop = canStop && makeBtn({
    label: scheduled ? "取消计划" : "停止", variant: scheduled ? "default" : "danger-soft",
    disabled: busy, size: "sm",
    onClick: () => void ctrl.phone({ taskId: record.taskId, runId: record.runId }),
  });
  return el("article", { class: "wb-phone-record", "data-tone": tone },
    el("span", { class: "wb-phone-icon" }, createIcon(icon, 17)),
    el("div", { class: "wb-phone-detail" },
      el("strong", null, result),
      el("div", { class: "wb-row-wrap" },
        el("span", { class: "wb-phone-state" }, label),
        record.result && el("span", { class: "wb-muted" }, record.title),
        el("time", { class: "wb-muted wb-num", datetime: date.toISOString(), title: date.toLocaleString() }, timestamp)),
      error && el("div", null, error.reason,
        el("div", { class: "wb-muted wb-mono" }, error.stage + " · " + error.code))),
    stop);
}

function activity(state: WorkbenchState, ctrl: WorkbenchController, connected: boolean) {
  const current: PhoneRecord[] = [];
  const plans: PhoneRecord[] = [];
  const history: PhoneRecord[] = [];
  for (const record of state.phone!.records) {
    if (record.state === "scheduled") plans.push(record);
    else if (isCurrent(record)) current.push(record);
    else history.push(record);
  }
  plans.sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0));
  const group = (title: string, records: PhoneRecord[], canStop: boolean) =>
    el("section", { class: "wb-panel-box wb-phone-list" },
      el("h2", null, title),
      records.map(record => recordRow(record, ctrl, state.busy, connected && canStop)),
      !records.length && el("div", { class: "wb-muted" }, "暂无执行记录"));
  return el("div", { class: "wb-stack wb-phone-activity", "aria-live": "polite" },
    current.length > 0 && group(connected ? "当前任务" : "断线前的任务", current, true),
    plans.length > 0 && group("定时计划", plans, true),
    group("执行记录", history, false));
}

export function renderPhone(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const device = state.snapshot?.pairedDevice;
  const connected = !!device && state.snapshot?.status === "connected";
  const status = state.phone;
  const root = el("div", { class: "wb-stack wb-phone" });
  const title = el("div", { class: "wb-row-wrap" }, createIcon("phone", 23),
    el("h1", null, device?.mobileDeviceName ?? "手机操控"));
  if (connected && status?.enabled) {
    title.append(el("span", { class: "wb-row wb-muted" },
      el("span", { class: "wb-dot " + (status.virtual ? "is-success" : "is-warning") }),
      status.virtual ? "后台副屏可用" : "后台副屏不可用"));
  }
  root.append(el("header", { class: "wb-row-between" }, title,
    connected && makeIconBtn({ icon: "refresh", label: "刷新手机状态", disabled: state.busy,
      onClick: () => void ctrl.phone() })));
  const content = el("div", { class: "wb-phone-content" });
  if (connected && status?.enabled) {
    content.append(phoneForm(state, ctrl, device.mobileDeviceId));
  } else {
    const message = !device ? "配对手机后，即可查询降雨或填写计时器。"
      : !connected ? "等待手机连接，重连后将同步最新记录。"
      : status?.reason || state.error || (status ? "请在 LOOI 设置中开启手机操控" : "正在读取手机状态…");
    content.append(el("section", { class: "wb-panel-box wb-stack wb-phone-empty", role: "status" },
      createIcon(device ? "phone" : "qrcode", 28), message,
      !device && makeBtn({ label: "配对手机", variant: "primary", onClick: () => ctrl.openPairingModal() })));
  }
  if (device && status) content.append(activity(state, ctrl, connected));
  root.append(content);
  return el("div", { class: "wb-stage-scroll", "data-scroll-key": "phone" }, root);
}

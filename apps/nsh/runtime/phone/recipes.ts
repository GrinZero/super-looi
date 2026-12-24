import type { PhoneSnapshot } from "@super-looi/contracts";
import type { PhoneGoal } from "@super-looi/orca-bridge-protocol";
import { PhoneError, type PhoneSession } from "./driver.js";

export const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function handoff(reason: string): never {
  throw new PhoneError({ stage: "verify", code: "needs_user", reason });
}

// Only emit a numeric probability bound to today's forecast for the selected city.
// No window string, including a label that looks like a prompt, reaches the agent.
export function rain(snapshot: PhoneSnapshot, city: string): string | undefined {
  const labels = snapshot.nodes.map(n => n.text.trim()).filter(Boolean);
  const day = /^(?:今天|今日|today\b)[：:\s]*/i;
  // Bind the day to its city header. A different city's tab may be visible on the same page.
  const today = labels.findIndex((label, index) => {
    const header = labels[index - 1];
    return (header === city || header === city + "市") && day.test(label);
  });
  if (today < 0) return;
  // Skip only known forecast fields. Any other label could start another city's card.
  const details = /^(?:晴天?|多云|阴天?|阵雨|小雨|中雨|大雨|雷阵雨|sunny|cloudy|[+−-]?\d{1,3}(?:\.\d+)?\s*(?:°(?:\s*[CF])?|℃|℉))(?:\s+|$)/i;
  let forecast = labels.slice(today, today + 12).join(" ").replace(day, "");
  while (details.test(forecast)) forecast = forecast.replace(details, "");
  // The probability itself can repeat the day heading.
  const match = /^(?:降水|降雨|下雨|precipitation|rain)(?:概率|几率|机率| chance)?[：:\s]*(100|[1-9]?\d)\s*[%％]/i.exec(forecast.replace(day, ""));
  if (match) return city + "今天降雨概率 " + match[1] + "%";
}

async function waitFor(session: PhoneSession, ready: (screen: PhoneSnapshot) => boolean, timeout = 5000, stable = false) {
  const end = Date.now() + timeout;
  let previous: PhoneSnapshot | undefined;
  do {
    await delay(180);
    const screen = session.observe();
    if (!screen || !ready(screen)) {
      previous = undefined;
      continue;
    }
    // Clock animates the keypad and Start control. Wait before dispatching, never replay a tap.
    if (!stable || (previous && previous.rotation === screen.rotation &&
      previous.displayId === screen.displayId && previous.app === screen.app &&
      JSON.stringify(previous.nodes) === JSON.stringify(screen.nodes))) return screen;
    previous = screen;
  } while (Date.now() < end);
  return handoff("请检查目标应用、所在城市和当前页面");
}

function timerValue(screen: PhoneSnapshot) {
  const setup = screen.nodes.find(n => n.resource.endsWith("/timer_setup_time"));
  const parts = setup?.text.match(/^(\d{1,2})\s*(?:h|小时|时)\s*(\d{1,2})\s*(?:m|分钟|分)\s*(\d{1,2})\s*(?:s|秒)$/i);
  if (parts) return Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
  const label = screen.nodes.find(n => /^(?:\d{1,2}:)?\d{1,2}:\d{2}$/.test(n.text));
  if (label) return label.text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  const unit = (key: string) => screen.nodes.find(n => n.resource.endsWith("/" + key))?.text;
  const h = unit("hours"), m = unit("minutes"), s = unit("seconds");
  if (m && s && [h ?? "0", m, s].every(value => /^\d{1,2}$/.test(value))) {
    return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
  }
}

function hasTimerInput(screen: PhoneSnapshot) {
  return screen.nodes.some(n => n.editable && n.resource.endsWith("/minutes")) ||
    new Set(screen.nodes.filter(n => n.clickable && /^\d$/.test(n.text)).map(n => n.text)).size === 10;
}

async function fillTimer(session: PhoneSession, minutes: number) {
  let screen = await waitFor(session, s => hasTimerInput(s) || s.nodes.some(n => n.clickable && /^(计时器?|倒计时|timers?)$/i.test(n.text)), 10000, true);
  if (!hasTimerInput(screen)) {
    const tab = screen.nodes.find(n => n.clickable && /^(计时器?|倒计时|timers?)$/i.test(n.text));
    if (!tab) return handoff("请打开计时器");
    session.act({ actionId: "tab", kind: "tap", snapshotId: screen.snapshotId, nodeId: tab.id });
    screen = await waitFor(session, hasTimerInput, 5000, true);
  }
  if (timerValue(screen) !== 0) return handoff("请先将计时器清零");
  const editor = screen.nodes.find(n => n.editable && n.resource.endsWith("/minutes"));
  if (editor) {
    session.act({ actionId: "minutes", kind: "setText", snapshotId: screen.snapshotId, nodeId: editor.id, value: String(minutes) });
  } else {
    const digits = String(minutes) + "00";
    for (let i = 0; i < digits.length; i++) {
      const keys = screen.nodes.filter(n => n.clickable && n.text === digits[i]);
      if (keys.length !== 1) return handoff("无法确认数字键");
      session.act({ actionId: String(i), kind: "tap", snapshotId: screen.snapshotId, nodeId: keys[0].id });
      const partial = Number(digits.slice(0, i + 1));
      const seconds = Math.floor(partial / 100) * 60 + partial % 100;
      screen = await waitFor(session, s => timerValue(s) === seconds, 2500, true);
    }
  }
  await waitFor(session, s => timerValue(s) === minutes * 60 &&
    s.nodes.some(n => n.clickable && /^(开始(计时)?|启动|start( timer)?)$/i.test(n.text)));
  return minutes + " 分钟计时器已填好，尚未启动";
}

export async function executeGoal(session: PhoneSession, goal: PhoneGoal) {
  session.send({ op: "open", token: session.token });
  if (goal.kind === "timer") return fillTimer(session, goal.minutes);
  const screen = await waitFor(session, s => Boolean(rain(s, goal.city)), 10000);
  return rain(screen, goal.city)!;
}

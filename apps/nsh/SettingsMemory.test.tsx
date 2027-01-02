import { expect, open, test } from "nsh/test";

test("Settings landscape shows long-term memory card and switches language in light mode", async () => {
  const app = await open("./App.tsx", {
    width: 844,
    height: 390,
    locale: "zh-CN",
    colorScheme: "light",
  });

  await app.waitFor("connection-settings", { timeout: 20_000 });
  await app.press("connection-settings");
  await app.waitFor("nav-settings", { timeout: 10_000 });
  await app.press("nav-settings");

  await app.waitFor("settings-memory-card", { timeout: 10_000 });
  await app.waitFor("每晚 03:00 自动整理记忆", { timeout: 10_000 });
  expect(app.texts()).toContain("长期记忆");
  expect(app.accessibility("memory-dream-toggle")?.checked).toBe("true");
  expect(app.shows("id:memory-view-activity-btn")).toBe(true);
  expect(app.shows("id:settings-wake-turn-card")).toBe(false);
  expect(app.shows("id:settings-wake-auto-turn-toggle")).toBe(false);

  await app.press("language-select");
  await app.press("English");
  await app.waitFor("Long-term memory", { timeout: 10_000 });
  expect(app.texts()).toContain("Organize memory nightly at 03:00");
});

test("Settings landscape renders long-term memory card cleanly in dark mode", async () => {
  const app = await open("./App.tsx", {
    width: 844,
    height: 390,
    locale: "zh-CN",
    colorScheme: "dark",
  });

  await app.waitFor("connection-settings", { timeout: 20_000 });
  await app.press("connection-settings");
  await app.waitFor("nav-settings", { timeout: 10_000 });
  await app.press("nav-settings");

  await app.waitFor("settings-memory-card", { timeout: 10_000 });
  await app.waitFor("每晚 03:00 自动整理记忆", { timeout: 10_000 });
  expect(app.texts()).toContain("长期记忆");
  expect(app.accessibility("memory-dream-toggle")?.checked).toBe("true");
  expect(app.shows("id:memory-view-activity-btn")).toBe(true);
  expect(app.shows("id:settings-wake-turn-card")).toBe(false);
  expect(app.shows("id:settings-wake-auto-turn-toggle")).toBe(false);
});

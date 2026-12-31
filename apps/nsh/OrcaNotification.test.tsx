import { expect, open, test } from "nsh/test";

test("OrcaNotificationBanner preserves face, exposes Decision API insight dialog, quick voice controls, and 3-way segmented settings across light/dark", async () => {
  const cases: Array<{
    locale: "zh-CN" | "en-US";
    colorScheme: "light" | "dark";
    reducedMotion: boolean;
  }> = [
    { locale: "zh-CN", colorScheme: "dark", reducedMotion: false },
    { locale: "en-US", colorScheme: "light", reducedMotion: true },
  ];

  for (const cfg of cases) {
    const app = await open("./OrcaNotificationProbe.tsx", {
      width: 844,
      height: 390,
      locale: cfg.locale,
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
    });

    try {
      await app.waitFor("orca-task-banner");
      expect(app.shows("id:orca-task-speak-btn")).toBe(true);
      expect(app.shows("id:orca-task-dismiss-btn")).toBe(true);
      expect(app.shows("id:looi-face")).toBe(true);

      // 1. Stop active voice readout, then trigger it back on
      await app.press("orca-task-speak-btn");
      await app.waitUntil(() => !app.shows("id:orca-task-banner-chip"));
      await app.press("orca-task-speak-btn");
      await app.waitFor("orca-task-banner-chip");

      // 2. Open Decision API detail dialog and verify decision insight metadata
      await app.press("orca-task-banner");
      await app.waitFor("orca-task-detail-dialog");
      expect(app.shows("id:orca-task-decision-card")).toBe(true);
      expect(app.texts().some((line) => line.includes("jev-decision-v2"))).toBe(true);
      expect(app.texts().some((line) => line.includes("94%"))).toBe(true);

      await app.press("orca-task-detail-close");
      await app.waitUntil(() => !app.shows("id:orca-task-detail-dialog"));

      // 3. Switch to multi-task quiet decision scenario & dismiss cleanly
      await app.press("probe-scenario-batch-quiet");
      await app.waitFor("orca-task-banner-chip");
      await app.press("orca-task-dismiss-btn");
      await app.waitUntil(() => !app.shows("id:orca-task-banner"));

      // 4. Verify simplified 3-mode settings without redundant checkboxes
      await app.press("probe-view-settings");
      await app.waitFor("orca-notification-card");
      expect(app.shows("id:orca-notify-mode-smart")).toBe(true);
      expect(app.shows("id:orca-notify-mode-silent")).toBe(true);
      expect(app.shows("id:orca-notify-mode-off")).toBe(true);
      expect(app.shows("id:orca-notify-decision-badge")).toBe(true);

      await app.press("orca-notify-mode-silent");
      await app.waitUntil(() => !app.shows("id:orca-notify-decision-badge"));

      await app.press("orca-notify-mode-off");
      await app.waitFor("orca-notification-mode-desc");
    } finally {
      app.dispose();
    }
  }
});

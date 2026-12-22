import { expect, open, test } from "nsh/test";

test("FeishuSettingsView supports one-click QR binding, zoom modal, region switch, expiry recovery, and collapsible manual config across light/dark and reduced motion", async () => {
  const cases: Array<{
    locale: "zh-CN" | "en-US";
    colorScheme: "light" | "dark";
    reducedMotion: boolean;
  }> = [
    { locale: "zh-CN", colorScheme: "light", reducedMotion: false },
    { locale: "en-US", colorScheme: "dark", reducedMotion: true },
  ];

  for (const cfg of cases) {
    const app = await open("./FeishuSettingsProbe.tsx", {
      width: 844,
      height: 390,
      locale: cfg.locale,
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
    });

    try {
      await app.waitFor("feishu-qr-bind-start");
      expect(app.shows("id:feishu-manual-toggle")).toBe(true);
      expect(app.shows("id:feishu-app-id")).toBe(false);

      // 1. Begin one-click QR binding
      await app.press("feishu-qr-bind-start");
      await app.waitFor("feishu-bind-qr");
      await app.waitFor("feishu-qr-user-code");
      expect(app.shows("id:feishu-qr-open-url")).toBe(true);
      expect(app.shows("id:feishu-qr-copy-url")).toBe(true);
      expect(app.shows("id:feishu-qr-cancel")).toBe(true);
      expect(app.texts()).toContain("LOOI-8888");

      // 2. Tap QR card to open enlarged zoom dialog and close it
      await app.press("feishu-bind-qr");
      await app.waitFor("feishu-bind-qr-zoom-dialog");
      expect(app.shows("id:feishu-bind-qr-zoom-open")).toBe(true);
      expect(app.shows("id:feishu-bind-qr-zoom-copy")).toBe(true);
      expect(app.shows("id:feishu-bind-qr-zoom-close")).toBe(true);
      await app.press("feishu-bind-qr-zoom-close");
      await app.waitUntil(() => !app.shows("id:feishu-bind-qr-zoom-dialog"));

      // 3. Auto-switched Lark notice updates inline without leaving QR mode
      await app.press("probe-switch-lark");
      await app.waitUntil(() =>
        app.texts().some((line) =>
          cfg.locale === "zh-CN"
            ? line.includes("已切至 Lark")
            : line.includes("Switched to Lark"),
        ),
      );

      // 4. Completion saves credentials in configured_idle state (opt-in inbound listening off by default),
      //    displays human-readable chat labels without raw chat_id, supports one-click self test send,
      //    and transitions to connected once the user enables receive messages.
      await app.press("probe-complete-bind");
      await app.waitFor("feishu-qr-succeeded");
      await app.waitFor("feishu-configured-summary");
      expect(app.texts()).toContain("cli_qr_lark_1 · Lark");
      expect(app.texts()).toContain(
        cfg.locale === "zh-CN" ? "已配置，未监听" : "Configured, not listening",
      );
      expect(app.shows("id:feishu-receive-messages-switch")).toBe(true);
      expect(app.shows("id:feishu-voice-alert-inbound-hint")).toBe(true);
      expect(app.shows("id:feishu-test-receive-id")).toBe(false);
      expect(app.texts().some((line) => line.includes("oc_probe_"))).toBe(false);
      expect(app.texts().some((line) => line.includes("LOOI 产品群"))).toBe(true);

      await app.press("feishu-receive-messages-switch");
      await app.waitUntil(() =>
        app.texts().includes(cfg.locale === "zh-CN" ? "已连接" : "Connected"),
      );
      expect(app.shows("id:feishu-voice-alert-inbound-hint")).toBe(false);

      await app.press("feishu-send-test-btn");
      await app.waitUntil(() =>
        app.texts().some((line) =>
          cfg.locale === "zh-CN"
            ? line.includes("测试消息已发送")
            : line.includes("Test message sent"),
        ),
      );
      expect(
        app.texts().some((line) =>
          cfg.locale === "zh-CN"
            ? line.includes("发出 · 私聊")
            : line.includes("OUT · Direct message"),
        ),
      ).toBe(true);

      // 5. Expiry shows single inline error without duplicate top banner; unrelated uiError still surfaces
      await app.press("feishu-qr-bind-start");
      await app.waitFor("feishu-bind-qr");
      await app.press("probe-expire-bind");
      await app.waitFor("feishu-qr-error");
      expect(app.shows("id:feishu-qr-retry")).toBe(true);
      expect(app.shows("id:feishu-error")).toBe(false);

      await app.press("probe-set-ui-error");
      await app.waitFor("feishu-error");
      expect(app.texts().some((line) => line.includes("ERR_FEISHU_INVALID_APP_ID"))).toBe(true);

      await app.press("feishu-qr-dismiss");
      await app.waitFor("feishu-qr-bind-start");

      // 6. Collapsible manual App ID / App Secret section expands cleanly via Accordion
      await app.press("feishu-manual-toggle");
      await app.waitFor("feishu-app-id");
      expect(app.shows("id:feishu-app-secret")).toBe(true);
      expect(app.shows("id:feishu-save-connect")).toBe(true);
    } finally {
      app.dispose();
    }
  }
});

import { expect, open, test } from "nsh/test";

test("Landscape Dual-Theme Models Tiers, Connections, Unavailable Plugin Tag, and Task Usage UI", async () => {
  const themes: Array<{
    colorScheme: "light" | "dark";
    reducedMotion: boolean;
  }> = [
    { colorScheme: "light", reducedMotion: false },
    { colorScheme: "dark", reducedMotion: true },
  ];

  for (const cfg of themes) {
    // 1. Role Slots (Main / Subagent / Small + Explicit Fallback Policy) + Connections
    const tiersApp = await open("./ModelsTieredProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
      host: { params: { scenario: "tiers" } },
    });
    try {
      await tiersApp.waitFor("tier-slot-main");
      await tiersApp.waitFor("tier-slot-subagent");
      await tiersApp.waitFor("tier-slot-small");
      expect(tiersApp.texts().some((line) => line.includes("gpt-5.4"))).toBe(true);
      expect(tiersApp.texts().some((line) => line.includes("k3.1-pro"))).toBe(true);
      expect(tiersApp.texts().some((line) => line.includes("MiniMax-M3.1-Flash"))).toBe(true);
      expect(tiersApp.texts().some((line) => line.includes("自动与显式回退策略"))).toBe(true);
      await tiersApp.waitFor("toggle-escalate-main");

      await tiersApp.press("tier-slot-subagent");
      await tiersApp.waitFor("toggle-escalate-subagent");
      await tiersApp.press("tier-slot-small");
      await tiersApp.waitFor("toggle-escalate-small");
      await tiersApp.press("tier-slot-main");
      await tiersApp.waitFor("select-tier-model-main");
      await tiersApp.waitFor("clear-tier-main-btn");

      // Toggle cross-tier auto-fallback on main & reset main back to auto-recommended
      await tiersApp.press("toggle-escalate-main");
      expect(tiersApp.texts().some((line) => line.includes("允许自动跨层回退（主 → 子 → 小）"))).toBe(true);
      await tiersApp.press("clear-tier-main-btn");
      expect(tiersApp.texts().some((line) => line.includes("自动推荐"))).toBe(true);

      // Switch to Installed Provider Connections tab
      await tiersApp.press("models-subtab-providers");
      await tiersApp.waitFor("brand-openai");
      await tiersApp.waitFor("brand-kimi");
      await tiersApp.waitFor("brand-minimax");
      await tiersApp.waitFor("brand-custom");
      await tiersApp.waitFor("install-provider-plugin-rail-btn");
      await tiersApp.press("brand-openai");
      expect(tiersApp.texts().some((line) => line.includes("已连接订阅账号"))).toBe(true);
      expect(tiersApp.texts().some((line) => line.includes("访问令牌将自动续期"))).toBe(true);
      expect(tiersApp.texts().some((line) => line.includes("授权已过期"))).toBe(false);
      expect(tiersApp.texts().some((line) => line.includes("授权有效期至"))).toBe(false);

      await tiersApp.press("install-provider-plugin-rail-btn");
      await tiersApp.waitFor("probe-opened-plugin-category");
      expect(tiersApp.texts()).toContain("model_providers");
    } finally {
      tiersApp.dispose();
    }

    // 1b. Single Provider Connected (Dynamic Auto-Recommendation across all 3 tiers)
    const autoRecApp = await open("./ModelsTieredProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
      host: { params: { scenario: "single-provider-auto" } },
    });
    try {
      await autoRecApp.waitFor("tier-slot-main");
      await autoRecApp.waitFor("tier-slot-subagent");
      await autoRecApp.waitFor("tier-slot-small");
      expect(autoRecApp.texts().some((line) => line.includes("gpt-5.4"))).toBe(true);
      expect(autoRecApp.texts().some((line) => line.includes("gpt-5.4-mini"))).toBe(true);
      expect(autoRecApp.texts().some((line) => line.includes("gpt-5.4-nano"))).toBe(true);
      expect(autoRecApp.texts().some((line) => line.includes("自动推荐"))).toBe(true);
    } finally {
      autoRecApp.dispose();
    }

    // 1c. Installed Provider Before Login (Defaults to Providers, Manual Switch to Tiers Preview)
    const previewApp = await open("./ModelsTieredProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
      host: { params: { scenario: "installed-unconnected" } },
    });
    try {
      await previewApp.waitFor("brand-openai");
      await previewApp.waitFor("brand-custom");
      await previewApp.waitFor("install-provider-plugin-rail-btn");
      expect(previewApp.accessibility("brand-openai")?.selected).toBe(true);
      expect(previewApp.shows("id:tier-slot-main")).toBe(false);

      await previewApp.press("models-subtab-tiers");
      await previewApp.waitFor("tier-slot-main");
      await previewApp.waitFor("tiers-open-connections-btn");
      expect(previewApp.texts().some((line) => line.includes("gpt-5.4"))).toBe(true);
      expect(previewApp.texts().some((line) => line.includes("gpt-5.4-mini"))).toBe(true);
      expect(previewApp.texts().some((line) => line.includes("gpt-5.4-nano"))).toBe(true);
      expect(previewApp.texts().some((line) => line.includes("前往连接"))).toBe(true);
      expect(previewApp.texts().some((line) => line.includes("自动与显式回退策略"))).toBe(false);
      expect(previewApp.shows("id:toggle-escalate-main")).toBe(false);
    } finally {
      previewApp.dispose();
    }

    // 2. Uninstalled Provider Plugin Tag on Tier Slot (without legacy migration banner)
    const unavailableApp = await open("./ModelsTieredProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
      host: { params: { scenario: "unavailable-plugin" } },
    });
    try {
      await unavailableApp.waitFor("tier-slot-small");
      await unavailableApp.press("tier-slot-small");
      expect(unavailableApp.texts().some((line) => line.includes("zai-coding-cn"))).toBe(true);
      expect(unavailableApp.texts().some((line) => line.includes("插件未安装"))).toBe(true);
      expect(unavailableApp.texts().some((line) => line.includes("当前绑定不可用，已自动回退至"))).toBe(true);
      expect(unavailableApp.texts().some((line) => line.includes("检测到保留的旧版模型配置"))).toBe(false);
    } finally {
      unavailableApp.dispose();
    }

    // 3. Task Model Usage Card (Main / Subagent / Small + Unreported) + Trace
    const tasksApp = await open("./ModelsTieredProbe.tsx", {
      width: 844,
      height: 390,
      locale: "zh-CN",
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
      host: { params: { scenario: "tasks" } },
    });
    try {
      await tasksApp.waitFor("task-model-usage-card");
      await tasksApp.waitFor("task-usage-tier-main");
      await tasksApp.waitFor("task-usage-tier-subagent");
      await tasksApp.waitFor("task-usage-tier-small");
      expect(tasksApp.texts().some((line) => line.includes("未上报"))).toBe(true);
      expect(tasksApp.texts().some((line) => line.includes("1,840"))).toBe(true);

      await tasksApp.press("task-tab-activity");
      await tasksApp.waitFor("task-trace");
      expect(tasksApp.texts().some((line) => line.includes("openai / gpt-5.4"))).toBe(true);
      expect(tasksApp.texts().some((line) => line.includes("kimi-coding / k3.1-pro"))).toBe(true);
      expect(tasksApp.texts().some((line) => line.includes("minimax-cn / MiniMax-M3.1-Flash"))).toBe(true);
    } finally {
      tasksApp.dispose();
    }
  }
});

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
      expect(tiersApp.texts().some((line) => line.includes("显式回退策略"))).toBe(true);

      await tiersApp.press("tier-slot-subagent");
      await tiersApp.waitFor("toggle-escalate-subagent");
      await tiersApp.press("tier-slot-main");
      await tiersApp.waitFor("select-tier-model-main");

      // Switch to Installed Provider Connections tab
      await tiersApp.press("models-subtab-providers");
      await tiersApp.waitFor("brand-openai");
      await tiersApp.waitFor("brand-kimi");
      await tiersApp.waitFor("brand-minimax");
      await tiersApp.waitFor("brand-custom");
      await tiersApp.waitFor("install-provider-plugin-rail-btn");

      await tiersApp.press("install-provider-plugin-rail-btn");
      await tiersApp.waitFor("probe-opened-plugin-category");
      expect(tiersApp.texts()).toContain("model_providers");
    } finally {
      tiersApp.dispose();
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
      expect(unavailableApp.texts().some((line) => line.includes("zai-coding-cn"))).toBe(true);
      expect(unavailableApp.texts().some((line) => line.includes("插件未安装"))).toBe(true);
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

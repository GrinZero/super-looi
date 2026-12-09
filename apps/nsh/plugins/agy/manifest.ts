import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const AGY_PLUGIN_ID = "agy";

export const agyManifest: PluginManifest = {
  id: AGY_PLUGIN_ID,
  version: "1.0.3",
  minHostApiVersion: 9,
  category: "productivity",
  icon: "sparkles",
  name: {
    "zh-CN": "Antigravity (agy)",
    "en-US": "Antigravity (agy)",
  },
  summary: {
    "zh-CN": "Google Antigravity 代理执行与远程任务委派",
    "en-US": "Antigravity CLI local agent & Remote Agents delegation",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.tools", "ai.intercept", "linux.exec", "network.https", "storage.secrets"],
  activation: "on_demand",
};

export default agyManifest;

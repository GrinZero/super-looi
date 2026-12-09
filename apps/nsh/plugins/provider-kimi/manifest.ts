import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PROVIDER_KIMI_PLUGIN_ID = "provider-kimi";

export const providerKimiManifest: PluginManifest = {
  id: PROVIDER_KIMI_PLUGIN_ID,
  version: "1.1.1",
  minHostApiVersion: 9,
  category: "model_providers",
  icon: "cloud",
  name: {
    "zh-CN": "Kimi / Moonshot 模型供给",
    "en-US": "Kimi / Moonshot Provider",
  },
  summary: {
    "zh-CN": "提供 Kimi Code 订阅 OAuth 与 Moonshot 国内/国际站 API 接入",
    "en-US": "Kimi Code subscription OAuth and Moonshot China/Global API channels",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.model_provider", "network.https", "storage.secrets"],
  activation: "startup",
};

export default providerKimiManifest;

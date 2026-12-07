import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PROVIDER_ZAI_PLUGIN_ID = "provider-zai";

export const providerZaiManifest: PluginManifest = {
  id: PROVIDER_ZAI_PLUGIN_ID,
  version: "1.1.0",
  minHostApiVersion: 7,
  category: "model_providers",
  icon: "cloud",
  name: {
    "zh-CN": "智谱 / Z.AI 模型供给",
    "en-US": "Z.AI / Zhipu GLM Provider",
  },
  summary: {
    "zh-CN": "提供智谱国内/国际标准 API 及 Coding Plan 专属高速接口",
    "en-US": "Zhipu BigModel / Z.AI Standard API and Coding Plan endpoints",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.model_provider", "network.https", "storage.secrets"],
  activation: "startup",
};

export default providerZaiManifest;

import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PROVIDER_XAI_PLUGIN_ID = "provider-xai";

export const providerXaiManifest: PluginManifest = {
  id: PROVIDER_XAI_PLUGIN_ID,
  version: "1.0.1",
  minHostApiVersion: 9,
  category: "model_providers",
  icon: "sparkles",
  name: {
    "zh-CN": "xAI / Grok 模型供给",
    "en-US": "xAI / Grok Provider",
  },
  summary: {
    "zh-CN": "提供 xAI 官方 API Key 与 SuperGrok / X Premium 订阅 OAuth 登录及 Grok Responses 模型目录",
    "en-US": "xAI API key and SuperGrok / X Premium OAuth authentication with Grok Responses models",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.model_provider", "network.https", "storage.secrets"],
  activation: "startup",
};

export default providerXaiManifest;

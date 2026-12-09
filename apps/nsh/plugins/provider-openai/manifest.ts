import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PROVIDER_OPENAI_PLUGIN_ID = "provider-openai";

export const providerOpenAiManifest: PluginManifest = {
  id: PROVIDER_OPENAI_PLUGIN_ID,
  version: "1.1.1",
  minHostApiVersion: 7,
  category: "model_providers",
  icon: "sparkles",
  name: {
    "zh-CN": "OpenAI / ChatGPT 模型供给",
    "en-US": "OpenAI / ChatGPT Provider",
  },
  summary: {
    "zh-CN": "提供 OpenAI API Key 与 ChatGPT 订阅 OAuth 登录及 Responses 模型目录",
    "en-US": "OpenAI API key and ChatGPT OAuth authentication with Responses models",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.model_provider", "network.https", "network.lan_room", "storage.secrets"],
  activation: "startup",
};

export default providerOpenAiManifest;

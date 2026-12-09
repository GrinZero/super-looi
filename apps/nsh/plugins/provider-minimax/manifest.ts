import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PROVIDER_MINIMAX_PLUGIN_ID = "provider-minimax";

export const providerMinimaxManifest: PluginManifest = {
  id: PROVIDER_MINIMAX_PLUGIN_ID,
  version: "1.1.1",
  minHostApiVersion: 9,
  category: "model_providers",
  icon: "cloud",
  name: {
    "zh-CN": "MiniMax 模型供给",
    "en-US": "MiniMax Provider",
  },
  summary: {
    "zh-CN": "提供 MiniMax 国内站 (minimaxi.com) 与国际站 (minimax.io) Anthropic Messages 接口",
    "en-US": "MiniMax China (minimaxi.com) and Global (minimax.io) Anthropic Messages endpoints",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.model_provider", "network.https", "storage.secrets"],
  activation: "startup",
};

export default providerMinimaxManifest;

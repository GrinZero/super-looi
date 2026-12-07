import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PROVIDER_XIAOMI_PLUGIN_ID = "provider-xiaomi";

export const providerXiaomiManifest: PluginManifest = {
  id: PROVIDER_XIAOMI_PLUGIN_ID,
  version: "1.1.0",
  minHostApiVersion: 7,
  category: "model_providers",
  icon: "cloud",
  name: {
    "zh-CN": "小米 MiMo 模型供给",
    "en-US": "Xiaomi MiMo Provider",
  },
  summary: {
    "zh-CN": "提供小米 MiMo 普通按量与 Token Plan（国内/新加坡/欧洲）多区域接入",
    "en-US": "Xiaomi MiMo Pay-as-you-go and Token Plan (CN / SGP / AMS) channels",
  },
  author: {
    name: "Super LOOI",
    verified: true,
  },
  permissions: ["ai.model_provider", "network.https", "storage.secrets"],
  activation: "startup",
};

export default providerXiaomiManifest;

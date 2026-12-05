import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { createPluginApiKeyAuth } from "../../../runtime/plugins/model-provider-helpers.js";
import { PROVIDER_ZAI_PLUGIN_ID, providerZaiManifest } from "../manifest.js";
import { ZAI_CODING_CN_MODELS, ZAI_MODELS } from "./models.js";

export function createProviderZaiDefinition(): PluginDefinition {
  return {
    manifest: providerZaiManifest,
    initialState: () => ({}),
    create(context: PluginContext): PluginRuntime {
      const disposers: Array<() => void> = [];
      return {
        async start() {
          if (!context.modelProviders) return;
          const providerApi = context.modelProviders;
          const channels = [
            {
              providerId: "zai-cn",
              label: "标准 API (国内 BigModel)",
              baseUrl: "https://open.bigmodel.cn/api/paas/v4",
              models: ZAI_CODING_CN_MODELS,
              envNames: ["ZHIPU_API_KEY", "ZAI_CN_API_KEY"],
            },
            {
              providerId: "zai-intl",
              label: "标准 API (国际 Z.AI)",
              baseUrl: "https://api.z.ai/api/paas/v4",
              models: ZAI_MODELS,
              envNames: ["ZAI_API_KEY"],
            },
            {
              providerId: "zai-coding-cn",
              label: "Coding Plan 专属 (国内)",
              baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
              models: ZAI_CODING_CN_MODELS,
              envNames: ["ZHIPU_API_KEY", "ZAI_CN_API_KEY"],
            },
            {
              providerId: "zai",
              label: "Coding Plan 专属 (国际)",
              baseUrl: "https://api.z.ai/api/coding/paas/v4",
              models: ZAI_MODELS,
              envNames: ["ZAI_API_KEY"],
            },
          ];

          for (const ch of channels) {
            disposers.push(
              providerApi.registerProvider({
                brandId: "zai",
                brandLabel: "智谱 / Z.AI",
                brandShortLabel: "智谱",
                order: 50,
                baseUrl: ch.baseUrl,
                channel: {
                  providerId: ch.providerId,
                  label: ch.label,
                  baseUrl: ch.baseUrl,
                  protocolLabel: "OpenAI Chat Completions",
                  authTypes: ["api_key"],
                  defaultModelId: "glm-5.3-flash",
                  pluginId: PROVIDER_ZAI_PLUGIN_ID,
                },
                auth: {
                  apiKey: createPluginApiKeyAuth({
                    name: `Z.AI (${ch.label}) API key`,
                    envNames: ch.envNames,
                  }),
                },
                models: ch.models,
              }),
            );
          }
        },
        async stop() {
          while (disposers.length > 0) {
            disposers.pop()?.();
          }
        },
      };
    },
  };
}

export default createProviderZaiDefinition;

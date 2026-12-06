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
              label: "@looi:runtimeStandardApiChinaBigmodel",
              authName: "BigModel CN API",
              baseUrl: "https://open.bigmodel.cn/api/paas/v4",
              models: ZAI_CODING_CN_MODELS,
              envNames: ["ZHIPU_API_KEY", "ZAI_CN_API_KEY"],
            },
            {
              providerId: "zai-intl",
              label: "@looi:runtimeStandardApiGlobalZai",
              authName: "Z.AI Global API",
              baseUrl: "https://api.z.ai/api/paas/v4",
              models: ZAI_MODELS,
              envNames: ["ZAI_API_KEY"],
            },
            {
              providerId: "zai-coding-cn",
              label: "@looi:runtimeCodingPlanChina",
              authName: "Coding Plan CN",
              baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
              models: ZAI_CODING_CN_MODELS,
              envNames: ["ZHIPU_API_KEY", "ZAI_CN_API_KEY"],
            },
            {
              providerId: "zai",
              label: "@looi:runtimeCodingPlanGlobal",
              authName: "Coding Plan Global",
              baseUrl: "https://api.z.ai/api/coding/paas/v4",
              models: ZAI_MODELS,
              envNames: ["ZAI_API_KEY"],
            },
          ];

          for (const ch of channels) {
            disposers.push(
              providerApi.registerProvider({
                brandId: "zai",
                brandLabel: "@looi:runtimeZhipuZai",
                brandShortLabel: "@looi:runtimeZhipu",
                order: 50,
                baseUrl: ch.baseUrl,
                channel: {
                  providerId: ch.providerId,
                  label: ch.label,
                  baseUrl: ch.baseUrl,
                  protocolLabel: "OpenAI Chat Completions",
                  authTypes: ["api_key"],
                  defaultModelId: "glm-5.3-flash",
                  recommendedModels: {
                    main: ["glm-5.4", "glm-5.3", "glm-5.3-flash"],
                    subagent: ["glm-5.3-flash", "glm-5.3", "glm-5.4"],
                    small: ["glm-5.3-flash"],
                  },
                  pluginId: PROVIDER_ZAI_PLUGIN_ID,
                },
                auth: {
                  apiKey: createPluginApiKeyAuth({
                    name: `Z.AI (${ch.authName}) API key`,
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

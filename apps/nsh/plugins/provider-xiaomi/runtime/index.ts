import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { createPluginApiKeyAuth } from "../../../runtime/plugins/model-provider-helpers.js";
import {
  PROVIDER_XIAOMI_PLUGIN_ID,
  providerXiaomiManifest,
} from "../manifest.js";
import {
  XIAOMI_MODELS,
  XIAOMI_TOKEN_PLAN_AMS_MODELS,
  XIAOMI_TOKEN_PLAN_CN_MODELS,
  XIAOMI_TOKEN_PLAN_SGP_MODELS,
} from "./models.js";

export function createProviderXiaomiDefinition(): PluginDefinition {
  return {
    manifest: providerXiaomiManifest,
    initialState: () => ({}),
    create(context: PluginContext): PluginRuntime {
      const disposers: Array<() => void> = [];
      return {
        async start() {
          if (!context.modelProviders) return;
          const providerApi = context.modelProviders;
          const channels = [
            {
              providerId: "xiaomi",
              label: "普通按量 API",
              baseUrl: "https://api.xiaomimimo.com/v1",
              models: XIAOMI_MODELS,
            },
            {
              providerId: "xiaomi-token-plan-cn",
              label: "Token Plan (国内)",
              baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
              models: XIAOMI_TOKEN_PLAN_CN_MODELS,
            },
            {
              providerId: "xiaomi-token-plan-sgp",
              label: "Token Plan (新加坡)",
              baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
              models: XIAOMI_TOKEN_PLAN_SGP_MODELS,
            },
            {
              providerId: "xiaomi-token-plan-ams",
              label: "Token Plan (欧洲)",
              baseUrl: "https://token-plan-ams.xiaomimimo.com/v1",
              models: XIAOMI_TOKEN_PLAN_AMS_MODELS,
            },
          ];

          for (const ch of channels) {
            disposers.push(
              providerApi.registerProvider({
                brandId: "xiaomi",
                brandLabel: "小米 MiMo",
                brandShortLabel: "小米",
                order: 40,
                baseUrl: ch.baseUrl,
                channel: {
                  providerId: ch.providerId,
                  label: ch.label,
                  baseUrl: ch.baseUrl,
                  protocolLabel: "OpenAI Chat Completions",
                  authTypes: ["api_key"],
                  defaultModelId: "mimo-v2.6-flash",
                  pluginId: PROVIDER_XIAOMI_PLUGIN_ID,
                },
                auth: {
                  apiKey: createPluginApiKeyAuth({
                    name: `Xiaomi MiMo (${ch.label}) API key`,
                    envNames: ["XIAOMI_API_KEY", "MIMO_API_KEY"],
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

export default createProviderXiaomiDefinition;

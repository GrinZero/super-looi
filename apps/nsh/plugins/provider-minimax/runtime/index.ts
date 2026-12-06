import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { createPluginApiKeyAuth } from "../../../runtime/plugins/model-provider-helpers.js";
import {
  PROVIDER_MINIMAX_PLUGIN_ID,
  providerMinimaxManifest,
} from "../manifest.js";
import { MINIMAX_CN_MODELS, MINIMAX_GLOBAL_MODELS } from "./models.js";

export function createProviderMinimaxDefinition(): PluginDefinition {
  return {
    manifest: providerMinimaxManifest,
    initialState: () => ({}),
    create(context: PluginContext): PluginRuntime {
      const disposers: Array<() => void> = [];
      return {
        async start() {
          if (!context.modelProviders) return;
          const providerApi = context.modelProviders;
          disposers.push(
            providerApi.registerProvider({
              brandId: "minimax",
              brandLabel: "MiniMax",
              brandShortLabel: "MiniMax",
              order: 30,
              baseUrl: "https://api.minimaxi.com/anthropic",
              channel: {
                providerId: "minimax-cn",
                label: "@looi:runtimeChinaMinimaxicom",
                baseUrl: "https://api.minimaxi.com/anthropic",
                modelListBaseUrl: "https://api.minimaxi.com/v1",
                protocolLabel: "Anthropic Messages",
                authTypes: ["api_key"],
                defaultModelId: "MiniMax-M3.1-Flash",
                recommendedModels: {
                  main: ["MiniMax-M3", "MiniMax-M3.1-Flash"],
                  subagent: ["MiniMax-M3.1-Flash", "MiniMax-M3"],
                  small: ["MiniMax-M3.1-Flash"],
                },
                pluginId: PROVIDER_MINIMAX_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "MiniMax China API key",
                  envNames: ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"],
                }),
              },
              models: MINIMAX_CN_MODELS,
            }),
            providerApi.registerProvider({
              brandId: "minimax",
              brandLabel: "MiniMax",
              brandShortLabel: "MiniMax",
              order: 30,
              baseUrl: "https://api.minimax.io/anthropic",
              channel: {
                providerId: "minimax",
                label: "@looi:runtimeGlobalMinimaxio",
                baseUrl: "https://api.minimax.io/anthropic",
                modelListBaseUrl: "https://api.minimax.io/v1",
                protocolLabel: "Anthropic Messages",
                authTypes: ["api_key"],
                defaultModelId: "MiniMax-M3.1-Flash",
                recommendedModels: {
                  main: ["MiniMax-M3", "MiniMax-M3.1-Flash"],
                  subagent: ["MiniMax-M3.1-Flash", "MiniMax-M3"],
                  small: ["MiniMax-M3.1-Flash"],
                },
                pluginId: PROVIDER_MINIMAX_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "MiniMax Global API key",
                  envNames: ["MINIMAX_API_KEY"],
                }),
              },
              models: MINIMAX_GLOBAL_MODELS,
            }),
          );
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

export default createProviderMinimaxDefinition;

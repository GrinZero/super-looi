import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { createPluginApiKeyAuth } from "../../../runtime/plugins/model-provider-helpers.js";
import { PROVIDER_KIMI_PLUGIN_ID, providerKimiManifest } from "../manifest.js";
import {
  KIMI_CODING_MODELS,
  MOONSHOT_CN_MODELS,
  MOONSHOT_GLOBAL_MODELS,
} from "./models.js";
import { createKimiCodeOAuth } from "./oauth.js";

export function createProviderKimiDefinition(): PluginDefinition {
  return {
    manifest: providerKimiManifest,
    initialState: () => ({}),
    create(context: PluginContext): PluginRuntime {
      const disposers: Array<() => void> = [];
      return {
        async start() {
          if (!context.modelProviders) return;
          const providerApi = context.modelProviders;
          disposers.push(
            providerApi.registerProvider({
              brandId: "kimi",
              brandLabel: "Kimi",
              brandShortLabel: "Kimi",
              order: 20,
              baseUrl: "https://api.kimi.com/coding/v1",
              channel: {
                providerId: "kimi-coding",
                label: "@looi:runtimeKimiCodeSubscription",
                baseUrl: "https://api.kimi.com/coding/v1",
                protocolLabel: "OpenAI Chat Completions",
                authTypes: ["oauth", "api_key"],
                defaultModelId: "k3.1-pro",
                recommendedModels: {
                  main: ["k3.1-pro", "k3"],
                  subagent: ["kimi-for-coding", "k3.1-pro"],
                  small: ["kimi-for-coding-highspeed", "kimi-for-coding"],
                },
                pluginId: PROVIDER_KIMI_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "Kimi API key",
                  envNames: ["KIMI_API_KEY"],
                }),
                oauth: createKimiCodeOAuth(),
              },
              models: KIMI_CODING_MODELS,
            }),
            providerApi.registerProvider({
              brandId: "kimi",
              brandLabel: "Kimi",
              brandShortLabel: "Kimi",
              order: 20,
              baseUrl: "https://api.moonshot.cn/v1",
              channel: {
                providerId: "moonshotai-cn",
                label: "@looi:runtimeMoonshotPlatformChina",
                baseUrl: "https://api.moonshot.cn/v1",
                protocolLabel: "OpenAI Chat Completions",
                authTypes: ["api_key"],
                defaultModelId: "kimi-k3.1-pro",
                recommendedModels: {
                  main: ["kimi-k3.1-pro", "kimi-k3"],
                  subagent: ["kimi-k2.7-code", "kimi-k2.6"],
                  small: ["kimi-k2.6", "kimi-k2.7-code"],
                },
                pluginId: PROVIDER_KIMI_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "Moonshot China API key",
                  envNames: ["MOONSHOT_API_KEY"],
                }),
              },
              models: MOONSHOT_CN_MODELS,
            }),
            providerApi.registerProvider({
              brandId: "kimi",
              brandLabel: "Kimi",
              brandShortLabel: "Kimi",
              order: 20,
              baseUrl: "https://api.moonshot.ai/v1",
              channel: {
                providerId: "moonshotai",
                label: "@looi:runtimeMoonshotPlatformGlobal",
                baseUrl: "https://api.moonshot.ai/v1",
                protocolLabel: "OpenAI Chat Completions",
                authTypes: ["api_key"],
                defaultModelId: "kimi-k3.1-pro",
                recommendedModels: {
                  main: ["kimi-k3.1-pro", "kimi-k3"],
                  subagent: ["kimi-k2.7-code", "kimi-k2.6"],
                  small: ["kimi-k2.6", "kimi-k2.7-code"],
                },
                pluginId: PROVIDER_KIMI_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "Moonshot Global API key",
                  envNames: ["MOONSHOT_API_KEY"],
                }),
              },
              models: MOONSHOT_GLOBAL_MODELS,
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

export default createProviderKimiDefinition;

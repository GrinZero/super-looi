import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { createPluginApiKeyAuth } from "../../../runtime/plugins/model-provider-helpers.js";
import {
  PROVIDER_OPENAI_PLUGIN_ID,
  providerOpenAiManifest,
} from "../manifest.js";
import { OPENAI_MODELS } from "./models.js";
import { createOpenAiChatGptOAuth } from "./oauth.js";

export function createProviderOpenAiDefinition(): PluginDefinition {
  return {
    manifest: providerOpenAiManifest,
    initialState: () => ({}),
    create(context: PluginContext): PluginRuntime {
      const disposers: Array<() => void> = [];
      return {
        async start() {
          if (!context.modelProviders) return;
          disposers.push(
            context.modelProviders.registerProvider({
              brandId: "openai",
              brandLabel: "OpenAI / ChatGPT",
              brandShortLabel: "OpenAI",
              order: 10,
              baseUrl: "https://api.openai.com/v1",
              channel: {
                providerId: "openai",
                label: "@looi:runtimeOfficialApiChatgptSubscription",
                baseUrl: "https://api.openai.com/v1",
                protocolLabel: "OpenAI Responses",
                onlineModelListOnly: true,
                authTypes: ["oauth", "api_key"],
                defaultModelId: "gpt-5.4",
                recommendedModels: {
                  main: ["gpt-5.4", "gpt-5.2", "gpt-5.1", "gpt-5", "gpt-4.1", "gpt-4o"],
                  subagent: ["gpt-5.4-mini", "gpt-5-mini", "gpt-4.1-mini", "gpt-4o-mini", "gpt-5.4"],
                  small: ["gpt-5.4-nano", "gpt-5-nano", "gpt-5.4-mini", "gpt-5-mini", "gpt-4.1-mini", "gpt-4o-mini"],
                },
                pluginId: PROVIDER_OPENAI_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "OpenAI API key",
                  envNames: ["OPENAI_API_KEY"],
                }),
                oauth: createOpenAiChatGptOAuth(
                  context.lan,
                  context.scope,
                  context.secrets,
                ),
              },
              models: OPENAI_MODELS,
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

export default createProviderOpenAiDefinition;

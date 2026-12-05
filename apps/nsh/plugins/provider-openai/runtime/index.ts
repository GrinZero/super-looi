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
                pluginId: PROVIDER_OPENAI_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "OpenAI API key",
                  envNames: ["OPENAI_API_KEY"],
                }),
                oauth: createOpenAiChatGptOAuth(),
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

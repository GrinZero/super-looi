import type {
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { createPluginApiKeyAuth } from "../../../runtime/plugins/model-provider-helpers.js";
import {
  PROVIDER_XAI_PLUGIN_ID,
  providerXaiManifest,
} from "../manifest.js";
import { XAI_MODELS } from "./models.js";
import { createXaiSubscriptionOAuth } from "./oauth.js";

export function createProviderXaiDefinition(): PluginDefinition {
  return {
    manifest: providerXaiManifest,
    initialState: () => ({}),
    create(context: PluginContext): PluginRuntime {
      const disposers: Array<() => void> = [];
      return {
        async start() {
          if (!context.modelProviders) return;
          disposers.push(
            context.modelProviders.registerProvider({
              brandId: "xai",
              brandLabel: "xAI / Grok",
              brandShortLabel: "xAI",
              order: 60,
              baseUrl: "https://api.x.ai/v1",
              channel: {
                providerId: "xai",
                label: "@looi:runtimeOfficialApiSupergrokSubscription",
                baseUrl: "https://api.x.ai/v1",
                protocolLabel: "OpenAI Responses",
                authTypes: ["oauth", "api_key"],
                defaultModelId: "grok-4.7",
                recommendedModels: {
                  main: ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3"],
                  subagent: ["grok-4.6", "grok-4.5", "grok-4.3", "grok-4.7"],
                  small: ["grok-4.3", "grok-4.5", "grok-4.6"],
                },
                pluginId: PROVIDER_XAI_PLUGIN_ID,
              },
              auth: {
                apiKey: createPluginApiKeyAuth({
                  name: "xAI API key",
                  envNames: ["XAI_API_KEY"],
                }),
                oauth: createXaiSubscriptionOAuth(),
              },
              models: XAI_MODELS,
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

export default createProviderXaiDefinition;

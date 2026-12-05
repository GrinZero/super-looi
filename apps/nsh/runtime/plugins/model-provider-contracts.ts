import type {
  DynamicOAuthAuthSpec,
  DynamicProviderModelSpec,
  LlmBrandId,
  LlmChannelSpec,
  ModelProviderCatalogRegistry,
  RegisteredProviderSpec,
} from "@super-looi/runtime/agent/llm-providers";
import type { EffectScope } from "./contracts.js";

export type {
  DynamicOAuthAuthSpec,
  DynamicProviderModelSpec,
  LlmBrandId,
  LlmChannelSpec,
  ModelProviderCatalogRegistry,
  RegisteredProviderSpec,
};

export interface PluginModelProviderRegistration
  extends Omit<RegisteredProviderSpec, "pluginId"> {}

export interface PluginModelProviderCapability {
  registerProvider(
    spec: PluginModelProviderRegistration,
    scope?: EffectScope,
  ): () => void;
  listRegisteredProviderIds(): string[];
}

export interface ModelProviderPluginSettingsProps {
  pluginId: string;
  brandId: string;
  brandLabel: string;
  channels: ReadonlyArray<{
    providerId: string;
    label: string;
    baseUrl: string;
    protocolLabel: string;
    authTypes: ReadonlyArray<"api_key" | "oauth">;
    defaultModelId: string;
    hint?: string;
  }>;
  modelCatalog?: readonly DynamicProviderModelSpec[];
  onNavigateToModels?: () => void;
}

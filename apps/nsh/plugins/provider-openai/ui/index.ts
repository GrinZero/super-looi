import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_OPENAI_PLUGIN_ID } from "../manifest";
import { OpenAiProviderSettingsView } from "./SettingsView";

export const providerOpenAiUiModule: PluginUiModule = {
  pluginId: PROVIDER_OPENAI_PLUGIN_ID,
  SettingsView: OpenAiProviderSettingsView,
};

export default providerOpenAiUiModule;

// Official icon: https://developers.openai.com/favicon.png
import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_OPENAI_PLUGIN_ID } from "../manifest";
import { OpenAiProviderSettingsView } from "./SettingsView";

export const providerOpenAiUiModule: PluginUiModule = {
  pluginId: PROVIDER_OPENAI_PLUGIN_ID,
  logo,
  SettingsView: OpenAiProviderSettingsView,
};

export default providerOpenAiUiModule;

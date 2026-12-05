import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_KIMI_PLUGIN_ID } from "../manifest";
import { KimiProviderSettingsView } from "./SettingsView";

export const providerKimiUiModule: PluginUiModule = {
  pluginId: PROVIDER_KIMI_PLUGIN_ID,
  SettingsView: KimiProviderSettingsView,
};

export default providerKimiUiModule;

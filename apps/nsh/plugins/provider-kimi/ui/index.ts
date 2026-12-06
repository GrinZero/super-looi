// Official icon: https://www.kimi.com/pwa-192.png
import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_KIMI_PLUGIN_ID } from "../manifest";
import { KimiProviderSettingsView } from "./SettingsView";

export const providerKimiUiModule: PluginUiModule = {
  pluginId: PROVIDER_KIMI_PLUGIN_ID,
  logo,
  SettingsView: KimiProviderSettingsView,
};

export default providerKimiUiModule;

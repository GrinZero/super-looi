// Official icon: https://www.minimax.io/favicon.ico
import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_MINIMAX_PLUGIN_ID } from "../manifest";
import { MinimaxProviderSettingsView } from "./SettingsView";

export const providerMinimaxUiModule: PluginUiModule = {
  pluginId: PROVIDER_MINIMAX_PLUGIN_ID,
  logo,
  SettingsView: MinimaxProviderSettingsView,
};

export default providerMinimaxUiModule;

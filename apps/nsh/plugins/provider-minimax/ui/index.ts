import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_MINIMAX_PLUGIN_ID } from "../manifest";
import { MinimaxProviderSettingsView } from "./SettingsView";

export const providerMinimaxUiModule: PluginUiModule = {
  pluginId: PROVIDER_MINIMAX_PLUGIN_ID,
  SettingsView: MinimaxProviderSettingsView,
};

export default providerMinimaxUiModule;

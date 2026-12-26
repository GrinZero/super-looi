import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_XAI_PLUGIN_ID } from "../manifest";
import { XaiProviderSettingsView } from "./SettingsView";

export const providerXaiUiModule: PluginUiModule = {
  pluginId: PROVIDER_XAI_PLUGIN_ID,
  SettingsView: XaiProviderSettingsView,
};

export default providerXaiUiModule;

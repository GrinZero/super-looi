import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_XIAOMI_PLUGIN_ID } from "../manifest";
import { XiaomiProviderSettingsView } from "./SettingsView";

export const providerXiaomiUiModule: PluginUiModule = {
  pluginId: PROVIDER_XIAOMI_PLUGIN_ID,
  SettingsView: XiaomiProviderSettingsView,
};

export default providerXiaomiUiModule;

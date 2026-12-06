// Official icon: https://cdn.cnbj1.fds.api.mi-img.com/aife/mimo-blog-fe/doc_build/mimo.ico
import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_XIAOMI_PLUGIN_ID } from "../manifest";
import { XiaomiProviderSettingsView } from "./SettingsView";

export const providerXiaomiUiModule: PluginUiModule = {
  pluginId: PROVIDER_XIAOMI_PLUGIN_ID,
  logo,
  SettingsView: XiaomiProviderSettingsView,
};

export default providerXiaomiUiModule;

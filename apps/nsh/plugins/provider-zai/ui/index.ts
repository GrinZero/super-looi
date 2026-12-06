// Official icon: https://z-cdn.chatglm.cn/z-ai/static/logo.svg
import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import { PROVIDER_ZAI_PLUGIN_ID } from "../manifest";
import { ZaiProviderSettingsView } from "./SettingsView";

export const providerZaiUiModule: PluginUiModule = {
  pluginId: PROVIDER_ZAI_PLUGIN_ID,
  logo,
  SettingsView: ZaiProviderSettingsView,
};

export default providerZaiUiModule;

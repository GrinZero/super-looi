// Artwork from the Lark desktop client, Contents/Resources/app.icns.
import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { FeishuPluginCommand, FeishuPluginState } from "../contracts";
import { FeishuSettingsView } from "./SettingsView";

export const feishuUiModule: PluginUiModule<FeishuPluginState, FeishuPluginCommand> = {
  pluginId: "feishu",
  logo,
  SettingsView: FeishuSettingsView,
};

export default feishuUiModule;

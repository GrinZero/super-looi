import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { FeishuPluginCommand, FeishuPluginState } from "../contracts";
import { FeishuSettingsView } from "./SettingsView";

export const feishuUiModule: PluginUiModule<FeishuPluginState, FeishuPluginCommand> = {
  pluginId: "feishu",
  SettingsView: FeishuSettingsView,
};

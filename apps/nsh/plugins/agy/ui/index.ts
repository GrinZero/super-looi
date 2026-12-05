import agyLogo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { AgyPluginCommand, AgyPluginState } from "../contracts";
import { AGY_PLUGIN_ID } from "../manifest";
import { AgySettingsView } from "./SettingsView";

export const agyUiModule: PluginUiModule<AgyPluginState, AgyPluginCommand> = {
  pluginId: AGY_PLUGIN_ID,
  logo: agyLogo,
  SettingsView: AgySettingsView,
};

export default agyUiModule;

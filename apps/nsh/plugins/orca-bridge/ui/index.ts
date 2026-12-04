import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { OrcaBridgePluginCommand, OrcaBridgePluginState } from "../contracts";
import { OrcaBridgeSettingsView } from "./SettingsView";

export const orcaBridgeUiModule: PluginUiModule<OrcaBridgePluginState, OrcaBridgePluginCommand> = {
  pluginId: "orca-bridge",
  logo,
  SettingsView: OrcaBridgeSettingsView,
};

export default orcaBridgeUiModule;

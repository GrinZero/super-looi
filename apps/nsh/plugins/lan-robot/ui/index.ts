import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { Command, State } from "../contracts";
import { SettingsView, StageCanvas } from "./Views";

export default { pluginId: "lan-robot", SettingsView, StageCanvas } satisfies PluginUiModule<State, Command>;

import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { GitLabPluginCommand, GitLabPluginState } from "../contracts";
import { GitLabSettingsView } from "./SettingsView";

export const gitlabUiModule: PluginUiModule<GitLabPluginState, GitLabPluginCommand> = {
  pluginId: "gitlab",
  logo,
  SettingsView: GitLabSettingsView,
};

export default gitlabUiModule;

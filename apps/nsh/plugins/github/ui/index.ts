import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { GitHubPluginCommand, GitHubPluginState } from "../contracts";
import { GitHubSettingsView } from "./SettingsView";

export const githubUiModule: PluginUiModule<GitHubPluginState, GitHubPluginCommand> = {
  pluginId: "github",
  logo,
  SettingsView: GitHubSettingsView,
};

export default githubUiModule;

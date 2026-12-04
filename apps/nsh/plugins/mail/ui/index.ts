import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { MailPluginCommand, MailPluginState } from "../contracts";
import { MailSettingsView } from "./SettingsView";

export const mailUiModule: PluginUiModule<MailPluginState, MailPluginCommand> = {
  pluginId: "mail",
  logo,
  SettingsView: MailSettingsView,
};

export default mailUiModule;

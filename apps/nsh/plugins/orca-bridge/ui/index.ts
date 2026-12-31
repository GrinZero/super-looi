import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { OrcaBridgePluginCommand, OrcaBridgePluginState } from "../contracts";
import { OrcaBridgeSettingsView } from "./SettingsView";
import { TaskNotificationBanner } from "./TaskNotificationBanner";

export const orcaBridgeUiModule: PluginUiModule<OrcaBridgePluginState, OrcaBridgePluginCommand> = {
  pluginId: "orca-bridge",
  logo,
  SettingsView: OrcaBridgeSettingsView,
  FloatingBanner: TaskNotificationBanner,
  hasFloatingBanner: (ctx) => Boolean(ctx.state()?.taskBanner),
  floatingBannerPreservesFace: true,
};

export default orcaBridgeUiModule;

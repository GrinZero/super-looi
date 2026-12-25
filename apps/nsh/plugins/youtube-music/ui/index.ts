import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { YouTubeMusicCommand, YouTubeMusicState } from "../contracts";
import { YOUTUBE_MUSIC_PLUGIN_ID } from "../manifest";
import { YouTubeMusicSettingsView } from "./SettingsView";

export { YouTubeMusicSettingsView };

export const youtubeMusicUiModule: PluginUiModule<YouTubeMusicState, YouTubeMusicCommand> = {
  pluginId: YOUTUBE_MUSIC_PLUGIN_ID,
  SettingsView: YouTubeMusicSettingsView,
};

export default youtubeMusicUiModule;

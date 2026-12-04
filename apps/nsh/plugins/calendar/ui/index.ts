import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { CalendarPluginCommand, CalendarPluginState } from "../contracts";
import { CALENDAR_PLUGIN_ID } from "../manifest";
import { CalendarSettingsView } from "./SettingsView";
import { CalendarStageCanvas } from "./StageCanvas";
import {
  CalendarStageCapsule,
  CalendarStageCompanion,
  CalendarStageDrawer,
} from "./StageChrome";

export {
  CalendarSettingsView,
  CalendarStageCanvas,
  CalendarStageCapsule,
  CalendarStageCompanion,
  CalendarStageDrawer,
};

export const calendarUiModule: PluginUiModule<CalendarPluginState, CalendarPluginCommand> = {
  pluginId: CALENDAR_PLUGIN_ID,
  logo,
  SettingsView: CalendarSettingsView,
  StageCapsule: CalendarStageCapsule,
  StageCompanion: CalendarStageCompanion,
  StageDrawer: CalendarStageDrawer,
  StageCanvas: CalendarStageCanvas,
};

export default calendarUiModule;

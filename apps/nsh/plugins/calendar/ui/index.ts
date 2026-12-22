import logo from "./logo.png";
import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { CalendarPluginCommand, CalendarPluginState } from "../contracts";
import { CALENDAR_PLUGIN_ID } from "../manifest";
import { readCalendarState } from "./copy";
import { CalendarSettingsView } from "./SettingsView";
import { CalendarPreMeetingCard } from "./PreMeetingCard";
import { CalendarStageCanvas } from "./StageCanvas";
import {
  CalendarStageCapsule,
  CalendarStageCompanion,
  CalendarStageDrawer,
} from "./StageChrome";

export {
  CalendarPreMeetingCard,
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
  FloatingBanner: CalendarPreMeetingCard,
  hasFloatingBanner: (ctx) => {
    const s = readCalendarState(ctx.state());
    return !s.stage.open && Boolean(s.activeReminderCard && Date.now() < s.activeReminderCard.expiresAtMs);
  },
};

export default calendarUiModule;

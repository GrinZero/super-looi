import { computed, Text, View } from "nsh";
import { isWithinQuietHours } from "../../generated/looi-ui-shared.js";
import { t } from "../../i18n";
import type { createAppStore } from "../../store";
import { ActionButton, ToggleSwitch } from "../Controls";
import { ModelSegmentedTabs } from "../ModelPrimitives";

/** 48pt context header strip for the Schedules space aligned with global ModelSegmentedTabs. */
export function SchedulesContextBar(props: {
  store: ReturnType<typeof createAppStore>;
  onNewRule: () => void;
  onAddQuietWindow: () => void;
}) {
  const quietNow = computed(() => {
    const tick = props.store.scheduleClockTick();
    return isWithinQuietHours(new Date(tick), props.store.scheduleSettings());
  });

  const tabs = () => [
    {
      value: "rules" as const,
      testID: "schedules-subview-rules",
      label: t("schedulesTabRules", { count: props.store.scheduleRules().length }),
    },
    {
      value: "quiet" as const,
      testID: "schedules-subview-quiet",
      label: t("schedulesTabQuiet"),
      showDot: quietNow(),
      dotTone: "warning" as const,
      dotTestID: "quiet-active-header-dot",
    },
  ];

  return (
    <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2 h-11">
      <ModelSegmentedTabs
        accessibilityLabel={t("schedules")}
        value={props.store.scheduleSubView()}
        items={tabs()}
        onChange={(sub) => props.store.setScheduleSubView(sub)}
      />

      <View class="flex-row items-center gap-2 shrink-0">
        <View class="min-h-11 px-3 rounded-xl border border-border bg-muted flex-row items-center gap-2">
          <Text class="text-foreground text-xs font-medium">
            {t("scheduleAutoFollowUp")}
          </Text>
          <ToggleSwitch
            testID="schedule-auto-followup-toggle"
            accessibilityLabel={t("scheduleAutoFollowUp")}
            checked={props.store.scheduleSettings().autoFollowUpEnabled}
            hitSlop={8}
            onChange={(value) => props.store.setAutoFollowUpEnabled(value)}
          />
        </View>

        <If
          when={props.store.scheduleSubView() === "rules"}
          else={
            <ActionButton
              compact
              kind="primary"
              testID="schedule-add-quiet-btn"
              label={t("scheduleAddQuietWindow")}
              onPress={() => props.onAddQuietWindow()}
            />
          }
        >
          <ActionButton
            compact
            kind="primary"
            testID="schedule-new-rule-btn"
            label={t("scheduleNewRule")}
            onPress={() => props.onNewRule()}
          />
        </If>
      </View>
    </View>
  );
}

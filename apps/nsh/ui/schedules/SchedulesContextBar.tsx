import { computed, Text, View } from "nsh";
import { Popover } from "nsh/base";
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
        <If when={props.store.scheduleSubView() === "rules"}>
          <View class="min-h-11 px-3 rounded-xl border border-border bg-muted flex-row items-center gap-2">
            <Popover
              placement="bottom"
              offset={6}
              popupClass="max-w-60 rounded-xl border border-border bg-popover p-3 shadow-lg transition duration-150 motion-reduce:transition-none"
              popupStartingClass="opacity-0 scale-95 -translate-y-1"
              popupEndingClass="opacity-0 scale-95"
              trigger={
                <View class="min-h-8 justify-center rounded-md px-0.5 hover:opacity-80">
                  <Text class="text-foreground text-xs font-medium">
                    {t("scheduleAutoFollowUp")}
                  </Text>
                </View>
              }
            >
              <Text class="text-muted-foreground text-xs">
                {t("scheduleAutoFollowUpPopover")}
              </Text>
            </Popover>
            <ToggleSwitch
              testID="schedule-auto-followup-toggle"
              accessibilityLabel={t("scheduleAutoFollowUp")}
              checked={props.store.scheduleSettings().autoFollowUpEnabled}
              hitSlop={8}
              onChange={(value) => props.store.setAutoFollowUpEnabled(value)}
            />
          </View>
        </If>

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

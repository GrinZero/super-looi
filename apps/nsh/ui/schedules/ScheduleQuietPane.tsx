import { computed, Scroll, Text, View } from "nsh";
import {
  isWithinQuietHours,
  type QuietHoursWindow,
} from "../../generated/looi-ui-shared.js";
import { t } from "../../i18n";
import type { createAppStore } from "../../store";
import { ActionButton, IconButton, ToggleSwitch } from "../Controls";
import {
  formatDaysLabel,
  formatQuietRange,
  permissionStatusLabel,
} from "./schedules-utils";

/** Landscape split Quiet Hours configuration and window list with destructive confirmation. */
export function ScheduleQuietPane(props: {
  store: ReturnType<typeof createAppStore>;
  onAddQuietWindow: () => void;
  onEditQuietWindow: (win: QuietHoursWindow) => void;
}) {
  const quietNow = computed(() => {
    const tick = props.store.scheduleClockTick();
    return isWithinQuietHours(new Date(tick), props.store.scheduleSettings());
  });

  const handleDeleteQuiet = (win: QuietHoursWindow) => {
    if (typeof props.store.removeQuietHoursWindowWithUndo === "function") {
      props.store.removeQuietHoursWindowWithUndo(win.id);
    } else {
      props.store.removeQuietHoursWindow(win.id);
    }
  };

  const addQuietPreset = (preset: "night" | "noon") => {
    if (preset === "night") {
      props.store.addQuietHoursWindow({
        label: t("scheduleQuietPresetNight"),
        startMinute: 23 * 60,
        endMinute: 8 * 60,
        enabled: true,
      });
    } else {
      props.store.addQuietHoursWindow({
        label: t("scheduleQuietPresetNoon"),
        startMinute: 12 * 60 + 30,
        endMinute: 14 * 60,
        daysOfWeek: [1, 2, 3, 4, 5],
        enabled: true,
      });
    }
  };

  return (
    <View class="flex-1 min-h-0 flex-row gap-3">
      <Scroll class="w-[46%] min-w-0 min-h-0" contentClass="gap-3 pb-4">
        <View class="rounded-2xl bg-card border border-border p-4 gap-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text role="header" class="flex-1 text-foreground text-sm font-semibold">
              {t("quietHoursMasterLabel")}
            </Text>
            <ToggleSwitch
              testID="quiet-master-toggle"
              accessibilityLabel={t("quietHoursMasterLabel")}
              checked={props.store.scheduleSettings().quietHoursEnabled}
              hitSlop={10}
              onChange={(checked) => props.store.setQuietHoursEnabled(checked)}
            />
          </View>

          <View
            testID="quiet-live-status"
            class={
              quietNow()
                ? "rounded-xl bg-warning-bg border border-warning-border p-3 flex-row items-center gap-2"
                : "rounded-xl bg-muted border border-border p-3 flex-row items-center gap-2"
            }
          >
            <View
              class={
                quietNow()
                  ? "w-2 h-2 rounded-full bg-warning shrink-0"
                  : "w-2 h-2 rounded-full bg-subtle-text shrink-0"
              }
            />
            <Text
              class={
                quietNow()
                  ? "flex-1 text-warning text-xs font-medium"
                  : "flex-1 text-muted-foreground text-xs"
              }
            >
              {quietNow() ? t("quietHoursActiveNow") : t("quietHoursInactiveNow")}
            </Text>
          </View>
        </View>

        <View class="rounded-2xl bg-card border border-border p-4 gap-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-sm font-semibold">
                {t("scheduleNotificationPermission")}
              </Text>
              <Text class="text-muted-foreground text-xs">
                {permissionStatusLabel(props.store.schedulePermission().notification)}
              </Text>
            </View>
            <If when={props.store.schedulePermission().notification !== "granted"}>
              <ActionButton
                compact
                testID="schedule-request-permission-btn"
                label={
                  props.store.schedulePermission().notification === "denied"
                    ? t("scheduleOpenNotificationSettings")
                    : t("scheduleRequestPermission")
                }
                onPress={() => {
                  if (props.store.schedulePermission().notification === "denied") {
                    void props.store.openSystemSettingsFor?.("notification");
                  } else {
                    void props.store.requestSchedulePermission();
                  }
                }}
              />
            </If>
          </View>

          <If when={Boolean(props.store.scheduleExactAlarm()?.degraded)}>
            <View
              testID="schedule-exact-alarm-degraded"
              class="rounded-xl bg-warning-bg border border-warning-border p-3 gap-2"
            >
              <Text class="text-warning text-xs font-semibold">
                {t("scheduleExactAlarmDegradedTitle")}
              </Text>
              <Text class="text-warning text-xs">
                {t("scheduleExactAlarmDegradedDesc", {
                  reason: props.store.scheduleExactAlarm()?.reason ?? "",
                })}
              </Text>
              <If when={Boolean(props.store.scheduleExactAlarm()?.canOpenSettings)}>
                <View class="flex-row">
                  <ActionButton
                    compact
                    testID="schedule-open-exact-alarm-settings"
                    label={t("scheduleOpenSystemSettings")}
                    onPress={() => {
                      void props.store.openScheduleExactAlarmSettings();
                    }}
                  />
                </View>
              </If>
            </View>
          </If>
        </View>
      </Scroll>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl bg-card border border-border overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-4 gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text role="header" class="text-foreground text-sm font-semibold">
              {t("quietWindowsHeader")}
            </Text>
            <Text
              class="text-muted-foreground text-xs"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {String(props.store.scheduleSettings().quietHours.length)}
            </Text>
          </View>

          <If
            when={props.store.scheduleSettings().quietHours.length > 0}
            else={
              <View
                testID="quiet-windows-empty"
                class="rounded-xl bg-background border border-border p-4 gap-3 items-start"
              >
                <Text class="text-muted-foreground text-xs">{t("quietWindowsEmpty")}</Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="quiet-empty-add-btn"
                    label={t("scheduleAddQuietWindow")}
                    onPress={() => props.onAddQuietWindow()}
                  />
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="quiet-preset-night-btn"
                    label={t("scheduleQuietPresetNight")}
                    onPress={() => addQuietPreset("night")}
                  />
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="quiet-preset-noon-btn"
                    label={t("scheduleQuietPresetNoon")}
                    onPress={() => addQuietPreset("noon")}
                  />
                </View>
              </View>
            }
          >
            <If when={!props.store.scheduleSettings().quietHoursEnabled}>
              <View
                testID="quiet-master-off-banner"
                class="rounded-xl border border-border bg-muted px-3 py-2"
              >
                <Text class="text-muted-foreground text-xs">
                  {t("scheduleQuietMasterOffHint")}
                </Text>
              </View>
            </If>
            <View
              class={
                props.store.scheduleSettings().quietHoursEnabled
                  ? "gap-3"
                  : "gap-3 opacity-60"
              }
            >
              <Each of={props.store.scheduleSettings().quietHours} key={(win) => win.id}>
                {(win) => (
                  <View
                    testID={`quiet-window-card-${win().id}`}
                    class="rounded-xl bg-background border border-border p-3 gap-2"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-foreground text-sm font-semibold">
                          {win().label || formatQuietRange(win())}
                        </Text>
                        <Text
                          class="text-muted-foreground text-xs"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {`${formatQuietRange(win())} · ${formatDaysLabel(win().daysOfWeek)}`}
                        </Text>
                      </View>
                      <ToggleSwitch
                        testID={`quiet-window-toggle-${win().id}`}
                        accessibilityLabel={win().label || formatQuietRange(win())}
                        checked={win().enabled}
                        hitSlop={10}
                        onChange={(checked) =>
                          props.store.updateQuietHoursWindow(win().id, {
                            enabled: checked,
                          })
                        }
                      />
                    </View>
                    <View class="flex-row items-center justify-end gap-2">
                      <IconButton
                        icon="pencil"
                        kind="outline"
                        testID={`quiet-window-edit-${win().id}`}
                        label={`${t("editEllipsis")} · ${win().label || formatQuietRange(win())}`}
                        onPress={() => props.onEditQuietWindow(win())}
                      />
                      <IconButton
                        icon="trash"
                        kind="danger"
                        testID={`quiet-window-delete-${win().id}`}
                        label={`${t("delete")} · ${win().label || formatQuietRange(win())}`}
                        onPress={() => handleDeleteQuiet(win())}
                      />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </View>
  );
}

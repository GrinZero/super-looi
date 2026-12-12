import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { HorizontalValueSlider } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import { resolveActionIconName, type HomeController } from "./home-actions";

export function HomeLightDimmerCard(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const dimmer = () => props.appliance().capabilities.dimmer;
  const colorPresets = () => [
    { k: 2700, label: t("homeColorWarm") },
    { k: 4000, label: t("homeColorNatural") },
    { k: 5000, label: t("homeColorDaylight") },
    { k: 6500, label: t("homeColorCool") },
  ];

  return (
    <If when={Boolean(dimmer())}>
      <View class="rounded-2xl border border-border bg-card p-4 gap-4">
        <View class="gap-2">
          <View class="flex-row items-center justify-between">
            <View class="flex-row items-center gap-2">
              <ActionIcon name="sun" tone="foreground" size={16} />
              <Text class="text-foreground text-sm font-semibold">{t("brightness")}</Text>
            </View>
            <Text class="text-foreground text-sm font-bold">
              {dimmer()?.brightnessPercent ?? 80}%
            </Text>
          </View>
          <HorizontalValueSlider
            testID={`detail-dimmer-${props.appliance().id}`}
            min={1}
            max={100}
            step={1}
            value={dimmer()?.brightnessPercent ?? 80}
            disabled={!dimmer()?.controllable}
            accessibilityLabel={t("brightness")}
            onChange={() => {}}
            onChangeEnd={(val) => {
              const dm = dimmer();
              if (dm) props.ctrl.setLightBrightness(dm.entityId, val);
            }}
          />
        </View>

        <If when={Boolean(dimmer()?.colorTempRange)}>
          <View class="gap-2.5 pt-2.5 border-t border-border">
            <View class="flex-row items-center justify-between">
              <Text class="text-foreground text-sm font-semibold">{t("colorTemperature")}</Text>
              <Text class="text-muted-foreground text-xs font-semibold">
                {dimmer()?.colorTempKelvin ?? 4000}K
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5 flex-wrap">
              {colorPresets().map((preset) => (
                <Button
                  testID={`detail-ct-${preset.k}`}
                  onPress={() => {
                    const dm = dimmer();
                    if (dm) props.ctrl.setLightColorTemp(dm.entityId, preset.k);
                  }}
                  class={
                    Math.abs((dimmer()?.colorTempKelvin ?? 4000) - preset.k) < 400
                      ? "flex-1 min-w-16 min-h-10 px-2 rounded-xl bg-lighting-bg border border-lighting-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "flex-1 min-w-16 min-h-10 px-2 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <Text
                    class={
                      Math.abs((dimmer()?.colorTempKelvin ?? 4000) - preset.k) < 400
                        ? "text-lighting text-xs font-semibold"
                        : "text-foreground text-xs font-medium"
                    }
                  >
                    {preset.label}
                  </Text>
                </Button>
              ))}
            </View>
            <HorizontalValueSlider
              testID={`detail-ct-slider-${props.appliance().id}`}
              min={dimmer()?.colorTempRange?.[0] ?? 2700}
              max={dimmer()?.colorTempRange?.[1] ?? 6500}
              step={100}
              value={dimmer()?.colorTempKelvin ?? 4000}
              disabled={!dimmer()?.controllable}
              accessibilityLabel={t("colorTemperature")}
              onChange={() => {}}
              onChangeEnd={(val) => {
                const dm = dimmer();
                if (dm) props.ctrl.setLightColorTemp(dm.entityId, val);
              }}
            />
          </View>
        </If>
      </View>
    </If>
  );
}

export function HomeThermostatCard(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const cap = () => props.appliance().capabilities;
  const therm = () => cap().thermostat;

  return (
    <If when={Boolean(therm())}>
      <View class="rounded-2xl border border-border bg-card p-4 gap-3.5">
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-foreground text-sm font-semibold">
              {props.appliance().icon === "kettle"
                ? t("homeKettleTargetTemp")
                : t("targetTemperature")}
            </Text>
            <If when={therm()?.currentTemp !== undefined}>
              <Text class="text-muted-foreground text-xs">
                {props.appliance().icon === "kettle"
                  ? t("homeKettleCurrentTemp")
                  : t("homeCurrentTemp")}{" "}
                {therm()?.currentTemp}
                {therm()?.unit ?? "°C"}
              </Text>
            </If>
          </View>

          <View class="flex-row items-center gap-2">
            <Button
              testID={`detail-therm-dec-${props.appliance().id}`}
              accessibilityLabel={t("homeDecreaseTempA11y")}
              disabled={
                !therm()?.controllable ||
                (therm()?.targetTemp ?? 26) <= (therm()?.minTemp ?? 16)
              }
              onPress={() => {
                const th = therm();
                if (th) {
                  props.ctrl.adjustThermostat(
                    th.entityId,
                    th.domain,
                    th.targetTemp - th.step,
                    th.minTemp,
                    th.maxTemp,
                    th.step,
                  );
                }
              }}
              class="w-11 h-11 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            >
              <ActionIcon name="minus" tone="foreground" size={15} />
            </Button>

            <View class="min-w-16 px-2.5 py-2 rounded-xl bg-muted border border-border items-center justify-center">
              <Text class="text-foreground text-lg font-bold">
                {therm()?.targetTemp}
                {therm()?.unit ?? "°C"}
              </Text>
            </View>

            <Button
              testID={`detail-therm-inc-${props.appliance().id}`}
              accessibilityLabel={t("homeIncreaseTempA11y")}
              disabled={
                !therm()?.controllable ||
                (therm()?.targetTemp ?? 26) >= (therm()?.maxTemp ?? 31)
              }
              onPress={() => {
                const th = therm();
                if (th) {
                  props.ctrl.adjustThermostat(
                    th.entityId,
                    th.domain,
                    th.targetTemp + th.step,
                    th.minTemp,
                    th.maxTemp,
                    th.step,
                  );
                }
              }}
              class="w-11 h-11 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            >
              <ActionIcon name="plus" tone="foreground" size={15} />
            </Button>
          </View>
        </View>

        <HorizontalValueSlider
          testID={`detail-therm-slider-${props.appliance().id}`}
          min={therm()?.minTemp ?? 16}
          max={therm()?.maxTemp ?? 31}
          step={therm()?.step ?? 0.5}
          value={therm()?.targetTemp ?? 26}
          disabled={!therm()?.controllable}
          accessibilityLabel={t("targetTemperature")}
          onChange={() => {}}
          onChangeEnd={(val) => {
            const th = therm();
            if (th) {
              props.ctrl.adjustThermostat(
                th.entityId,
                th.domain,
                val,
                th.minTemp,
                th.maxTemp,
                th.step,
              );
            }
          }}
        />

        <If when={(cap().actions?.length ?? 0) > 0}>
          <View class="flex-row items-center gap-2 flex-wrap pt-2.5 border-t border-border">
            <Each of={cap().actions ?? []} key={(act) => act.id}>
              {(act) => (
                <Button
                  testID={`detail-act-${act().id}`}
                  onPress={() => props.ctrl.triggerAction(act())}
                  class={
                    act().tone === "primary"
                      ? "flex-1 min-w-28 min-h-11 px-4 rounded-xl bg-primary flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "flex-1 min-w-28 min-h-11 px-4 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <ActionIcon
                    name={resolveActionIconName(act())}
                    tone={act().tone === "primary" ? "primaryFg" : "foreground"}
                    size={16}
                  />
                  <Text
                    class={
                      act().tone === "primary"
                        ? "text-primary-foreground text-sm font-semibold"
                        : "text-foreground text-sm font-medium"
                    }
                  >
                    {act().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type {
  HomeAppliance,
  ResolvedApplianceCardView,
} from "../../generated/looi-ui-shared.js";
import { HorizontalValueSlider } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import type { HomeController } from "./home-actions";

export function HomeClimateCardBody(props: {
  ctrl: HomeController;
  app: () => HomeAppliance;
  cardView: () => ResolvedApplianceCardView;
}) {
  const clim = () => props.cardView().climateBody;
  const therm = () => clim()?.thermostat;
  const modeBar = () => clim()?.modeBar;
  const fanCtrl = () => clim()?.fanControl;
  const swingToggle = () => clim()?.swingToggle;

  return (
    <If when={Boolean(clim())}>
      <View class="gap-2 mt-1">
        <If when={Boolean(therm())}>
          <View class="flex-row items-center justify-between gap-2 rounded-xl bg-muted border border-border px-2.5 py-1.5">
            <Button
              testID={`home-therm-minus-${props.app().id}`}
              hitSlop={6}
              disabled={!therm()?.controllable}
              accessibilityLabel={t("homeDecreaseTempA11y")}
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
              class="w-8 h-8 rounded-lg bg-card border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
            >
              <ActionIcon name="minus" tone="foreground" size={14} />
            </Button>

            <View class="items-center justify-center">
              <Text class="text-foreground text-base font-bold">
                {therm()?.readoutText}
              </Text>
            </View>

            <Button
              testID={`home-therm-plus-${props.app().id}`}
              hitSlop={6}
              disabled={!therm()?.controllable}
              accessibilityLabel={t("homeIncreaseTempA11y")}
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
              class="w-8 h-8 rounded-lg bg-card border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
            >
              <ActionIcon name="plus" tone="foreground" size={14} />
            </Button>
          </View>
        </If>

        <If when={Boolean(clim()?.showModeBar && modeBar())}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={(modeBar()?.options ?? []).slice(0, 4)} key={(opt) => opt.value}>
              {(opt) => (
                <Button
                  testID={`home-mode-${props.app().id}-${opt().value}`}
                  hitSlop={{ top: 8, bottom: 8 }}
                  disabled={!modeBar()?.controllable}
                  selected={modeBar()?.currentMode === opt().value}
                  onPress={() => {
                    const mb = modeBar();
                    if (mb) props.ctrl.selectMode(mb, opt().value);
                  }}
                  class={
                    modeBar()?.currentMode === opt().value
                      ? "min-h-7 px-2.5 rounded-lg bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      : "min-h-7 px-2.5 rounded-lg bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  }
                >
                  <Text
                    class={
                      modeBar()?.currentMode === opt().value
                        ? "text-foreground text-xs font-semibold"
                        : "text-muted-foreground text-xs font-medium"
                    }
                  >
                    {opt().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </If>

        <If when={Boolean(clim()?.showFanLevel && fanCtrl())}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={(fanCtrl()?.options ?? []).slice(0, 4)} key={(opt) => opt.value}>
              {(opt) => (
                <Button
                  testID={`home-fan-${props.app().id}-${opt().value}`}
                  hitSlop={{ top: 8, bottom: 8 }}
                  disabled={!fanCtrl()?.controllable}
                  selected={fanCtrl()?.currentValue === opt().value}
                  onPress={() => {
                    const fc = fanCtrl();
                    if (fc) props.ctrl.dispatchChoicePrimitive(fc, opt().value);
                  }}
                  class={
                    fanCtrl()?.currentValue === opt().value
                      ? "min-h-7 px-2.5 rounded-lg bg-airflow-bg border border-airflow-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      : "min-h-7 px-2.5 rounded-lg bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  }
                >
                  <Text
                    class={
                      fanCtrl()?.currentValue === opt().value
                        ? "text-airflow text-xs font-semibold"
                        : "text-foreground text-xs font-medium"
                    }
                  >
                    {opt().label}
                  </Text>
                </Button>
              )}
            </Each>
            <If when={Boolean(clim()?.showSwingToggle && swingToggle())}>
              <Button
                testID={`home-swing-${props.app().id}`}
                hitSlop={{ top: 8, bottom: 8 }}
                disabled={!swingToggle()?.controllable}
                selected={Boolean(swingToggle()?.isOn)}
                onPress={() => {
                  const st = swingToggle();
                  if (st) props.ctrl.dispatchTogglePrimitive(st);
                }}
                class={
                  swingToggle()?.isOn
                    ? "min-h-7 px-2.5 rounded-lg bg-airflow-bg border border-airflow-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                    : "min-h-7 px-2.5 rounded-lg bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                }
              >
                <Text
                  class={
                    swingToggle()?.isOn
                      ? "text-airflow text-xs font-semibold"
                      : "text-foreground text-xs font-medium"
                  }
                >
                  {swingToggle()?.label ?? t("homeSwingDefault")}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

export function HomeLightCardBody(props: {
  ctrl: HomeController;
  app: () => HomeAppliance;
  cardView: () => ResolvedApplianceCardView;
}) {
  const light = () => props.cardView().lightBody;
  const dimKey = () => `light-dim:${props.app().id}`;
  const ctKey = () => `light-ct:${props.app().id}`;
  const shownBrightness = () =>
    Math.round(props.ctrl.readSlider(dimKey(), light()?.brightnessPercent ?? 80));
  const shownColorTemp = () =>
    Math.round(props.ctrl.readSlider(ctKey(), light()?.activeColorTempKelvin ?? 4000));
  const presetLabel = (k: number) =>
    k <= 3000
      ? t("homeColorWarm")
      : k <= 4500
        ? t("homeColorNeutral")
        : k <= 5500
          ? t("homeColorDaylight")
          : t("homeColorCool");

  return (
    <If when={Boolean(light())}>
      <View class="gap-2 mt-1">
        <View class="gap-1">
          <View class="flex-row items-center justify-between">
            <Text class="text-muted-foreground text-xs">{t("brightness")}</Text>
            <Text
              class="text-foreground text-xs font-semibold"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {shownBrightness()}%
            </Text>
          </View>
          <HorizontalValueSlider
            testID={`home-light-dimmer-${props.app().id}`}
            min={1}
            max={100}
            step={1}
            value={shownBrightness()}
            disabled={!light()?.controllable}
            accessibilityLabel={t("brightness")}
            onChange={(val) => props.ctrl.setSliderDraft(dimKey(), val)}
            onChangeEnd={(val) => {
              props.ctrl.commitSliderDraft(dimKey(), val);
              const lb = light();
              if (lb) props.ctrl.setLightBrightness(lb.entityId, val);
            }}
          />
        </View>

        <If when={(light()?.colorTempPresets.length ?? 0) > 0}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={light()?.colorTempPresets ?? []} key={(k) => String(k)}>
              {(k) => (
                <Button
                  testID={`home-light-ct-${props.app().id}-${k()}`}
                  hitSlop={{ top: 8, bottom: 8 }}
                  disabled={!light()?.controllable}
                  selected={Math.abs(shownColorTemp() - k()) < 400}
                  onPress={() => {
                    props.ctrl.commitSliderDraft(ctKey(), k());
                    const lb = light();
                    if (lb) props.ctrl.setLightColorTemp(lb.entityId, k());
                  }}
                  class={
                    Math.abs(shownColorTemp() - k()) < 400
                      ? "min-h-7 px-2 rounded-lg bg-lighting-bg border border-lighting-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      : "min-h-7 px-2 rounded-lg bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  }
                >
                  <Text
                    class={
                      Math.abs(shownColorTemp() - k()) < 400
                        ? "text-lighting text-xs font-semibold"
                        : "text-foreground text-xs font-medium"
                    }
                  >
                    {presetLabel(k())}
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

export function HomeMultiGangCardBody(props: {
  ctrl: HomeController;
  cardView: () => ResolvedApplianceCardView;
}) {
  const channels = () => props.cardView().multiGangChannels;

  return (
    <If when={Boolean(channels())}>
      <View class="flex-row items-center gap-1.5 mt-1">
        <Each of={channels() ?? []} key={(ch) => ch.id}>
          {(ch) => (
            <Button
              testID={`home-gang-${ch().id}`}
              hitSlop={{ top: 4, bottom: 4 }}
              disabled={!ch().controllable}
              selected={ch().isOn}
              onPress={() => props.ctrl.togglePower(ch().entityId, ch().domain, ch().isOn)}
              class={
                ch().isOn
                  ? "flex-1 min-h-9 rounded-xl bg-verified-bg border border-verified-border px-2 py-1 items-center justify-center gap-0.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  : "flex-1 min-h-9 rounded-xl bg-muted border border-border px-2 py-1 items-center justify-center gap-0.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
              }
            >
              <ActionIcon
                name="power"
                tone={ch().isOn ? "verified" : "muted"}
                size={12}
              />
              <Text
                class={
                  ch().isOn
                    ? "text-verified text-xs font-semibold"
                    : "text-foreground text-xs font-medium"
                }
                style={{ numberOfLines: 1 }}
              >
                {ch().label}
              </Text>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

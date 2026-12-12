import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type {
  ChoiceControlPrimitive,
  RangeControlPrimitive,
  ToggleControlPrimitive,
} from "@super-looi/home-devices";
import type { HomeAppliance, ModeBarCapability } from "../../generated/looi-ui-shared.js";
import { HorizontalValueSlider, SelectField } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import type { HomeController } from "./home-actions";

export function HomeExtraControlsSection(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const extraChoices = () =>
    (props.appliance().capabilities.controls ?? []).filter(
      (c): c is ChoiceControlPrimitive => c.kind === "choice" && c.id !== "mode",
    );
  const extraRanges = () =>
    (props.appliance().capabilities.controls ?? []).filter(
      (c): c is RangeControlPrimitive =>
        c.kind === "range" &&
        c.id !== "thermostat" &&
        c.id !== "brightness" &&
        c.id !== "color_temp",
    );
  const extraToggles = () => {
    const auxIds = new Set(
      (props.appliance().capabilities.auxiliaryToggles ?? []).map((item) => item.id),
    );
    const gangIds = new Set(
      (props.appliance().capabilities.multiGang?.channels ?? []).map((item) => item.id),
    );
    const camIds = new Set(
      (props.appliance().capabilities.visionStream?.featureToggles ?? []).map((item) => item.id),
    );
    return (props.appliance().capabilities.controls ?? []).filter(
      (c): c is ToggleControlPrimitive =>
        c.kind === "toggle" &&
        c.id !== "power" &&
        c.role !== "primary_power" &&
        !auxIds.has(c.id) &&
        !gangIds.has(c.id) &&
        !camIds.has(c.id),
    );
  };

  return (
    <If
      when={
        extraChoices().length > 0 || extraRanges().length > 0 || extraToggles().length > 0
      }
    >
      <View class="gap-4">
        <If when={extraToggles().length > 0}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">{t("primaryControls")}</Text>
            <View class="flex-row items-center gap-2 flex-wrap">
              <Each of={extraToggles()} key={(tog) => tog.id}>
                {(tog) => (
                  <Button
                    testID={`detail-ctrl-toggle-${tog().id}`}
                    disabled={!tog().controllable}
                    selected={tog().isOn}
                    onPress={() => props.ctrl.dispatchTogglePrimitive(tog())}
                    class={
                      tog().isOn
                        ? "min-h-11 px-3.5 rounded-xl bg-verified-bg border border-verified-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        : "min-h-11 px-3.5 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                    }
                  >
                    <ActionIcon
                      name={tog().isOn ? "check" : "power"}
                      tone={tog().isOn ? "verified" : "muted"}
                      size={14}
                    />
                    <Text
                      class={
                        tog().isOn
                          ? "text-verified text-xs font-semibold"
                          : "text-foreground text-xs font-medium"
                      }
                    >
                      {tog().label}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>

        <Each of={extraChoices()} key={(c) => c.id}>
          {(choiceCtrl) => (
            <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-foreground text-sm font-semibold">{choiceCtrl().label}</Text>
                <Text class="text-muted-foreground text-xs font-semibold">
                  {choiceCtrl().options.find((o) => o.value === choiceCtrl().currentValue)?.label ??
                    choiceCtrl().currentValue}
                </Text>
              </View>
              <If
                when={choiceCtrl().options.length > 10}
                else={
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Each of={choiceCtrl().options} key={(opt) => opt.value}>
                      {(opt) => (
                        <Button
                          testID={`detail-ctrl-choice-${choiceCtrl().id}-${opt().value}`}
                          disabled={!choiceCtrl().controllable}
                          selected={choiceCtrl().currentValue === opt().value}
                          onPress={() => props.ctrl.dispatchChoicePrimitive(choiceCtrl(), opt().value)}
                          class={
                            choiceCtrl().currentValue === opt().value
                              ? "flex-1 min-w-20 min-h-11 px-3 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                              : "flex-1 min-w-20 min-h-11 px-3 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          }
                        >
                          <Text
                            class={
                              choiceCtrl().currentValue === opt().value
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
                }
              >
                <SelectField
                  testID={`detail-ctrl-select-${choiceCtrl().id}`}
                  label={choiceCtrl().label}
                  items={choiceCtrl().options.map((opt) => ({
                    value: opt.value,
                    title: opt.label,
                  }))}
                  value={choiceCtrl().currentValue}
                  disabled={!choiceCtrl().controllable}
                  onChange={(val) => props.ctrl.dispatchChoicePrimitive(choiceCtrl(), val)}
                />
              </If>
            </View>
          )}
        </Each>

        <Each of={extraRanges()} key={(r) => r.id}>
          {(rangeCtrl) => {
            const rangeKey = () => `range:${rangeCtrl().entityId}:${rangeCtrl().id}`;
            const shownVal = () => props.ctrl.readSlider(rangeKey(), rangeCtrl().value);
            return (
              <View class="rounded-2xl border border-border bg-card p-4 gap-3">
                <View class="flex-row items-center justify-between">
                  <Text class="text-foreground text-sm font-semibold">{rangeCtrl().label}</Text>
                  <Text
                    class="text-foreground text-lg font-bold"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {shownVal()}
                    {rangeCtrl().unit ?? ""}
                  </Text>
                </View>
                <HorizontalValueSlider
                  testID={`detail-ctrl-range-${rangeCtrl().id}`}
                  min={rangeCtrl().min}
                  max={rangeCtrl().max}
                  step={rangeCtrl().step > 0 ? rangeCtrl().step : 1}
                  value={shownVal()}
                  disabled={!rangeCtrl().controllable}
                  accessibilityLabel={rangeCtrl().label}
                  onChange={(val) => props.ctrl.setSliderDraft(rangeKey(), val)}
                  onChangeEnd={(val) => {
                    props.ctrl.commitSliderDraft(rangeKey(), val);
                    props.ctrl.dispatchRangePrimitive(rangeCtrl(), val);
                  }}
                />
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

export function HomeExpandableModeGrid(props: {
  ctrl: HomeController;
  applianceId: () => string;
  modeCap: () => ModeBarCapability | undefined;
  testIdPrefix: string;
}) {
  const isExpanded = () => props.ctrl.expandedProgramsId() === props.applianceId();
  const visibleOptions = () => {
    const mb = props.modeCap();
    if (!mb) return [];
    if (mb.options.length <= 8 || isExpanded()) return mb.options;
    const head = mb.options.slice(0, 7);
    if (head.some((opt) => opt.value === mb.currentMode)) return head;
    const activeOpt = mb.options.find((opt) => opt.value === mb.currentMode);
    return activeOpt ? [...mb.options.slice(0, 6), activeOpt] : head;
  };
  const hiddenCount = () => {
    const total = props.modeCap()?.options.length ?? 0;
    return total > 8 ? total - 7 : 0;
  };

  return (
    <View
      style={{
        display: "grid",
        gridTemplateColumns:
          (props.modeCap()?.options.length ?? 0) >= 5 ? "repeat(3, 1fr)" : "repeat(2, 1fr)",
        gap: 8,
      }}
    >
      <Each of={visibleOptions()} key={(opt) => opt.value}>
        {(opt) => (
          <Button
            testID={`${props.testIdPrefix}-${opt().value}`}
            disabled={!props.modeCap()?.controllable}
            selected={props.modeCap()?.currentMode === opt().value}
            onPress={() => {
              const mb = props.modeCap();
              if (mb) props.ctrl.selectMode(mb, opt().value);
            }}
            class={
              props.modeCap()?.currentMode === opt().value
                ? "min-h-11 px-2.5 py-2 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                : "min-h-11 px-2.5 py-2 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            }
          >
            <Text
              class={
                props.modeCap()?.currentMode === opt().value
                  ? "text-foreground text-xs font-semibold text-center"
                  : "text-muted-foreground text-xs font-medium text-center"
              }
              style={{ numberOfLines: 2 }}
            >
              {opt().label}
            </Text>
          </Button>
        )}
      </Each>

      <If when={hiddenCount() > 0}>
        <Button
          testID={`${props.testIdPrefix}-more`}
          onPress={() =>
            props.ctrl.expandedProgramsId.set(isExpanded() ? null : props.applianceId())
          }
          class="min-h-11 px-2.5 py-2 rounded-xl bg-card border border-dashed border-border flex-row items-center justify-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ActionIcon name="more" tone="muted" size={14} />
          <Text class="text-muted-foreground text-xs font-semibold">
            {isExpanded()
              ? t("homeCollapseModes")
              : t("homeMoreModes", { count: hiddenCount() })}
          </Text>
        </Button>
      </If>
    </View>
  );
}

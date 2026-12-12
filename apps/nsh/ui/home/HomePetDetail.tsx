import { Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { t } from "../../i18n";
import type {
  ChoiceControlPrimitive,
  RangeControlPrimitive,
  ToggleControlPrimitive,
} from "@super-looi/home-devices";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { HorizontalValueSlider } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import { ApplianceIcon } from "./HomeApplianceIcons";
import { HomeExpandableModeGrid } from "./HomeDetailControls";
import { resolveActionIconName, type HomeController } from "./home-actions";

export function HomePetApplianceFullPage(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const cap = () => props.appliance().capabilities;
  const isFeeder = () => props.appliance().icon === "feeder";
  const telemetry = () => cap().telemetry ?? [];
  const primaryMetric = () =>
    telemetry().find((m) => /进食|出水|饮水|feed|water|drink/i.test(m.label)) ??
    telemetry().find((m) => /食盆|余粮|bowl|food/i.test(m.label)) ??
    telemetry()[0];
  const consumableMetrics = () =>
    telemetry().filter((m) => /干燥剂|滤芯|寿命|filter|desiccant|life/i.test(m.label) || m.value.includes("%"));
  const otherMetrics = () =>
    telemetry().filter(
      (m) =>
        m.key !== primaryMetric()?.key &&
        !consumableMetrics().some((c) => c.key === m.key),
    );

  const portionRange = () =>
    (cap().controls ?? []).find(
      (c): c is RangeControlPrimitive =>
        c.kind === "range" &&
        /份|出粮|feeding|measure|portion/i.test(`${c.id} ${c.label} ${c.unit ?? ""}`),
    );
  const otherRanges = () =>
    (cap().controls ?? []).filter(
      (c): c is RangeControlPrimitive =>
        c.kind === "range" &&
        c.id !== portionRange()?.id &&
        c.id !== "thermostat" &&
        c.id !== "brightness" &&
        c.id !== "color_temp",
    );
  const choiceControls = () =>
    (cap().controls ?? []).filter(
      (c): c is ChoiceControlPrimitive => c.kind === "choice" && c.id !== "mode",
    );
  const auxToggles = () => {
    const base = cap().auxiliaryToggles ?? [];
    const seen = new Set(base.map((item) => item.id));
    const extra = (cap().controls ?? []).filter(
      (c): c is ToggleControlPrimitive =>
        c.kind === "toggle" &&
        c.id !== "power" &&
        c.role !== "primary_power" &&
        !seen.has(c.id),
    );
    return { base, extra };
  };

  const primaryActions = () =>
    (cap().actions ?? []).filter((a) => !/重置|reset/i.test(a.label));
  const resetActions = () =>
    (cap().actions ?? []).filter((a) => /重置|reset/i.test(a.label));

  return (
    <View class={props.ctrl.isWide() ? "flex-row items-start gap-4" : "gap-4"}>
      <View class={props.ctrl.isWide() ? "flex-1 gap-4" : "w-full gap-4"} style={{ minWidth: 0 }}>
        <View class="rounded-3xl border border-border bg-card p-4 gap-3">
          <View class="flex-row items-center justify-between gap-2.5">
            <View class="flex-1 flex-row items-center gap-3" style={{ minWidth: 0 }}>
              <ApplianceIcon
                kind={props.appliance().icon}
                active={props.appliance().isActive}
                size="lg"
              />
              <View class="flex-1 gap-0.5" style={{ minWidth: 0 }}>
                <Text class="text-foreground text-xl font-bold" style={{ numberOfLines: 1 }}>
                  {primaryMetric()
                    ? /状态|status/i.test(primaryMetric()!.label)
                      ? primaryMetric()!.value
                      : `${primaryMetric()!.label} ${primaryMetric()!.value}`
                    : props.appliance().statusBadge}
                </Text>
                <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                  {isFeeder() ? t("homePetFeederSubtitle") : t("homePetWatererSubtitle")}
                </Text>
              </View>
            </View>

            <View class="px-2.5 py-1 rounded-full bg-verified-bg border border-verified-border">
              <Text class="text-verified text-xs font-semibold">
                {props.appliance().statusBadge}
              </Text>
            </View>
          </View>

          <If when={Boolean(portionRange())}>
            <View class="rounded-2xl bg-muted border border-border p-3 gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-1" style={{ minWidth: 0 }}>
                  <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                    {portionRange()?.label ?? t("homePetPortionLabel")}
                  </Text>
                </View>

                <View class="flex-row items-center gap-1.5">
                  <Button
                    testID="detail-pet-portion-dec"
                    accessibilityLabel={t("homePetPortionDecreaseA11y")}
                    hitSlop={4}
                    disabled={
                      !portionRange()?.controllable ||
                      props.ctrl.readSlider(
                        `pet-portion:${props.appliance().id}`,
                        portionRange()?.value ?? 1,
                      ) <= (portionRange()?.min ?? 1)
                    }
                    onPress={() => {
                      const pr = portionRange();
                      if (!pr) return;
                      const step = pr.step > 0 ? pr.step : 1;
                      const currentVal = props.ctrl.readSlider(
                        `pet-portion:${props.appliance().id}`,
                        pr.value,
                      );
                      const nextVal = Math.max(pr.min, currentVal - step);
                      props.ctrl.commitSliderDraft(`pet-portion:${props.appliance().id}`, nextVal);
                      props.ctrl.dispatchRangePrimitive(pr, nextVal);
                    }}
                    class="w-9 h-9 rounded-xl bg-card border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  >
                    <ActionIcon name="minus" tone="foreground" size={15} />
                  </Button>

                  <View class="min-w-12 px-2 py-1.5 rounded-xl bg-card border border-border items-center justify-center">
                    <Text class="text-foreground text-sm font-bold tabular-nums">
                      {props.ctrl.readSlider(
                        `pet-portion:${props.appliance().id}`,
                        portionRange()?.value ?? 1,
                      )}
                      {portionRange()?.unit ?? t("homePetPortionUnit")}
                    </Text>
                  </View>

                  <Button
                    testID="detail-pet-portion-inc"
                    accessibilityLabel={t("homePetPortionIncreaseA11y")}
                    hitSlop={4}
                    disabled={
                      !portionRange()?.controllable ||
                      props.ctrl.readSlider(
                        `pet-portion:${props.appliance().id}`,
                        portionRange()?.value ?? 1,
                      ) >= (portionRange()?.max ?? 30)
                    }
                    onPress={() => {
                      const pr = portionRange();
                      if (!pr) return;
                      const step = pr.step > 0 ? pr.step : 1;
                      const currentVal = props.ctrl.readSlider(
                        `pet-portion:${props.appliance().id}`,
                        pr.value,
                      );
                      const nextVal = Math.min(pr.max, currentVal + step);
                      props.ctrl.commitSliderDraft(`pet-portion:${props.appliance().id}`, nextVal);
                      props.ctrl.dispatchRangePrimitive(pr, nextVal);
                    }}
                    class="w-9 h-9 rounded-xl bg-card border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  >
                    <ActionIcon name="plus" tone="foreground" size={15} />
                  </Button>
                </View>
              </View>

              <HorizontalValueSlider
                testID={`detail-ctrl-range-${portionRange()?.id ?? "portion"}`}
                min={portionRange()?.min ?? 1}
                max={portionRange()?.max ?? 30}
                step={(portionRange()?.step ?? 1) > 0 ? (portionRange()?.step ?? 1) : 1}
                value={props.ctrl.readSlider(
                  `pet-portion:${props.appliance().id}`,
                  portionRange()?.value ?? 1,
                )}
                disabled={!portionRange()?.controllable}
                accessibilityLabel={portionRange()?.label ?? t("homePetPortionLabel")}
                onChange={(val) =>
                  props.ctrl.setSliderDraft(`pet-portion:${props.appliance().id}`, val)
                }
                onChangeEnd={(val) => {
                  props.ctrl.commitSliderDraft(`pet-portion:${props.appliance().id}`, val);
                  const pr = portionRange();
                  if (pr) props.ctrl.dispatchRangePrimitive(pr, val);
                }}
              />
            </View>
          </If>

          <If when={primaryActions().length > 0}>
            <View class="flex-row items-center gap-2 flex-wrap">
              <Each of={primaryActions()} key={(act) => act.id}>
                {(act) => (
                  <Button
                    testID={`detail-act-${act().id}`}
                    disabled={props.ctrl.isActionBusy(act().id)}
                    onPress={() => props.ctrl.triggerAction(act())}
                    class={
                      act().tone === "primary"
                        ? "flex-1 min-w-28 min-h-11 px-4 rounded-xl bg-primary flex-row items-center justify-center gap-2 active:opacity-75 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
                        : "flex-1 min-w-28 min-h-11 px-3.5 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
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

        <Each of={otherRanges()} key={(r) => r.id}>
          {(rangeCtrl) => {
            const rKey = () => `pet-range:${rangeCtrl().entityId}:${rangeCtrl().id}`;
            const shownVal = () => props.ctrl.readSlider(rKey(), rangeCtrl().value);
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
                  onChange={(val) => props.ctrl.setSliderDraft(rKey(), val)}
                  onChangeEnd={(val) => {
                    props.ctrl.commitSliderDraft(rKey(), val);
                    props.ctrl.dispatchRangePrimitive(rangeCtrl(), val);
                  }}
                />
              </View>
            );
          }}
        </Each>
      </View>

      <View class={props.ctrl.isWide() ? "flex-1 gap-4" : "w-full gap-4"} style={{ minWidth: 0 }}>
        <If
          when={
            otherMetrics().length > 0 ||
            consumableMetrics().length > 0 ||
            resetActions().length > 0
          }
        >
          <View class="rounded-2xl border border-border bg-card p-4 gap-3.5">
            <Text class="text-foreground text-sm font-semibold">
              {t("homePetStatsAndConsumables")}
            </Text>

            <If when={otherMetrics().length > 0}>
              <View class="flex-row items-center gap-2.5 flex-wrap">
                <Each of={otherMetrics()} key={(m) => m.key}>
                  {(m) => (
                    <View class="min-w-28 flex-1 rounded-xl bg-muted border border-border px-3 py-2.5 gap-0.5">
                      <Text class="text-muted-foreground text-xs">{m().label}</Text>
                      <Text class="text-foreground text-base font-bold">{m().value}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <Each of={consumableMetrics()} key={(m) => m.key}>
              {(m) => {
                const pct = () => {
                  const parsed = Number.parseFloat(m().value);
                  return Number.isFinite(parsed)
                    ? Math.max(0, Math.min(100, Math.round(parsed)))
                    : undefined;
                };
                return (
                  <View class="gap-1.5">
                    <View class="flex-row items-center justify-between">
                      <Text class="text-foreground text-xs font-medium">{m().label}</Text>
                      <Text class="text-verified text-xs font-semibold">{m().value}</Text>
                    </View>
                    <If when={pct() !== undefined}>
                      <View class="w-full h-2 rounded-full bg-muted overflow-hidden">
                        <View
                          class={
                            (pct() ?? 100) <= 15
                              ? "h-full rounded-full bg-destructive"
                              : (pct() ?? 100) <= 30
                                ? "h-full rounded-full bg-warning"
                                : "h-full rounded-full bg-verified"
                          }
                          style={{ width: `${pct() ?? 0}%` }}
                        />
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>

            <If when={resetActions().length > 0}>
              <View class="flex-row items-center gap-2 flex-wrap pt-0.5">
                <Each of={resetActions()} key={(act) => act.id}>
                  {(act) => (
                    <Button
                      testID={`detail-act-${act().id}`}
                      hitSlop={{ top: 2, bottom: 2 }}
                      disabled={props.ctrl.isActionBusy(act().id)}
                      onPress={() => {
                        const actionItem = act();
                        void AlertDialog.show({
                          title: t("homeConfirmResetConsumableTitle", {
                            action: actionItem.label,
                          }),
                          description: t("homeConfirmResetConsumableBody"),
                          actions: [
                            { id: "cancel", label: t("cancel"), role: "cancel" },
                            {
                              id: "confirm",
                              label: t("homeConfirmResetConsumableConfirm"),
                              role: "destructive",
                            },
                          ],
                        }).then((res) => {
                          if (res.action === "confirm") {
                            props.ctrl.triggerAction(actionItem);
                          }
                        });
                      }}
                      class="min-h-10 px-3.5 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-1.5 active:opacity-75 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ActionIcon name="refresh" tone="foreground" size={14} />
                      <Text class="text-foreground text-xs font-medium">{act().label}</Text>
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>

        <If
          when={
            Boolean(cap().modeBar) ||
            choiceControls().length > 0 ||
            auxToggles().base.length > 0 ||
            auxToggles().extra.length > 0
          }
        >
          <View class="rounded-2xl border border-border bg-card p-4 gap-3.5">
            <Text class="text-foreground text-sm font-semibold">{t("homePetCareAndPanel")}</Text>

            <If when={Boolean(cap().modeBar)}>
              <View class="gap-1.5">
                <Text class="text-muted-foreground text-xs font-medium">{t("modeSelection")}</Text>
                <HomeExpandableModeGrid
                  ctrl={props.ctrl}
                  applianceId={() => props.appliance().id}
                  modeCap={() => cap().modeBar}
                  testIdPrefix="detail-mode"
                />
              </View>
            </If>

            <Each of={choiceControls()} key={(c) => c.id}>
              {(choiceCtrl) => (
                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-muted-foreground text-xs font-medium">
                      {choiceCtrl().label}
                    </Text>
                    <Text class="text-foreground text-xs font-semibold">
                      {choiceCtrl().options.find((o) => o.value === choiceCtrl().currentValue)
                        ?.label ?? choiceCtrl().currentValue}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Each of={choiceCtrl().options} key={(opt) => opt.value}>
                      {(opt) => (
                        <Button
                          testID={`detail-ctrl-choice-${choiceCtrl().id}-${opt().value}`}
                          hitSlop={{ top: 2, bottom: 2 }}
                          disabled={!choiceCtrl().controllable}
                          selected={choiceCtrl().currentValue === opt().value}
                          onPress={() => props.ctrl.dispatchChoicePrimitive(choiceCtrl(), opt().value)}
                          class={
                            choiceCtrl().currentValue === opt().value
                              ? "flex-1 min-w-20 min-h-10 px-3 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                              : "flex-1 min-w-20 min-h-10 px-3 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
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
                </View>
              )}
            </Each>

            <If when={auxToggles().base.length > 0 || auxToggles().extra.length > 0}>
              <View class="flex-row items-center gap-2 flex-wrap">
                <Each of={auxToggles().base} key={(tog) => tog.id}>
                  {(tog) => (
                    <Button
                      testID={`detail-aux-${tog().id}`}
                      disabled={!tog().controllable}
                      selected={tog().isOn}
                      onPress={() => props.ctrl.togglePower(tog().entityId, tog().domain, tog().isOn)}
                      class={
                        tog().isOn
                          ? "flex-1 min-w-28 min-h-11 px-3 rounded-xl bg-verified-bg border border-verified-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          : "flex-1 min-w-28 min-h-11 px-3 rounded-xl bg-muted border border-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      }
                    >
                      <Text
                        class={
                          tog().isOn
                            ? "text-verified text-xs font-semibold"
                            : "text-foreground text-xs font-medium"
                        }
                      >
                        {tog().label}
                      </Text>
                      <ActionIcon
                        name={tog().isOn ? "check" : "power"}
                        tone={tog().isOn ? "verified" : "muted"}
                        size={14}
                      />
                    </Button>
                  )}
                </Each>
                <Each of={auxToggles().extra} key={(tog) => tog.id}>
                  {(tog) => (
                    <Button
                      testID={`detail-ctrl-toggle-${tog().id}`}
                      disabled={!tog().controllable}
                      selected={tog().isOn}
                      onPress={() => props.ctrl.dispatchTogglePrimitive(tog())}
                      class={
                        tog().isOn
                          ? "flex-1 min-w-28 min-h-11 px-3 rounded-xl bg-verified-bg border border-verified-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          : "flex-1 min-w-28 min-h-11 px-3 rounded-xl bg-muted border border-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      }
                    >
                      <Text
                        class={
                          tog().isOn
                            ? "text-verified text-xs font-semibold"
                            : "text-foreground text-xs font-medium"
                        }
                      >
                        {tog().label}
                      </Text>
                      <ActionIcon
                        name={tog().isOn ? "check" : "power"}
                        tone={tog().isOn ? "verified" : "muted"}
                        size={14}
                      />
                    </Button>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

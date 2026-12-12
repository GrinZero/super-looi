import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { ActionIcon } from "./HomeActionIcons";
import { ApplianceIcon } from "./HomeApplianceIcons";
import { HomeExpandableModeGrid, HomeExtraControlsSection } from "./HomeDetailControls";
import { resolveActionIconName, type HomeController } from "./home-actions";

export function HomeCycleApplianceFullPage(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const cycle = () => props.appliance().capabilities.cycleTask;
  const actions = () => props.appliance().capabilities.actions ?? [];
  const modeBar = () => props.appliance().capabilities.modeBar;
  const auxToggles = () => props.appliance().capabilities.auxiliaryToggles ?? [];
  const telemetry = () => props.appliance().capabilities.telemetry ?? [];
  const hasExtraControls = () =>
    (props.appliance().capabilities.controls ?? []).some(
      (c) =>
        (c.kind === "choice" && c.id !== "mode") ||
        (c.kind === "range" &&
          c.id !== "thermostat" &&
          c.id !== "brightness" &&
          c.id !== "color_temp") ||
        (c.kind === "toggle" &&
          c.id !== "power" &&
          c.role !== "primary_power" &&
          !(props.appliance().capabilities.auxiliaryToggles ?? []).some((item) => item.id === c.id)),
    );
  const hasRightPanel = () => Boolean(modeBar()) || hasExtraControls();

  return (
    <View class={props.ctrl.isWide() && hasRightPanel() ? "flex-row items-start gap-4" : "gap-4"}>
      <View
        class={props.ctrl.isWide() && hasRightPanel() ? "flex-1 gap-4" : "w-full gap-4"}
        style={{ minWidth: 0 }}
      >
        <View class="rounded-3xl border border-border bg-card p-4 gap-3">
          <View class="flex-row items-center justify-between gap-4 flex-wrap">
            <View class="flex-row items-center gap-3">
              <ApplianceIcon
                kind={props.appliance().icon}
                active={props.appliance().isActive}
                size="lg"
              />
              <View class="gap-0.5">
                <Text class="text-foreground text-xl font-bold">
                  {cycle()?.remainingMinutes !== undefined && (cycle()?.remainingMinutes ?? 0) > 0
                    ? t("homeCycleRemainingMin", { minutes: cycle()?.remainingMinutes ?? 0 })
                    : cycle()?.stageLabel ?? props.appliance().statusBadge}
                </Text>
                <Text class="text-muted-foreground text-xs">
                  {[
                    cycle()?.remainingMinutes !== undefined && (cycle()?.remainingMinutes ?? 0) > 0
                      ? cycle()?.stageLabel
                      : undefined,
                    cycle()?.recipeLabel
                      ? t("homeCycleCurrentProgram", { program: cycle()?.recipeLabel ?? "" })
                      : undefined,
                    cycle()?.keepWarmMinutes
                      ? t("homeCycleKeepWarmMin", { minutes: cycle()?.keepWarmMinutes ?? 0 })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ") || `${props.appliance().room} · ${props.appliance().sourceLabel}`}
                </Text>
              </View>
            </View>

            <If when={cycle()?.temperatureCelsius !== undefined}>
              <View class="px-3.5 py-2 rounded-2xl bg-muted border border-border items-end">
                <Text class="text-muted-foreground text-xs">{t("homeCycleCavityTemp")}</Text>
                <Text class="text-foreground text-lg font-bold">
                  {cycle()?.temperatureCelsius}°C
                </Text>
              </View>
            </If>
          </View>

          <If when={Boolean(cycle()) && (cycle()?.stages.length ?? 0) > 1}>
            <View class="gap-2">
              <Text class="text-muted-foreground text-xs font-medium">{t("stagePipeline")}</Text>
              <View class="flex-row items-center gap-1.5">
                <Each
                  of={(cycle()?.stages ?? []).map((st, idx) => ({ st, idx }))}
                  key={(item) => `${item.idx}:${item.st}`}
                >
                  {(item) => {
                    const activeIdx = () => cycle()?.activeStageIndex ?? -1;
                    const isCurrent = () => activeIdx() >= 0 && item().idx === activeIdx();
                    const isDone = () => activeIdx() >= 0 && item().idx < activeIdx();
                    return (
                      <View
                        class={
                          isCurrent()
                            ? "flex-1 rounded-xl bg-accent border border-ring px-2 py-2 items-center justify-center"
                            : isDone()
                              ? "flex-1 rounded-xl bg-verified-bg border border-verified-border px-2 py-2 items-center justify-center"
                              : "flex-1 rounded-xl bg-muted border border-border px-2 py-2 items-center justify-center"
                        }
                      >
                        <Text
                          class={
                            isCurrent()
                              ? "text-foreground text-xs font-bold"
                              : isDone()
                                ? "text-verified text-xs font-semibold"
                                : "text-muted-foreground text-xs"
                          }
                          style={{ numberOfLines: 1 }}
                        >
                          {item().st}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          <If when={actions().length > 0}>
            <View class="flex-row items-center gap-2 flex-wrap pt-0.5">
              <Each of={actions()} key={(act) => act.id}>
                {(act) => (
                  <Button
                    testID={`detail-cycle-act-${act().id}`}
                    onPress={() => props.ctrl.triggerAction(act())}
                    class={
                      act().tone === "primary"
                        ? "flex-1 min-w-24 min-h-11 px-4 rounded-xl bg-primary flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                        : "flex-1 min-w-24 min-h-11 px-3.5 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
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

        <If when={auxToggles().length > 0}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">{t("auxiliaryFeatures")}</Text>
            <View class="flex-row items-center gap-2 flex-wrap">
              <Each of={auxToggles()} key={(tog) => tog.id}>
                {(tog) => (
                  <Button
                    testID={`detail-cycle-aux-${tog().id}`}
                    disabled={!tog().controllable}
                    selected={tog().isOn}
                    onPress={() => props.ctrl.togglePower(tog().entityId, tog().domain, tog().isOn)}
                    class={
                      tog().isOn
                        ? "flex-1 min-w-28 min-h-11 px-3.5 rounded-xl bg-verified-bg border border-verified-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        : "flex-1 min-w-28 min-h-11 px-3.5 rounded-xl bg-muted border border-border flex-row items-center justify-between gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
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
          </View>
        </If>

        <If when={telemetry().length > 0}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">{t("telemetryMetrics")}</Text>
            <View class="flex-row items-center gap-2.5 flex-wrap">
              <Each of={telemetry()} key={(m) => m.key}>
                {(m) => (
                  <View class="min-w-28 flex-1 rounded-xl bg-muted border border-border px-3 py-2.5 gap-0.5">
                    <Text class="text-muted-foreground text-xs">{m().label}</Text>
                    <Text class="text-foreground text-base font-bold">{m().value}</Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>

      <If when={hasRightPanel()}>
        <View class={props.ctrl.isWide() ? "flex-1 gap-4" : "w-full gap-4"} style={{ minWidth: 0 }}>
          <If when={Boolean(modeBar())}>
            <View class="rounded-2xl border border-border bg-card p-4 gap-3">
              <View class="flex-row items-center justify-between">
                <Text class="text-foreground text-sm font-semibold">{t("cookingPrograms")}</Text>
                <Text class="text-muted-foreground text-xs font-medium">
                  {modeBar()?.currentLabel ?? ""}
                </Text>
              </View>
              <HomeExpandableModeGrid
                ctrl={props.ctrl}
                applianceId={() => props.appliance().id}
                modeCap={modeBar}
                testIdPrefix="detail-cycle-mode"
              />
            </View>
          </If>

          <HomeExtraControlsSection ctrl={props.ctrl} appliance={props.appliance} />
        </View>
      </If>
    </View>
  );
}

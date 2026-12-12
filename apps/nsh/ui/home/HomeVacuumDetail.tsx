import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { ActionIcon } from "./HomeActionIcons";
import { ApplianceIcon } from "./HomeApplianceIcons";
import { resolveActionIconName, type HomeController } from "./home-actions";

export function HomeVacuumFullPage(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const vac = () => props.appliance().capabilities.vacuum;
  const cycle = () => props.appliance().capabilities.cycleTask;
  const actions = () => props.appliance().capabilities.actions ?? [];
  const modeBar = () => props.appliance().capabilities.modeBar;
  const mopModeBar = () => vac()?.mopModeBar;

  return (
    <View class="gap-4">
      <View class="rounded-3xl border border-border bg-card p-5 gap-4">
        <View class="flex-row items-center justify-between gap-3 flex-wrap">
          <View class="flex-row items-center gap-3">
            <ApplianceIcon kind="vacuum" active={props.appliance().isActive} size="lg" />
            <View class="gap-0.5">
              <Text class="text-foreground text-2xl font-bold">
                {vac()?.statusLabel ?? cycle()?.stageLabel ?? props.appliance().statusBadge}
              </Text>
              <Text class="text-muted-foreground text-xs">
                {[
                  vac()?.chargingLabel,
                  vac()?.waterBoxInstalled !== undefined
                    ? vac()?.waterBoxInstalled
                      ? t("homeMopInstalled")
                      : t("homeMopNotInstalled")
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ") || t("homeDockSelfCheckOk")}
              </Text>
            </View>
          </View>

          <If when={vac()?.batteryPercent !== undefined}>
            <View class="px-3.5 py-2 rounded-2xl bg-verified-bg border border-verified-border flex-row items-center gap-2">
              <View class="w-2 h-2 rounded-full bg-verified" />
              <Text class="text-verified text-sm font-bold">
                {t("homeBatteryPercent", { percent: vac()?.batteryPercent ?? 0 })}
              </Text>
            </View>
          </If>
        </View>

        <If when={Boolean(cycle()) && (cycle()?.stages.length ?? 0) > 1}>
          <View class="flex-row items-center gap-2">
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
                        ? "flex-1 rounded-xl bg-accent border border-ring px-2.5 py-2 items-center justify-center"
                        : isDone()
                          ? "flex-1 rounded-xl bg-verified-bg border border-verified-border px-2.5 py-2 items-center justify-center"
                          : "flex-1 rounded-xl bg-muted border border-border px-2.5 py-2 items-center justify-center"
                    }
                  >
                    <Text
                      class={
                        isCurrent()
                          ? "text-foreground text-xs font-semibold"
                          : isDone()
                            ? "text-verified text-xs font-semibold"
                            : "text-muted-foreground text-xs"
                      }
                    >
                      {item().st}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <View class="flex-row items-center gap-2.5 flex-wrap">
          <View class="flex-1 min-w-28 rounded-2xl bg-muted border border-border p-3 gap-0.5">
            <Text class="text-muted-foreground text-xs">{t("homeCleanAreaSession")}</Text>
            <Text class="text-foreground text-lg font-bold">{vac()?.cleaningAreaSqm ?? 0} ㎡</Text>
          </View>
          <View class="flex-1 min-w-28 rounded-2xl bg-muted border border-border p-3 gap-0.5">
            <Text class="text-muted-foreground text-xs">{t("homeCleanDurationSession")}</Text>
            <Text class="text-foreground text-lg font-bold">{vac()?.cleaningMinutes ?? 0} min</Text>
          </View>
          <If when={vac()?.totalCleanCount !== undefined}>
            <View class="flex-1 min-w-28 rounded-2xl bg-muted border border-border p-3 gap-0.5">
              <Text class="text-muted-foreground text-xs">{t("homeCleanCountTotal")}</Text>
              <Text class="text-foreground text-lg font-bold">
                {t("homeCleanCountValue", { count: vac()?.totalCleanCount ?? 0 })}
              </Text>
            </View>
          </If>
          <If when={vac()?.totalCleanAreaSqm !== undefined}>
            <View class="flex-1 min-w-28 rounded-2xl bg-muted border border-border p-3 gap-0.5">
              <Text class="text-muted-foreground text-xs">{t("homeCleanAreaTotal")}</Text>
              <Text class="text-foreground text-lg font-bold">{vac()?.totalCleanAreaSqm} ㎡</Text>
            </View>
          </If>
        </View>

        <If when={actions().length > 0}>
          <View class="flex-row items-center gap-2 flex-wrap pt-1">
            <Each of={actions()} key={(act) => act.id}>
              {(act) => (
                <Button
                  testID={`detail-vac-act-${act().id}`}
                  onPress={() => props.ctrl.triggerAction(act())}
                  class={
                    act().tone === "primary"
                      ? "flex-1 min-w-28 min-h-12 px-4 rounded-2xl bg-primary flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "flex-1 min-w-24 min-h-12 px-3.5 rounded-2xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <ActionIcon
                    name={resolveActionIconName(act())}
                    tone={act().tone === "primary" ? "primaryFg" : "foreground"}
                    size={17}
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

      <View class={props.ctrl.isWide() ? "flex-row items-start gap-4" : "gap-4"}>
        <If when={Boolean(modeBar() || mopModeBar())}>
          <View class="flex-1 rounded-2xl border border-border bg-card p-4 gap-4" style={{ minWidth: 0 }}>
            <If when={Boolean(modeBar())}>
              <View class="gap-2">
                <Text class="text-foreground text-sm font-semibold">{t("modeSelection")}</Text>
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Each of={modeBar()?.options ?? []} key={(opt) => opt.value}>
                    {(opt) => (
                      <Button
                        testID={`detail-vac-mode-${opt().value}`}
                        disabled={!modeBar()?.controllable}
                        selected={modeBar()?.currentMode === opt().value}
                        onPress={() => {
                          const mb = modeBar();
                          if (mb) props.ctrl.selectMode(mb, opt().value);
                        }}
                        class={
                          modeBar()?.currentMode === opt().value
                            ? "flex-1 min-w-20 min-h-11 px-3 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                            : "flex-1 min-w-20 min-h-11 px-3 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        }
                      >
                        <Text
                          class={
                            modeBar()?.currentMode === opt().value
                              ? "text-foreground text-sm font-semibold"
                              : "text-muted-foreground text-sm font-medium"
                          }
                        >
                          {opt().label}
                        </Text>
                      </Button>
                    )}
                  </Each>
                </View>
              </View>
            </If>

            <If when={Boolean(mopModeBar())}>
              <View class="gap-2">
                <Text class="text-foreground text-sm font-semibold">{t("waterOutputMode")}</Text>
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Each of={mopModeBar()?.options ?? []} key={(opt) => opt.value}>
                    {(opt) => (
                      <Button
                        testID={`detail-vac-mop-${opt().value}`}
                        disabled={!mopModeBar()?.controllable}
                        selected={mopModeBar()?.currentMode === opt().value}
                        onPress={() => {
                          const mmb = mopModeBar();
                          if (mmb) props.ctrl.selectMode(mmb, opt().value);
                        }}
                        class={
                          mopModeBar()?.currentMode === opt().value
                            ? "flex-1 min-w-20 min-h-11 px-3 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                            : "flex-1 min-w-20 min-h-11 px-3 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                        }
                      >
                        <Text
                          class={
                            mopModeBar()?.currentMode === opt().value
                              ? "text-foreground text-sm font-semibold"
                              : "text-muted-foreground text-sm font-medium"
                          }
                        >
                          {opt().label}
                        </Text>
                      </Button>
                    )}
                  </Each>
                </View>
              </View>
            </If>
          </View>
        </If>

        <If when={(vac()?.consumables.length ?? 0) > 0}>
          <View class="flex-1 rounded-2xl border border-border bg-card p-4 gap-3" style={{ minWidth: 0 }}>
            <Text class="text-foreground text-sm font-semibold">{t("consumablesHealth")}</Text>
            <View class="gap-2.5">
              <Each of={vac()?.consumables ?? []} key={(c) => c.id}>
                {(c) => (
                  <View class="gap-1">
                    <View class="flex-row items-center justify-between">
                      <Text class="text-foreground text-xs font-medium">{c().label}</Text>
                      <Text class="text-muted-foreground text-xs font-semibold">
                        {t("homeRemainingPercent", { percent: c().percent })}
                        {c().remainingHours !== undefined
                          ? t("homeRemainingHoursSuffix", { hours: c().remainingHours })
                          : ""}
                      </Text>
                    </View>
                    <View class="w-full h-2 rounded-full bg-muted overflow-hidden">
                      <View
                        class={
                          c().percent <= 15
                            ? "h-full rounded-full bg-destructive"
                            : c().percent <= 30
                              ? "h-full rounded-full bg-warning"
                              : "h-full rounded-full bg-verified"
                        }
                        style={{ width: `${c().percent}%` }}
                      />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

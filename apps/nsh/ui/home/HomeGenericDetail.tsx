import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { ActionIcon } from "./HomeActionIcons";
import { ApplianceIcon } from "./HomeApplianceIcons";
import { HomeLightDimmerCard, HomeThermostatCard } from "./HomeClimateLightDetailCards";
import { HomeExpandableModeGrid, HomeExtraControlsSection } from "./HomeDetailControls";
import { resolveActionIconName, type HomeController } from "./home-actions";

export function HomeGenericApplianceFullPage(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const cap = () => props.appliance().capabilities;
  const hasExtraControls = () =>
    (cap().controls ?? []).some(
      (c) =>
        (c.kind === "choice" && c.id !== "mode") ||
        (c.kind === "range" &&
          c.id !== "thermostat" &&
          c.id !== "brightness" &&
          c.id !== "color_temp") ||
        (c.kind === "toggle" &&
          c.id !== "power" &&
          c.role !== "primary_power" &&
          !(cap().auxiliaryToggles ?? []).some((item) => item.id === c.id) &&
          !(cap().multiGang?.channels ?? []).some((ch) => ch.id === c.id)),
    );
  const hasLeftControls = () =>
    Boolean(
      cap().multiGang ||
        cap().dimmer ||
        cap().thermostat ||
        cap().power ||
        (cap().actions?.length ?? 0) > 0 ||
        cap().securityEvents,
    );
  const hasRightControls = () =>
    Boolean(
      cap().modeBar ||
        hasExtraControls() ||
        (cap().auxiliaryToggles?.length ?? 0) > 0 ||
        cap().telemetry.length > 0,
    );

  return (
    <View class={props.ctrl.isWide() && hasLeftControls() ? "flex-row items-start gap-4" : "gap-4"}>
      <If when={hasLeftControls()}>
        <View class={props.ctrl.isWide() ? "flex-1 gap-4" : "w-full gap-4"} style={{ minWidth: 0 }}>
          <If when={Boolean(cap().multiGang)}>
            <View class="rounded-2xl border border-border bg-card p-4 gap-3">
              <Text class="text-foreground text-sm font-semibold">{t("primaryControls")}</Text>
              <View class="flex-row items-center gap-2.5 flex-wrap">
                <Each of={cap().multiGang?.channels ?? []} key={(ch) => ch.id}>
                  {(ch) => (
                    <Button
                      testID={`detail-gang-${ch().id}`}
                      disabled={!ch().controllable}
                      selected={ch().isOn}
                      onPress={() => props.ctrl.togglePower(ch().entityId, ch().domain, ch().isOn)}
                      class={
                        ch().isOn
                          ? "flex-1 min-w-24 min-h-16 rounded-2xl bg-verified-bg border border-verified-border px-3 py-3 items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                          : "flex-1 min-w-24 min-h-16 rounded-2xl bg-muted border border-border px-3 py-3 items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      }
                    >
                      <ActionIcon name="power" tone={ch().isOn ? "verified" : "muted"} size={18} />
                      <Text
                        class={
                          ch().isOn
                            ? "text-verified text-sm font-semibold"
                            : "text-foreground text-sm font-medium"
                        }
                      >
                        {ch().label}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            </View>
          </If>

          <HomeLightDimmerCard ctrl={props.ctrl} appliance={props.appliance} />
          <HomeThermostatCard ctrl={props.ctrl} appliance={props.appliance} />

          <If
            when={
              !cap().multiGang && !cap().dimmer && !cap().thermostat && Boolean(cap().power)
            }
          >
            <View class="rounded-3xl border border-border bg-card p-5 gap-4">
              <View class="flex-row items-center gap-3.5">
                <ApplianceIcon
                  kind={props.appliance().icon}
                  active={props.appliance().isActive}
                  size="lg"
                />
                <View class="gap-0.5 flex-1">
                  <Text class="text-foreground text-xl font-bold">
                    {cap().power?.isOn ? t("homePowerCurrentlyOn") : t("homePowerCurrentlyOff")}
                  </Text>
                  <Text class="text-muted-foreground text-xs">
                    {t("homeRoomInstantSwitch", { room: props.appliance().room })}
                  </Text>
                </View>
              </View>

              <Button
                testID={`detail-primary-power-${props.appliance().id}`}
                disabled={!cap().power?.controllable}
                selected={Boolean(cap().power?.isOn)}
                onPress={() => {
                  const pw = cap().power;
                  if (pw) props.ctrl.togglePower(pw.entityId, pw.domain, pw.isOn);
                }}
                class={
                  cap().power?.isOn
                    ? "w-full min-h-13 rounded-2xl bg-primary flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                    : "w-full min-h-13 rounded-2xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                }
              >
                <ActionIcon
                  name="power"
                  tone={cap().power?.isOn ? "primaryFg" : "foreground"}
                  size={17}
                />
                <Text
                  class={
                    cap().power?.isOn
                      ? "text-primary-foreground text-sm font-semibold"
                      : "text-foreground text-sm font-semibold"
                  }
                >
                  {cap().power?.isOn ? t("powerOff") : t("powerOn")}
                </Text>
              </Button>
            </View>
          </If>

          <If when={!cap().thermostat && (cap().actions?.length ?? 0) > 0}>
            <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
              <Text class="text-foreground text-sm font-semibold">{t("primaryControls")}</Text>
              <View class="flex-row items-center gap-2 flex-wrap">
                <Each of={cap().actions ?? []} key={(act) => act.id}>
                  {(act) => (
                    <Button
                      testID={`detail-act-${act().id}`}
                      onPress={() => props.ctrl.triggerAction(act())}
                      class={
                        act().tone === "primary"
                          ? "flex-1 min-w-28 min-h-12 px-4 rounded-xl bg-primary flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                          : "flex-1 min-w-28 min-h-12 px-4 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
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
            </View>
          </If>

          <If when={Boolean(cap().securityEvents)}>
            <View class="rounded-2xl border border-border bg-card p-4 gap-2">
              <View class="flex-row items-center gap-2">
                <ActionIcon name="shield" tone="verified" size={16} />
                <Text class="text-foreground text-sm font-semibold">
                  {t("securityEventsTimeline")}
                </Text>
              </View>
              <Text class="text-muted-foreground text-xs">{t("readOnlySecurityNotice")}</Text>
              <Each
                of={cap().securityEvents?.events ?? []}
                key={(ev) => `${ev.time}:${ev.label}`}
              >
                {(ev) => (
                  <View class="flex-row items-center justify-between pt-1">
                    <Text class="text-foreground text-xs font-medium">{ev().label}</Text>
                    <Text class="text-muted-foreground text-xs">{ev().time}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>

      <View
        class={props.ctrl.isWide() && hasLeftControls() ? "flex-1 gap-4" : "w-full gap-4"}
        style={{ minWidth: 0 }}
      >
        <If when={Boolean(cap().modeBar)}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-foreground text-sm font-semibold">{t("modeSelection")}</Text>
              <Text class="text-muted-foreground text-xs font-medium">
                {cap().modeBar?.currentLabel ?? ""}
              </Text>
            </View>
            <HomeExpandableModeGrid
              ctrl={props.ctrl}
              applianceId={() => props.appliance().id}
              modeCap={() => cap().modeBar}
              testIdPrefix="detail-mode"
            />
          </View>
        </If>

        <HomeExtraControlsSection ctrl={props.ctrl} appliance={props.appliance} />

        <If when={(cap().auxiliaryToggles?.length ?? 0) > 0}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">{t("auxiliaryFeatures")}</Text>
            <View class="flex-row items-center gap-2 flex-wrap">
              <Each of={cap().auxiliaryToggles ?? []} key={(tog) => tog.id}>
                {(tog) => (
                  <Button
                    testID={`detail-aux-${tog().id}`}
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

        <If when={cap().telemetry.length > 0}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">{t("telemetryMetrics")}</Text>
            <View class="flex-row items-center gap-2.5 flex-wrap">
              <Each of={cap().telemetry} key={(m) => m.key}>
                {(m) => (
                  <View class="min-w-28 flex-1 rounded-xl bg-muted border border-border px-3.5 py-2.5 gap-0.5">
                    <Text class="text-muted-foreground text-xs">{m().label}</Text>
                    <Text class="text-foreground text-base font-bold">{m().value}</Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={!hasRightControls()}>
          <View class="rounded-2xl border border-border bg-card p-4 gap-2.5">
            <Text class="text-foreground text-sm font-semibold">
              {t("homeDeviceSummaryTitle")}
            </Text>
            <View class="flex-row items-center gap-2.5 flex-wrap">
              <View class="min-w-28 flex-1 rounded-xl bg-muted border border-border px-3 py-2.5 gap-0.5">
                <Text class="text-muted-foreground text-xs">{t("homeDeviceSummaryRoom")}</Text>
                <Text class="text-foreground text-sm font-semibold">{props.appliance().room}</Text>
              </View>
              <View class="min-w-28 flex-1 rounded-xl bg-muted border border-border px-3 py-2.5 gap-0.5">
                <Text class="text-muted-foreground text-xs">{t("homeDeviceSummarySource")}</Text>
                <Text class="text-foreground text-sm font-semibold">
                  {props.appliance().sourceLabel}
                </Text>
              </View>
              <View class="min-w-28 flex-1 rounded-xl bg-muted border border-border px-3 py-2.5 gap-0.5">
                <Text class="text-muted-foreground text-xs">{t("homeDeviceSummaryStatus")}</Text>
                <Text class="text-foreground text-sm font-semibold">
                  {props.appliance().statusBadge}
                </Text>
              </View>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

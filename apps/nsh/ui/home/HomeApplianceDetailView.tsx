import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { HomeAppliance } from "../../generated/looi-ui-shared.js";
import { ActionButton } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import { PowerIconButton } from "./HomeApplianceIcons";
import { HomeCameraFullPage } from "./HomeCameraDetail";
import { HomeCycleApplianceFullPage } from "./HomeCycleDetail";
import { HomeGenericApplianceFullPage } from "./HomeGenericDetail";
import { HomePetApplianceFullPage } from "./HomePetDetail";
import { HomeVacuumFullPage } from "./HomeVacuumDetail";
import type { HomeController } from "./home-actions";

export function HomeApplianceDetailView(props: {
  ctrl: HomeController;
  appliance: () => HomeAppliance;
}) {
  const power = () => props.appliance().capabilities.power;

  return (
    <Scroll testID="home-detail-scroll" class="flex-1" contentClass="p-3.5 gap-3">
      <View class="rounded-2xl border border-border bg-card px-3.5 py-2.5 flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-3 flex-1" style={{ minWidth: 0 }}>
          <Button
            testID="home-detail-back"
            accessibilityLabel={
              props.appliance().room
                ? t("homeBackToNamedRoom", { room: props.appliance().room })
                : t("backToRoom")
            }
            hitSlop={4}
            onPress={() => props.ctrl.store.setHomeInspectedApplianceId(null)}
            class="min-h-9 px-3 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ActionIcon name="back" tone="foreground" size={16} />
            <Text class="text-foreground text-xs font-semibold">
              {props.appliance().room
                ? t("homeBackToNamedRoom", { room: props.appliance().room })
                : t("backToRoom")}
            </Text>
          </Button>

          <View class="flex-1 gap-0.5" style={{ minWidth: 0 }}>
            <Text class="text-foreground text-lg font-bold" role="header" style={{ numberOfLines: 1 }}>
              {props.appliance().name}
            </Text>
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {`${props.appliance().room} · ${props.appliance().statusBadge}`}
            </Text>
          </View>
        </View>

        <If
          when={Boolean(power() && power()?.controllable)}
          else={
            <View
              class={
                props.appliance().isActive
                  ? "px-3 py-1.5 rounded-full bg-verified-bg border border-verified-border"
                  : "px-3 py-1.5 rounded-full bg-muted border border-border"
              }
            >
              <Text
                class={
                  props.appliance().isActive
                    ? "text-verified text-xs font-semibold"
                    : "text-muted-foreground text-xs"
                }
              >
                {props.appliance().statusBadge}
              </Text>
            </View>
          }
        >
          <PowerIconButton
            testID={`detail-power-toggle-${props.appliance().id}`}
            isOn={Boolean(power()?.isOn)}
            disabled={!power()?.controllable}
            size="md"
            accessibilityLabel={power()?.isOn ? t("powerOff") : t("powerOn")}
            onPress={() => {
              const pw = power();
              if (pw) props.ctrl.togglePower(pw.entityId, pw.domain, pw.isOn);
            }}
          />
        </If>
      </View>

      <If when={!props.appliance().online}>
        <View
          testID="home-detail-offline-banner"
          class="rounded-2xl border border-warning-border bg-warning-bg px-3.5 py-2.5 flex-row items-center justify-between gap-3"
        >
          <Text class="flex-1 text-warning text-xs font-medium">
            {t("homeDeviceOfflineBanner")}
          </Text>
          <ActionButton
            compact
            kind="quiet"
            testID="home-detail-offline-sync"
            busy={props.ctrl.store.homeRefreshing()}
            label={t("homeRetrySync")}
            onPress={() => void props.ctrl.store.refreshHomeDashboard()}
          />
        </View>
      </If>

      <If
        when={props.appliance().icon === "camera"}
        else={
          <If
            when={props.appliance().icon === "vacuum"}
            else={
              <If
                when={props.appliance().icon === "feeder" || props.appliance().icon === "waterer"}
                else={
                  <If
                    when={props.appliance().archetype === "cycle_appliance"}
                    else={<HomeGenericApplianceFullPage ctrl={props.ctrl} appliance={props.appliance} />}
                  >
                    <HomeCycleApplianceFullPage ctrl={props.ctrl} appliance={props.appliance} />
                  </If>
                }
              >
                <HomePetApplianceFullPage ctrl={props.ctrl} appliance={props.appliance} />
              </If>
            }
          >
            <HomeVacuumFullPage ctrl={props.ctrl} appliance={props.appliance} />
          </If>
        }
      >
        <HomeCameraFullPage ctrl={props.ctrl} appliance={props.appliance} />
      </If>
    </Scroll>
  );
}

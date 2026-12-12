import { LayoutAnimation, reduceMotion, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t, translateMessage } from "../../i18n";
import {
  packBentoTiles,
  type HomeRoomSection,
  type PackedBentoTile,
} from "../../generated/looi-ui-shared.js";
import { ActionButton, LoadingIndicator } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import { ApplianceIcon } from "./HomeApplianceIcons";
import { HomeApplianceCard } from "./HomeApplianceCard";
import { HomeRoomSidebar } from "./HomeRoomSidebar";
import { BASE_ROW_HEIGHT, GRID_GAP, type HomeController } from "./home-actions";

export function HomeDevicesView(props: { ctrl: HomeController }) {
  const dash = () => props.ctrl.dashboard();
  const hasEnabledSource = () => {
    const cfg = props.ctrl.store.homeConfiguration();
    if (cfg.mode !== "disabled") return true;
    const src = cfg.enabledSources;
    return Boolean(src?.direct_miot || src?.external_ha || src?.simulation);
  };
  const connectionError = () =>
    translateMessage(props.ctrl.store.homeConnection()?.error || "");
  const visibleRooms = (): HomeRoomSection[] => {
    const all = dash().rooms;
    const sel = props.ctrl.selectedRoomName();
    if (sel === "all" || !all.some((r) => r.name === sel)) return all;
    return all.filter((r) => r.name === sel);
  };

  return (
    <If
      when={dash().rooms.length > 0}
      else={
        <If
          when={props.ctrl.store.homeLoading()}
          else={
            <If
              when={hasEnabledSource()}
              else={
                <Scroll class="flex-1" contentClass="grow justify-center p-6">
                  <View class="max-w-lg mx-auto rounded-3xl border border-border bg-card p-6 items-center gap-4">
                    <ApplianceIcon kind="light" active={true} size="lg" />
                    <Text class="text-foreground text-xl font-bold text-center">
                      {t("noHomeSourceEnabledTitle")}
                    </Text>
                    <Text class="text-muted-foreground text-sm text-center">
                      {t("noHomeSourceEnabledDesc")}
                    </Text>
                    <View class="flex-row items-center gap-3 flex-wrap justify-center mt-1">
                      <ActionButton
                        testID="home-empty-open-services"
                        kind="primary"
                        label={t("openServiceBinding")}
                        onPress={() => props.ctrl.store.setHomeSubView("services")}
                      />
                      <ActionButton
                        testID="home-empty-enable-sim"
                        label={t("enableFullHouseDemo")}
                        onPress={() => void props.ctrl.store.setHomeSourceEnabled("simulation", true)}
                      />
                    </View>
                  </View>
                </Scroll>
              }
            >
              <Scroll class="flex-1" contentClass="grow justify-center p-6">
                <View
                  testID={connectionError() ? "home-devices-error-state" : "home-devices-zero-state"}
                  class="max-w-lg mx-auto rounded-3xl border border-border bg-card p-6 items-center gap-3.5"
                >
                  <ApplianceIcon kind="light" active={false} size="lg" />
                  <Text class="text-foreground text-lg font-bold text-center">
                    {connectionError() ? t("homeConnectionErrorTitle") : t("homeZeroDevicesTitle")}
                  </Text>
                  <Text class="text-muted-foreground text-sm text-center">
                    {connectionError() ? t("homeConnectionErrorHint") : t("homeZeroDevicesHint")}
                  </Text>
                  <If when={Boolean(connectionError())}>
                    <View class="w-full rounded-xl border border-destructive-border bg-destructive-bg px-3 py-2">
                      <Text role="alert" class="text-destructive text-xs text-center">
                        {connectionError()}
                      </Text>
                    </View>
                  </If>
                  <View class="flex-row items-center gap-2.5 flex-wrap justify-center mt-1">
                    <ActionButton
                      compact
                      kind="primary"
                      testID="home-error-retry-sync"
                      busy={Boolean(props.ctrl.store.homeRefreshing?.())}
                      label={t("homeRetrySync")}
                      onPress={() => void props.ctrl.store.refreshHomeDashboard?.()}
                    />
                    <ActionButton
                      compact
                      kind="quiet"
                      testID="home-error-open-services"
                      label={t("openServiceBinding")}
                      onPress={() => props.ctrl.store.setHomeSubView("services")}
                    />
                  </View>
                </View>
              </Scroll>
            </If>
          }
        >
          <View class="flex-1 items-center justify-center p-6">
            <LoadingIndicator testID="home-devices-loading" label={t("loadingHomeDevices")} />
          </View>
        </If>
      }
    >
      <View
        class={props.ctrl.isWide() ? "flex-1 flex-row gap-3" : "flex-1 gap-2.5"}
        style={{ minHeight: 0 }}
      >
        <HomeRoomSidebar ctrl={props.ctrl} />

        <View
          class="flex-1"
          style={{ minWidth: 0, minHeight: 0 }}
          onLayout={(e) => {
            if (e.bounds.size.width > 0) {
              props.ctrl.canvasWidth.set(Math.round(e.bounds.size.width));
            }
          }}
        >
          <Scroll testID="home-device-grid-scroll" class="flex-1" contentClass="gap-3 pb-4">
            <Each of={visibleRooms()} key={(room) => room.id}>
              {(room) => {
                const roomAppliances = () =>
                  props.ctrl.reorderPreview()?.roomId === room().id
                    ? props.ctrl.reorderPreview()!.appliances
                    : room().appliances;
                const packedMap = () => {
                  const preview = props.ctrl.resizePreview();
                  const items = roomAppliances().map((a) => ({
                    id: a.id,
                    span: preview && preview.applianceId === a.id ? preview.targetSpan : a.span,
                  }));
                  const map = new Map<string, PackedBentoTile>();
                  for (const tile of packBentoTiles(items, props.ctrl.gridColumns())) {
                    map.set(tile.id, tile);
                  }
                  return map;
                };
                const editing = () => props.ctrl.isRoomEditing(room().name);

                return (
                  <View class="rounded-2xl bg-room-surface border border-border p-3.5 gap-3">
                    <View class="gap-2">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-foreground text-lg font-bold" role="header">
                          {room().name}
                        </Text>

                        <View class="flex-row items-center gap-2">
                          <Text class="text-muted-foreground text-xs">
                            {t("activeCountSummary", {
                              active: room().activeCount,
                              total: room().totalCount,
                            })}
                          </Text>

                          <If when={roomAppliances().length > 1 || editing()}>
                            <Button
                              testID={`home-room-edit-${room().name}`}
                              accessibilityLabel={editing() ? t("doneLayout") : t("editLayout")}
                              selected={editing()}
                              onPress={() => {
                                if (!reduceMotion()) {
                                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                                }
                                props.ctrl.toggleRoomEdit(room().name);
                              }}
                              class={
                                editing()
                                  ? "min-h-11 px-3.5 rounded-full bg-primary flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                                  : "min-h-11 px-3.5 rounded-full bg-card border border-border flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                              }
                            >
                              <ActionIcon
                                name={editing() ? "check" : "edit"}
                                tone={editing() ? "primaryFg" : "muted"}
                                size={13}
                              />
                              <Text
                                class={
                                  editing()
                                    ? "text-primary-foreground text-xs font-semibold"
                                    : "text-foreground text-xs font-medium"
                                }
                              >
                                {editing() ? t("doneLayout") : t("editLayout")}
                              </Text>
                            </Button>
                          </If>

                          <If
                            when={
                              !editing() &&
                              (room().roomPowerEntities.turnOnIds.length > 0 ||
                                room().roomPowerEntities.turnOffIds.length > 0)
                            }
                          >
                            <Button
                              testID={`home-room-more-${room().name}`}
                              accessibilityLabel={t("homeRoomMoreActionsA11y", {
                                room: room().name,
                              })}
                              selected={props.ctrl.openRoomMenu() === room().name}
                              onPress={() => {
                                if (!reduceMotion()) {
                                  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                                }
                                props.ctrl.openRoomMenu.set(
                                  props.ctrl.openRoomMenu() === room().name ? null : room().name,
                                );
                              }}
                              class={
                                props.ctrl.openRoomMenu() === room().name
                                  ? "w-11 h-11 rounded-full bg-accent border border-ring items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                                  : "w-11 h-11 rounded-full bg-card border border-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                              }
                            >
                              <ActionIcon name="more" tone="foreground" size={15} />
                            </Button>
                          </If>
                        </View>
                      </View>

                      <If when={room().environment.length > 0}>
                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <Each of={room().environment.slice(0, 4)} key={(env) => env.key}>
                            {(env) => (
                              <View class="px-2.5 py-1 rounded-full bg-card border border-border flex-row items-center gap-1.5">
                                <If when={env().key === "temperature"}>
                                  <ActionIcon name="thermometer" tone="warning" size={13} />
                                </If>
                                <If when={env().key === "humidity"}>
                                  <ActionIcon name="droplet" tone="airflow" size={13} />
                                </If>
                                <If when={env().key === "pm25"}>
                                  <ActionIcon name="leaf" tone="airQuality" size={13} />
                                </If>
                                <If when={env().key !== "temperature" && env().key !== "humidity"}>
                                  <Text class="text-muted-foreground text-xs">{env().label}</Text>
                                </If>
                                <Text class="text-foreground text-xs font-semibold">
                                  {env().value}
                                </Text>
                                <If when={Boolean(env().badge)}>
                                  <View class="px-1.5 py-0.5 rounded-full bg-air-quality-bg border border-air-quality-border">
                                    <Text class="text-air-quality text-xs font-bold">
                                      {env().badge}
                                    </Text>
                                  </View>
                                </If>
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>

                    <If when={editing()}>
                      <View
                        testID="home-edit-layout-guide"
                        class="rounded-xl border border-border bg-card px-3 py-2"
                      >
                        <Text class="text-muted-foreground text-xs">
                          {t("homeEditLayoutGuide")}
                        </Text>
                      </View>
                    </If>

                    <If when={!editing() && props.ctrl.openRoomMenu() === room().name}>
                      <View class="rounded-2xl bg-card border border-border p-2.5 flex-row items-center justify-between gap-2 flex-wrap">
                        <Text class="text-muted-foreground text-xs px-1">
                          {t("homeRoomBatchPowerHint")}
                        </Text>
                        <View class="flex-row items-center gap-2">
                          <If when={room().roomPowerEntities.turnOnIds.length > 0}>
                            <Button
                              testID={`home-room-on-${room().name}`}
                              hitSlop={{ top: 4, bottom: 4 }}
                              onPress={() => {
                                props.ctrl.openRoomMenu.set(null);
                                void props.ctrl.store.controlRoomPower(room().name, true);
                              }}
                              class="min-h-9 px-3 rounded-xl bg-verified-bg border border-verified-border flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <ActionIcon name="power" tone="verified" size={13} />
                              <Text class="text-verified text-xs font-semibold">
                                {t("homeRoomLightsPlugsOn")}
                              </Text>
                            </Button>
                          </If>
                          <If when={room().roomPowerEntities.turnOffIds.length > 0}>
                            <Button
                              testID={`home-room-off-${room().name}`}
                              hitSlop={{ top: 4, bottom: 4 }}
                              onPress={() => {
                                props.ctrl.openRoomMenu.set(null);
                                void props.ctrl.store.controlRoomPower(room().name, false);
                              }}
                              class="min-h-9 px-3 rounded-xl bg-muted border border-border flex-row items-center justify-center gap-1.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <ActionIcon name="power" tone="muted" size={13} />
                              <Text class="text-foreground text-xs font-medium">
                                {t("homeRoomLightsPlugsOff")}
                              </Text>
                            </Button>
                          </If>
                        </View>
                      </View>
                    </If>

                    <View
                      style={{
                        display: "grid",
                        gridTemplateColumns: `repeat(${props.ctrl.gridColumns()}, 1fr)`,
                        gridAutoRows: `${BASE_ROW_HEIGHT}px`,
                        gridAutoFlow: "row",
                        gap: GRID_GAP,
                      }}
                    >
                      <Each of={roomAppliances()} key={(appliance) => appliance.id}>
                        {(app) => (
                          <HomeApplianceCard
                            ctrl={props.ctrl}
                            room={room}
                            app={app}
                            placement={() => packedMap().get(app().id)}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </View>
    </If>
  );
}

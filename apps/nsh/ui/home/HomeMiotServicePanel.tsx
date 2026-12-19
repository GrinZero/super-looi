import { Text, View } from "nsh";
import { AlertDialog, Button, Menu, MenuItem, MenuSeparator } from "nsh/base";
import { t } from "../../i18n";
import type { HomeConfiguration } from "../../generated/looi-ui-shared.js";
import { SelectField, ToggleSwitch } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import { HOME_REGIONS, type HomeController } from "./home-actions";

const SERVICE_ICON_BOX =
  "w-10 h-10 rounded-xl bg-muted border border-border items-center justify-center overflow-hidden shrink-0";

export function HomeMiotServicePanel(props: {
  ctrl: HomeController;
  region: () => HomeConfiguration["region"];
  onRegionChange: (value: HomeConfiguration["region"]) => void;
  busy: () => boolean;
  savedMiotSelected: () => boolean;
  isMiotControlConnected: () => boolean;
  isMiotVideoAuthorized: () => boolean;
  directMiotEnabled: () => boolean;
  onLoginXiaomi: () => void;
  onRefreshMiot: () => void;
}) {
  const saved = () => props.ctrl.store.homeConfiguration();

  const confirmLogoutMiot = async () => {
    const result = await AlertDialog.show({
      title: t("homeConfirmLogoutMiotTitle"),
      description: t("homeConfirmLogoutMiotBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("homeConfirmLogoutMiotConfirm"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      await props.ctrl.store.logoutMiot();
    }
  };

  const confirmDisconnectVideo = async () => {
    const result = await AlertDialog.show({
      title: t("homeConfirmDisconnectVideoTitle"),
      description: t("homeConfirmDisconnectVideoBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("homeConfirmDisconnectVideoConfirm"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      await props.ctrl.store.disconnectXiaomiVideo();
    }
  };

  const jumpToFirstCamera = () => {
    const cam = props.ctrl.store
      .homeDashboard()
      .allAppliances.find((item) => item.icon === "camera");
    props.ctrl.store.setHomeSubView("devices");
    if (cam) {
      props.ctrl.store.setHomeInspectedApplianceId(cam.id);
    }
  };

  return (
    <View class="w-full gap-2.5">
      <View class="px-1 h-9 flex-row items-center justify-between gap-2 shrink-0">
        <Text role="header" class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
          {t("xiaomiHome92")}
        </Text>

        <View class="flex-row items-center gap-2 shrink-0">
          <Text class="text-muted-foreground text-xs font-medium">{t("xiaomiHomeRegion")}</Text>
          <View class="w-28">
            <SelectField
              compact={true}
              testID="home-miot-region"
              accessibilityLabel={t("xiaomiHomeRegion")}
              items={HOME_REGIONS()}
              value={props.region()}
              disabled={props.ctrl.store.homeLoggingIn()}
              onChange={props.onRegionChange}
            />
          </View>

          <Menu
            offset={6}
            backdropClass="bg-backdrop"
            popupClass="min-w-44 rounded-xl border border-border bg-popover p-1 shadow-lg transition duration-150 motion-reduce:transition-none"
            popupStartingClass="opacity-0 scale-95 -translate-y-1"
            popupEndingClass="opacity-0 scale-95"
            trigger={
              <View
                testID="home-miot-more-btn"
                hitSlop={4}
                accessibilityLabel={t("homeMoreActionsA11y")}
                class="w-9 h-9 rounded-xl border border-border bg-card items-center justify-center hover:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ActionIcon name="more" size={15} tone="foreground" />
              </View>
            }
          >
            <MenuItem
              testID="home-miot-menu-relogin"
              class="min-h-10 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
              onSelect={props.onLoginXiaomi}
            >
              <Text class="text-foreground text-xs font-medium">
                {t("homeMiotReloginControl")}
              </Text>
            </MenuItem>
            <If when={props.isMiotVideoAuthorized()}>
              <MenuSeparator class="my-1 h-px bg-border" />
              <MenuItem
                testID="home-miot-menu-disconnect-video"
                class="min-h-10 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
                onSelect={() => void confirmDisconnectVideo()}
              >
                <Text class="text-destructive text-xs font-medium">
                  {t("homeMiotDisconnectVideo")}
                </Text>
              </MenuItem>
            </If>
            <If when={props.savedMiotSelected()}>
              <MenuSeparator class="my-1 h-px bg-border" />
              <MenuItem
                testID="home-miot-menu-logout"
                class="min-h-10 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
                onSelect={() => void confirmLogoutMiot()}
              >
                <Text class="text-destructive text-xs font-medium">
                  {t("homeMiotLogoutAccount")}
                </Text>
              </MenuItem>
            </If>
          </Menu>
        </View>
      </View>

      <View class="rounded-2xl border border-border bg-card px-3.5 pt-3 pb-2 gap-2">
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-3 flex-1 min-w-0">
            <View class={SERVICE_ICON_BOX}>
              <ActionIcon name="outlet" size={20} tone="foreground" />
            </View>
            <View class="flex-1 min-w-0">
              <View class="flex-row items-center flex-wrap gap-2">
                <Text class="text-foreground text-sm font-semibold">
                  {t("homeMiotDeviceControlTitle")}
                </Text>
                <View
                  class={
                    props.ctrl.store.homeLoggingIn()
                      ? "flex-row items-center gap-1 px-2 py-0.5 rounded-full border border-warning-border bg-warning-bg"
                      : "flex-row items-center gap-1 px-2 py-0.5 rounded-full bg-muted"
                  }
                >
                  <View
                    class={
                      props.ctrl.store.homeLoggingIn()
                        ? "w-1.5 h-1.5 rounded-full bg-warning"
                        : props.isMiotControlConnected()
                          ? "w-1.5 h-1.5 rounded-full bg-verified"
                          : "w-1.5 h-1.5 rounded-full bg-subtle-text"
                    }
                  />
                  <Text
                    class={
                      props.ctrl.store.homeLoggingIn()
                        ? "text-warning text-xs font-medium"
                        : props.isMiotControlConnected()
                          ? "text-verified text-xs font-medium"
                          : "text-muted-foreground text-xs"
                    }
                  >
                    {props.ctrl.store.homeLoggingIn()
                      ? t("waitingForXiaomiAuthorization")
                      : props.isMiotControlConnected()
                        ? t("homeConnectedShort")
                        : t("homeDisconnectedShort")}
                  </Text>
                </View>
              </View>
            </View>
          </View>

          <If
            when={props.ctrl.store.homeLoggingIn()}
            else={
              <If
                when={props.savedMiotSelected()}
                else={
                  <Button
                    testID="home-miot-login"
                    onPress={props.onLoginXiaomi}
                    hitSlop={4}
                    class="min-w-24 min-h-9 px-3.5 rounded-xl bg-primary items-center justify-center shrink-0 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  >
                    <Text class="text-primary-foreground text-xs font-semibold">
                      {t("signInToXiaomiHome")}
                    </Text>
                  </Button>
                }
              >
                <Button
                  testID="home-miot-refresh"
                  accessibilityLabel={
                    saved().mode === "direct_miot"
                      ? t("refreshXiaomiDevices")
                      : t("connectSavedXiaomiAccount")
                  }
                  disabled={props.busy()}
                  onPress={props.onRefreshMiot}
                  hitSlop={4}
                  class="min-w-24 min-h-9 px-3.5 rounded-xl border border-border bg-muted items-center justify-center shrink-0 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                >
                  <Text class="text-foreground text-xs font-semibold">
                    {saved().mode === "direct_miot"
                      ? t("homeMiotSyncDevices")
                      : t("connectSavedXiaomiAccount")}
                  </Text>
                </Button>
              </If>
            }
          >
            <Button
              testID="home-miot-cancel"
              onPress={() => props.ctrl.store.cancelHomeLogin()}
              hitSlop={4}
              class="min-w-24 min-h-9 px-3.5 rounded-xl border border-border bg-muted items-center justify-center shrink-0 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text class="text-foreground text-xs font-semibold">
                {t("cancelXiaomiSignin")}
              </Text>
            </Button>
          </If>
        </View>

        <View class="h-px bg-border w-full" />

        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-muted-foreground text-xs font-medium">
            {t("homeMiotEnableControl")}
          </Text>

          <View class="flex-row items-center gap-2.5">
            <If
              when={
                saved().mode === "direct_miot" &&
                props.savedMiotSelected() &&
                !props.ctrl.store.homeLoggingIn()
              }
            >
              <Button
                testID="home-miot-logout"
                onPress={() => void confirmLogoutMiot()}
                hitSlop={8}
                class="min-h-8 px-2.5 rounded-lg border border-border bg-muted items-center justify-center active:opacity-70 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Text class="text-destructive text-xs font-medium">
                  {t("signOutOfXiaomiHome")}
                </Text>
              </Button>
            </If>
            <ToggleSwitch
              testID="home-miot-control-toggle"
              accessibilityLabel={t("homeMiotEnableControl")}
              checked={props.directMiotEnabled()}
              onChange={(checked) =>
                void props.ctrl.store.setHomeSourceEnabled("direct_miot", checked)
              }
            />
          </View>
        </View>
      </View>

      <View class="rounded-2xl border border-border bg-card px-3.5 py-3 gap-2.5">
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-3 flex-1 min-w-0">
            <View class={SERVICE_ICON_BOX}>
              <ActionIcon name="video" size={20} tone="foreground" />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="text-foreground text-sm font-semibold">
                  {t("homeMiotCameraVideoTitle")}
                </Text>
                <View class="flex-row items-center gap-1 px-2 py-0.5 rounded-full bg-muted">
                  <View
                    class={
                      props.isMiotVideoAuthorized()
                        ? "w-1.5 h-1.5 rounded-full bg-verified"
                        : "w-1.5 h-1.5 rounded-full bg-subtle-text"
                    }
                  />
                  <Text
                    class={
                      props.isMiotVideoAuthorized()
                        ? "text-verified text-xs font-medium"
                        : "text-muted-foreground text-xs"
                    }
                  >
                    {props.isMiotVideoAuthorized()
                      ? t("homeAuthorizedShort")
                      : t("homeDisconnectedShort")}
                  </Text>
                </View>
              </View>
              <If when={props.isMiotVideoAuthorized()}>
                <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                  {t("homeMiotCameraLinkedCount", {
                    count: props.ctrl.store.xiaomiVideoAuth().cameraCount,
                  })}
                </Text>
              </If>
            </View>
          </View>

          <If
            when={props.isMiotVideoAuthorized()}
            else={
              <Button
                testID="home-miot-connect-video-btn"
                onPress={() => props.ctrl.store.startXiaomiVideoLogin()}
                hitSlop={4}
                class={
                  props.savedMiotSelected()
                    ? "min-w-24 min-h-9 px-3.5 rounded-xl bg-primary items-center justify-center shrink-0 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                    : "min-w-24 min-h-9 px-3.5 rounded-xl border border-border bg-muted items-center justify-center shrink-0 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <Text
                  class={
                    props.savedMiotSelected()
                      ? "text-primary-foreground text-xs font-semibold"
                      : "text-foreground text-xs font-semibold"
                  }
                >
                  {t("homeMiotConnectVideo")}
                </Text>
              </Button>
            }
          >
            <Button
              testID="home-miot-view-cameras-btn"
              onPress={jumpToFirstCamera}
              hitSlop={4}
              class="min-w-24 min-h-9 px-3.5 rounded-xl border border-border bg-muted items-center justify-center shrink-0 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text class="text-foreground text-xs font-semibold">
                {t("homeMiotViewCameras")}
              </Text>
            </Button>
          </If>
        </View>

        <If when={props.isMiotVideoAuthorized()}>
          <View class="border-t border-border pt-2 flex-row items-center justify-end">
            <Button
              testID="home-miot-disconnect-video-inline"
              onPress={() => void confirmDisconnectVideo()}
              hitSlop={8}
              class="min-h-8 px-2.5 rounded-lg border border-border bg-muted items-center justify-center active:opacity-70 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text class="text-destructive text-xs font-medium">
                {t("homeMiotDisconnectVideoShort")}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    </View>
  );
}

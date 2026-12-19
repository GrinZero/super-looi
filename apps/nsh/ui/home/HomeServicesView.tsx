import { effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t, translateMessage } from "../../i18n";
import type { HomeConfiguration, HomeSourceId } from "../../generated/looi-ui-shared.js";
import { MijiaBrandIcon, HomeAssistantBrandIcon } from "../brand-icons";
import { ActionButton, TextField, ToggleSwitch } from "../Controls";
import { ActionIcon } from "./HomeActionIcons";
import { HomeMiotServicePanel } from "./HomeMiotServicePanel";
import type { HomeController } from "./home-actions";

const SERVICE_ICON_BOX =
  "w-10 h-10 rounded-xl bg-muted border border-border items-center justify-center overflow-hidden shrink-0";

export function HomeServicesView(props: {
  ctrl: HomeController;
  modeTab?: HomeSourceId | (() => HomeSourceId);
}) {
  const saved = () => props.ctrl.store.homeConfiguration();
  const activeServiceTab = signal<HomeSourceId>("direct_miot");
  const region = signal<HomeConfiguration["region"]>(saved().region || "cn");
  const haUrl = signal(saved().haUrl || "http://homeassistant.local:8123");
  const token = signal("");
  const busy = signal(false);

  let lastExternalModeTab = "";
  effect(() => {
    const ext = typeof props.modeTab === "function" ? props.modeTab() : props.modeTab;
    if (ext && ext !== lastExternalModeTab) {
      lastExternalModeTab = ext;
      activeServiceTab.set(ext);
    }
  });

  const enabledSources = () =>
    saved().enabledSources ?? {
      direct_miot: saved().mode === "direct_miot",
      external_ha: saved().mode === "external_ha",
      simulation: saved().mode === "simulation",
    };

  const isMiotControlConnected = () =>
    Boolean(enabledSources().direct_miot && saved().hasMiotAccount);

  const isMiotVideoAuthorized = () =>
    Boolean(
      typeof props.ctrl.store.xiaomiVideoAuth === "function" &&
        props.ctrl.store.xiaomiVideoAuth().authorized,
    );

  const saveHa = async () => {
    busy.set(true);
    try {
      await props.ctrl.store.configureHome({
        mode: "external_ha",
        haUrl: haUrl(),
        region: region(),
        enabledSources: {
          ...enabledSources(),
          external_ha: true,
        },
        ...(token().trim() ? { accessToken: token().trim() } : {}),
      });
      token.set("");
    } finally {
      busy.set(false);
    }
  };

  const loginXiaomi = async () => {
    await props.ctrl.store.loginMiot(region());
  };

  const savedMiotSelected = () => saved().hasMiotAccount && region() === saved().region;

  const refreshMiot = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      if (saved().mode !== "direct_miot") {
        await props.ctrl.store.configureHome({
          mode: "direct_miot",
          region: region(),
        });
      }
      await props.ctrl.store.connectHome();
      if (typeof props.ctrl.store.setHomeSubView === "function") {
        props.ctrl.store.setHomeSubView("devices");
      }
    } finally {
      busy.set(false);
    }
  };

  const haDevicesCount = () =>
    enabledSources().external_ha
      ? props.ctrl.store
          .homeDashboard()
          .allAppliances.filter((item) => item.source === "external_ha").length
      : 0;

  const visibleConnectionError = () => {
    const rawError = props.ctrl.store.homeConnection()?.error || "";
    if (!rawError) return "";
    if (
      rawError === "miot_auth_required" &&
      (activeServiceTab() !== "direct_miot" || props.ctrl.store.homeLoggingIn())
    ) {
      return "";
    }
    return translateMessage(rawError);
  };

  const serviceTabClass = (id: HomeSourceId) =>
    activeServiceTab() === id
      ? "w-full flex-1 min-h-16 rounded-2xl border border-ring bg-accent/50 px-3 py-2.5 flex-row items-center gap-3 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
      : "w-full flex-1 min-h-16 rounded-2xl border border-border bg-card px-3 py-2.5 flex-row items-center gap-3 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <View
      class={
        props.ctrl.isWide()
          ? "flex-1 flex-row gap-3.5 min-h-0 bg-background"
          : "flex-1 flex-col gap-3 min-h-0 bg-background"
      }
    >
      <View
        class={
          props.ctrl.isWide()
            ? "w-60 shrink-0 gap-2.5 flex-col"
            : "w-full shrink-0 gap-2.5 flex-col"
        }
      >
        <View class="px-1 h-9 flex-row items-center justify-between shrink-0">
          <Text class="text-foreground text-sm font-semibold">{t("homeServicesTitle")}</Text>
          <Text class="text-muted-foreground text-xs">{t("homeServicesCount")}</Text>
        </View>

        <Button
          testID="home-service-tab-direct_miot"
          selected={activeServiceTab() === "direct_miot"}
          onPress={() => activeServiceTab.set("direct_miot")}
          class={serviceTabClass("direct_miot")}
        >
          <MijiaBrandIcon size={40} class={SERVICE_ICON_BOX} />
          <View class="flex-1 min-w-0 gap-1 items-start justify-center">
            <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
              {t("homeMiotDirectTitle")}
            </Text>
            <View class="flex-row items-center gap-2 flex-wrap">
              <View class="flex-row items-center gap-1">
                <View
                  class={
                    isMiotControlConnected()
                      ? "w-1.5 h-1.5 rounded-full bg-verified"
                      : "w-1.5 h-1.5 rounded-full bg-subtle-text"
                  }
                />
                <Text
                  class={
                    isMiotControlConnected()
                      ? "text-verified text-xs font-medium"
                      : "text-muted-foreground text-xs"
                  }
                >
                  {isMiotControlConnected()
                    ? t("homeControlConnected")
                    : t("homeControlDisconnected")}
                </Text>
              </View>
              <View class="flex-row items-center gap-1">
                <View
                  class={
                    isMiotVideoAuthorized()
                      ? "w-1.5 h-1.5 rounded-full bg-verified"
                      : "w-1.5 h-1.5 rounded-full bg-subtle-text"
                  }
                />
                <Text
                  class={
                    isMiotVideoAuthorized()
                      ? "text-verified text-xs font-medium"
                      : "text-muted-foreground text-xs"
                  }
                >
                  {isMiotVideoAuthorized()
                    ? t("homeVideoAuthorized")
                    : t("homeVideoDisconnected")}
                </Text>
              </View>
            </View>
          </View>
        </Button>

        <Button
          testID="home-service-tab-external_ha"
          selected={activeServiceTab() === "external_ha"}
          onPress={() => activeServiceTab.set("external_ha")}
          class={serviceTabClass("external_ha")}
        >
          <HomeAssistantBrandIcon size={40} class={SERVICE_ICON_BOX} />
          <View class="flex-1 min-w-0 gap-1 items-start justify-center">
            <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
              Home Assistant
            </Text>
            <View class="flex-row items-center gap-1">
              <View
                class={
                  enabledSources().external_ha
                    ? "w-1.5 h-1.5 rounded-full bg-verified"
                    : "w-1.5 h-1.5 rounded-full bg-subtle-text"
                }
              />
              <Text
                class={
                  enabledSources().external_ha
                    ? "text-verified text-xs font-medium"
                    : "text-muted-foreground text-xs"
                }
              >
                {enabledSources().external_ha
                  ? t("homeConnectedDevicesCount", { count: haDevicesCount() })
                  : t("homeDisconnectedShort")}
              </Text>
            </View>
          </View>
        </Button>

        <Button
          testID="home-service-tab-simulation"
          selected={activeServiceTab() === "simulation"}
          onPress={() => activeServiceTab.set("simulation")}
          class={serviceTabClass("simulation")}
        >
          <View class={SERVICE_ICON_BOX}>
            <ActionIcon name="display" size={20} tone="foreground" />
          </View>
          <View class="flex-1 min-w-0 gap-1 items-start justify-center">
            <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
              {t("homeOfflineDemoTitle")}
            </Text>
            <View class="flex-row items-center gap-1">
              <View
                class={
                  enabledSources().simulation
                    ? "w-1.5 h-1.5 rounded-full bg-verified"
                    : "w-1.5 h-1.5 rounded-full bg-subtle-text"
                }
              />
              <Text
                class={
                  enabledSources().simulation
                    ? "text-verified text-xs font-medium"
                    : "text-muted-foreground text-xs"
                }
              >
                {enabledSources().simulation ? t("homeEnabledShort") : t("homeDisabledShort")}
              </Text>
            </View>
          </View>
        </Button>
      </View>

      <Scroll
        class="flex-1"
        style={{ minWidth: 0, minHeight: 0 }}
        contentClass="gap-2.5 pb-2"
      >
        <View class="w-full gap-2.5 flex-col">
          <If when={activeServiceTab() === "direct_miot"}>
            <HomeMiotServicePanel
              ctrl={props.ctrl}
              region={region}
              onRegionChange={(value) => region.set(value)}
              busy={busy}
              savedMiotSelected={savedMiotSelected}
              isMiotControlConnected={isMiotControlConnected}
              isMiotVideoAuthorized={isMiotVideoAuthorized}
              directMiotEnabled={() => Boolean(enabledSources().direct_miot)}
              onLoginXiaomi={() => void loginXiaomi()}
              onRefreshMiot={() => void refreshMiot()}
            />
          </If>

          <If when={activeServiceTab() === "external_ha"}>
            <View class="px-1 h-9 flex-row items-center justify-between shrink-0">
              <Text role="header" class="text-foreground text-sm font-semibold">
                Home Assistant
              </Text>
              <Text class="text-muted-foreground text-xs">
                {t("directLocalOrRemoteWebsocketApiConnection")}
              </Text>
            </View>
            <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
              <TextField
                compact={true}
                testID="home-url"
                label={t("homeAssistantServerUrl")}
                value={haUrl()}
                onChange={(v) => haUrl.set(v)}
                placeholder="http://homeassistant.local:8123"
              />
              <TextField
                compact={true}
                testID="home-token"
                label={t("longlivedAccessToken76")}
                value={token()}
                onChange={(v) => token.set(v)}
                masked={true}
                revealable={true}
                placeholder={
                  saved().hasToken
                    ? t("savedSecurelyLeaveBlankToReuseWith")
                    : t("enterAccessToken")
                }
              />

              <View class="h-px bg-border w-full" />

              <View class="min-h-8 flex-row items-center justify-between gap-3">
                <View class="flex-row items-center gap-2.5">
                  <ToggleSwitch
                    testID="home-ha-source-toggle"
                    accessibilityLabel={t("homeEnableHa")}
                    checked={Boolean(enabledSources().external_ha)}
                    onChange={(checked) =>
                      void props.ctrl.store.setHomeSourceEnabled("external_ha", checked)
                    }
                  />
                  <Text class="text-foreground text-xs font-medium">{t("homeEnableHa")}</Text>
                </View>
                <ActionButton
                  testID="home-connect"
                  kind="primary"
                  compact={true}
                  busy={busy()}
                  disabled={busy()}
                  label={busy() ? t("connecting48") : t("connectHomeAssistant")}
                  onPress={() => void saveHa()}
                />
              </View>
            </View>
          </If>

          <If when={activeServiceTab() === "simulation"}>
            <View class="px-1 h-9 flex-row items-center justify-between shrink-0">
              <Text role="header" class="text-foreground text-sm font-semibold">
                {t("offlineDemoEnvironment")}
              </Text>
              <Text class="text-muted-foreground text-xs">{t("homeDemoSubtitle")}</Text>
            </View>
            <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
              <View class="flex-row items-center gap-3">
                <View class={SERVICE_ICON_BOX}>
                  <ActionIcon name="display" size={20} tone="foreground" />
                </View>
                <View class="flex-1 min-w-0 gap-1">
                  <Text class="text-foreground text-sm font-semibold">
                    {t("homeDemoGroupTitle")}
                  </Text>
                  <Text class="text-muted-foreground text-xs">
                    {t("tryAStudyCeilingLightDeskLamp")}
                  </Text>
                </View>
              </View>

              <View class="h-px bg-border w-full" />

              <View class="min-h-8 flex-row items-center justify-between gap-3">
                <Text class="text-foreground text-xs font-medium">
                  {t("homeEnableDemoDevices")}
                </Text>
                <ToggleSwitch
                  testID="home-simulation-toggle"
                  accessibilityLabel={t("homeEnableDemoDevices")}
                  checked={Boolean(enabledSources().simulation)}
                  onChange={(checked) =>
                    void props.ctrl.store.setHomeSourceEnabled("simulation", checked)
                  }
                />
              </View>
            </View>
          </If>

          <If when={Boolean(visibleConnectionError())}>
            <View class="rounded-xl border border-destructive-border bg-destructive-bg px-3.5 py-2.5">
              <Text role="alert" class="text-destructive text-xs font-medium">
                {visibleConnectionError()}
              </Text>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}

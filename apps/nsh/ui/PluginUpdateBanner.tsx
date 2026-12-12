import { Text, View } from "nsh";
import type { PluginSnapshot } from "../generated/looi-runtime";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton } from "./Controls";

export function PluginCardUpdateMeta(props: {
  plugin: PluginSnapshot;
}) {
  const status = () => props.plugin.update?.status;
  const isAvailable = () =>
    props.plugin.installed !== false && status() === "update_available";
  const isHostUpgrade = () =>
    props.plugin.installed !== false && status() === "host_upgrade_required";

  return (
    <View class="flex-row items-center gap-1.5 min-w-0">
      <Text class="text-muted-foreground text-xs font-mono shrink-0" style={{ numberOfLines: 1 }}>
        <If
          when={isAvailable() && Boolean(props.plugin.update?.latestVersion)}
          else={`v${props.plugin.version}`}
        >
          {`v${props.plugin.version} → v${props.plugin.update?.latestVersion ?? ""}`}
        </If>
      </Text>
      <If when={isAvailable()}>
        <View
          testID={`plugin-update-badge-${props.plugin.id}`}
          class="px-1.5 py-0.5 rounded-full bg-secondary border border-border shrink-0"
        >
          <Text class="text-warning text-xs font-semibold">
            {t("pluginUpdateAvailableBadge")}
          </Text>
        </View>
      </If>
      <If when={isHostUpgrade()}>
        <View
          testID={`plugin-host-upgrade-badge-${props.plugin.id}`}
          class="px-1.5 py-0.5 rounded-full bg-secondary border border-border shrink-0"
        >
          <Text class="text-warning text-xs font-semibold">
            {t("pluginHostUpgradeBadge")}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function PluginsHostUpgradeNotice(props: {
  count: () => number;
  onGoToAppUpdate: () => void;
}) {
  return (
    <View
      testID="plugins-host-upgrade-banner"
      class="rounded-2xl border border-border bg-card px-3.5 py-2.5 flex-row items-center justify-between gap-3"
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
        <Text class="text-foreground text-xs flex-1 min-w-0">
          {t("pluginHostUpgradeCatalogNotice", { count: props.count() })}
        </Text>
      </View>
      <ActionButton
        testID="plugins-go-app-update-btn"
        compact
        label={t("pluginGoToAppUpdate")}
        onPress={() => props.onGoToAppUpdate()}
      />
    </View>
  );
}

export function PluginDetailUpdateBanner(props: {
  plugin: () => PluginSnapshot | undefined;
  store: ReturnType<typeof createAppStore>;
  busy: () => boolean;
}) {
  const update = () => props.plugin()?.update;
  const hostApiVersion = () => props.store.appUpdate().current.hostPluginApiVersion;
  const hasCompatibleUpdate = () =>
    props.plugin()?.installed !== false && update()?.status === "update_available";
  const hasHostUpgradeNotice = () =>
    props.plugin()?.installed !== false &&
    Boolean(update()?.hostUpgradeTargetVersion) &&
    Boolean(update()?.requiredHostApiVersion);

  return (
    <If when={hasCompatibleUpdate() || hasHostUpgradeNotice()}>
      <View class="gap-2 shrink-0">
        <If when={hasCompatibleUpdate()}>
          <View
            testID="plugin-detail-update-banner"
            class="rounded-2xl border border-border bg-card p-3.5 flex-row items-center justify-between gap-3"
          >
            <View class="flex-1 min-w-0 gap-1">
              <View class="flex-row items-center gap-2">
                <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
                <Text class="text-foreground text-xs font-bold font-mono">
                  {t("appVersionTransition", {
                    current: update()?.currentVersion ?? "",
                    latest: update()?.latestVersion ?? "",
                  })}
                </Text>
              </View>
              <If when={Boolean(update()?.releaseNotes)}>
                <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 3 }}>
                  {update()?.releaseNotes ?? ""}
                </Text>
              </If>
            </View>
            <ActionButton
              testID="plugin-detail-update-btn"
              compact
              kind="primary"
              disabled={props.busy() || props.store.pluginsUpdatingAll()}
              label={
                props.busy()
                  ? t("pluginUpdatingAction")
                  : t("pluginUpdateToVersion", { version: update()?.latestVersion ?? "" })
              }
              onPress={() => {
                const id = props.plugin()?.id;
                if (id) void props.store.updatePlugin(id);
              }}
            />
          </View>
        </If>

        <If when={hasHostUpgradeNotice()}>
          <View
            testID="plugin-detail-host-upgrade-banner"
            class="rounded-2xl border border-border bg-card p-3.5 flex-row items-center justify-between gap-3"
          >
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-xs font-semibold">
                {t("pluginHostUpgradeDetailTitle", {
                  version: update()?.hostUpgradeTargetVersion ?? "",
                })}
              </Text>
              <Text class="text-foreground text-xs">
                {t("pluginHostUpgradeFriendly")}
              </Text>
              <Text class="text-muted-foreground text-xs font-mono">
                {t("pluginHostUpgradeDetailDesc", {
                  required: update()?.requiredHostApiVersion ?? 0,
                  current: hostApiVersion(),
                })}
              </Text>
            </View>
            <ActionButton
              testID="plugin-detail-go-app-update-btn"
              compact
              label={t("pluginGoToAppUpdate")}
              onPress={() => props.store.openAppUpdateFromPlugins()}
            />
          </View>
        </If>
      </View>
    </If>
  );
}

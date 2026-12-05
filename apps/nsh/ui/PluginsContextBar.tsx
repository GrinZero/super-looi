import { Canvas, Image, safeAreaInsets, Text, token, View, windowSize } from "nsh";
import { AlertDialog, Button, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { PluginSnapshot } from "../generated/looi-runtime";
import { t } from "../i18n";
import type { PluginDependencyStatus } from "../runtime/plugins/shared-types";
import type { createAppStore } from "../store";
import { formatAffectedTiersText } from "../store-models";
import { ActionButton, ToggleSwitch } from "./Controls";
import { normalizePluginIconName, PluginVectorIcon } from "./plugins/PluginVectorIcon";
import { getPluginUiModule } from "./plugins/registry";

export function localizedPluginName(
  item: PluginSnapshot | undefined,
  locale: "zh-CN" | "en-US",
): string {
  if (!item) return "";
  return item.manifest?.name?.[locale] ?? item.name;
}

export function localizedPluginSummary(
  item: PluginSnapshot | undefined,
  locale: "zh-CN" | "en-US",
): string {
  if (!item) return "";
  return item.manifest?.summary?.[locale] ?? item.description;
}

export function PluginLogo(props: { plugin?: PluginSnapshot; size: number }) {
  const logo = () =>
    getPluginUiModule(props.plugin?.id ?? "")?.logo ??
    props.plugin?.manifest?.iconDataUrl;
  return (
    <If
      when={Boolean(logo())}
      else={
        <View
          class="rounded-lg bg-primary items-center justify-center shrink-0"
          style={{ width: props.size, height: props.size }}
        >
          <PluginVectorIcon
            name={normalizePluginIconName(props.plugin?.manifest?.icon)}
            tone="primaryFg"
            size={Math.round(props.size / 2)}
          />
        </View>
      }
    >
      <View
        class="rounded-lg overflow-hidden shrink-0"
        style={{ width: props.size, height: props.size }}
      >
        <Image
          src={logo()!}
          style={{ width: props.size, height: props.size }}
        />
      </View>
    </If>
  );
}

function dependencyHintText(
  dep: PluginDependencyStatus,
  locale: "zh-CN" | "en-US",
): string {
  if (dep.satisfied) return t("pluginDependencyReady");
  if (dep.reason?.startsWith("version_mismatch")) {
    return t("pluginDependencyVersionMismatch");
  }
  if (dep.optional) return t("pluginDependencyOptional");
  if (dep.reason === "provider_inactive" && dep.providerName) {
    return `${t("pluginDependencyProviderInactive")}${dep.providerName[locale]}`;
  }
  return t("pluginDependencyMissingProvider");
}

function compactDependencyStatus(
  dep: PluginDependencyStatus,
  locale: "zh-CN" | "en-US",
): string {
  if (dep.satisfied) return t("pluginDependencyReady");
  if (dep.reason?.startsWith("version_mismatch")) {
    return t("pluginDependencyVersionMismatch");
  }
  if (dep.optional) return t("pluginDependencyOptional");
  return locale === "en-US" ? "Enable required" : "待启用";
}

export function PluginDependencyChips(props: {
  dependencies: PluginDependencyStatus[];
  locale: "zh-CN" | "en-US";
  onInspectPlugin: (id: string) => void;
  compact?: boolean;
}) {
  return (
    <Each of={props.dependencies} key={(dep) => dep.service}>
      {(dep) => {
        const providerTitle = () => dep().providerName?.[props.locale] ?? dep().service;
        const prefixText = () =>
          dep().optional ? t("pluginDependencyOptionalPrefix") : t("pluginDependencyRequiredPrefix");
        const statusText = () => compactDependencyStatus(dep(), props.locale);
        return (
          <Button
            disabled={!dep().providerPluginId}
            accessibilityLabel={`${prefixText()}${providerTitle()} · ${dependencyHintText(dep(), props.locale)}`}
            hitSlop={4}
            onPress={() => {
              const targetId = dep().providerPluginId;
              if (targetId) props.onInspectPlugin(targetId);
            }}
            class={
              props.compact
                ? "max-w-72 min-h-11 px-2 rounded-full bg-muted border border-border flex-row items-center gap-1 shrink hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-100"
                : "min-h-11 px-3 rounded-full bg-muted border border-border flex-row items-center gap-1.5 hover:bg-accent transition-colors duration-150 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-100"
            }
          >
            <View
              class={
                dep().satisfied
                  ? "w-2 h-2 rounded-full bg-verified shrink-0"
                  : dep().optional
                    ? "w-2 h-2 rounded-full bg-muted-foreground shrink-0"
                    : "w-2 h-2 rounded-full bg-warning shrink-0"
              }
            />
            <View class="flex-row items-center shrink min-w-0">
              <Text class="text-muted-foreground text-xs shrink-0">
                {prefixText()}
              </Text>
              <Text
                class="text-foreground text-xs font-medium shrink min-w-0"
                style={{ numberOfLines: 1 }}
              >
                {providerTitle()}
              </Text>
            </View>
            <Text class="text-muted-foreground text-xs shrink-0">
              · {statusText()}
            </Text>
          </Button>
        );
      }}
    </Each>
  );
}

function MoreDotsIcon() {
  return (
    <Canvas
      style={{ width: 18, height: 18, pointerEvents: "none" }}
      draw={(cx, size) => {
        const w = size.width || 18;
        const h = size.height || 18;
        cx.clearRect(0, 0, w, h);
        cx.fillStyle = token("foreground");
        for (const x of [w * 0.25, w * 0.5, w * 0.75]) {
          cx.beginPath();
          cx.arc(x, h * 0.5, 1.5, 0, Math.PI * 2);
          cx.fill();
        }
      }}
    />
  );
}

/** Top context bar for the Plugins space: catalog header and detail breadcrumb + package menu + enable switch. */
export function PluginsContextBar(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;
  const inspectedId = () => props.store.inspectedPluginId();
  const plugin = () =>
    props.store.plugins().find((item) => item.id === inspectedId());
  const busy = () =>
    Boolean(inspectedId()) && props.store.pluginBusy() === inspectedId();
  const hasInstallOrRuntimeError = () => {
    const id = inspectedId();
    const snap = plugin();
    if (!id || !snap) return false;
    return (
      snap.lifecycle === "failed" ||
      Boolean(snap.lastError) ||
      Boolean(props.store.pluginViewContext(id).uiError())
    );
  };
  const locale = () => props.store.effectiveLocale();
  const confirmIfAffectsTiers = async (id: string, isUninstall: boolean): Promise<boolean> => {
    const affected = props.store.affectedTiersForPlugin?.(id) ?? [];
    if (!affected.length) return true;
    const result = await AlertDialog.show({
      title: t("pluginTierImpactTitle"),
      description: t("pluginTierImpactBody", {
        plugin: localizedPluginName(plugin(), locale()) || id,
        tiers: formatAffectedTiersText(affected),
      }),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        {
          id: "confirm",
          label: isUninstall ? t("pluginTierImpactUninstallConfirm") : t("pluginTierImpactConfirm"),
          role: "destructive",
        },
      ],
    });
    return result.action === "confirm";
  };

  return (
      <If
        when={Boolean(inspectedId())}
        else={
          <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-2.5">
            <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
              <Text
                role="header"
                class="text-foreground text-base font-bold shrink-0"
                style={{ numberOfLines: 1 }}
              >
                {t("plugins")}
              </Text>
              <Text
                class="text-muted-foreground text-xs flex-1 min-w-0"
                style={{ numberOfLines: 1 }}
              >
                {t("pluginsDescription")}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={props.store.availablePluginUpdateCount() > 0}>
                <ActionButton
                  testID="plugins-update-all-btn"
                  compact
                  kind="primary"
                  disabled={props.store.pluginsUpdatingAll()}
                  label={
                    props.store.pluginsUpdatingAll()
                      ? t("pluginUpdatingAll")
                      : t("pluginUpdateAll", {
                          count: props.store.availablePluginUpdateCount(),
                        })
                  }
                  onPress={() => void props.store.updateAllPlugins()}
                />
              </If>
              <ActionButton
                testID="plugins-check-updates-btn"
                compact
                disabled={props.store.pluginsCheckingUpdates() || props.store.pluginsUpdatingAll()}
                label={
                  props.store.pluginsCheckingUpdates()
                    ? t("pluginCheckingUpdates")
                    : t("pluginCheckUpdates")
                }
                onPress={() => void props.store.checkPluginUpdates()}
              />
            </View>
          </View>
        }
      >
      <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-1.5">
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <Button
            testID="plugin-back-to-list"
            accessibilityLabel={t("pluginBackToList")}
            onPress={() => props.store.setInspectedPluginId(null)}
            class="min-h-11 px-1.5 -ml-1.5 rounded-xl flex-row items-center gap-1 shrink-0 hover:bg-muted active:bg-muted transition-colors duration-150 focus:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
          >
            <PluginVectorIcon name="chevron_left" tone="muted" size={16} />
            <Text class="text-muted-foreground text-sm font-medium">
              {t("pluginBackToList")}
            </Text>
          </Button>
          <View class="w-px h-4 bg-border shrink-0" />
          <PluginLogo plugin={plugin()} size={28} />
          <Text
            class="text-foreground text-base font-bold shrink min-w-0"
            style={{ numberOfLines: 1 }}
          >
            {localizedPluginName(plugin(), locale())}
          </Text>
          <If when={wide() && Boolean(plugin()?.version)}>
            <Text class="text-muted-foreground text-xs font-mono shrink-0">
              v{plugin()?.version}
            </Text>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={wide() && (plugin()?.dependencies?.length ?? 0) > 0}>
            <PluginDependencyChips
              dependencies={plugin()?.dependencies ?? []}
              locale={locale()}
              onInspectPlugin={(targetId) => props.store.setInspectedPluginId(targetId)}
              compact
            />
          </If>

          <If
            when={Boolean(plugin()?.manifest?.builtinCore)}
            else={
              <View class="flex-row items-center gap-1.5 shrink-0">
                  <If
                    when={plugin()?.installed !== false}
                    else={
                      <ActionButton
                        testID="plugin-install-retry"
                        compact={true}
                        kind="primary"
                        label={hasInstallOrRuntimeError() ? t("pluginRetryInstall") : t("pluginInstallPackage")}
                        disabled={busy()}
                        onPress={() =>
                          void props.store.changePluginPackage(inspectedId()!, "install")
                        }
                      />
                    }
                  >
                  <If when={plugin()?.lifecycle === "failed"}>
                    <ActionButton
                      testID="plugin-failed-retry"
                      compact={true}
                      kind="primary"
                      label={!getPluginUiModule(inspectedId()!) ? t("pluginRetryInstall") : t("pluginRetryStart")}
                      disabled={busy()}
                      onPress={() => {
                        const id = inspectedId()!;
                        if (!getPluginUiModule(id)) {
                          void props.store.changePluginPackage(id, "install");
                        } else {
                          void props.store.setPluginEnabled(id, true);
                        }
                      }}
                    />
                  </If>
                  <Text class="text-foreground text-xs font-medium">
                    {t("pluginEnabled")}
                  </Text>
                  <ToggleSwitch
                    testID="plugin-enabled"
                    accessibilityLabel={t("pluginEnabled")}
                    checked={plugin()?.enabled ?? false}
                    disabled={busy() || (plugin()?.lifecycle === "failed" && !plugin()?.enabled)}
                    hitSlop={10}
                    onChange={(checked) => {
                      const id = inspectedId();
                      if (!id) return;
                      if (checked) {
                        void props.store.setPluginEnabled(id, true);
                        return;
                      }
                      void (async () => {
                        if (await confirmIfAffectsTiers(id, false)) {
                          void props.store.setPluginEnabled(id, false);
                        }
                      })();
                    }}
                  />
                  <Menu
                    offset={6}
                    backdropClass="bg-backdrop"
                    popupClass="min-w-44 rounded-xl border border-border bg-popover p-1 shadow-lg"
                    popupStyle={
                      wide()
                        ? undefined
                        : {
                            paddingLeft: insets().left + 6,
                            paddingRight: insets().right + 6,
                            paddingBottom: insets().bottom + 6,
                          }
                    }
                    trigger={
                      <View
                        testID="plugin-package-menu"
                        accessibilityLabel={locale() === "en-US" ? "Plugin package actions" : "插件包操作"}
                        class="w-11 h-11 rounded-xl border border-border bg-muted items-center justify-center hover:bg-accent active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <MoreDotsIcon />
                      </View>
                    }
                  >
                    <MenuItem
                      disabled={busy()}
                      class="min-h-11 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
                      onSelect={() =>
                        void props.store.updatePlugin(inspectedId()!)
                      }
                    >
                      <Text class="text-foreground text-sm font-medium">
                        {t("pluginUpdatePackage")}
                      </Text>
                    </MenuItem>
                    <MenuSeparator class="my-1 h-px bg-border" />
                    <MenuItem
                      disabled={busy()}
                      class="min-h-11 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
                      onSelect={() => {
                        const id = inspectedId();
                        if (!id) return;
                        void (async () => {
                          if (await confirmIfAffectsTiers(id, true)) {
                            void props.store.changePluginPackage(id, "uninstall");
                          }
                        })();
                      }}
                    >
                      <Text class="text-destructive text-sm font-semibold">
                        {t("pluginRemovePackage")}
                      </Text>
                    </MenuItem>
                  </Menu>
                </If>
              </View>
            }
          >
            <View
              testID="plugin-builtin-core-badge"
              class="min-h-8 px-3 rounded-full bg-secondary border border-border items-center justify-center shrink-0"
            >
              <Text class="text-secondary-foreground text-xs font-semibold">
                {t("pluginBuiltinCoreBadge")}
              </Text>
            </View>
          </If>
        </View>
      </View>
    </If>
  );
}

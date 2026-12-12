import { computed, effect, ErrorBoundary, safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Input } from "nsh/base";
import type { PluginSnapshot } from "../generated/looi-runtime";
import { t } from "../i18n";
import { PLUGIN_CATEGORIES, type PluginCategory } from "../runtime/plugins/shared-types";
import type { createAppStore } from "../store";
import { ActionButton, LoadingIndicator } from "./Controls";
import {
  PluginCardUpdateMeta,
  PluginDetailUpdateBanner,
  PluginsHostUpgradeNotice,
} from "./PluginUpdateBanner";
import {
  localizedPluginName,
  localizedPluginSummary,
  PluginDependencyChips,
  PluginLogo,
  PluginsContextBar,
} from "./PluginsContextBar";
import { PluginVectorIcon } from "./plugins/PluginVectorIcon";
import { getPluginUiModule, pluginUiRevision } from "./plugins/registry";

export { PluginsContextBar };

function categoryLabel(cat: PluginCategory): string {
  switch (cat) {
    case "productivity":
      return t("pluginCategoryProductivity");
    case "connectors":
      return t("pluginCategoryConnectors");
    case "vision_motion":
      return t("pluginCategoryVisionMotion");
    case "games_social":
      return t("pluginCategoryGamesSocial");
    case "persona_expression":
      return t("pluginCategoryPersonaExpression");
    case "smart_space":
      return t("pluginCategorySmartSpace");
    case "utilities":
      return t("pluginCategoryUtilities");
    case "model_providers":
      return t("pluginCategoryModelProviders");
  }
}

function cardStatusDotClass(item: PluginSnapshot | undefined): string {
  if (item?.lifecycle === "failed") return "w-2 h-2 rounded-full bg-destructive";
  if (!item?.enabled) return "w-2 h-2 rounded-full bg-subtle-text";
  if (item.lifecycle === "waiting_dependency") return "w-2 h-2 rounded-full bg-warning";
  if (item.auth) {
    if (item.auth.state === "signed_in") return "w-2 h-2 rounded-full bg-verified";
    if (item.auth.state === "authorizing") return "w-2 h-2 rounded-full bg-warning";
    if (item.auth.state === "unavailable") return "w-2 h-2 rounded-full bg-destructive";
    return "w-2 h-2 rounded-full bg-subtle-text";
  }
  return "w-2 h-2 rounded-full bg-verified";
}

function cardStatusText(item: PluginSnapshot | undefined): string {
  if (item?.lifecycle === "failed") return t("pluginFailedState");
  if (item?.installed === false) return t("pluginNotInstalled");
  if (!item?.enabled) return t("pluginDisabled");
  if (item.lifecycle === "waiting_dependency") return t("pluginWaitingDependency");
  if (item.auth) {
    if (item.auth.state === "authorizing") return t("pluginAuthorizing");
    if (item.auth.state === "signed_in") return t("pluginConnected");
    if (item.auth.state === "unavailable") return t("pluginAccountUnavailable");
    return t("pluginSignedOut");
  }
  return t("pluginActive");
}

function PluginDetailPane(props: {
  pluginId: string;
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;
  const rightPadding = () => props.rightInset?.() ?? 0;
  const locale = () => props.store.effectiveLocale();
  const plugin = () => props.store.plugins().find((item) => item.id === props.pluginId);
  const customSettingsView = computed(() => getPluginUiModule(props.pluginId)?.SettingsView);
  const viewCtx = props.store.pluginViewContext(props.pluginId);
  const formattedDiagnosticError = () => {
    const uiErr = viewCtx.uiError();
    if (uiErr) return uiErr;
    const lastErr = plugin()?.lastError;
    if (!lastErr) return "";
    const codePart = lastErr.code !== undefined ? ` code=${String(lastErr.code)}` : "";
    return `[stage=${lastErr.stage}${codePart}] ${lastErr.reason}`;
  };
  const showHostStageCrashBanner = () => {
    const text = formattedDiagnosticError();
    return Boolean(text && customSettingsView() && text.includes(":ui.Stage"));
  };

  return (
    <If when={Boolean(plugin())}>
      <View
        class="flex-1 min-h-0 gap-2.5"
        style={
          wide()
            ? {
                paddingLeft: 14,
                paddingTop: 10,
                paddingRight: rightPadding() + 14,
                paddingBottom: Math.max(10, insets().bottom),
              }
            : undefined
        }
      >
        <If when={!wide() && (plugin()?.dependencies?.length ?? 0) > 0}>
          <View class="flex-row flex-wrap gap-2 shrink-0">
            <PluginDependencyChips
              dependencies={plugin()?.dependencies ?? []}
              locale={locale()}
              onInspectPlugin={(targetId) => props.store.setInspectedPluginId(targetId)}
            />
          </View>
        </If>

        <Each
          of={(props.store.permissionPrompts?.() ?? []).filter((item) => item.pluginId === props.pluginId && item.dismissed)}
          key={(item) => item.key}
        >
          {(item) => (
            <ActionButton
              compact
              label={item().title[locale()]}
              onPress={() => props.store.setPermissionDismissed?.(item().pluginId, item().key, false)}
            />
          )}
        </Each>
        <If when={showHostStageCrashBanner()}>
          <View
            testID="plugin-stage-crash-banner"
            class="rounded-xl border border-destructive bg-card px-3.5 py-2 flex-row items-center gap-2"
          >
            <PluginVectorIcon name="alert" tone="destructive" size={16} />
            <Text class="flex-1 text-destructive text-xs font-mono">{formattedDiagnosticError()}</Text>
          </View>
        </If>

        <PluginDetailUpdateBanner
          plugin={plugin}
          store={props.store}
          busy={() => props.store.pluginBusy() === props.pluginId}
        />

        <ErrorBoundary
          fallback={(error, reset) => (
            <View
              testID="plugin-view-error-boundary"
              class="flex-1 min-h-0 rounded-2xl border border-destructive bg-card p-5 items-center justify-center gap-3"
            >
              <PluginVectorIcon name="alert" tone="destructive" size={24} />
              <Text class="text-foreground text-sm font-bold">{t("pluginViewCrashedTitle")}</Text>
              <Text class="text-destructive text-xs font-mono">
                {error instanceof Error ? error.message : String(error)}
              </Text>
              <ActionButton testID="plugin-view-retry" compact label={t("pluginViewRetry")} onPress={reset} />
            </View>
          )}
        >
          <If
            when={Boolean(customSettingsView())}
            else={
              <View class="flex-1 min-h-0 rounded-2xl border border-border bg-card p-5 items-center justify-center gap-3">
                <If when={Boolean(localizedPluginSummary(plugin(), locale()))}>
                  <Text class="text-foreground text-sm font-medium text-center">
                    {localizedPluginSummary(plugin(), locale())}
                  </Text>
                </If>
                <If when={Boolean(formattedDiagnosticError())}>
                  <Scroll class="w-full max-h-28 rounded-xl bg-muted border border-destructive px-3 py-2">
                    <Text testID="plugin-error" class="text-destructive text-xs font-mono">
                      {formattedDiagnosticError()}
                    </Text>
                  </Scroll>
                </If>
                <If
                  when={
                    !plugin()?.manifest?.builtinCore &&
                    (Boolean(formattedDiagnosticError()) || plugin()?.lifecycle === "failed" || plugin()?.installed === false)
                  }
                  else={
                    <Text class="text-muted-foreground text-xs text-center">{t("pluginNoCustomSettings")}</Text>
                  }
                >
                  <If when={Boolean(formattedDiagnosticError()) || plugin()?.lifecycle === "failed"}>
                    <Text class="text-muted-foreground text-xs text-center">
                      {t("pluginInstallFailedHint")}
                    </Text>
                  </If>
                  <ActionButton
                    testID="plugin-detail-install-or-retry"
                    compact
                    kind="primary"
                    disabled={props.store.pluginBusy() === props.pluginId}
                    label={
                      Boolean(formattedDiagnosticError()) || plugin()?.lifecycle === "failed"
                        ? plugin()?.installed === false
                          ? t("pluginRetryInstall")
                          : t("pluginRetryStart")
                        : t("pluginInstallPackage")
                    }
                    onPress={() => {
                      if (plugin()?.installed === false || (plugin()?.lifecycle === "failed" && !customSettingsView())) {
                        void props.store.changePluginPackage(props.pluginId, "install");
                      } else {
                        void props.store.setPluginEnabled(props.pluginId, true);
                      }
                    }}
                  />
                </If>
              </View>
            }
          >
            {() => {
              const CustomSettings = customSettingsView()!;
              return <CustomSettings ctx={viewCtx} />;
            }}
          </If>
        </ErrorBoundary>
      </View>
    </If>
  );
}

/** Plugin catalog directory, category filtering, dependency indicators, and isolated custom SettingsView host. */
export function PluginsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
}) {
  const insets = safeAreaInsets();
  const rightPadding = () => props.rightInset?.() ?? 0;
  const searchQuery = signal("");
  const selectedCategory = signal<"all" | PluginCategory>("all");

  effect(() => {
    if (props.store.activeSpace?.() === "plugins") {
      const requested = props.store.consumeRequestedPluginCategory?.();
      if (requested) selectedCategory.set(requested);
    }
  });

  const wide = () => windowSize().width >= 600;
  const locale = () => props.store.effectiveLocale();

  const filteredPlugins = computed(() => {
    const q = searchQuery().trim().toLowerCase();
    const cat = selectedCategory();
    const loc = locale();
    return props.store.plugins().filter((item) => {
      if (cat !== "all" && item.category !== cat) return false;
      if (!q) return true;
      const provided = (item.manifest?.provides ?? []).map((svc) => svc.id).join(" ");
      const haystack = [
        item.id,
        localizedPluginName(item, loc),
        localizedPluginSummary(item, loc),
        item.manifest?.name?.["zh-CN"] ?? "",
        item.manifest?.name?.["en-US"] ?? "",
        item.manifest?.summary?.["zh-CN"] ?? "",
        item.manifest?.summary?.["en-US"] ?? "",
        provided,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  });

  const inspectedIds = () => {
    const id = props.store.inspectedPluginId();
    return id ? [{ id, revision: pluginUiRevision(id) }] : [];
  };

  return (
    <>
      {/* Keep the catalog mounted so its scroll positions survive opening details. */}
      <View
        class="flex-1 flex-col min-h-0 gap-2.5 bg-background"
        style={{ display: props.store.inspectedPluginId() ? "none" : "flex" }}
      >
        {/* Search bar + Recessed category filter bar (clipped cleanly inside right safe area) */}
        <View
          class="flex-row items-center gap-2.5 shrink-0 pt-2.5"
          style={{ paddingLeft: 14, paddingRight: rightPadding() + 14 }}
        >
          <View class="w-44 shrink-0 min-h-11 rounded-xl border border-input bg-card px-2.5 flex-row items-center gap-1.5">
            <PluginVectorIcon name="search" tone="muted" size={16} />
            <Input
              testID="plugin-search"
              accessibilityLabel={t("pluginSearchPlaceholder")}
              value={searchQuery()}
              onChange={(e) => searchQuery.set(e.value)}
              placeholder={t("pluginSearchPlaceholder")}
              autoCorrect={false}
              autoCapitalize="none"
              maxLength={256}
              class="flex-1 min-w-0 min-h-11 text-foreground text-sm"
            />
            <If when={Boolean(searchQuery().trim())}>
              <Button
                testID="plugin-search-clear"
                hitSlop={6}
                onPress={() => searchQuery.set("")}
                class="h-8 px-2.5 rounded-lg bg-muted items-center justify-center shrink-0 hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Text class="text-muted-foreground text-xs font-medium">{t("pluginClearSearch")}</Text>
              </Button>
            </If>
          </View>

          <View class="flex-1 min-w-0 rounded-xl border border-border bg-muted overflow-hidden">
            <Scroll
              horizontal={true}
              scrollbar={false}
              class="w-full"
              contentClass="p-1 flex-row items-center gap-0.5"
            >
              <Button
                testID="plugin-category-all"
                selected={selectedCategory() === "all"}
                hitSlop={4}
                onPress={() => selectedCategory.set("all")}
                class={
                  selectedCategory() === "all"
                    ? "min-h-9 px-2 rounded-lg border border-border bg-card items-center justify-center transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    : "min-h-9 px-2 rounded-lg border border-transparent items-center justify-center hover:bg-accent transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <Text
                  class={
                    selectedCategory() === "all"
                      ? "text-foreground text-xs font-semibold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                  style={{ numberOfLines: 1 }}
                >
                  {t("pluginCategoryAll")}
                </Text>
              </Button>

              <Each of={PLUGIN_CATEGORIES} key={(cat) => cat}>
                {(cat) => (
                  <Button
                    testID={`plugin-category-${cat()}`}
                    selected={selectedCategory() === cat()}
                    hitSlop={4}
                    onPress={() => selectedCategory.set(cat())}
                    class={
                      selectedCategory() === cat()
                        ? "min-h-9 px-2 rounded-lg border border-border bg-card items-center justify-center transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                        : "min-h-9 px-2 rounded-lg border border-transparent items-center justify-center hover:bg-accent transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    }
                  >
                    <Text
                      class={
                        selectedCategory() === cat()
                          ? "text-foreground text-xs font-semibold"
                          : "text-muted-foreground text-xs font-medium"
                      }
                      style={{ numberOfLines: 1 }}
                    >
                      {categoryLabel(cat())}
                    </Text>
                  </Button>
                )}
              </Each>
            </Scroll>
          </View>
        </View>

        {/* Plugin cards grid */}
        <Scroll
          class="flex-1 min-h-0"
          contentClass="gap-3"
          contentStyle={
            wide()
              ? {
                  paddingLeft: 14,
                  paddingRight: rightPadding() + 14,
                  paddingBottom: Math.max(12, insets().bottom),
                }
              : { paddingBottom: 8 }
          }
        >
          <If when={props.store.hostUpgradeRequiredPluginCount() > 0}>
            <PluginsHostUpgradeNotice
              count={() => props.store.hostUpgradeRequiredPluginCount()}
              onGoToAppUpdate={() => props.store.openAppUpdateFromPlugins()}
            />
          </If>
          <If
            when={filteredPlugins().length > 0}
            else={
              <View class="rounded-2xl border border-border bg-card p-6 items-center justify-center gap-2.5">
                <If
                  when={!props.store.ready() && props.store.plugins().length === 0}
                  else={
                    <>
                      <Text class="text-muted-foreground text-sm">{t("pluginNoMatch")}</Text>
                      <If when={Boolean(searchQuery().trim()) || selectedCategory() !== "all"}>
                        <ActionButton
                          testID="plugin-clear-filters-btn"
                          compact={true}
                          label={t("pluginClearFiltersBtn")}
                          onPress={() => {
                            searchQuery.set("");
                            selectedCategory.set("all");
                          }}
                        />
                      </If>
                    </>
                  }
                >
                  <LoadingIndicator inline={true} label={t("pluginLoadingCatalog")} />
                </If>
              </View>
            }
          >
            <View
              testID="plugin-catalog-grid"
              class={
                windowSize().width >= 960
                  ? "grid grid-cols-3 gap-3 items-stretch"
                  : wide()
                    ? "grid grid-cols-2 gap-3 items-stretch"
                    : "flex-col gap-3"
              }
            >
              <Each of={filteredPlugins()} key={(item) => item.id}>
                {(item) => (
                  <Button
                    testID={`plugin-${item().id}`}
                    accessibilityLabel={`${localizedPluginName(item(), locale())} · ${cardStatusText(item())}`}
                    onPress={() => props.store.setInspectedPluginId(item().id)}
                    class="min-w-0 rounded-2xl border border-border bg-card p-3.5 gap-2 items-stretch justify-between hover:bg-muted active:scale-[0.98] motion-reduce:active:scale-100 active:bg-accent transition duration-150 motion-reduce:transition-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                  >
                    <View class="gap-1.5 min-w-0">
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                          <PluginLogo plugin={item()} size={36} />
                          <View class="flex-1 min-w-0 gap-0.5">
                            <Text class="text-foreground text-sm font-bold" style={{ numberOfLines: 1 }}>
                              {localizedPluginName(item(), locale())}
                            </Text>
                            <PluginCardUpdateMeta plugin={item()} />
                          </View>
                        </View>
                        <View class="shrink-0">
                          <PluginVectorIcon name="chevron_right" tone="muted" size={15} />
                        </View>
                      </View>

                      <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                        {localizedPluginSummary(item(), locale())}
                      </Text>
                    </View>

                    <View class="flex-row items-center justify-between gap-2 pt-0.5">
                      <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                        <View class={cardStatusDotClass(item())} />
                        <Text class="flex-1 min-w-0 text-muted-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                          {cardStatusText(item())}
                        </Text>
                      </View>
                      <Text class="text-muted-foreground text-xs shrink-0" style={{ numberOfLines: 1 }}>
                        {categoryLabel(item().category)}
                      </Text>
                    </View>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
      <Each of={inspectedIds()} key={(item) => item.id + "/" + item.revision}>
        {(item) => <PluginDetailPane pluginId={item().id} store={props.store} rightInset={props.rightInset} />}
      </Each>
    </>
  );
}

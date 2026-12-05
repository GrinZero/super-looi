import { effect, signal, Text, View, windowSize } from "nsh";
import type { LlmBrandId } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton } from "./Controls";
import { ModelSegmentedTabs, ModelSourceItem, ModelSourceRail } from "./ModelPrimitives";
import { ModelProviderConnectionPanel } from "./ModelProviderConnectionPanel";
import { ModelTiersPanel } from "./ModelTiersPanel";

type ModelsSubTab = "tiers" | "providers";

/**
 * Unified text-LLM workspace:
 * - Role Slots (`tiers`): configure Main / Subagent / Small model bindings & explicit fallback policies;
 * - Connections (`providers`): configure credentials and models for installed provider plugins + custom endpoint.
 */
export function ModelsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
  showOpenAiGuide?: () => boolean;
  onOpenOpenAiGuide?: () => void;
}) {
  const wide = () => windowSize().width >= 600;
  const rightPadding = () => props.rightInset?.() ?? 0;

  const subTab = signal<ModelsSubTab>("tiers");
  const initialBrands = props.store.llm().brands;
  const selectedBrandId = signal<LlmBrandId>(
    props.store.llm().active?.brandId ?? initialBrands[0]?.brandId ?? "custom",
  );

  let lastSyncedActiveBrand: LlmBrandId | null = null;
  effect(() => {
    const brands = props.store.llm().brands;
    const activeBrand = props.store.llm().active?.brandId ?? null;
    if (activeBrand && activeBrand !== lastSyncedActiveBrand && brands.some((b) => b.brandId === activeBrand)) {
      lastSyncedActiveBrand = activeBrand;
      selectedBrandId.set(activeBrand);
    }
    if (!brands.some((b) => b.brandId === selectedBrandId())) {
      selectedBrandId.set(brands[0]?.brandId ?? "custom");
    }
  });

  const brandId = (): LlmBrandId => selectedBrandId();
  const brand = () => props.store.llm().brands.find((item) => item.brandId === brandId());
  const installedVendorCount = () =>
    props.store.llm().brands.filter((b) => b.brandId !== "custom").length;

  const renderSourceRail = () => (
    <ModelSourceRail accessibilityLabel={t("modelService")}>
      <Each of={props.store.llm().brands} key={(b) => b.brandId}>
        {(b) => {
          const hasCreds = () => b().configured || b().channels.some((c) => c.hasApiKey || c.hasOAuth);
          return (
            <ModelSourceItem
              testID={`brand-${b().brandId}`}
              label={b().label}
              selected={selectedBrandId() === b().brandId}
              configured={hasCreds()}
              active={props.store.llm().active?.brandId === b().brandId}
              onPress={() => selectedBrandId.set(b().brandId)}
            />
          );
        }}
      </Each>
      <View class="pt-1.5 border-t border-border mt-1">
        <ActionButton
          label={`+ ${t("installProviderPlugin")}`}
          testID="install-provider-plugin-rail-btn"
          kind="quiet"
          compact={true}
          onPress={() => props.store.openPluginsCategory("model_providers")}
        />
      </View>
    </ModelSourceRail>
  );

  return (
    <View class="flex-1 min-h-0 min-w-0 bg-card">
      <View
        class="flex-row items-center justify-between gap-2 px-3.5 py-2 bg-background shrink-0"
        style={{ paddingRight: rightPadding() + 14 }}
      >
        <ModelSegmentedTabs<ModelsSubTab>
          accessibilityLabel={t("textModels")}
          value={subTab()}
          items={[
            { value: "tiers", testID: "models-subtab-tiers", label: t("modelSubTabTiers") },
            { value: "providers", testID: "models-subtab-providers", label: t("modelSubTabProviders") },
          ]}
          onChange={(tab) => subTab.set(tab)}
        />
        <View class="flex-row items-center gap-2 shrink-0">
          <If when={wide()}>
            <Text class="text-muted-foreground text-xs" style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}>
              {t("installedProvidersCount", { count: installedVendorCount() })}
            </Text>
          </If>
          <If when={subTab() === "tiers"}>
            <ActionButton
              label={t("installProviderPlugin")}
              testID="install-provider-plugin-header-btn"
              kind="quiet"
              compact={true}
              onPress={() => props.store.openPluginsCategory("model_providers")}
            />
          </If>
        </View>
      </View>

      <If
        when={subTab() === "tiers"}
        else={
          <View class={wide() ? "flex-1 flex-row min-h-0 min-w-0" : "flex-1 min-h-0 min-w-0 bg-background"}>
            {renderSourceRail()}
            <View class="flex-1 min-w-0 min-h-0">
              <ModelProviderConnectionPanel
                store={props.store}
                brandId={brandId}
                brand={brand}
                rightInset={props.rightInset}
                showOpenAiGuide={props.showOpenAiGuide}
                onOpenOpenAiGuide={props.onOpenOpenAiGuide}
              />
            </View>
          </View>
        }
      >
        <ModelTiersPanel
          store={props.store}
          rightInset={props.rightInset}
          onOpenConnections={() => subTab.set("providers")}
        />
      </If>
    </View>
  );
}

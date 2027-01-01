import { effect, safeAreaInsets, Scroll, signal, View } from "nsh";
import type { LlmBrandId } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import {
  defaultModelsSubTab,
  preferredDefaultModelBrandId,
  type ModelsSubTab,
} from "../store-models";
import { ActionButton } from "./Controls";
import { ModelSegmentedTabs, ModelSourceItem } from "./ModelPrimitives";
import { ModelProviderConnectionPanel } from "./ModelProviderConnectionPanel";
import { ModelTiersPanel } from "./ModelTiersPanel";
import { RetainedPage } from "./RetainedPage";

/**
 * Unified landscape text-LLM workspace:
 * Single-level left rail (`w-56`) houses the Role Slots / Connections switcher at top,
 * reclaiming full vertical height for the right inspector and eliminating 4-column crowding.
 */
export function ModelsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
  showOpenAiGuide?: () => boolean;
  onOpenOpenAiGuide?: () => void;
}) {
  const insets = safeAreaInsets();
  const subTab = signal<ModelsSubTab>(
    defaultModelsSubTab(props.store.llm(), props.store.ready()),
  );
  let subTabLocked = false;
  let defaultSubTabSynced = props.store.ready();

  const selectedBrandId = signal<LlmBrandId>(
    preferredDefaultModelBrandId(props.store.llm()),
  );
  let brandLocked = false;

  effect(() => {
    if (defaultSubTabSynced || subTabLocked) return;
    if (!props.store.ready()) return;
    defaultSubTabSynced = true;
    subTab.set(defaultModelsSubTab(props.store.llm(), true));
  });

  let lastSyncedActiveBrand: LlmBrandId | null = null;
  effect(() => {
    const llm = props.store.llm();
    const brands = llm.brands;
    const activeBrand = llm.active?.brandId ?? null;
    if (
      activeBrand &&
      activeBrand !== lastSyncedActiveBrand &&
      brands.some((b) => b.brandId === activeBrand)
    ) {
      lastSyncedActiveBrand = activeBrand;
      selectedBrandId.set(activeBrand);
      return;
    }
    if (!activeBrand && !brandLocked) {
      const preferred = preferredDefaultModelBrandId(llm);
      if (selectedBrandId() !== preferred) {
        selectedBrandId.set(preferred);
      }
      return;
    }
    if (!brands.some((b) => b.brandId === selectedBrandId())) {
      selectedBrandId.set(preferredDefaultModelBrandId(llm));
    }
  });

  effect(() => {
    if (typeof props.store.consumeRequestedModelsNavigation !== "function") return;
    if (props.store.activeSpace() !== "models") return;
    const req = props.store.consumeRequestedModelsNavigation();
    if (req.subTab) {
      subTabLocked = true;
      subTab.set(req.subTab);
    }
    if (
      req.brandId &&
      props.store.llm().brands.some((b) => b.brandId === req.brandId)
    ) {
      brandLocked = true;
      selectedBrandId.set(req.brandId as LlmBrandId);
    }
  });

  const openConnectionsFor = (targetBrandId?: string) => {
    if (
      targetBrandId &&
      props.store.llm().brands.some((b) => b.brandId === targetBrandId)
    ) {
      brandLocked = true;
      selectedBrandId.set(targetBrandId as LlmBrandId);
    }
    subTabLocked = true;
    subTab.set("providers");
  };

  const brandId = (): LlmBrandId => selectedBrandId();
  const brand = () => props.store.llm().brands.find((item) => item.brandId === brandId());

  const subTabSwitcher = () => (
    <View class="p-2 border-b border-border shrink-0">
      <ModelSegmentedTabs<ModelsSubTab>
        accessibilityLabel={t("textModels")}
        fullWidth={true}
        value={subTab()}
        items={[
          { value: "tiers", testID: "models-subtab-tiers", label: t("modelSubTabTiers") },
          { value: "providers", testID: "models-subtab-providers", label: t("modelSubTabProviders") },
        ]}
        onChange={(tab) => {
          subTabLocked = true;
          subTab.set(tab);
        }}
      />
    </View>
  );

  return (
    <View class="flex-1 min-h-0 min-w-0 bg-card relative">
      <RetainedPage active={subTab() === "tiers"}>
        <ModelTiersPanel
          store={props.store}
          rightInset={props.rightInset}
          railHeader={subTabSwitcher()}
          onOpenConnections={openConnectionsFor}
        />
      </RetainedPage>
      <RetainedPage active={subTab() === "providers"}>
        <View class="flex-1 flex-row min-h-0 min-w-0">
          <View class="w-48 shrink-0 bg-background border-r border-border min-h-0">
            {subTabSwitcher()}
            <Scroll
              class="flex-1 min-h-0"
              scrollbar={false}
              contentClass="p-2 gap-1"
              contentStyle={{ paddingBottom: Math.max(12, insets().bottom) }}
            >
              <Each of={props.store.llm().brands} key={(b) => b.brandId}>
                {(b) => {
                  const hasCreds = () =>
                    b().configured || b().channels.some((c) => c.hasApiKey || c.hasOAuth);
                  return (
                    <ModelSourceItem
                      testID={`brand-${b().brandId}`}
                      label={b().label}
                      selected={selectedBrandId() === b().brandId}
                      configured={hasCreds()}
                      active={props.store.llm().active?.brandId === b().brandId}
                      onPress={() => {
                        brandLocked = true;
                        selectedBrandId.set(b().brandId);
                      }}
                    />
                  );
                }}
              </Each>
              <View class="pt-2 border-t border-border mt-1">
                <ActionButton
                  label={`+ ${t("installProviderPlugin")}`}
                  testID="install-provider-plugin-rail-btn"
                  kind="quiet"
                  compact={true}
                  onPress={() => props.store.openPluginsCategory("model_providers")}
                />
              </View>
            </Scroll>
          </View>
          <View class="flex-1 min-w-0 min-h-0 bg-card">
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
      </RetainedPage>
    </View>
  );
}

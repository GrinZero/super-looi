import { computed, safeAreaInsets, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import type {
  AgentModelTier,
  ResolvedTierSlot,
  TierFallbackPolicy,
  TierModelBinding,
} from "../generated/looi-runtime.js";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { listSelectableTierModels } from "../store-models";
import { ActionButton, LoadingIndicator, SelectField, ToggleSwitch } from "./Controls";
import { ModelStatusBadge } from "./ModelPrimitives";
import {
  AUTO_RECOMMENDED_SENTINEL,
  autoFallbackLabel,
  bindingKey,
  formatSlotRowSubtitle,
  normalizeAuthType,
  TIER_ORDER,
  tierTag,
  tierTitle,
  unavailableLabelForSlot,
} from "./model-tier-helpers";

/**
 * Landscape three-tier text model assignment view (Main / Subagent / Small),
 * supporting dynamic provider recommendations and default-on cross-tier auto-fallback.
 */
export function ModelTiersPanel(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
  railHeader?: JSX.Element;
  onOpenConnections: (brandId?: string) => void;
}) {
  const insets = safeAreaInsets();
  const rightPadding = () => props.rightInset?.() ?? 0;
  const selectedTier = signal<AgentModelTier>("main");
  const fallbackExpanded = signal<Record<AgentModelTier, boolean>>({
    main: false,
    subagent: false,
    small: false,
  });

  const llm = () => props.store.llm();
  const selectableModels = () => listSelectableTierModels(llm());
  const installedProviderIds = () => {
    const ids = new Set<string>();
    for (const brand of llm().brands) {
      for (const channel of brand.channels) ids.add(channel.providerId);
    }
    return ids;
  };

  const currentTier = () => selectedTier();
  const tierBinding = (tier: AgentModelTier): TierModelBinding | undefined =>
    llm().tiers[tier];
  const resolvedTierSlot = (tier: AgentModelTier): ResolvedTierSlot =>
    llm().resolvedTiers?.[tier] ?? { tier };

  const tierPolicy = (tier: AgentModelTier): TierFallbackPolicy =>
    llm().tiers.fallbackPolicies?.[tier] ?? {
      candidates: [],
      autoFallback: true,
    };

  const activePolicy = () => tierPolicy(currentTier());
  const activeBinding = () => tierBinding(currentTier());
  const activeResolved = () => resolvedTierSlot(currentTier());
  const isBindingUnavailable = (binding?: TierModelBinding, resolved?: ResolvedTierSlot) =>
    Boolean(
      resolved?.explicitUnavailable ||
        (binding && !installedProviderIds().has(binding.providerId)),
    );

  const channelAuthByProvider = () => {
    const map = new Map<string, "api_key" | "oauth">();
    for (const brand of llm().brands) {
      for (const ch of brand.channels) {
        if (ch.hasOAuth) map.set(ch.providerId, "oauth");
        else if (ch.hasApiKey) map.set(ch.providerId, "api_key");
      }
    }
    return map;
  };
  const keyForBinding = (b: Pick<TierModelBinding, "providerId" | "modelId" | "authType">): string =>
    bindingKey(b, channelAuthByProvider().get(b.providerId) ?? "api_key");
  const authLabelForBinding = (b: Pick<TierModelBinding, "providerId" | "authType">): "OAuth" | "API Key" =>
    normalizeAuthType(b.authType, channelAuthByProvider().get(b.providerId) ?? "api_key") === "oauth"
      ? "OAuth"
      : "API Key";
  const slotSubtitle = (
    tier: AgentModelTier,
    explicit?: TierModelBinding,
    resolved?: ResolvedTierSlot,
  ): string => formatSlotRowSubtitle(tier, tierPolicy(tier), explicit, resolved);

  const handleBindTier = (tier: AgentModelTier, valueKey: string) => {
    if (valueKey === AUTO_RECOMMENDED_SENTINEL) {
      void props.store.clearTierModel(tier);
      return;
    }
    const picked = selectableModels().find((item) => item.valueKey === valueKey);
    if (!picked) return;
    void props.store.setTierModel(tier, {
      providerId: picked.providerId,
      modelId: picked.modelId,
      authType: picked.authType,
    });
  };

  const handleToggleAutoFallback = (checked: boolean) => {
    const tier = currentTier();
    const policy = tierPolicy(tier);
    void props.store.setTierFallbackPolicy(tier, {
      candidates: policy.candidates,
      autoFallback: checked,
    });
  };

  const handleAddFallbackCandidate = (valueKey: string) => {
    const picked = selectableModels().find((item) => item.valueKey === valueKey);
    if (!picked) return;
    const tier = currentTier();
    const policy = tierPolicy(tier);
    const next: TierModelBinding = {
      providerId: picked.providerId,
      modelId: picked.modelId,
      authType: picked.authType,
    };
    if (policy.candidates.some((c) => keyForBinding(c) === keyForBinding(next))) return;
    void props.store.setTierFallbackPolicy(tier, {
      ...policy,
      candidates: [...policy.candidates, next],
    });
  };

  const handleRemoveFallbackCandidate = (index: number) => {
    props.store.removeTierFallbackWithUndo(currentTier(), index);
  };

  const renderTierSelectorRow = (tier: AgentModelTier) => {
    const selected = () => currentTier() === tier;
    const binding = () => tierBinding(tier);
    const resolved = () => resolvedTierSlot(tier);
    const unavailable = () => isBindingUnavailable(binding(), resolved());
    return (
      <Button
        testID={`tier-slot-${tier}`}
        selected={selected()}
        accessibilityLabel={`${tierTitle(tier)} · ${slotSubtitle(tier, binding(), resolved())}`}
        onPress={() => selectedTier.set(tier)}
        class={
          selected()
            ? "min-h-14 rounded-xl border border-border bg-card px-2.5 py-2 gap-1 transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
            : "min-h-14 rounded-xl border border-transparent px-2.5 py-2 gap-1 hover:bg-muted active:bg-accent transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        <View class="flex-row items-center gap-2 min-w-0">
          <View
            class={
              selected()
                ? "px-1.5 py-0.5 rounded-md bg-accent border border-border shrink-0"
                : "px-1.5 py-0.5 rounded-md bg-muted border border-border shrink-0"
            }
          >
            <Text
              class={
                selected()
                  ? "text-foreground text-xs font-semibold"
                  : "text-muted-foreground text-xs font-medium"
              }
              style={{ numberOfLines: 1 }}
            >
              {tierTag(tier)}
            </Text>
          </View>
          <Text class="text-foreground text-xs font-semibold flex-1 min-w-0" style={{ numberOfLines: 1 }}>
            {tierTitle(tier)}
          </Text>
        </View>
        <View class="flex-row items-center justify-between gap-1.5">
          <Text
            class={
              binding() || resolved().binding
                ? "text-muted-foreground text-xs font-mono flex-1 min-w-0"
                : "text-muted-foreground text-xs flex-1 min-w-0"
            }
            style={{ numberOfLines: 1 }}
          >
            {slotSubtitle(tier, binding(), resolved())}
          </Text>
          <If when={unavailable()}>
            <ModelStatusBadge tone="warning" label={unavailableLabelForSlot(resolved())} />
          </If>
        </View>
      </Button>
    );
  };

  const inspectorState = computed(() => {
    const tier = currentTier();
    const binding = activeBinding();
    const resolved = activeResolved();
    const unavailable = isBindingUnavailable(binding, resolved);
    const options = selectableModels();
    const modelItems = options.map((opt) => ({
      value: opt.valueKey,
      title: `${opt.brandLabel} · ${opt.modelName}`,
      subtitle: `${opt.providerId} · ${opt.authType === "oauth" ? "OAuth" : "API Key"}`,
    }));
    const autoModelSummary =
      !binding && resolved.binding ? `${resolved.binding.providerId} / ${resolved.binding.modelId}` : "";
    const autoOption = {
      value: AUTO_RECOMMENDED_SENTINEL,
      title: autoModelSummary
        ? t("tierAutoSelectOptionTitle", { model: autoModelSummary })
        : t("tierAutoSelectOptionTitleEmpty"),
      subtitle: t("tierAutoSelectOptionSubtitle"),
    };
    const selectedValue = binding ? keyForBinding(binding) : AUTO_RECOMMENDED_SENTINEL;
    const hasSelectedItem = binding
      ? modelItems.some((item) => item.value === selectedValue)
      : true;
    const unavailableText = unavailable ? unavailableLabelForSlot(resolved) : "";
    const selectItems =
      modelItems.length > 0
        ? [
            autoOption,
            ...modelItems,
            ...(!hasSelectedItem && binding
              ? [
                  {
                    value: selectedValue,
                    title: `${binding.providerId} / ${binding.modelId}`,
                    subtitle: unavailableText,
                  },
                ]
              : []),
          ]
        : [];
    const policy = activePolicy();
    const currentKey = binding
      ? keyForBinding(binding)
      : resolved.binding
        ? keyForBinding(resolved.binding)
        : "";
    const candidateItems = modelItems.filter(
      (opt) =>
        opt.value !== currentKey &&
        !policy.candidates.some((c) => keyForBinding(c) === opt.value),
    );
    const autoEnabled = policy.autoFallback !== false;
    let badge: { tone: "verified" | "warning" | "muted"; label: string } | null = null;
    if (binding) {
      badge = unavailable
        ? { tone: "warning", label: unavailableLabelForSlot(resolved) }
        : { tone: "verified", label: authLabelForBinding(binding) };
    } else if (resolved.binding) {
      if (resolved.source === "recommended") {
        badge = {
          tone: "verified",
          label: `${t("tierAutoRecommendedTag")} · ${authLabelForBinding(resolved.binding)}`,
        };
      } else if (resolved.source === "fallback") {
        badge = { tone: "muted", label: t("tierAutoInheritedTag") };
      }
    } else if (resolved.recommendedPreview) {
      badge = { tone: "muted", label: t("tierPendingConnectTag") };
    }
    return {
      tier,
      binding,
      resolved,
      unavailable,
      selectItems,
      selectedValue,
      policy,
      candidateItems,
      autoEnabled,
      badge,
    };
  });

  return (
    <View class="flex-1 flex-row min-h-0 min-w-0 bg-card">
      <View class="w-48 shrink-0 bg-background border-r border-border min-h-0">
        {props.railHeader}
        <Scroll
          class="flex-1 min-h-0"
          scrollbar={false}
          contentClass="p-2 gap-1.5"
          contentStyle={{ paddingBottom: Math.max(12, insets().bottom) }}
        >
          <Each of={TIER_ORDER} key={(tier) => tier}>
            {(tier) => renderTierSelectorRow(tier())}
          </Each>
        </Scroll>
      </View>
      <View class="flex-1 min-w-0 min-h-0 bg-card">
        <Scroll
          class="flex-1 min-h-0"
          contentClass="pl-4 py-3 gap-3"
          contentStyle={{
            paddingRight: rightPadding() + 16,
            paddingBottom: Math.max(14, insets().bottom),
          }}
        >
          <View class="gap-3">
            <View class="flex-row items-center justify-between gap-2 pb-1">
              <Text class="text-foreground text-base font-bold" role="header">
                {tierTitle(inspectorState().tier)}
              </Text>
              <If when={Boolean(inspectorState().badge)}>
                <ModelStatusBadge
                  tone={inspectorState().badge!.tone}
                  label={inspectorState().badge!.label}
                />
              </If>
            </View>

            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-muted-foreground text-xs font-medium">{t("tierBoundPrefix")}</Text>
                <If when={Boolean(inspectorState().binding)}>
                  <ActionButton
                    label={t("tierResetToAuto")}
                    testID={`clear-tier-${inspectorState().tier}-btn`}
                    kind="quiet"
                    compact={true}
                    onPress={() => {
                      void props.store.clearTierModel(inspectorState().tier);
                    }}
                  />
                </If>
              </View>

              <If
                when={
                  inspectorState().unavailable &&
                  inspectorState().resolved.source === "fallback" &&
                  Boolean(inspectorState().resolved.binding)
                }
              >
                <View class="rounded-xl border border-border bg-muted px-3 py-2">
                  <Text class="text-muted-foreground text-xs">
                    {t("tierFallbackActiveNotice", {
                      model: `${inspectorState().resolved.binding!.providerId} / ${inspectorState().resolved.binding!.modelId}`,
                    })}
                  </Text>
                </View>
              </If>

              <If
                when={inspectorState().selectItems.length > 0}
                else={
                  <If
                    when={!props.store.ready() && !inspectorState().resolved.recommendedPreview}
                    else={
                      <If
                        when={Boolean(inspectorState().resolved.recommendedPreview)}
                        else={
                          <View class="rounded-xl border border-border bg-muted p-3 gap-2.5">
                            <Text class="text-muted-foreground text-xs">{t("tierNoCompatibleModels")}</Text>
                            <View class="flex-row flex-wrap gap-2">
                              <ActionButton label={t("modelSubTabProviders")} testID="tiers-open-connections-btn" kind="primary" compact={true} onPress={() => props.onOpenConnections()} />
                              <ActionButton label={t("installProviderPlugin")} testID="tiers-install-plugin-btn" kind="quiet" compact={true} onPress={() => props.store.openPluginsCategory("model_providers")} />
                            </View>
                          </View>
                        }
                      >
                        <View class="rounded-xl border border-border bg-muted p-3 gap-2.5">
                          <Text class="text-foreground text-xs">
                            {t("tierPreviewConnectHint", {
                              brand: inspectorState().resolved.recommendedPreview!.brandLabel,
                              model: inspectorState().resolved.recommendedPreview!.modelId,
                            })}
                          </Text>
                          <View class="flex-row flex-wrap gap-2">
                            <ActionButton
                              label={t("tierConnectProviderBtn", {
                                brand: inspectorState().resolved.recommendedPreview!.brandLabel,
                              })}
                              testID="tiers-open-connections-btn"
                              kind="primary"
                              compact={true}
                              onPress={() => {
                                const previewBrand = inspectorState().resolved.recommendedPreview?.brandLabel;
                                const matched = llm().brands.find((b) => b.label === previewBrand);
                                props.onOpenConnections(matched?.brandId);
                              }}
                            />
                            <ActionButton label={t("installProviderPlugin")} testID="tiers-install-plugin-btn" kind="quiet" compact={true} onPress={() => props.store.openPluginsCategory("model_providers")} />
                          </View>
                        </View>
                      </If>
                    }
                  >
                    <View class="rounded-xl border border-border bg-muted p-3">
                      <LoadingIndicator inline={true} label={t("modelLoadingList")} />
                    </View>
                  </If>
                }
              >
                <SelectField
                  testID={`select-tier-model-${inspectorState().tier}`}
                  accessibilityLabel={t("tierSelectModel")}
                  presentation="sheet"
                  compact={true}
                  items={inspectorState().selectItems}
                  value={inspectorState().selectedValue}
                  onChange={(val) => handleBindTier(inspectorState().tier, val)}
                />
              </If>
            </View>

            <If when={inspectorState().selectItems.length > 0}>
              <View class="gap-2 border-t border-border pt-3">
                <Text class="text-muted-foreground text-xs font-semibold">{t("tierFallbackSection")}</Text>

                <View class="flex-row items-center justify-between gap-3 rounded-xl bg-muted px-3 py-1.5">
                  <Text class="text-foreground text-xs flex-1 min-w-0">
                    {autoFallbackLabel(inspectorState().tier)}
                  </Text>
                  <ToggleSwitch
                    testID={`toggle-escalate-${inspectorState().tier}`}
                    accessibilityLabel={autoFallbackLabel(inspectorState().tier)}
                    checked={inspectorState().autoEnabled}
                    onChange={handleToggleAutoFallback}
                  />
                </View>

                <If
                  when={
                    inspectorState().policy.candidates.length > 0 ||
                    fallbackExpanded()[inspectorState().tier]
                  }
                  else={
                    <If when={inspectorState().candidateItems.length > 0}>
                      <View class="flex-row">
                        <ActionButton
                          label={t("modelFallbackShowMore")}
                          testID={`toggle-fallback-advanced-${inspectorState().tier}`}
                          kind="quiet"
                          compact={true}
                          onPress={() => {
                            const tier = inspectorState().tier;
                            fallbackExpanded.update((prev) => ({ ...prev, [tier]: true }));
                          }}
                        />
                      </View>
                    </If>
                  }
                >
                  <View class="gap-2">
                    <If when={inspectorState().policy.candidates.length > 0}>
                      <View class="gap-1.5">
                        <Each
                          of={inspectorState().policy.candidates.map((cand, index) => ({ cand, index }))}
                          key={(item) => `${item.index}-${keyForBinding(item.cand)}`}
                        >
                          {(item) => (
                            <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-muted px-3 py-2">
                              <Text class="text-foreground text-xs font-mono flex-1 min-w-0" style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}>
                                {`${item().index + 1}. ${item().cand.providerId} / ${item().cand.modelId}`}
                              </Text>
                              <ActionButton
                                label={t("tierFallbackRemove")}
                                testID={`remove-fallback-${inspectorState().tier}-${item().index}`}
                                kind="quiet"
                                compact={true}
                                onPress={() => handleRemoveFallbackCandidate(item().index)}
                              />
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={inspectorState().candidateItems.length > 0}>
                      <SelectField
                        testID={`add-fallback-${inspectorState().tier}`}
                        accessibilityLabel={t("tierFallbackAddCandidate")}
                        placeholder={t("selectModelPlaceholder")}
                        presentation="sheet"
                        label={t("tierFallbackAddCandidate")}
                        compact={true}
                        items={inspectorState().candidateItems}
                        value=""
                        onChange={handleAddFallbackCandidate}
                      />
                    </If>
                    <If when={inspectorState().policy.candidates.length === 0}>
                      <View class="flex-row">
                        <ActionButton
                          label={t("modelFallbackHideMore")}
                          testID={`toggle-fallback-advanced-${inspectorState().tier}`}
                          kind="quiet"
                          compact={true}
                          onPress={() => {
                            const tier = inspectorState().tier;
                            fallbackExpanded.update((prev) => ({ ...prev, [tier]: false }));
                          }}
                        />
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </Scroll>
      </View>
    </View>
  );
}

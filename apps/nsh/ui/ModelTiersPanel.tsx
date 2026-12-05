import { safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import type { AgentModelTier, TierFallbackPolicy, TierModelBinding } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { listSelectableTierModels } from "../store-models";
import { ActionButton, SelectField, ToggleSwitch } from "./Controls";
import { ModelStatusBadge } from "./ModelPrimitives";

const TIER_ORDER: readonly AgentModelTier[] = ["main", "subagent", "small"];

function tierTitle(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTitle");
    case "subagent":
      return t("tierSubagentTitle");
    case "small":
      return t("tierSmallTitle");
  }
}

function tierDescription(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainDesc");
    case "subagent":
      return t("tierSubagentDesc");
    case "small":
      return t("tierSmallDesc");
  }
}

function tierTag(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTag");
    case "subagent":
      return t("tierSubagentTag");
    case "small":
      return t("tierSmallTag");
  }
}

function bindingKey(b: Pick<TierModelBinding, "providerId" | "modelId" | "authType">): string {
  return `${b.providerId}::${b.modelId}::${b.authType ?? "api_key"}`;
}

/**
 * Three-tier agent text model assignment view (Main / Subagent / Small),
 * including upgrade migration prompts and explicit-only fallback policy configuration.
 */
export function ModelTiersPanel(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
  onOpenConnections: () => void;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;
  const rightPadding = () => props.rightInset?.() ?? 0;
  const selectedTier = signal<AgentModelTier>("main");

  const llm = () => props.store.llm();
  const selectableModels = () => listSelectableTierModels(llm());
  const unavailableMap = () => {
    const map = new Map<string, string>();
    for (const item of llm().unavailableProviders ?? []) {
      map.set(item.providerId, item.brandLabel);
    }
    return map;
  };

  const currentTier = () => selectedTier();
  const tierBinding = (tier: AgentModelTier): TierModelBinding | undefined =>
    tier === "main" ? (llm().tiers.main ?? llm().active ?? undefined) : llm().tiers[tier];

  const tierPolicy = (tier: AgentModelTier): TierFallbackPolicy =>
    llm().tiers.fallbackPolicies?.[tier] ?? {
      candidates: [],
      escalateToMain: false,
    };

  const activePolicy = () => tierPolicy(currentTier());
  const activeBinding = () => tierBinding(currentTier());
  const isBindingUnavailable = (binding?: TierModelBinding) =>
    Boolean(binding && unavailableMap().has(binding.providerId));

  const formatBindingSummary = (binding?: TierModelBinding): string => {
    if (!binding) return t("tierUnbound");
    return `${binding.providerId} / ${binding.modelId}`;
  };

  const handleBindTier = (tier: AgentModelTier, valueKey: string) => {
    const picked = selectableModels().find((item) => item.valueKey === valueKey);
    if (!picked) return;
    void props.store.setTierModel(tier, {
      providerId: picked.providerId,
      modelId: picked.modelId,
      authType: picked.authType,
    });
  };

  const handleToggleEscalate = (checked: boolean) => {
    const tier = currentTier();
    const policy = tierPolicy(tier);
    void props.store.setTierFallbackPolicy(tier, {
      candidates: policy.candidates,
      escalateToMain: checked,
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
    if (policy.candidates.some((c) => bindingKey(c) === bindingKey(next))) return;
    void props.store.setTierFallbackPolicy(tier, {
      ...policy,
      candidates: [...policy.candidates, next],
    });
  };

  const handleRemoveFallbackCandidate = (index: number) => {
    const tier = currentTier();
    const policy = tierPolicy(tier);
    void props.store.setTierFallbackPolicy(tier, {
      ...policy,
      candidates: policy.candidates.filter((_, idx) => idx !== index),
    });
  };

  const renderMigrationBanner = () => {
    const missing = llm().unavailableProviders ?? [];
    if (!missing.length) return null;
    const names = missing.map((item) => item.brandLabel).join(t("listSeparator"));
    return (
      <View
        testID="migration-providers-banner"
        class="rounded-2xl border border-border bg-muted p-3 flex-row items-center justify-between gap-3 shrink-0"
      >
        <View class="flex-1 min-w-0 gap-1">
          <View class="flex-row items-center gap-1.5">
            <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
            <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
              {t("migrationBannerTitle")}
            </Text>
          </View>
          <Text class="text-muted-foreground text-xs">
            {t("migrationBannerBody", { providers: names })}
          </Text>
        </View>
        <ActionButton
          label={t("migrationBannerAction")}
          testID="migration-install-plugins-btn"
          kind="primary"
          compact={true}
          onPress={() => props.store.openPluginsCategory("model_providers")}
        />
      </View>
    );
  };

  const renderTierSelectorRow = (tier: AgentModelTier) => {
    const selected = () => currentTier() === tier;
    const binding = () => tierBinding(tier);
    const unavailable = () => isBindingUnavailable(binding());
    const policy = () => tierPolicy(tier);
    return (
      <Button
        testID={`tier-slot-${tier}`}
        selected={selected()}
        onPress={() => selectedTier.set(tier)}
        class={
          selected()
            ? "min-h-14 rounded-xl border border-border bg-card px-3 py-2.5 gap-1.5 transition-colors duration-120 motion-reduce:transition-none"
            : "min-h-14 rounded-xl border border-transparent px-3 py-2.5 gap-1.5 hover:bg-muted active:bg-accent transition-colors duration-120 motion-reduce:transition-none"
        }
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <View
              class={
                selected()
                  ? "px-2 py-0.5 rounded-md bg-primary shrink-0"
                  : "px-2 py-0.5 rounded-md bg-muted border border-border shrink-0"
              }
            >
              <Text
                class={selected() ? "text-primary-foreground text-xs font-semibold" : "text-muted-foreground text-xs font-semibold"}
                style={{ numberOfLines: 1 }}
              >
                {tierTag(tier)}
              </Text>
            </View>
            <Text class="text-foreground text-xs font-semibold flex-1 min-w-0" style={{ numberOfLines: 1 }}>
              {tierTitle(tier)}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center justify-between gap-1.5">
          <Text
            class={binding() ? "text-muted-foreground text-xs font-mono flex-1 min-w-0" : "text-muted-foreground text-xs flex-1 min-w-0"}
            style={{ numberOfLines: 1 }}
          >
            {binding()
              ? formatBindingSummary(binding())
              : tier !== "main" && policy().escalateToMain
                ? t("tierInheritedFallback")
                : t("tierUnbound")}
          </Text>
          <If when={unavailable()}>
            <ModelStatusBadge tone="warning" label={t("tierProviderUnavailableTag")} />
          </If>
        </View>
      </Button>
    );
  };

  const renderTierInspector = () => {
    const tier = currentTier();
    const binding = activeBinding();
    const options = selectableModels();
    const selectedValue = binding ? bindingKey(binding) : "";
    const selectItems = options.map((opt) => ({
      value: opt.valueKey,
      title: `${opt.brandLabel} · ${opt.modelName}`,
      subtitle: `${opt.providerId} · ${opt.authType === "oauth" ? "OAuth" : "API Key"}`,
    }));
    const policy = activePolicy();
    const currentKey = binding ? bindingKey(binding) : "";
    const candidateItems = selectItems.filter(
      (opt) =>
        opt.value !== currentKey &&
        !policy.candidates.some((c) => bindingKey(c) === opt.value),
    );

    return (
      <View class="gap-3.5">
        <View class="gap-1 border-b border-border pb-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-sm font-semibold" role="header">
              {tierTitle(tier)}
            </Text>
            <If when={Boolean(binding)}>
              <ModelStatusBadge
                tone={isBindingUnavailable(binding) ? "warning" : "verified"}
                label={isBindingUnavailable(binding) ? t("tierProviderUnavailableTag") : (binding?.authType === "oauth" ? "OAuth" : "API Key")}
              />
            </If>
          </View>
          <Text class="text-muted-foreground text-xs">{tierDescription(tier)}</Text>
        </View>

        <View class="gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-muted-foreground text-xs font-medium">{t("tierBoundPrefix")}</Text>
            <If when={tier !== "main" && Boolean(binding)}>
              <ActionButton
                label={t("tierClearBinding")}
                testID={`clear-tier-${tier}-btn`}
                kind="quiet"
                compact={true}
                onPress={() => {
                  void props.store.clearTierModel(tier);
                }}
              />
            </If>
          </View>

          <If
            when={selectItems.length > 0}
            else={
              <View class="rounded-xl border border-border bg-muted p-3 gap-2">
                <Text class="text-muted-foreground text-xs">{t("tierNoCompatibleModels")}</Text>
                <View class="flex-row flex-wrap gap-2">
                  <ActionButton
                    label={t("modelSubTabProviders")}
                    testID="tiers-open-connections-btn"
                    compact={true}
                    onPress={props.onOpenConnections}
                  />
                  <ActionButton
                    label={t("installProviderPlugin")}
                    testID="tiers-install-plugin-btn"
                    kind="quiet"
                    compact={true}
                    onPress={() => props.store.openPluginsCategory("model_providers")}
                  />
                </View>
              </View>
            }
          >
            <SelectField
              testID={`select-tier-model-${tier}`}
              accessibilityLabel={t("tierSelectModel")}
              presentation="sheet"
              compact={true}
              items={selectItems}
              value={selectedValue}
              onChange={(val) => handleBindTier(tier, val)}
            />
          </If>
        </View>

        <View class="gap-2.5 border-t border-border pt-3">
          <Text class="text-foreground text-xs font-semibold">{t("tierFallbackSection")}</Text>
          <Text class="text-muted-foreground text-xs">{t("tierFallbackBillingNote")}</Text>

          <If when={tier !== "main"}>
            <View class="flex-row items-center justify-between gap-3 rounded-xl border border-border bg-muted px-3 py-2">
              <Text class="text-foreground text-xs flex-1 min-w-0">
                {t("tierFallbackEscalateToMain")}
              </Text>
              <ToggleSwitch
                testID={`toggle-escalate-${tier}`}
                accessibilityLabel={t("tierFallbackEscalateToMain")}
                checked={policy.escalateToMain === true}
                onChange={handleToggleEscalate}
              />
            </View>
          </If>

          <If
            when={policy.candidates.length > 0}
            else={
              <Text class="text-muted-foreground text-xs py-1">
                {t("tierFallbackEmpty")}
              </Text>
            }
          >
            <View class="gap-1.5">
              <Each of={policy.candidates.map((cand, index) => ({ cand, index }))} key={(item) => `${item.index}-${bindingKey(item.cand)}`}>
                {(item) => (
                  <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-muted px-3 py-2">
                    <Text
                      class="text-foreground text-xs font-mono flex-1 min-w-0"
                      style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                    >
                      {`${item().index + 1}. ${item().cand.providerId} / ${item().cand.modelId}`}
                    </Text>
                    <ActionButton
                      label={t("tierFallbackRemove")}
                      testID={`remove-fallback-${tier}-${item().index}`}
                      kind="quiet"
                      compact={true}
                      onPress={() => handleRemoveFallbackCandidate(item().index)}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={candidateItems.length > 0}>
            <SelectField
              testID={`add-fallback-${tier}`}
              accessibilityLabel={t("tierFallbackAddCandidate")}
              presentation="sheet"
              label={t("tierFallbackAddCandidate")}
              compact={true}
              items={candidateItems}
              value=""
              onChange={handleAddFallbackCandidate}
            />
          </If>
        </View>
      </View>
    );
  };

  return (
    <View class="flex-1 min-h-0 min-w-0 bg-card gap-2.5">
      <If when={Boolean(llm().unavailableProviders?.length)}>
        <View class="px-3.5 pt-2.5" style={{ paddingRight: rightPadding() + 14 }}>
          {renderMigrationBanner()}
        </View>
      </If>
      <If
        when={wide()}
        else={
          <Scroll class="flex-1 min-h-0" contentClass="p-3 gap-3 pb-6">
            <View class="rounded-2xl border border-border bg-muted p-1.5 gap-1">
              <Each of={TIER_ORDER} key={(tier) => tier}>
                {(tier) => renderTierSelectorRow(tier())}
              </Each>
            </View>
            <View class="rounded-2xl border border-border bg-card p-3.5">
              {renderTierInspector()}
            </View>
          </Scroll>
        }
      >
        <View class="flex-1 flex-row min-h-0 min-w-0 border-t border-border">
          <View class="w-64 shrink-0 bg-background border-r border-border min-h-0">
            <Scroll
              class="flex-1 min-h-0"
              scrollbar={false}
              contentClass="p-2.5 gap-1.5"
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
              contentStyle={{ paddingRight: rightPadding() + 16, paddingBottom: Math.max(14, insets().bottom) }}
            >
              {renderTierInspector()}
            </Scroll>
          </View>
        </View>
      </If>
    </View>
  );
}

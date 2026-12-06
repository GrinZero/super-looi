import { safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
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
import { ActionButton, SelectField, ToggleSwitch } from "./Controls";
import { ModelStatusBadge } from "./ModelPrimitives";

const TIER_ORDER: readonly AgentModelTier[] = ["main", "subagent", "small"];
const AUTO_RECOMMENDED_SENTINEL = "__auto__";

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

function autoFallbackLabel(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierAutoFallbackMain");
    case "subagent":
      return t("tierAutoFallbackSubagent");
    case "small":
      return t("tierAutoFallbackSmall");
  }
}

function normalizeAuthType(
  authType: TierModelBinding["authType"] | undefined,
  fallbackAuthType: "api_key" | "oauth" = "api_key",
): "api_key" | "oauth" {
  if (authType === "oauth") return "oauth";
  if (authType === "api_key" || authType === "custom") return "api_key";
  return fallbackAuthType;
}

function bindingKey(
  b: Pick<TierModelBinding, "providerId" | "modelId" | "authType">,
  fallbackAuthType: "api_key" | "oauth" = "api_key",
): string {
  return `${b.providerId}::${b.modelId}::${normalizeAuthType(b.authType, fallbackAuthType)}`;
}

/**
 * Three-tier agent text model assignment view (Main / Subagent / Small),
 * supporting dynamic provider recommendations and default-on cross-tier auto-fallback.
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
  const unavailableLabelForSlot = (resolved?: ResolvedTierSlot): string => {
    const code = resolved?.unavailableDetail?.code;
    if (code === "CREDENTIAL_MISSING" || code === "CREDENTIAL_TYPE_MISMATCH") {
      return t("tierCredentialUnavailableTag");
    }
    return t("tierProviderUnavailableTag");
  };
  const formatBindingSummary = (binding?: TierModelBinding): string => {
    if (!binding) return t("tierUnbound");
    return `${binding.providerId} / ${binding.modelId}`;
  };

  const formatSlotRowSubtitle = (
    tier: AgentModelTier,
    explicit?: TierModelBinding,
    resolved?: ResolvedTierSlot,
  ): string => {
    if (explicit) return formatBindingSummary(explicit);
    if (resolved?.binding) {
      const modelLabel = formatBindingSummary(resolved.binding);
      if (resolved.source === "recommended") {
        return t("tierAutoRecommendedPrefix", { model: modelLabel });
      }
      if (resolved.source === "fallback") {
        return t("tierAutoInheritedPrefix", { model: modelLabel });
      }
      return modelLabel;
    }
    if (resolved?.recommendedPreview) {
      return t("tierPreviewPendingPrefix", { model: resolved.recommendedPreview.modelId });
    }
    const policy = tierPolicy(tier);
    if (tier !== "main" && policy.escalateToMain) {
      return t("tierInheritedFallback");
    }
    return t("tierUnbound");
  };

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
    const tier = currentTier();
    const policy = tierPolicy(tier);
    void props.store.setTierFallbackPolicy(tier, {
      ...policy,
      candidates: policy.candidates.filter((_, idx) => idx !== index),
    });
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
            class={
              binding() || resolved().binding
                ? "text-muted-foreground text-xs font-mono flex-1 min-w-0"
                : "text-muted-foreground text-xs flex-1 min-w-0"
            }
            style={{ numberOfLines: 1 }}
          >
            {formatSlotRowSubtitle(tier, binding(), resolved())}
          </Text>
          <If when={unavailable()}>
            <ModelStatusBadge tone="warning" label={unavailableLabelForSlot(resolved())} />
          </If>
        </View>
      </Button>
    );
  };

  const renderTierInspector = () => {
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

    const headerBadge = (): { tone: "verified" | "warning" | "muted"; label: string } | null => {
      if (binding) {
        if (unavailable) {
          return { tone: "warning", label: unavailableLabelForSlot(resolved) };
        }
        return { tone: "verified", label: authLabelForBinding(binding) };
      }
      if (resolved.binding) {
        if (resolved.source === "recommended") {
          const authLabel = authLabelForBinding(resolved.binding);
          return { tone: "verified", label: `${t("tierAutoRecommendedTag")} · ${authLabel}` };
        }
        if (resolved.source === "fallback") {
          return { tone: "muted", label: t("tierAutoInheritedTag") };
        }
      }
      if (resolved.recommendedPreview) {
        return { tone: "muted", label: t("tierPendingConnectTag") };
      }
      return null;
    };
    const badge = headerBadge();

    return (
      <View class="gap-3.5">
        <View class="gap-1 border-b border-border pb-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-sm font-semibold" role="header">
              {tierTitle(tier)}
            </Text>
            <If when={Boolean(badge)}>
              <ModelStatusBadge tone={badge!.tone} label={badge!.label} />
            </If>
          </View>
          <Text class="text-muted-foreground text-xs">{tierDescription(tier)}</Text>
        </View>

        <View class="gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-muted-foreground text-xs font-medium">{t("tierBoundPrefix")}</Text>
            <If when={Boolean(binding)}>
              <ActionButton
                label={t("tierResetToAuto")}
                testID={`clear-tier-${tier}-btn`}
                kind="quiet"
                compact={true}
                onPress={() => {
                  void props.store.clearTierModel(tier);
                }}
              />
            </If>
          </View>

          <If when={unavailable && resolved.source === "fallback" && Boolean(resolved.binding)}>
            <View class="rounded-xl border border-border bg-muted px-3 py-2">
              <Text class="text-muted-foreground text-xs">
                {t("tierFallbackActiveNotice", {
                  model: `${resolved.binding!.providerId} / ${resolved.binding!.modelId}`,
                })}
              </Text>
            </View>
          </If>

          <If
            when={selectItems.length > 0}
            else={
              <If
                when={Boolean(resolved.recommendedPreview)}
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
                <View class="rounded-xl border border-border bg-muted p-3 gap-2">
                  <Text class="text-foreground text-xs">
                    {t("tierPreviewConnectHint", {
                      brand: resolved.recommendedPreview!.brandLabel,
                      model: resolved.recommendedPreview!.modelId,
                    })}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <ActionButton
                      label={t("tierConnectProviderBtn", {
                        brand: resolved.recommendedPreview!.brandLabel,
                      })}
                      testID="tiers-open-connections-btn"
                      kind="primary"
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
              </If>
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

          <View class="flex-row items-center justify-between gap-3 rounded-xl border border-border bg-muted px-3 py-2">
            <Text class="text-foreground text-xs flex-1 min-w-0">
              {autoFallbackLabel(tier)}
            </Text>
            <ToggleSwitch
              testID={`toggle-escalate-${tier}`}
              accessibilityLabel={autoFallbackLabel(tier)}
              checked={autoEnabled}
              onChange={handleToggleAutoFallback}
            />
          </View>

          <If
            when={policy.candidates.length > 0}
            else={
              <Text class="text-muted-foreground text-xs py-1">
                {autoEnabled ? t("tierFallbackEmpty") : t("tierFallbackEmptyDisabled")}
              </Text>
            }
          >
            <View class="gap-1.5">
              <Each of={policy.candidates.map((cand, index) => ({ cand, index }))} key={(item) => `${item.index}-${keyForBinding(item.cand)}`}>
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

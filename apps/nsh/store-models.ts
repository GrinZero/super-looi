import type {
  AgentModelTier,
  LlmCatalogSnapshot,
  TierModelBinding,
} from "./generated/looi-runtime";
import { t, translateMessage } from "./i18n";

/**
 * Clean-install baseline containing only the built-in custom OpenAI/Anthropic compatible endpoint.
 * Vendor providers (OpenAI, Kimi, MiniMax, Xiaomi MiMo, Zhipu GLM) are registered on demand by plugins.
 */
export const INITIAL_LLM_SNAPSHOT: LlmCatalogSnapshot = {
  brands: [
    {
      brandId: "custom",
      label: "@looi:runtimeCompatibleApi",
      shortLabel: "@looi:runtimeCompatible",
      configured: false,
      channels: [
        {
          providerId: "custom",
          label: "@looi:runtimeCustomCompatibleEndpoint",
          baseUrl: "",
          protocolLabel: "@looi:runtimeSelectableProtocol",
          authTypes: ["api_key"],
          defaultModelId: "",
          hasApiKey: false,
          hasOAuth: false,
          oauthExpiresAt: null,
          models: [],
        },
      ],
    },
  ],
  active: null,
  tiers: {},
  resolvedTiers: {
    main: { tier: "main" },
    subagent: { tier: "subagent" },
    small: { tier: "small" },
  },
  custom: { api: "openai-completions", baseUrl: "", modelId: "" },
};

/**
 * Translates all `@looi:` tokens inside a dynamic catalog snapshot without consulting a static brand list.
 */
export function localizeLlmSnapshot(snapshot: LlmCatalogSnapshot): LlmCatalogSnapshot {
  const localizeSlot = (slot: LlmCatalogSnapshot["resolvedTiers"]["main"]) =>
    slot.recommendedPreview
      ? {
          ...slot,
          recommendedPreview: {
            ...slot.recommendedPreview,
            brandLabel: translateMessage(slot.recommendedPreview.brandLabel),
          },
        }
      : slot;

  return {
    ...snapshot,
    brands: snapshot.brands.map((brand) => ({
      ...brand,
      label: translateMessage(brand.label),
      shortLabel: translateMessage(brand.shortLabel),
      channels: brand.channels.map((channel) => ({
        ...channel,
        protocolLabel: translateMessage(channel.protocolLabel),
        label: translateMessage(channel.label),
        modelsError: translateMessage(channel.modelsError ?? ""),
      })),
    })),
    resolvedTiers: {
      main: localizeSlot(snapshot.resolvedTiers.main),
      subagent: localizeSlot(snapshot.resolvedTiers.subagent),
      small: localizeSlot(snapshot.resolvedTiers.small),
    },
  };
}

export interface SelectableTierModelOption {
  valueKey: string;
  providerId: string;
  brandId: string;
  brandLabel: string;
  channelLabel: string;
  modelId: string;
  modelName: string;
  authType: NonNullable<TierModelBinding["authType"]>;
}

/**
 * Flattens all configured, currently installed provider channels and models into selectable binding options.
 */
export function listSelectableTierModels(
  snapshot: LlmCatalogSnapshot,
): SelectableTierModelOption[] {
  const options: SelectableTierModelOption[] = [];
  for (const brand of snapshot.brands) {
    for (const channel of brand.channels) {
      const hasCredential = channel.hasOAuth || channel.hasApiKey;
      if (!hasCredential) continue;
      if (channel.providerId === "custom" && !snapshot.custom.baseUrl.trim()) {
        continue;
      }
      const authType: NonNullable<TierModelBinding["authType"]> = channel.hasOAuth
        ? "oauth"
        : "api_key";

      const seenModels = new Set<string>();
      const pushModel = (modelId: string, modelName: string) => {
        const trimmed = modelId.trim();
        if (!trimmed || seenModels.has(trimmed)) return;
        seenModels.add(trimmed);
        options.push({
          valueKey: `${channel.providerId}::${trimmed}::${authType}`,
          providerId: channel.providerId,
          brandId: brand.brandId,
          brandLabel: brand.shortLabel || brand.label,
          channelLabel: channel.label,
          modelId: trimmed,
          modelName: modelName || trimmed,
          authType,
        });
      };

      for (const m of channel.models) {
        pushModel(m.id, m.name || m.id);
      }
      if (channel.providerId === "custom" && snapshot.custom.modelId.trim()) {
        pushModel(snapshot.custom.modelId, snapshot.custom.modelId);
      } else if (!channel.onlineModelListOnly && channel.defaultModelId.trim()) {
        pushModel(channel.defaultModelId, channel.defaultModelId);
      }
      for (const tier of ["main", "subagent", "small"] as const) {
        const explicit = snapshot.tiers[tier];
        if (explicit?.providerId === channel.providerId) {
          pushModel(explicit.modelId, explicit.modelId);
        }
        const resolved = snapshot.resolvedTiers[tier]?.binding;
        if (resolved?.providerId === channel.providerId) {
          pushModel(resolved.modelId, resolved.modelId);
        }
      }
    }
  }
  return options;
}

/**
 * Formats a localized display label for a single model tier (`main` / `subagent` / `small`).
 */
export function tierDisplayLabel(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTitle");
    case "subagent":
      return t("tierSubagentTitle");
    case "small":
      return t("tierSmallTitle");
  }
}

/**
 * Formats a comma/dunhao-separated display string of affected tiers for confirmation dialogs.
 */
export function formatAffectedTiersText(tiers: readonly AgentModelTier[]): string {
  return tiers.map((tier) => tierDisplayLabel(tier)).join(t("listSeparator"));
}

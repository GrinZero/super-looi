import type {
  AgentModelTier,
  ResolvedTierSlot,
  TierFallbackPolicy,
  TierModelBinding,
} from "../generated/looi-runtime.js";
import { t } from "../i18n";

export const TIER_ORDER: readonly AgentModelTier[] = ["main", "subagent", "small"];
export const AUTO_RECOMMENDED_SENTINEL = "__auto__";

export function tierTitle(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTitle");
    case "subagent":
      return t("tierSubagentTitle");
    case "small":
      return t("tierSmallTitle");
  }
}

export function tierDescription(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainDesc");
    case "subagent":
      return t("tierSubagentDesc");
    case "small":
      return t("tierSmallDesc");
  }
}

export function tierTag(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTag");
    case "subagent":
      return t("tierSubagentTag");
    case "small":
      return t("tierSmallTag");
  }
}

export function autoFallbackLabel(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierAutoFallbackMain");
    case "subagent":
      return t("tierAutoFallbackSubagent");
    case "small":
      return t("tierAutoFallbackSmall");
  }
}

export function normalizeAuthType(
  authType: TierModelBinding["authType"] | undefined,
  fallbackAuthType: "api_key" | "oauth" = "api_key",
): "api_key" | "oauth" {
  if (authType === "oauth") return "oauth";
  if (authType === "api_key" || authType === "custom") return "api_key";
  return fallbackAuthType;
}

export function bindingKey(
  b: Pick<TierModelBinding, "providerId" | "modelId" | "authType">,
  fallbackAuthType: "api_key" | "oauth" = "api_key",
): string {
  return `${b.providerId}::${b.modelId}::${normalizeAuthType(b.authType, fallbackAuthType)}`;
}

export function unavailableLabelForSlot(resolved?: ResolvedTierSlot): string {
  const code = resolved?.unavailableDetail?.code;
  if (code === "CREDENTIAL_MISSING" || code === "CREDENTIAL_TYPE_MISMATCH") {
    return t("tierCredentialUnavailableTag");
  }
  return t("tierProviderUnavailableTag");
}

export function formatBindingSummary(binding?: TierModelBinding): string {
  if (!binding) return t("tierUnbound");
  return `${binding.providerId} / ${binding.modelId}`;
}

export function formatSlotRowSubtitle(
  tier: AgentModelTier,
  policy: TierFallbackPolicy,
  explicit?: TierModelBinding,
  resolved?: ResolvedTierSlot,
): string {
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
  if (tier !== "main" && policy.escalateToMain) {
    return t("tierInheritedFallback");
  }
  return t("tierUnbound");
}

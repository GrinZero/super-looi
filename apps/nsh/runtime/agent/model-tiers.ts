import {
  AGENT_MODEL_TIERS,
  createLooiModelsRegistry,
  resolveTierExecutionPlan,
  type AgentModelTier,
  type AuthMethodKind,
  type LlmBrandId,
  type ModelProviderCatalogRegistry,
  type ModelVaultEnvelope,
  type TieredModelBindings,
  type TierExecutionPlan,
  type TierFallbackPolicy,
  type TierModelBinding,
} from "@super-looi/runtime";

type LooiModelsRegistry = ReturnType<typeof createLooiModelsRegistry>;
import type { OnlineModel } from "../model-list.js";
import type {
  LlmBrandStatus,
  LlmCatalogSnapshot,
  LlmChannelStatus,
  LlmModelItem,
} from "./types.js";

function inferStoredAuthType(
  envelope: ModelVaultEnvelope,
  providerId: string,
): AuthMethodKind | undefined {
  if (providerId === "custom") {
    return envelope.credentials.custom ? "api_key" : undefined;
  }
  const cred = envelope.credentials[providerId];
  if (!cred) return undefined;
  return cred.type === "oauth" ? "oauth" : "api_key";
}

export function resolveTierPlanFromEnvelope(input: {
  tier: AgentModelTier;
  override?: TierModelBinding;
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  modelsRegistry: LooiModelsRegistry;
}): TierExecutionPlan {
  return resolveTierExecutionPlan({
    tier: input.tier,
    bindings: input.envelope.tiers,
    override: input.override,
    registry: input.modelsRegistry,
    getStoredAuthType: (providerId) =>
      inferStoredAuthType(input.envelope, providerId),
    getProviderPluginHint: (providerId) => {
      const meta = input.envelope.providerMetadata?.[providerId];
      return meta?.pluginId
        ? {
            pluginId: meta.pluginId,
            displayName: meta.brandLabel ?? meta.channelLabel,
          }
        : undefined;
    },
  });
}

function collectProviderTierUsages(
  envelope: ModelVaultEnvelope,
): Map<string, Set<AgentModelTier>> {
  const map = new Map<string, Set<AgentModelTier>>();
  const mark = (providerId: string | undefined, tier: AgentModelTier) => {
    if (!providerId || providerId === "custom") return;
    let set = map.get(providerId);
    if (!set) {
      set = new Set<AgentModelTier>();
      map.set(providerId, set);
    }
    set.add(tier);
  };

  for (const tier of AGENT_MODEL_TIERS) {
    mark(envelope.tiers?.[tier]?.providerId, tier);
    for (const candidate of envelope.tiers?.fallbackPolicies?.[tier]?.candidates ??
      []) {
      mark(candidate.providerId, tier);
    }
  }
  return map;
}

export function getAffectedTiersForPlugin(
  pluginId: string,
  envelope: ModelVaultEnvelope,
  catalog: ModelProviderCatalogRegistry,
): { pluginId: string; providerIds: string[]; affectedTiers: AgentModelTier[] } {
  const providerIds = new Set<string>();

  for (const spec of catalog.getAllProviderSpecs()) {
    if (spec.pluginId === pluginId) {
      providerIds.add(spec.channel.providerId);
    }
  }
  for (const [providerId, meta] of Object.entries(
    envelope.providerMetadata ?? {},
  )) {
    if (meta.pluginId === pluginId) {
      providerIds.add(providerId);
    }
  }

  const tierUsages = collectProviderTierUsages(envelope);
  const affected = new Set<AgentModelTier>();
  for (const pid of providerIds) {
    for (const tier of tierUsages.get(pid) ?? []) {
      affected.add(tier);
    }
  }

  return {
    pluginId,
    providerIds: [...providerIds],
    affectedTiers: AGENT_MODEL_TIERS.filter((t) => affected.has(t)),
  };
}

export function applySetTierModel(
  envelope: ModelVaultEnvelope,
  tier: AgentModelTier,
  binding: TierModelBinding,
  catalog: ModelProviderCatalogRegistry,
): ModelVaultEnvelope {
  const authType =
    binding.authType ?? inferStoredAuthType(envelope, binding.providerId);
  const normalized: TierModelBinding = {
    providerId: binding.providerId.trim(),
    modelId: binding.modelId.trim(),
    ...(authType ? { authType } : {}),
  };
  const nextTiers: TieredModelBindings = {
    ...(envelope.tiers ?? {}),
    [tier]: normalized,
  };

  const spec = catalog.getProviderSpec(normalized.providerId);
  const nextMeta =
    normalized.providerId !== "custom" && spec
      ? {
          ...(envelope.providerMetadata ?? {}),
          [normalized.providerId]: {
            providerId: normalized.providerId,
            brandId: spec.brandId,
            brandLabel: spec.brandLabel,
            channelLabel: spec.channel.label,
            pluginId: spec.pluginId,
          },
        }
      : envelope.providerMetadata;

  return {
    ...envelope,
    tiers: nextTiers,
    ...(nextMeta ? { providerMetadata: nextMeta } : {}),
  };
}

export function applyClearTierModel(
  envelope: ModelVaultEnvelope,
  tier: AgentModelTier,
): ModelVaultEnvelope {
  const nextTiers: TieredModelBindings = { ...(envelope.tiers ?? {}) };
  delete nextTiers[tier];
  return {
    ...envelope,
    tiers: nextTiers,
  };
}

export function applySetTierFallbackPolicy(
  envelope: ModelVaultEnvelope,
  tier: AgentModelTier,
  policy: TierFallbackPolicy | undefined,
): ModelVaultEnvelope {
  const nextPolicies = { ...(envelope.tiers?.fallbackPolicies ?? {}) };
  if (policy && (policy.candidates.length > 0 || policy.escalateToMain)) {
    nextPolicies[tier] = {
      candidates: policy.candidates.map((c) => ({ ...c })),
      ...(policy.escalateToMain !== undefined
        ? { escalateToMain: policy.escalateToMain }
        : {}),
    };
  } else {
    delete nextPolicies[tier];
  }

  return {
    ...envelope,
    tiers: {
      ...(envelope.tiers ?? {}),
      fallbackPolicies:
        Object.keys(nextPolicies).length > 0 ? nextPolicies : undefined,
    },
  };
}

export function buildLlmCatalogSnapshot(input: {
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  registry: LooiModelsRegistry;
  fetchedModels: ReadonlyMap<string, OnlineModel[]>;
  modelFetchErrors: ReadonlyMap<string, string>;
}): LlmCatalogSnapshot {
  const { envelope, catalog, registry, fetchedModels, modelFetchErrors } = input;
  const brandSpecs = catalog.getBrandSpecs();
  const customModelsMap = envelope.customModelsByProvider ?? {};
  const tiers: TieredModelBindings = envelope.tiers
    ? { ...envelope.tiers }
    : {};

  const brands: LlmBrandStatus[] = brandSpecs.map((brandSpec) => {
    const channels: LlmChannelStatus[] = brandSpec.channels.map((ch) => {
      const cred = envelope.credentials[ch.providerId];
      const hasApiKey = cred?.type === "api_key";
      const hasOAuth = cred?.type === "oauth";
      const oauthExpiresAt =
        cred?.type === "oauth" && typeof cred.expires === "number"
          ? cred.expires
          : null;

      const customIds = new Set(customModelsMap[ch.providerId] ?? []);
      const mainBinding = tiers.main;
      const activeIdOnChannel =
        mainBinding?.providerId === ch.providerId ? mainBinding.modelId : "";

      const visibleModels = new Map<string, { id: string; name: string }>();
      if (hasApiKey || hasOAuth) {
        for (const model of fetchedModels.get(ch.providerId) ?? []) {
          visibleModels.set(model.id, model);
        }
        if (!ch.onlineModelListOnly) {
          for (const model of registry.getModels(ch.providerId)) {
            if (!visibleModels.has(model.id)) {
              visibleModels.set(model.id, { id: model.id, name: model.name || model.id });
            }
          }
        }
        for (const id of customIds) {
          if (!visibleModels.has(id)) visibleModels.set(id, { id, name: id });
        }
        if (!ch.onlineModelListOnly && activeIdOnChannel && !visibleModels.has(activeIdOnChannel)) {
          visibleModels.set(activeIdOnChannel, {
            id: activeIdOnChannel,
            name: activeIdOnChannel,
          });
        }
      }

      const models: LlmModelItem[] = [...visibleModels.values()]
        .map((m) => {
          const known = registry.getModel(ch.providerId, m.id);
          return {
            id: m.id,
            name: m.name,
            reasoning: Boolean(known?.reasoning),
            contextWindow: known?.contextWindow ?? 32768,
            isCustom: customIds.has(m.id) || ch.providerId === "custom",
          };
        })
        .sort((a, b) => {
          const rank = (item: LlmModelItem) => {
            if (activeIdOnChannel && item.id === activeIdOnChannel) return 0;
            if (item.id === ch.defaultModelId) return 1;
            if (item.isCustom) return 2;
            return 3;
          };
          return rank(a) - rank(b);
        });

      const baseUrl =
        ch.providerId === "custom" ? (envelope.custom?.baseUrl ?? "") : ch.baseUrl;

      return {
        providerId: ch.providerId,
        label: ch.label,
        baseUrl,
        protocolLabel: ch.protocolLabel,
        authTypes: [...ch.authTypes] as Array<"api_key" | "oauth">,
        defaultModelId: ch.defaultModelId,
        hasApiKey,
        hasOAuth,
        oauthExpiresAt,
        models,
        modelsFetched: fetchedModels.has(ch.providerId),
        modelsError: modelFetchErrors.get(ch.providerId),
        ...(ch.onlineModelListOnly ? { onlineModelListOnly: true } : {}),
        ...(ch.pluginId ? { pluginId: ch.pluginId } : {}),
      };
    });

    const configured = channels.some((c) => c.hasApiKey || c.hasOAuth);

    return {
      brandId: brandSpec.brandId,
      label: brandSpec.label,
      shortLabel: brandSpec.shortLabel,
      configured,
      channels,
      ...(brandSpec.pluginId ? { pluginId: brandSpec.pluginId } : {}),
    };
  });

  const activeSource = tiers.main;
  let active: LlmCatalogSnapshot["active"] = null;
  if (activeSource) {
    let activeBrandId: LlmBrandId = "custom";
    for (const b of brandSpecs) {
      if (b.channels.some((c) => c.providerId === activeSource.providerId)) {
        activeBrandId = b.brandId;
        break;
      }
    }
    const storedCred = envelope.credentials[activeSource.providerId];
    const resolvedAuth =
      activeSource.authType === "oauth" ||
      (activeSource.authType !== "api_key" && storedCred?.type === "oauth")
        ? "oauth"
        : "api_key";
    active = {
      brandId: activeBrandId,
      providerId: activeSource.providerId,
      modelId: activeSource.modelId,
      authType: resolvedAuth,
    };
  }

  return {
    brands,
    active,
    tiers,
    custom: envelope.custom ?? {
      api: "openai-completions",
      baseUrl: "",
      modelId: "",
    },
  };
}

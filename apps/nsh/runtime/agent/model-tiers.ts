import {
  AGENT_MODEL_TIERS,
  createLooiModelsRegistry,
  isTierAutoFallbackEnabled,
  pickRecommendedModelForChannel,
  resolveTierExecutionPlan,
  TierResolutionError,
  type AgentModelTier,
  type AuthMethodKind,
  type LlmBrandId,
  type LlmChannelSpec,
  type ModelProviderCatalogRegistry,
  type ModelVaultEnvelope,
  type ResolvedTierSlot,
  type TieredModelBindings,
  type TierExecutionPlan,
  type TierFallbackPolicy,
  type TierModelBinding,
  type TierResolutionErrorDetail,
} from "@super-looi/runtime";

type LooiModelsRegistry = ReturnType<typeof createLooiModelsRegistry>;
import type { OnlineModel } from "../model-list.js";
import { isValidCustomEndpoint } from "./model-validation.js";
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

interface InstalledChannelEntry {
  brandId: string;
  brandLabel: string;
  brandShortLabel: string;
  channel: LlmChannelSpec;
  storedAuthType?: AuthMethodKind;
  connected: boolean;
  availableModelIds: string[];
}

export interface RecommendedTierContext {
  recommendedBindings: Partial<Record<AgentModelTier, TierModelBinding>>;
  recommendedPreviews: Partial<
    Record<AgentModelTier, NonNullable<ResolvedTierSlot["recommendedPreview"]>>
  >;
}

function collectInstalledChannelEntries(input: {
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  modelsRegistry: LooiModelsRegistry;
  fetchedModels?: ReadonlyMap<string, OnlineModel[]>;
}): InstalledChannelEntry[] {
  const entries: InstalledChannelEntry[] = [];
  for (const brand of input.catalog.getBrandSpecs()) {
    for (const channel of brand.channels) {
      const storedAuthType = inferStoredAuthType(input.envelope, channel.providerId);
      const connected =
        channel.providerId === "custom"
          ? Boolean(storedAuthType && isValidCustomEndpoint(input.envelope.custom))
          : Boolean(storedAuthType);

      const modelIds: string[] = [];
      const seen = new Set<string>();
      const pushId = (id: string | undefined) => {
        const trimmed = id?.trim();
        if (!trimmed || seen.has(trimmed)) return;
        seen.add(trimmed);
        modelIds.push(trimmed);
      };
      for (const m of input.fetchedModels?.get(channel.providerId) ?? []) {
        pushId(m.id);
      }
      if (!channel.onlineModelListOnly) {
        for (const m of input.modelsRegistry.getModels(channel.providerId)) {
          pushId(m.id);
        }
      }
      for (const customId of input.envelope.customModelsByProvider?.[channel.providerId] ?? []) {
        pushId(customId);
      }
      if (channel.providerId === "custom") {
        pushId(input.envelope.custom?.modelId);
      }

      entries.push({
        brandId: brand.brandId,
        brandLabel: brand.label,
        brandShortLabel: brand.shortLabel || brand.label,
        channel,
        storedAuthType,
        connected,
        availableModelIds: modelIds,
      });
    }
  }
  return entries;
}

function isCompatibleConnectedBinding(
  entry: InstalledChannelEntry | undefined,
  binding: TierModelBinding | undefined,
): entry is InstalledChannelEntry {
  if (!entry || !entry.connected || !binding) return false;
  if (!binding.authType) return true;
  return entry.storedAuthType === binding.authType;
}

export function resolveRecommendedTierContext(input: {
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  modelsRegistry: LooiModelsRegistry;
  fetchedModels?: ReadonlyMap<string, OnlineModel[]>;
}): RecommendedTierContext {
  const entries = collectInstalledChannelEntries(input);
  const byProvider = new Map(entries.map((entry) => [entry.channel.providerId, entry]));
  const connected = entries.filter((entry) => entry.connected);

  let anchor: InstalledChannelEntry | undefined;
  const tiers = input.envelope.tiers;
  for (const tier of AGENT_MODEL_TIERS) {
    const bound = tiers?.[tier];
    if (!bound) continue;
    const candidate = byProvider.get(bound.providerId);
    if (isCompatibleConnectedBinding(candidate, bound)) {
      anchor = candidate;
      break;
    }
  }
  if (!anchor) {
    anchor = connected[0];
  }

  const recommendedBindings: Partial<Record<AgentModelTier, TierModelBinding>> = {};
  if (anchor) {
    if (anchor.channel.providerId === "custom") {
      const customModelId = input.envelope.custom?.modelId?.trim();
      if (customModelId) {
        recommendedBindings.main = {
          providerId: "custom",
          modelId: customModelId,
          authType: "api_key",
        };
      }
    } else {
      for (const tier of AGENT_MODEL_TIERS) {
        const modelId = pickRecommendedModelForChannel(
          {
            providerId: anchor.channel.providerId,
            brandLabel: anchor.brandShortLabel,
            defaultModelId: anchor.channel.defaultModelId,
            recommendedModels: anchor.channel.recommendedModels,
            onlineModelListOnly: anchor.channel.onlineModelListOnly,
            availableModelIds: anchor.availableModelIds,
            authType: anchor.storedAuthType,
          },
          tier,
        );
        if (modelId) {
          recommendedBindings[tier] = {
            providerId: anchor.channel.providerId,
            modelId,
            ...(anchor.storedAuthType ? { authType: anchor.storedAuthType } : {}),
          };
        }
      }
    }
  }

  const recommendedPreviews: Partial<
    Record<AgentModelTier, NonNullable<ResolvedTierSlot["recommendedPreview"]>>
  > = {};
  if (connected.length === 0) {
    const previewEntry = entries.find((entry) => entry.channel.providerId !== "custom");
    if (previewEntry) {
      for (const tier of AGENT_MODEL_TIERS) {
        const modelId = pickRecommendedModelForChannel(
          {
            providerId: previewEntry.channel.providerId,
            brandLabel: previewEntry.brandShortLabel,
            defaultModelId: previewEntry.channel.defaultModelId,
            recommendedModels: previewEntry.channel.recommendedModels,
            onlineModelListOnly: false,
            availableModelIds: previewEntry.availableModelIds,
          },
          tier,
        );
        if (modelId) {
          recommendedPreviews[tier] = {
            providerId: previewEntry.channel.providerId,
            brandLabel: previewEntry.brandShortLabel,
            modelId,
          };
        }
      }
    }
  }

  return { recommendedBindings, recommendedPreviews };
}

export function resolveTierPlanFromEnvelope(input: {
  tier: AgentModelTier;
  override?: TierModelBinding;
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  modelsRegistry: LooiModelsRegistry;
  fetchedModels?: ReadonlyMap<string, OnlineModel[]>;
  recommendedContext?: RecommendedTierContext;
}): TierExecutionPlan {
  const recContext =
    input.recommendedContext ??
    resolveRecommendedTierContext({
      envelope: input.envelope,
      catalog: input.catalog,
      modelsRegistry: input.modelsRegistry,
      fetchedModels: input.fetchedModels,
    });
  return resolveTierExecutionPlan({
    tier: input.tier,
    bindings: input.envelope.tiers,
    recommendedBindings: recContext.recommendedBindings,
    override: input.override,
    registry: input.modelsRegistry,
    getStoredAuthType: (providerId) =>
      inferStoredAuthType(input.envelope, providerId),
    getProviderPluginHint: (providerId) => {
      const meta = input.envelope.providerMetadata?.[providerId];
      if (meta?.pluginId) {
        return {
          pluginId: meta.pluginId,
          displayName: meta.brandLabel ?? meta.channelLabel,
        };
      }
      const spec = input.catalog.getProviderSpec(providerId);
      return spec?.pluginId
        ? {
            pluginId: spec.pluginId,
            displayName: spec.brandLabel,
          }
        : undefined;
    },
  });
}

function collectProviderTierUsages(
  envelope: ModelVaultEnvelope,
  catalog?: ModelProviderCatalogRegistry,
  modelsRegistry?: LooiModelsRegistry,
  fetchedModels?: ReadonlyMap<string, OnlineModel[]>,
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

  if (catalog && modelsRegistry) {
    const rec = resolveRecommendedTierContext({
      envelope,
      catalog,
      modelsRegistry,
      fetchedModels,
    });
    for (const tier of AGENT_MODEL_TIERS) {
      if (!envelope.tiers?.[tier]) {
        mark(rec.recommendedBindings[tier]?.providerId, tier);
      }
    }
  }
  return map;
}

export function getAffectedTiersForPlugin(
  pluginId: string,
  envelope: ModelVaultEnvelope,
  catalog: ModelProviderCatalogRegistry,
  modelsRegistry?: LooiModelsRegistry,
  fetchedModels?: ReadonlyMap<string, OnlineModel[]>,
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

  const tierUsages = collectProviderTierUsages(
    envelope,
    catalog,
    modelsRegistry,
    fetchedModels,
  );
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
  const autoEnabled = isTierAutoFallbackEnabled(policy);
  if (policy && (policy.candidates.length > 0 || !autoEnabled)) {
    nextPolicies[tier] = {
      candidates: policy.candidates.map((c) => ({ ...c })),
      ...(policy.autoFallback !== undefined
        ? { autoFallback: policy.autoFallback }
        : {}),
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

function serializeChannelRecommendedModels(
  spec: LlmChannelSpec["recommendedModels"],
): Partial<Record<AgentModelTier, string[]>> | undefined {
  if (!spec) return undefined;
  const out: Partial<Record<AgentModelTier, string[]>> = {};
  for (const tier of AGENT_MODEL_TIERS) {
    const list = spec[tier];
    if (list && list.length > 0) {
      out[tier] = [...list];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveSnapshotTierSlots(input: {
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  registry: LooiModelsRegistry;
  fetchedModels: ReadonlyMap<string, OnlineModel[]>;
  recommendedContext: RecommendedTierContext;
}): Record<AgentModelTier, ResolvedTierSlot> {
  const slots = {} as Record<AgentModelTier, ResolvedTierSlot>;
  for (const tier of AGENT_MODEL_TIERS) {
    const explicitBinding = input.envelope.tiers?.[tier];
    const preview = input.recommendedContext.recommendedPreviews[tier];
    try {
      const plan = resolveTierPlanFromEnvelope({
        tier,
        envelope: input.envelope,
        catalog: input.catalog,
        modelsRegistry: input.registry,
        fetchedModels: input.fetchedModels,
        recommendedContext: input.recommendedContext,
      });
      const lead = plan.candidates[0];
      const leadBinding: TierModelBinding | undefined = lead
        ? {
            providerId: lead.providerId,
            modelId: lead.modelId,
            ...(lead.authType ? { authType: lead.authType } : {}),
          }
        : undefined;
      const source: ResolvedTierSlot["source"] =
        lead?.routingSource === "auto-tier"
          ? "explicit"
          : lead?.routingSource === "provider-recommended"
            ? "recommended"
            : "fallback";
      const explicitUnavailable = Boolean(explicitBinding && source !== "explicit");
      slots[tier] = {
        tier,
        ...(leadBinding ? { binding: leadBinding, source } : {}),
        ...(explicitUnavailable ? { explicitUnavailable: true } : {}),
        ...(explicitUnavailable && plan.skippedDetails[0]
          ? { unavailableDetail: plan.skippedDetails[0] }
          : {}),
      };
    } catch (error) {
      let unavailableDetail: TierResolutionErrorDetail | undefined;
      if (error instanceof TierResolutionError && error.code !== "TIER_NOT_CONFIGURED") {
        unavailableDetail = {
          stage: error.stage,
          code: error.code,
          reason: error.reason,
          ...(error.providerId ? { providerId: error.providerId } : {}),
          ...(error.modelId ? { modelId: error.modelId } : {}),
          ...(error.authType ? { authType: error.authType } : {}),
        };
      }
      slots[tier] = {
        tier,
        ...(explicitBinding ? { explicitUnavailable: true } : {}),
        ...(unavailableDetail ? { unavailableDetail } : {}),
        ...(!explicitBinding && preview ? { recommendedPreview: preview } : {}),
      };
    }
  }
  return slots;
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
  const recommendedContext = resolveRecommendedTierContext({
    envelope,
    catalog,
    modelsRegistry: registry,
    fetchedModels,
  });
  const resolvedTiers = resolveSnapshotTierSlots({
    envelope,
    catalog,
    registry,
    fetchedModels,
    recommendedContext,
  });

  const effectiveMain = resolvedTiers.main.binding;

  const brands: LlmBrandStatus[] = brandSpecs.map((brandSpec) => {
    const channels: LlmChannelStatus[] = brandSpec.channels.map((ch) => {
      const cred = envelope.credentials[ch.providerId];
      const hasApiKey = cred?.type === "api_key";
      const hasOAuth = cred?.type === "oauth";
      const oauthExpiresAt =
        cred?.type === "oauth" && typeof cred.expires === "number"
          ? cred.expires
          : null;
      const oauthAutoRefresh =
        cred?.type === "oauth" &&
        typeof cred.refresh === "string" &&
        cred.refresh.trim().length > 0;

      const customIds = new Set(customModelsMap[ch.providerId] ?? []);
      const activeIdOnChannel =
        effectiveMain?.providerId === ch.providerId ? effectiveMain.modelId : "";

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

      const recommendedSet = new Set<string>();
      for (const tier of AGENT_MODEL_TIERS) {
        for (const recId of ch.recommendedModels?.[tier] ?? []) {
          recommendedSet.add(recId);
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
            if (recommendedSet.has(item.id)) return 2;
            if (item.isCustom) return 3;
            return 4;
          };
          return rank(a) - rank(b);
        });

      const baseUrl =
        ch.providerId === "custom" ? (envelope.custom?.baseUrl ?? "") : ch.baseUrl;
      const serializedRecs = serializeChannelRecommendedModels(ch.recommendedModels);

      return {
        providerId: ch.providerId,
        label: ch.label,
        baseUrl,
        protocolLabel: ch.protocolLabel,
        authTypes: [...ch.authTypes] as Array<"api_key" | "oauth">,
        defaultModelId: ch.defaultModelId,
        ...(serializedRecs ? { recommendedModels: serializedRecs } : {}),
        hasApiKey,
        hasOAuth,
        oauthExpiresAt,
        ...(oauthAutoRefresh ? { oauthAutoRefresh: true } : {}),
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

  const activeSource = effectiveMain;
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
    resolvedTiers,
    custom: envelope.custom ?? {
      api: "openai-completions",
      baseUrl: "",
      modelId: "",
    },
  };
}

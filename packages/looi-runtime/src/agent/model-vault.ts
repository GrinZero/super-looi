import { randomUUID } from "node:crypto";
import type { AuthType, Credential } from "@earendil-works/pi-ai";
import {
  resolveProviderPluginHint,
  type CompatibleApiProtocol,
  type ModelProviderCatalogRegistry,
} from "./provider-catalog.js";
import type {
  AuthMethodKind,
  TierFallbackPolicyMap,
  TierModelBinding,
  TieredModelBindings,
} from "./tiered-models.js";

export interface CustomEndpointConfig {
  api: CompatibleApiProtocol;
  baseUrl: string;
  modelId: string;
}

export interface ActiveLlmSelection {
  providerId: string;
  modelId: string;
  authType: AuthType;
}

export interface StoredProviderMetadata {
  providerId: string;
  brandId?: string;
  brandLabel?: string;
  channelLabel?: string;
  pluginId?: string;
}

export interface ModelVaultEnvelope {
  version: 2 | 3;
  deviceId: string;
  conversationId: string;
  active?: ActiveLlmSelection;
  tiers?: TieredModelBindings;
  providerMetadata?: Record<string, StoredProviderMetadata>;
  custom?: CustomEndpointConfig;
  customModelsByProvider?: Record<string, string[]>;
  credentials: Record<string, Credential>;
  /** Mirror fields for legacy compatibility checks (e.g. JSON.parse(saved).model). */
  baseUrl?: string;
  model?: string;
}

function normalizeBinding(raw: unknown): TierModelBinding | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const providerId =
    typeof obj.providerId === "string" ? obj.providerId.trim() : "";
  const modelId = typeof obj.modelId === "string" ? obj.modelId.trim() : "";
  if (!providerId || !modelId) return undefined;
  const authType =
    obj.authType === "api_key" ||
    obj.authType === "oauth" ||
    obj.authType === "custom"
      ? (obj.authType as AuthMethodKind)
      : undefined;
  return authType ? { providerId, modelId, authType } : { providerId, modelId };
}

function normalizeFallbackPolicies(
  raw: unknown,
): TierFallbackPolicyMap | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: TierFallbackPolicyMap = {};
  const obj = raw as Record<string, unknown>;
  for (const tier of ["main", "subagent", "small"] as const) {
    const entry = obj[tier];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const entryObj = entry as Record<string, unknown>;
    const candidates = Array.isArray(entryObj.candidates)
      ? entryObj.candidates
          .map(normalizeBinding)
          .filter((item): item is TierModelBinding => item !== undefined)
      : [];
    const escalateToMain =
      typeof entryObj.escalateToMain === "boolean"
        ? entryObj.escalateToMain
        : undefined;
    out[tier] = {
      candidates,
      ...(escalateToMain !== undefined ? { escalateToMain } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeTiers(raw: unknown): TieredModelBindings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const main = normalizeBinding(obj.main);
  const subagent = normalizeBinding(obj.subagent);
  const small = normalizeBinding(obj.small);
  const fallbackPolicies = normalizeFallbackPolicies(obj.fallbackPolicies);
  const result: TieredModelBindings = {};
  if (main) result.main = main;
  if (subagent) result.subagent = subagent;
  if (small) result.small = small;
  if (fallbackPolicies) result.fallbackPolicies = fallbackPolicies;
  return result;
}

function inferCredentialAuthType(
  credential: Credential | undefined,
): AuthMethodKind | undefined {
  if (!credential) return undefined;
  return credential.type === "oauth" ? "oauth" : "api_key";
}

export function enrichProviderMetadata(
  existing: Record<string, StoredProviderMetadata> | undefined,
  credentials: Record<string, Credential>,
  active: ActiveLlmSelection | undefined,
  tiers: TieredModelBindings | undefined,
  customModelsByProvider: Record<string, string[]> | undefined,
): Record<string, StoredProviderMetadata> | undefined {
  const out: Record<string, StoredProviderMetadata> = existing
    ? { ...existing }
    : {};
  const providerIds = new Set<string>(Object.keys(credentials));
  if (active?.providerId) providerIds.add(active.providerId);
  if (tiers?.main?.providerId) providerIds.add(tiers.main.providerId);
  if (tiers?.subagent?.providerId) providerIds.add(tiers.subagent.providerId);
  if (tiers?.small?.providerId) providerIds.add(tiers.small.providerId);
  for (const tier of ["main", "subagent", "small"] as const) {
    for (const cand of tiers?.fallbackPolicies?.[tier]?.candidates ?? []) {
      if (cand.providerId) providerIds.add(cand.providerId);
    }
  }
  for (const pid of Object.keys(customModelsByProvider ?? {})) {
    providerIds.add(pid);
  }

  for (const providerId of providerIds) {
    if (!providerId || providerId === "custom") continue;
    if (out[providerId]) continue;
    const hint = resolveProviderPluginHint(providerId);
    if (hint) {
      out[providerId] = {
        providerId,
        brandId: hint.brandId,
        brandLabel: hint.brandLabel,
        channelLabel: hint.channelLabel,
        pluginId: hint.pluginId,
      };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseModelVaultEnvelope(
  raw: string,
  createIds?: { deviceId?: () => string; conversationId?: () => string },
): ModelVaultEnvelope {
  const genDeviceId = () => createIds?.deviceId?.() ?? randomUUID();
  const genConversationId = () =>
    createIds?.conversationId?.() ?? `session_${randomUUID()}`;

  let parsed: any;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      version: 3,
      deviceId: genDeviceId(),
      conversationId: genConversationId(),
      credentials: {},
    };
  }

  if (parsed.version === 2 || parsed.version === 3) {
    const credentials: Record<string, Credential> =
      parsed.credentials &&
      typeof parsed.credentials === "object" &&
      !Array.isArray(parsed.credentials)
        ? { ...parsed.credentials }
        : {};
    const active: ActiveLlmSelection | undefined =
      parsed.active && typeof parsed.active === "object"
        ? { ...parsed.active }
        : undefined;
    const custom: CustomEndpointConfig | undefined =
      parsed.custom && typeof parsed.custom === "object"
        ? { ...parsed.custom }
        : undefined;
    const customModelsByProvider: Record<string, string[]> | undefined =
      parsed.customModelsByProvider &&
      typeof parsed.customModelsByProvider === "object"
        ? { ...parsed.customModelsByProvider }
        : undefined;

    const existingTiers = normalizeTiers(parsed.tiers);
    let tiers: TieredModelBindings | undefined = existingTiers;
    if (
      parsed.version === 2 &&
      !existingTiers?.main &&
      active?.providerId &&
      active?.modelId
    ) {
      tiers = {
        ...(existingTiers ?? {}),
        main: {
          providerId: active.providerId,
          modelId: active.modelId,
          authType:
            active.authType ?? inferCredentialAuthType(credentials[active.providerId]),
        },
      };
    }

    const rawMeta =
      parsed.providerMetadata &&
      typeof parsed.providerMetadata === "object" &&
      !Array.isArray(parsed.providerMetadata)
        ? (parsed.providerMetadata as Record<string, StoredProviderMetadata>)
        : undefined;
    const providerMetadata = enrichProviderMetadata(
      rawMeta,
      credentials,
      active,
      tiers,
      customModelsByProvider,
    );

    return {
      version: 3,
      deviceId:
        typeof parsed.deviceId === "string" && parsed.deviceId
          ? parsed.deviceId
          : genDeviceId(),
      conversationId:
        typeof parsed.conversationId === "string" && parsed.conversationId
          ? parsed.conversationId
          : genConversationId(),
      credentials,
      active,
      tiers,
      providerMetadata,
      custom,
      customModelsByProvider,
      baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : undefined,
      model: typeof parsed.model === "string" ? parsed.model : undefined,
    };
  }

  // Legacy v1 configuration migration
  const conversationId =
    typeof parsed.conversationId === "string" && parsed.conversationId.trim()
      ? parsed.conversationId.trim()
      : genConversationId();

  const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "";
  const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";

  const credentials: Record<string, Credential> = {};
  let custom: CustomEndpointConfig | undefined = undefined;
  let active: ActiveLlmSelection | undefined = undefined;
  let tiers: TieredModelBindings | undefined = undefined;

  if (baseUrl || model) {
    custom = {
      api: "openai-completions",
      baseUrl,
      modelId: model,
    };
  }

  if (apiKey) {
    credentials.custom = {
      type: "api_key",
      key: apiKey,
    };
  }

  if (baseUrl && model && apiKey) {
    active = {
      providerId: "custom",
      modelId: model,
      authType: "api_key",
    };
    tiers = {
      main: {
        providerId: "custom",
        modelId: model,
        authType: "api_key",
      },
    };
  }

  return {
    version: 3,
    deviceId: genDeviceId(),
    conversationId,
    credentials,
    custom,
    active,
    tiers,
    baseUrl: baseUrl || undefined,
    model: model || undefined,
  };
}

export function serializeModelVaultEnvelope(
  envelope: ModelVaultEnvelope,
  catalog?: ModelProviderCatalogRegistry,
): string {
  const mainBinding = envelope.tiers?.main ?? envelope.active;
  const activeModel = mainBinding?.modelId ?? envelope.custom?.modelId ?? "";
  const activeBaseUrl =
    (mainBinding?.providerId === "custom"
      ? envelope.custom?.baseUrl
      : catalog?.resolveBaseUrl(mainBinding?.providerId) ??
        envelope.baseUrl) ??
    envelope.custom?.baseUrl ??
    "";

  const providerMetadata = enrichProviderMetadata(
    envelope.providerMetadata,
    envelope.credentials,
    envelope.active,
    envelope.tiers,
    envelope.customModelsByProvider,
  );

  const serialized: ModelVaultEnvelope = {
    ...envelope,
    version: 3,
    providerMetadata,
    model: activeModel,
    baseUrl: activeBaseUrl,
  };
  return JSON.stringify(serialized);
}

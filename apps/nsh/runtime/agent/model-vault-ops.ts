import {
  type CustomEndpointConfig,
  type LlmChannelSpec,
  type ModelProviderCatalogRegistry,
  type ModelVaultEnvelope,
} from "@super-looi/runtime/agent/llm-providers";
import {
  AGENT_MODEL_TIERS,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TierModelBinding,
} from "@super-looi/runtime/agent/tiered-models";
import { fetchOnlineModels, type OnlineModel } from "../model-list.js";
import {
  applyClearTierModel,
  applySetTierFallbackPolicy,
  applySetTierModel,
} from "./model-tiers.js";
import { validateCustomEndpoint } from "./model-validation.js";
import type { LlmModelStreamConfig } from "./types.js";

export type Credential = ModelVaultEnvelope["credentials"][string];

/**
 * Resolves the concrete credential and endpoint stream configuration for a model candidate.
 */
export function buildCandidateStreamConfig(input: {
  envelope: ModelVaultEnvelope;
  catalog: ModelProviderCatalogRegistry;
  registry: LlmModelStreamConfig["modelsRegistry"];
  candidate: Pick<ResolvedModelCandidate, "providerId" | "modelId">;
}): LlmModelStreamConfig {
  const cred = input.envelope.credentials[input.candidate.providerId];
  let apiKey: string | undefined;
  if (cred?.type === "api_key" && cred.key) {
    apiKey = cred.key;
  } else if (cred?.type === "oauth") {
    const oauth = cred as unknown as { access?: string };
    if (oauth.access) apiKey = oauth.access;
  }
  const baseUrl =
    input.candidate.providerId === "custom"
      ? input.envelope.custom?.baseUrl
      : input.catalog.resolveBaseUrl(input.candidate.providerId);
  return {
    modelsRegistry: input.registry,
    providerId: input.candidate.providerId,
    model: input.candidate.modelId,
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

/**
 * Collects all stored secrets >= 4 chars for redaction in logs and telemetry.
 */
export function collectVaultSecrets(envelope: ModelVaultEnvelope): string[] {
  const secrets: string[] = [];
  for (const cred of Object.values(envelope.credentials)) {
    if (!cred) continue;
    if (cred.type === "api_key" && cred.key && cred.key.length >= 4) {
      secrets.push(cred.key);
    } else if (cred.type === "oauth") {
      const oauth = cred as unknown as { access?: string; refresh?: string };
      if (oauth.access && oauth.access.length >= 4) secrets.push(oauth.access);
      if (oauth.refresh && oauth.refresh.length >= 4) secrets.push(oauth.refresh);
    }
  }
  return secrets;
}

/**
 * Records a user-specified model ID under `customModelsByProvider` when not present
 * in static plugin models or fetched online models.
 */
export function recordCustomProviderModelIfUnknown(
  draft: ModelVaultEnvelope,
  providerId: string,
  modelId: string,
  isKnownModel: boolean,
  fetchedModels: ReadonlyMap<string, OnlineModel[]>,
): void {
  if (
    providerId === "custom" ||
    isKnownModel ||
    fetchedModels.get(providerId)?.some((model) => model.id === modelId)
  ) {
    return;
  }
  draft.customModelsByProvider ??= {};
  draft.customModelsByProvider[providerId] ??= [];
  if (!draft.customModelsByProvider[providerId].includes(modelId)) {
    draft.customModelsByProvider[providerId].push(modelId);
  }
}

/**
 * Checks whether removing credentials for `providerId` impacts the active main tier.
 */
export function doesRemovingCredentialAffectMain(
  envelope: ModelVaultEnvelope,
  providerId: string,
): boolean {
  return !envelope.tiers?.main || envelope.tiers.main.providerId === providerId;
}

/**
 * Removes stored credentials for `providerId` and clears any tier bindings referencing it.
 */
export function applyRemoveCredentialMutation(
  draft: ModelVaultEnvelope,
  providerId: string,
  nextConversationId?: string,
): ModelVaultEnvelope {
  delete draft.credentials[providerId];
  let nextDraft = draft;
  for (const tier of AGENT_MODEL_TIERS) {
    if (nextDraft.tiers?.[tier]?.providerId === providerId) {
      nextDraft = applyClearTierModel(nextDraft, tier);
    }
    const existingPolicy = nextDraft.tiers?.fallbackPolicies?.[tier];
    if (existingPolicy?.candidates.some((c) => c.providerId === providerId)) {
      nextDraft = applySetTierFallbackPolicy(nextDraft, tier, {
        ...existingPolicy,
        candidates: existingPolicy.candidates.filter((c) => c.providerId !== providerId),
      });
    }
  }
  if (nextConversationId) {
    nextDraft.conversationId = nextConversationId;
  }
  return nextDraft;
}

/**
 * Builds model-list probe headers for a provider, honoring Anthropic `x-api-key`
 * for `anthropic-messages` custom endpoints and `Authorization: Bearer` for OpenAI-compatible endpoints.
 */
export function buildModelListAuthHeaders(input: {
  providerId: string;
  apiKey?: string;
  customApi?: CustomEndpointConfig["api"];
  baseHeaders?: Record<string, string | null | undefined>;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.baseHeaders ?? {})) {
    if (value !== null && value !== undefined) headers[name] = value;
  }
  if (input.apiKey) {
    if (input.providerId === "custom" && input.customApi === "anthropic-messages") {
      headers["x-api-key"] = input.apiKey;
      headers["anthropic-version"] ??= "2023-06-01";
    } else {
      headers.Authorization = `Bearer ${input.apiKey}`;
    }
  }
  return headers;
}

/**
 * Fetches online models for a configured provider channel using registry credentials.
 */
export async function fetchOnlineModelsForProvider(input: {
  providerId: string;
  envelope: ModelVaultEnvelope;
  channel: LlmChannelSpec;
  registry: LlmModelStreamConfig["modelsRegistry"];
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<OnlineModel[] | undefined> {
  const credential = input.envelope.credentials[input.providerId];
  if (!credential) return undefined;
  const auth = await input.registry.getAuth(input.providerId, { signal: input.signal });
  if (!auth) throw new Error("@looi:runtimeConnectAModelServiceFirst");
  const headers = buildModelListAuthHeaders({
    providerId: input.providerId,
    apiKey: auth.auth.apiKey,
    customApi: input.providerId === "custom" ? input.envelope.custom?.api : undefined,
    baseHeaders: auth.auth.headers,
  });
  const baseUrl =
    input.providerId === "custom"
      ? input.envelope.custom?.baseUrl
      : input.channel.modelListBaseUrl ?? input.channel.baseUrl;
  if (!baseUrl) return undefined;
  const knownChatIds =
    input.providerId !== "custom" && credential.type === "api_key"
      ? new Set(input.registry.getModels(input.providerId).map((m) => m.id))
      : undefined;
  return await fetchOnlineModels(baseUrl, headers, {
    knownChatIds,
    signal: input.signal,
    fetcher: input.fetcher,
  });
}

/**
 * Probes online models for draft or stored credentials without mutating the vault.
 */
export async function probeOnlineModelsForCredentials(input: {
  providerId: string;
  nextCred: Credential;
  validatedCustom?: CustomEndpointConfig;
  channel: LlmChannelSpec;
  registry: LlmModelStreamConfig["modelsRegistry"];
  hasDraftApiKey: boolean;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<OnlineModel[]> {
  let headers: Record<string, string>;
  if (input.nextCred.type === "api_key") {
    headers = buildModelListAuthHeaders({
      providerId: input.providerId,
      apiKey: input.nextCred.key,
      customApi: input.validatedCustom?.api,
    });
  } else {
    const auth = await input.registry.getAuth(input.providerId, { signal: input.signal });
    if (!auth) throw new Error("@looi:runtimeConnectAModelServiceFirst");
    headers = buildModelListAuthHeaders({
      providerId: input.providerId,
      apiKey: auth.auth.apiKey,
      customApi: input.validatedCustom?.api,
      baseHeaders: auth.auth.headers,
    });
  }
  const baseUrl =
    input.providerId === "custom"
      ? input.validatedCustom?.baseUrl
      : input.channel.modelListBaseUrl ?? input.channel.baseUrl;
  if (!baseUrl) {
    throw new Error("@looi:runtimeCustomEndpointSettingsAreIncomplete");
  }
  const knownChatIds =
    input.providerId !== "custom" && input.nextCred.type === "api_key"
      ? new Set(input.registry.getModels(input.providerId).map((m) => m.id))
      : undefined;
  return await fetchOnlineModels(baseUrl, headers, {
    knownChatIds,
    signal: input.signal,
    fetcher: input.fetcher,
  });
}

/**
 * Shared vault mutation for selecting or binding a model onto an agent runtime tier.
 */
export function applyTierBindingMutation(input: {
  draft: ModelVaultEnvelope;
  tier: AgentModelTier;
  binding: TierModelBinding;
  isKnownModel: boolean;
  fetchedModels: ReadonlyMap<string, OnlineModel[]>;
  catalog: ModelProviderCatalogRegistry;
  nextConversationId?: string;
  syncCustomModelId?: boolean;
}): ModelVaultEnvelope {
  const { draft, tier, binding, isKnownModel, fetchedModels, catalog } = input;
  recordCustomProviderModelIfUnknown(draft, binding.providerId, binding.modelId, isKnownModel, fetchedModels);
  if (input.syncCustomModelId && binding.providerId === "custom" && draft.custom) {
    draft.custom.modelId = binding.modelId;
  }
  if (input.nextConversationId) {
    draft.conversationId = input.nextConversationId;
  }
  return applySetTierModel(draft, tier, binding, catalog);
}

/**
 * Validates and prepares the credential and target model ID for saveApiKey.
 */
export function prepareSaveApiKeyInput(input: {
  providerId: string;
  apiKey?: string;
  modelId?: string;
  custom?: CustomEndpointConfig;
  channel: LlmChannelSpec;
  existingCred?: Credential;
}): {
  nextCred: Credential;
  validatedCustom?: CustomEndpointConfig;
  targetModelId: string;
} {
  const validatedCustom =
    input.providerId === "custom" ? validateCustomEndpoint(input.custom) : undefined;
  let nextCred: Credential;
  const trimmedKey = input.apiKey?.trim();
  if (trimmedKey) {
    if (trimmedKey.length > 8192) throw new Error("@looi:runtimeApiKeyIsTooLong");
    nextCred = { type: "api_key", key: trimmedKey };
  } else if (input.existingCred) {
    nextCred = input.existingCred;
  } else {
    throw new Error("@looi:runtimeEnterAnApiKey");
  }
  const targetModelId =
    input.modelId?.trim() ||
    (input.providerId === "custom" ? validatedCustom?.modelId : "") ||
    input.channel.recommendedModels?.main?.[0] ||
    input.channel.defaultModelId;
  if (!targetModelId) throw new Error("@looi:runtimeSelectOrEnterAModelId");
  return { nextCred, validatedCustom, targetModelId };
}




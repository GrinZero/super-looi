import {
  resolveProviderBaseUrl,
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
 * Computes the summarized connection fields for legacy status displays.
 */
export function computeConfigurationSummary(
  envelope: ModelVaultEnvelope,
  catalog: ModelProviderCatalogRegistry,
): { baseUrl: string; model: string; hasKey: boolean } {
  const active = envelope.tiers?.main ?? envelope.active;
  if (active) {
    const providerId = active.providerId;
    const baseUrl =
      providerId === "custom"
        ? (envelope.custom?.baseUrl ?? "")
        : (resolveProviderBaseUrl(providerId, catalog) ??
          envelope.custom?.baseUrl ??
          "");
    return {
      baseUrl,
      model: active.modelId ?? "",
      hasKey: Boolean(envelope.credentials[providerId]),
    };
  }
  return {
    baseUrl: envelope.custom?.baseUrl ?? "",
    model: envelope.custom?.modelId ?? "",
    hasKey: Boolean(envelope.credentials["custom"]),
  };
}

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
 * Applies legacy single-endpoint configuration to all three runtime tiers so
 * existing callers configuring only `{ baseUrl, model, apiKey }` keep working.
 */
export function applyLegacyConfigMutation(
  draft: ModelVaultEnvelope,
  input: { baseUrl: string; model: string; apiKey: string; conversationId: string },
  catalog: ModelProviderCatalogRegistry,
): ModelVaultEnvelope {
  const withMain = applySetTierModel(
    {
      ...draft,
      conversationId: input.conversationId,
      custom: {
        api: draft.custom?.api ?? "openai-completions",
        baseUrl: input.baseUrl,
        modelId: input.model,
      },
      credentials: {
        ...draft.credentials,
        custom: {
          type: "api_key",
          key: input.apiKey,
        },
      },
    },
    "main",
    {
      providerId: "custom",
      modelId: input.model,
      authType: "api_key",
    },
    catalog,
  );
  const withSubPolicy = applySetTierFallbackPolicy(withMain, "subagent", {
    candidates: [],
    escalateToMain: true,
  });
  return applySetTierFallbackPolicy(withSubPolicy, "small", {
    candidates: [],
    escalateToMain: true,
  });
}

/**
 * Checks whether removing credentials for `providerId` impacts the active main tier.
 */
export function doesRemovingCredentialAffectMain(
  envelope: ModelVaultEnvelope,
  providerId: string,
): boolean {
  return (
    envelope.active?.providerId === providerId ||
    envelope.tiers?.main?.providerId === providerId
  );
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
  }
  if (nextDraft.active?.providerId === providerId) {
    const main = nextDraft.tiers?.main;
    nextDraft.active = main
      ? {
          providerId: main.providerId,
          modelId: main.modelId,
          authType: main.authType === "oauth" ? "oauth" : "api_key",
        }
      : undefined;
  }
  if (nextConversationId) {
    nextDraft.conversationId = nextConversationId;
  }
  return nextDraft;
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
}): Promise<OnlineModel[] | undefined> {
  const credential = input.envelope.credentials[input.providerId];
  if (!credential) return undefined;
  const auth = await input.registry.getAuth(input.providerId, { signal: input.signal });
  if (!auth) throw new Error("@looi:runtimeConnectAModelServiceFirst");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(auth.auth.headers ?? {})) {
    if (value !== null) headers[name] = value;
  }
  if (auth.auth.apiKey) headers.Authorization = `Bearer ${auth.auth.apiKey}`;
  const baseUrl =
    input.providerId === "custom"
      ? input.envelope.custom?.baseUrl
      : input.channel.modelListBaseUrl ?? input.channel.baseUrl;
  if (!baseUrl) return undefined;
  const knownChatIds =
    credential.type === "api_key"
      ? new Set(input.registry.getModels(input.providerId).map((m) => m.id))
      : undefined;
  return await fetchOnlineModels(baseUrl, headers, { knownChatIds, signal: input.signal });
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
    input.channel.defaultModelId;
  if (!targetModelId) throw new Error("@looi:runtimeSelectOrEnterAModelId");
  return { nextCred, validatedCustom, targetModelId };
}

/**
 * Reuses stored custom API key if legacy endpoint shares origin and new key is empty.
 */
export function resolveLegacyInputWithExistingKey(
  prevEnvelope: ModelVaultEnvelope,
  input: { baseUrl: string; model: string; apiKey: string },
): { baseUrl: string; model: string; apiKey: string } {
  if (input.apiKey) return input;
  const existingCustomKey =
    prevEnvelope.credentials.custom?.type === "api_key"
      ? (prevEnvelope.credentials.custom.key ?? "")
      : "";
  let sameOrigin = false;
  if (prevEnvelope.custom?.baseUrl && existingCustomKey) {
    try {
      sameOrigin = new URL(input.baseUrl).origin === new URL(prevEnvelope.custom.baseUrl).origin;
    } catch {
      sameOrigin = false;
    }
  }
  return { ...input, apiKey: sameOrigin ? existingCustomKey : "" };
}




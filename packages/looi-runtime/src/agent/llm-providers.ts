import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type AuthContext,
  type AuthOperationOptions,
  type AuthType,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import {
  CUSTOM_PROVIDER_BRAND,
  ModelProviderCatalogRegistry,
  resolveWireApiStreams,
  toPiAiModel,
  type CompatibleApiProtocol,
  type DynamicOAuthAuthSpec,
  type DynamicProviderAuthSpec,
  type DynamicProviderModelSpec,
  type LlmBrandId,
  type LlmBrandSpec,
  type LlmChannelSpec,
  type RegisteredProviderSpec,
  type TierRecommendedModels,
} from "./provider-catalog.js";
import {
  parseModelVaultEnvelope,
  serializeModelVaultEnvelope,
  type ActiveLlmSelection,
  type CustomEndpointConfig,
  type ModelVaultEnvelope,
  type StoredProviderMetadata,
} from "./model-vault.js";

export {
  CUSTOM_PROVIDER_BRAND,
  ModelProviderCatalogRegistry,
  resolveWireApiStreams,
  toPiAiModel,
  parseModelVaultEnvelope,
  serializeModelVaultEnvelope,
  type ActiveLlmSelection,
  type CompatibleApiProtocol,
  type CustomEndpointConfig,
  type DynamicOAuthAuthSpec,
  type DynamicProviderAuthSpec,
  type DynamicProviderModelSpec,
  type LlmBrandId,
  type LlmBrandSpec,
  type LlmChannelSpec,
  type ModelVaultEnvelope,
  type RegisteredProviderSpec,
  type StoredProviderMetadata,
  type TierRecommendedModels,
};

export interface BackingVault {
  get(key: string): string;
  set(key: string, value: string): void;
  remove?(key: string): void;
}

export class VaultCredentialStore implements CredentialStore {
  /** Single mutex chain across the shared `"model"` vault slot prevents cross-provider RMW clobbering. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly vault: BackingVault,
    private readonly createIds?: {
      deviceId?: () => string;
      conversationId?: () => string;
    },
  ) {}

  private enqueue<T>(
    task: () => Promise<T>,
    options?: AuthOperationOptions,
  ): Promise<T> {
    const signal = options?.signal;
    const previous = this.chain;
    const queued = (async () => {
      await previous.catch(() => {});
      signal?.throwIfAborted();
      return task();
    })();
    this.chain = queued.catch(() => {});
    return queued;
  }

  readEnvelope(): ModelVaultEnvelope {
    const raw = this.vault.get("model");
    return parseModelVaultEnvelope(raw, this.createIds);
  }

  /**
   * Returns a stable installation device ID, persisting the v3 envelope on first
   * generation so OAuth `ext_agent_host_id` stays constant before any credential is saved.
   */
  ensureDeviceId(): string {
    const raw = this.vault.get("model");
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { version?: unknown; deviceId?: unknown } | null;
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          parsed.version === 3 &&
          typeof parsed.deviceId === "string" &&
          parsed.deviceId.trim().length > 0
        ) {
          return parsed.deviceId;
        }
      } catch {
        // Fall through to parseModelVaultEnvelope + persist clean v3 envelope.
      }
    }
    const envelope = parseModelVaultEnvelope(raw, this.createIds);
    this.vault.set("model", serializeModelVaultEnvelope(envelope));
    return envelope.deviceId;
  }

  updateEnvelope(
    mutator: (draft: ModelVaultEnvelope) => ModelVaultEnvelope,
  ): ModelVaultEnvelope {
    const current = this.readEnvelope();
    const draft: ModelVaultEnvelope = JSON.parse(JSON.stringify(current));
    const next = mutator(draft);
    const serialized = serializeModelVaultEnvelope(next);
    this.vault.set("model", serialized);
    return next;
  }

  updateEnvelopeAsync(
    mutator: (
      draft: ModelVaultEnvelope,
    ) => ModelVaultEnvelope | Promise<ModelVaultEnvelope>,
    options?: AuthOperationOptions,
  ): Promise<ModelVaultEnvelope> {
    return this.enqueue(async () => {
      const current = this.readEnvelope();
      const draft: ModelVaultEnvelope = JSON.parse(JSON.stringify(current));
      const next = await mutator(draft);
      options?.signal?.throwIfAborted();
      const serialized = serializeModelVaultEnvelope(next);
      this.vault.set("model", serialized);
      return next;
    }, options);
  }

  async read(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const envelope = this.readEnvelope();
    return envelope.credentials[providerId];
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const envelope = this.readEnvelope();
    return Object.entries(envelope.credentials).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(
      async () => {
        const envelope = this.readEnvelope();
        const current = envelope.credentials[providerId];
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next !== undefined) {
          envelope.credentials[providerId] = next;
          const serialized = serializeModelVaultEnvelope(envelope);
          this.vault.set("model", serialized);
        }
        return next ?? current;
      },
      options,
    );
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(
      async () => {
        options?.signal?.throwIfAborted();
        const envelope = this.readEnvelope();
        if (providerId in envelope.credentials) {
          delete envelope.credentials[providerId];
          const serialized = serializeModelVaultEnvelope(envelope);
          this.vault.set("model", serialized);
        }
      },
      options,
    );
  }
}

function collectBoundModelIds(
  providerId: string,
  envelope: ModelVaultEnvelope,
): string[] {
  const ids = new Set<string>(envelope.customModelsByProvider?.[providerId] ?? []);
  const tierBindings = [
    envelope.tiers?.main,
    envelope.tiers?.subagent,
    envelope.tiers?.small,
    ...(envelope.tiers?.fallbackPolicies?.main?.candidates ?? []),
    ...(envelope.tiers?.fallbackPolicies?.subagent?.candidates ?? []),
    ...(envelope.tiers?.fallbackPolicies?.small?.candidates ?? []),
  ];
  for (const binding of tierBindings) {
    if (binding?.providerId === providerId && binding.modelId) {
      ids.add(binding.modelId);
    }
  }
  return [...ids];
}

function wrapProviderWithCustomModels(
  baseProvider: Provider,
  customModelIds?: readonly string[],
): Provider {
  if (!customModelIds || !customModelIds.length) return baseProvider;
  const existingModels = baseProvider.getModels();
  const existingIds = new Set(existingModels.map((m) => m.id));
  const template = existingModels[0];
  const addedModels: Model<Api>[] = [];

  for (const id of customModelIds) {
    const trimmed = id.trim();
    if (!trimmed || existingIds.has(trimmed)) continue;
    existingIds.add(trimmed);
    const model: Model<Api> = template
      ? {
          ...template,
          id: trimmed,
          name: trimmed,
        }
      : {
          id: trimmed,
          name: trimmed,
          api: "openai-completions",
          provider: baseProvider.id,
          baseUrl: baseProvider.baseUrl ?? "",
          reasoning: false,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768,
          maxTokens: 4096,
        };
    addedModels.push(model);
  }

  if (!addedModels.length) return baseProvider;

  return {
    ...baseProvider,
    getModels: () => [...baseProvider.getModels(), ...addedModels],
    getAllModels: () =>
      baseProvider.getAllModels
        ? [...baseProvider.getAllModels(), ...addedModels]
        : [...baseProvider.getModels(), ...addedModels],
  };
}

function buildCustomProvider(
  config: CustomEndpointConfig,
  customModels?: readonly string[],
): Provider {
  const modelIds = new Set<string>();
  const initialId = config.modelId?.trim() || "custom-model";
  modelIds.add(initialId);

  if (customModels) {
    for (const m of customModels) {
      if (m?.trim()) modelIds.add(m.trim());
    }
  }

  const apiProtocol = config.api;
  const streamApi =
    apiProtocol === "openai-responses"
      ? openAIResponsesApi()
      : apiProtocol === "anthropic-messages"
        ? anthropicMessagesApi()
        : openAICompletionsApi();

  const models: Model<Api>[] = Array.from(modelIds).map((id) => ({
    id,
    name: id,
    api: apiProtocol,
    provider: "custom",
    baseUrl: config.baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
    ...(apiProtocol === "openai-completions"
      ? {
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: false,
            supportsStore: false,
            maxTokensField: "max_tokens",
          },
        }
      : {}),
  }));

  return createProvider({
    id: "custom",
    name: "Custom Compatible Gateway",
    baseUrl: config.baseUrl,
    auth: {
      apiKey: envApiKeyAuth("Custom Compatible API Key", [
        "CUSTOM_API_KEY",
        "LLM_API_KEY",
      ]),
    },
    models,
    api: streamApi,
  });
}

export function syncLooiModelsRegistry(
  models: MutableModels,
  envelope: ModelVaultEnvelope,
  catalog?: ModelProviderCatalogRegistry,
  extraModelsByProvider?: ReadonlyMap<string, readonly string[]>,
): void {
  const activeIds = new Set<string>(
    catalog ? catalog.listRegisteredProviderIds() : [],
  );

  for (const existing of models.getProviders()) {
    if (existing.id !== "custom" && !activeIds.has(existing.id)) {
      models.deleteProvider(existing.id);
    }
  }

  if (catalog) {
    for (const providerId of activeIds) {
      const base = catalog.buildPiProvider(providerId);
      if (!base) continue;
      const customModels = [
        ...collectBoundModelIds(providerId, envelope),
        ...(extraModelsByProvider?.get(providerId) ?? []),
      ];
      const wrapped = wrapProviderWithCustomModels(base, customModels);
      models.setProvider(wrapped);
    }
  }

  if (envelope.custom?.baseUrl?.trim()) {
    const customModels = collectBoundModelIds("custom", envelope);
    const customProvider = buildCustomProvider(envelope.custom, customModels);
    models.setProvider(customProvider);
  } else {
    models.deleteProvider("custom");
  }
}

export function createLooiModelsRegistry(
  store: VaultCredentialStore,
  options?: {
    authContext?: AuthContext;
    catalog?: ModelProviderCatalogRegistry;
  },
): MutableModels {
  const models = createModels({
    credentials: store,
    authContext: options?.authContext ?? {
      env: async () => undefined,
      fileExists: async () => false,
    },
  });

  const envelope = store.readEnvelope();
  syncLooiModelsRegistry(models, envelope, options?.catalog);

  return models;
}

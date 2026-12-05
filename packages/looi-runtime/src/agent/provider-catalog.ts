import type {
  Api,
  ApiKeyAuth,
  AuthType,
  Credential,
  Model,
  ModelCost,
  ModelInputModality,
  ModelThinkingLevel,
  OAuthAuth,
  Provider,
  ProviderHeaders,
  ProviderStreams,
  RefreshModelsContext,
  SamplingParams,
  SamplingParamsByThinkingLevel,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider } from "@earendil-works/pi-ai";

export type LlmBrandId = string;

export type CompatibleApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages";

export interface LlmChannelSpec {
  providerId: string;
  label: string;
  baseUrl: string;
  protocolLabel: string;
  modelListBaseUrl?: string;
  authTypes: readonly AuthType[];
  defaultModelId: string;
  hint?: string;
  pluginId?: string;
}

export interface LlmBrandSpec {
  brandId: LlmBrandId;
  label: string;
  shortLabel: string;
  channels: LlmChannelSpec[];
  pluginId?: string;
  isBuiltInFallback?: boolean;
}

export interface KnownProviderPluginHint {
  providerId: string;
  brandId: string;
  brandLabel: string;
  channelLabel?: string;
  pluginId: string;
}

export const KNOWN_PROVIDER_PLUGIN_HINTS: Readonly<
  Record<string, KnownProviderPluginHint>
> = {
  openai: {
    providerId: "openai",
    brandId: "openai",
    brandLabel: "OpenAI / ChatGPT",
    channelLabel: "@looi:runtimeOfficialApiChatgptSubscription",
    pluginId: "provider-openai",
  },
  "kimi-coding": {
    providerId: "kimi-coding",
    brandId: "kimi",
    brandLabel: "Kimi",
    channelLabel: "@looi:runtimeKimiCodeSubscription",
    pluginId: "provider-kimi",
  },
  "moonshotai-cn": {
    providerId: "moonshotai-cn",
    brandId: "kimi",
    brandLabel: "Kimi",
    channelLabel: "@looi:runtimeMoonshotPlatformChina",
    pluginId: "provider-kimi",
  },
  moonshotai: {
    providerId: "moonshotai",
    brandId: "kimi",
    brandLabel: "Kimi",
    channelLabel: "@looi:runtimeMoonshotPlatformGlobal",
    pluginId: "provider-kimi",
  },
  "minimax-cn": {
    providerId: "minimax-cn",
    brandId: "minimax",
    brandLabel: "MiniMax",
    channelLabel: "@looi:runtimeChinaMinimaxicom",
    pluginId: "provider-minimax",
  },
  minimax: {
    providerId: "minimax",
    brandId: "minimax",
    brandLabel: "MiniMax",
    channelLabel: "@looi:runtimeGlobalMinimaxio",
    pluginId: "provider-minimax",
  },
  xiaomi: {
    providerId: "xiaomi",
    brandId: "xiaomi",
    brandLabel: "@looi:runtimeXiaomiMimo",
    channelLabel: "@looi:runtimePayasyougoApi",
    pluginId: "provider-xiaomi",
  },
  "xiaomi-token-plan-cn": {
    providerId: "xiaomi-token-plan-cn",
    brandId: "xiaomi",
    brandLabel: "@looi:runtimeXiaomiMimo",
    channelLabel: "@looi:runtimeTokenPlanChina",
    pluginId: "provider-xiaomi",
  },
  "xiaomi-token-plan-sgp": {
    providerId: "xiaomi-token-plan-sgp",
    brandId: "xiaomi",
    brandLabel: "@looi:runtimeXiaomiMimo",
    channelLabel: "@looi:runtimeTokenPlanSingapore",
    pluginId: "provider-xiaomi",
  },
  "xiaomi-token-plan-ams": {
    providerId: "xiaomi-token-plan-ams",
    brandId: "xiaomi",
    brandLabel: "@looi:runtimeXiaomiMimo",
    channelLabel: "@looi:runtimeTokenPlanEurope",
    pluginId: "provider-xiaomi",
  },
  "zai-cn": {
    providerId: "zai-cn",
    brandId: "zai",
    brandLabel: "@looi:runtimeZhipuZai",
    channelLabel: "@looi:runtimeStandardApiChinaBigmodel",
    pluginId: "provider-zai",
  },
  "zai-intl": {
    providerId: "zai-intl",
    brandId: "zai",
    brandLabel: "@looi:runtimeZhipuZai",
    channelLabel: "@looi:runtimeStandardApiGlobalZai",
    pluginId: "provider-zai",
  },
  "zai-coding-cn": {
    providerId: "zai-coding-cn",
    brandId: "zai",
    brandLabel: "@looi:runtimeZhipuZai",
    channelLabel: "@looi:runtimeCodingPlanChina",
    pluginId: "provider-zai",
  },
  zai: {
    providerId: "zai",
    brandId: "zai",
    brandLabel: "@looi:runtimeZhipuZai",
    channelLabel: "@looi:runtimeCodingPlanGlobal",
    pluginId: "provider-zai",
  },
};

export function resolveProviderPluginHint(
  providerId: string,
): KnownProviderPluginHint | undefined {
  return KNOWN_PROVIDER_PLUGIN_HINTS[providerId.trim()];
}

export const CUSTOM_PROVIDER_BRAND: LlmBrandSpec = {
  brandId: "custom",
  label: "@looi:runtimeCompatibleApi",
  shortLabel: "@looi:runtimeCompatible",
  isBuiltInFallback: true,
  channels: [
    {
      providerId: "custom",
      label: "@looi:runtimeCustomCompatibleEndpoint",
      baseUrl: "",
      protocolLabel: "@looi:runtimeSelectableProtocol",
      authTypes: ["api_key"],
      defaultModelId: "",
    },
  ],
};

export const LLM_PROVIDER_CATALOG: readonly LlmBrandSpec[] = [
  CUSTOM_PROVIDER_BRAND,
];

export interface DynamicProviderModelSpec {
  id: string;
  name: string;
  api: CompatibleApiProtocol;
  reasoning?: boolean;
  input?: ModelInputModality[];
  contextWindow: number;
  maxTokens: number;
  cost?: ModelCost;
  baseUrl?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  samplingParams?: SamplingParams;
  samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
  thinkingLevelMap?: ThinkingLevelMap;
}

export type DynamicOAuthAuthSpec = OAuthAuth & {
  validateManualCallback?: (raw: string, expectedState?: string) => boolean;
};

export interface DynamicProviderAuthSpec {
  apiKey?: ApiKeyAuth;
  oauth?: DynamicOAuthAuthSpec;
}

export interface RegisteredProviderSpec {
  pluginId: string;
  brandId: string;
  brandLabel: string;
  brandShortLabel?: string;
  order?: number;
  channel: LlmChannelSpec;
  baseUrl?: string;
  headers?: ProviderHeaders;
  auth: DynamicProviderAuthSpec;
  models: readonly DynamicProviderModelSpec[];
  fetchModels?: (
    context: RefreshModelsContext,
  ) => Promise<readonly DynamicProviderModelSpec[]>;
  filterModels?: (
    models: readonly Model<Api>[],
    credential: Credential | undefined,
  ) => readonly Model<Api>[];
}

const DEFAULT_ZERO_COST: ModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export function resolveWireApiStreams(
  protocol: CompatibleApiProtocol,
): ProviderStreams {
  switch (protocol) {
    case "openai-responses":
      return openAIResponsesApi();
    case "anthropic-messages":
      return anthropicMessagesApi();
    case "openai-completions":
    default:
      return openAICompletionsApi();
  }
}

export function toPiAiModel(
  providerId: string,
  defaultBaseUrl: string,
  spec: DynamicProviderModelSpec,
): Model<Api> {
  const model: Record<string, unknown> = {
    id: spec.id,
    name: spec.name,
    api: spec.api,
    provider: providerId,
    baseUrl: spec.baseUrl ?? defaultBaseUrl,
    input: spec.input && spec.input.length > 0 ? spec.input : ["text"],
    reasoning: spec.reasoning ?? false,
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    cost: spec.cost ?? DEFAULT_ZERO_COST,
  };
  if (spec.headers) model.headers = spec.headers;
  if (spec.compat) model.compat = spec.compat;
  if (spec.samplingParams) model.samplingParams = spec.samplingParams;
  if (spec.samplingParamsByThinkingLevel) {
    model.samplingParamsByThinkingLevel = spec.samplingParamsByThinkingLevel;
  }
  if (spec.thinkingLevelMap) {
    model.thinkingLevelMap = spec.thinkingLevelMap as Record<
      ModelThinkingLevel,
      string | null
    >;
  }
  return model as unknown as Model<Api>;
}

export class ModelProviderCatalogRegistry {
  private readonly specs = new Map<string, RegisteredProviderSpec>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  registerProvider(spec: RegisteredProviderSpec): () => void {
    const channel: LlmChannelSpec = {
      ...spec.channel,
      baseUrl: spec.channel.baseUrl || spec.baseUrl || "",
      pluginId: spec.channel.pluginId ?? spec.pluginId,
    };
    const normalized: RegisteredProviderSpec = {
      ...spec,
      channel,
    };
    this.specs.set(channel.providerId, normalized);
    this.emit();
    return () => {
      const current = this.specs.get(channel.providerId);
      if (current === normalized) {
        this.specs.delete(channel.providerId);
        this.emit();
      }
    };
  }

  unregisterProvider(providerId: string): boolean {
    const deleted = this.specs.delete(providerId);
    if (deleted) this.emit();
    return deleted;
  }

  unregisterPlugin(pluginId: string): string[] {
    const removed: string[] = [];
    for (const [providerId, spec] of this.specs.entries()) {
      if (spec.pluginId === pluginId) {
        this.specs.delete(providerId);
        removed.push(providerId);
      }
    }
    if (removed.length > 0) this.emit();
    return removed;
  }

  getProviderSpec(providerId: string): RegisteredProviderSpec | undefined {
    return this.specs.get(providerId);
  }

  getAllProviderSpecs(): readonly RegisteredProviderSpec[] {
    return [...this.specs.values()];
  }

  getChannelSpec(providerId: string): LlmChannelSpec | undefined {
    if (providerId === "custom") {
      return CUSTOM_PROVIDER_BRAND.channels[0];
    }
    return this.specs.get(providerId)?.channel;
  }

  getBrandSpecs(): readonly LlmBrandSpec[] {
    const grouped = new Map<
      string,
      { brand: LlmBrandSpec; order: number; seenIndex: number }
    >();
    let index = 0;

    for (const spec of this.specs.values()) {
      const existing = grouped.get(spec.brandId);
      if (!existing) {
        grouped.set(spec.brandId, {
          order: spec.order ?? 100,
          seenIndex: index++,
          brand: {
            brandId: spec.brandId,
            label: spec.brandLabel,
            shortLabel: spec.brandShortLabel ?? spec.brandLabel,
            pluginId: spec.pluginId,
            channels: [spec.channel],
          },
        });
      } else {
        existing.brand.channels.push(spec.channel);
      }
    }

    const pluginBrands = [...grouped.values()]
      .sort((a, b) => a.order - b.order || a.seenIndex - b.seenIndex)
      .map((entry) => entry.brand);

    return [...pluginBrands, CUSTOM_PROVIDER_BRAND];
  }

  listRegisteredProviderIds(): string[] {
    return [...this.specs.keys()];
  }

  resolveBaseUrl(providerId?: string): string | undefined {
    if (!providerId) return undefined;
    const spec = this.specs.get(providerId);
    return spec?.baseUrl || spec?.channel.baseUrl || undefined;
  }

  getProviderPluginId(providerId: string): string | undefined {
    return this.specs.get(providerId)?.pluginId;
  }

  validateManualOAuthCallback(
    providerId: string,
    raw: string,
    expectedState?: string,
  ): boolean | undefined {
    const validator =
      this.specs.get(providerId)?.auth.oauth?.validateManualCallback;
    return validator ? validator(raw, expectedState) : undefined;
  }

  buildPiProvider(providerId: string): Provider<Api> | undefined {
    const spec = this.specs.get(providerId);
    if (!spec) return undefined;

    const baseUrl = spec.baseUrl ?? spec.channel.baseUrl ?? "";
    const models = spec.models.map((item) =>
      toPiAiModel(providerId, baseUrl, item),
    );
    const apiMap: Partial<Record<Api, ProviderStreams>> = {
      "openai-completions": resolveWireApiStreams("openai-completions"),
      "openai-responses": resolveWireApiStreams("openai-responses"),
      "anthropic-messages": resolveWireApiStreams("anthropic-messages"),
    };

    const fetchModelsFn = spec.fetchModels
      ? async (ctx: RefreshModelsContext) => {
          const fetched = await spec.fetchModels!(ctx);
          return fetched.map((item) => toPiAiModel(providerId, baseUrl, item));
        }
      : undefined;

    return createProvider({
      id: providerId,
      name: spec.channel.label || spec.brandLabel,
      baseUrl: baseUrl || undefined,
      headers: spec.headers,
      auth: spec.auth,
      models,
      fetchModels: fetchModelsFn,
      filterModels: spec.filterModels,
      api: apiMap,
    });
  }
}

import { randomUUID } from "node:crypto";
import type { AuthType, Credential } from "@earendil-works/pi-ai";
import type { CompatibleApiProtocol } from "./provider-catalog.js";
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
  version: 3;
  deviceId: string;
  conversationId: string;
  tiers?: TieredModelBindings;
  providerMetadata?: Record<string, StoredProviderMetadata>;
  custom?: CustomEndpointConfig;
  customModelsByProvider?: Record<string, string[]>;
  credentials: Record<string, Credential>;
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
    const autoFallback =
      typeof entryObj.autoFallback === "boolean"
        ? entryObj.autoFallback
        : undefined;
    const escalateToMain =
      typeof entryObj.escalateToMain === "boolean"
        ? entryObj.escalateToMain
        : undefined;
    out[tier] = {
      candidates,
      ...(autoFallback !== undefined ? { autoFallback } : {}),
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

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.version !== 3
  ) {
    return {
      version: 3,
      deviceId: genDeviceId(),
      conversationId: genConversationId(),
      credentials: {},
    };
  }

  const credentials: Record<string, Credential> =
    parsed.credentials &&
    typeof parsed.credentials === "object" &&
    !Array.isArray(parsed.credentials)
      ? { ...parsed.credentials }
      : {};
  const custom: CustomEndpointConfig | undefined =
    parsed.custom && typeof parsed.custom === "object" && !Array.isArray(parsed.custom)
      ? { ...parsed.custom }
      : undefined;
  const customModelsByProvider: Record<string, string[]> | undefined =
    parsed.customModelsByProvider &&
    typeof parsed.customModelsByProvider === "object" &&
    !Array.isArray(parsed.customModelsByProvider)
      ? { ...parsed.customModelsByProvider }
      : undefined;
  const tiers = normalizeTiers(parsed.tiers);
  const providerMetadata =
    parsed.providerMetadata &&
    typeof parsed.providerMetadata === "object" &&
    !Array.isArray(parsed.providerMetadata)
      ? { ...(parsed.providerMetadata as Record<string, StoredProviderMetadata>) }
      : undefined;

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
    ...(tiers ? { tiers } : {}),
    ...(providerMetadata ? { providerMetadata } : {}),
    ...(custom ? { custom } : {}),
    ...(customModelsByProvider ? { customModelsByProvider } : {}),
  };
}

export function serializeModelVaultEnvelope(
  envelope: ModelVaultEnvelope,
): string {
  return JSON.stringify({
    ...envelope,
    version: 3,
  });
}

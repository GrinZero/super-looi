import type { TierRecommendedModels } from "./provider-catalog.js";
import {
  AGENT_MODEL_TIERS,
  aggregateTaskModelUsage,
  redactSensitiveErrorReason,
  type AgentModelTier,
  type ModelRoutingSource,
  type TaskModelCallRecord,
  type TaskModelCallUsage,
  type TaskModelUsageSummary,
  type TierUsageSubtotal,
} from "./tiered-usage.js";

export {
  AGENT_MODEL_TIERS,
  aggregateTaskModelUsage,
  redactSensitiveErrorReason,
  type AgentModelTier,
  type ModelRoutingSource,
  type TaskModelCallRecord,
  type TaskModelCallUsage,
  type TaskModelUsageSummary,
  type TierUsageSubtotal,
};

export type AuthMethodKind = "api_key" | "oauth" | "custom";

export interface TierModelBinding {
  providerId: string;
  modelId: string;
  authType?: AuthMethodKind;
}

export interface TierFallbackPolicy {
  candidates: TierModelBinding[];
  autoFallback?: boolean;
  /** @deprecated Kept for v3 vault compatibility; superseded by `autoFallback`. */
  escalateToMain?: boolean;
}

export const AUTO_FALLBACK_TIERS: Record<AgentModelTier, readonly AgentModelTier[]> = {
  main: ["subagent", "small"],
  subagent: ["main", "small"],
  small: ["subagent", "main"],
};

export function isTierAutoFallbackEnabled(policy?: TierFallbackPolicy): boolean {
  return policy?.autoFallback !== undefined ? policy.autoFallback : true;
}

export type EffectiveTierSource = "explicit" | "recommended" | "fallback";

export interface ResolvedTierSlot {
  tier: AgentModelTier;
  binding?: TierModelBinding;
  source?: EffectiveTierSource;
  explicitUnavailable?: boolean;
  unavailableDetail?: TierResolutionErrorDetail;
  recommendedPreview?: {
    providerId: string;
    brandLabel: string;
    modelId: string;
  };
}

export interface RecommendedChannelCandidate {
  providerId: string;
  brandLabel?: string;
  defaultModelId: string;
  recommendedModels?: TierRecommendedModels;
  onlineModelListOnly?: boolean;
  availableModelIds: readonly string[];
  authType?: AuthMethodKind;
}

export function pickRecommendedModelForChannel(
  channel: RecommendedChannelCandidate,
  tier: AgentModelTier,
): string | undefined {
  const seen = new Set<string>();
  const declared: string[] = [];
  for (const raw of [...(channel.recommendedModels?.[tier] ?? []), channel.defaultModelId]) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    declared.push(trimmed);
  }

  const availableIds = channel.availableModelIds
    .map((id) => id.trim())
    .filter(Boolean);

  if (availableIds.length > 0) {
    const availableSet = new Set(availableIds);
    const matched = declared.find((id) => availableSet.has(id));
    if (matched) return matched;
    if (channel.onlineModelListOnly) {
      return availableIds[0];
    }
  }

  return declared[0] ?? availableIds[0];
}

export type TierFallbackPolicyMap = Partial<Record<AgentModelTier, TierFallbackPolicy>>;

export interface TieredModelBindings {
  main?: TierModelBinding;
  subagent?: TierModelBinding;
  small?: TierModelBinding;
  fallbackPolicies?: TierFallbackPolicyMap;
}

export interface ResolvedModelCandidate {
  tier: AgentModelTier;
  providerId: string;
  modelId: string;
  routingSource: ModelRoutingSource;
  authType?: AuthMethodKind;
}

export type TierFailureStage =
  | "model_resolution"
  | "provider_unavailable"
  | "provider_auth"
  | "billing_isolation"
  | "model_execution";

export interface TierResolutionErrorDetail {
  stage: TierFailureStage;
  code: string;
  reason: string;
  providerId?: string;
  modelId?: string;
  authType?: AuthMethodKind;
}

export class TierResolutionError extends Error {
  readonly stage: TierFailureStage;
  readonly code: string;
  readonly reason: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly authType?: AuthMethodKind;
  readonly attempts: readonly TierResolutionErrorDetail[];

  constructor(
    detail: TierResolutionErrorDetail,
    attempts: readonly TierResolutionErrorDetail[] = [detail],
  ) {
    const scope = detail.providerId
      ? detail.modelId
        ? `${detail.providerId}/${detail.modelId}`
        : detail.providerId
      : "tier-routing";
    super(`[${detail.stage}:${detail.code}] (${scope}) ${detail.reason}`);
    this.name = "TierResolutionError";
    this.stage = detail.stage;
    this.code = detail.code;
    this.reason = detail.reason;
    this.providerId = detail.providerId;
    this.modelId = detail.modelId;
    this.authType = detail.authType;
    this.attempts = attempts;
  }
}

export interface TierExecutionPlan {
  tier: AgentModelTier;
  candidates: ResolvedModelCandidate[];
  manualOverride: boolean;
  skippedDetails: TierResolutionErrorDetail[];
}

export interface TierResolutionRegistryLike {
  getProvider(id: string): { id: string } | undefined;
  getModel?(provider: string, id: string): unknown;
}

export interface ProviderPluginHint {
  pluginId?: string;
  displayName?: string;
}

export interface ResolveTierPlanInput {
  tier: AgentModelTier;
  bindings?: TieredModelBindings;
  recommendedBindings?: Partial<Record<AgentModelTier, TierModelBinding>>;
  override?: TierModelBinding;
  registry?: TierResolutionRegistryLike;
  getStoredAuthType?: (providerId: string) => AuthMethodKind | undefined;
  getProviderPluginHint?: (providerId: string) => ProviderPluginHint | undefined;
}

function candidateKey(
  binding: TierModelBinding,
  getStoredAuthType?: (providerId: string) => AuthMethodKind | undefined,
): string {
  const effectiveAuth = binding.authType ?? getStoredAuthType?.(binding.providerId) ?? "";
  return `${binding.providerId.trim()}\u0000${binding.modelId.trim()}\u0000${effectiveAuth}`;
}

function validateBindingCandidate(
  tier: AgentModelTier,
  binding: TierModelBinding,
  routingSource: ModelRoutingSource,
  input: ResolveTierPlanInput,
): { candidate?: ResolvedModelCandidate; error?: TierResolutionErrorDetail } {
  const providerId = binding.providerId.trim();
  const modelId = binding.modelId.trim();
  if (!providerId || !modelId) {
    return {
      error: {
        stage: "model_resolution",
        code: "INVALID_BINDING",
        reason: `Role tier '${tier}' has an empty provider or model binding.`,
        providerId: providerId || undefined,
        modelId: modelId || undefined,
      },
    };
  }

  if (input.registry && !input.registry.getProvider(providerId)) {
    const hint = input.getProviderPluginHint?.(providerId);
    const pluginHint = hint?.pluginId
      ? ` Install or enable plugin '${hint.pluginId}'${hint.displayName ? ` (${hint.displayName})` : ""} to restore this provider.`
      : " Provider adapter is not installed or disabled.";
    return {
      error: {
        stage: "provider_unavailable",
        code: hint?.pluginId ? "PROVIDER_PLUGIN_NOT_INSTALLED" : "PROVIDER_UNAVAILABLE",
        reason: `Provider '${providerId}' is not currently registered.${pluginHint}`,
        providerId,
        modelId,
        authType: binding.authType,
      },
    };
  }

  const storedAuthType = input.getStoredAuthType?.(providerId);
  if (input.getStoredAuthType) {
    if (!storedAuthType) {
      return {
        error: {
          stage: "provider_auth",
          code: "CREDENTIAL_MISSING",
          reason: `No active credential is configured for provider '${providerId}'.`,
          providerId,
          modelId,
          authType: binding.authType,
        },
      };
    }
    if (binding.authType && binding.authType !== storedAuthType) {
      return {
        error: {
          stage: "billing_isolation",
          code: "CREDENTIAL_TYPE_MISMATCH",
          reason: `Binding requires '${binding.authType}' auth on '${providerId}', but only '${storedAuthType}' credential is active. Refusing implicit billing channel switch.`,
          providerId,
          modelId,
          authType: binding.authType,
        },
      };
    }
  }

  return {
    candidate: {
      tier,
      providerId,
      modelId,
      routingSource,
      authType: binding.authType ?? storedAuthType,
    },
  };
}

export function resolveTierExecutionPlan(
  input: ResolveTierPlanInput,
): TierExecutionPlan {
  if (input.override) {
    const check = validateBindingCandidate(
      input.tier,
      input.override,
      "manual-override",
      input,
    );
    if (check.error || !check.candidate) {
      throw new TierResolutionError(
        check.error ?? {
          stage: "model_resolution",
          code: "OVERRIDE_UNRESOLVED",
          reason: `Manual override for tier '${input.tier}' could not be resolved.`,
        },
      );
    }
    return {
      tier: input.tier,
      candidates: [check.candidate],
      manualOverride: true,
      skippedDetails: [],
    };
  }

  const primaryEntryForTier = (
    tier: AgentModelTier,
  ): { binding: TierModelBinding; routingSource: ModelRoutingSource } | undefined => {
    const explicit = input.bindings?.[tier];
    if (explicit) return { binding: explicit, routingSource: "auto-tier" };
    const recommended = input.recommendedBindings?.[tier];
    if (recommended) return { binding: recommended, routingSource: "provider-recommended" };
    return undefined;
  };

  const primary = primaryEntryForTier(input.tier);
  const rawQueue: Array<{
    binding: TierModelBinding;
    routingSource: ModelRoutingSource;
  }> = [];
  const seen = new Set<string>();

  const enqueue = (
    binding: TierModelBinding | undefined,
    routingSource: ModelRoutingSource,
  ): void => {
    if (!binding) return;
    const key = candidateKey(binding, input.getStoredAuthType);
    if (seen.has(key)) return;
    seen.add(key);
    rawQueue.push({ binding, routingSource });
  };

  if (primary) {
    enqueue(primary.binding, primary.routingSource);
  }

  const policy = input.bindings?.fallbackPolicies?.[input.tier];
  for (const fallbackCandidate of policy?.candidates ?? []) {
    enqueue(fallbackCandidate, "explicit-fallback");
  }
  if (isTierAutoFallbackEnabled(policy)) {
    for (const fallbackTier of AUTO_FALLBACK_TIERS[input.tier]) {
      const target = primaryEntryForTier(fallbackTier);
      enqueue(target?.binding, "auto-fallback");
    }
  } else if (
    (input.tier === "subagent" || input.tier === "small") &&
    policy?.escalateToMain &&
    input.bindings?.main
  ) {
    enqueue(input.bindings.main, "explicit-escalation");
  }

  if (rawQueue.length === 0) {
    throw new TierResolutionError({
      stage: "model_resolution",
      code: "TIER_NOT_CONFIGURED",
      reason: `Agent tier '${input.tier}' has no model configured and no fallback candidate.`,
    });
  }

  const candidates: ResolvedModelCandidate[] = [];
  const skippedDetails: TierResolutionErrorDetail[] = [];

  for (const entry of rawQueue) {
    const check = validateBindingCandidate(
      input.tier,
      entry.binding,
      entry.routingSource,
      input,
    );
    if (check.candidate) {
      candidates.push(check.candidate);
    } else if (check.error) {
      skippedDetails.push(check.error);
    }
  }

  if (candidates.length === 0) {
    const lead = skippedDetails[0] ?? {
      stage: "model_resolution",
      code: "NO_ELIGIBLE_CANDIDATE",
      reason: `No eligible candidate resolved for tier '${input.tier}'.`,
    };
    throw new TierResolutionError(lead, skippedDetails);
  }

  return {
    tier: input.tier,
    candidates,
    manualOverride: false,
    skippedDetails,
  };
}

export interface ExecuteFallbackAttempt {
  candidate: ResolvedModelCandidate;
  detail: TierResolutionErrorDetail;
}

export interface ExecuteFallbackResult<T> {
  result: T;
  selectedCandidate: ResolvedModelCandidate;
  attempts: ExecuteFallbackAttempt[];
}

export interface ExecuteFallbackOptions {
  signal?: AbortSignal;
  extractErrorDetail?: (
    error: unknown,
    candidate: ResolvedModelCandidate,
  ) => Partial<TierResolutionErrorDetail> & { retryable?: boolean };
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError";
}

const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const validStage = (v: unknown): TierFailureStage | undefined =>
  nonEmptyStr(v) as TierFailureStage | undefined;
const positiveStatus = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

function normalizeExecutionErrorDetail(
  error: unknown,
  candidate: ResolvedModelCandidate,
  extractErrorDetail?: ExecuteFallbackOptions["extractErrorDetail"],
): { detail: TierResolutionErrorDetail; retryable: boolean } {
  if (error instanceof TierResolutionError) {
    return {
      detail: {
        stage: error.stage,
        code: error.code,
        reason: redactSensitiveErrorReason(error.reason),
        providerId: error.providerId ?? candidate.providerId,
        modelId: error.modelId ?? candidate.modelId,
        authType: error.authType ?? candidate.authType,
      },
      retryable: true,
    };
  }

  const extracted = extractErrorDetail?.(error, candidate);
  const rawObject = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const causeCode =
    rawObject?.cause && typeof rawObject.cause === "object"
      ? nonEmptyStr((rawObject.cause as { code?: unknown }).code)
      : undefined;
  const stage = validStage(extracted?.stage) ?? validStage(rawObject?.stage) ?? "model_execution";
  const httpStatus = positiveStatus(rawObject?.statusCode) ?? positiveStatus(rawObject?.status);
  const inferredCode =
    nonEmptyStr(extracted?.code) ??
    nonEmptyStr(rawObject?.code) ??
    causeCode ??
    (httpStatus !== undefined ? `HTTP_${httpStatus}` : "PROVIDER_ERROR");
  const rawMessage =
    extracted?.reason ??
    (error instanceof Error
      ? error.message
      : typeof rawObject?.message === "string"
        ? rawObject.message
        : String(error));

  return {
    detail: {
      stage,
      code: inferredCode,
      reason: redactSensitiveErrorReason(rawMessage),
      providerId: extracted?.providerId ?? candidate.providerId,
      modelId: extracted?.modelId ?? candidate.modelId,
      authType: extracted?.authType ?? candidate.authType,
    },
    retryable: extracted?.retryable ?? true,
  };
}

export async function executeWithExplicitFallback<T>(
  plan: TierExecutionPlan,
  runCandidate: (candidate: ResolvedModelCandidate) => Promise<T>,
  options?: ExecuteFallbackOptions,
): Promise<ExecuteFallbackResult<T>> {
  const attempts: ExecuteFallbackAttempt[] = [];
  const allDetails: TierResolutionErrorDetail[] = [...plan.skippedDetails];

  for (const candidate of plan.candidates) {
    if (options?.signal?.aborted) {
      throw new TierResolutionError(
        {
          stage: "model_execution",
          code: "ABORTED",
          reason: "Operation aborted before model execution.",
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          authType: candidate.authType,
        },
        allDetails,
      );
    }

    try {
      const result = await runCandidate(candidate);
      return {
        result,
        selectedCandidate: candidate,
        attempts,
      };
    } catch (error) {
      if (isAbortLikeError(error, options?.signal)) {
        throw error;
      }
      const { detail, retryable } = normalizeExecutionErrorDetail(
        error,
        candidate,
        options?.extractErrorDetail,
      );
      attempts.push({ candidate, detail });
      allDetails.push(detail);

      if (!retryable) {
        throw new TierResolutionError(detail, allDetails);
      }
    }
  }

  const last =
    allDetails[allDetails.length - 1] ??
    ({
      stage: "model_execution",
      code: "NO_CANDIDATE_SUCCEEDED",
      reason: `All configured candidates failed for tier '${plan.tier}'.`,
    } satisfies TierResolutionErrorDetail);

  throw new TierResolutionError(last, allDetails);
}

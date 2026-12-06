export type AgentModelTier = "main" | "subagent" | "small";

export const AGENT_MODEL_TIERS: readonly AgentModelTier[] = [
  "main",
  "subagent",
  "small",
];

export type ModelRoutingSource =
  | "auto-tier"
  | "provider-recommended"
  | "manual-override"
  | "explicit-fallback"
  | "explicit-escalation"
  | "auto-fallback";

export interface TaskModelCallUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface TaskModelCallRecord {
  id: string;
  tier: AgentModelTier;
  providerId: string;
  modelId: string;
  routingSource: ModelRoutingSource;
  usageReported: boolean;
  usage?: TaskModelCallUsage;
  timestamp: string;
  label?: string;
}

export interface TierUsageSubtotal {
  tier: AgentModelTier;
  calls: number;
  reportedCalls: number;
  primaryProviderId?: string;
  primaryModelId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface TaskModelUsageSummary {
  calls: TaskModelCallRecord[];
  byTier: Record<AgentModelTier, TierUsageSubtotal>;
  totalCalls: number;
  reportedCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9._\-/+=]+/gi, "Bearer [redacted]"],
  [/\b(?:sk|pk|rk|key|token)-[A-Za-z0-9._\-]{8,}\b/gi, "[redacted]"],
  [/([?&](?:api_key|apikey|token|access_token|secret|key)=)[^&\s]+/gi, "$1[redacted]"],
  [/("(?:apiKey|api_key|access|refresh|secret|token)"\s*:\s*")[^"]+(")/gi, "$1[redacted]$2"],
];

export function redactSensitiveErrorReason(raw: string): string {
  let out = raw.trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out || "Unexpected error";
}

function emptySubtotal(tier: AgentModelTier): TierUsageSubtotal {
  return {
    tier,
    calls: 0,
    reportedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

export function aggregateTaskModelUsage(
  records: readonly TaskModelCallRecord[],
): TaskModelUsageSummary {
  const byTier: Record<AgentModelTier, TierUsageSubtotal> = {
    main: emptySubtotal("main"),
    subagent: emptySubtotal("subagent"),
    small: emptySubtotal("small"),
  };

  let totalCalls = 0;
  let reportedCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;

  for (const call of records) {
    const subtotal = byTier[call.tier];
    subtotal.calls += 1;
    totalCalls += 1;
    subtotal.primaryProviderId ??= call.providerId;
    subtotal.primaryModelId ??= call.modelId;

    if (call.usageReported && call.usage) {
      subtotal.reportedCalls += 1;
      reportedCalls += 1;
      const inp = call.usage.inputTokens ?? 0;
      const out = call.usage.outputTokens ?? 0;
      const cacheR = call.usage.cacheReadTokens ?? 0;
      const cacheW = call.usage.cacheWriteTokens ?? 0;
      const tot = call.usage.totalTokens ?? inp + out;

      subtotal.inputTokens += inp;
      subtotal.outputTokens += out;
      subtotal.cacheReadTokens += cacheR;
      subtotal.cacheWriteTokens += cacheW;
      subtotal.totalTokens += tot;

      inputTokens += inp;
      outputTokens += out;
      cacheReadTokens += cacheR;
      cacheWriteTokens += cacheW;
      totalTokens += tot;
    }
  }

  return {
    calls: [...records],
    byTier,
    totalCalls,
    reportedCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  };
}

import type { LangfuseTracer, TraceContext } from "../../telemetry/langfuse.js";
import {
  executeWithExplicitFallback,
  TierResolutionError,
  type ResolvedModelCandidate,
  type TaskModelCallRecord,
  type TierExecutionPlan,
  type TierResolutionErrorDetail,
} from "../tiered-models.js";
import { completeSingleTurnLlm, type ModelStreamConfig } from "./model-resolver.js";

export interface ToolSelectionCandidateDescriptor {
  name: string;
  description?: string;
}

export interface SmallModelToolSelectionInput {
  userPrompt: string;
  tools: readonly ToolSelectionCandidateDescriptor[];
  resolveSmallPlan: () => TierExecutionPlan | undefined;
  buildModelStreamConfig: (candidate: ResolvedModelCandidate) => ModelStreamConfig;
  alwaysIncludeTools?: readonly string[];
  minToolsForSelection?: number;
  signal?: AbortSignal;
  tracer?: LangfuseTracer;
  trace?: TraceContext;
  onCallRecorded?: (record: TaskModelCallRecord) => void;
}

export interface SmallModelToolSelectionOutput {
  selectedToolNames: string[] | null;
  candidate?: ResolvedModelCandidate;
  skippedReason?: string;
  errorDetail?: TierResolutionErrorDetail;
}

function extractToolNamesFromResponse(
  rawText: string,
  validToolNames: ReadonlySet<string>,
): string[] | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const jsonMatch = trimmed.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!jsonMatch) return null;

  try {
    const parsed = JSON.parse(jsonMatch[0]) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools)
        ? (parsed as { tools: unknown[] }).tools
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { selectedTools?: unknown }).selectedTools)
          ? (parsed as { selectedTools: unknown[] }).selectedTools
          : null;
    if (!rawList) return null;

    const valid: string[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
      if (typeof item !== "string") continue;
      const name = item.trim();
      if (!name || !validToolNames.has(name) || seen.has(name)) continue;
      seen.add(name);
      valid.push(name);
    }
    return valid;
  } catch {
    return null;
  }
}

export async function selectToolsWithSmallModel(
  input: SmallModelToolSelectionInput,
): Promise<SmallModelToolSelectionOutput> {
  const threshold = input.minToolsForSelection ?? 4;
  if (input.tools.length <= threshold) {
    return { selectedToolNames: null, skippedReason: "below_threshold" };
  }

  let plan: TierExecutionPlan | undefined;
  try {
    plan = input.resolveSmallPlan();
  } catch (error) {
    if (error instanceof TierResolutionError && error.code === "TIER_NOT_CONFIGURED") {
      return { selectedToolNames: null, skippedReason: "small_tier_not_configured" };
    }
    if (error instanceof TierResolutionError) {
      const detail: TierResolutionErrorDetail = {
        stage: error.stage,
        code: error.code,
        reason: error.reason,
        providerId: error.providerId,
        modelId: error.modelId,
        authType: error.authType,
      };
      input.tracer?.start("agent.tool_selection.error", "span", input.trace, {
        stage: detail.stage,
        code: detail.code,
        reason: detail.reason,
      }).end({});
      return {
        selectedToolNames: null,
        skippedReason: detail.code,
        errorDetail: detail,
      };
    }
    throw error;
  }

  if (!plan || plan.candidates.length === 0) {
    return { selectedToolNames: null, skippedReason: "small_tier_not_configured" };
  }
  // Skip pre-turn tool selection if no dedicated small model or explicit fallback exists.
  if (plan.candidates.every((c) => c.routingSource === "explicit-escalation")) {
    return { selectedToolNames: null, skippedReason: "small_tier_not_dedicated" };
  }

  const validNames = new Set(input.tools.map((t) => t.name));
  const catalogLines = input.tools
    .map((tool) => {
      const summary = (tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
      return `- ${tool.name}: ${summary}`;
    })
    .join("\n");

  const systemPrompt = [
    "You select the subset of tools relevant to the user's request.",
    'Return ONLY a compact JSON object matching {"tools": ["tool_name"]}.',
    "Only include tool names present in the provided list. If no tools are needed, return {\"tools\": []}.",
  ].join("\n");

  const userPrompt = [
    "Available tools:",
    catalogLines,
    "",
    "User request:",
    input.userPrompt,
  ].join("\n");

  try {
    const { result, selectedCandidate } = await executeWithExplicitFallback(
      plan,
      async (candidate) => {
        const baseConfig = input.buildModelStreamConfig(candidate);
        const res = await completeSingleTurnLlm(
          {
            ...baseConfig,
            modelTier: "small",
            routingSource: candidate.routingSource,
            callLabel: "tool_selection",
            onCallRecorded: input.onCallRecorded,
          },
          {
            systemPrompt,
            prompt: userPrompt,
            maxTokens: 256,
            signal: input.signal,
          },
        );
        return res;
      },
      { signal: input.signal },
    );

    const parsed = extractToolNamesFromResponse(result.text, validNames);
    if (!parsed) {
      return {
        selectedToolNames: null,
        candidate: selectedCandidate,
        skippedReason: "invalid_tool_selector_output",
      };
    }

    const merged = new Set(parsed);
    for (const pinned of input.alwaysIncludeTools ?? []) {
      if (validNames.has(pinned)) merged.add(pinned);
    }

    return {
      selectedToolNames: [...merged],
      candidate: selectedCandidate,
    };
  } catch (error) {
    if (error instanceof TierResolutionError) {
      const detail: TierResolutionErrorDetail = {
        stage: error.stage,
        code: error.code,
        reason: error.reason,
        providerId: error.providerId,
        modelId: error.modelId,
        authType: error.authType,
      };
      input.tracer?.start("agent.tool_selection.failed", "span", input.trace, {
        stage: detail.stage,
        code: detail.code,
        reason: detail.reason,
      }).end({});
      return {
        selectedToolNames: null,
        skippedReason: detail.code,
        errorDetail: detail,
      };
    }
    throw error;
  }
}

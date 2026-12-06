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

export interface ToolSelectionSkillDescriptor {
  readonly name: string;
  readonly description?: string;
}

export interface SmallModelToolSelectionInput {
  userPrompt: string;
  tools: readonly ToolSelectionCandidateDescriptor[];
  skills?: readonly ToolSelectionSkillDescriptor[];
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
  const candidateToolNames = input.tools.map((t) => t.name);
  const validNames = new Set(candidateToolNames);
  const pinnedToolNames = (input.alwaysIncludeTools ?? []).filter((name) =>
    validNames.has(name),
  );
  const skills = input.skills ?? [];
  const availableSkillNames = skills.map((s) => s.name);

  const selectionSpan = input.tracer?.start(
    "agent.tool_selection",
    "span",
    input.trace,
    {
      "langfuse.observation.input": {
        userPrompt: input.userPrompt,
        candidateTools: candidateToolNames,
        alwaysIncludeTools: pinnedToolNames,
        availableSkills: availableSkillNames,
      },
      "langfuse.observation.metadata.candidateTools": candidateToolNames,
      "langfuse.observation.metadata.alwaysIncludeTools": pinnedToolNames,
      "langfuse.observation.metadata.availableSkills": availableSkillNames,
    },
  );

  const finishSelectionSpan = (details: {
    selectedTools: readonly string[];
    droppedTools: readonly string[];
    reason: string;
    pinnedAddedTools?: readonly string[];
    modelSelectedTools?: readonly string[];
    candidate?: ResolvedModelCandidate;
    level?: "WARNING" | "ERROR";
    stage?: string;
    code?: string | number;
    errorMessage?: string;
  }) => {
    selectionSpan?.end({
      "langfuse.observation.output": {
        candidateTools: candidateToolNames,
        selectedTools: details.selectedTools,
        droppedTools: details.droppedTools,
        ...(details.pinnedAddedTools
          ? { pinnedAddedTools: details.pinnedAddedTools }
          : {}),
        ...(details.modelSelectedTools
          ? { modelSelectedTools: details.modelSelectedTools }
          : {}),
        reason: details.reason,
        ...(details.stage ? { stage: details.stage } : {}),
        ...(details.code !== undefined ? { code: details.code } : {}),
        ...(details.errorMessage ? { errorMessage: details.errorMessage } : {}),
      },
      "langfuse.observation.metadata.candidateTools": [...candidateToolNames],
      "langfuse.observation.metadata.selectedTools": [...details.selectedTools],
      "langfuse.observation.metadata.droppedTools": [...details.droppedTools],
      "langfuse.observation.metadata.reason": details.reason,
      ...(details.candidate
        ? {
            "langfuse.observation.metadata.providerId": details.candidate.providerId,
            "langfuse.observation.metadata.modelId": details.candidate.modelId,
          }
        : {}),
      ...(details.stage ? { "langfuse.observation.metadata.stage": details.stage } : {}),
      ...(details.code !== undefined
        ? { "langfuse.observation.metadata.code": details.code }
        : {}),
      ...(details.level ? { "langfuse.observation.level": details.level } : {}),
      ...(details.errorMessage
        ? { "langfuse.observation.status_message": details.errorMessage }
        : {}),
    });
  };

  const threshold = input.minToolsForSelection ?? 4;
  if (input.tools.length <= threshold) {
    finishSelectionSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: "below_threshold",
    });
    return { selectedToolNames: null, skippedReason: "below_threshold" };
  }

  let plan: TierExecutionPlan | undefined;
  try {
    plan = input.resolveSmallPlan();
  } catch (error) {
    if (error instanceof TierResolutionError && error.code === "TIER_NOT_CONFIGURED") {
      finishSelectionSpan({
        selectedTools: candidateToolNames,
        droppedTools: [],
        reason: "small_tier_not_configured",
      });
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
      finishSelectionSpan({
        selectedTools: candidateToolNames,
        droppedTools: [],
        reason: detail.reason,
        level: "ERROR",
        stage: detail.stage,
        code: detail.code,
        errorMessage: detail.reason,
      });
      return {
        selectedToolNames: null,
        skippedReason: detail.code,
        errorDetail: detail,
      };
    }
    finishSelectionSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: error instanceof Error ? error.message : String(error),
      level: "ERROR",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  if (!plan || plan.candidates.length === 0) {
    finishSelectionSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: "small_tier_not_configured",
    });
    return { selectedToolNames: null, skippedReason: "small_tier_not_configured" };
  }
  // Skip pre-turn tool selection if no dedicated small model or explicit fallback exists,
  // and strip cross-tier fallback/escalation candidates so a failing small model never triggers a redundant main call.
  const dedicatedCandidates = plan.candidates.filter(
    (c) =>
      c.routingSource !== "explicit-escalation" &&
      c.routingSource !== "auto-fallback",
  );
  if (dedicatedCandidates.length === 0) {
    finishSelectionSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: "small_tier_not_dedicated",
    });
    return { selectedToolNames: null, skippedReason: "small_tier_not_dedicated" };
  }
  const dedicatedPlan: TierExecutionPlan = {
    ...plan,
    candidates: dedicatedCandidates,
  };

  const catalogLines = input.tools
    .map((tool) => {
      const summary = (tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
      return `- ${tool.name}: ${summary}`;
    })
    .join("\n");

  const skillLines = skills
    .map((skill) => {
      const summary = (skill.description ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
      return `- ${skill.name}: ${summary}`;
    })
    .join("\n");

  const systemPrompt = [
    "You select the subset of tools relevant to the user's request.",
    'Return ONLY a compact JSON object matching {"tools": ["tool_name"]}.',
    "Only include tool names present in the provided list. If no tools are needed, return {\"tools\": []}.",
    "When the request matches any listed skill (for example connector or CLI skills), include \"read\" to inspect its SKILL.md and \"bash\" when the skill executes CLI or shell commands, alongside any dedicated tools.",
  ].join("\n");

  const userPrompt = [
    "Available tools:",
    catalogLines,
    ...(skillLines
      ? [
          "",
          "Available skills (loaded via read; CLI-based skills run commands via bash):",
          skillLines,
        ]
      : []),
    "",
    "User request:",
    input.userPrompt,
  ].join("\n");

  try {
    const { result, selectedCandidate } = await executeWithExplicitFallback(
      dedicatedPlan,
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
      finishSelectionSpan({
        selectedTools: candidateToolNames,
        droppedTools: [],
        reason: "invalid_tool_selector_output",
        candidate: selectedCandidate,
        level: "WARNING",
      });
      return {
        selectedToolNames: null,
        candidate: selectedCandidate,
        skippedReason: "invalid_tool_selector_output",
      };
    }

    const parsedSet = new Set(parsed);
    const merged = new Set(parsed);
    for (const pinned of pinnedToolNames) {
      merged.add(pinned);
    }
    const selectedTools = [...merged];
    const droppedTools = candidateToolNames.filter((name) => !merged.has(name));
    const pinnedAddedTools = selectedTools.filter((name) => !parsedSet.has(name));

    finishSelectionSpan({
      selectedTools,
      droppedTools,
      pinnedAddedTools,
      modelSelectedTools: parsed,
      reason: "selected",
      candidate: selectedCandidate,
    });

    return {
      selectedToolNames: selectedTools,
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
      finishSelectionSpan({
        selectedTools: candidateToolNames,
        droppedTools: [],
        reason: detail.reason,
        level: "ERROR",
        stage: detail.stage,
        code: detail.code,
        errorMessage: detail.reason,
      });
      return {
        selectedToolNames: null,
        skippedReason: detail.code,
        errorDetail: detail,
      };
    }
    finishSelectionSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: error instanceof Error ? error.message : String(error),
      level: "ERROR",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  compact,
  SessionManager,
  type ExtensionFactory,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { NOOP_TRACER, type LangfuseTracer, type TraceContext } from "../../telemetry/langfuse.js";
import { wrapStreamFnWithLangfuse } from "../../telemetry/llm-observer.js";
import {
  executeWithExplicitFallback,
  TierResolutionError,
  type AgentModelTier,
  type ResolvedModelCandidate,
  type TaskModelCallRecord,
  type TierExecutionPlan,
  type TierModelBinding,
} from "../tiered-models.js";
import { DELEGATE_SUBTASK_TOOL, type DelegateSubtaskResult } from "../tools/delegate-subtask.js";
import { resolvePiModelAndStream, type ModelStreamConfig } from "./model-resolver.js";
import { createPiSession, type PiSessionConfig } from "./pi-session.js";
import { createPiExtensionUi } from "./pi-extension-ui.js";
import { routeToolsDeterministic } from "./tool-router.js";
import {
  resolveDedicatedSmallPlan,
  selectToolsWithSmallModel,
  startToolSelectionSpan,
  type ToolSelectionCandidateDescriptor,
  type ToolSelectionSkillDescriptor,
} from "./tool-selector.js";

export interface TieredRunnerDeps {
  resolveTierPlan?: (
    tier: AgentModelTier,
    override?: TierModelBinding,
  ) => TierExecutionPlan;
  buildModelStreamConfig?: (candidate: ResolvedModelCandidate) => ModelStreamConfig;
  tracer?: LangfuseTracer;
  getTraceContext: () => TraceContext | undefined;
  onCallRecorded: (record: TaskModelCallRecord) => void;
}

export function resolveCandidateStreamConfig(
  baseConfig: PiSessionConfig,
  candidate: ResolvedModelCandidate,
  callLabel: string | undefined,
  onCallRecorded: (record: TaskModelCallRecord) => void,
): PiSessionConfig {
  const built = baseConfig.buildModelStreamConfig
    ? baseConfig.buildModelStreamConfig(candidate)
    : baseConfig;
  return {
    ...baseConfig,
    ...built,
    modelTier: candidate.tier,
    providerId: candidate.providerId,
    routingSource: candidate.routingSource,
    callLabel,
    onCallRecorded,
  };
}

export async function runSmallModelCompactionHook(
  event: SessionBeforeCompactEvent,
  deps: TieredRunnerDeps,
): Promise<SessionBeforeCompactResult | undefined> {
  if (!deps.resolveTierPlan || !deps.buildModelStreamConfig) {
    return undefined;
  }

  let plan: TierExecutionPlan;
  try {
    plan = deps.resolveTierPlan("small");
  } catch (error) {
    if (error instanceof TierResolutionError && error.code === "TIER_NOT_CONFIGURED") {
      return undefined;
    }
    throw error;
  }

  const tracer = deps.tracer ?? NOOP_TRACER;
  const { result } = await executeWithExplicitFallback(
    plan,
    async (candidate) => {
      const modelConfig = deps.buildModelStreamConfig!(candidate);
      const resolved = resolvePiModelAndStream(modelConfig);
      const baseStream: StreamFn =
        resolved.streamFn ??
        ((m, ctx, opts) => {
          throw new Error(`Missing streamFn for compaction model ${m.id}`);
        });

      const observedStreamFn = wrapStreamFnWithLangfuse(baseStream, {
        tracer,
        getTraceContext: deps.getTraceContext,
        modelTier: "small",
        providerId: candidate.providerId,
        routingSource: candidate.routingSource,
        callLabel: "compaction",
        onCallRecorded: deps.onCallRecorded,
      });

      const resolvedAuth = resolved.models
        ? await resolved.models.getAuth(resolved.model)
        : undefined;
      const authHeaders: Record<string, string> | undefined = resolvedAuth?.auth.headers
        ? Object.fromEntries(
            Object.entries(resolvedAuth.auth.headers).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : undefined;
      const apiKey = modelConfig.apiKey ?? resolvedAuth?.auth.apiKey;

      return await compact(
        event.preparation,
        resolved.model,
        apiKey,
        authHeaders,
        event.customInstructions,
        event.signal,
        undefined,
        observedStreamFn,
      );
    },
    { signal: event.signal },
  );

  return { compaction: result };
}

export async function applySmallModelToolSelection(input: {
  userPrompt: string;
  availableTools: readonly ToolSelectionCandidateDescriptor[];
  availableSkills?: readonly ToolSelectionSkillDescriptor[];
  setActiveToolsByName: (toolNames: string[]) => void;
  deps: TieredRunnerDeps;
  alwaysIncludeTools?: readonly string[];
  signal?: AbortSignal;
}): Promise<boolean> {
  if (!input.deps.resolveTierPlan || !input.deps.buildModelStreamConfig) return false;
  const resolveSmallPlan = () => {
    const smallPlan = input.deps.resolveTierPlan!("small");
    if (smallPlan.candidates[0]?.routingSource === "provider-recommended") {
      try {
        const mainLead = input.deps.resolveTierPlan!("main").candidates[0];
        const smallLead = smallPlan.candidates[0];
        if (
          mainLead &&
          smallLead &&
          mainLead.providerId === smallLead.providerId &&
          mainLead.modelId === smallLead.modelId
        ) {
          return undefined;
        }
      } catch {
        // Proceed with smallPlan if main cannot be resolved.
      }
    }
    return smallPlan;
  };

  const trace = input.deps.getTraceContext();
  const candidateToolNames = input.availableTools.map((t) => t.name);
  const validNames = new Set(candidateToolNames);
  const pinnedToolNames = (input.alwaysIncludeTools ?? []).filter((name) =>
    validNames.has(name),
  );
  const skills = input.availableSkills ?? [];

  const emitSpan = (details: Parameters<ReturnType<typeof startToolSelectionSpan>>[0]) => {
    startToolSelectionSpan({
      tracer: input.deps.tracer,
      trace,
      userPrompt: input.userPrompt,
      candidateToolNames,
      pinnedToolNames,
      availableSkillNames: skills.map((s) => s.name),
    })(details);
  };

  let resolvedPlan: ReturnType<typeof resolveDedicatedSmallPlan>;
  try {
    resolvedPlan = resolveDedicatedSmallPlan(resolveSmallPlan);
  } catch (error) {
    emitSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: error instanceof Error ? error.message : String(error),
      level: "ERROR",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  if (!resolvedPlan.ok) {
    const detail = resolvedPlan.errorDetail;
    emitSpan({
      selectedTools: candidateToolNames,
      droppedTools: [],
      reason: detail?.reason ?? resolvedPlan.skippedReason,
      ...(detail
        ? {
            level: "ERROR" as const,
            stage: detail.stage,
            code: detail.code,
            errorMessage: detail.reason,
          }
        : {}),
    });
    return false;
  }

  const route = routeToolsDeterministic({
    userPrompt: input.userPrompt,
    tools: input.availableTools,
    skills,
    alwaysIncludeTools: input.alwaysIncludeTools,
  });

  if (route.confidence === "high") {
    if (route.reason === "below_threshold") {
      emitSpan({
        selectedTools: candidateToolNames,
        droppedTools: [],
        reason: "below_threshold",
      });
      return false;
    }
    const selectedSet = new Set(route.selectedToolNames);
    const matchedSet = new Set(route.matchedToolNames);
    emitSpan({
      selectedTools: route.selectedToolNames,
      droppedTools: candidateToolNames.filter((name) => !selectedSet.has(name)),
      pinnedAddedTools: route.selectedToolNames.filter((name) => !matchedSet.has(name)),
      modelSelectedTools: route.matchedToolNames,
      reason: route.reason,
    });
    if (route.selectedToolNames.length > 0) {
      input.setActiveToolsByName(route.selectedToolNames);
      return true;
    }
    return false;
  }

  const result = await selectToolsWithSmallModel({
    userPrompt: input.userPrompt,
    tools: input.availableTools,
    skills,
    resolveSmallPlan,
    preResolvedPlan: resolvedPlan.plan,
    buildModelStreamConfig: input.deps.buildModelStreamConfig,
    alwaysIncludeTools: input.alwaysIncludeTools,
    signal: input.signal,
    tracer: input.deps.tracer,
    trace,
    onCallRecorded: input.deps.onCallRecorded,
  });

  if (result.selectedToolNames && result.selectedToolNames.length > 0) {
    input.setActiveToolsByName(result.selectedToolNames);
    return true;
  }
  return false;
}

export function createIsolatedSubtaskRunner(input: {
  baseConfig: PiSessionConfig;
  workspaceRoot: string;
  stateDirectory: string;
  subtaskTools: AgentTool<any>[] | (() => AgentTool<any>[]);
  deps: TieredRunnerDeps;
}): (request: {
  objective: string;
  context: string;
  allowedTools?: string[];
  signal?: AbortSignal;
}) => Promise<DelegateSubtaskResult> {
  return async (request) => {
    const allowedSet =
      request.allowedTools && request.allowedTools.length > 0
        ? new Set(request.allowedTools.filter((n) => n !== DELEGATE_SUBTASK_TOOL))
        : null;

    const resolvedSubtaskTools =
      typeof input.subtaskTools === "function" ? input.subtaskTools() : input.subtaskTools;
    const candidateTools = resolvedSubtaskTools.filter(
      (tool) => tool.name !== DELEGATE_SUBTASK_TOOL && (!allowedSet || allowedSet.has(tool.name)),
    );

    const resolveSubagentPlan = (): TierExecutionPlan => {
      if (!input.deps.resolveTierPlan) {
        throw new TierResolutionError({
          stage: "model_resolution",
          code: "TIER_NOT_CONFIGURED",
          reason: "Subagent execution requires resolveTierPlan on executor config.",
        });
      }
      return input.deps.resolveTierPlan("subagent");
    };

    const plan = resolveSubagentPlan();
    const traceCtx = input.deps.getTraceContext();
    const span = input.deps.tracer?.start("agent.subtask", "span", traceCtx, {
      "langfuse.observation.input": {
        objective: request.objective,
        hasContext: Boolean(request.context),
        allowedTools: candidateTools.map((t) => t.name),
      },
    });

    const isolatedPrompt = request.context
      ? `[Context]\n${request.context}\n\n[Objective]\n${request.objective}`
      : `[Objective]\n${request.objective}`;

    try {
      const { result, selectedCandidate } = await executeWithExplicitFallback(
        plan,
        async (candidate) => {
          const manager = SessionManager.inMemory(input.workspaceRoot);
          const candidateConfig = resolveCandidateStreamConfig(
            {
              ...input.baseConfig,
              customTools: candidateTools,
            },
            candidate,
            "subtask",
            input.deps.onCallRecorded,
          );

          let lastAssistant: AssistantMessage | undefined;
          let toolCallsExecuted = 0;

          const extension: ExtensionFactory = (pi) => {
            pi.on("before_agent_start", async (event) => {
              event.systemPromptOptions.customPrompt =
                "You are an isolated Super LOOI subagent. Complete only the delegated objective accurately using the provided context and tools. Do not assume hidden parent chat history.";
              return undefined;
            });
          };

          const session = await createPiSession({
            config: candidateConfig,
            workspaceRoot: input.workspaceRoot,
            stateDirectory: input.stateDirectory,
            sessionManager: manager,
            extension,
            tools: candidateTools,
            isolatedToolSet: true,
            tracer: input.deps.tracer,
            getTraceContext: () => traceCtx,
            getStep: () => 0,
            onGeneration: () => {},
          });

          try {
            await session.bindExtensions({
              mode: "rpc",
              uiContext: createPiExtensionUi(session, {
                interact: async () => ({ outcome: "cancelled" }),
                notify: () => {},
              }),
              onError: () => {},
            });

            session.subscribe((event) => {
              if (event.type === "message_end" && event.message.role === "assistant") {
                lastAssistant = event.message;
              } else if (event.type === "tool_execution_start") {
                toolCallsExecuted++;
              }
            });

            await session.prompt(isolatedPrompt);
            await session.waitForIdle();

            if (lastAssistant?.stopReason === "error" || lastAssistant?.stopReason === "aborted") {
              throw new TierResolutionError({
                stage: "model_execution",
                code: "SUBAGENT_MODEL_FAILED",
                reason:
                  lastAssistant.errorMessage ||
                  lastAssistant.stopReason ||
                  "Subagent stream terminated in error",
                providerId: candidate.providerId,
                modelId: candidate.modelId,
                authType: candidate.authType,
              });
            }

            const answer = lastAssistant ? contentText(lastAssistant.content).trim() : "";
            return { answer, toolCallsExecuted };
          } finally {
            session.dispose();
          }
        },
        { signal: request.signal },
      );

      const output: DelegateSubtaskResult = {
        objective: request.objective,
        answer: result.answer,
        providerId: selectedCandidate.providerId,
        modelId: selectedCandidate.modelId,
        routingSource: selectedCandidate.routingSource,
        isolatedContext: true,
        toolCallsExecuted: result.toolCallsExecuted,
      };
      span?.end({
        "langfuse.observation.output": output,
      });
      return output;
    } catch (error) {
      span?.end({
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": String(error),
      });
      throw error;
    }
  };
}

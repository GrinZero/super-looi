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
import {
  createPiSession,
  ensureBaselineActiveTools,
  type PiSessionConfig,
} from "./pi-session.js";
import { createPiExtensionUi } from "./pi-extension-ui.js";
import { createOpenAIWebSearch, hasOpenAIWebSearch } from "./openai-web-search.js";

const EXACT_TOOL_NAME = /^[A-Za-z0-9_.:-]+$/;

/** Tools permanently forbidden inside subagents (prevent recursion, raw powershell, and background UI prompts). */
export const SUBAGENT_FORBIDDEN_TOOLS = new Set<string>([
  DELEGATE_SUBTASK_TOOL,
  "ask_user_question",
  "powershell",
]);

function isAllowedSubagentToolName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith("+") &&
    !name.startsWith("-") &&
    EXACT_TOOL_NAME.test(name) &&
    !SUBAGENT_FORBIDDEN_TOOLS.has(name)
  );
}

/**
 * Side-effecting host/embodied tools omitted from subagents by default.
 * Parent tasks may still grant them explicitly via `delegate_subtask({ allowedTools })`,
 * where parent approval and `beforeToolCall` guardrails continue to apply.
 */
export const SUBAGENT_DEFAULT_EXCLUDED_TOOLS = new Set<string>([
  "control_looi_body",
  "control_home_device",
  "propose_announcement",
  "manage_schedule",
  "manage_quiet_hours",
  "manage_work_item",
]);

type SubagentTool = AgentTool<any> & {
  exposure?: string;
  defaultActive?: boolean;
};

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
        ((m, _ctx, _opts) => {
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

function makeSubagentAbortError(candidate: ResolvedModelCandidate): TierResolutionError {
  return new TierResolutionError({
    stage: "model_execution",
    code: "SUBAGENT_ABORTED",
    reason: "Subagent cancelled",
    providerId: candidate.providerId,
    modelId: candidate.modelId,
    authType: candidate.authType,
  });
}

export function createIsolatedSubtaskRunner(input: {
  baseConfig: PiSessionConfig;
  workspaceRoot: string;
  stateDirectory: string;
  subtaskTools: AgentTool<any>[] | (() => AgentTool<any>[]);
  skillPaths?: readonly string[];
  deps: TieredRunnerDeps;
  evaluateToolCall?: (event: {
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
  }) => Promise<{ block: true; reason: string } | undefined>;
  onFileArtifact?: (filePath: string) => void;
  enableWebSearch?: boolean;
  onProgress?: (event: {
    phase: "thinking" | "tool_start" | "tool_end";
    toolName?: string;
    summary: string;
  }) => void;
}): (request: {
  objective: string;
  context: string;
  allowedTools?: string[];
  signal?: AbortSignal;
}) => Promise<DelegateSubtaskResult> {
  return async (request) => {
    const requestedAllowlist =
      request.allowedTools !== undefined
        ? [
            ...new Set(
              request.allowedTools
                .map((n) => n.trim())
                .filter((n) => isAllowedSubagentToolName(n)),
            ),
          ]
        : undefined;
    const requestedAllowSet = requestedAllowlist ? new Set(requestedAllowlist) : undefined;
    const allowSearchableDeferred = Boolean(requestedAllowSet?.has("tool_search"));

    const resolvedSubtaskTools = (
      typeof input.subtaskTools === "function" ? input.subtaskTools() : input.subtaskTools
    ) as SubagentTool[];

    const candidateTools: SubagentTool[] = [];
    const searchableDeferredNames: string[] = [];
    for (const tool of resolvedSubtaskTools) {
      if (SUBAGENT_FORBIDDEN_TOOLS.has(tool.name)) continue;
      if (requestedAllowSet) {
        if (requestedAllowSet.has(tool.name)) {
          // Explicitly named tools (including deferred plugin tools and `bash`) must be active immediately.
          candidateTools.push({
            ...tool,
            exposure: "direct",
            defaultActive: true,
          });
        } else if (
          allowSearchableDeferred &&
          !SUBAGENT_DEFAULT_EXCLUDED_TOOLS.has(tool.name) &&
          (tool.exposure === "deferred" || tool.exposure === "codemode")
        ) {
          candidateTools.push(tool);
          searchableDeferredNames.push(tool.name);
        }
      } else {
        if (SUBAGENT_DEFAULT_EXCLUDED_TOOLS.has(tool.name)) continue;
        candidateTools.push(tool);
      }
    }

    const sessionAllowedTools = requestedAllowlist
      ? [...new Set([...requestedAllowlist, ...searchableDeferredNames])]
      : undefined;
    const enableWebSearch =
      input.enableWebSearch !== false &&
      (!requestedAllowSet || requestedAllowSet.has("web_search"));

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
        allowedTools: sessionAllowedTools ?? candidateTools.map((t) => t.name),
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
          const { customTools: _ignoredParentCustomTools, ...baseWithoutCustomTools } = input.baseConfig;
          const candidateConfig = resolveCandidateStreamConfig(
            {
              ...baseWithoutCustomTools,
              resources: {
                ...baseWithoutCustomTools.resources,
                noContextFiles: true,
                noPromptTemplates: true,
                ...(input.skillPaths?.length
                  ? {
                      additionalSkillPaths: [
                        ...(baseWithoutCustomTools.resources?.additionalSkillPaths ?? []),
                        ...input.skillPaths,
                      ],
                    }
                  : {}),
              },
            },
            candidate,
            "subtask",
            input.deps.onCallRecorded,
          );

          let lastAssistant: AssistantMessage | undefined;
          let toolCallsExecuted = 0;
          let extensionsBound = false;
          const subagentWebSearch = enableWebSearch
            ? createOpenAIWebSearch((event) => {
                if (event.phase === "start") {
                  toolCallsExecuted++;
                  input.onProgress?.({
                    phase: "tool_start",
                    toolName: "web_search",
                    summary: "Subagent · web_search",
                  });
                } else {
                  input.onProgress?.({
                    phase: "tool_end",
                    toolName: "web_search",
                    summary:
                      event.result?.status === "failed"
                        ? "Subagent · web_search failed"
                        : "Subagent · web_search",
                  });
                }
              })
            : undefined;

          const extension: ExtensionFactory = (pi) => {
            pi.on("before_agent_start", async (event, ctx) => {
              const searchHint =
                !requestedAllowSet || requestedAllowSet.has("tool_search")
                  ? " Use `tool_search` to load deferred plugin tools when needed, and read relevant `SKILL.md` files from `<available_skills>` when applicable."
                  : "";
              const webHint =
                subagentWebSearch && ctx.model && hasOpenAIWebSearch(ctx.model)
                  ? " Native `web_search` is available for live web lookups."
                  : "";
              event.systemPromptOptions.customPrompt =
                `You are an isolated Super LOOI subagent. Complete only the delegated objective accurately using the provided context and tools.${searchHint}${webHint} Do not assume hidden parent chat history, and report real tool or failure details transparently.`;
              return undefined;
            });
            if (subagentWebSearch) {
              pi.on("before_provider_request", (event, ctx) =>
                ctx.model ? subagentWebSearch.onPayload(event.payload, ctx.model) : undefined,
              );
              pi.on("provider_stream_event", (event, ctx) => {
                if (ctx.model) return subagentWebSearch.onProviderStreamEvent(event.data, ctx.model);
              });
              pi.on("message_end", (event) => {
                if (event.message.role === "assistant") subagentWebSearch.decorateMessage(event.message);
              });
            }
            if (input.evaluateToolCall) {
              const guard = input.evaluateToolCall;
              pi.on("tool_call", async (event) =>
                guard({
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  input: event.input,
                }),
              );
            }
            if (input.onFileArtifact) {
              const recordArtifact = input.onFileArtifact;
              pi.on("tool_result", (event) => {
                if (
                  ["read", "write", "edit"].includes(event.toolName) &&
                  !event.isError &&
                  typeof event.input.path === "string"
                ) {
                  recordArtifact(event.input.path);
                }
              });
            }
          };

          const session = await createPiSession({
            config: candidateConfig,
            workspaceRoot: input.workspaceRoot,
            stateDirectory: input.stateDirectory,
            sessionManager: manager,
            extension,
            tools: candidateTools,
            ...(sessionAllowedTools !== undefined ? { allowedTools: sessionAllowedTools } : {}),
            tracer: input.deps.tracer,
            getTraceContext: () => traceCtx,
            getStep: () => 0,
            onGeneration: () => {},
          });

          const onAbort = () => {
            void session.abort().catch(() => {});
          };
          request.signal?.addEventListener("abort", onAbort, { once: true });
          try {
            if (request.signal?.aborted) {
              throw makeSubagentAbortError(candidate);
            }
            await session.bindExtensions({
              mode: "rpc",
              uiContext: createPiExtensionUi(session, {
                interact: async () => ({ outcome: "cancelled" }),
                notify: () => {},
              }),
              onError: () => {},
            });
            extensionsBound = true;

            if (sessionAllowedTools === undefined) {
              ensureBaselineActiveTools(session, candidateTools);
            } else if (allowSearchableDeferred && searchableDeferredNames.length > 0 && requestedAllowSet) {
              session.setActiveToolsByName(
                session.getActiveToolNames().filter((name) => requestedAllowSet.has(name)),
              );
            }

            session.subscribe((event) => {
              if (event.type === "message_end" && event.message.role === "assistant") {
                lastAssistant = event.message;
              } else if (event.type === "tool_execution_start") {
                toolCallsExecuted++;
                input.onProgress?.({
                  phase: "tool_start",
                  toolName: event.toolName,
                  summary: `Subagent · ${event.toolName}`,
                });
              } else if (event.type === "tool_execution_end") {
                input.onProgress?.({
                  phase: "tool_end",
                  toolName: event.toolName,
                  summary: event.isError
                    ? `Subagent · ${event.toolName} failed`
                    : `Subagent · ${event.toolName}`,
                });
              }
            });

            if (request.signal?.aborted) {
              throw makeSubagentAbortError(candidate);
            }
            await session.prompt(isolatedPrompt);
            await session.waitForIdle();

            if (request.signal?.aborted || lastAssistant?.stopReason === "aborted") {
              throw makeSubagentAbortError(candidate);
            }

            if (lastAssistant?.stopReason === "error") {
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
            request.signal?.removeEventListener("abort", onAbort);
            try {
              if (extensionsBound) {
                await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
              }
            } catch {
              // Best-effort extension cleanup on subagent teardown.
            } finally {
              session.dispose();
            }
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

import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { contentText, getCurrentSystemMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type AgentSession, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  evaluateScheduledToolPolicy,
  isCheckOnlyAllowedToolName,
  isSideEffectToolCall,
} from "../../schedule/check-policy.js";
import {
  AgentExecutionError,
  type AgentCommandEvidence,
  type AgentFailureInfo,
  type AgentInteractionAnswer,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentStepEvent,
  type AgentStopResult,
  type AgentTask,
  type AgentToolFailureEvidence,
} from "../executor.js";
import {
  InteractionGate,
  type ApprovalActionReplayGuard,
  type ToolApprovalRule,
} from "../governance/index.js";
import {
  buildAgentTurnSystemAddendum,
  DEFAULT_TASK_ASSISTANT_SYSTEM_PROMPT,
} from "../prompts/index.js";
import {
  WorkspaceArtifactTracker,
  createWorkspaceCodingTools,
} from "../tools/index.js";
import { DELEGATE_SUBTASK_TOOL } from "../tools/delegate-subtask.js";
import {
  aggregateTaskModelUsage,
  executeWithExplicitFallback,
  TierResolutionError,
  type TaskModelCallRecord,
} from "../tiered-models.js";
import {
  createPiSession,
  DEFAULT_ACTIVE_TOOLS,
  type PiSessionConfig,
} from "./pi-session.js";
import { createPiExtensionUi } from "./pi-extension-ui.js";
import { createOpenAIWebSearch, hasOpenAIWebSearch } from "./openai-web-search.js";
import {
  applySmallModelToolSelection,
  createIsolatedSubtaskRunner,
  resolveCandidateStreamConfig,
  runSmallModelCompactionHook,
  type TieredRunnerDeps,
} from "./tiered-runner-support.js";
import type { LangfuseTracer, Observation, TraceContext } from "../../telemetry/langfuse.js";

const ALWAYS_INCLUDED_CORE_TOOLS = [
  "read",
  "ls",
  "find",
  "grep",
  "tool_search",
  DELEGATE_SUBTASK_TOOL,
  "ask_user_question",
] as const;

const MAX_KNOWN_WORKSPACE_ROOTS = 256;
const knownWorkspaceRoots = new Set<string>();

function ensureWorkspaceRoot(workspaceRoot: string): void {
  if (knownWorkspaceRoots.has(workspaceRoot)) return;
  fs.mkdirSync(workspaceRoot, { recursive: true });
  knownWorkspaceRoots.add(workspaceRoot);
  if (knownWorkspaceRoots.size > MAX_KNOWN_WORKSPACE_ROOTS) {
    const oldest = knownWorkspaceRoots.keys().next().value;
    if (oldest !== undefined) knownWorkspaceRoots.delete(oldest);
  }
}

export async function awaitWithin(
  promise: Promise<unknown>,
  milliseconds: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface PiTaskRunnerConfig extends PiSessionConfig {
  systemPrompt?: string;
  tracer?: LangfuseTracer;
  deadlineMs?: number;
  maxSteps?: number;
  maxToolCalls?: number;
  interactionTimeoutMs?: number;
  stopGraceMs?: number;
  commandTimeoutMs?: number;
  customTools?: AgentTool<any>[];
  additionalTools?: AgentTool<any>[];
}

export interface PiTaskRunnerHost {
  config: PiTaskRunnerConfig;
  approvalPolicy: ToolApprovalRule;
  replayGuard: ApprovalActionReplayGuard;
  sessionsDirectory: string;
  isExecutorClosed: () => boolean;
  updateTask: (task: AgentTask) => void;
  onFinished: (taskId: string) => void;
}

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    try {
      return contentText(content as Parameters<typeof contentText>[0]).trim();
    } catch {
      // Fallback for non-standard content blocks.
    }
  }
  return "";
}

function extractErrorCodeFromMessage(message?: string): string | number | undefined {
  if (!message) return undefined;
  const bracketed = message.match(/^\[([A-Za-z0-9_.-]+)\]/);
  if (bracketed?.[1]) return bracketed[1];
  const httpStatus = message.match(/\b(400|401|402|403|404|408|409|413|422|429|500|502|503|504)\b/);
  if (httpStatus?.[1]) return Number(httpStatus[1]);
  const codeField = message.match(/\b(?:code|error_code)[:=\s]+["']?([A-Za-z0-9_.-]+)["']?/i);
  if (codeField?.[1]) return codeField[1];
  return undefined;
}

function extractObjectCode(error: unknown): string | number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (typeof candidate.code === "string" || typeof candidate.code === "number") {
    return candidate.code;
  }
  if (typeof candidate.status === "number") return candidate.status;
  if (typeof candidate.statusCode === "number") return candidate.statusCode;
  if (typeof candidate.$metadata?.httpStatusCode === "number") {
    return candidate.$metadata.httpStatusCode;
  }
  if (error instanceof Error) {
    return extractErrorCodeFromMessage(error.message);
  }
  return undefined;
}

/**
 * Binds one official Pi AgentSession to App task records, shell handles,
 * interaction UI, execution budgets and bounded shutdown.
 */
import { describeTool } from "./tool-inventory.js";

export class PiTaskRunner {
  readonly promise: Promise<AgentRunResult>;
  private session?: AgentSession;
  private resolveSession!: (session: AgentSession | undefined) => void;
  private sessionReady!: Promise<AgentSession | undefined>;
  private resolveStartup!: (session: AgentSession | undefined) => void;
  private startupDone!: Promise<AgentSession | undefined>;
  private extensionsStarted = false;
  private shutdownPromise?: Promise<void>;
  private shutdownFailure?: string;
  private stopPromise?: Promise<AgentStopResult>;
  private stopped = false;
  private taskFailure?: AgentFailureInfo;
  private readonly pendingShell = new Set<string>();
  private readonly killShells = new Set<() => void>();
  private readonly interactionGate: InteractionGate;
  private trace?: Observation;
  private generationContext?: TraceContext;

  constructor(
    private readonly task: AgentTask,
    private readonly prompt: string,
    private readonly options: AgentRunOptions,
    private readonly host: PiTaskRunnerHost,
  ) {
    this.interactionGate = new InteractionGate({
      task: this.task,
      timeoutMs: this.host.config.interactionTimeoutMs ?? 120_000,
      replayGuard: this.host.replayGuard,
      isStopped: () => this.stopped,
      onUpdate: () => this.host.updateTask(this.task),
      emit: (event) => this.emit(event),
    });
    this.resetAttemptLifecycle();
    this.promise = Promise.resolve().then(() => this.execute());
  }

  private resetAttemptLifecycle(): void {
    this.session = undefined;
    this.extensionsStarted = false;
    this.shutdownPromise = undefined;
    this.shutdownFailure = undefined;
    this.sessionReady = new Promise<AgentSession | undefined>((resolve) => {
      this.resolveSession = resolve;
    });
    this.startupDone = new Promise<AgentSession | undefined>((resolve) => {
      this.resolveStartup = resolve;
    });
  }

  registeredTools() {
    return this.session?.getAllTools().map(describeTool);
  }

  respond(requestId: string, answer: AgentInteractionAnswer): void {
    this.interactionGate.respond(requestId, answer);
  }

  async sendMessage(message: string, behavior: "steer" | "followUp"): Promise<"queued" | "handled"> {
    const session = await this.sessionReady;
    if (!session || this.stopped || !session.isStreaming) {
      throw new AgentExecutionError(
        this.task.error ?? "Task has no active Pi run",
        this.task.id,
        {
          stage: "agent.message",
          code: "ERR_AGENT_TASK_NOT_ACTIVE",
        },
      );
    }
    return behavior === "steer" ? session.steer(message) : session.followUp(message);
  }

  cancel(): Promise<AgentStopResult> {
    if (this.stopPromise) return this.stopPromise;

    this.stopped = true;
    this.taskFailure ??= {
      stage: "agent.cancel",
      code: "ERR_AGENT_CANCELLED",
      reason: "Task cancelled",
    };
    this.interactionGate.cancelPending();
    for (const kill of this.killShells) kill();
    this.task.state = "cancelling";
    this.host.updateTask(this.task);

    this.stopPromise = (async () => {
      const graceMs = this.host.config.stopGraceMs ?? 3000;
      const agentExited = await awaitWithin(this.stopRuntime(), graceMs);
      const runtimeExited = agentExited && this.pendingShell.size === 0;
      const confirmed = runtimeExited;
      this.task.runtimeExited = runtimeExited;
      this.task.state = confirmed ? "cancelled" : "unknown";
      if (!confirmed) {
        const stopReason =
          this.shutdownFailure ??
          `Pi runtime stop exceeded ${graceMs} ms; startup, extension shutdown or local execution exit is unconfirmed`;
        this.task.error ??= stopReason;
        this.taskFailure = {
          stage: "agent.shutdown",
          code: "ERR_AGENT_STOP_UNCONFIRMED",
          reason: this.sanitize(stopReason),
        };
      }
      this.host.updateTask(this.task);
      return { state: this.task.state, runtimeExited, confirmed };
    })();
    return this.stopPromise;
  }

  private async stopRuntime(): Promise<void> {
    const session = await this.startupDone;
    if (!session) return;
    await session.abort();
    this.shutdownPromise ??= (async () => {
      try {
        if (this.extensionsStarted) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        if (this.shutdownFailure) throw new Error(this.shutdownFailure);
      } finally {
        session.dispose();
      }
      await session.settingsManager.flush();
      const settingsErrors = session.settingsManager.drainErrors();
      if (settingsErrors.length) throw new Error(settingsErrors.map(item => `${item.scope} ${item.path ?? ""}: ${item.error.message}`).join("; "));
    })().catch((error) => {
      this.shutdownFailure = `Pi session shutdown failed: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    });
    await this.shutdownPromise;
  }

  private emit(event: Omit<AgentStepEvent, "taskId" | "sessionId">): void {
    const item: AgentStepEvent = {
      ...event,
      taskId: this.task.id,
      sessionId: this.task.sessionId,
      interaction: this.task.interaction
        ? structuredClone(this.task.interaction)
        : undefined,
    };
    this.task.steps.push(item);
    if (this.task.steps.length > 300) this.task.steps.shift();
    this.host.updateTask(this.task);
    try {
      this.options.onStep?.(item);
    } catch {
      // optional observer
    }
  }

  private sanitize(message: string): string {
    let scrubbed = message;
    const key = (
      this.host.config.apiKey ?? process.env.LLM_API_KEY
    )?.trim();
    if (key && key.length >= 4) {
      scrubbed = scrubbed.replaceAll(key, "[redacted]");
    }
    if (this.host.config.redactSecrets) {
      scrubbed = this.host.config.redactSecrets(scrubbed);
    }
    scrubbed = scrubbed.replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]");
    return scrubbed;
  }

  private async waitForInteraction(kind: "approval" | "question", details: Record<string, unknown>, signal?: AbortSignal): Promise<AgentInteractionAnswer> {
    const observation = this.host.config.tracer?.start(`agent.${kind}`, "span", this.generationContext ?? this.trace?.context, {
      "langfuse.observation.input": details,
    });
    try {
      const answer = await this.interactionGate.wait(kind, details, signal);
      observation?.end({ "langfuse.observation.output": answer });
      return answer;
    } catch (error) {
      observation?.end({ "langfuse.observation.level": "ERROR", "langfuse.observation.status_message": String(error) });
      throw error;
    }
  }

  private async execute(): Promise<AgentRunResult> {
    const { task, prompt, options, host } = this;
    const { config } = host;
    const start = Date.now();
    const trace = config.tracer?.start(
      "agent.run",
      "agent",
      options.traceContext ?? (options.resume && task.trace ? {
        traceId: task.trace.traceId, parentSpanId: task.trace.spanId,
        traceName: "agent.run", sessionId: task.sessionId,
      } : {
        traceId: "",
        traceName: "agent.run",
        sessionId: task.sessionId,
      }),
      {
        "langfuse.observation.input": prompt,
        "langfuse.observation.metadata.taskId": task.id,
        "langfuse.observation.metadata.mode": options.mode ?? "text",
        "langfuse.observation.metadata.lane": options.lane ?? "foreground",
      },
    );
    this.trace = trace;
    if (trace?.spanId) {
      task.trace = { traceId: trace.context.traceId, spanId: trace.spanId };
      host.updateTask(task);
    }
    const toolTraces = new Map<string, Observation>();
    const toolFailures: AgentToolFailureEvidence[] = [];
    const blockedFailures = new Map<string, AgentToolFailureEvidence>();
    let tracedAnswer: string | undefined;
    let traceError = false;
    let toolCallsCount = 0;
    let step = 0;
    let promptHandled = false;
    const commandOutput: string[] = [];
    const extensionErrors: string[] = [];
    const executions: AgentCommandEvidence[] = [];
    const artifacts = new WorkspaceArtifactTracker(task.workspaceRoot, start);
    const callRecords: TaskModelCallRecord[] = [];
    const recordCall = (record: TaskModelCallRecord) => {
      callRecords.push(record);
    };
    const targetTier = options.modelTier ?? "main";
    let timer: ReturnType<typeof setTimeout> | undefined;

    const triggerFailureAbort = (failure: AgentFailureInfo) => {
      this.taskFailure = failure;
      task.error = failure.reason;
      void this.cancel().catch(() => {});
    };

    const abort = () => {
      const reasonObj = options.signal?.reason;
      if (!this.taskFailure) {
        const stage =
          reasonObj && typeof reasonObj === "object" && typeof (reasonObj as { stage?: unknown }).stage === "string"
            ? (reasonObj as { stage: string }).stage
            : "agent.cancel";
        const code = extractObjectCode(reasonObj) ?? "ERR_AGENT_CANCELLED";
        const reason =
          reasonObj instanceof Error
            ? reasonObj.message
            : typeof reasonObj === "string"
              ? reasonObj
              : "Task cancelled";
        this.taskFailure = { stage, code, reason: this.sanitize(reason) };
      }
      void this.cancel().catch(() => {});
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    timer = setTimeout(() => {
      triggerFailureAbort({
        stage: "agent.deadline",
        code: "ERR_AGENT_DEADLINE_EXCEEDED",
        reason: "Task deadline exceeded",
      });
    }, config.deadlineMs ?? 180_000);

    try {
      if (this.stopped) {
        const failure = this.taskFailure ?? {
          stage: "agent.startup",
          code: "ERR_AGENT_CANCELLED",
          reason: "Task cancelled before runtime startup",
        };
        throw new AgentExecutionError(failure.reason, task.id, { failure });
      }
      ensureWorkspaceRoot(task.workspaceRoot);

      const sessionFile = SessionManager.findById(
        task.workspaceRoot, task.sessionId, host.sessionsDirectory,
      );
      if (options.resume && !sessionFile) {
        throw new AgentExecutionError("Persisted session transcript was not found", task.id, {
          stage: "agent.session.resume",
          code: "ERR_SESSION_NOT_FOUND",
        });
      }
      const manager = sessionFile
        ? SessionManager.open(sessionFile, host.sessionsDirectory)
        : SessionManager.create(task.workspaceRoot, host.sessionsDirectory, { id: task.sessionId });
      const startTool = (callId: string, toolName: string, args: unknown) => {
        if (this.stopped) return;
        if (trace && config.tracer) {
          toolTraces.set(
            callId,
            config.tracer.start(`agent.tool.${toolName}`, "tool", this.generationContext ?? trace.context, {
              "langfuse.observation.input": args,
              "langfuse.observation.metadata.callId": callId,
            }),
          );
        }
        toolCallsCount++;
        if (toolCallsCount > (config.maxToolCalls ?? 32)) {
          triggerFailureAbort({
            stage: "agent.budget",
            code: "ERR_AGENT_TOOL_BUDGET_EXCEEDED",
            reason: "Agent tool budget exceeded",
          });
          return;
        }
        this.emit({
          step, phase: "tool_start", toolName, summary: `Pi · ${toolName}`,
        });
      };
      const resolveToolFailure = (
        callId: string,
        toolName: string,
        result: unknown,
        isError?: boolean,
      ) => {
        const blocked = blockedFailures.get(callId);
        if (blocked) {
          blockedFailures.delete(callId);
          return {
            ...blocked,
            reason: this.sanitize(blocked.reason),
          };
        }
        const resultObj =
          result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
        const details =
          resultObj?.details && typeof resultObj.details === "object"
            ? (resultObj.details as Record<string, unknown>)
            : undefined;
        const structured =
          details?.failure ??
          details?.error ??
          (details && ("stage" in details || "code" in details || "reason" in details)
            ? details
            : undefined);
        const failed = Boolean(isError || details?.failure || details?.error);

        if (!failed) {
          for (const item of toolFailures) {
            if (item.toolName === toolName && !item.recovered) {
              item.recovered = true;
            }
          }
          return;
        }

        let stage = `tool.${toolName}`;
        let code: string | number | undefined;
        let reason = "";

        if (typeof structured === "string") {
          reason = structured;
        } else if (structured && typeof structured === "object") {
          const sf = structured as Record<string, unknown>;
          if (typeof sf.stage === "string" && sf.stage) stage = sf.stage;
          if (typeof sf.code === "string" || typeof sf.code === "number") code = sf.code;
          else if (typeof sf.status === "number") code = sf.status;
          if (typeof sf.reason === "string" && sf.reason) reason = sf.reason;
          else if (typeof sf.message === "string" && sf.message) reason = sf.message;
        }

        if (!reason) {
          const text =
            extractResultText(resultObj?.content) ||
            (typeof result === "string" ? result : "");
          const bracketMatch = text.match(/^\[([A-Za-z0-9_.-]+)\]\s*(.+)$/s);
          if (bracketMatch) {
            code ??= bracketMatch[1];
            reason = bracketMatch[2]!;
          } else {
            reason = text || `Tool "${toolName}" failed`;
          }
        }
        code ??= extractErrorCodeFromMessage(reason);

        return {
          callId,
          toolName,
          stage,
          ...(code !== undefined ? { code } : {}),
          reason: this.sanitize(reason),
        };
      };
      const endTool = (
        callId: string,
        toolName: string,
        result: unknown,
        isError?: boolean,
        durationMs?: number,
      ) => {
        const failure = resolveToolFailure(callId, toolName, result, isError);
        if (failure) toolFailures.push(failure);
        toolTraces.get(callId)?.end({
          "langfuse.observation.output": result,
          ...(failure ? {
            "langfuse.observation.level": "ERROR",
            "langfuse.observation.status_message": failure.reason,
            "langfuse.observation.metadata.failureStage": failure.stage,
            ...(failure.code !== undefined ? { "langfuse.observation.metadata.errorCode": failure.code } : {}),
          } : {}),
          ...(durationMs !== undefined
            ? { "langfuse.observation.metadata.durationMs": durationMs }
            : {}),
        });
        toolTraces.delete(callId);
        if (!this.stopped) {
          this.emit({
            step, phase: "tool_end", toolName, summary: "@looi:toolReturned",
          });
        }
      };
      const webSearch = createOpenAIWebSearch((event) => {
        if (event.phase === "start") startTool(event.callId, "web_search", { type: "provider_hosted" });
        else {
          endTool(event.callId, "web_search", event.result, event.result?.status === "failed");
        }
      });
      const hasPerRunCustomTools = options.customTools !== undefined;
      const isIsolated = hasPerRunCustomTools || Boolean(config.customTools);
      const contribution = hasPerRunCustomTools
        ? undefined
        : config.taskTools?.({
            taskId: task.id,
            sessionId: task.sessionId,
            workspaceRoot: task.workspaceRoot,
            approvalMode: options.approvalMode ?? "ask",
            commandTimeoutMs: config.commandTimeoutMs ?? 300_000,
            scheduleExecutionPolicy: options.scheduleExecutionPolicy,
            traceContext: trace?.context,
            getToolTraceContext: (toolCallId) =>
              toolTraces.get(toolCallId)?.context ?? trace?.context,
          });
      const combinedAdditionalTools = [
        ...(config.additionalTools ?? []),
        ...(contribution?.tools ?? []),
        ...(options.extraTools ?? []),
      ];
      const isolatedTools = hasPerRunCustomTools
        ? [...options.customTools!, ...(options.extraTools ?? [])]
        : config.customTools
          ? [...config.customTools, ...(options.extraTools ?? [])]
          : undefined;
      const tieredDeps: TieredRunnerDeps = {
        resolveTierPlan: config.resolveTierPlan,
        buildModelStreamConfig: config.buildModelStreamConfig,
        tracer: config.tracer,
        getTraceContext: () => trace?.context,
        onCallRecorded: recordCall,
      };
      const baseWorkspaceToolOptions = {
        taskId: task.id,
        sessionId: task.sessionId,
        workspaceRoot: task.workspaceRoot,
        sessionsDirectory: host.sessionsDirectory,
        commandTimeoutMs: config.commandTimeoutMs ?? 300_000,
        artifacts,
        executions,
        pendingShell: this.pendingShell,
        killShells: this.killShells,
        isStopped: () => this.stopped,
        onShellOutput: options.onShellOutput,
        onShellExit: config.onShellExit,
        askUserQuestion: (
          requestId: string,
          questions: Parameters<NonNullable<Parameters<typeof createWorkspaceCodingTools>[0]["askUserQuestion"]>>[1],
          signal?: AbortSignal,
        ) =>
          this.waitForInteraction(
            "question",
            { requestId, sessionId: task.sessionId, questions },
            signal,
          ),
        additionalTools: combinedAdditionalTools,
        scheduleExecutionPolicy: options.scheduleExecutionPolicy,
        tracer: config.tracer,
        getToolTraceContext: (toolCallId: string) =>
          toolTraces.get(toolCallId)?.context ?? trace?.context,
      };
      let cachedSubtaskTools: AgentTool<any>[] | undefined;
      const canDelegateSubtask =
        targetTier === "main" &&
        !isIsolated &&
        options.scheduleExecutionPolicy !== "check_only" &&
        Boolean(config.resolveTierPlan && config.buildModelStreamConfig);
      const runSubtask = canDelegateSubtask
        ? createIsolatedSubtaskRunner({
            baseConfig: config,
            workspaceRoot: task.workspaceRoot,
            stateDirectory: path.dirname(host.sessionsDirectory),
            subtaskTools: () => (cachedSubtaskTools ??= createWorkspaceCodingTools(baseWorkspaceToolOptions)),
            deps: tieredDeps,
          })
        : undefined;
      const tools = isolatedTools
        ? isolatedTools.filter((tool) =>
            options.scheduleExecutionPolicy === "check_only"
              ? isCheckOnlyAllowedToolName(tool.name)
              : true,
          )
        : createWorkspaceCodingTools({
            ...baseWorkspaceToolOptions,
            runSubtask,
          });

      let initialAssembledConsumed = false;
      let initialAssembledReady = false;
      let initialAssembled: Awaited<ReturnType<NonNullable<PiSessionConfig["assembleTurnContext"]>>> | undefined;

      const extension: ExtensionFactory = (pi) => {
        pi.on("before_agent_start", async (event, ctx) => {
          this.resolveSession(this.session);
          const turnPrompt = event.messageType === "user" ? event.prompt : prompt;
          let assembled: Awaited<ReturnType<NonNullable<PiSessionConfig["assembleTurnContext"]>>> | undefined;
          if (!initialAssembledConsumed) {
            initialAssembledConsumed = true;
            assembled = initialAssembledReady
              ? initialAssembled
              : event.messageType === "user"
                ? await config.assembleTurnContext?.({
                    taskId: task.id,
                    sessionId: task.sessionId,
                    prompt: turnPrompt,
                  })
                : undefined;
          } else if (event.messageType === "user") {
            assembled = await config.assembleTurnContext?.({
              taskId: task.id,
              sessionId: task.sessionId,
              prompt: turnPrompt,
            });
          }
          const setSection = (name: string, value?: string) => {
            const trimmed = value?.trim();
            if (trimmed) event.systemPromptOptions.sections[name] = trimmed;
            else delete event.systemPromptOptions.sections[name];
          };
          const { addendum } = buildAgentTurnSystemAddendum({
            prompt: turnPrompt,
            mode: options.mode,
            defaultLanguage: options.defaultLanguage,
            restoredMessages: manager.buildSessionContext().messages,
            webSearchEnabled: !isIsolated && ctx.model ? hasOpenAIWebSearch(ctx.model) : false,
          });
          event.systemPromptOptions.customPrompt = isIsolated
            ? DEFAULT_TASK_ASSISTANT_SYSTEM_PROMPT
            : (config.customPrompt?.trim() || DEFAULT_TASK_ASSISTANT_SYSTEM_PROMPT);
          setSection("app_instructions", options.systemPrompt !== undefined ? options.systemPrompt : config.systemPrompt);
          setSection("turn_context", assembled?.contextText);
          setSection("turn_instructions", addendum);
          setSection("schedule_policy", options.systemPromptOverrideSuffix);
          return undefined;
        });
        pi.on("before_provider_request", (event, ctx) =>
          !isIsolated && ctx.model ? webSearch.onPayload(event.payload, ctx.model) : undefined,
        );
        pi.on("provider_stream_event", (event, ctx) => {
          if (!isIsolated && ctx.model) return webSearch.onProviderStreamEvent(event.data, ctx.model);
        });
        pi.on("message_end", (event) => {
          if (!isIsolated && event.message.role === "assistant") webSearch.decorateMessage(event.message);
        });
        pi.on("tool_call", async (event) => {
          if (host.isExecutorClosed() || this.stopped) {
            return { block: true, reason: "Task was stopped; no further tool execution is permitted." };
          }
          const approvalContext = {
            callId: event.toolCallId,
            toolName: event.toolName,
            arguments: event.input,
            sessionId: task.sessionId,
            workspaceRoot: task.workspaceRoot,
            approvalMode: options.approvalMode ?? "ask",
            scheduleExecutionPolicy: options.scheduleExecutionPolicy,
          };

          const schedulePolicyDecision = options.scheduleExecutionPolicy
            ? evaluateScheduledToolPolicy({
                policy: options.scheduleExecutionPolicy,
                toolName: event.toolName,
                arguments: event.input,
                workspaceRoot: task.workspaceRoot,
              })
            : undefined;
          if (schedulePolicyDecision?.decision === "deny") {
            blockedFailures.set(event.toolCallId, {
              callId: event.toolCallId,
              toolName: event.toolName,
              stage: schedulePolicyDecision.stage,
              code: schedulePolicyDecision.code,
              reason: schedulePolicyDecision.reason,
            });
            return {
              block: true,
              reason: `[${schedulePolicyDecision.code}] ${schedulePolicyDecision.reason}`,
            };
          }

          const pluginDecision = await config.beforeToolCall?.(approvalContext);
          if (pluginDecision?.decision === "deny") {
            blockedFailures.set(event.toolCallId, {
              callId: event.toolCallId,
              toolName: event.toolName,
              stage: pluginDecision.stage ?? "plugin.policy",
              code: pluginDecision.code,
              reason: pluginDecision.reason,
            });
            return {
              block: true,
              reason: `[${pluginDecision.code}] ${pluginDecision.reason}`,
            };
          }

          if (options.scheduleExecutionPolicy === "check_only") {
            if (pluginDecision?.decision === "ask") {
              const reason = `Tool "${event.toolName}" requires interactive approval and is denied under check_only schedule policy`;
              blockedFailures.set(event.toolCallId, {
                callId: event.toolCallId,
                toolName: event.toolName,
                stage: "schedule.policy",
                code: "ERR_SCHEDULE_CHECK_ONLY_TOOL_DENIED",
                reason,
              });
              return {
                block: true,
                reason: `[ERR_SCHEDULE_CHECK_ONLY_TOOL_DENIED] ${reason}`,
              };
            }
          } else {
            // Host safety policy is always authoritative and can never be bypassed or spoofed by a plugin.
            const hostApprovalDetails = host.approvalPolicy(approvalContext);
            if (hostApprovalDetails) {
              const decision = await this.waitForInteraction("approval", hostApprovalDetails);
              if (!("outcome" in decision) || decision.outcome !== "allowed-once") {
                return { block: true, reason: "User rejected approval request. Do not retry or use alternative methods; state clearly that the operation was rejected." };
              }
            } else if (pluginDecision?.decision === "ask" && approvalContext.approvalMode !== "yolo") {
              const decision = await this.waitForInteraction("approval", {
                ...pluginDecision.promptPayload,
                callId: event.toolCallId,
                toolName: event.toolName,
                sessionId: task.sessionId,
              });
              if (!("outcome" in decision) || decision.outcome !== "allowed-once") {
                return { block: true, reason: "User rejected approval request. Do not retry or use alternative methods; state clearly that the operation was rejected." };
              }
            }
          }

          if (
            options.onSideEffectBeforeExecute &&
            (schedulePolicyDecision?.decision === "allow"
              ? schedulePolicyDecision.sideEffect
              : isSideEffectToolCall(event.toolName, event.input))
          ) {
            options.onSideEffectBeforeExecute();
          }

          if ((config.customTools || hasPerRunCustomTools) && /bash|pwsh|run_code|terminal/.test(event.toolName)) {
            this.pendingShell.add(event.toolCallId);
          }
        });
        pi.on("tool_result", (event) => {
          if (config.customTools || hasPerRunCustomTools) this.pendingShell.delete(event.toolCallId);
          if (["read", "write", "edit"].includes(event.toolName) && !event.isError && typeof event.input.path === "string") {
            artifacts.record(path.resolve(task.workspaceRoot, event.input.path));
          }
        });
        pi.on("session_before_compact", async (event) => {
          return await runSmallModelCompactionHook(event, tieredDeps);
        });
        pi.on("context_with_system", (event) => {
          config.tracer?.start("agent.context", "span", trace?.context, {
            "langfuse.observation.input": {
              sessionId: task.sessionId,
              history: event.messages.filter(message => message.role !== "system"),
              systemPrompt: getCurrentSystemMessage(event.messages),
            },
          }).end({ "langfuse.observation.output": { historyMessages: event.messages.filter(message => message.role !== "system").length } });
        });
      };
      const runSingleModelAttempt = async (effectiveConfig: PiSessionConfig) => {
        step = 0;
        let attemptLastAssistant: AssistantMessage | undefined;
        promptHandled = false;
        commandOutput.length = 0;
        extensionErrors.length = 0;
        this.extensionsStarted = false;
        initialAssembledConsumed = false;
        initialAssembledReady = false;
        initialAssembled = undefined;

        const session = await createPiSession({
          config: hasPerRunCustomTools
            ? effectiveConfig
            : {
                ...effectiveConfig,
                resources: {
                  ...effectiveConfig.resources,
                  additionalSkillPaths: [
                    ...(effectiveConfig.resources?.additionalSkillPaths ?? []),
                    ...(contribution?.skillPaths ?? []),
                  ],
                },
              },
          workspaceRoot: task.workspaceRoot,
          stateDirectory: path.dirname(host.sessionsDirectory),
          sessionManager: manager,
          extension,
          tools,
          isolatedToolSet: hasPerRunCustomTools,
          scheduleExecutionPolicy: options.scheduleExecutionPolicy,
          tracer: config.tracer,
          getTraceContext: () => trace?.context,
          getStep: () => step,
          onGeneration: (context) => { this.generationContext = context; },
        });
        this.session = session;
        if (this.stopped) {
          this.resolveStartup(session);
          const failure = this.taskFailure ?? {
            stage: "agent.startup",
            code: "ERR_AGENT_CANCELLED",
            reason: "Task stopped during Pi session startup",
          };
          throw new AgentExecutionError(failure.reason, task.id, { failure });
        }
        this.extensionsStarted = true;
        await session.bindExtensions({
          mode: "rpc",
          uiContext: createPiExtensionUi(session, {
            interact: (kind, details, signal) => this.waitForInteraction(kind, details, signal),
            notify: (message, level) => {
              commandOutput.push(message);
              if (level === "error") extensionErrors.push(message);
              this.emit({ step, phase: "thinking", summary: message });
              config.tracer?.start("agent.extension.notice", "span", trace?.context, {
                "langfuse.observation.output": message,
                "langfuse.observation.level": level === "error" ? "ERROR" : level === "warning" ? "WARNING" : "DEFAULT",
              }).end();
            },
          }),
          onError: (error) => {
            const reason = `Pi extension ${error.extensionPath} (${error.event}): ${error.error}`;
            extensionErrors.push(reason);
            if (error.event === "session_shutdown") this.shutdownFailure = reason;
            this.emit({ step, phase: "error", summary: reason });
            config.tracer?.start("agent.extension.error", "span", trace?.context, {
              "langfuse.observation.level": "ERROR",
              "langfuse.observation.status_message": reason,
            }).end();
          },
        });
        this.resolveStartup(session);

        session.subscribe((event) => {
          if (event.type === "message_end" && event.message.role === "assistant") {
            attemptLastAssistant = event.message;
          }
          if (this.stopped) return;
          if (event.type === "compaction_start" || event.type === "compaction_end" ||
              event.type === "auto_retry_start" || event.type === "auto_retry_end" || event.type === "queue_update") {
            config.tracer?.start(`agent.pi.${event.type}`, "span", trace?.context, {
              "langfuse.observation.output": event,
              ...("errorMessage" in event && event.errorMessage ? {
                "langfuse.observation.status_message": event.errorMessage,
                "langfuse.observation.level": "ERROR",
              } : {}),
            }).end();
            const summary = event.type === "compaction_start" ? "正在整理会话上下文"
              : event.type === "compaction_end" ? event.errorMessage ?? "会话上下文已整理"
              : event.type === "auto_retry_start" ? `模型请求重试 ${event.attempt}/${event.maxAttempts}：${event.errorMessage}`
              : event.type === "auto_retry_end" ? event.finalError ?? "模型请求已恢复"
              : `待处理消息：${event.steering.length + event.followUp.length}`;
            this.emit({ step, phase: "thinking", summary });
          }
          if (event.type === "turn_start") {
            step++;
            if (step > (config.maxSteps ?? 12)) {
              triggerFailureAbort({
                stage: "agent.budget",
                code: "ERR_AGENT_STEP_BUDGET_EXCEEDED",
                reason: "Agent step budget exceeded",
              });
              return;
            }
            this.emit({
              step,
              phase: "thinking",
              summary: "@looi:runtimeAgentIsThinking",
            });
          } else if (event.type === "tool_execution_start") {
            startTool(event.toolCallId, event.toolName, event.args);
          } else if (event.type === "tool_execution_end") {
            endTool(event.toolCallId, event.toolName, event.result, event.isError, event.durationMs);
          }
        });

        if (this.stopped) {
          const failure = this.taskFailure ?? {
            stage: "agent.startup",
            code: "ERR_AGENT_CANCELLED",
            reason: "Task stopped before prompt execution",
          };
          throw new AgentExecutionError(failure.reason, task.id, { failure });
        }
        task.state = "running";
        host.updateTask(task);

        const shouldRunToolSelection =
          targetTier === "main" && !isIsolated && options.scheduleExecutionPolicy !== "check_only";
        const alwaysIncludeTools = shouldRunToolSelection
          ? [
              ...ALWAYS_INCLUDED_CORE_TOOLS,
              ...((contribution?.guestClis?.length ?? 0) > 0 ? ["bash"] : []),
            ]
          : [];

        const toolSelectionPromise = shouldRunToolSelection
          ? (() => {
              const availableSkills = session.resourceLoader
                .getSkills()
                .skills.filter((skill) => !skill.disableModelInvocation)
                .map((skill) => ({ name: skill.name, description: skill.description }));
              return applySmallModelToolSelection({
                userPrompt: prompt,
                availableTools: session.getAllTools().map((t) => ({ name: t.name, description: t.description })),
                availableSkills,
                setActiveToolsByName: (names) => session.setActiveToolsByName(names),
                deps: tieredDeps,
                alwaysIncludeTools,
                signal: options.signal,
              });
            })()
          : Promise.resolve(false);

        const turnContextPromise = config.assembleTurnContext
          ? Promise.resolve(
              config.assembleTurnContext({
                taskId: task.id,
                sessionId: task.sessionId,
                prompt,
              }),
            )
          : Promise.resolve(undefined);

        const [selectionApplied, assembledInitial] = await Promise.all([
          toolSelectionPromise,
          turnContextPromise,
        ]);

        if (
          shouldRunToolSelection &&
          !selectionApplied &&
          config.settings?.defaultTools === undefined &&
          config.settings?.codemode?.mode !== "only"
        ) {
          // Clear stale _restoreToolsFromTranscript deactivation when pre-turn selection did not run.
          const allToolNames = new Set(session.getAllTools().map((t) => t.name));
          const currentActive = session.getActiveToolNames();
          const baselineTools = [
            ...alwaysIncludeTools,
            ...DEFAULT_ACTIVE_TOOLS,
            ...tools.map((t) => t.name),
          ].filter((name) => allToolNames.has(name));
          if (baselineTools.some((name) => !currentActive.includes(name))) {
            session.setActiveToolsByName([...new Set([...currentActive, ...baselineTools])]);
          }
        }

        if (config.assembleTurnContext) {
          initialAssembled = assembledInitial;
          initialAssembledReady = true;
        }

        const combinedImages = [
          ...(options.images ?? []),
          ...(initialAssembled?.images ?? []),
        ];
        await session.prompt(prompt, {
          ...(combinedImages.length ? { images: combinedImages } : {}),
          preflightResult: disposition => { promptHandled = disposition === "handled"; },
        });
        await session.waitForIdle();

        if (this.stopped) {
          const failure = this.taskFailure ?? {
            stage: "agent.cancel",
            code: "ERR_AGENT_CANCELLED",
            reason: task.error ?? "Task cancelled",
          };
          throw new AgentExecutionError(failure.reason, task.id, { failure });
        }
        if (this.pendingShell.size > 0) {
          throw new AgentExecutionError("Local execution exit is unconfirmed", task.id, {
            stage: "agent.shutdown",
            code: "ERR_AGENT_STOP_UNCONFIRMED",
          });
        }

        if (promptHandled && extensionErrors.length) {
          const extReason = extensionErrors.join("\n");
          throw new AgentExecutionError(extReason, task.id, {
            stage: "agent.extension",
            code: extractErrorCodeFromMessage(extReason) ?? "ERR_EXTENSION_FAILED",
          });
        }
        const stopReason = attemptLastAssistant?.stopReason ?? (promptHandled ? "stop" : "error");
        const finalResponse = attemptLastAssistant
          ? contentText(attemptLastAssistant.content).trim()
          : promptHandled ? commandOutput.join("\n") || `Pi command completed: ${prompt.split(/\s/, 1)[0]}` : "";

        if (
          stopReason === "error" ||
          stopReason === "aborted" ||
          !finalResponse
        ) {
          const reason =
            attemptLastAssistant?.errorMessage || stopReason || "no terminal response";
          const diagCode = attemptLastAssistant?.diagnostics?.find((d) => d.error?.code !== undefined)?.error?.code;
          const code =
            diagCode ??
            extractErrorCodeFromMessage(attemptLastAssistant?.errorMessage) ??
            (stopReason === "aborted"
              ? "ERR_AGENT_CANCELLED"
              : !finalResponse && stopReason === "stop"
                ? "ERR_AGENT_EMPTY_RESPONSE"
                : "ERR_AGENT_MODEL_FAILED");
          throw new AgentExecutionError(
            `Pi agent did not complete successfully (${reason})`,
            task.id,
            {
              stage: "agent.model",
              code,
              failure: {
                stage: "agent.model",
                code,
                reason: this.sanitize(reason),
              },
            },
          );
        }
        return { finalResponse, promptHandled };
      };

      let runResult: { finalResponse: string; promptHandled: boolean };
      if (config.resolveTierPlan) {
        const plan = config.resolveTierPlan(targetTier, options.modelOverride);
        const execOutcome = await executeWithExplicitFallback(
          plan,
          async (candidate) => {
            const candidateConfig = resolveCandidateStreamConfig(
              config,
              candidate,
              undefined,
              recordCall,
            );
            try {
              return await runSingleModelAttempt(candidateConfig);
            } catch (attemptErr) {
              if (this.session) {
                this.resolveSession(this.session);
                this.resolveStartup(this.session);
                await awaitWithin(this.stopRuntime(), config.stopGraceMs ?? 1500).catch(() => false);
                this.session.dispose();
              }
              if (!this.stopped) {
                this.resetAttemptLifecycle();
              }
              throw attemptErr;
            }
          },
          {
            signal: options.signal,
            extractErrorDetail: (err) => {
              if (err instanceof AgentExecutionError && err.failure) {
                return {
                  stage: err.failure.stage as TierResolutionError["stage"],
                  code: err.failure.code !== undefined ? String(err.failure.code) : undefined,
                  reason: err.failure.reason,
                  retryable: !this.stopped && toolCallsCount === 0,
                };
              }
              if (err instanceof TierResolutionError) {
                return {
                  stage: err.stage,
                  code: err.code,
                  reason: err.reason,
                  retryable: !this.stopped && toolCallsCount === 0,
                };
              }
              return {
                stage: "model_execution",
                reason: err instanceof Error ? err.message : String(err),
                retryable: !this.stopped && toolCallsCount === 0,
              };
            },
          },
        );
        runResult = execOutcome.result;
      } else {
        runResult = await runSingleModelAttempt({
          ...config,
          modelTier: targetTier,
          onCallRecorded: recordCall,
        });
      }

      const finalResponse = runResult.finalResponse;
      promptHandled = runResult.promptHandled;
      tracedAnswer = finalResponse;

      const shutdownGraceMs = config.stopGraceMs ?? 3000;
      if (!await awaitWithin(this.stopRuntime(), shutdownGraceMs)) {
        const shutdownReason =
          this.shutdownFailure ?? `Pi session shutdown exceeded ${shutdownGraceMs} ms`;
        task.error = shutdownReason;
        task.state = "unknown";
        task.runtimeExited = false;
        throw new AgentExecutionError(shutdownReason, task.id, {
          stage: "agent.shutdown",
          code: "ERR_AGENT_STOP_UNCONFIRMED",
        });
      }
      if (this.stopped) {
        const failure = this.taskFailure ?? {
          stage: "agent.cancel",
          code: "ERR_AGENT_CANCELLED",
          reason: task.error ?? "Task cancelled during session shutdown",
        };
        throw new AgentExecutionError(failure.reason, task.id, { failure });
      }

      const recordedArtifacts = artifacts.list();
      const modelUsage =
        callRecords.length > 0 ? aggregateTaskModelUsage(callRecords) : undefined;
      const output: AgentRunResult = {
        taskId: task.id,
        sessionId: task.sessionId,
        answer: finalResponse,
        steps: [...task.steps],
        toolCallsCount,
        durationMs: Date.now() - start,
        finishReason: promptHandled ? "handled" : "completed",
        runtimeExited: true,
        ...(executions.length > 0 ? { executions } : {}),
        ...(recordedArtifacts.length > 0 ? { artifacts: recordedArtifacts } : {}),
        ...(toolFailures.length > 0 ? { toolFailures: [...toolFailures] } : {}),
        ...(modelUsage ? { modelUsage } : {}),
      };

      task.state = "succeeded";
      task.result = output;
      if (modelUsage) {
        task.modelUsage = modelUsage;
      }
      if (toolFailures.length > 0) {
        task.toolFailures = [...toolFailures];
      }
      task.runtimeExited = true;
      host.updateTask(task);
      this.emit({ step, phase: "done", summary: finalResponse.slice(0, 160) });
      output.steps = [...task.steps];
      host.updateTask(task);
      return output;
    } catch (error) {
      this.resolveStartup(this.session);
      traceError = true;
      const rawMessage = error instanceof Error ? error.message : "Pi agent execution failed";
      const message = this.sanitize(rawMessage);
      if (this.stopPromise) {
        await this.stopPromise;
      } else if (task.state !== "unknown") {
        const graceMs = config.stopGraceMs ?? 3000;
        const exited = await awaitWithin(this.stopRuntime(), graceMs);
        task.runtimeExited = exited && this.pendingShell.size === 0;
        task.state = task.runtimeExited ? "failed" : "unknown";
        if (!exited) {
          task.error ??= `${message}\n${this.shutdownFailure ?? `Pi session shutdown exceeded ${graceMs} ms`}`;
          this.taskFailure ??= {
            stage: "agent.shutdown",
            code: "ERR_AGENT_STOP_UNCONFIRMED",
            reason: this.sanitize(task.error),
          };
        }
      }
      task.error ??= message;

      const resolvedFailure: AgentFailureInfo = (() => {
        if (this.taskFailure) {
          return {
            stage: this.taskFailure.stage,
            ...(this.taskFailure.code !== undefined ? { code: this.taskFailure.code } : {}),
            reason: this.sanitize(this.taskFailure.reason),
          };
        }
        if (error instanceof TierResolutionError) {
          return {
            stage: error.stage,
            code: error.code,
            reason: this.sanitize(error.reason),
          };
        }
        if (error instanceof AgentExecutionError && error.failure) {
          return {
            stage: error.failure.stage,
            ...(error.failure.code !== undefined ? { code: error.failure.code } : {}),
            reason: this.sanitize(error.failure.reason),
          };
        }
        const errorStage =
          error && typeof error === "object" && typeof (error as { stage?: unknown }).stage === "string"
            ? (error as { stage: string }).stage
            : task.state === "unknown"
              ? "agent.shutdown"
              : "agent.execute";
        const errorCode =
          extractObjectCode(error) ??
          (task.state === "unknown" ? "ERR_AGENT_STOP_UNCONFIRMED" : undefined);
        return {
          stage: errorStage,
          ...(errorCode !== undefined ? { code: errorCode } : {}),
          reason: this.sanitize(task.error ?? message),
        };
      })();

      task.failure = resolvedFailure;
      if (toolFailures.length > 0) {
        task.toolFailures = [...toolFailures];
      }
      const modelUsage =
        callRecords.length > 0 ? aggregateTaskModelUsage(callRecords) : undefined;
      if (modelUsage) {
        task.modelUsage = modelUsage;
      }
      task.result = {
        taskId: task.id,
        sessionId: task.sessionId,
        answer: "",
        steps: [...task.steps],
        toolCallsCount,
        durationMs: Date.now() - start,
        finishReason: task.state === "cancelled" ? "cancelled" : "failed",
        runtimeExited: task.runtimeExited ?? false,
        executions: [...executions],
        artifacts: artifacts.list(),
        failure: resolvedFailure,
        ...(toolFailures.length > 0 ? { toolFailures: [...toolFailures] } : {}),
        ...(modelUsage ? { modelUsage } : {}),
      };
      this.emit({ step, phase: "error", summary: task.error });
      throw new AgentExecutionError(task.error, task.id, {
        stage: resolvedFailure.stage,
        ...(resolvedFailure.code !== undefined ? { code: resolvedFailure.code } : {}),
        cause: error,
        failure: resolvedFailure,
        ...(toolFailures.length > 0 ? { toolFailures: [...toolFailures] } : {}),
      });
    } finally {
      this.resolveSession(undefined);
      this.resolveStartup(this.session);
      for (const span of toolTraces.values()) {
        span.end({ "langfuse.observation.level": "ERROR" });
      }
      trace?.end({
        "langfuse.observation.output": tracedAnswer ?? "",
        "langfuse.observation.metadata.toolCallsCount": toolCallsCount,
        "langfuse.observation.metadata.state": task.state,
        ...(task.modelUsage ? {
          "langfuse.observation.metadata.modelTotalTokens": task.modelUsage.totalTokens,
          "langfuse.observation.metadata.modelTierCalls": {
            main: task.modelUsage.byTier.main.calls,
            subagent: task.modelUsage.byTier.subagent.calls,
            small: task.modelUsage.byTier.small.calls,
          },
        } : {}),
        ...(task.error ? { "langfuse.observation.status_message": task.error } : {}),
        ...(task.failure ? {
          "langfuse.observation.metadata.failureStage": task.failure.stage,
          ...(task.failure.code !== undefined ? { "langfuse.observation.metadata.failureCode": task.failure.code } : {}),
        } : {}),
        ...(traceError ? { "langfuse.observation.level": "ERROR" } : {}),
      });
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      this.session?.dispose();
      this.interactionGate.cancelPending();
      delete task.interaction;
      host.updateTask(task);
      host.onFinished(task.id);
    }
  }
}

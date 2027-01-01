import { randomUUID } from "node:crypto";
import path from "node:path";
import type { UserActionRef } from "@super-looi/contracts";
import {
  AgentExecutionError,
  configuredTaskTools,
  describeTool,
  executeWithExplicitFallback,
  PiAgentExecutor,
  completeSingleTurnLlm,
  TierResolutionError,
  type AgentInteractionAnswer,
  type AgentShellOutput,
  type AgentStepEvent,
  type AgentStopResult,
} from "@super-looi/runtime/agent";
import {
  syncLooiModelsRegistry,
  type ActiveLlmSelection,
} from "@super-looi/runtime/agent/llm-providers";
import { coerceTraceContext, type TraceContext } from "@super-looi/runtime/telemetry";
import { buildMainTurnIntelligentUiGuidance } from "../intelligent-ui/prompts.js";
import {
  createDismissIntelligentUiPiTool,
  createPresentIntelligentUiPiTool,
  type IntelligentUiTextToolPort,
} from "../intelligent-ui/tools.js";
import { VoiceConversationWindow } from "../voice/conversation-window.js";
import { TaskHistoryStore } from "./history.js";
import {
  MemoryDreamScheduler,
  type MemoryDreamSettingsSnapshot,
} from "./memory-dream.js";
import { phoneTools } from "../phone/tools.js";
import { createMemoryTool } from "./memory-tool.js";
import { personalMemoryContext } from "./memory.js";
import { LlmModelManager } from "./models.js";
import type {
  ActiveTaskSummary,
  AgentRunInputOptions,
  AgentRuntimeOptions,
  PluginBackgroundTaskOptions,
  PluginBackgroundTaskResult,
  PluginLlmCompleteRequest,
} from "./types.js";

const ACTIVE_TASK_STATES = new Set([
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_input",
  "cancelling",
]);

/**
 * First-class mobile background Agent host:
 * owns the `PiAgentExecutor` lifecycle and hot rebuilds, lane-isolated foreground and
 * plugin task dispatch, persisted conversation identity, model/OAuth catalog (`models`),
 * and task history read model (`history`).
 */
export class AgentRuntime {
  readonly models: LlmModelManager;
  readonly history: TaskHistoryStore;
  readonly memoryDream: MemoryDreamScheduler;
  private readonly voiceConversation = new VoiceConversationWindow();
  private executor?: PiAgentExecutor;
  private conversationId = `session_${randomUUID()}`;
  private conversationPersisted = false;
  private readonly activeForegroundTaskIds = new Set<string>();
  private readonly activeVoiceTaskIds = new Set<string>();
  private readonly cancelledBeforeStartTaskIds = new Map<string, string>();
  private readonly preStartAbortControllers = new Map<string, AbortController>();
  private readonly memoryTaskIds = new Set<string>();
  private textForegroundBusy = false;
  private intelligentUiPort?: IntelligentUiTextToolPort & {
    isFaceActive: () => boolean;
    noteTextUserTurn?: (sessionId: string) => void;
    markOriginTaskOutcome?: (taskId: string, outcome: "succeeded" | "failed" | "cancelled") => void;
  };
  private readonly activePluginTaskIds = new Set<string>();
  private readonly shellOutputListeners = new Set<(event: AgentShellOutput) => void>();
  private pluginBackgroundQueue: Promise<void> = Promise.resolve();
  private mutationWaiters: Array<() => void> = [];
  private readonly closeAbortController = new AbortController();
  private lastDefaultLanguage: "zh-CN" | "en-US" = "zh-CN";
  private globalApprovalMode: "ask" | "local_auto" | "yolo" = "ask";
  private closed = false;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.models = new LlmModelManager({
      vault: options.vault,
      catalog: options.catalog,
      assertUiAction: options.assertUiAction,
      isClosed: () => this.isClosed(),
      isForegroundBusy: () => this.isForegroundBusy(),
      hasExecutor: () => Boolean(this.executor),
      getConversationState: () => ({
        id: this.conversationId,
        persisted: this.conversationPersisted,
      }),
      setConversationState: (state) => {
        this.conversationId = state.id;
        this.conversationPersisted = state.persisted;
      },
      onBeforeExecutorRebuild: () => this.closeExecutorForRebuild(),
      onSelectionCommitted: (selection) => {
        this.setExecutorFromSelection(selection);
      },
      onCatalogChanged: (snapshot) => {
        if (!this.isClosed() && !this.executor && snapshot.active) {
          const env = this.models.store.readEnvelope();
          const mainCred = env.credentials[snapshot.active.providerId];
          const isRegisteredProvider =
            snapshot.active.providerId === "custom"
              ? this.models.isValidCustomEndpoint(env.custom)
              : Boolean(this.models.catalog.getProviderSpec(snapshot.active.providerId));
          if (mainCred && isRegisteredProvider) {
            this.setExecutorFromSelection({
              providerId: snapshot.active.providerId,
              modelId: snapshot.active.modelId,
              authType: snapshot.active.authType,
            });
          }
        }
        options.onCatalogChanged?.(snapshot);
      },
      onMutationSettled: () => {
        const waiters = this.mutationWaiters.splice(0);
        for (const wake of waiters) wake();
      },
    });

    this.history = new TaskHistoryStore({
      database: options.database,
      storage: options.storage,
      getTask: (id) => this.executor?.getTask(id),
      isClosed: () => this.isClosed(),
    });

    this.memoryDream = new MemoryDreamScheduler({
      database: options.database,
      stateDirectory: options.stateDirectory ?? "/home/agent",
      getExecutor: () => this.executor,
      hasSmallModel: () => {
        try {
          return this.models.resolveTierPlan("small").candidates.length > 0;
        } catch {
          return false;
        }
      },
      isForegroundBusy: () => this.isForegroundBusy(),
      isClosed: () => this.isClosed(),
      defaultLanguage: () => this.lastDefaultLanguage,
      redactSecrets: options.redactSecrets,
      now: options.now,
    });

    const raw = options.vault.get("model");
    if (raw) {
      const stored = JSON.parse(raw);
      const envelope = this.models.store.readEnvelope();
      if (
        stored?.version === 3 &&
        typeof stored?.conversationId === "string" &&
        /^[a-zA-Z0-9_-]{1,100}$/.test(stored.conversationId)
      ) {
        this.conversationId = stored.conversationId;
        this.conversationPersisted = true;
      }
      const snapshot = this.models.snapshot();
      const mainSel = snapshot.active;
      if (
        mainSel &&
        envelope.credentials[mainSel.providerId] &&
        (mainSel.providerId !== "custom" ||
          this.models.isValidCustomEndpoint(envelope.custom))
      ) {
        syncLooiModelsRegistry(
          this.models.registry,
          envelope,
          this.models.catalog,
        );
        if (mainSel.providerId === "custom" || this.models.catalog.getProviderSpec(mainSel.providerId)) {
          this.executor = this.createExecutor({
            providerId: mainSel.providerId,
            modelId: mainSel.modelId,
            authType: mainSel.authType === "oauth" ? "oauth" : "api_key",
          });
          queueMicrotask(() => {
            if (!this.isClosed()) {
              this.memoryDream.armTimer();
              this.options.onExecutorReady?.();
            }
          });
        }
      }
    }
  }

  private isClosed(): boolean {
    return this.closed || Boolean(this.options.isClosed?.());
  }

  setIntelligentUiPort(
    port:
      | (IntelligentUiTextToolPort & {
          isFaceActive: () => boolean;
          noteTextUserTurn?: (sessionId: string) => void;
          markOriginTaskOutcome?: (taskId: string, outcome: "succeeded" | "failed" | "cancelled") => void;
        })
      | undefined,
  ): void {
    this.intelligentUiPort = port;
  }

  isTextForegroundBusy(): boolean {
    return this.textForegroundBusy;
  }

  currentConversationId(): string {
    return this.conversationId;
  }

  taskToolInventory(isForegroundTask: boolean) {
    const registered = this.executor?.registeredTaskTools(isForegroundTask);
    if (registered) return { source: "session" as const, tools: registered };
    const contribution = this.options.resolveTaskTools?.({
      taskId: "tool_inventory",
      workspaceRoot: this.options.workspaceRoot ?? "/workspace",
      approvalMode: this.globalApprovalMode,
      commandTimeoutMs: 3_600_000,
      isForegroundTask,
    });
    const tools = [...(this.options.additionalTools ?? []), ...(contribution?.tools ?? [])];
    if (isForegroundTask) {
      tools.push(...phoneTools(this.options.phone, "inventory", false));
      tools.push(createMemoryTool(this.options.stateDirectory ?? "/home/agent", { now: this.options.now }));
      if (this.intelligentUiPort) {
        const stubOrigin = { kind: "text" as const, taskId: "inventory", sessionId: this.conversationId, turnId: "inventory" };
        tools.push(createPresentIntelligentUiPiTool(this.intelligentUiPort, stubOrigin));
        tools.push(createDismissIntelligentUiPiTool(this.intelligentUiPort, stubOrigin));
      }
    }
    const definitions = [...configuredTaskTools(this.options.workspaceRoot ?? "/workspace"), ...tools.map(describeTool)];
    return { source: "configured" as const, tools: [...new Map(definitions.map(tool => [tool.name, tool])).values()] };
  }

  currentExecutor(): PiAgentExecutor | undefined {
    return this.executor;
  }

  activeForegroundTaskId(): string | undefined {
    let latest: string | undefined;
    for (const id of this.activeForegroundTaskIds) latest = id;
    return latest;
  }

  activeForegroundTaskIdsSnapshot(): string[] {
    return [...this.activeForegroundTaskIds];
  }

  isForegroundBusy(): boolean {
    return this.textForegroundBusy || this.activeForegroundTaskIds.size > 0;
  }

  hasActiveTasks(): boolean {
    return (
      this.textForegroundBusy ||
      this.activeForegroundTaskIds.size > 0 ||
      this.activePluginTaskIds.size > 0
    );
  }

  activePluginTaskCount(): number {
    return this.activePluginTaskIds.size;
  }

  activeTasks(): ActiveTaskSummary[] {
    if (!this.executor) return [];
    const results: ActiveTaskSummary[] = [];
    for (const task of this.executor.listActiveTasks()) {
      if (!ACTIVE_TASK_STATES.has(task.state)) continue;
      const latest = task.steps[task.steps.length - 1];
      results.push({
        id: task.id,
        sessionId: task.sessionId,
        lane: task.lane ?? "foreground",
        state: task.state as ActiveTaskSummary["state"],
        prompt: task.prompt,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        stepCount: task.steps.length,
        ...(latest
          ? {
              latestStep: {
                step: latest.step,
                phase: latest.phase,
                ...(latest.toolName ? { toolName: latest.toolName } : {}),
                summary: latest.summary,
              },
            }
          : {}),
      });
    }
    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results;
  }

  subscribeShellOutput(listener: (event: AgentShellOutput) => void): () => void {
    this.shellOutputListeners.add(listener);
    return () => {
      this.shellOutputListeners.delete(listener);
    };
  }

  activeForegroundTraceContext(traceName: string): TraceContext | undefined {
    const activeId = this.activeForegroundTaskId();
    const trace = activeId
      ? this.executor?.getTask(activeId)?.trace
      : undefined;
    return trace
      ? { traceId: trace.traceId, parentSpanId: trace.spanId, traceName }
      : undefined;
  }

  defaultLanguage(): "zh-CN" | "en-US" {
    return this.lastDefaultLanguage;
  }

  defaultApprovalMode(): "ask" | "local_auto" | "yolo" {
    return this.globalApprovalMode;
  }

  memoryDreamSettings(): MemoryDreamSettingsSnapshot {
    return this.memoryDream.settings();
  }

  setMemoryDreamEnabled(
    enabled: boolean,
    action: UserActionRef,
  ): MemoryDreamSettingsSnapshot {
    if (this.isClosed()) throw new Error("@looi:runtimeRuntimeClosed");
    this.options.assertUiAction(action);
    return this.memoryDream.setEnabled(enabled);
  }

  setDefaultApprovalMode(mode: "ask" | "local_auto" | "yolo"): void {
    this.globalApprovalMode = mode;
  }

  activeConversationId(): string {
    return this.conversationId;
  }

  touchVoiceConversation(): void {
    this.voiceConversation.touch();
  }

  voiceConversationId(): string {
    return this.voiceConversation.current();
  }

  private assertCanChangeConversation(action: UserActionRef): void {
    if (this.isClosed() || this.isForegroundBusy() || this.models.isBusy) {
      throw new Error("@looi:runtimeStopTheCurrentTaskOrCancelSigninFirst");
    }
    this.options.assertUiAction(action);
  }

  newConversation(action: UserActionRef): void {
    this.assertCanChangeConversation(action);
    this.persistConversationId(`session_${randomUUID()}`);
  }

  adoptConversationSession(
    sessionId: string,
    action: UserActionRef,
  ): { conversationId: string } {
    this.assertCanChangeConversation(action);
    const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(trimmed)) {
      throw new Error("@looi:runtimeInvalidScheduleSession");
    }
    this.persistConversationId(trimmed);
    return { conversationId: this.conversationId };
  }

  private persistConversationId(conversationId: string): void {
    const raw = this.options.vault.get("model");
    if (raw) {
      this.models.store.updateEnvelope((draft) => {
        draft.conversationId = conversationId;
        return draft;
      });
      this.conversationPersisted = true;
    } else {
      this.conversationPersisted = false;
    }
    this.conversationId = conversationId;
  }

  private async evaluatePluginUserTurn(
    text: string,
  ): Promise<{ readonly taskId: string; readonly answer: string } | undefined> {
    const turnGuard = await this.options.evaluateUserTurn?.(text);
    if (!turnGuard) return undefined;
    if (turnGuard.decision === "block") {
      const message =
        turnGuard.spokenReply && turnGuard.spokenReply !== turnGuard.reason
          ? `${turnGuard.spokenReply} (${turnGuard.reason})`
          : turnGuard.reason;
      throw Object.assign(new Error(message), {
        stage:
          turnGuard.stage ??
          `${turnGuard.pluginId ?? "plugin"}:ai.interceptUserTurn`,
        code: turnGuard.code ?? "ERR_PLUGIN_USER_TURN_BLOCKED",
        ...(turnGuard.spokenReply ? { spokenReply: turnGuard.spokenReply } : {}),
        ...(turnGuard.cause !== undefined ? { cause: turnGuard.cause } : {}),
      });
    }
    return {
      taskId: "",
      answer: turnGuard.answer ?? turnGuard.spokenReply ?? "",
    };
  }

  private createExecutor(selection: ActiveLlmSelection): PiAgentExecutor {
    const stateDirectory = this.options.stateDirectory ?? "/home/agent";
    const workspaceRoot = this.options.workspaceRoot ?? "/workspace";
    process.env.PI_CODING_AGENT_DIR = stateDirectory;
    for (const secret of this.models.secretValues()) {
      this.options.tracer.registerSecret(secret);
    }
    return new PiAgentExecutor({
      tracer: this.options.tracer,
      modelsRegistry: this.models.registry,
      credentialStore: this.models.store,
      providerId: selection.providerId,
      model: selection.modelId,
      resolveTierPlan: (tier, override) =>
        this.models.resolveTierPlan(tier, override),
      buildModelStreamConfig: (candidate) =>
        this.models.buildModelStreamConfig(candidate),
      stateDirectory,
      workspaceRoot,
      redactSecrets: this.options.redactSecrets,
      onShellExit: this.options.onShellExit,
      taskPersistence: {
        load: this.options.storage.tasks.load,
        save: (task) => {
          this.options.storage.tasks.save(task);
          this.options.onTaskPersisted?.(task);
          this.history.emit(true);
        },
      },
      approvalUiSessionId: this.options.uiSessionId,
      requireApprovalForAllWrites: true,
      readonlySkillRoots: [path.join(stateDirectory, "plugins")],
      toolApprovalRules: {
        // Personal memory is part of LOOI's own cognition and never prompts for approval.
        memory: () => undefined,
      },
      maxConcurrentTasks: 6,
      laneLimits: {
        foreground: 1,
        voice: 3,
        plugin: 1,
        schedule: 1,
      },
      commandTimeoutMs: 3_600_000,
      interactionTimeoutMs: 1_800_000,
      onShellOutput: (event) => {
        for (const listener of this.shellOutputListeners) {
          try {
            listener(event);
          } catch {
            // optional observer
          }
        }
      },
      ...(this.options.customPrompt !== undefined
        ? { customPrompt: this.options.customPrompt }
        : {}),
      ...(this.options.systemPrompt !== undefined
        ? { systemPrompt: this.options.systemPrompt }
        : {}),
      ...(this.options.additionalTools
        ? { additionalTools: this.options.additionalTools }
        : {}),
      ...(this.options.resolveTaskTools
        ? {
            taskTools: (context) =>
              this.options.resolveTaskTools!({
                ...context,
                sessionId:
                  context.sessionId ??
                  this.executor?.getTask(context.taskId)?.sessionId,
                isForegroundTask: this.activeForegroundTaskIds.has(context.taskId),
              }),
          }
        : {}),
      ...(this.options.beforeToolCall
        ? { beforeToolCall: this.options.beforeToolCall }
        : {}),
      assembleTurnContext: async (turn) => {
        if (turn.taskId === this.memoryDream.activeTaskId()) {
          return {
            contextText: personalMemoryContext(stateDirectory, { now: this.options.now }),
          };
        }
        const assembled = await this.options.assembleTurnContext?.(turn);
        if (!this.memoryTaskIds.has(turn.taskId)) {
          return assembled;
        }
        const memory = personalMemoryContext(stateDirectory, { now: this.options.now });
        return {
          ...assembled,
          contextText: [assembled?.contextText, memory].filter(Boolean).join("\n\n"),
        };
      },
      ...(this.options.approvalRequiredTools
        ? { approvalRequiredTools: this.options.approvalRequiredTools }
        : {}),
    });
  }

  private async closeExecutorForRebuild(): Promise<void> {
    const rebuildReason = "Cancelled because model executor is rebuilding";
    await this.options.beforeExecutorClose?.().catch(() => {});
    await this.memoryDream.cancelActiveRun().catch(() => {});
    for (const bgTaskId of this.activePluginTaskIds) {
      await this.executor?.cancel(bgTaskId, rebuildReason).catch(() => {});
    }
    await this.executor?.close(rebuildReason);
    this.executor = undefined;
  }

  private setExecutorFromSelection(selection: ActiveLlmSelection): void {
    this.executor = this.createExecutor(selection);
    if (!this.isClosed()) {
      this.memoryDream.armTimer();
      this.options.onExecutorReady?.();
    }
  }

  async run(
    prompt: string,
    action: UserActionRef,
    onStep: (event: AgentStepEvent) => void,
    options: AgentRunInputOptions = {},
  ): Promise<{ answer: string; taskId: string; runtimeExited: boolean }> {
    const isVoiceMode = options.mode === "voice";
    if (
      this.isClosed() ||
      this.models.isBusy ||
      (!isVoiceMode && this.textForegroundBusy) ||
      (isVoiceMode && this.activeVoiceTaskIds.size >= 3)
    ) {
      throw new Error("@looi:runtimeATaskOrSigninIsActiveStopIt");
    }
    this.options.assertUiAction(action);
    const text = prompt.trim();
    if (!text) throw new Error("@looi:runtimeEnterAMessage");

    if (!isVoiceMode) {
      this.textForegroundBusy = true;
    }
    const taskId = `task_${randomUUID()}`;
    // Each voice-delegated background task runs in its own isolated JSONL session so
    // multiple delegated tasks can execute in parallel without colliding on one transcript.
    const sessionId = isVoiceMode
      ? `voice_task_${randomUUID()}`
      : this.conversationId;
    if (isVoiceMode) {
      this.voiceConversation.begin();
      this.activeVoiceTaskIds.add(taskId);
    }
    this.activeForegroundTaskIds.add(taskId);
    this.memoryTaskIds.add(taskId);
    const preStartController = new AbortController();
    this.preStartAbortControllers.set(taskId, preStartController);
    const racePreStart = async <T>(work: Promise<T>): Promise<T> => {
      work.catch(() => {});
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            onAbort = () => {
              const cancelReason =
                this.cancelledBeforeStartTaskIds.get(taskId) ??
                (this.isClosed() ? "Cancelled because runtime closed" : "@looi:runtimeTaskStopped");
              reject(
                new AgentExecutionError(cancelReason, taskId, {
                  stage: "agent.cancel",
                  code: "ERR_AGENT_CANCELLED",
                }),
              );
            };
            if (preStartController.signal.aborted) onAbort();
            else preStartController.signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) preStartController.signal.removeEventListener("abort", onAbort);
      }
    };
    this.options.onActiveTasksChanged?.();
    let ephemeralExecutor: PiAgentExecutor | undefined;
    try {
      const handled = await racePreStart(this.evaluatePluginUserTurn(text));
      if (this.cancelledBeforeStartTaskIds.has(taskId) || this.isClosed()) {
        const cancelReason =
          this.cancelledBeforeStartTaskIds.get(taskId) ??
          (this.isClosed() ? "Cancelled because runtime closed" : "@looi:runtimeTaskStopped");
        throw new AgentExecutionError(cancelReason, taskId, {
          stage: "agent.cancel",
          code: "ERR_AGENT_CANCELLED",
        });
      }
      if (handled) {
        return { ...handled, runtimeExited: true };
      }
      if (!this.executor) {
        if (options.modelOverride) {
          ephemeralExecutor = this.createExecutor({
            providerId: options.modelOverride.providerId,
            modelId: options.modelOverride.modelId,
            authType:
              options.modelOverride.authType === "oauth" ? "oauth" : "api_key",
          });
        } else {
          throw new Error("@looi:runtimeConfigureAChatModelInConnectionsFirst");
        }
      }
      const activeExecutor = this.executor ?? ephemeralExecutor!;
      await racePreStart(this.memoryDream.cancelActiveRun());
      if (this.cancelledBeforeStartTaskIds.has(taskId) || this.isClosed()) {
        const cancelReason =
          this.cancelledBeforeStartTaskIds.get(taskId) ??
          (this.isClosed() ? "Cancelled because runtime closed" : "@looi:runtimeTaskStopped");
        throw new AgentExecutionError(cancelReason, taskId, {
          stage: "agent.cancel",
          code: "ERR_AGENT_CANCELLED",
        });
      }
      this.preStartAbortControllers.delete(taskId);
      if (!this.conversationPersisted && this.options.vault.get("model")) {
        this.models.store.updateEnvelope((draft) => {
          draft.conversationId = this.conversationId;
          return draft;
        });
        this.conversationPersisted = true;
      }
      this.lastDefaultLanguage =
        options.defaultLanguage ?? this.lastDefaultLanguage;
      const allowRootIntelligentUi =
        !options.disableIntelligentUi &&
        Boolean(this.intelligentUiPort?.isFaceActive());
      const rootOrigin = {
        kind: "text" as const,
        taskId,
        sessionId,
        turnId: taskId,
        conversationId: this.conversationId,
      };
      if (!isVoiceMode && !options.disableIntelligentUi) {
        this.intelligentUiPort?.noteTextUserTurn?.(sessionId);
      }
      const rootTools = allowRootIntelligentUi && this.intelligentUiPort
        ? [
            createPresentIntelligentUiPiTool(
              this.intelligentUiPort,
              rootOrigin,
              options.modelOverride || options.traceContext
                ? {
                    ...(options.modelOverride ? { override: options.modelOverride } : {}),
                    ...(options.traceContext ? { traceContext: options.traceContext } : {}),
                  }
                : undefined,
            ),
            createDismissIntelligentUiPiTool(this.intelligentUiPort, rootOrigin),
          ]
        : undefined;
      const effectiveLocale = options.defaultLanguage ?? this.lastDefaultLanguage;
      const result = await activeExecutor.run(text, {
        taskId,
        lane: isVoiceMode ? "voice" : "foreground",
        extraTools: [
          createMemoryTool(this.options.stateDirectory ?? "/home/agent", {
            now: this.options.now,
          }),
        ],
        rootTools: [
          ...(rootTools ?? []),
          ...phoneTools(this.options.phone, taskId, isVoiceMode,
            options.modelOverride ?? this.models.snapshot().active ?? undefined),
        ],
        ...(allowRootIntelligentUi
          ? { systemPromptOverrideSuffix: buildMainTurnIntelligentUiGuidance(effectiveLocale) }
          : {}),
        sessionId,
        mode: options.mode,
        approvalMode: options.approvalMode,
        defaultLanguage: options.defaultLanguage,
        modelTier: options.modelTier,
        modelOverride: options.modelOverride,
        traceContext: options.traceContext,
        onStep,
        onShellOutput: options.onShellOutput,
      });
      const completedTask =
        activeExecutor.getTask(result.taskId) ??
        this.options.storage.task(result.taskId);
      if (completedTask && completedTask.state === "succeeded") {
        this.intelligentUiPort?.markOriginTaskOutcome?.(result.taskId, "succeeded");
        this.options.onForegroundTurnSucceeded?.({
          task: completedTask,
          result,
          userPrompt: text,
        });
      } else if (completedTask && (completedTask.state === "failed" || completedTask.state === "cancelled")) {
        this.intelligentUiPort?.markOriginTaskOutcome?.(result.taskId, completedTask.state);
      } else {
        this.intelligentUiPort?.markOriginTaskOutcome?.(result.taskId, "succeeded");
      }
      return {
        answer: result.answer,
        taskId: result.taskId,
        runtimeExited: result.runtimeExited,
      };
    } catch (error) {
      if (!options.disableIntelligentUi) {
        const code =
          error && typeof error === "object"
            ? ((error as { code?: unknown; failure?: { code?: unknown } }).failure?.code ??
              (error as { code?: unknown }).code)
            : undefined;
        this.intelligentUiPort?.markOriginTaskOutcome?.(
          taskId,
          code === "ERR_AGENT_CANCELLED" ? "cancelled" : "failed",
        );
      }
      throw error;
    } finally {
      if (ephemeralExecutor) {
        await ephemeralExecutor.close().catch(() => {});
      }
      this.options.onForegroundTurnFinished?.(taskId);
      if (isVoiceMode) {
        this.voiceConversation.finish();
        this.activeVoiceTaskIds.delete(taskId);
      }
      if (!isVoiceMode) this.textForegroundBusy = false;
      this.activeForegroundTaskIds.delete(taskId);
      this.cancelledBeforeStartTaskIds.delete(taskId);
      this.preStartAbortControllers.delete(taskId);
      this.memoryTaskIds.delete(taskId);
      this.options.onActiveTasksChanged?.();
    }
  }

  async runPluginBackgroundTask(
    pluginId: string,
    prompt: string,
    options: PluginBackgroundTaskOptions = {},
  ): Promise<PluginBackgroundTaskResult> {
    const stage = `plugin:${pluginId}:ai.runBackgroundTask`;
    const text = prompt.trim();
    if (!text) {
      throw Object.assign(new Error("@looi:runtimeEnterAMessage"), {
        stage,
        code: "ERR_PLUGIN_EMPTY_PROMPT",
      });
    }
    const assertOpenAndReady = () => {
      if (this.isClosed()) {
        throw Object.assign(new Error("@looi:runtimeRuntimeClosed"), {
          stage,
          code: "ERR_PLUGIN_RUNTIME_CLOSED",
        });
      }
      if (this.models.isOAuthActive) {
        throw Object.assign(
          new Error("@looi:runtimeATaskOrSigninIsActiveStopIt"),
          {
            stage,
            code: "ERR_PLUGIN_RUNTIME_BUSY",
          },
        );
      }
    };
    assertOpenAndReady();

    let sessionId: string | undefined;
    if (options.sessionId !== undefined) {
      const trimmedSession = options.sessionId.trim();
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(trimmedSession)) {
        throw Object.assign(new Error("Invalid plugin session ID"), {
          stage,
          code: "ERR_PLUGIN_INVALID_SESSION_ID",
        });
      }
      sessionId = trimmedSession;
    }

    const abortError = (): Error => {
      if (this.isClosed() || this.closeAbortController.signal.aborted) {
        return Object.assign(new Error("@looi:runtimeRuntimeClosed"), {
          stage,
          code: "ERR_PLUGIN_RUNTIME_CLOSED",
        });
      }
      const reason = options.signal?.reason;
      const message =
        reason instanceof Error
          ? reason.message
          : typeof reason === "string" && reason.trim()
            ? reason.trim()
            : "Plugin background task aborted";
      return Object.assign(new Error(message), {
        stage,
        code: "ERR_PLUGIN_TASK_ABORTED",
        ...(reason !== undefined ? { cause: reason } : {}),
      });
    };
    if (options.signal?.aborted) {
      throw abortError();
    }

    const waitTurn = this.pluginBackgroundQueue;
    let skipExecution = false;

    const execute = async (): Promise<PluginBackgroundTaskResult> => {
      if (skipExecution || options.signal?.aborted) {
        throw abortError();
      }
      assertOpenAndReady();
      while (this.models.isBusy && !this.models.isOAuthActive) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            const idx = this.mutationWaiters.indexOf(wake);
            if (idx >= 0) this.mutationWaiters.splice(idx, 1);
            options.signal?.removeEventListener("abort", onWaitAbort);
            this.closeAbortController.signal.removeEventListener("abort", onWaitAbort);
          };
          const wake = () => {
            cleanup();
            resolve();
          };
          const onWaitAbort = () => {
            cleanup();
            reject(abortError());
          };
          this.mutationWaiters.push(wake);
          options.signal?.addEventListener("abort", onWaitAbort, { once: true });
          this.closeAbortController.signal.addEventListener("abort", onWaitAbort, { once: true });
        });
        if (skipExecution || options.signal?.aborted) {
          throw abortError();
        }
        assertOpenAndReady();
      }
      const resolvedSessionId = sessionId ?? `plugin_${pluginId}_${randomUUID()}`;
      const handled = await this.evaluatePluginUserTurn(text);
      if (skipExecution || options.signal?.aborted || this.isClosed()) {
        throw abortError();
      }
      if (handled) {
        return { taskId: handled.taskId, sessionId: resolvedSessionId, answer: handled.answer };
      }
      if (!this.executor) {
        throw Object.assign(
          new Error("@looi:runtimeConfigureAChatModelInConnectionsFirst"),
          {
            stage,
            code: "ERR_PLUGIN_MODEL_UNCONFIGURED",
          },
        );
      }
      const bgTaskId = `task_plugin_${randomUUID()}`;
      const blockedApprovals: Array<{ toolName?: string; operation?: string }> = [];
      this.activePluginTaskIds.add(bgTaskId);
      this.options.onActiveTasksChanged?.();
      try {
        const taskAbort = new AbortController();
        const forwardCallerAbort = () => taskAbort.abort(options.signal?.reason);
        const forwardCloseAbort = () => taskAbort.abort(new Error("@looi:runtimeRuntimeClosed"));
        options.signal?.addEventListener("abort", forwardCallerAbort, { once: true });
        this.closeAbortController.signal.addEventListener("abort", forwardCloseAbort, { once: true });
        try {
          const traceName = `plugin.${pluginId}.background_task`;
          const parentTrace =
            coerceTraceContext(options.traceContext, traceName) ??
            this.activeForegroundTraceContext(traceName);
          const result = await this.executor.run(text, {
            taskId: bgTaskId,
            lane: "plugin",
            sessionId: resolvedSessionId,
            mode: "text",
            approvalMode: options.approvalMode ?? this.globalApprovalMode,
            defaultLanguage: options.defaultLanguage ?? this.lastDefaultLanguage,
            ...(parentTrace ? { traceContext: parentTrace } : {}),
            ...(options.images?.length
              ? {
                  images: options.images.map((img) => ({
                    type: "image" as const,
                    data: img.data,
                    mimeType: img.mimeType,
                  })),
                }
              : {}),
            signal: taskAbort.signal,
            onStep: (event) => {
              if (event.interaction) {
                if (event.interaction.kind === "approval") {
                  const detailToolName =
                    typeof event.interaction.details?.toolName === "string"
                      ? event.interaction.details.toolName
                      : undefined;
                  const toolName = event.toolName ?? detailToolName;
                  const operation =
                    typeof event.interaction.details?.operation === "string"
                      ? event.interaction.details.operation
                      : undefined;
                  blockedApprovals.push({
                    ...(toolName ? { toolName } : {}),
                    ...(operation ? { operation } : {}),
                  });
                }
                try {
                  this.executor?.respond(
                    bgTaskId,
                    event.interaction.id,
                    event.interaction.kind === "approval"
                      ? { outcome: "rejected" }
                      : { cancelled: true },
                  );
                } catch {
                  // Interaction already settled or task cancelled.
                }
              }
            },
          });
          return {
            taskId: result.taskId,
            sessionId: result.sessionId,
            answer: result.answer,
            ...(blockedApprovals.length > 0 ? { blockedApprovals } : {}),
          };
        } finally {
          options.signal?.removeEventListener("abort", forwardCallerAbort);
          this.closeAbortController.signal.removeEventListener("abort", forwardCloseAbort);
        }
      } finally {
        this.activePluginTaskIds.delete(bgTaskId);
        this.options.onActiveTasksChanged?.();
      }
    };

    const queuedRun = waitTurn.then(() => {
      if (skipExecution) {
        return undefined as unknown as PluginBackgroundTaskResult;
      }
      return execute();
    });

    // Swallow errors on the internal chain tail so one failing plugin task never stalls subsequent queued tasks.
    this.pluginBackgroundQueue = queuedRun.then(
      () => undefined,
      () => undefined,
    );

    let releaseAbortWait: (() => void) | undefined;
    const waitAbort = new Promise<never>((_, reject) => {
      const onAbort = () => {
        skipExecution = true;
        reject(abortError());
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.closeAbortController.signal.addEventListener("abort", onAbort, { once: true });
      releaseAbortWait = () => {
        options.signal?.removeEventListener("abort", onAbort);
        this.closeAbortController.signal.removeEventListener("abort", onAbort);
      };
    });

    try {
      return await Promise.race([queuedRun, waitAbort]);
    } finally {
      releaseAbortWait?.();
    }
  }

  async completePluginLlm(
    pluginId: string,
    request: PluginLlmCompleteRequest,
  ): Promise<{ readonly text: string }> {
    const stage = `plugin:${pluginId}:ai.complete`;
    const promptText = request.prompt.trim();
    if (!promptText) {
      throw Object.assign(new Error("@looi:runtimeEnterAMessage"), {
        stage,
        code: "ERR_PLUGIN_EMPTY_PROMPT",
      });
    }
    if (this.isClosed()) {
      throw Object.assign(new Error("@looi:runtimeRuntimeClosed"), {
        stage,
        code: "ERR_PLUGIN_RUNTIME_CLOSED",
      });
    }
    let smallPlan;
    try {
      smallPlan = this.models.resolveTierPlan("small");
    } catch (error) {
      if (
        error instanceof TierResolutionError &&
        error.code === "TIER_NOT_CONFIGURED" &&
        pluginId.startsWith("voice-")
      ) {
        try {
          smallPlan = this.models.resolveTierPlan("main");
        } catch (mainError) {
          if (mainError instanceof TierResolutionError) {
            throw Object.assign(new Error(this.options.redactSecrets(mainError.reason)), {
              stage: mainError.stage,
              code: mainError.code,
              cause: mainError,
            });
          }
          throw mainError;
        }
      } else if (error instanceof TierResolutionError) {
        throw Object.assign(new Error(this.options.redactSecrets(error.reason)), {
          stage: error.stage,
          code: error.code,
          cause: error,
        });
      } else {
        throw error;
      }
    }

    const leadCandidate = smallPlan.candidates[0]!;
    const traceName = request.traceName ?? `plugin.${pluginId}.ai_complete`;
    const parentTrace =
      coerceTraceContext(request.traceContext, traceName) ??
      this.activeForegroundTraceContext(traceName);
    const span = this.options.tracer.start(
      traceName,
      "generation",
      parentTrace,
      {
        "langfuse.observation.metadata.pluginId": pluginId,
        "langfuse.observation.metadata.modelTier": "small",
        "langfuse.observation.model.name": leadCandidate.modelId,
        "langfuse.observation.input": this.options.redactSecrets(
          promptText.slice(0, 500),
        ),
      },
    );

    try {
      const outcome = await executeWithExplicitFallback(
        smallPlan,
        async (candidate) => {
          const cfg = {
            ...this.models.buildModelStreamConfig(candidate),
            modelTier: "small" as const,
            routingSource: candidate.routingSource,
            callLabel: `plugin:${pluginId}`,
          };
          return await completeSingleTurnLlm(cfg, {
            systemPrompt: request.systemPrompt,
            prompt: promptText,
            images: request.images,
            maxTokens: request.maxTokens,
            signal: request.signal,
          });
        },
        { signal: request.signal },
      );
      const response = outcome.result;
      const usage = response.message.usage;
      const usageReported =
        usage.totalTokens > 0 ||
        usage.input > 0 ||
        usage.output > 0 ||
        usage.cacheRead > 0 ||
        usage.cacheWrite > 0;
      const priced = usage.cost.totalFromProvider === true || usage.cost.total > 0;
      span.end({
        "langfuse.observation.output": this.options.redactSecrets(
          response.text.slice(0, 500),
        ),
        ...(usageReported
          ? {
              "langfuse.observation.usage_details": {
                input: usage.input,
                output: usage.output,
                cacheRead: usage.cacheRead,
                cacheWrite: usage.cacheWrite,
                total: usage.totalTokens,
              },
            }
          : {}),
        ...(priced
          ? {
              "langfuse.observation.cost_details": {
                input: usage.cost.input,
                output: usage.cost.output,
                cacheRead: usage.cost.cacheRead,
                cacheWrite: usage.cost.cacheWrite,
                total: usage.cost.total,
              },
            }
          : {}),
      });
      return { text: response.text };
    } catch (error) {
      const failureStage =
        error instanceof AgentExecutionError && error.failure?.stage
          ? error.failure.stage
          : error instanceof TierResolutionError
            ? error.stage
            : error &&
                typeof error === "object" &&
                typeof (error as { stage?: unknown }).stage === "string"
              ? (error as { stage: string }).stage
              : stage;
      const failureCode =
        error instanceof AgentExecutionError && error.failure?.code !== undefined
          ? error.failure.code
          : error instanceof TierResolutionError
            ? error.code
            : error &&
                typeof error === "object" &&
                (typeof (error as { code?: unknown }).code === "string" ||
                  typeof (error as { code?: unknown }).code === "number")
              ? (error as { code: string | number }).code
              : "ERR_PLUGIN_LLM_FAILED";
      const rawReason =
        error instanceof TierResolutionError
          ? error.reason
          : error instanceof Error
            ? error.message
            : String(error);
      const redactedReason = this.options.redactSecrets(rawReason);
      span.end({
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": redactedReason,
        "langfuse.observation.metadata.stage": failureStage,
        "langfuse.observation.metadata.code": failureCode,
      });
      throw Object.assign(new Error(redactedReason), {
        stage: failureStage,
        code: failureCode,
        cause: error,
      });
    }
  }

  respond(
    taskId: string,
    requestId: string,
    answer: AgentInteractionAnswer,
  ): void {
    if (this.isClosed() || !this.executor) {
      throw new Error("@looi:runtimeRuntimeUnavailable");
    }
    this.executor.respond(taskId, requestId, answer);
  }

  async sendMessage(
    taskId: string,
    message: string,
    behavior: "steer" | "followUp",
    action: UserActionRef,
  ): Promise<"queued" | "handled"> {
    this.options.assertUiAction(action);
    if (this.isClosed() || !this.executor) {
      throw new AgentExecutionError("@looi:runtimeRuntimeUnavailable", taskId, {
        stage: "agent.message",
        code: "ERR_AGENT_RUNTIME_UNAVAILABLE",
      });
    }
    return this.executor.sendMessage(taskId, message, behavior);
  }

  async cancelForeground(taskId?: string, reason?: string): Promise<AgentStopResult> {
    const cancelOne = async (id: string): Promise<AgentStopResult> => {
      const preStart = this.preStartAbortControllers.get(id);
      if (preStart) {
        this.cancelledBeforeStartTaskIds.set(
          id,
          reason?.trim() || "@looi:runtimeTaskStopped",
        );
        preStart.abort();
      }
      if (!this.executor || !this.executor.getTask(id)) {
        this.cancelledBeforeStartTaskIds.set(
          id,
          reason?.trim() || "@looi:runtimeTaskStopped",
        );
        return { state: "cancelled", runtimeExited: true, confirmed: true };
      }
      return this.executor.cancel(id, reason);
    };
    if (taskId) {
      if (this.activeForegroundTaskIds.has(taskId)) {
        return cancelOne(taskId);
      }
      return { state: "cancelled", runtimeExited: true, confirmed: true };
    }
    this.models.cancelOAuth();
    const ids = [...this.activeForegroundTaskIds];
    if (ids.length > 0) {
      const results = await Promise.all(ids.map((id) => cancelOne(id)));
      const confirmed = results.every((r) => r.confirmed);
      const runtimeExited = results.every((r) => r.runtimeExited);
      return {
        state: confirmed ? "cancelled" : results[results.length - 1]!.state,
        runtimeExited,
        confirmed,
      };
    }
    return { state: "cancelled", runtimeExited: true, confirmed: true };
  }

  async cancelTask(taskId: string, reason?: string): Promise<AgentStopResult> {
    if (this.isClosed() || !this.executor) {
      throw new Error("@looi:runtimeRuntimeUnavailable");
    }
    if (this.activeForegroundTaskIds.has(taskId)) {
      return this.cancelForeground(taskId, reason);
    }
    return this.executor.cancel(taskId, reason);
  }

  async close(): Promise<void> {
    const closeReason = "Cancelled because runtime closed";
    this.closed = true;
    this.closeAbortController.abort(new Error("@looi:runtimeRuntimeClosed"));
    for (const [taskId, controller] of this.preStartAbortControllers.entries()) {
      this.cancelledBeforeStartTaskIds.set(taskId, closeReason);
      controller.abort();
    }
    this.preStartAbortControllers.clear();
    const waiters = this.mutationWaiters.splice(0);
    for (const wake of waiters) wake();
    this.models.cancelOAuth();
    this.models.dispose();
    await this.memoryDream.close().catch(() => {});
    for (const bgTaskId of this.activePluginTaskIds) {
      void this.executor?.cancel(bgTaskId, closeReason).catch(() => {});
    }
    try {
      await this.executor?.close(closeReason);
    } finally {
      this.executor = undefined;
      this.history.clearListeners();
      this.shellOutputListeners.clear();
    }
  }
}

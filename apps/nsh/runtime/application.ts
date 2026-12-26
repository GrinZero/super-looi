import os from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { UserActionRef } from "@super-looi/contracts";
import {
  AgentTaskStore,
  assertFreshUiAction,
  type AgentStopResult,
} from "@super-looi/runtime/agent";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { coerceTraceContext, createLangfuseTracer } from "@super-looi/runtime/telemetry";
import { WorkItemStore } from "@super-looi/runtime/work-items";
import { AgentRuntime } from "./agent.js";
import {
  buildGlobalCapabilityContext,
  collectMountedGuestClis,
  SUPER_LOOI_APP_INSTRUCTIONS,
  SUPER_LOOI_CUSTOM_PROMPT,
} from "./agent/prompt-context.js";
import { PhoneController } from "./phone/controller.js";
import { BodyRuntime } from "./body.js";
import { LooiBodyAdapter } from "./wake-orientation/base-controller.js";
import { WakeOrientationCoordinator } from "./wake-orientation/coordinator.js";
import { HomeController } from "./home-controller.js";
import { MobileManagementFacade, createManagementCapability } from "./management.js";
import { PluginController } from "./plugins/controller.js";
import { uint8ArrayToBase64 } from "./plugins/embodied-drivers.js";
import { toPluginTraceContext } from "./plugins/telemetry.js";
import type { PluginWebSocketConnector } from "./plugins/host.js";
import { ScheduleRuntime } from "./schedule.js";
import { ProactiveRuntime } from "./proactive.js";
import {
  buildVoiceAmbientContext,
  readPersonalMemoryExcerpt,
  type VoiceTaskStatusSnapshot,
} from "./voice.js";
import {
  createBodyTools,
  createGitHubCredentials,
  createGitHubPrStatusTool,
  createHomeTools,
  createProactiveTools,
  createWorkItemTools,
  readGitHubToken,
  type GitHubCredentials,
} from "./tools/index.js";
import { createWorkItemsFacade, type WorkItemsFacade } from "./work-items-facade.js";
import { DecisionModels } from "./decision.js";
import { extractPluginFailure } from "./plugins/errors.js";
import { HOST_PLUGIN_API_VERSION, type PluginFailure } from "./plugins/shared-types.js";
import {
  AppUpdateController,
  type AppUpdateSnapshot,
} from "./updates/index.js";
import { TaskTraceExporter } from "./trace-export.js";
import type { Vault } from "./vault.js";
import { directVoiceToolName } from "./voice-tool-history.js";

function formatScheduleWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hour}:${minute}`;
}

/** Composition root for the mobile runtime; owns shared resources and domain sub-facades. */
export class MobileRuntime {
  private readonly database = new DatabaseSync("/home/looi.sqlite");
  private readonly storage = new SqliteRuntimeStore(this.database);
  readonly uiSessionId = `ui_${randomUUID()}`;
  readonly tracer = createLangfuseTracer({
    baseUrl: process.env.LANGFUSE_BASE_URL,
    publicKey: process.env.LANGFUSE_PUBLIC_KEY,
    secretKey: process.env.LANGFUSE_SECRET_KEY,
    registerGlobal: true,
    onObservation: (observation) => {
      this.storage.saveObservation(observation);
      this.agent?.history.emit(Boolean(directVoiceToolName(observation)));
    },
  });
  readonly agent: AgentRuntime;
  readonly schedule: ScheduleRuntime;
  readonly proactive: ProactiveRuntime;
  readonly home: HomeController;
  readonly body: BodyRuntime;
  readonly wakeOrientation: WakeOrientationCoordinator;
  readonly plugins: PluginController;
  readonly management: MobileManagementFacade;
  readonly decision: DecisionModels;
  readonly github: GitHubCredentials;
  readonly updates: AppUpdateController;
  readonly traceExport: TaskTraceExporter;
  readonly memoryStateDirectory = "/home/agent";
  private readonly workItemStore: WorkItemStore;
  readonly workItems: WorkItemsFacade;
  readonly phone?: PhoneController;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly vault: Vault,
    private readonly releaseHost: () => void,
    options?: {
      developmentPackages?: import("./plugins/distribution.js").DevelopmentPackages;
      connect?: PluginWebSocketConnector;
      preparePluginUi?: import("./plugins/distribution.js").PluginUiLoader;
      onPluginUiLifecycle?: (event: import("./plugins/distribution.js").PluginUiLifecycleEvent) => void;
      phoneDriver?: import("./phone/driver.js").PhoneDriver;
      platform?: string;
    },
  ) {
    try {
      new AgentTaskStore("/home/agent/tasks", this.storage.tasks);
      this.database.exec(
        "CREATE TABLE IF NOT EXISTS home_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
      );
      this.database.exec(
        "CREATE TABLE IF NOT EXISTS body_action_evidence (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, evidence TEXT NOT NULL)",
      );

      this.home = new HomeController({
        vault,
        database: this.database,
        assertUiAction: (action) => this.assertUiAction(action),
        isClosed: () => this.closed,
      });

      this.body = new BodyRuntime({
        vault,
        assertUiAction: (action) => {
          if (!action) {
            this.assertOpen();
            throw new Error("@looi:runtimeThisPageExpiredOpenItAgain");
          }
          this.assertUiAction(action);
        },
      });

      if (options?.phoneDriver) this.phone = new PhoneController(this.database, options.phoneDriver);
      this.decision = new DecisionModels(vault);
      this.plugins = new PluginController({
        decide: async (pluginId, request) => {
          const traceName = `plugin.${pluginId}.ai_decide`;
          const parentCtx =
            coerceTraceContext(request.traceContext, traceName) ??
            this.agent?.activeForegroundTraceContext(traceName);
          const span = this.tracer.start(traceName, "generation", parentCtx, {
            "langfuse.observation.metadata.pluginId": pluginId,
          });
          try {
            const result = await this.decision.decide(request);
            span.end({ "langfuse.observation.metadata.model": result.model });
            return result;
          } catch (error) {
            const failure = extractPluginFailure(error, "decision.request");
            span.end({
              "langfuse.observation.level": "ERROR",
              "langfuse.observation.status_message": failure.reason,
              "langfuse.observation.metadata.stage": failure.stage,
              "langfuse.observation.metadata.code": failure.code,
            });
            throw error;
          }
        },

        database: this.database,
        vault,
        body: this.body,
        tracer: this.tracer,
        traceContext: () => this.agent?.activeForegroundTraceContext("plugin"),
        connectWebSocket: options?.connect,
        createManagementCapability: (manifest, scope) =>
          createManagementCapability(manifest, scope, () => this.management, this.phone),
        preparePluginUi: options?.preparePluginUi,
        onPluginUiLifecycle: options?.onPluginUiLifecycle,
        developmentPackages: options?.developmentPackages,
        isQuietHoursNow: () => this.schedule?.isQuietHoursNow() ?? false,
        getDefaultApprovalMode: () => this.agent?.defaultApprovalMode() ?? "ask",
        completePluginLlm: ({ pluginId, request }) =>
          this.agent.completePluginLlm(pluginId, request),
        proposeAnnouncement: ({ pluginId, proposal }) => {
          const { traceContext: pluginTrace, ...rest } = proposal;
          const traceContext = pluginTrace
            ? coerceTraceContext(pluginTrace, `plugin.${pluginId}.proactive`)
            : undefined;
          return this.proactive.submit({
            ...rest,
            source: `plugin:${pluginId}`,
            ...(traceContext ? { traceContext } : {}),
          });
        },
        runBackgroundTask: ({ pluginId, prompt, options: taskOptions }) =>
          this.agent.runPluginBackgroundTask(pluginId, prompt, taskOptions),
        assertUiAction: (action) => this.assertUiAction(action),
        isClosed: () => this.closed,
      });

      this.wakeOrientation = new WakeOrientationCoordinator({
        base: new LooiBodyAdapter(this.body),
        motion: this.plugins.getMotionBroker(),
        tracer: this.tracer,
      });

      this.github = createGitHubCredentials({
        vault,
        assertOpen: () => this.assertOpen(),
        assertUiAction: (action) => this.assertUiAction(action),
        onSecretChanged: (token) => this.registerGitHubSecret(token),
      });
      this.registerGitHubSecret();

      this.workItemStore = new WorkItemStore(this.storage.workItems);
      this.workItems = createWorkItemsFacade({
        store: this.workItemStore,
        plugins: this.plugins,
        assertUiAction: (action) => this.assertUiAction(action),
      });

      this.schedule = new ScheduleRuntime({
        store: this.storage,
        schedulesDir: "/workspace/schedules",
        getExecutor: () => this.agent?.currentExecutor(),
        getModelStreamConfig: () => this.agent?.models.resolveStreamConfig(),
        resolveSmallModelPlan: () => this.agent?.models.resolveTierPlan("small"),
        buildModelStreamConfig: (candidate) =>
          this.agent.models.buildModelStreamConfig(candidate),
        tracer: this.tracer,
        defaultLanguage: () => this.agent?.defaultLanguage() ?? "zh-CN",
        assertUiAction: (action) => this.assertUiAction(action),
        isClosed: () => this.closed,
        redactSecrets: (text) => this.redactSecrets(text),
        hasExternalRunningTask: () => this.agent?.hasActiveTasks() ?? false,
      });

      this.proactive = new ProactiveRuntime({
        auditStore: this.storage.proactive,
        decision: this.decision,
        tracer: this.tracer,
        memoryStateDirectory: this.memoryStateDirectory,
        isQuietHoursNow: () => this.schedule?.isQuietHoursNow() ?? false,
        defaultLanguage: () => this.agent?.defaultLanguage() ?? "zh-CN",
        completeSmallLlm: (req) =>
          this.agent.completePluginLlm("proactive-announcer", {
            systemPrompt: req.systemPrompt,
            prompt: req.prompt,
            maxTokens: req.maxTokens,
            traceName: req.traceName ?? "proactive.salience_judge.llm",
            ...(req.traceContext
              ? { traceContext: toPluginTraceContext(req.traceContext) }
              : {}),
          }),
        postOsNotification: async (input) => {
          return await this.schedule.postNativeNotification({
            id: input.id,
            ruleId: input.ruleId ?? "proactive",
            ...(input.runId ? { runId: input.runId } : {}),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            title: input.title,
            body: input.body,
            silent: input.silent,
          });
        },
        redactSecrets: (text) => this.redactSecrets(text),
        isClosed: () => this.closed,
      });

      this.agent = new AgentRuntime({
        phone: this.phone,
        vault,
        catalog: this.plugins.modelProviderCatalog,
        database: this.database,
        storage: this.storage,
        tracer: this.tracer,
        uiSessionId: this.uiSessionId,
        assertUiAction: (action) => this.assertUiAction(action),
        redactSecrets: (text) => this.redactSecrets(text),
        isClosed: () => this.closed,
        customPrompt: SUPER_LOOI_CUSTOM_PROMPT,
        systemPrompt: SUPER_LOOI_APP_INSTRUCTIONS,
        additionalTools: [createGitHubPrStatusTool({ vault: this.vault })],
        approvalRequiredTools: ["control_home_device"],
        resolveTaskTools: (context) => {
          const pluginContribution = this.plugins.contribution({
            taskId: context.taskId,
            workspaceRoot: context.workspaceRoot,
            approvalMode: context.approvalMode,
            commandTimeoutMs: context.commandTimeoutMs,
            ...(context.scheduleExecutionPolicy
              ? { scheduleExecutionPolicy: context.scheduleExecutionPolicy }
              : {}),
            ...(context.traceContext ? { traceContext: toPluginTraceContext(context.traceContext) } : {}),
            ...(context.getToolTraceContext
              ? { getToolTraceContext: (callId) => toPluginTraceContext(context.getToolTraceContext?.(callId)) }
              : {}),
            ...(context.onShellOutput ? { onShellOutput: context.onShellOutput } : {}),
          });
          const homeEnabled = this.home.configuration().mode !== "disabled";
          const bodyEnabled = this.body.configuration().mode !== "disabled";
          const scheduleTools = this.schedule.createTaskTools({
            taskId: context.taskId,
            sessionId: context.sessionId,
            checkOnly: context.scheduleExecutionPolicy === "check_only",
            isForegroundTask: context.isForegroundTask,
          });
          const workItemTools = createWorkItemTools({
            workItems: this.workItemStore,
            taskId: context.taskId,
            sessionId: context.sessionId,
            checkOnly: context.scheduleExecutionPolicy === "check_only",
          });
          const proactiveTools =
            context.scheduleExecutionPolicy === "check_only"
              ? []
              : createProactiveTools({
                  submit: (event) => this.proactive.submit(event),
                  taskId: context.taskId,
                  sessionId: context.sessionId,
                  traceContext: context.traceContext,
                });
          const guestClis = collectMountedGuestClis(this.plugins.snapshots()).map(
            (item) => item.command,
          );
          return {
            tools: [
              ...pluginContribution.tools,
              ...workItemTools,
              ...proactiveTools,
              ...(homeEnabled
                ? createHomeTools({
                    home: this.home.raw,
                    database: this.database,
                    getActiveTaskId: () => context.taskId,
                    isLoginPending: () => this.home.isLoginPending,
                  })
                : []),
              ...(bodyEnabled
                ? createBodyTools({
                    body: this.body,
                    database: this.database,
                    getActiveTaskId: () => context.taskId,
                  })
                : []),
              ...scheduleTools,
            ],
            ...(pluginContribution.skillPaths
              ? { skillPaths: pluginContribution.skillPaths }
              : {}),
            ...(guestClis.length > 0 ? { guestClis } : {}),
          };
        },
        evaluateUserTurn: (text) =>
          this.plugins.ai.evaluateUserTurn({ channel: "task", text }),
        beforeToolCall: (call) =>
          this.plugins.ai.evaluateToolCall({
            channel: "task",
            sessionId: call.sessionId,
            toolName: call.toolName,
            approvalMode: call.approvalMode,
            arguments: call.arguments,
            scheduleExecutionPolicy: call.scheduleExecutionPolicy,
          }),
        assembleTurnContext: async (turn) => {
          const draft = await this.plugins.ai.assembleTurn({
            channel: "task",
            userText: turn.prompt,
          });
          const capabilityBlock = buildGlobalCapabilityContext({
            snapshots: this.plugins.snapshots(),
            approvalMode: this.agent?.defaultApprovalMode() ?? "ask",
            homeEnabled: this.home.configuration().mode !== "disabled",
            bodyEnabled: this.body.configuration().mode !== "disabled",
          });
          const workItemBlock = this.workItemStore.contextSummary();
          const contextText = [
            capabilityBlock,
            workItemBlock,
            ...draft.contextBlocks.map((block) => block.text.trim()),
          ]
            .filter(Boolean)
            .join("\n\n");
          const images = draft.ephemeralImages.map((img) => ({
            type: "image" as const,
            data: uint8ArrayToBase64(img.bytes),
            mimeType: img.mimeType,
          }));
          if (!contextText && images.length === 0) return undefined;
          return {
            ...(contextText ? { contextText } : {}),
            ...(images.length > 0 ? { images } : {}),
          };
        },
        beforeExecutorClose: () => this.schedule.cancelActiveRun(),
        onExecutorReady: () => {
          if (!this.closed) {
            void this.schedule.reconcileDueRules().catch(() => {});
          }
        },
        onShellExit: (command, code, stderr) => this.plugins.reportGuestCommand(command, code, this.redactSecrets(stderr)),
        onTaskPersisted: (task) => this.schedule.handlePersistedTask(task),
        onForegroundTurnSucceeded: (input) =>
          this.schedule.observeForegroundTurn(input),
        onForegroundTurnFinished: (taskId) =>
          this.schedule.clearMutatedTask(taskId),
        onActiveTasksChanged: () => {
          if (!this.closed) {
            void this.schedule.syncKeepAlive().catch(() => {});
          }
        },
      });

      const envVersion = (process.env.LOOI_APP_VERSION ?? "").trim() || "0.2.0";
      const parsedBuild = Number(process.env.LOOI_APP_BUILD ?? "1");
      const platform = options?.platform ?? os.platform();
      this.updates = new AppUpdateController({
        database: this.database,
        platform,
        buildInfo: {
          version: envVersion,
          build: Number.isInteger(parsedBuild) && parsedBuild >= 1 ? parsedBuild : 1,
          hostPluginApiVersion: HOST_PLUGIN_API_VERSION,
        },
      });

      this.traceExport = new TaskTraceExporter({
        history: this.agent.history,
        getPlugins: () => this.plugins.snapshots(),
        sessionsDirectory: "/home/agent/sessions",
        workspaceRoot: "/workspace",
        getAppMeta: () => ({
          version: this.updates.snapshot().current.version,
          build: this.updates.snapshot().current.build,
          platform: options?.platform ?? os.platform(),
        }),
        isClosed: () => this.closed,
        redactSecrets: (text) => this.redactSecrets(text),
      });

      this.management = new MobileManagementFacade({
        agent: this.agent,
        schedule: this.schedule,
        traceExporter: this.traceExport,
        getPlugins: () => this.plugins.snapshots(),
        isClosed: () => this.closed,
        redactSecrets: (text) => this.redactSecrets(text),
      });
    } catch (error) {
      this.storage.close();
      throw error;
    }
  }

  /**
   * Refreshes App self-updates (GitHub Releases API) and production plugin catalog
   * (static catalog.json) concurrently and independently so API rate limits on one do
   * not block the other.
   */
  async checkAllUpdates(options?: {
    readonly manual?: boolean;
  }): Promise<{ readonly app: AppUpdateSnapshot; readonly pluginError?: PluginFailure }> {
    const manual = options?.manual === true;
    if (this.closed) {
      return { app: this.updates.snapshot() };
    }

    const appPromise = this.updates.checkForUpdate({ manual });
    const pluginPromise = !this.plugins.watchesDevelopmentPackages
      ? this.plugins.refreshCatalog({ manual }).then(
          () => undefined,
          (error) =>
            extractPluginFailure(error, "plugin.catalog", "ERR_PLUGIN_CATALOG"),
        )
      : Promise.resolve(undefined);

    const [app, pluginError] = await Promise.all([appPromise, pluginPromise]);
    return { app, ...(pluginError ? { pluginError } : {}) };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("@looi:runtimeRuntimeClosed");
  }

  /**
   * Narrow panel-action guard reusing the private `assertUiAction` freshness & session check
   * without loosening existing UI action authorization.
   */
  assertIntelligentUiAction(action: UserActionRef): void {
    this.assertUiAction(action);
  }

  private assertUiAction(action: UserActionRef): void {
    this.assertOpen();
    assertFreshUiAction(action);
    if (action.ui_session_id !== this.uiSessionId) {
      throw new Error("@looi:runtimeThisPageExpiredOpenItAgain");
    }
  }

  private registerGitHubSecret(token = readGitHubToken(this.vault)): void {
    if (token && token.length >= 4) {
      this.tracer.registerSecret(token);
    }
  }

  redactSecrets(text: string): string {
    if (!text) return text;
    let scrubbed = text;
    try {
      for (const secret of this.agent.models.secretValues()) {
        scrubbed = scrubbed.replaceAll(secret, "[redacted]");
      }
      for (const secret of this.plugins?.secretValues() ?? []) {
        scrubbed = scrubbed.replaceAll(secret, "[redacted]");
      }
      for (const secret of this.decision?.secretValues() ?? []) {
        scrubbed = scrubbed.replaceAll(secret, "[redacted]");
      }
      for (const slot of ["home", "voice"]) {
        const rawSlot = this.vault.get(slot);
        if (!rawSlot) continue;
        try {
          const parsed = JSON.parse(rawSlot) as Record<string, unknown>;
          for (const val of Object.values(parsed)) {
            if (typeof val === "string" && val.length >= 8 && !val.startsWith("http")) {
              scrubbed = scrubbed.replaceAll(val, "[redacted]");
            }
          }
        } catch {
          // Non-JSON slot or empty.
        }
      }
      const githubToken = readGitHubToken(this.vault);
      if (githubToken && githubToken.length >= 4) {
        scrubbed = scrubbed.replaceAll(githubToken, "[redacted]");
      }
    } catch {
      // Never throw during error redaction.
    }
    return scrubbed;
  }

  /**
   * Builds a compact synchronous situational snapshot (time, personal memory,
   * tasks, schedules, cached home overview) for foreground voice sessions.
   */
  voiceAmbientContext(tasks?: readonly VoiceTaskStatusSnapshot[]): string {
    if (this.closed) return "";
    let memoryBody = "";
    try {
      memoryBody = readPersonalMemoryExcerpt(this.memoryStateDirectory);
    } catch {
      memoryBody = "";
    }
    let isQuietHours = false;
    let schedules: Array<{ title: string; when?: string }> = [];
    try {
      isQuietHours = this.schedule.isQuietHoursNow();
      schedules = this.schedule
        .listRules({ state: "active" })
        .filter((rule) => rule.enabled && rule.nextRunAt)
        .sort((a, b) => Date.parse(a.nextRunAt ?? "") - Date.parse(b.nextRunAt ?? ""))
        .slice(0, 5)
        .map((rule) => ({
          title: rule.title,
          when: rule.nextRunAt ? formatScheduleWhen(rule.nextRunAt) : undefined,
        }));
    } catch {
      schedules = [];
    }
    let homeDevices: Array<{ name: string; room?: string; simulation?: boolean }> = [];
    try {
      const cached = this.home.cachedDashboard(this.agent.defaultLanguage());
      if (cached?.allAppliances.length) {
        homeDevices = cached.allAppliances.map((item) => ({
          name: item.displayName?.trim() || item.name,
          room: item.room,
          simulation: item.source === "simulation",
        }));
      }
    } catch {
      homeDevices = [];
    }
    let bodyConnected = false;
    try {
      bodyConnected = this.body.status().connected === true;
    } catch {
      bodyConnected = false;
    }
    return buildVoiceAmbientContext({
      isQuietHours,
      bodyConnected,
      memoryBody,
      tasks,
      schedules,
      homeDevices,
    });
  }

  /**
   * Resolves a natural-language voice expression mood through the configured JEV /
   * DecisionModels `choice` classifier when credentials are available; returns
   * `undefined` when no decision model is configured so the caller falls through
   * to the mandatory small/main LLM layer.
   */
  async decideVoiceExpressionWithJev(input: {
    readonly mood: string;
    readonly criteria: Record<string, string>;
  }): Promise<string | undefined> {
    if (this.closed) return undefined;
    const snap = this.decision.snapshot();
    const activeProfile = snap.profiles.find((p) => p.id === snap.active);
    if (!activeProfile?.hasKey) return undefined;
    const result = await this.decision.decide({
      state: { mood: input.mood },
      questions: {
        expression: {
          type: "choice",
          instructions:
            "Select the single Super-LOOI face expression ID that best matches the described mood or requested expression.",
          criteria: input.criteria,
        },
      },
    });
    const answer = result.answers.expression;
    return answer && answer.type === "choice" ? answer.choice : undefined;
  }

  /**
   * Executes a single-turn small-tier LLM completion for internal background
   * observers (such as passive sidecar voice memory extraction and expression
   * resolution). Automatically falls back to the mandatory `main` tier when
   * `small` is not separately configured.
   */
  async completeSidecarSmallLlm(request: {
    readonly systemPrompt: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }): Promise<string> {
    if (this.closed) {
      throw Object.assign(new Error("@looi:runtimeRuntimeClosed"), {
        stage: "voice.memory.sidecar",
        code: "ERR_RUNTIME_CLOSED",
      });
    }
    const res = await this.agent.completePluginLlm("voice-memory-sidecar", {
      systemPrompt: request.systemPrompt,
      prompt: request.prompt,
      maxTokens: request.maxTokens,
      signal: request.signal,
      traceName: "voice.memory.sidecar",
    });
    return res.text;
  }

  async emergencyStop(
    reason: "user_stop" | "undocked" | "lease_expired" = "user_stop",
  ): Promise<void> {
    if (this.closed) return;
    this.phone?.stopActive();
    await Promise.all([
      this.wakeOrientation.preempt("voice_stop").catch(() => {}),
      this.body.stop(reason).catch(() => {}),
    ]);
  }

  async cancelForeground(taskId?: string, reason?: string): Promise<AgentStopResult> {
    if (taskId) {
      return this.agent.cancelForeground(taskId, reason);
    }
    this.home.cancelMiotLogin();
    this.phone?.stopActive();
    this.home.suspend();
    void this.body.control({ action: "stop" });
    return this.agent.cancelForeground(undefined, reason);
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.phone?.close();
    this.proactive.close();
    this.updates.close();
    this.wakeOrientation.close();
    this.agent.models.cancelOAuth();
    this.plugins.deactivateBrokers();
    this.home.close();
    this.body.close();
    this.closing = (async () => {
      try {
        await this.schedule.close().catch(() => {});
        await this.agent.close();
      } finally {
        try {
          await this.plugins.close();
        } finally {
          try {
            await this.tracer.shutdown();
          } finally {
            this.storage.close();
            this.releaseHost();
          }
        }
      }
    })();
    return this.closing;
  }
}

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
import { BodyRuntime } from "./body.js";
import { deviceControlInstructions } from "./device-control-instructions.js";
import { HomeController } from "./home-controller.js";
import { MobileManagementFacade, createManagementCapability } from "./management.js";
import { PluginController } from "./plugins/controller.js";
import { uint8ArrayToBase64 } from "./plugins/embodied-drivers.js";
import { toPluginTraceContext } from "./plugins/telemetry.js";
import type { PluginWebSocketConnector } from "./plugins/host.js";
import { ScheduleRuntime } from "./schedule.js";
import {
  createBodyTools,
  createGitHubCredentials,
  createGitHubPrStatusTool,
  createHomeTools,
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
  fetchGitHubReleases,
  type AppUpdateSnapshot,
} from "./updates/index.js";
import type { Vault } from "./vault.js";
import { directVoiceToolName } from "./voice-tool-history.js";

const AGENT_SYSTEM_PROMPT =
  deviceControlInstructions +
  "\n家居查询使用 list_home_devices；仅在用户要求控制时，再用返回的 entity_id 和 connectionId 调用 control_home_device。不要先检查底座状态。工具未提供时，说明当前未启用对应能力。" +
  "\nPR 与云端任务只读查询：使用 github_pr_status 查询 GitHub PR 状态、checks 与 reviews；Codex 插件提供 codex_cloud_status 时，可查询 Codex 云端任务状态。需要自动跟踪或延后无打扰复查同一 PR/任务时，调用 manage_schedule（origin 设为 \"agent_inferred\"，executionPolicy 设为 \"check_only\"，使用唯一 dedupeKey，prompt 必须自包含完整 owner/repo/pullNumber 或 taskId 等标识）。" +
  "\n跨轮次与云端编码任务清单：使用 list_work_items 与 manage_work_item 维护持久化的工作清单（标题与状态、关联会话/Codex Cloud threadId、完成标准与活动记录）。凡需要多轮推进或派往 Codex Cloud 的目标，先建项或更新现有项并关联 codex_cloud 的 threadId；每轮返回后对照完成标准检查：未完成且可继续时直接带同一 threadId 续聊推进并追加活动摘要，需要人做决定时设为 needs_user 并写明 blocker，全部达标再设为 done。" +
  "\n自动化任务（原定时规则）以声明式文件夹保存在 /workspace/schedules/<id>/（含 rule.json、prompt.md、可选 precheck.py/precheck.sh 与 state.json）。当创建需要轮询监控网页、接口、文件或外部状态变化的自动化任务时，创建时应先写好确定性的 precheck 脚本（推荐 Python 3）并通过干跑验证，避免无效触发唤醒大模型；配置 precheck 时务必同时填写简明、面向用户的 precheckDescription（说明“满足什么条件时触发”），因为底层脚本路径与代码仅用于 AI 自动执行，不会展示给用户。";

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
  readonly home: HomeController;
  readonly body: BodyRuntime;
  readonly plugins: PluginController;
  readonly management: MobileManagementFacade;
  readonly decision: DecisionModels;
  readonly github: GitHubCredentials;
  readonly updates: AppUpdateController;
  private readonly workItemStore: WorkItemStore;
  readonly workItems: WorkItemsFacade;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly vault: Vault,
    private readonly releaseHost: () => void,
    options?: { developmentPackages?: import("./plugins/distribution.js").DevelopmentPackages; connect?: PluginWebSocketConnector; preparePluginUi?: import("./plugins/distribution.js").PluginUiLoader },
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
          createManagementCapability(manifest, scope, () => this.management),
        preparePluginUi: options?.preparePluginUi,
        developmentPackages: options?.developmentPackages,
        isQuietHoursNow: () => this.schedule?.isQuietHoursNow() ?? false,
        getDefaultApprovalMode: () => this.agent?.defaultApprovalMode() ?? "ask",
        completePluginLlm: ({ pluginId, request }) =>
          this.agent.completePluginLlm(pluginId, request),
        runBackgroundTask: ({ pluginId, prompt, options: taskOptions }) =>
          this.agent.runPluginBackgroundTask(pluginId, prompt, taskOptions),
        assertUiAction: (action) => this.assertUiAction(action),
        isClosed: () => this.closed,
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
      });

      this.agent = new AgentRuntime({
        vault,
        catalog: this.plugins.modelProviderCatalog,
        database: this.database,
        storage: this.storage,
        tracer: this.tracer,
        uiSessionId: this.uiSessionId,
        assertUiAction: (action) => this.assertUiAction(action),
        redactSecrets: (text) => this.redactSecrets(text),
        isClosed: () => this.closed,
        systemPrompt: AGENT_SYSTEM_PROMPT,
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
          return {
            tools: [
              ...pluginContribution.tools,
              ...workItemTools,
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
          const workItemBlock = this.workItemStore.contextSummary();
          const contextText = [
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
      });

      this.management = new MobileManagementFacade({
        agent: this.agent,
        schedule: this.schedule,
        isClosed: () => this.closed,
        redactSecrets: (text) => this.redactSecrets(text),
      });

      const envVersion = (process.env.LOOI_APP_VERSION ?? "").trim() || "0.2.0";
      const parsedBuild = Number(process.env.LOOI_APP_BUILD ?? "1");
      this.updates = new AppUpdateController({
        database: this.database,
        buildInfo: {
          version: envVersion,
          build: Number.isInteger(parsedBuild) && parsedBuild >= 1 ? parsedBuild : 1,
          hostPluginApiVersion: HOST_PLUGIN_API_VERSION,
        },
      });
    } catch (error) {
      this.storage.close();
      throw error;
    }
  }

  /**
   * Performs a single shared GitHub Releases query for both App self-updates and
   * production plugin catalog updates, avoiding duplicate API hits on startup.
   */
  async checkAllUpdates(options?: {
    readonly manual?: boolean;
  }): Promise<{ readonly app: AppUpdateSnapshot; readonly pluginError?: PluginFailure }> {
    const manual = options?.manual === true;
    if (this.closed) {
      return { app: this.updates.snapshot() };
    }
    const needAppCheck = manual || !this.updates.isCheckFresh();
    const needPluginCatalogCheck =
      !this.plugins.watchesDevelopmentPackages &&
      (manual || !this.plugins.isCatalogFresh() || needAppCheck);

    let preloadedReleases;
    if (needAppCheck || needPluginCatalogCheck) {
      try {
        preloadedReleases = await fetchGitHubReleases();
      } catch (error) {
        const failure = extractPluginFailure(
          error,
          "update.releases.fetch",
          "ERR_RELEASES_FETCH",
        );
        const app = this.updates.recordCheckFailure(failure, manual);
        return { app, pluginError: failure };
      }
    }

    const app = await this.updates.checkForUpdate({
      manual,
      ...(preloadedReleases ? { preloadedReleases } : {}),
    });

    let pluginError: PluginFailure | undefined;
    if (!this.plugins.watchesDevelopmentPackages && needPluginCatalogCheck) {
      try {
        await this.plugins.refreshCatalog({
          manual,
          ...(preloadedReleases ? { preloadedReleases } : {}),
        });
      } catch (error) {
        pluginError = extractPluginFailure(
          error,
          "plugin.catalog",
          "ERR_PLUGIN_CATALOG",
        );
      }
    }
    return { app, ...(pluginError ? { pluginError } : {}) };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("@looi:runtimeRuntimeClosed");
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

  async cancelForeground(): Promise<AgentStopResult> {
    this.home.cancelMiotLogin();
    this.home.suspend();
    void this.body.control({ action: "stop" });
    return this.agent.cancelForeground();
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.updates.close();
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

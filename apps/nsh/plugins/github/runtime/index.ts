import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  Dispose,
  LanRoomSession,
  PluginContext,
  PluginContextSlice,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type {
  GitHubConnectorService,
  GitHubPluginCommand,
  GitHubPluginState,
} from "../contracts.js";
import { GITHUB_CONNECTOR_SERVICE_ID, githubManifest } from "../manifest.js";
import { parseGitHubInstance } from "./client.js";
import {
  applyAuthenticatedToken,
  executeClearCredentials,
  executeProvisionCli,
  executeRegenerateSecret,
  executeSaveConnection,
  executeSyncStartupConnection,
  executeTestConnection,
  type GitHubCommandContext,
} from "./commands.js";
import { GITHUB_CONNECTOR_SKILL_MARKDOWN, syncGitHubCli } from "./guest-cli.js";
import {
  defaultPollWait,
  requestGitHubDeviceCode,
  resolveGitHubOAuthClientId,
  runGitHubDeviceOAuthPollLoop,
} from "./oauth-device.js";
import {
  buildGitHubTaskTools,
  buildGitHubVoiceTools,
  composeWebhookUrl,
  formatGitHubContextSlice,
  GITHUB_SECRET_KEYS,
  readInitialGitHubState,
} from "./state-helpers.js";
import { GitHubTriggerStore } from "./trigger-store.js";
import { handleGitHubWebhookRequest } from "./webhook-handler.js";

export interface GitHubPluginOptions {
  syncCli?: typeof syncGitHubCli;
  fetcher?: typeof fetch;
  now?: () => number;
  pollWait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export function githubDefinition(
  options: GitHubPluginOptions = {},
): PluginDefinition<GitHubPluginState, GitHubPluginCommand> {
  return {
    manifest: githubManifest,
    uninstall: async () => {
      await (options.syncCli ?? syncGitHubCli)("disable");
    },
    initialState: (storage) => readInitialGitHubState(storage),
    create: (context) => new GitHubPlugin(context, options),
  };
}

export class GitHubPlugin implements PluginRuntime<GitHubPluginCommand, GitHubPluginState> {
  private readonly now: () => number;
  private readonly syncCli: typeof syncGitHubCli;
  private readonly pollWait: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly triggerStore: GitHubTriggerStore;
  private readonly connectorSkillPath: string;
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly pendingDispatches = new Set<Promise<void>>();
  private cliAbortController?: AbortController;
  private lifecycleAbortController?: AbortController;
  private oauthAbortController?: AbortController;
  private oauthPollPromise?: Promise<void>;
  private oauthSessionId?: string;
  private disposeAiContribution?: Dispose;
  private contextSlice?: PluginContextSlice;
  private lanRoom?: LanRoomSession;
  private stopped = false;
  private activePendingTasks = 0;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: PluginContext<GitHubPluginState>,
    private readonly options: GitHubPluginOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.syncCli = options.syncCli ?? syncGitHubCli;
    this.pollWait = options.pollWait ?? defaultPollWait;
    this.triggerStore = new GitHubTriggerStore(ctx.storage);

    this.connectorSkillPath = path.join(ctx.paths.dataDir, "skills", "github-connector", "SKILL.md");
    this.ensureConnectorSkillFile();

    const hasToken = Boolean(this.readToken());

    let webhookSecret = this.readWebhookSecret();
    if (!webhookSecret && this.ctx.secrets) {
      webhookSecret = `ghwh_${randomBytes(16).toString("hex")}`;
      this.ctx.secrets.set(GITHUB_SECRET_KEYS.webhookSecret, webhookSecret);
    }

    this.updateState((prev) => ({
      ...prev,
      hasToken,
      ...(webhookSecret ? { webhook: { secret: webhookSecret } } : {}),
      installedSkills: ["github-connector"],
      rules: this.triggerStore.getRules(),
      recentTriggers: this.triggerStore.listLogs(),
    }));

    this.registerServicesAndAi();
    this.ctx.onAppForegroundChange((active) => {
      if (active && !this.stopped) {
        void this.enqueueLifecycle(() => this.ensureLanListener(false)).catch((err) => {
          this.ctx.setLastError(
            extractPluginFailure(err, "github.webhook.rebind", "ERR_GITHUB_LAN_REBIND"),
          );
        });
      }
    }, this.ctx.scope);
  }

  private ensureConnectorSkillFile(): void {
    fs.mkdirSync(path.dirname(this.connectorSkillPath), { recursive: true });
    fs.writeFileSync(this.connectorSkillPath, GITHUB_CONNECTOR_SKILL_MARKDOWN, "utf8");
  }

  private readToken(): string {
    return (this.ctx.secrets?.get(GITHUB_SECRET_KEYS.token) ?? "").trim();
  }

  private readWebhookSecret(): string {
    return (this.ctx.secrets?.get(GITHUB_SECRET_KEYS.webhookSecret) ?? "").trim();
  }

  private registerServicesAndAi(): void {
    const service: GitHubConnectorService = {
      isConnected: () => {
        const st = this.ctx.getState().connectionState;
        return st === "listening" || st === "connected";
      },
      isCliReady: () => this.ctx.getState().cliStatus === "ready",
      getWebhookUrl: () => this.ctx.getState().activeWebhookUrl,
      listRecentTriggers: (limit) => this.triggerStore.listLogs(limit),
    };
    this.ctx.services.provide(GITHUB_CONNECTOR_SERVICE_ID, service, this.ctx.scope);
    this.ensureAiContributions();
  }

  private ensureAiContributions(): void {
    if (!this.ctx.ai || this.stopped || !this.ctx.scope.active) return;
    if (!this.disposeAiContribution) {
      this.disposeAiContribution = this.ctx.ai.useContribution(
        {
          voiceTools: buildGitHubVoiceTools(this.ctx, this.triggerStore),
          taskTools: () => buildGitHubTaskTools(this.ctx, this.triggerStore),
          skillPaths: [this.connectorSkillPath],
        },
        this.ctx.scope,
      );
    }
    if (!this.contextSlice) {
      this.contextSlice = this.ctx.ai.useContextSlice(
        { summary: formatGitHubContextSlice(this.ctx.getState(), this.connectorSkillPath), priority: 50 },
        this.ctx.scope,
      );
    }
  }

  private updateState(updater: (prev: GitHubPluginState) => GitHubPluginState): GitHubPluginState {
    let next!: GitHubPluginState;
    this.ctx.setState((prev) => {
      next = updater(prev);
      return next;
    });
    this.contextSlice?.updateSummary(formatGitHubContextSlice(next, this.connectorSkillPath));
    return next;
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(fn);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private abortOAuth(): void {
    this.oauthSessionId = undefined;
    this.oauthAbortController?.abort(new Error("GitHub OAuth cancelled"));
    this.oauthAbortController = undefined;
  }

  async start(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.stopped = false;
      this.lifecycleAbortController?.abort();
      this.lifecycleAbortController = new AbortController();
      this.ensureConnectorSkillFile();
      this.ensureAiContributions();
      await this.ensureLanListener(false);
      await executeSyncStartupConnection(this.commandContext());
    });
  }

  async stop(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void> {
    this.stopped = true;
    this.abortOAuth();
    this.lifecycleAbortController?.abort(new Error(`Plugin stopped: ${reason}`));
    this.cliAbortController?.abort(new Error(`Plugin stopped: ${reason}`));
    for (const controller of this.activeAbortControllers) {
      controller.abort(new Error(`Plugin stopped: ${reason}`));
    }
    this.activeAbortControllers.clear();

    await this.enqueueLifecycle(async () => {
      await this.oauthPollPromise?.catch(() => {});
      this.disposeAiContribution?.();
      this.disposeAiContribution = undefined;
      this.contextSlice?.();
      this.contextSlice = undefined;

      if (this.lanRoom) {
        const room = this.lanRoom;
        this.lanRoom = undefined;
        await room.close().catch(() => {});
      }

      if (this.pendingDispatches.size > 0) {
        await Promise.allSettled([...this.pendingDispatches]);
      }

      if (reason !== "app_shutdown") {
        await this.syncCli("disable").catch((err) => {
          console.error("GitHub CLI disable cleanup failed", err);
        });
        fs.rmSync(path.join(this.ctx.paths.dataDir, "skills"), { recursive: true, force: true });
      }

      this.activePendingTasks = 0;
      this.updateState((prev) => ({
        ...prev,
        oauth: undefined,
        connectionState: prev.hasToken ? "stopped" : "unconfigured",
        lanBaseUrl: undefined,
        activeWebhookUrl: composeWebhookUrl(undefined, prev.publicBaseUrl, prev.webhookPath),
        pendingTasks: 0,
        ...(reason !== "app_shutdown"
          ? { cliStatus: "pending", cliVersion: undefined, installedSkills: [] }
          : {}),
      }));
    });
  }

  private async ensureLanListener(forceReopen: boolean): Promise<void> {
    if (this.stopped || !this.ctx.scope.active) return;
    if (!this.ctx.lan) {
      this.updateState((prev) => ({ ...prev, connectionState: "error" }));
      this.ctx.setLastError({
        stage: "github.webhook.listen",
        code: "ERR_GITHUB_LAN_UNAVAILABLE",
        reason: "Host network.lan_room capability is unavailable",
      });
      return;
    }

    if (this.lanRoom && forceReopen) {
      const old = this.lanRoom;
      this.lanRoom = undefined;
      await old.close().catch(() => {});
    }

    if (!this.lanRoom) {
      const preferredPort = this.ctx.getState().preferredPort;
      this.lanRoom = await this.ctx.lan.openRoom({
        scope: this.ctx.scope,
        preferredPort,
        onRequest: (req) =>
          handleGitHubWebhookRequest(
            {
              ctx: this.ctx,
              triggerStore: this.triggerStore,
              readWebhookSecret: () => this.readWebhookSecret(),
              now: this.now,
              isStopped: () => this.stopped,
              activeAbortControllers: this.activeAbortControllers,
              pendingDispatches: this.pendingDispatches,
              onPendingDelta: (delta) => {
                this.activePendingTasks = Math.max(0, this.activePendingTasks + delta);
                this.updateState((prev) => ({ ...prev, pendingTasks: this.activePendingTasks }));
              },
              appendLog: (entry) => {
                const recentTriggers = this.triggerStore.appendLog(entry);
                this.updateState((prev) => ({ ...prev, recentTriggers }));
              },
              updateLog: (triggerId, patch) => {
                const recentTriggers = this.triggerStore.updateLog(triggerId, patch);
                this.updateState((prev) => ({ ...prev, recentTriggers }));
              },
            },
            req,
          ),
      });
    } else if (this.lanRoom.refreshAddressesAsync) {
      await this.lanRoom.refreshAddressesAsync();
    } else {
      this.lanRoom.refreshAddresses();
    }

    const lanBase = this.lanRoom.baseUrl;
    const hasAuthFailure = this.ctx.getLastError()?.stage.startsWith("github.startup.auth") ?? false;
    this.updateState((prev) => ({
      ...prev,
      lanBaseUrl: lanBase,
      activeWebhookUrl: composeWebhookUrl(lanBase, prev.publicBaseUrl, prev.webhookPath),
      connectionState:
        hasAuthFailure || prev.connectionState === "error"
          ? "error"
          : prev.hasToken && prev.user
            ? "connected"
            : "listening",
    }));
  }

  private async provisionCliAndSkills(login?: string): Promise<void> {
    await executeProvisionCli(this.commandContext(), login);
  }

  private async executeBeginOAuth(
    command: Extract<GitHubPluginCommand, { type: "begin_oauth" }>,
  ): Promise<GitHubPluginState> {
    this.abortOAuth();
    await this.oauthPollPromise?.catch(() => {});

    const parsedInstance = parseGitHubInstance(command.instanceUrl ?? this.ctx.getState().instanceUrl);
    const clientId = resolveGitHubOAuthClientId(command.clientMode, command.clientId);
    const scopePreset = command.scopePreset ?? "repo";

    const controller = new AbortController();
    this.oauthAbortController = controller;
    const sessionId = randomUUID();
    this.oauthSessionId = sessionId;

    let codeResp: Awaited<ReturnType<typeof requestGitHubDeviceCode>>;
    try {
      codeResp = await requestGitHubDeviceCode({
        instanceUrl: parsedInstance.webBaseUrl,
        clientId,
        scopePreset,
        fetcher: this.options.fetcher,
        signal: controller.signal,
      });
    } catch (error) {
      if (this.oauthAbortController === controller) {
        this.oauthAbortController = undefined;
      }
      if (this.stopped || controller.signal.aborted) {
        return this.ctx.getState();
      }
      throw error;
    }

    if (this.stopped || controller.signal.aborted || this.oauthSessionId !== sessionId) {
      if (this.oauthAbortController === controller) {
        this.oauthAbortController = undefined;
      }
      return this.ctx.getState();
    }

    const expiresAtMs = this.now() + codeResp.expiresInSec * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    this.ctx.setLastError(undefined);
    this.updateState((prev) => ({
      ...prev,
      instanceUrl: parsedInstance.webBaseUrl,
      oauth: {
        status: "authorizing",
        sessionId,
        userCode: codeResp.userCode,
        verificationUri: codeResp.verificationUri,
        expiresAt,
        intervalSec: codeResp.intervalSec,
      },
    }));

    const pollTask = runGitHubDeviceOAuthPollLoop({
      sessionId,
      instanceUrl: parsedInstance.webBaseUrl,
      clientId,
      deviceCode: codeResp.deviceCode,
      initialIntervalSec: codeResp.intervalSec,
      expiresAtMs,
      controller,
      now: this.now,
      pollWait: this.pollWait,
      fetcher: this.options.fetcher,
      isStopped: () => this.stopped,
      updateState: (updater) => this.updateState(updater),
      setLastError: (failure) => this.ctx.setLastError(failure),
      onAuthorized: (accessToken, user) =>
        this.enqueueLifecycle(() =>
          applyAuthenticatedToken(this.commandContext(), {
            instanceUrl: parsedInstance.webBaseUrl,
            token: accessToken,
            authMethod: "oauth",
            user,
            isAborted: () => controller.signal.aborted || this.oauthSessionId !== sessionId,
          }),
        ).then(() => undefined),
      onFinally: () => {
        if (this.oauthAbortController === controller) {
          this.oauthAbortController = undefined;
        }
      },
    });
    this.oauthPollPromise = pollTask;
    void pollTask.finally(() => {
      if (this.oauthPollPromise === pollTask) {
        this.oauthPollPromise = undefined;
      }
    });

    return this.ctx.getState();
  }

  private commandContext(): GitHubCommandContext {
    return {
      ctx: this.ctx,
      fetcher: this.options.fetcher,
      syncCli: this.syncCli,
      now: this.now,
      hasLanRoom: () => Boolean(this.lanRoom),
      readToken: () => this.readToken(),
      updateState: (updater) => this.updateState(updater),
      ensureLanListener: (forceReopen) => this.ensureLanListener(forceReopen),
      provisionCliAndSkills: (login) => this.provisionCliAndSkills(login),
      abortOAuth: () => this.abortOAuth(),
      isStopped: () => this.stopped,
      getLifecycleSignal: () => this.lifecycleAbortController?.signal,
      setCliAbortController: (controller) => {
        if (controller) this.cliAbortController?.abort();
        this.cliAbortController = controller;
      },
    };
  }

  async handleCommand(command: GitHubPluginCommand): Promise<GitHubPluginState> {
    switch (command.type) {
      case "save_connection":
        return this.enqueueLifecycle(() => executeSaveConnection(this.commandContext(), command));
      case "begin_oauth":
        return this.enqueueLifecycle(() => this.executeBeginOAuth(command));
      case "cancel_oauth":
        this.abortOAuth();
        await this.oauthPollPromise?.catch(() => {});
        return this.enqueueLifecycle(async () =>
          this.updateState((prev) => ({ ...prev, oauth: undefined })),
        );
      case "clear_credentials":
        return this.enqueueLifecycle(() => executeClearCredentials(this.commandContext()));
      case "regenerate_webhook_secret":
        return this.enqueueLifecycle(async () => executeRegenerateSecret(this.commandContext()));
      case "test_connection":
        return this.enqueueLifecycle(() => executeTestConnection(this.commandContext()));
      case "reinstall_cli":
        return this.enqueueLifecycle(async () => {
          await this.provisionCliAndSkills(this.ctx.getState().user?.login);
          return this.ctx.getState();
        });
      case "refresh_webhook_address":
        return this.enqueueLifecycle(async () => {
          await this.ensureLanListener(false);
          return this.ctx.getState();
        });
      case "save_rule":
        return this.updateState((prev) => ({ ...prev, rules: this.triggerStore.upsertRule(command.rule) }));
      case "toggle_rule":
        return this.updateState((prev) => ({
          ...prev,
          rules: this.triggerStore.toggleRule(command.ruleId, command.enabled),
        }));
      case "delete_rule":
        return this.updateState((prev) => ({ ...prev, rules: this.triggerStore.deleteRule(command.ruleId) }));
      case "clear_trigger_logs":
        return this.updateState((prev) => ({ ...prev, recentTriggers: this.triggerStore.clearLogs() }));
    }
  }
}

export default githubDefinition;

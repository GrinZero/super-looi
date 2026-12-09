import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  Dispose,
  LanRoomSession,
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import {
  type GitLabAuthenticatedUser,
  type GitLabConnectorService,
  type GitLabPluginCommand,
  type GitLabPluginState,
} from "../contracts.js";
import { GITLAB_CONNECTOR_SERVICE_ID, gitlabManifest } from "../manifest.js";
import { GitLabClient } from "./client.js";
import {
  executeClearCredentials,
  executeRegenerateSecret,
  executeSaveConnection,
  executeTestConnection,
  type GitLabCommandContext,
} from "./commands.js";
import { GITLAB_CONNECTOR_SKILL_MARKDOWN, GLAB_VERSION, syncGitLabCli } from "./guest-cli.js";
import {
  buildGitLabTaskTools,
  composeWebhookUrl,
  GITLAB_SECRET_KEYS,
  GITLAB_STORAGE_KEYS,
  readInitialGitLabState,
} from "./state-helpers.js";
import { GitLabTriggerStore } from "./trigger-store.js";
import { handleGitLabWebhookRequest } from "./webhook-handler.js";

export interface GitLabPluginOptions {
  syncCli?: typeof syncGitLabCli;
  fetcher?: typeof fetch;
  now?: () => number;
}

export function gitlabDefinition(
  options: GitLabPluginOptions = {},
): PluginDefinition<GitLabPluginState, GitLabPluginCommand> {
  return {
    manifest: gitlabManifest,
    uninstall: async () => {
      await (options.syncCli ?? syncGitLabCli)("disable");
    },
    initialState: (storage) => readInitialGitLabState(storage),
    create: (context) => new GitLabPlugin(context, options),
  };
}

export class GitLabPlugin implements PluginRuntime<GitLabPluginCommand, GitLabPluginState> {
  private readonly now: () => number;
  private readonly syncCli: typeof syncGitLabCli;
  private readonly triggerStore: GitLabTriggerStore;
  private readonly connectorSkillPath: string;
  private readonly officialSkillPath: string;
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly pendingDispatches = new Set<Promise<void>>();
  private cliAbortController?: AbortController;
  private disposeSkillContribution?: Dispose;
  private lanRoom?: LanRoomSession;
  private stopped = false;
  private activePendingTasks = 0;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: PluginContext<GitLabPluginState>,
    private readonly options: GitLabPluginOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.syncCli = options.syncCli ?? syncGitLabCli;
    this.triggerStore = new GitLabTriggerStore(ctx.storage);

    this.connectorSkillPath = path.join(ctx.paths.dataDir, "skills", "gitlab-connector", "SKILL.md");
    this.officialSkillPath = path.join(ctx.paths.dataDir, "skills", "glab", "SKILL.md");
    this.ensureConnectorSkillFile();

    let hasToken = false;
    try {
      hasToken = Boolean(this.readToken());
    } catch {
      hasToken = false;
    }

    let webhookSecret = this.readWebhookSecret();
    if (!webhookSecret && this.ctx.secrets) {
      webhookSecret = `glwh_${randomBytes(16).toString("hex")}`;
      this.ctx.secrets.set(GITLAB_SECRET_KEYS.webhookSecret, webhookSecret);
    }

    this.updateState((prev) => ({
      ...prev,
      hasToken,
      ...(webhookSecret ? { webhook: { secret: webhookSecret } } : {}),
      installedSkills: this.collectInstalledSkillNames(),
      rules: this.triggerStore.getRules(),
      recentTriggers: this.triggerStore.listLogs(),
    }));

    this.registerServicesAndAi();
    this.ctx.onAppForegroundChange((active) => {
      if (active && !this.stopped) {
        void this.enqueueLifecycle(() => this.ensureLanListener(false)).catch((err) => {
          this.ctx.setLastError(
            extractPluginFailure(err, "gitlab.webhook.rebind", "ERR_GITLAB_LAN_REBIND"),
          );
        });
      }
    }, this.ctx.scope);
  }

  private ensureConnectorSkillFile(): void {
    fs.mkdirSync(path.dirname(this.connectorSkillPath), { recursive: true });
    fs.writeFileSync(this.connectorSkillPath, GITLAB_CONNECTOR_SKILL_MARKDOWN, "utf8");
  }

  private readToken(): string {
    return (this.ctx.secrets?.get(GITLAB_SECRET_KEYS.token) ?? "").trim();
  }

  private readWebhookSecret(): string {
    return (this.ctx.secrets?.get(GITLAB_SECRET_KEYS.webhookSecret) ?? "").trim();
  }

  private collectInstalledSkillNames(): string[] {
    const names = ["gitlab-connector"];
    if (fs.existsSync(this.officialSkillPath)) {
      names.unshift("glab");
    }
    return names;
  }

  private refreshAiSkills(): void {
    if (this.stopped || !this.ctx.scope.active || !this.ctx.ai) return;
    this.disposeSkillContribution?.();
    const skillPaths = [this.connectorSkillPath];
    if (fs.existsSync(this.officialSkillPath)) {
      skillPaths.unshift(this.officialSkillPath);
    }
    this.disposeSkillContribution = this.ctx.ai.useContribution({ skillPaths }, this.ctx.scope);
    this.updateState((prev) => ({
      ...prev,
      installedSkills: this.collectInstalledSkillNames(),
    }));
  }

  private registerServicesAndAi(): void {
    const service: GitLabConnectorService = {
      isConnected: () => {
        const st = this.ctx.getState().connectionState;
        return st === "listening" || st === "connected";
      },
      isCliReady: () => this.ctx.getState().cliStatus === "ready",
      getWebhookUrl: () => this.ctx.getState().activeWebhookUrl,
      listRecentTriggers: (limit) => this.triggerStore.listLogs(limit),
    };
    this.ctx.services.provide(GITLAB_CONNECTOR_SERVICE_ID, service, this.ctx.scope);

    if (this.ctx.ai) {
      this.ctx.ai.useContribution(
        { taskTools: () => buildGitLabTaskTools(this.ctx, this.triggerStore) },
        this.ctx.scope,
      );
      this.refreshAiSkills();
    }
  }

  private updateState(updater: (prev: GitLabPluginState) => GitLabPluginState): GitLabPluginState {
    let next!: GitLabPluginState;
    this.ctx.setState((prev) => {
      next = updater(prev);
      return next;
    });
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

  async start(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.stopped = false;
      this.ensureConnectorSkillFile();
      this.refreshAiSkills();
      await this.ensureLanListener(false);
      await this.syncConnectionAndCli();
    });
  }

  async stop(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void> {
    this.stopped = true;
    this.cliAbortController?.abort(new Error(`Plugin stopped: ${reason}`));
    for (const controller of this.activeAbortControllers) {
      controller.abort(new Error(`Plugin stopped: ${reason}`));
    }
    this.activeAbortControllers.clear();

    await this.enqueueLifecycle(async () => {
      this.disposeSkillContribution?.();
      this.disposeSkillContribution = undefined;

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
          console.error("GitLab CLI disable cleanup failed", err);
        });
        fs.rmSync(path.join(this.ctx.paths.dataDir, "skills"), { recursive: true, force: true });
      }

      this.activePendingTasks = 0;
      this.updateState((prev) => ({
        ...prev,
        connectionState: prev.hasToken ? "stopped" : "unconfigured",
        lanBaseUrl: undefined,
        activeWebhookUrl: composeWebhookUrl(undefined, prev.publicBaseUrl, prev.webhookPath),
        pendingTasks: 0,
        ...(reason !== "app_shutdown"
          ? { cliStatus: "pending", cliVersion: undefined, skillStatus: "pending", installedSkills: [] }
          : {}),
      }));
    });
  }

  private async ensureLanListener(forceReopen: boolean): Promise<void> {
    if (this.stopped || !this.ctx.scope.active) return;
    if (!this.ctx.lan) {
      this.updateState((prev) => ({ ...prev, connectionState: "error" }));
      this.ctx.setLastError({
        stage: "gitlab.webhook.listen",
        code: "ERR_GITLAB_LAN_UNAVAILABLE",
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
          handleGitLabWebhookRequest(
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
    const hasAuthFailure = this.ctx.getLastError()?.stage.startsWith("gitlab.startup.auth") ?? false;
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

  private async syncConnectionAndCli(): Promise<void> {
    if (this.stopped || !this.ctx.scope.active) return;
    const state = this.ctx.getState();
    const token = this.readToken();
    let verifiedUser: GitLabAuthenticatedUser | undefined = state.user;

    if (token) {
      try {
        const client = new GitLabClient({
          instanceUrl: state.instanceUrl,
          token,
          fetcher: this.options.fetcher,
        });
        verifiedUser = await client.getCurrentUser();
        this.ctx.storage.set(GITLAB_STORAGE_KEYS.authenticatedUser, verifiedUser);
        this.ctx.setLastError(undefined);
        this.updateState((prev) => ({
          ...prev,
          hasToken: true,
          user: verifiedUser,
          connectionState: this.lanRoom ? "connected" : prev.connectionState,
        }));
      } catch (error) {
        const failure = extractPluginFailure(error, "gitlab.startup.auth", "ERR_GITLAB_AUTH_FAILED");
        this.ctx.setLastError(failure);
        this.updateState((prev) => ({ ...prev, connectionState: "error" }));
      }
    }

    await this.provisionCliAndSkills(token ? verifiedUser?.username : undefined);
  }

  private async provisionCliAndSkills(username?: string): Promise<void> {
    if (this.stopped || !this.ctx.scope.active) return;
    const state = this.ctx.getState();
    const token = this.readToken();

    this.cliAbortController?.abort();
    const controller = new AbortController();
    this.cliAbortController = controller;
    this.updateState((prev) => ({
      ...prev,
      cliStatus: "installing",
      cliProgress: undefined,
      cliError: undefined,
    }));

    try {
      const account = token
        ? { instanceUrl: state.instanceUrl, token, ...(username ? { username } : {}) }
        : undefined;
      const result = await this.syncCli("enable", account, controller.signal, {
        onProgress: (cliProgress) => {
          if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
          this.updateState((prev) => ({ ...prev, cliStatus: "installing", cliProgress, cliError: undefined }));
        },
      });
      if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;

      let skillStatus: GitLabPluginState["skillStatus"] = "ready";
      if (result.officialSkillMarkdown?.trim()) {
        fs.mkdirSync(path.dirname(this.officialSkillPath), { recursive: true });
        fs.writeFileSync(this.officialSkillPath, result.officialSkillMarkdown, "utf8");
      } else if (!fs.existsSync(this.officialSkillPath)) {
        skillStatus = "error";
      }

      this.refreshAiSkills();
      this.ctx.setLastError(undefined);
      this.updateState((prev) => ({
        ...prev,
        cliStatus: "ready",
        cliVersion: result.version || GLAB_VERSION,
        cliProgress: undefined,
        cliError: undefined,
        skillStatus,
        installedSkills: this.collectInstalledSkillNames(),
      }));
    } catch (error) {
      if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
      const failure = extractPluginFailure(error, "gitlab.cli.install", "ERR_GITLAB_CLI_INSTALL");
      this.ctx.setLastError(failure);
      this.refreshAiSkills();
      this.updateState((prev) => ({
        ...prev,
        cliStatus: "error",
        cliProgress: undefined,
        cliError: failure,
        skillStatus: fs.existsSync(this.officialSkillPath) ? "ready" : "error",
        installedSkills: this.collectInstalledSkillNames(),
      }));
    } finally {
      if (this.cliAbortController === controller) {
        this.cliAbortController = undefined;
      }
    }
  }

  private commandContext(): GitLabCommandContext {
    return {
      ctx: this.ctx,
      fetcher: this.options.fetcher,
      syncCli: this.syncCli,
      now: this.now,
      hasLanRoom: () => Boolean(this.lanRoom),
      readToken: () => this.readToken(),
      updateState: (updater) => this.updateState(updater),
      ensureLanListener: (forceReopen) => this.ensureLanListener(forceReopen),
      provisionCliAndSkills: (username) => this.provisionCliAndSkills(username),
    };
  }

  async handleCommand(command: GitLabPluginCommand): Promise<GitLabPluginState> {
    switch (command.type) {
      case "save_connection":
        return this.enqueueLifecycle(() => executeSaveConnection(this.commandContext(), command));
      case "clear_credentials":
        return this.enqueueLifecycle(() => executeClearCredentials(this.commandContext()));
      case "regenerate_webhook_secret":
        return this.enqueueLifecycle(async () => executeRegenerateSecret(this.commandContext()));
      case "test_connection":
        return this.enqueueLifecycle(() => executeTestConnection(this.commandContext()));
      case "reinstall_cli":
        return this.enqueueLifecycle(async () => {
          await this.provisionCliAndSkills(this.ctx.getState().user?.username);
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

export default gitlabDefinition;

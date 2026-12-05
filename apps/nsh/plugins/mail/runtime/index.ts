import fs from "node:fs";
import path from "node:path";
import type {
  Dispose,
  PluginContext,
  PluginDefinition,
  PluginFailure,
  PluginRuntime,
  PluginStorage,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import { MAIL_READER_SERVICE_ID } from "../contracts.js";
import type { BeginGmailOAuthInput, MailLocator, MailMessageDetail, MailMessageSummary, MailPage, MailPluginCommand, MailPluginState, MailQuery, MailReaderService, MailThreadDetail, MailThreadSummary, SaveImapAccountInput } from "../contracts.js";
import { MAIL_PLUGIN_ID, mailManifest } from "../manifest.js";
import {
  deleteAccountAndRevoke,
  refreshAndVerifyGmailAccount,
  requireStoredAccount,
  runAccountConnectionTest,
  upsertValidatedImapAccount,
} from "./account-actions.js";
import { MailAccountStore, type StoredMailAccount } from "./account-store.js";
import { runExplorerOpenMessage, runExplorerOpenThread, runExplorerSearch } from "./explorer.js";
import { GmailClient } from "./gmail-client.js";
import { resolveDefaultGmailOAuthClient } from "./gmail-oauth.js";
import { MAIL_CONNECTOR_SKILL_MARKDOWN, syncMailCli } from "./guest-cli.js";
import { ImapClient, type HimalayaExecutor } from "./imap-client.js";
import {
  buildOAuthErrorPendingView,
  finalizeGmailOAuthSession,
  resolveValidGmailAccessToken,
  startGmailOAuthSession,
  type ActiveOAuthSession,
} from "./oauth-flow.js";
import { buildMailTools } from "./tools.js";

export interface MailPluginOptions {
  readonly syncCli?: typeof syncMailCli;
  readonly himalayaExecutor?: HimalayaExecutor;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
}

function createInitialMailState(storage: PluginStorage): MailPluginState {
  const store = new MailAccountStore(storage);
  const defaultId = store.getDefaultAccountId();
  return {
    defaultGmailClientConfigured: Boolean(resolveDefaultGmailOAuthClient()),
    accounts: store.toPublicViews(),
    ...(defaultId ? { defaultAccountId: defaultId } : {}),
    oauth: { status: "idle" },
    explorer: { viewMode: "threads", ...(defaultId ? { accountId: defaultId } : {}), loading: false, messages: [], threads: [] },
    cliStatus: "pending",
    installedSkills: [],
  };
}

export function mailDefinition(
  options: MailPluginOptions = {},
): PluginDefinition<MailPluginState, MailPluginCommand> {
  return {
    manifest: mailManifest,
    uninstall: async () => {
      await (options.syncCli ?? syncMailCli)("disable");
    },
    initialState: (storage) => createInitialMailState(storage),
    create: (context) => new MailPlugin(context, options),
  };
}

export class MailPlugin implements PluginRuntime<MailPluginCommand, MailPluginState> {
  private readonly now: () => number;
  private readonly fetcher: typeof fetch;
  private readonly syncCli: typeof syncMailCli;
  private readonly store: MailAccountStore;
  private readonly skillPath: string;
  private readonly refreshInFlight = new Map<string, Promise<string>>();
  private disposeSkillContribution?: Dispose;
  private pendingOAuth?: ActiveOAuthSession;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private cliSyncAbort?: AbortController;
  private stopped = false;

  readonly auth = {
    begin: async () => {
      const state = await this.enqueue(() =>
        this.beginGmailOAuth({ clientMode: resolveDefaultGmailOAuthClient() ? "default" : "custom" }),
      );
      return { sessionId: state.oauth.sessionId ?? "" };
    },
    cancel: async () => {
      await this.enqueue(() => this.cancelGmailOAuth());
    },
    logout: async () => {
      await this.enqueue(async () => {
        const target = this.store.findAccount();
        if (target) await this.removeAccount(target.id);
      });
    },
    refresh: async () => {
      await this.enqueue(async () => {
        const target = this.store.findAccount();
        if (target && target.provider === "gmail_oauth") await this.refreshGmailAccount(target.id);
      });
    },
  };

  constructor(
    private readonly ctx: PluginContext<MailPluginState>,
    private readonly options: MailPluginOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.fetcher = options.fetcher ?? fetch;
    this.syncCli = options.syncCli ?? syncMailCli;
    this.store = new MailAccountStore(ctx.storage, ctx.secrets);

    const skillDir = path.join(ctx.paths.dataDir, "skills", "mail-connector");
    fs.mkdirSync(skillDir, { recursive: true });
    this.skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(this.skillPath, MAIL_CONNECTOR_SKILL_MARKDOWN, "utf8");

    this.refreshStateSnapshot();
    const reader = this.readerService();
    this.ctx.services.provide(MAIL_READER_SERVICE_ID, reader, this.ctx.scope);
    if (this.ctx.ai) {
      const tools = buildMailTools(reader);
      this.disposeSkillContribution = this.ctx.ai.useContribution(
        { voiceTools: tools.voiceTools, taskTools: () => tools.taskTools, skillPaths: [this.skillPath] },
        this.ctx.scope,
      );
    }
  }

  private readerService(): MailReaderService {
    return {
      listAccounts: () => this.store.toPublicSummaries(),
      getAccount: (accountId) => {
        const stored = this.store.findAccount(accountId);
        return stored ? this.store.toPublicSummaries().find((a) => a.id === stored.id) : undefined;
      },
      searchMessages: (query) => this.searchMessages(query),
      searchThreads: (query) => this.searchThreads(query),
      getMessage: (messageId, opts) => this.getMessage(messageId, opts),
      getThread: (threadId, opts) => this.getThread(threadId, opts),
      getOriginalLocator: (target) => this.getOriginalLocator(target),
    };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(task);
    this.lifecycleQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private syncPluginAuthSnapshot(): void {
    if (this.pendingOAuth) {
      this.ctx.setAuth({
        state: "authorizing",
        sessionId: this.pendingOAuth.sessionId,
        url: this.pendingOAuth.authUrl,
        ...(this.pendingOAuth.label ? { accountLabel: this.pendingOAuth.label } : {}),
      });
      return;
    }
    const defaultAcc = this.store.findAccount();
    if (!defaultAcc) this.ctx.setAuth({ state: "signed_out" });
    else if (defaultAcc.authState === "reauth_required") {
      this.ctx.setAuth({ state: "reauth_required", accountLabel: defaultAcc.email });
    } else if (defaultAcc.authState === "error") {
      this.ctx.setAuth({ state: "unavailable", accountLabel: defaultAcc.email });
    } else {
      this.ctx.setAuth({ state: "signed_in", accountLabel: defaultAcc.email });
    }
  }

  private refreshStateSnapshot(patch?: Partial<MailPluginState>): MailPluginState {
    const accounts = this.store.toPublicViews();
    const defaultAccountId = this.store.getDefaultAccountId();
    let next!: MailPluginState;
    this.ctx.setState((prev) => {
      next = {
        ...prev,
        defaultGmailClientConfigured: Boolean(resolveDefaultGmailOAuthClient()),
        accounts,
        defaultAccountId,
        ...patch,
      };
      return next;
    });
    this.syncPluginAuthSnapshot();
    return next;
  }

  private recordAccountError(accountId: string, failure: PluginFailure, reauth = false): void {
    this.store.updateAccountStatus(accountId, {
      authState: reauth ? "reauth_required" : "error",
      lastError: failure,
    });
    this.ctx.setLastError(failure);
    this.refreshStateSnapshot();
  }

  private async syncGuestCli(): Promise<void> {
    if (this.stopped || !this.ctx.scope.active) return;
    if (String(process.platform) !== "nsh") {
      this.refreshStateSnapshot({ cliStatus: "pending", cliProgress: undefined, installedSkills: ["mail-connector"] });
      return;
    }
    this.cliSyncAbort?.abort();
    const controller = new AbortController();
    this.cliSyncAbort = controller;
    this.refreshStateSnapshot({ cliStatus: "installing", cliProgress: undefined, cliError: undefined });
    try {
      const defClient = resolveDefaultGmailOAuthClient();
      const accounts = this.store.toHimalayaAccounts(() => defClient?.clientSecret);
      const res = await this.syncCli("enable", { accounts }, {
        signal: controller.signal,
        onProgress: (cliProgress) => {
          if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
          this.refreshStateSnapshot({ cliStatus: "installing", cliProgress, cliError: undefined });
        },
      });
      if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
      this.ctx.setLastError(undefined);
      this.refreshStateSnapshot({
        cliStatus: "ready",
        cliVersion: res.version,
        cliProgress: undefined,
        cliError: undefined,
        installedSkills: ["mail-connector", "himalaya"],
      });
    } catch (error) {
      if (this.stopped || !this.ctx.scope.active || controller.signal.aborted) return;
      const failure = extractPluginFailure(error, "mail.cli.sync");
      this.ctx.setLastError(failure);
      this.refreshStateSnapshot({ cliStatus: "error", cliProgress: undefined, cliError: failure });
    } finally {
      if (this.cliSyncAbort === controller) {
        this.cliSyncAbort = undefined;
      }
    }
  }

  async start(): Promise<void> {
    await this.enqueue(async () => {
      this.stopped = false;
      fs.mkdirSync(path.dirname(this.skillPath), { recursive: true });
      fs.writeFileSync(this.skillPath, MAIL_CONNECTOR_SKILL_MARKDOWN, "utf8");
      await this.syncGuestCli();
    });
  }

  async stop(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void> {
    this.stopped = true;
    this.cliSyncAbort?.abort();
    await this.enqueue(async () => {
      await this.closePendingOAuthSession();
      this.disposeSkillContribution?.();
      this.disposeSkillContribution = undefined;
      if (reason !== "app_shutdown") {
        await this.syncCli("disable").catch(() => {});
        fs.rmSync(path.join(this.ctx.paths.dataDir, "skills"), { recursive: true, force: true });
        this.refreshStateSnapshot({ cliStatus: "pending", cliVersion: undefined, installedSkills: [] });
      }
    });
  }

  private async closePendingOAuthSession(): Promise<void> {
    const active = this.pendingOAuth;
    this.pendingOAuth = undefined;
    if (active?.lanRoom) await active.lanRoom.close().catch(() => {});
  }

  private ensureGmailAccessToken(accountId: string, forceRefresh = false): Promise<string> {
    return resolveValidGmailAccessToken({
      accountId,
      forceRefresh,
      store: this.store,
      refreshInFlight: this.refreshInFlight,
      fetcher: this.fetcher,
      now: this.now,
      onUpdated: () => {
        this.refreshStateSnapshot();
        void this.enqueue(() => this.syncGuestCli()).catch(() => {});
      },
      onError: (id, failure, reauth) => this.recordAccountError(id, failure, reauth),
    });
  }

  private createGmailClient(acc: StoredMailAccount): GmailClient {
    return new GmailClient({
      accountId: acc.id,
      email: acc.email,
      apiBaseUrl: acc.gmail?.customApiBaseUrl,
      fetcher: this.fetcher,
      getAccessToken: (forceRefresh) => this.ensureGmailAccessToken(acc.id, forceRefresh),
      onReauthRequired: (failure) => this.recordAccountError(acc.id, failure, true),
    });
  }

  private createImapClient(acc: StoredMailAccount): ImapClient {
    return new ImapClient({
      accountId: acc.id,
      accountSlug: acc.slug,
      email: acc.email,
      webmailUrlTemplate: acc.imap?.webmailUrlTemplate,
      executor: this.options.himalayaExecutor,
      telemetry: this.ctx.telemetry,
    });
  }

  async searchMessages(query?: MailQuery): Promise<MailPage<MailMessageSummary>> {
    const acc = requireStoredAccount(this.store, query?.accountId);
    return acc.provider === "gmail_oauth"
      ? this.createGmailClient(acc).searchMessages(query)
      : this.createImapClient(acc).searchMessages(query);
  }

  async searchThreads(query?: MailQuery): Promise<MailPage<MailThreadSummary>> {
    const acc = requireStoredAccount(this.store, query?.accountId);
    return acc.provider === "gmail_oauth"
      ? this.createGmailClient(acc).searchThreads(query)
      : this.createImapClient(acc).searchThreads(query);
  }

  async getMessage(
    messageId: string,
    options?: { readonly accountId?: string; readonly mailbox?: string },
  ): Promise<MailMessageDetail> {
    const acc = requireStoredAccount(this.store, options?.accountId);
    return acc.provider === "gmail_oauth"
      ? this.createGmailClient(acc).getMessage(messageId, options?.mailbox)
      : this.createImapClient(acc).getMessage(messageId, options?.mailbox);
  }

  async getThread(
    threadId: string,
    options?: { readonly accountId?: string; readonly mailbox?: string },
  ): Promise<MailThreadDetail> {
    const acc = requireStoredAccount(this.store, options?.accountId);
    return acc.provider === "gmail_oauth"
      ? this.createGmailClient(acc).getThread(threadId, options?.mailbox)
      : this.createImapClient(acc).getThread(threadId, options?.mailbox);
  }

  async getOriginalLocator(target: {
    readonly messageId?: string;
    readonly threadId?: string;
    readonly accountId?: string;
    readonly mailbox?: string;
  }): Promise<MailLocator> {
    if (target.messageId) return (await this.getMessage(target.messageId, target)).locator;
    if (target.threadId) return (await this.getThread(target.threadId, target)).locator;
    throw new PluginKernelError({
      stage: "mail.locator",
      code: "ERR_MAIL_LOCATOR_TARGET_REQUIRED",
      pluginId: MAIL_PLUGIN_ID,
      reason: "Provide messageId or threadId to resolve original email locator",
    });
  }

  private async beginGmailOAuth(input: BeginGmailOAuthInput): Promise<MailPluginState> {
    await this.closePendingOAuthSession();
    const { session, pendingView } = await startGmailOAuthSession({
      ctx: this.ctx,
      store: this.store,
      input,
      nowMs: this.now(),
      onLoopbackCallback: (callbackUrl) =>
        this.enqueue(async () => {
          const st = await this.completeGmailOAuth(callbackUrl);
          return { email: st.accounts.find((a) => a.id === st.defaultAccountId)?.email };
        }),
    });
    this.pendingOAuth = session;
    return this.refreshStateSnapshot({ oauth: pendingView });
  }

  private async completeGmailOAuth(callbackInput: string): Promise<MailPluginState> {
    const session = this.pendingOAuth;
    if (!session) {
      throw new PluginKernelError({
        stage: "mail.gmail.oauth.callback",
        code: "ERR_GMAIL_OAUTH_NO_SESSION",
        pluginId: MAIL_PLUGIN_ID,
        reason: "No active Gmail OAuth login session; start Google OAuth login first",
      });
    }
    try {
      const { accountId, email } = await finalizeGmailOAuthSession({
        session,
        callbackInput,
        store: this.store,
        fetcher: this.fetcher,
        nowMs: this.now(),
      });
      await this.closePendingOAuthSession();
      this.ctx.setLastError(undefined);
      await this.syncGuestCli();
      return this.refreshStateSnapshot({
        oauth: { status: "idle" },
        lastTestResult: { ok: true, accountId, at: new Date(this.now()).toISOString(), message: `Connected ${email}` },
      });
    } catch (error) {
      const failure = extractPluginFailure(error, "mail.gmail.oauth.callback");
      if (failure.code === "ERR_GMAIL_OAUTH_EXPIRED") await this.closePendingOAuthSession();
      this.ctx.setLastError(failure);
      this.refreshStateSnapshot({
        oauth:
          failure.code === "ERR_GMAIL_OAUTH_EXPIRED"
            ? { status: "error", error: failure }
            : buildOAuthErrorPendingView(session, failure),
      });
      throw error;
    }
  }

  private async cancelGmailOAuth(): Promise<MailPluginState> {
    await this.closePendingOAuthSession();
    return this.refreshStateSnapshot({ oauth: { status: "idle" } });
  }

  private async refreshGmailAccount(accountId: string): Promise<MailPluginState> {
    const acc = requireStoredAccount(this.store, accountId);
    const nowIso = new Date(this.now()).toISOString();
    const email = await refreshAndVerifyGmailAccount({
      account: acc,
      store: this.store,
      ensureToken: (id, force) => this.ensureGmailAccessToken(id, force),
      createGmailClient: (a) => this.createGmailClient(a),
      nowIso,
    });
    return this.refreshStateSnapshot({
      lastTestResult: { ok: true, accountId: acc.id, at: nowIso, message: `Refreshed token for ${email}` },
    });
  }

  private async saveImapAccount(input: SaveImapAccountInput): Promise<MailPluginState> {
    const { accountId } = upsertValidatedImapAccount({ store: this.store, input });
    await this.syncGuestCli();
    if (String(process.platform) === "nsh" || this.options.himalayaExecutor) {
      await this.testAccount(accountId);
    }
    return this.refreshStateSnapshot();
  }

  private async testAccount(accountId: string): Promise<MailPluginState> {
    const acc = requireStoredAccount(this.store, accountId);
    const nowIso = new Date(this.now()).toISOString();
    const res = await runAccountConnectionTest({
      account: acc,
      store: this.store,
      createGmailClient: (a) => this.createGmailClient(a),
      createImapClient: (a) => this.createImapClient(a),
      nowIso,
      onError: (id, failure, reauth) => this.recordAccountError(id, failure, reauth),
    });
    if (res.ok) this.ctx.setLastError(undefined);
    return this.refreshStateSnapshot({
      lastTestResult: { ok: res.ok, accountId: acc.id, at: nowIso, message: res.message },
    });
  }

  private async removeAccount(accountId: string): Promise<MailPluginState> {
    const removed = await deleteAccountAndRevoke({ store: this.store, accountId, fetcher: this.fetcher });
    if (removed) await this.syncGuestCli();
    return this.refreshStateSnapshot();
  }

  async handleCommand(command: MailPluginCommand): Promise<MailPluginState> {
    return this.enqueue(async () => {
      switch (command.type) {
        case "begin_gmail_oauth": return this.beginGmailOAuth(command);
        case "complete_gmail_oauth": return this.completeGmailOAuth(command.callbackInput);
        case "cancel_gmail_oauth": return this.cancelGmailOAuth();
        case "refresh_gmail_auth": return this.refreshGmailAccount(command.accountId);
        case "save_imap_account": return this.saveImapAccount(command);
        case "test_account": return this.testAccount(command.accountId);
        case "set_default_account":
          this.store.setDefaultAccount(command.accountId);
          await this.syncGuestCli();
          return this.refreshStateSnapshot();
        case "remove_account": return this.removeAccount(command.accountId);
        case "reinstall_cli":
          await this.syncGuestCli();
          return this.refreshStateSnapshot();
        case "close_explorer_detail":
          return this.refreshStateSnapshot({
            explorer: {
              ...this.ctx.getState().explorer,
              selectedMessage: undefined,
              selectedThread: undefined,
            },
          });
        case "clear_explorer":
          return this.refreshStateSnapshot({
            explorer: { viewMode: this.ctx.getState().explorer.viewMode, accountId: this.ctx.getState().explorer.accountId, loading: false, messages: [], threads: [] },
          });
        case "search_mail":
          return runExplorerSearch({ reader: this.readerService(), getState: () => this.ctx.getState(), patchState: (patch) => this.refreshStateSnapshot(patch), defaultAccountId: this.store.getDefaultAccountId(), viewMode: command.viewMode, query: command.query });
        case "open_message":
          return runExplorerOpenMessage({ reader: this.readerService(), getState: () => this.ctx.getState(), patchState: (patch) => this.refreshStateSnapshot(patch), messageId: command.messageId, accountId: command.accountId, mailbox: command.mailbox });
        case "open_thread":
          return runExplorerOpenThread({ reader: this.readerService(), getState: () => this.ctx.getState(), patchState: (patch) => this.refreshStateSnapshot(patch), threadId: command.threadId, accountId: command.accountId, mailbox: command.mailbox });
      }
    });
  }
}

export default mailDefinition;

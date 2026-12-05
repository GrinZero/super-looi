import { randomBytes } from "node:crypto";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import type {
  GitHubAuthenticatedUser,
  GitHubAuthMethod,
  GitHubPluginCommand,
  GitHubPluginState,
} from "../contracts.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";
import { GitHubClient, parseGitHubInstance } from "./client.js";
import { GH_VERSION, type syncGitHubCli } from "./guest-cli.js";
import {
  composeWebhookUrl,
  GITHUB_SECRET_KEYS,
  GITHUB_STORAGE_KEYS,
  sanitizePublicBaseUrl,
  validateWebhookPort,
} from "./state-helpers.js";

export interface GitHubCommandContext {
  ctx: PluginContext<GitHubPluginState>;
  fetcher?: typeof fetch;
  syncCli: typeof syncGitHubCli;
  now: () => number;
  hasLanRoom: () => boolean;
  readToken: () => string;
  updateState: (updater: (prev: GitHubPluginState) => GitHubPluginState) => GitHubPluginState;
  ensureLanListener: (forceReopen: boolean) => Promise<void>;
  provisionCliAndSkills: (login?: string) => Promise<void>;
  abortOAuth: () => void;
  isStopped?: () => boolean;
  getLifecycleSignal?: () => AbortSignal | undefined;
  setCliAbortController?: (controller: AbortController | undefined) => void;
}

export async function executeProvisionCli(
  deps: GitHubCommandContext,
  login?: string,
): Promise<void> {
  if (deps.isStopped?.() || !deps.ctx.scope.active) return;
  const state = deps.ctx.getState();
  const token = deps.readToken();
  const controller = new AbortController();
  deps.setCliAbortController?.(controller);

  deps.updateState((prev) => ({
    ...prev,
    cliStatus: "installing",
    cliProgress: undefined,
    cliError: undefined,
  }));

  try {
    const account = token
      ? { instanceUrl: state.instanceUrl, token, ...(login ? { login } : {}) }
      : undefined;
    const result = await deps.syncCli("enable", account, controller.signal, {
      onProgress: (cliProgress) => {
        if (deps.isStopped?.() || !deps.ctx.scope.active || controller.signal.aborted) return;
        deps.updateState((prev) => ({ ...prev, cliStatus: "installing", cliProgress, cliError: undefined }));
      },
    });
    if (deps.isStopped?.() || !deps.ctx.scope.active || controller.signal.aborted) return;

    const existingErr = deps.ctx.getLastError();
    if (!existingErr || existingErr.stage.startsWith("github.cli.")) {
      deps.ctx.setLastError(undefined);
    }
    deps.updateState((prev) => ({
      ...prev,
      cliStatus: "ready",
      cliVersion: result.version || GH_VERSION,
      cliProgress: undefined,
      cliError: undefined,
      installedSkills: ["github-connector"],
    }));
  } catch (error) {
    if (deps.isStopped?.() || !deps.ctx.scope.active || controller.signal.aborted) return;
    const failure = extractPluginFailure(error, "github.cli.install", "ERR_GITHUB_CLI_INSTALL");
    deps.ctx.setLastError(failure);
    deps.updateState((prev) => ({
      ...prev,
      cliStatus: "error",
      cliProgress: undefined,
      cliError: failure,
      installedSkills: ["github-connector"],
    }));
  } finally {
    deps.setCliAbortController?.(undefined);
  }
}

export async function executeSyncStartupConnection(
  deps: GitHubCommandContext,
): Promise<void> {
  if (deps.isStopped?.() || !deps.ctx.scope.active) return;
  const state = deps.ctx.getState();
  const token = deps.readToken();
  let verifiedUser: GitHubAuthenticatedUser | undefined = state.user;

  if (token) {
    try {
      const client = new GitHubClient({
        instanceUrl: state.instanceUrl,
        token,
        fetcher: deps.fetcher,
      });
      verifiedUser = await client.getCurrentUser(deps.getLifecycleSignal?.());
      if (deps.isStopped?.() || !deps.ctx.scope.active) return;
      deps.ctx.storage.set(GITHUB_STORAGE_KEYS.authenticatedUser, verifiedUser);
      deps.ctx.setLastError(undefined);
      deps.updateState((prev) => ({
        ...prev,
        hasToken: true,
        user: verifiedUser,
        connectionState: deps.hasLanRoom() ? "connected" : prev.connectionState,
      }));
    } catch (error) {
      if (deps.isStopped?.() || !deps.ctx.scope.active) return;
      const failure = extractPluginFailure(error, "github.startup.auth", "ERR_GITHUB_AUTH_FAILED");
      deps.ctx.setLastError(failure);
      deps.updateState((prev) => ({ ...prev, connectionState: "error" }));
    }
  }

  await executeProvisionCli(deps, token ? verifiedUser?.login : undefined);
}

export async function applyAuthenticatedToken(
  deps: GitHubCommandContext,
  input: {
    instanceUrl: string;
    token: string;
    authMethod: GitHubAuthMethod;
    user: GitHubAuthenticatedUser;
    preferredPort?: number;
    publicBaseUrl?: string;
    ignoreSelfActor?: boolean;
    isAborted?: () => boolean;
  },
): Promise<GitHubPluginState> {
  if (deps.isStopped?.() || !deps.ctx.scope.active || input.isAborted?.()) {
    return deps.ctx.getState();
  }
  if (!deps.ctx.secrets) {
    throw new PluginKernelError({
      stage: "github.command.save_credentials",
      code: "ERR_GITHUB_SECRETS_UNAVAILABLE",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "Host credential vault capability (storage.secrets) is unavailable",
    });
  }

  const prevState = deps.ctx.getState();
  const parsedInstance = parseGitHubInstance(input.instanceUrl);
  const port = validateWebhookPort(input.preferredPort, prevState.preferredPort);
  const publicBaseUrl =
    input.publicBaseUrl !== undefined ? sanitizePublicBaseUrl(input.publicBaseUrl) : prevState.publicBaseUrl;
  const ignoreSelfActor = input.ignoreSelfActor ?? prevState.ignoreSelfActor;
  const portChanged = port !== prevState.preferredPort;

  deps.ctx.secrets.set(GITHUB_SECRET_KEYS.token, input.token);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.instanceUrl, parsedInstance.webBaseUrl);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.authMethod, input.authMethod);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.authenticatedUser, input.user);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.preferredPort, port);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.ignoreSelfActor, ignoreSelfActor);
  if (publicBaseUrl) {
    deps.ctx.storage.set(GITHUB_STORAGE_KEYS.publicBaseUrl, publicBaseUrl);
  } else {
    deps.ctx.storage.delete(GITHUB_STORAGE_KEYS.publicBaseUrl);
  }

  deps.ctx.setLastError(undefined);
  deps.updateState((prev) => ({
    ...prev,
    instanceUrl: parsedInstance.webBaseUrl,
    hasToken: true,
    authMethod: input.authMethod,
    user: input.user,
    oauth: undefined,
    preferredPort: port,
    publicBaseUrl,
    ignoreSelfActor,
    activeWebhookUrl: composeWebhookUrl(prev.lanBaseUrl, publicBaseUrl, prev.webhookPath),
    connectionState: deps.hasLanRoom() ? "connected" : prev.connectionState,
  }));

  await deps.ensureLanListener(portChanged);
  if (deps.isStopped?.() || !deps.ctx.scope.active || input.isAborted?.()) {
    return deps.ctx.getState();
  }
  await deps.provisionCliAndSkills(input.user.login);
  return deps.ctx.getState();
}

export async function executeSaveConnection(
  deps: GitHubCommandContext,
  command: Extract<GitHubPluginCommand, { type: "save_connection" }>,
): Promise<GitHubPluginState> {
  deps.abortOAuth();
  const parsedInstance = parseGitHubInstance(command.instanceUrl);
  const publicBaseUrl = sanitizePublicBaseUrl(command.publicBaseUrl);
  const prevState = deps.ctx.getState();
  const port = validateWebhookPort(command.preferredPort, prevState.preferredPort);

  const providedToken = command.token?.trim() ?? "";
  const effectiveToken = providedToken || deps.readToken();
  if (effectiveToken && !deps.ctx.secrets) {
    throw new PluginKernelError({
      stage: "github.command.save_connection",
      code: "ERR_GITHUB_SECRETS_UNAVAILABLE",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "Host credential vault capability (storage.secrets) is unavailable",
    });
  }

  if (effectiveToken) {
    const client = new GitHubClient({
      instanceUrl: parsedInstance.webBaseUrl,
      token: effectiveToken,
      fetcher: deps.fetcher,
    });
    const verifiedUser = await client.getCurrentUser(deps.getLifecycleSignal?.());
    if (deps.isStopped?.() || !deps.ctx.scope.active) return deps.ctx.getState();
    const authMethod: GitHubAuthMethod = providedToken ? "pat" : (prevState.authMethod ?? "pat");
    return applyAuthenticatedToken(deps, {
      instanceUrl: parsedInstance.webBaseUrl,
      token: effectiveToken,
      authMethod,
      user: verifiedUser,
      preferredPort: port,
      publicBaseUrl,
      ignoreSelfActor: command.ignoreSelfActor,
    });
  }

  const portChanged = port !== prevState.preferredPort;
  const ignoreSelfActor = command.ignoreSelfActor ?? prevState.ignoreSelfActor;
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.instanceUrl, parsedInstance.webBaseUrl);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.preferredPort, port);
  deps.ctx.storage.set(GITHUB_STORAGE_KEYS.ignoreSelfActor, ignoreSelfActor);
  deps.ctx.storage.delete(GITHUB_STORAGE_KEYS.authenticatedUser);
  deps.ctx.storage.delete(GITHUB_STORAGE_KEYS.authMethod);
  if (publicBaseUrl) {
    deps.ctx.storage.set(GITHUB_STORAGE_KEYS.publicBaseUrl, publicBaseUrl);
  } else {
    deps.ctx.storage.delete(GITHUB_STORAGE_KEYS.publicBaseUrl);
  }

  deps.ctx.setLastError(undefined);
  deps.updateState((prev) => ({
    ...prev,
    instanceUrl: parsedInstance.webBaseUrl,
    hasToken: false,
    authMethod: undefined,
    user: undefined,
    oauth: undefined,
    preferredPort: port,
    publicBaseUrl,
    ignoreSelfActor,
    activeWebhookUrl: composeWebhookUrl(prev.lanBaseUrl, publicBaseUrl, prev.webhookPath),
    connectionState: deps.hasLanRoom() ? "listening" : "unconfigured",
  }));

  await deps.ensureLanListener(portChanged);
  await deps.provisionCliAndSkills(undefined);
  return deps.ctx.getState();
}

export async function executeClearCredentials(
  deps: GitHubCommandContext,
): Promise<GitHubPluginState> {
  deps.abortOAuth();
  deps.ctx.secrets?.delete(GITHUB_SECRET_KEYS.token);
  deps.ctx.storage.delete(GITHUB_STORAGE_KEYS.authenticatedUser);
  deps.ctx.storage.delete(GITHUB_STORAGE_KEYS.authMethod);
  deps.updateState((prev) => ({
    ...prev,
    hasToken: false,
    authMethod: undefined,
    user: undefined,
    oauth: undefined,
    lastTestResult: undefined,
    connectionState: deps.hasLanRoom() ? "listening" : "unconfigured",
  }));

  try {
    await deps.syncCli("clear");
    deps.ctx.setLastError(undefined);
  } catch (error) {
    const failure = extractPluginFailure(error, "github.cli.clear", "ERR_GITHUB_CLI_CLEAR");
    deps.ctx.setLastError(failure);
    throw error;
  }
  return deps.ctx.getState();
}

export function executeRegenerateSecret(deps: GitHubCommandContext): GitHubPluginState {
  if (!deps.ctx.secrets) {
    throw new PluginKernelError({
      stage: "github.command.regenerate_webhook_secret",
      code: "ERR_GITHUB_SECRETS_UNAVAILABLE",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "Host credential vault capability (storage.secrets) is unavailable",
    });
  }
  const nextSecret = `ghwh_${randomBytes(16).toString("hex")}`;
  deps.ctx.secrets.set(GITHUB_SECRET_KEYS.webhookSecret, nextSecret);
  return deps.updateState((prev) => ({
    ...prev,
    webhook: { secret: nextSecret },
  }));
}

export async function executeTestConnection(
  deps: GitHubCommandContext,
): Promise<GitHubPluginState> {
  const at = new Date(deps.now()).toISOString();
  try {
    const token = deps.readToken();
    const state = deps.ctx.getState();
    if (!token) {
      throw new PluginKernelError({
        stage: "github.command.test_connection",
        code: "ERR_GITHUB_UNCONFIGURED",
        pluginId: GITHUB_PLUGIN_ID,
        reason: "Sign in with GitHub OAuth or save a Personal Access Token first",
      });
    }
    const user = await new GitHubClient({
      instanceUrl: state.instanceUrl,
      token,
      fetcher: deps.fetcher,
    }).getCurrentUser();
    deps.ctx.storage.set(GITHUB_STORAGE_KEYS.authenticatedUser, user);
    deps.ctx.setLastError(undefined);
    return deps.updateState((prev) => ({
      ...prev,
      user,
      connectionState: deps.hasLanRoom() ? "connected" : prev.connectionState,
      lastTestResult: { ok: true, at, message: `Connected as @${user.login} (${user.name})` },
    }));
  } catch (error) {
    const failure = extractPluginFailure(error, "github.command.test_connection", "ERR_GITHUB_TEST_FAILED");
    deps.ctx.setLastError(failure);
    deps.updateState((prev) => ({
      ...prev,
      lastTestResult: {
        ok: false,
        at,
        message: `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`,
      },
    }));
    throw error;
  }
}

import { randomBytes } from "node:crypto";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import {
  type GitLabAuthenticatedUser,
  type GitLabPluginCommand,
  type GitLabPluginState,
} from "../contracts.js";
import { GITLAB_PLUGIN_ID } from "../manifest.js";
import { GitLabClient } from "./client.js";
import { parseGitLabInstance, syncGitLabCli } from "./guest-cli.js";
import {
  composeWebhookUrl,
  GITLAB_SECRET_KEYS,
  GITLAB_STORAGE_KEYS,
  sanitizePublicBaseUrl,
  validateWebhookPort,
} from "./state-helpers.js";

export interface GitLabCommandContext {
  ctx: PluginContext<GitLabPluginState>;
  fetcher?: typeof fetch;
  syncCli: typeof syncGitLabCli;
  now: () => number;
  hasLanRoom: () => boolean;
  readToken: () => string;
  updateState: (updater: (prev: GitLabPluginState) => GitLabPluginState) => GitLabPluginState;
  ensureLanListener: (forceReopen: boolean) => Promise<void>;
  provisionCliAndSkills: (username?: string) => Promise<void>;
}

export async function executeSaveConnection(
  deps: GitLabCommandContext,
  command: Extract<GitLabPluginCommand, { type: "save_connection" }>,
): Promise<GitLabPluginState> {
  const parsedInstance = parseGitLabInstance(command.instanceUrl);
  const publicBaseUrl = sanitizePublicBaseUrl(command.publicBaseUrl);
  const prevState = deps.ctx.getState();
  const port = validateWebhookPort(command.preferredPort, prevState.preferredPort);

  const providedToken = command.token?.trim() ?? "";
  const effectiveToken = providedToken || deps.readToken();
  if (effectiveToken && !deps.ctx.secrets) {
    throw new PluginKernelError({
      stage: "gitlab.command.save_connection",
      code: "ERR_GITLAB_SECRETS_UNAVAILABLE",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "Host credential vault capability (storage.secrets) is unavailable",
    });
  }

  let verifiedUser: GitLabAuthenticatedUser | undefined;
  if (effectiveToken) {
    const client = new GitLabClient({
      instanceUrl: parsedInstance.baseUrl,
      token: effectiveToken,
      fetcher: deps.fetcher,
    });
    verifiedUser = await client.getCurrentUser();
  }

  const portChanged = port !== prevState.preferredPort;
  const ignoreSelfActor = command.ignoreSelfActor ?? prevState.ignoreSelfActor;

  if (effectiveToken && deps.ctx.secrets) {
    deps.ctx.secrets.set(GITLAB_SECRET_KEYS.token, effectiveToken);
  }
  deps.ctx.storage.set(GITLAB_STORAGE_KEYS.instanceUrl, parsedInstance.baseUrl);
  deps.ctx.storage.set(GITLAB_STORAGE_KEYS.preferredPort, port);
  deps.ctx.storage.set(GITLAB_STORAGE_KEYS.ignoreSelfActor, ignoreSelfActor);
  if (verifiedUser) {
    deps.ctx.storage.set(GITLAB_STORAGE_KEYS.authenticatedUser, verifiedUser);
  } else {
    deps.ctx.storage.delete(GITLAB_STORAGE_KEYS.authenticatedUser);
  }
  if (publicBaseUrl) {
    deps.ctx.storage.set(GITLAB_STORAGE_KEYS.publicBaseUrl, publicBaseUrl);
  } else {
    deps.ctx.storage.delete(GITLAB_STORAGE_KEYS.publicBaseUrl);
  }

  deps.ctx.setLastError(undefined);
  deps.updateState((prev) => ({
    ...prev,
    instanceUrl: parsedInstance.baseUrl,
    hasToken: Boolean(effectiveToken),
    user: verifiedUser,
    preferredPort: port,
    publicBaseUrl,
    ignoreSelfActor,
    activeWebhookUrl: composeWebhookUrl(prev.lanBaseUrl, publicBaseUrl, prev.webhookPath),
    connectionState: effectiveToken
      ? deps.hasLanRoom()
        ? "connected"
        : prev.connectionState
      : deps.hasLanRoom()
        ? "listening"
        : "unconfigured",
  }));

  await deps.ensureLanListener(portChanged);
  await deps.provisionCliAndSkills(verifiedUser?.username);
  return deps.ctx.getState();
}

export async function executeClearCredentials(
  deps: GitLabCommandContext,
): Promise<GitLabPluginState> {
  // Always clear stored credentials first so a broken guest shell cannot trap user secrets in Vault.
  deps.ctx.secrets?.delete(GITLAB_SECRET_KEYS.token);
  deps.ctx.storage.delete(GITLAB_STORAGE_KEYS.authenticatedUser);
  deps.updateState((prev) => ({
    ...prev,
    hasToken: false,
    user: undefined,
    lastTestResult: undefined,
    connectionState: deps.hasLanRoom() ? "listening" : "unconfigured",
  }));

  try {
    await deps.syncCli("clear");
    deps.ctx.setLastError(undefined);
  } catch (error) {
    const failure = extractPluginFailure(error, "gitlab.cli.clear", "ERR_GITLAB_CLI_CLEAR");
    deps.ctx.setLastError(failure);
    throw error;
  }
  return deps.ctx.getState();
}

export function executeRegenerateSecret(deps: GitLabCommandContext): GitLabPluginState {
  if (!deps.ctx.secrets) {
    throw new PluginKernelError({
      stage: "gitlab.command.regenerate_webhook_secret",
      code: "ERR_GITLAB_SECRETS_UNAVAILABLE",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "Host credential vault capability (storage.secrets) is unavailable",
    });
  }
  const nextSecret = `glwh_${randomBytes(16).toString("hex")}`;
  deps.ctx.secrets.set(GITLAB_SECRET_KEYS.webhookSecret, nextSecret);
  return deps.updateState((prev) => ({
    ...prev,
    webhook: { secret: nextSecret },
  }));
}

export async function executeTestConnection(
  deps: GitLabCommandContext,
): Promise<GitLabPluginState> {
  const at = new Date(deps.now()).toISOString();
  try {
    const token = deps.readToken();
    const state = deps.ctx.getState();
    if (!token) {
      throw new PluginKernelError({
        stage: "gitlab.command.test_connection",
        code: "ERR_GITLAB_UNCONFIGURED",
        pluginId: GITLAB_PLUGIN_ID,
        reason: "Please save your GitLab Personal Access Token first",
      });
    }
    const user = await new GitLabClient({
      instanceUrl: state.instanceUrl,
      token,
      fetcher: deps.fetcher,
    }).getCurrentUser();
    deps.ctx.storage.set(GITLAB_STORAGE_KEYS.authenticatedUser, user);
    deps.ctx.setLastError(undefined);
    return deps.updateState((prev) => ({
      ...prev,
      user,
      connectionState: deps.hasLanRoom() ? "connected" : prev.connectionState,
      lastTestResult: { ok: true, at, message: `Connected as @${user.username} (${user.name})` },
    }));
  } catch (error) {
    const failure = extractPluginFailure(error, "gitlab.command.test_connection", "ERR_GITLAB_TEST_FAILED");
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

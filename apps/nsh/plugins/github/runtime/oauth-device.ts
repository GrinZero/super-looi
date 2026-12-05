import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type {
  GitHubAuthenticatedUser,
  GitHubOAuthClientMode,
  GitHubOAuthScopePreset,
  GitHubPluginState,
} from "../contracts.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";
import { GitHubClient, parseGitHubInstance } from "./client.js";

export const GITHUB_OAUTH_SCOPES: Readonly<Record<GitHubOAuthScopePreset, string>> = {
  readonly: "read:user read:org",
  repo: "repo read:org read:user workflow",
};

export interface GitHubDeviceCodeResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresInSec: number;
  readonly intervalSec: number;
}

export type GitHubDeviceTokenPollResult =
  | { readonly kind: "pending" }
  | { readonly kind: "slow_down"; readonly intervalSec?: number }
  | { readonly kind: "authorized"; readonly accessToken: string; readonly scope?: string }
  | { readonly kind: "expired"; readonly reason: string }
  | { readonly kind: "denied"; readonly reason: string };

export function resolveDefaultGitHubOAuthClientId(): string | undefined {
  const clientId = (process.env.LOOI_GITHUB_OAUTH_CLIENT_ID ?? "").trim();
  return clientId || undefined;
}

export function resolveGitHubOAuthClientId(
  mode: GitHubOAuthClientMode,
  customClientId?: string,
): string {
  if (mode === "default") {
    const builtIn = resolveDefaultGitHubOAuthClientId();
    if (!builtIn) {
      throw new PluginKernelError({
        stage: "github.oauth.config",
        code: "ERR_GITHUB_DEFAULT_CLIENT_UNAVAILABLE",
        pluginId: GITHUB_PLUGIN_ID,
        reason: "Built-in GitHub OAuth Client ID is not configured in this build; switch to Custom Client ID",
      });
    }
    return builtIn;
  }
  const trimmed = customClientId?.trim() ?? "";
  if (!trimmed) {
    throw new PluginKernelError({
      stage: "github.oauth.config",
      code: "ERR_GITHUB_CLIENT_ID_REQUIRED",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "Enter your GitHub OAuth App Client ID",
    });
  }
  return trimmed;
}

async function postFormJson(
  stage: string,
  url: string,
  params: Record<string, string>,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Super-LOOI",
      },
      body: new URLSearchParams(params).toString(),
      ...(signal ? { signal } : {}),
    });
    const bodyText = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (error) {
      throw new PluginKernelError({
        stage,
        code: response.ok ? "ERR_GITHUB_OAUTH_BAD_JSON" : response.status,
        pluginId: GITHUB_PLUGIN_ID,
        reason: bodyText.trim() || (error instanceof Error ? error.message : "Invalid JSON response from GitHub OAuth"),
        cause: error,
      });
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GITHUB_OAUTH_BAD_JSON",
        pluginId: GITHUB_PLUGIN_ID,
        reason: "GitHub OAuth returned a non-object response",
      });
    }
    const record = parsed as Record<string, unknown>;
    if (!response.ok) {
      const reason =
        (typeof record.error_description === "string" && record.error_description.trim()) ||
        (typeof record.error === "string" && record.error.trim()) ||
        `GitHub OAuth returned HTTP ${response.status}`;
      throw new PluginKernelError({
        stage,
        code: response.status,
        pluginId: GITHUB_PLUGIN_ID,
        reason,
      });
    }
    return record;
  } catch (error) {
    if (error instanceof PluginKernelError) throw error;
    if (signal?.aborted) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GITHUB_OAUTH_ABORTED",
        pluginId: GITHUB_PLUGIN_ID,
        reason: "GitHub OAuth request aborted",
        cause: error,
      });
    }
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_OAUTH_NETWORK",
      pluginId: GITHUB_PLUGIN_ID,
      reason: error instanceof Error ? error.message : String(error),
      cause: error,
    });
  }
}

export async function requestGitHubDeviceCode(input: {
  instanceUrl: string;
  clientId: string;
  scopePreset: GitHubOAuthScopePreset;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<GitHubDeviceCodeResponse> {
  const stage = "github.oauth.device_code";
  const { webBaseUrl } = parseGitHubInstance(input.instanceUrl);
  const data = await postFormJson(
    stage,
    `${webBaseUrl}/login/device/code`,
    {
      client_id: input.clientId,
      scope: GITHUB_OAUTH_SCOPES[input.scopePreset],
    },
    input.fetcher ?? fetch,
    input.signal,
  );

  const deviceCode = typeof data.device_code === "string" ? data.device_code.trim() : "";
  const userCode = typeof data.user_code === "string" ? data.user_code.trim() : "";
  const verificationUri =
    (typeof data.verification_uri === "string" && data.verification_uri.trim()) ||
    `${webBaseUrl}/login/device`;
  const expiresInSec =
    typeof data.expires_in === "number" && data.expires_in > 0 ? Math.floor(data.expires_in) : 900;
  const intervalSec =
    typeof data.interval === "number" && data.interval > 0 ? Math.floor(data.interval) : 5;

  if (!deviceCode || !userCode) {
    const errorMsg =
      (typeof data.error_description === "string" && data.error_description.trim()) ||
      (typeof data.error === "string" && data.error.trim()) ||
      "GitHub did not return device_code or user_code";
    throw new PluginKernelError({
      stage,
      code: typeof data.error === "string" ? data.error : "ERR_GITHUB_DEVICE_CODE",
      pluginId: GITHUB_PLUGIN_ID,
      reason: errorMsg,
    });
  }

  return { deviceCode, userCode, verificationUri, expiresInSec, intervalSec };
}

export async function pollGitHubDeviceToken(input: {
  instanceUrl: string;
  clientId: string;
  deviceCode: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<GitHubDeviceTokenPollResult> {
  const stage = "github.oauth.poll";
  const { webBaseUrl } = parseGitHubInstance(input.instanceUrl);
  const data = await postFormJson(
    stage,
    `${webBaseUrl}/login/oauth/access_token`,
    {
      client_id: input.clientId,
      device_code: input.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
    input.fetcher ?? fetch,
    input.signal,
  );

  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (accessToken) {
    return {
      kind: "authorized",
      accessToken,
      ...(typeof data.scope === "string" && data.scope.trim() ? { scope: data.scope.trim() } : {}),
    };
  }

  const errCode = typeof data.error === "string" ? data.error.trim() : "";
  const errDesc =
    (typeof data.error_description === "string" && data.error_description.trim()) || errCode;

  if (errCode === "authorization_pending") {
    return { kind: "pending" };
  }
  if (errCode === "slow_down") {
    const intervalSec =
      typeof data.interval === "number" && data.interval > 0 ? Math.floor(data.interval) : undefined;
    return { kind: "slow_down", intervalSec };
  }
  if (errCode === "expired_token") {
    return { kind: "expired", reason: errDesc || "Device authorization code expired" };
  }
  if (errCode === "access_denied") {
    return { kind: "denied", reason: errDesc || "Authorization was denied on GitHub" };
  }

  throw new PluginKernelError({
    stage,
    code: errCode || "ERR_GITHUB_OAUTH_POLL",
    pluginId: GITHUB_PLUGIN_ID,
    reason: errDesc || "GitHub OAuth token polling failed",
  });
}

export function defaultPollWait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runGitHubDeviceOAuthPollLoop(input: {
  sessionId: string;
  instanceUrl: string;
  clientId: string;
  deviceCode: string;
  initialIntervalSec: number;
  expiresAtMs: number;
  controller: AbortController;
  now: () => number;
  pollWait: (ms: number, signal: AbortSignal) => Promise<void>;
  fetcher?: typeof fetch;
  isStopped: () => boolean;
  updateState: (updater: (prev: GitHubPluginState) => GitHubPluginState) => GitHubPluginState;
  setLastError: (failure: ReturnType<typeof extractPluginFailure>) => void;
  onAuthorized: (accessToken: string, user: GitHubAuthenticatedUser) => Promise<void>;
  onFinally: () => void;
}): Promise<void> {
  let intervalSec = input.initialIntervalSec;
  try {
    while (!input.isStopped() && !input.controller.signal.aborted) {
      if (input.now() >= input.expiresAtMs) {
        input.updateState((prev) =>
          prev.oauth?.sessionId === input.sessionId
            ? { ...prev, oauth: { ...prev.oauth, status: "expired" } }
            : prev,
        );
        return;
      }

      await input.pollWait(intervalSec * 1000, input.controller.signal);
      if (input.isStopped() || input.controller.signal.aborted) return;

      const outcome = await pollGitHubDeviceToken({
        instanceUrl: input.instanceUrl,
        clientId: input.clientId,
        deviceCode: input.deviceCode,
        fetcher: input.fetcher,
        signal: input.controller.signal,
      });

      if (outcome.kind === "pending") {
        continue;
      }
      if (outcome.kind === "slow_down") {
        intervalSec = outcome.intervalSec ?? intervalSec + 5;
        input.updateState((prev) =>
          prev.oauth?.sessionId === input.sessionId
            ? { ...prev, oauth: { ...prev.oauth, intervalSec } }
            : prev,
        );
        continue;
      }
      if (outcome.kind === "expired" || outcome.kind === "denied") {
        const failure = {
          stage: "github.oauth.poll",
          code: outcome.kind === "expired" ? "ERR_GITHUB_OAUTH_EXPIRED" : "ERR_GITHUB_OAUTH_DENIED",
          reason: outcome.reason,
        };
        input.updateState((prev) =>
          prev.oauth?.sessionId === input.sessionId
            ? { ...prev, oauth: { ...prev.oauth, status: outcome.kind, error: failure } }
            : prev,
        );
        return;
      }

      const user = await new GitHubClient({
        instanceUrl: input.instanceUrl,
        token: outcome.accessToken,
        fetcher: input.fetcher,
      }).getCurrentUser(input.controller.signal);

      if (input.isStopped() || input.controller.signal.aborted) return;
      await input.onAuthorized(outcome.accessToken, user);
      return;
    }
  } catch (error) {
    if (input.isStopped() || input.controller.signal.aborted) return;
    const failure = extractPluginFailure(error, "github.oauth.poll", "ERR_GITHUB_OAUTH_FAILED");
    input.setLastError(failure);
    input.updateState((prev) =>
      prev.oauth?.sessionId === input.sessionId
        ? { ...prev, oauth: { ...prev.oauth, status: "error", error: failure } }
        : prev,
    );
  } finally {
    input.onFinally();
  }
}

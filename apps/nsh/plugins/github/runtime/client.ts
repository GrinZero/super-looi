import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { GitHubAuthenticatedUser } from "../contracts.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";

export interface ParsedGitHubInstance {
  webBaseUrl: string;
  apiBaseUrl: string;
  host: string;
}

export function parseGitHubInstance(rawUrl: string): ParsedGitHubInstance {
  const stage = "github.instance.parse";
  const candidate = rawUrl.trim() || "https://github.com";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ? candidate : `https://${candidate}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_INVALID_URL",
      pluginId: GITHUB_PLUGIN_ID,
      reason: `Invalid GitHub instance URL: "${rawUrl}"`,
    });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_UNSUPPORTED_PROTOCOL",
      pluginId: GITHUB_PLUGIN_ID,
      reason: `GitHub URL must use https:// or http:// (got "${parsed.protocol}")`,
    });
  }
  if (!parsed.hostname) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_MISSING_HOST",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "GitHub instance URL must include a hostname",
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PluginKernelError({
      stage,
      code: "ERR_GITHUB_UNSUPPORTED_URL_PARTS",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "GitHub instance URL must not contain credentials, query strings, or hash fragments",
    });
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (hostLower === "github.com" || hostLower === "api.github.com") {
    return {
      webBaseUrl: "https://github.com",
      apiBaseUrl: "https://api.github.com",
      host: "github.com",
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const webBaseUrl = `${parsed.origin}${cleanPath}`;
  return {
    webBaseUrl,
    apiBaseUrl: `${webBaseUrl}/api/v3`,
    host: parsed.host,
  };
}

export interface GitHubClientOptions {
  instanceUrl: string;
  token: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export class GitHubClient {
  readonly webBaseUrl: string;
  readonly apiBaseUrl: string;
  readonly host: string;
  private readonly token: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: GitHubClientOptions) {
    const parsed = parseGitHubInstance(options.instanceUrl);
    this.webBaseUrl = parsed.webBaseUrl;
    this.apiBaseUrl = parsed.apiBaseUrl;
    this.host = parsed.host;
    this.token = options.token.trim();
    this.fetcher = options.fetcher ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getCurrentUser(signal?: AbortSignal): Promise<GitHubAuthenticatedUser> {
    const stage = "github.api.user";
    if (!this.token) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GITHUB_UNCONFIGURED",
        pluginId: GITHUB_PLUGIN_ID,
        reason: "GitHub access token is empty",
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`GitHub API request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);
    const onParentAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new PluginKernelError({
          stage,
          code: "ERR_GITHUB_ABORTED",
          pluginId: GITHUB_PLUGIN_ID,
          reason: "GitHub API request aborted",
        });
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    try {
      const response = await this.fetcher(`${this.apiBaseUrl}/user`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Super-LOOI",
        },
        signal: controller.signal,
      });

      const bodyText = await response.text();
      if (!response.ok) {
        let message = bodyText.trim();
        try {
          const parsed = JSON.parse(bodyText) as { message?: unknown; error_description?: unknown; error?: unknown };
          const detail =
            typeof parsed.message === "string"
              ? parsed.message
              : typeof parsed.error_description === "string"
                ? parsed.error_description
                : typeof parsed.error === "string"
                  ? parsed.error
                  : undefined;
          if (detail?.trim()) message = detail.trim();
        } catch {
          // Keep plain text failure details as-is.
        }
        throw new PluginKernelError({
          stage,
          code: response.status,
          pluginId: GITHUB_PLUGIN_ID,
          reason: message || `GitHub API returned HTTP ${response.status}`,
        });
      }

      let data: { id?: unknown; login?: unknown; name?: unknown };
      try {
        data = JSON.parse(bodyText) as { id?: unknown; login?: unknown; name?: unknown };
      } catch (error) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GITHUB_BAD_JSON",
          pluginId: GITHUB_PLUGIN_ID,
          reason: error instanceof Error ? error.message : "Failed to parse GitHub user JSON response",
          cause: error,
        });
      }

      if (typeof data.id !== "number" || typeof data.login !== "string" || !data.login.trim()) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GITHUB_INVALID_USER",
          pluginId: GITHUB_PLUGIN_ID,
          reason: "GitHub /user response missing valid id or login",
        });
      }

      const login = data.login.trim();
      return {
        id: data.id,
        login,
        name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : login,
      };
    } catch (error) {
      if (error instanceof PluginKernelError) throw error;
      if (controller.signal.aborted && !signal?.aborted) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GITHUB_TIMEOUT",
          pluginId: GITHUB_PLUGIN_ID,
          reason: `GitHub API request timed out after ${this.timeoutMs}ms`,
          cause: error,
        });
      }
      throw new PluginKernelError({
        stage,
        code: controller.signal.aborted ? "ERR_GITHUB_ABORTED" : "ERR_GITHUB_NETWORK",
        pluginId: GITHUB_PLUGIN_ID,
        reason: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

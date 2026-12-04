import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { GitLabAuthenticatedUser } from "../contracts.js";
import { GITLAB_PLUGIN_ID } from "../manifest.js";
import { parseGitLabInstance } from "./guest-cli.js";

export interface GitLabClientOptions {
  instanceUrl: string;
  token: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export class GitLabClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: GitLabClientOptions) {
    this.baseUrl = parseGitLabInstance(options.instanceUrl).baseUrl;
    this.token = options.token.trim();
    this.fetcher = options.fetcher ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getCurrentUser(signal?: AbortSignal): Promise<GitLabAuthenticatedUser> {
    const stage = "gitlab.api.user";
    if (!this.token) {
      throw new PluginKernelError({
        stage,
        code: "ERR_GITLAB_UNCONFIGURED",
        pluginId: GITLAB_PLUGIN_ID,
        reason: "GitLab Personal Access Token is empty",
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`GitLab API request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);
    const onParentAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new PluginKernelError({
          stage,
          code: "ERR_GITLAB_ABORTED",
          pluginId: GITLAB_PLUGIN_ID,
          reason: "GitLab API request aborted",
        });
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    try {
      const response = await this.fetcher(`${this.baseUrl}/api/v4/user`, {
        method: "GET",
        headers: {
          "PRIVATE-TOKEN": this.token,
          Accept: "application/json",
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
          pluginId: GITLAB_PLUGIN_ID,
          reason: message || `GitLab API returned HTTP ${response.status}`,
        });
      }

      let data: { id?: unknown; username?: unknown; name?: unknown };
      try {
        data = JSON.parse(bodyText) as { id?: unknown; username?: unknown; name?: unknown };
      } catch (error) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GITLAB_BAD_JSON",
          pluginId: GITLAB_PLUGIN_ID,
          reason: error instanceof Error ? error.message : "Failed to parse GitLab user JSON response",
          cause: error,
        });
      }

      if (typeof data.id !== "number" || typeof data.username !== "string" || !data.username.trim()) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GITLAB_INVALID_USER",
          pluginId: GITLAB_PLUGIN_ID,
          reason: "GitLab /api/v4/user response missing valid id or username",
        });
      }

      return {
        id: data.id,
        username: data.username.trim(),
        name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : data.username.trim(),
      };
    } catch (error) {
      if (error instanceof PluginKernelError) throw error;
      if (controller.signal.aborted && !signal?.aborted) {
        throw new PluginKernelError({
          stage,
          code: "ERR_GITLAB_TIMEOUT",
          pluginId: GITLAB_PLUGIN_ID,
          reason: `GitLab API request timed out after ${this.timeoutMs}ms`,
          cause: error,
        });
      }
      throw new PluginKernelError({
        stage,
        code: controller.signal.aborted ? "ERR_GITLAB_ABORTED" : "ERR_GITLAB_NETWORK",
        pluginId: GITLAB_PLUGIN_ID,
        reason: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { compile, int, obj, opt } from "@earendil-works/pi-schema";
import type { LanHttpResponse, PluginContext, PluginStorage } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import type { PluginVoiceTool } from "../../../runtime/plugins/shared-types.js";
import {
  DEFAULT_GITHUB_INSTANCE_URL,
  DEFAULT_GITHUB_WEBHOOK_PATH,
  DEFAULT_GITHUB_WEBHOOK_PORT,
  type GitHubAuthenticatedUser,
  type GitHubAuthMethod,
  type GitHubPluginState,
} from "../contracts.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";
import { resolveDefaultGitHubOAuthClientId } from "./oauth-device.js";
import { GitHubTriggerStore } from "./trigger-store.js";

const recentTriggersSchema = obj({
  limit: opt(int({ minimum: 1, maximum: 40, description: "Number of recent GitHub trigger logs to return" })),
});
const recentTriggersValidator = compile(recentTriggersSchema, { coerce: true });

export function buildGitHubVoiceTools(
  ctx: PluginContext<GitHubPluginState>,
  triggerStore: GitHubTriggerStore,
): readonly PluginVoiceTool[] {
  return [
    {
      name: "github_recent_triggers",
      description: "Query recent inbound GitHub webhook triggers, outcomes, and errors.",
      parametersJsonSchema: recentTriggersSchema,
      execute: async (params) => {
        const parsed = recentTriggersValidator.parse(params ?? {});
        if (!parsed.ok) {
          const detail = parsed.errors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ");
          throw new PluginKernelError({
            stage: "github.voice_tool.recent_triggers",
            code: "ERR_GITHUB_INVALID_ARGUMENT",
            pluginId: GITHUB_PLUGIN_ID,
            reason: `Invalid arguments: ${detail}`,
          });
        }
        const st = ctx.getState();
        return {
          webhookUrl: st.activeWebhookUrl,
          cliStatus: st.cliStatus,
          installedSkills: st.installedSkills,
          items: triggerStore.listLogs(parsed.value.limit ?? 15),
        };
      },
    },
  ];
}

export function formatGitHubContextSlice(
  state: GitHubPluginState,
  skillPath: string,
): string {
  const authText = state.hasToken
    ? state.user?.login
      ? `signed in as @${state.user.login} (${state.authMethod ?? "token"}) on ${state.instanceUrl}`
      : `token configured on ${state.instanceUrl} (connectionState=${state.connectionState})`
    : `NOT signed in on ${state.instanceUrl} (if private repo access or gh auth is needed, tell the user to open Plugins -> GitHub Connector to sign in via OAuth or PAT)`;

  const cliText =
    state.cliStatus === "ready"
      ? `/usr/local/bin/gh (v${state.cliVersion ?? "installed"}) is ready; run read-only gh commands via bash with --repo <owner/repo>`
      : state.cliStatus === "installing"
        ? `/usr/local/bin/gh is currently installing`
        : state.cliStatus === "error"
          ? `/usr/local/bin/gh install failed (${state.cliError?.reason ?? "unknown error"})`
          : `/usr/local/bin/gh is pending installation`;

  return [
    `[GitHub Connector Plugin] enabled (${authText}).`,
    `CLI: ${cliText}.`,
    `Tools & skill: github_pr_status, github_connector_status, and ${skillPath}.`,
  ].join("\n");
}

export function buildGitHubTaskTools(
  ctx: PluginContext<GitHubPluginState>,
  triggerStore: GitHubTriggerStore,
): readonly AgentTool<any>[] {
  return [
    {
      name: "github_connector_status",
      label: "GitHub Connector Status",
      description:
        "Inspect the installed GitHub Connector plugin's real-time login state, /usr/local/bin/gh CLI readiness, webhook URL, and recent webhook triggers.",
      parameters: recentTriggersSchema,
      executionMode: "sequential",
      execute: async (_callId, params) => {
        const parsed = recentTriggersValidator.parse(params ?? {});
        if (!parsed.ok) {
          const detail = parsed.errors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ");
          const failure = {
            stage: "github.task_tool.connector_status",
            code: "ERR_GITHUB_INVALID_ARGUMENT",
            reason: `Invalid arguments: ${detail}`,
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ failure }) }],
            details: { failure },
            isError: true,
          };
        }
        const st = ctx.getState();
        const lastError = ctx.getLastError();
        const details = {
          enabled: true,
          instanceUrl: st.instanceUrl,
          signedIn: st.hasToken,
          ...(st.authMethod ? { authMethod: st.authMethod } : {}),
          ...(st.user ? { user: st.user } : {}),
          connectionState: st.connectionState,
          cliPath: "/usr/local/bin/gh",
          cliStatus: st.cliStatus,
          ...(st.cliVersion ? { cliVersion: st.cliVersion } : {}),
          ...(st.cliError ? { cliError: st.cliError } : {}),
          webhookUrl: st.activeWebhookUrl,
          installedSkills: st.installedSkills,
          recentTriggers: triggerStore.listLogs(parsed.value.limit ?? 5),
          ...(lastError ? { lastError } : {}),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(details) }],
          details,
        };
      },
    },
  ];
}

export const GITHUB_STORAGE_KEYS = {
  instanceUrl: "instanceUrl",
  preferredPort: "preferredPort",
  publicBaseUrl: "publicBaseUrl",
  ignoreSelfActor: "ignoreSelfActor",
  authenticatedUser: "authenticatedUser",
  authMethod: "authMethod",
} as const;

export const GITHUB_SECRET_KEYS = {
  token: "token",
  webhookSecret: "webhookSecret",
} as const;

export function jsonHttpResponse(status: number, body: unknown): LanHttpResponse {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
    body: JSON.stringify(body),
  };
}

export function normalizeWebhookPath(rawPath: string | undefined): string {
  const trimmed = (rawPath ?? DEFAULT_GITHUB_WEBHOOK_PATH).trim() || DEFAULT_GITHUB_WEBHOOK_PATH;
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : withSlash;
}

export function composeWebhookUrl(
  lanBaseUrl: string | undefined,
  publicBaseUrl: string | undefined,
  webhookPath: string,
): string | undefined {
  const base = (publicBaseUrl?.trim() || lanBaseUrl?.trim() || "").replace(/\/+$/, "");
  if (!base) return undefined;
  return `${base}${normalizeWebhookPath(webhookPath)}`;
}

export function validateWebhookPort(rawPort: number | undefined, fallbackPort: number): number {
  if (rawPort === undefined) return fallbackPort;
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new PluginKernelError({
      stage: "github.config.webhook_port",
      code: "ERR_GITHUB_INVALID_PORT",
      pluginId: GITHUB_PLUGIN_ID,
      reason: `Webhook port must be an integer between 1 and 65535 (got ${String(rawPort)})`,
    });
  }
  return rawPort;
}

export function sanitizePublicBaseUrl(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginKernelError({
      stage: "github.config.public_base_url",
      code: "ERR_GITHUB_INVALID_PUBLIC_URL",
      pluginId: GITHUB_PLUGIN_ID,
      reason: `Invalid public base URL: "${trimmed}"`,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PluginKernelError({
      stage: "github.config.public_base_url",
      code: "ERR_GITHUB_INVALID_PUBLIC_URL",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "Public webhook base URL must start with http:// or https://",
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PluginKernelError({
      stage: "github.config.public_base_url",
      code: "ERR_GITHUB_UNSUPPORTED_URL_PARTS",
      pluginId: GITHUB_PLUGIN_ID,
      reason: "Public webhook base URL must not contain credentials, query strings, or hash fragments",
    });
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function readStoredPort(storage: PluginStorage): number {
  const raw = storage.get<unknown>(GITHUB_STORAGE_KEYS.preferredPort);
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  return DEFAULT_GITHUB_WEBHOOK_PORT;
}

export function readStoredUser(storage: PluginStorage): GitHubAuthenticatedUser | undefined {
  const raw = storage.get<unknown>(GITHUB_STORAGE_KEYS.authenticatedUser);
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Partial<GitHubAuthenticatedUser>;
  if (typeof candidate.id !== "number" || typeof candidate.login !== "string" || !candidate.login) {
    return undefined;
  }
  return {
    id: candidate.id,
    login: candidate.login,
    name: typeof candidate.name === "string" && candidate.name ? candidate.name : candidate.login,
  };
}

export function readInitialGitHubState(storage: PluginStorage): GitHubPluginState {
  const rawInstance = storage.get<string>(GITHUB_STORAGE_KEYS.instanceUrl) ?? DEFAULT_GITHUB_INSTANCE_URL;
  const publicBaseUrl = storage.get<string>(GITHUB_STORAGE_KEYS.publicBaseUrl)?.trim() || undefined;
  const ignoreSelfRaw = storage.get<unknown>(GITHUB_STORAGE_KEYS.ignoreSelfActor);
  const storedMethod = storage.get<unknown>(GITHUB_STORAGE_KEYS.authMethod);
  const authMethod: GitHubAuthMethod | undefined =
    storedMethod === "pat" || storedMethod === "oauth" ? storedMethod : undefined;
  const store = new GitHubTriggerStore(storage);
  const user = readStoredUser(storage);
  return {
    instanceUrl: rawInstance,
    hasToken: false,
    ...(authMethod ? { authMethod } : {}),
    defaultOAuthClientConfigured: Boolean(resolveDefaultGitHubOAuthClientId()),
    ...(user ? { user } : {}),
    connectionState: "unconfigured",
    preferredPort: readStoredPort(storage),
    webhookPath: DEFAULT_GITHUB_WEBHOOK_PATH,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ignoreSelfActor: typeof ignoreSelfRaw === "boolean" ? ignoreSelfRaw : true,
    cliStatus: "pending",
    installedSkills: ["github-connector"],
    pendingTasks: 0,
    rules: store.getRules(),
    recentTriggers: store.listLogs(),
  };
}

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { compile, int, obj, opt } from "@earendil-works/pi-schema";
import type { LanHttpResponse, PluginContext, PluginStorage } from "../../../runtime/plugins/contracts.js";
import { PluginKernelError } from "../../../runtime/plugins/errors.js";
import {
  DEFAULT_GITLAB_INSTANCE_URL,
  DEFAULT_GITLAB_WEBHOOK_PATH,
  DEFAULT_GITLAB_WEBHOOK_PORT,
  type GitLabAuthenticatedUser,
  type GitLabPluginState,
} from "../contracts.js";
import { GITLAB_PLUGIN_ID } from "../manifest.js";
import { GitLabTriggerStore } from "./trigger-store.js";

const recentTriggersSchema = obj({
  limit: opt(int({ minimum: 1, maximum: 40, description: "Number of recent GitLab trigger logs to return" })),
});
const recentTriggersValidator = compile(recentTriggersSchema, { coerce: true });

export function buildGitLabTaskTools(
  ctx: PluginContext<GitLabPluginState>,
  triggerStore: GitLabTriggerStore,
): readonly AgentTool<any>[] {
  return [
    {
      name: "gitlab_recent_triggers",
      label: "GitLab Recent Triggers",
      description: "Query recent inbound GitLab webhook triggers, outcomes, and errors.",
      parameters: recentTriggersSchema,
      execute: async (_callId, params) => {
        const parsed = recentTriggersValidator.parse(params ?? {});
        if (!parsed.ok) {
          const detail = parsed.errors.map((e) => `${e.path || "<root>"}: ${e.message}`).join("; ");
          const failure = {
            stage: "gitlab.task_tool.recent_triggers",
            code: "ERR_GITLAB_INVALID_ARGUMENT",
            pluginId: GITLAB_PLUGIN_ID,
            reason: `Invalid arguments: ${detail}`,
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ failure }) }],
            details: { failure },
            isError: true,
          };
        }
        const st = ctx.getState();
        const payload = {
          webhookUrl: st.activeWebhookUrl,
          cliStatus: st.cliStatus,
          installedSkills: st.installedSkills,
          items: triggerStore.listLogs(parsed.value.limit ?? 15),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
          details: payload,
        };
      },
    },
  ];
}

export const GITLAB_STORAGE_KEYS = {
  instanceUrl: "instanceUrl",
  preferredPort: "preferredPort",
  publicBaseUrl: "publicBaseUrl",
  ignoreSelfActor: "ignoreSelfActor",
  authenticatedUser: "authenticatedUser",
} as const;

export const GITLAB_SECRET_KEYS = {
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
  const trimmed = (rawPath ?? DEFAULT_GITLAB_WEBHOOK_PATH).trim() || DEFAULT_GITLAB_WEBHOOK_PATH;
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
      stage: "gitlab.config.webhook_port",
      code: "ERR_GITLAB_INVALID_PORT",
      pluginId: GITLAB_PLUGIN_ID,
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
      stage: "gitlab.config.public_base_url",
      code: "ERR_GITLAB_INVALID_PUBLIC_URL",
      pluginId: GITLAB_PLUGIN_ID,
      reason: `Invalid public base URL: "${trimmed}"`,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PluginKernelError({
      stage: "gitlab.config.public_base_url",
      code: "ERR_GITLAB_INVALID_PUBLIC_URL",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "Public webhook base URL must start with http:// or https://",
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PluginKernelError({
      stage: "gitlab.config.public_base_url",
      code: "ERR_GITLAB_UNSUPPORTED_URL_PARTS",
      pluginId: GITLAB_PLUGIN_ID,
      reason: "Public webhook base URL must not contain credentials, query strings, or hash fragments",
    });
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function readStoredPort(storage: PluginStorage): number {
  const raw = storage.get<unknown>(GITLAB_STORAGE_KEYS.preferredPort);
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  return DEFAULT_GITLAB_WEBHOOK_PORT;
}

export function readStoredUser(storage: PluginStorage): GitLabAuthenticatedUser | undefined {
  const raw = storage.get<unknown>(GITLAB_STORAGE_KEYS.authenticatedUser);
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Partial<GitLabAuthenticatedUser>;
  if (typeof candidate.id !== "number" || typeof candidate.username !== "string" || !candidate.username) {
    return undefined;
  }
  return {
    id: candidate.id,
    username: candidate.username,
    name: typeof candidate.name === "string" && candidate.name ? candidate.name : candidate.username,
  };
}

export function readInitialGitLabState(storage: PluginStorage): GitLabPluginState {
  const rawInstance = storage.get<string>(GITLAB_STORAGE_KEYS.instanceUrl) ?? DEFAULT_GITLAB_INSTANCE_URL;
  const publicBaseUrl = storage.get<string>(GITLAB_STORAGE_KEYS.publicBaseUrl)?.trim() || undefined;
  const ignoreSelfRaw = storage.get<unknown>(GITLAB_STORAGE_KEYS.ignoreSelfActor);
  const store = new GitLabTriggerStore(storage);
  const user = readStoredUser(storage);
  return {
    instanceUrl: rawInstance,
    hasToken: false,
    ...(user ? { user } : {}),
    connectionState: "unconfigured",
    preferredPort: readStoredPort(storage),
    webhookPath: DEFAULT_GITLAB_WEBHOOK_PATH,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ignoreSelfActor: typeof ignoreSelfRaw === "boolean" ? ignoreSelfRaw : true,
    cliStatus: "pending",
    skillStatus: "pending",
    installedSkills: ["gitlab-connector"],
    pendingTasks: 0,
    rules: store.getRules(),
    recentTriggers: store.listLogs(),
  };
}

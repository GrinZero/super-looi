import type { CliDownloadProgress, PluginFailure } from "../../runtime/plugins/shared-types.js";

export const DEFAULT_GITHUB_INSTANCE_URL = "https://github.com";
export const DEFAULT_GITHUB_WEBHOOK_PORT = 18766;
export const DEFAULT_GITHUB_WEBHOOK_PATH = "/webhook/github";
export const DEFAULT_GITHUB_COMMAND_PREFIXES = ["/looi", "/review"] as const;

export type GitHubAuthMethod = "pat" | "oauth";
export type GitHubOAuthClientMode = "default" | "custom";
export type GitHubOAuthScopePreset = "repo" | "readonly";

export type GitHubConnectionState =
  | "unconfigured"
  | "listening"
  | "connected"
  | "stopped"
  | "error";

export type GitHubCliStatus = "pending" | "installing" | "ready" | "error";

export type GitHubEventKind =
  | "pull_request"
  | "issue"
  | "comment"
  | "push"
  | "workflow_run";

export type GitHubTriggerOutcome =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "filtered_out"
  | "deduplicated"
  | "ignored_self"
  | "rejected_auth";

export interface GitHubAuthenticatedUser {
  id: number;
  login: string;
  name: string;
}

export interface GitHubOAuthPendingView {
  status: "authorizing" | "expired" | "denied" | "error";
  sessionId: string;
  userCode?: string;
  verificationUri?: string;
  expiresAt?: string;
  intervalSec?: number;
  error?: PluginFailure;
}

export interface GitHubTriggerRule {
  id: string;
  name: string;
  enabled: boolean;
  /** Wildcard pattern matched against owner/repo (e.g. `*`, `org/*`, `org/repo`). */
  repositoryPattern: string;
  events: GitHubEventKind[];
  /** Optional PR / Issue / Workflow action filter (e.g. `opened`, `reopened`). */
  actions?: string[];
  /** Optional workflow_run conclusion filter (e.g. `failure`, `timed_out`). */
  workflowConclusions?: string[];
  /** Optional wildcard branch filter for PR target/source, push ref, or workflow branch. */
  branchPattern?: string;
  /** When true on comments/PRs/issues, only triggers if @login or configured command prefix appears. */
  requireMentionOrCommand?: boolean;
  commandPrefixes?: string[];
  /** Optional custom instruction appended to the Agent prompt when this rule matches. */
  instruction?: string;
  /** When true, speak a short summary after task completion (respecting quiet hours). */
  voiceNotify?: boolean;
}

export interface GitHubTriggerLogEntry {
  id: string;
  deliveryId: string;
  receivedAt: string;
  eventKind: GitHubEventKind | "unknown";
  rawEventHeader: string;
  repository: string;
  objectLabel: string;
  title: string;
  actorLogin: string;
  url?: string;
  ruleId?: string;
  ruleName?: string;
  sessionId?: string;
  outcome: GitHubTriggerOutcome;
  reason?: string;
  taskId?: string;
  answerPreview?: string;
  blockedApprovals?: Array<{
    toolName?: string;
    operation?: string;
  }>;
  error?: PluginFailure;
  finishedAt?: string;
}

export interface GitHubPluginState {
  instanceUrl: string;
  hasToken: boolean;
  authMethod?: GitHubAuthMethod;
  defaultOAuthClientConfigured: boolean;
  user?: GitHubAuthenticatedUser;
  oauth?: GitHubOAuthPendingView;
  connectionState: GitHubConnectionState;
  preferredPort: number;
  webhookPath: string;
  publicBaseUrl?: string;
  lanBaseUrl?: string;
  activeWebhookUrl?: string;
  webhook?: {
    secret?: string;
  };
  ignoreSelfActor: boolean;
  cliStatus: GitHubCliStatus;
  cliVersion?: string;
  cliProgress?: CliDownloadProgress;
  cliError?: PluginFailure;
  installedSkills: string[];
  pendingTasks: number;
  rules: GitHubTriggerRule[];
  recentTriggers: GitHubTriggerLogEntry[];
  lastTestResult?: {
    ok: boolean;
    at: string;
    message: string;
  };
}

export type GitHubPluginCommand =
  | {
      type: "save_connection";
      instanceUrl: string;
      token?: string;
      preferredPort?: number;
      publicBaseUrl?: string;
      ignoreSelfActor?: boolean;
    }
  | {
      type: "begin_oauth";
      instanceUrl?: string;
      clientMode: GitHubOAuthClientMode;
      clientId?: string;
      scopePreset?: GitHubOAuthScopePreset;
    }
  | { type: "cancel_oauth" }
  | { type: "clear_credentials" }
  | { type: "regenerate_webhook_secret" }
  | { type: "test_connection" }
  | { type: "reinstall_cli" }
  | { type: "refresh_webhook_address" }
  | { type: "save_rule"; rule: GitHubTriggerRule }
  | { type: "toggle_rule"; ruleId: string; enabled: boolean }
  | { type: "delete_rule"; ruleId: string }
  | { type: "clear_trigger_logs" };

export interface GitHubConnectorService {
  isConnected(): boolean;
  isCliReady(): boolean;
  getWebhookUrl(): string | undefined;
  listRecentTriggers(limit?: number): readonly GitHubTriggerLogEntry[];
}

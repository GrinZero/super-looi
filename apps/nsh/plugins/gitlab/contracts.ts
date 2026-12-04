import type { CliDownloadProgress, PluginFailure } from "../../runtime/plugins/shared-types.js";

export const DEFAULT_GITLAB_INSTANCE_URL = "https://gitlab.com";
export const DEFAULT_GITLAB_WEBHOOK_PORT = 18765;
export const DEFAULT_GITLAB_WEBHOOK_PATH = "/webhook/gitlab";
export const DEFAULT_GITLAB_COMMAND_PREFIXES = ["/looi", "/review"] as const;

export type GitLabConnectionState =
  | "unconfigured"
  | "listening"
  | "connected"
  | "stopped"
  | "error";

export type GitLabCliStatus = "pending" | "installing" | "ready" | "error";

export type GitLabSkillStatus = "pending" | "ready" | "error";

export type GitLabEventKind =
  | "merge_request"
  | "issue"
  | "note"
  | "push"
  | "pipeline";

export type GitLabTriggerOutcome =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "filtered_out"
  | "deduplicated"
  | "ignored_self"
  | "rejected_auth";

export interface GitLabAuthenticatedUser {
  id: number;
  username: string;
  name: string;
}

export interface GitLabTriggerRule {
  id: string;
  name: string;
  enabled: boolean;
  /** Wildcard pattern matched against GitLab project path_with_namespace (e.g. `*`, `org/*`, `org/repo`). */
  projectPattern: string;
  events: GitLabEventKind[];
  /** Optional MR / Issue action filter (e.g. `open`, `reopen`, `update`). Empty matches all actions. */
  actions?: string[];
  /** Optional pipeline status filter (e.g. `failed`, `success`). */
  pipelineStatuses?: string[];
  /** Optional wildcard branch filter for MR target/source, push ref, or pipeline ref. */
  branchPattern?: string;
  /** When true on notes/MR/issues, only triggers if @username or configured command prefix appears. */
  requireMentionOrCommand?: boolean;
  commandPrefixes?: string[];
  /** Optional custom instruction appended to the Agent prompt when this rule matches. */
  instruction?: string;
  /** When true, speak a short summary after task completion (respecting quiet hours). */
  voiceNotify?: boolean;
}

export interface GitLabTriggerLogEntry {
  id: string;
  deliveryId: string;
  receivedAt: string;
  eventKind: GitLabEventKind | "unknown";
  rawEventHeader: string;
  projectPath: string;
  objectLabel: string;
  title: string;
  actorUsername: string;
  url?: string;
  ruleId?: string;
  ruleName?: string;
  sessionId?: string;
  outcome: GitLabTriggerOutcome;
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

export interface GitLabPluginState {
  instanceUrl: string;
  hasToken: boolean;
  user?: GitLabAuthenticatedUser;
  connectionState: GitLabConnectionState;
  preferredPort: number;
  webhookPath: string;
  publicBaseUrl?: string;
  lanBaseUrl?: string;
  activeWebhookUrl?: string;
  webhook?: {
    secret?: string;
  };
  ignoreSelfActor: boolean;
  cliStatus: GitLabCliStatus;
  cliVersion?: string;
  cliProgress?: CliDownloadProgress;
  cliError?: PluginFailure;
  skillStatus: GitLabSkillStatus;
  installedSkills: string[];
  pendingTasks: number;
  rules: GitLabTriggerRule[];
  recentTriggers: GitLabTriggerLogEntry[];
  lastTestResult?: {
    ok: boolean;
    at: string;
    message: string;
  };
}

export type GitLabPluginCommand =
  | {
      type: "save_connection";
      instanceUrl: string;
      token?: string;
      preferredPort?: number;
      publicBaseUrl?: string;
      ignoreSelfActor?: boolean;
    }
  | { type: "clear_credentials" }
  | { type: "regenerate_webhook_secret" }
  | { type: "test_connection" }
  | { type: "reinstall_cli" }
  | { type: "refresh_webhook_address" }
  | { type: "save_rule"; rule: GitLabTriggerRule }
  | { type: "toggle_rule"; ruleId: string; enabled: boolean }
  | { type: "delete_rule"; ruleId: string }
  | { type: "clear_trigger_logs" };

export interface GitLabConnectorService {
  isConnected(): boolean;
  isCliReady(): boolean;
  getWebhookUrl(): string | undefined;
  listRecentTriggers(limit?: number): readonly GitLabTriggerLogEntry[];
}

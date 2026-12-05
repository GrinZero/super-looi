import type { CliDownloadProgress, PluginFailure } from "../../runtime/plugins/shared-types.js";

export type AgyAuthMode = "google_oauth" | "gemini_api_key";

export type AgyEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type AgyCliStatus = "ready" | "installing" | "missing" | "error";

export interface AgyUsageSummary {
  readonly summary: string;
  readonly updatedAt: string;
  readonly raw?: Record<string, unknown>;
}

export interface AgyPluginState {
  readonly authMode: AgyAuthMode;
  readonly hasApiKey: boolean;
  readonly geminiBaseUrl: string;
  readonly oauthRequiresCode?: boolean;
  readonly remoteAgentSupported: boolean;
  readonly usageSummary?: AgyUsageSummary;
  readonly cliInstallRequired?: boolean;
  readonly cliStatus?: AgyCliStatus;
  readonly cliProgress?: CliDownloadProgress;
  readonly cliError?: PluginFailure;
  readonly cliVersion?: string;
  readonly latestCliVersion?: string;
  readonly cliUpdateAvailable?: boolean;
  readonly availableModels?: readonly string[];
  readonly defaultModel: string;
  readonly defaultEffort: AgyEffortLevel;
  readonly defaultProject: string;
}

export type AgyPluginCommand =
  | { readonly type: "set_auth_mode"; readonly authMode: AgyAuthMode }
  | { readonly type: "save_api_key"; readonly apiKey: string; readonly baseUrl?: string }
  | { readonly type: "clear_api_key" }
  | { readonly type: "submit_oauth_code"; readonly code: string }
  | {
      readonly type: "save_defaults";
      readonly defaultModel: string;
      readonly defaultEffort: AgyEffortLevel;
      readonly defaultProject: string;
      readonly geminiBaseUrl?: string;
    }
  | { readonly type: "load_models" }
  | { readonly type: "install_cli" }
  | { readonly type: "check_cli_update" }
  | { readonly type: "install_cli_update" };

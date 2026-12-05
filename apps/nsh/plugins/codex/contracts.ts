import type { CliDownloadProgress, PluginFailure } from "../../runtime/plugins/shared-types.js";

export interface CodexCloudEnvironment {
  id: string;
  name: string;
  scope: "user" | "workspace";
}

export type CodexCliStatus = "ready" | "installing" | "missing" | "error";

export interface CodexPluginState {
  cliInstallRequired?: boolean;
  cliStatus?: CodexCliStatus;
  cliProgress?: CliDownloadProgress;
  cliError?: PluginFailure;
  cliVersion?: string;
  latestCliVersion?: string;
  cliUpdateAvailable?: boolean;
  cloudResumeSupported?: boolean;
  cloudEnvironments?: CodexCloudEnvironment[];
  environment: string;
}

export type CodexPluginCommand =
  | { readonly type: "save_cloud_defaults"; readonly environment: string }
  | { readonly type: "install_cli" }
  | { readonly type: "check_cli_update" }
  | { readonly type: "install_cli_update" }
  | { readonly type: "load_cloud_environments" };

export interface CodexCloudEnvironment {
  id: string;
  name: string;
  scope: "user" | "workspace";
}

export interface CodexPluginState {
  cliInstallRequired?: boolean;
  cliVersion?: string;
  latestCliVersion?: string;
  cliUpdateAvailable?: boolean;
  cloudEnvironments?: CodexCloudEnvironment[];
  environment: string;
}

export type CodexPluginCommand =
  | { readonly type: "save_cloud_defaults"; readonly environment: string }
  | { readonly type: "install_cli" }
  | { readonly type: "check_cli_update" }
  | { readonly type: "install_cli_update" }
  | { readonly type: "load_cloud_environments" };

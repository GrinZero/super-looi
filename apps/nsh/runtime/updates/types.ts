import type {
  PluginBatchUpdateFailure,
  PluginBatchUpdateResult,
  PluginFailure,
  PluginUpdateInfo,
  PluginUpdateStatus,
} from "../plugins/shared-types.js";

export type {
  PluginBatchUpdateFailure,
  PluginBatchUpdateResult,
  PluginFailure,
  PluginUpdateInfo,
  PluginUpdateStatus,
};

export interface AppBuildInfo {
  readonly version: string;
  readonly build: number;
  readonly hostPluginApiVersion: number;
}

export interface GitHubReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly browser_download_url: string;
  readonly size?: number;
}

export interface GitHubReleaseRecord {
  readonly tag_name: string;
  readonly name?: string | null;
  readonly body?: string | null;
  readonly html_url?: string;
  readonly published_at?: string | null;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly assets: readonly GitHubReleaseAsset[];
}

export interface AppReleaseInfo {
  readonly tagName: string;
  readonly version: string;
  readonly releaseNotes: string;
  readonly publishedAt?: string;
  readonly htmlUrl: string;
  readonly androidApkUrl?: string;
  readonly androidApkSize?: number;
  readonly iosIpaUrl?: string;
}

export type AppUpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "skipped"
  | "downloading"
  | "downloaded"
  | "permission_required"
  | "installing"
  | "error";

export interface AppDownloadProgress {
  readonly downloadedBytes: number;
  readonly totalBytes?: number;
  readonly percent?: number;
}

export type AppUpdateFailure = PluginFailure;

export interface AppUpdateSnapshot {
  readonly current: AppBuildInfo;
  readonly status: AppUpdateStatus;
  readonly latest?: AppReleaseInfo;
  readonly skippedVersion?: string;
  readonly lastCheckedAt?: string;
  readonly downloadProgress?: AppDownloadProgress;
  readonly downloadedApkPath?: string;
  readonly installPermission?: "granted" | "denied" | "unavailable";
  readonly error?: AppUpdateFailure;
}

export interface NativeAppInstallResult {
  readonly status: "launched" | "permission_required";
}

export interface NativeAppInstallerPort {
  appInfo?(): { readonly version: string; readonly build: number } | null;
  canRequestPackageInstalls(): "granted" | "denied" | "unavailable";
  openInstallPermissionSettings(): Promise<boolean>;
  installApk(virtualPath: string): Promise<NativeAppInstallResult>;
}

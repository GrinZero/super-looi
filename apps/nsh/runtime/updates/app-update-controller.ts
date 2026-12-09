import type { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { PluginKernelError, extractPluginFailure } from "../plugins/errors.js";
import { compareSemVer, parseSemVer } from "../plugins/semver.js";
import { downloadAppApk } from "./apk-download.js";
import {
  apkFileName,
  findExistingApk,
  loadAppUpdateState,
  pruneOldApks,
  saveAppUpdateState,
} from "./app-update-store.js";
import { fetchGitHubReleases, matchesPlatformRelease, selectLatestAppRelease } from "./github-releases.js";
import type {
  AppBuildInfo,
  AppDownloadProgress,
  AppReleaseInfo,
  AppUpdateFailure,
  AppUpdateSnapshot,
  AppUpdateStatus,
  GitHubReleaseRecord,
  NativeAppInstallerPort,
} from "./types.js";

const DEFAULT_THROTTLE_MS = 6 * 60 * 60 * 1000;
const APK_DIR_DEFAULT = "/home/app-updates";

/**
 * Owns App self-update discovery, persisted skip/cache state,
 * Android APK streaming download, permission checks, and native installer invocation.
 */
export class AppUpdateController {
  private current: AppBuildInfo;
  private status: AppUpdateStatus = "idle";
  private latest?: AppReleaseInfo;
  private skippedVersion?: string;
  private lastCheckedAt?: string;
  private downloadProgress?: AppDownloadProgress;
  private downloadedApkPath?: string;
  private error?: AppUpdateFailure;
  private installer?: NativeAppInstallerPort;
  private checkingPromise?: Promise<AppUpdateSnapshot>;
  private downloadingPromise?: Promise<AppUpdateSnapshot>;
  private downloadAbort?: AbortController;
  private closed = false;
  private readonly listeners = new Set<(snapshot: AppUpdateSnapshot) => void>();
  private readonly platform?: string;
  private readonly apkDir: string;
  private readonly throttleMs: number;
  private readonly apiUrl?: string;
  private readonly fetcher?: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly options: {
      readonly database: DatabaseSync;
      readonly buildInfo: AppBuildInfo;
      readonly platform?: string;
      readonly apkDir?: string;
      readonly throttleMs?: number;
      readonly apiUrl?: string;
      readonly fetcher?: typeof fetch;
      readonly installer?: NativeAppInstallerPort;
      readonly now?: () => number;
    },
  ) {
    this.current = { ...options.buildInfo };
    this.platform = options.platform;
    this.apkDir = options.apkDir ?? APK_DIR_DEFAULT;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.apiUrl = options.apiUrl;
    this.fetcher = options.fetcher;
    this.installer = options.installer;
    this.now = options.now ?? (() => Date.now());

    const persisted = loadAppUpdateState(options.database);
    this.skippedVersion = persisted.skippedVersion;
    this.lastCheckedAt = persisted.lastCheckedAt;
    this.latest = persisted.latest && matchesPlatformRelease(persisted.latest, this.platform)
      ? persisted.latest
      : undefined;
    this.recomputeStatusFromRelease();
  }

  private persist(): void {
    saveAppUpdateState(this.options.database, {
      skippedVersion: this.skippedVersion,
      lastCheckedAt: this.lastCheckedAt,
      latest: this.latest,
    });
  }

  private recomputeStatusFromRelease(): void {
    if (!this.latest) {
      this.downloadedApkPath = undefined;
      this.status = this.lastCheckedAt ? "up_to_date" : "idle";
      return;
    }
    const cmpLatest = compareSemVer(this.latest.version, this.current.version);
    if (cmpLatest <= 0) {
      this.downloadedApkPath = undefined;
      this.status = "up_to_date";
      if (this.skippedVersion && compareSemVer(this.skippedVersion, this.current.version) <= 0) {
        this.skippedVersion = undefined;
        this.persist();
      }
      return;
    }
    if (this.skippedVersion && compareSemVer(this.latest.version, this.skippedVersion) > 0) {
      this.skippedVersion = undefined;
      this.persist();
    }
    if (this.skippedVersion === this.latest.version) {
      this.downloadedApkPath = undefined;
      this.status = "skipped";
      return;
    }
    const existing = findExistingApk(this.apkDir, this.latest.version);
    if (existing) {
      this.downloadedApkPath = existing;
      this.status =
        this.installer?.canRequestPackageInstalls() === "denied"
          ? "permission_required"
          : "downloaded";
      return;
    }
    this.downloadedApkPath = undefined;
    this.status = "available";
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  snapshot(): AppUpdateSnapshot {
    const installPermission = this.installer?.canRequestPackageInstalls();
    return structuredClone({
      current: this.current,
      status: this.status,
      ...(this.latest ? { latest: this.latest } : {}),
      ...(this.skippedVersion ? { skippedVersion: this.skippedVersion } : {}),
      ...(this.lastCheckedAt ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.downloadProgress ? { downloadProgress: this.downloadProgress } : {}),
      ...(this.downloadedApkPath ? { downloadedApkPath: this.downloadedApkPath } : {}),
      ...(installPermission ? { installPermission } : {}),
      ...(this.error ? { error: this.error } : {}),
    });
  }

  subscribe(listener: (snapshot: AppUpdateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setFailure(error: unknown, stage: string, code: string): AppUpdateSnapshot {
    this.error = extractPluginFailure(error, stage, code);
    this.status = "error";
    this.emit();
    return this.snapshot();
  }

  updateBuildInfo(info: Partial<AppBuildInfo>): AppUpdateSnapshot {
    const candidate = info.version?.trim();
    let validVersion = this.current.version;
    if (candidate) {
      try {
        parseSemVer(candidate);
        validVersion = candidate;
      } catch (error) {
        this.error = extractPluginFailure(error, "app.update.init", "ERR_INVALID_BUNDLE_VERSION");
      }
    }
    this.current = {
      version: validVersion,
      build:
        typeof info.build === "number" && Number.isInteger(info.build) && info.build >= 1
          ? info.build
          : this.current.build,
      hostPluginApiVersion:
        info.hostPluginApiVersion ?? this.current.hostPluginApiVersion,
    };
    if (this.status !== "downloading" && this.status !== "installing") {
      this.recomputeStatusFromRelease();
    }
    this.emit();
    return this.snapshot();
  }

  attachNativeInstaller(installer: NativeAppInstallerPort | null): void {
    this.installer = installer ?? undefined;
    const osInfo = installer?.appInfo?.();
    if (osInfo) {
      this.updateBuildInfo(osInfo);
    } else {
      this.emit();
    }
  }

  isCheckFresh(): boolean {
    if (!this.lastCheckedAt || this.throttleMs <= 0) return false;
    const checkedMs = Date.parse(this.lastCheckedAt);
    return Number.isFinite(checkedMs) && this.now() - checkedMs < this.throttleMs;
  }

  recordCheckFailure(error: unknown, manual: boolean): AppUpdateSnapshot {
    if (this.closed) return this.snapshot();
    const failure = extractPluginFailure(
      error,
      "app.update.check",
      "ERR_APP_UPDATE_CHECK",
    );
    this.error = failure;
    if (manual) {
      this.status = "error";
    } else if (this.status === "checking") {
      this.recomputeStatusFromRelease();
    }
    this.emit();
    return this.snapshot();
  }

  async checkForUpdate(options?: {
    readonly manual?: boolean;
    readonly preloadedReleases?: readonly GitHubReleaseRecord[];
  }): Promise<AppUpdateSnapshot> {
    const manual = options?.manual === true;
    if (this.closed) return this.snapshot();
    if (!manual && !options?.preloadedReleases && this.isCheckFresh()) {
      return this.snapshot();
    }
    if (this.status === "downloading" || this.status === "installing") {
      return this.snapshot();
    }
    if (this.checkingPromise) {
      return this.checkingPromise;
    }

    const previousStatus = this.status;
    this.status = "checking";
    this.error = undefined;
    this.emit();

    this.checkingPromise = (async () => {
      try {
        const releases =
          options?.preloadedReleases ??
          (await fetchGitHubReleases({
            apiUrl: this.apiUrl,
            fetcher: this.fetcher,
          }));
        if (this.closed) return this.snapshot();

        const selected = selectLatestAppRelease(releases, this.platform);
        this.latest = selected;
        this.lastCheckedAt = new Date(this.now()).toISOString();
        if (manual && this.latest && this.skippedVersion === this.latest.version) {
          this.skippedVersion = undefined;
        }
        this.persist();
        this.error = undefined;
        this.recomputeStatusFromRelease();
      } catch (error) {
        if (this.closed) return this.snapshot();
        this.error = extractPluginFailure(
          error,
          "app.update.check",
          "ERR_APP_UPDATE_CHECK",
        );
        this.status = manual
          ? "error"
          : previousStatus === "checking"
            ? "idle"
            : previousStatus;
      } finally {
        this.checkingPromise = undefined;
        if (!this.closed) this.emit();
      }
      return this.snapshot();
    })();

    return this.checkingPromise;
  }

  skipVersion(version: string): AppUpdateSnapshot {
    const trimmed = version.trim();
    if (!trimmed) return this.snapshot();
    this.skippedVersion = trimmed;
    this.error = undefined;
    this.persist();
    this.recomputeStatusFromRelease();
    this.emit();
    return this.snapshot();
  }

  unskipVersion(): AppUpdateSnapshot {
    this.skippedVersion = undefined;
    this.error = undefined;
    this.persist();
    this.recomputeStatusFromRelease();
    this.emit();
    return this.snapshot();
  }

  async downloadApk(): Promise<AppUpdateSnapshot> {
    if (this.closed) return this.snapshot();
    if (this.downloadingPromise) return this.downloadingPromise;

    const release = this.latest;
    if (!release || compareSemVer(release.version, this.current.version) <= 0) {
      return this.setFailure(
        new PluginKernelError({ stage: "app.update.download", code: "ERR_NO_UPDATE_AVAILABLE", reason: "No newer App release is available to download" }),
        "app.update.download",
        "ERR_NO_UPDATE_AVAILABLE",
      );
    }
    if (!release.androidApkUrl) {
      return this.setFailure(
        new PluginKernelError({ stage: "app.update.download", code: "ERR_APK_ASSET_MISSING", reason: `Release ${release.tagName} does not include Super-LOOI-android-arm64.apk` }),
        "app.update.download",
        "ERR_APK_ASSET_MISSING",
      );
    }

    const destination = path.join(this.apkDir, apkFileName(release.version));
    const existing = findExistingApk(this.apkDir, release.version);
    if (existing && (!release.androidApkSize || fs.statSync(existing).size === release.androidApkSize)) {
      this.downloadedApkPath = existing;
      this.downloadProgress = undefined;
      this.error = undefined;
      this.status =
        this.installer?.canRequestPackageInstalls() === "denied"
          ? "permission_required"
          : "downloaded";
      this.emit();
      return this.snapshot();
    }

    pruneOldApks(this.apkDir);
    const controller = new AbortController();
    this.downloadAbort = controller;
    this.status = "downloading";
    this.error = undefined;
    this.downloadProgress = {
      downloadedBytes: 0,
      ...(release.androidApkSize ? { totalBytes: release.androidApkSize, percent: 0 } : {}),
    };
    this.emit();

    this.downloadingPromise = (async () => {
      try {
        const result = await downloadAppApk({
          url: release.androidApkUrl!,
          destination,
          expectedSize: release.androidApkSize,
          fetcher: this.fetcher,
          signal: controller.signal,
          onProgress: (progress) => {
            if (this.closed) return;
            this.downloadProgress = progress;
            this.emit();
          },
        });
        if (this.closed) return this.snapshot();
        this.downloadedApkPath = result.path;
        this.downloadProgress = undefined;
        this.error = undefined;
        this.status =
          this.installer?.canRequestPackageInstalls() === "denied"
            ? "permission_required"
            : "downloaded";
      } catch (error) {
        if (this.closed) return this.snapshot();
        const failure = extractPluginFailure(
          error,
          "app.update.download",
          "ERR_APK_DOWNLOAD",
        );
        this.downloadProgress = undefined;
        this.downloadedApkPath = undefined;
        if (failure.code === "ERR_ABORTED") {
          this.error = undefined;
          this.recomputeStatusFromRelease();
        } else {
          this.error = failure;
          this.status = "error";
        }
      } finally {
        this.downloadAbort = undefined;
        this.downloadingPromise = undefined;
        if (!this.closed) this.emit();
      }
      return this.snapshot();
    })();

    return this.downloadingPromise;
  }

  cancelDownload(): void {
    this.downloadAbort?.abort(new DOMException("Cancelled by user", "AbortError"));
  }

  async openInstallPermissionSettings(): Promise<boolean> {
    if (!this.installer) return false;
    try {
      return await this.installer.openInstallPermissionSettings();
    } catch (error) {
      if (!this.closed) {
        this.setFailure(error, "app.update.permission", "ERR_INSTALL_PERMISSION_SETTINGS");
      }
      return false;
    }
  }

  async installDownloadedApk(): Promise<AppUpdateSnapshot> {
    if (this.closed) return this.snapshot();
    const apkPath =
      this.downloadedApkPath ??
      (this.latest ? findExistingApk(this.apkDir, this.latest.version) : undefined);

    if (!apkPath || !fs.existsSync(apkPath) || fs.statSync(apkPath).size <= 0) {
      this.downloadedApkPath = undefined;
      return this.setFailure(
        new PluginKernelError({ stage: "app.update.install", code: "ERR_APK_MISSING", reason: "Downloaded APK package is missing; download again" }),
        "app.update.install",
        "ERR_APK_MISSING",
      );
    }
    if (!this.installer) {
      return this.setFailure(
        new PluginKernelError({ stage: "app.update.install", code: "ERR_INSTALLER_UNAVAILABLE", reason: "Native Android package installer bridge is unavailable" }),
        "app.update.install",
        "ERR_INSTALLER_UNAVAILABLE",
      );
    }

    const permission = this.installer.canRequestPackageInstalls();
    if (permission === "denied") {
      this.status = "permission_required";
      this.error = undefined;
      this.emit();
      try {
        await this.installer.openInstallPermissionSettings();
      } catch (error) {
        this.setFailure(error, "app.update.permission", "ERR_INSTALL_PERMISSION_SETTINGS");
      }
      return this.snapshot();
    }

    this.status = "installing";
    this.error = undefined;
    this.emit();

    try {
      const result = await this.installer.installApk(apkPath);
      if (this.closed) return this.snapshot();
      if (result.status === "permission_required") {
        this.status = "permission_required";
        await this.installer.openInstallPermissionSettings().catch(() => false);
      } else {
        this.status = "downloaded";
      }
    } catch (error) {
      if (this.closed) return this.snapshot();
      this.error = extractPluginFailure(error, "app.update.install", "ERR_ANDROID_INSTALL");
      this.status = "error";
    }
    this.emit();
    return this.snapshot();
  }

  async onForegroundResumed(): Promise<void> {
    if (this.closed || !this.installer) return;
    if (
      this.status === "permission_required" &&
      this.installer.canRequestPackageInstalls() === "granted" &&
      this.downloadedApkPath &&
      fs.existsSync(this.downloadedApkPath)
    ) {
      this.status = "downloaded";
      this.error = undefined;
      this.emit();
    }
  }

  close(): void {
    this.closed = true;
    this.downloadAbort?.abort(new DOMException("Runtime closed", "AbortError"));
    this.listeners.clear();
  }
}

export { PluginKernelError };

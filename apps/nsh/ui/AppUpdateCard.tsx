import { platform, Text, View } from "nsh";
import { formatDate, t } from "../i18n";
import { compareSemVer, parseSemVer } from "../runtime/plugins/semver";
import type { AppUpdateSnapshot } from "../runtime/updates/types";
import type { createAppStore } from "../store";
import { ActionButton, ExternalLink, LoadingIndicator } from "./Controls";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatFailure(error: AppUpdateSnapshot["error"]): string {
  if (!error) return "";
  const code = error.code !== undefined ? ` code=${String(error.code)}` : "";
  return `[stage=${error.stage}${code}] ${error.reason}`;
}

export function AppUpdateCard(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const snap = () => props.store.appUpdate();
  const status = () => snap().status;
  const latest = () => snap().latest;
  const checking = () => status() === "checking";
  const downloading = () => status() === "downloading";
  const installing = () => status() === "installing";
  const isAndroid = () => platform.os === "android";
  const isIos = () => platform.os === "ios";

  const latestIsNewer = () => {
    const rel = latest();
    if (!rel || snap().skippedVersion === rel.version) return false;
    try {
      parseSemVer(rel.version);
      parseSemVer(snap().current.version);
      return compareSemVer(rel.version, snap().current.version) > 0;
    } catch {
      return false;
    }
  };

  const hasNewerRelease = () => {
    const s = status();
    return (
      s === "available" ||
      s === "downloading" ||
      s === "downloaded" ||
      s === "permission_required" ||
      s === "installing" ||
      (s === "error" && latestIsNewer())
    );
  };

  const progressText = () => {
    const p = snap().downloadProgress;
    if (!p) return t("appDownloadingApk");
    if (p.totalBytes && p.totalBytes > 0 && p.percent !== undefined) {
      return t("appDownloadProgressKnown", {
        percent: p.percent,
        downloaded: formatBytes(p.downloadedBytes),
        total: formatBytes(p.totalBytes),
      });
    }
    return t("appDownloadProgressUnknown", {
      downloaded: formatBytes(p.downloadedBytes),
    });
  };

  const progressRatio = () => {
    const p = snap().downloadProgress;
    if (!p || p.percent === undefined) return 0;
    return Math.max(0, Math.min(100, p.percent));
  };

  return (
    <View
      testID="settings-app-update-card"
      class="rounded-2xl border border-border bg-card p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-muted-foreground text-xs font-semibold" role="header">
            {t("appUpdateTitle")}
          </Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <View
              testID="app-current-version-badge"
              class="flex-row items-center gap-1.5"
            >
              <View
                class={
                  hasNewerRelease()
                    ? "w-1.5 h-1.5 rounded-full bg-warning shrink-0"
                    : "w-1.5 h-1.5 rounded-full bg-verified shrink-0"
                }
              />
              <Text class="text-foreground text-xs font-mono font-semibold">
                {t("appVersionBadge", {
                  version: snap().current.version,
                  build: snap().current.build,
                })}
              </Text>
            </View>
            <View testID="app-host-api-badge">
              <Text class="text-subtle-text text-xs font-mono">
                {t("appHostApiBadge", { api: snap().current.hostPluginApiVersion })}
              </Text>
            </View>
            <If when={status() === "up_to_date"}>
              <Text testID="app-update-uptodate-text" class="text-verified text-xs font-medium">
                {t("appUpToDateStatus")}
              </Text>
            </If>
          </View>
        </View>
        <ActionButton
          testID="app-update-check-btn"
          compact
          busy={checking()}
          disabled={checking() || downloading() || installing()}
          label={checking() ? t("appCheckingUpdates") : t("appCheckUpdates")}
          onPress={() => void props.store.checkAppUpdate()}
        />
      </View>

      <If when={status() === "skipped" && Boolean(snap().skippedVersion)}>
        <View
          testID="app-update-skipped-banner"
          class="rounded-xl border border-border bg-background px-3 py-2 flex-row items-center justify-between gap-2"
        >
          <Text class="text-muted-foreground text-xs">
            {t("appSkippedVersionNotice", { version: snap().skippedVersion ?? "" })}
          </Text>
          <ActionButton
            testID="app-update-unskip-btn"
            compact
            label={t("appUnskipVersion")}
            onPress={() => props.store.unskipAppUpdate()}
          />
        </View>
      </If>

      <If when={hasNewerRelease() && Boolean(latest())}>
        <View
          testID="app-update-available-panel"
          class="rounded-xl border border-border bg-background p-3 gap-2.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text
              testID="app-update-version-transition"
              class="text-foreground text-sm font-mono font-bold"
            >
              {t("appVersionTransition", {
                current: snap().current.version,
                latest: latest()?.version ?? "",
              })}
            </Text>
            <View class="px-2 py-0.5 rounded-full bg-secondary border border-border">
              <Text class="text-foreground text-xs font-semibold">
                {t("appUpdateAvailableBadge", { version: latest()?.version ?? "" })}
              </Text>
            </View>
          </View>

          <If when={Boolean(latest()?.releaseNotes)}>
            <Text testID="app-update-release-notes" class="text-foreground text-xs">
              {latest()?.releaseNotes ?? ""}
            </Text>
          </If>

          <If when={downloading()}>
            <View testID="app-update-progress-box" class="gap-1.5">
              <If
                when={snap().downloadProgress?.percent !== undefined}
                else={
                  <LoadingIndicator
                    inline={true}
                    label={progressText() || t("appUpdateIndeterminate")}
                  />
                }
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-muted-foreground text-xs tabular-nums">
                    {progressText()}
                  </Text>
                </View>
                <View class="h-2 w-full rounded-full bg-muted overflow-hidden border border-border">
                  <View
                    class="h-full rounded-full bg-primary"
                    style={{ width: `${progressRatio()}%` }}
                  />
                </View>
              </If>
            </View>
          </If>

          <If when={status() === "permission_required"}>
            <Text testID="app-update-permission-hint" class="text-warning text-xs">
              {t("appPermissionRequiredHint")}
            </Text>
          </If>

          <If when={isIos()}>
            <Text testID="app-update-ios-hint" class="text-muted-foreground text-xs">
              {t("appIosUpdateBoundaryHint")}
            </Text>
          </If>

          <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
            <View class="flex-row flex-wrap items-center gap-2">
              <If when={isAndroid()}>
                <If when={downloading()}>
                  <ActionButton
                    testID="app-update-cancel-btn"
                    compact
                    label={t("appCancelDownload")}
                    onPress={() => props.store.cancelAppUpdateDownload()}
                  />
                </If>
                <If when={status() === "downloaded" || status() === "installing"}>
                  <ActionButton
                    testID="app-update-install-btn"
                    compact
                    kind="primary"
                    disabled={installing()}
                    label={installing() ? t("appLaunchingInstaller") : t("appInstallNow")}
                    onPress={() => void props.store.installDownloadedAppUpdate()}
                  />
                </If>
                <If when={status() === "permission_required"}>
                  <ActionButton
                    testID="app-update-permission-btn"
                    compact
                    kind="primary"
                    label={t("appOpenInstallPermissionSettings")}
                    onPress={() => void props.store.openAppInstallPermissionSettings()}
                  />
                </If>
                <If when={(status() === "available" || status() === "error") && Boolean(latest()?.androidApkUrl)}>
                  <ActionButton
                    testID="app-update-download-btn"
                    compact
                    kind="primary"
                    label={t("appDownloadAndInstall")}
                    onPress={() => void props.store.downloadAndInstallAppUpdate()}
                  />
                </If>
              </If>

              <If when={!isAndroid()}>
                <ActionButton
                  testID="app-update-open-release-btn"
                  compact
                  kind="primary"
                  disabled={!latest()?.htmlUrl}
                  label={t("appIosGoToDownload")}
                  onPress={() => void props.store.openAppReleasePage()}
                />
              </If>

              <If when={!downloading() && !installing()}>
                <ActionButton
                  testID="app-update-skip-btn"
                  compact
                  label={t("appSkipThisVersion")}
                  onPress={() => {
                    const ver = latest()?.version;
                    if (ver) props.store.skipAppUpdate(ver);
                  }}
                />
              </If>
            </View>

            <If when={isAndroid() && Boolean(latest()?.htmlUrl)}>
              <ExternalLink
                testID="app-update-browser-link"
                label={t("appOpenReleaseInBrowser")}
                href={latest()?.htmlUrl ?? ""}
                onError={(msg) => props.store.reportExternalError(msg)}
              />
            </If>
          </View>
        </View>
      </If>

      <If when={Boolean(snap().error)}>
        <View
          testID="app-update-error-banner"
          class="rounded-xl border border-destructive bg-background px-3 py-2 gap-2"
        >
          <Text role="alert" class="text-destructive text-xs font-mono">
            {formatFailure(snap().error)}
          </Text>
          <View class="flex-row justify-end">
            <ActionButton
              testID="app-update-retry-btn"
              compact
              kind="quiet"
              disabled={checking() || downloading() || installing()}
              label={t("appUpdateRetryBtn")}
              onPress={() => void props.store.checkAppUpdate()}
            />
          </View>
        </View>
      </If>

      <If when={Boolean(snap().lastCheckedAt)}>
        <Text class="text-muted-foreground text-xs">
          {t("appLastCheckedAt", {
            time: snap().lastCheckedAt
              ? formatDate(snap().lastCheckedAt!, {
                  month: "numeric",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : "",
          })}
        </Text>
      </If>
    </View>
  );
}

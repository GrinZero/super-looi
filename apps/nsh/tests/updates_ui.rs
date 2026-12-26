use nsh_core::{
    Points,
    geometry::size,
    platform::{ColorScheme, Locale, Os},
};
use nsh_engine::EngineConfig;
use nsh_node_compat::Bridge;
use nsh_testing::{Headless, MemoryStorage, compile_tsx};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

fn sqlite_request(bridge: &Bridge, input: Value) -> Result<Value, String> {
    let response: Value = serde_json::from_str(&bridge.request(&input.to_string()))
        .map_err(|error| error.to_string())?;
    if let Some(error) = response.get("error") {
        return Err(error.to_string());
    }
    Ok(response["value"].clone())
}

fn seed_app_update_sqlite(data_dir: &Path, app_id: &str) -> Result<(), String> {
    let bridge = Bridge::new(&data_dir.join(app_id).join("node-compat"))?;
    let db_id = sqlite_request(
        &bridge,
        json!({"op": "sqlite.open", "path": "/home/looi.sqlite"}),
    )?;
    let latest_release = json!({
        "tagName": "v0.3.0",
        "version": "0.3.0",
        "releaseNotes": "• 新增应用内自更新\n• 修复插件批量升级体验",
        "htmlUrl": "https://github.com/GrinZero/super-looi/releases/tag/v0.3.0",
        "androidApkUrl": "https://example.com/Super-LOOI-android-arm64.apk",
        "androidApkSize": 48_200_000,
        "iosIpaUrl": "https://example.com/Super-LOOI-ios-unsigned.ipa"
    });
    let empty_catalog = json!({
        "entries": [],
        "blocked": [],
        "checkedAt": "2099-01-01T00:00:00.000Z"
    });
    sqlite_request(
        &bridge,
        json!({
            "op": "sqlite.exec",
            "id": db_id,
            "sql": "
                CREATE TABLE IF NOT EXISTS app_update_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    skipped_version TEXT,
                    last_checked_at TEXT,
                    cached_release TEXT
                );
                CREATE TABLE IF NOT EXISTS plugin_catalog (
                    id INTEGER PRIMARY KEY,
                    entries TEXT NOT NULL
                );
            "
        }),
    )?;
    sqlite_request(
        &bridge,
        json!({
            "op": "sqlite.run",
            "id": db_id,
            "sql": "INSERT OR REPLACE INTO app_update_state (id, skipped_version, last_checked_at, cached_release) VALUES (1, NULL, ?, ?)",
            "args": ["2099-01-01T00:00:00.000Z", latest_release.to_string()]
        }),
    )?;
    sqlite_request(
        &bridge,
        json!({
            "op": "sqlite.run",
            "id": db_id,
            "sql": "INSERT OR REPLACE INTO plugin_catalog (id, entries) VALUES (1, ?)",
            "args": [empty_catalog.to_string()]
        }),
    )?;
    Ok(())
}

fn open_real_app(
    data_dir: &Path,
    app_id: &str,
    color_scheme: ColorScheme,
    reduce_motion: bool,
) -> Result<Headless, String> {
    let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
    let bundle = compile_tsx(Path::new(env!("CARGO_MANIFEST_DIR")).join("App.tsx"), &sets)?;
    let mut config = EngineConfig::new(bundle.with_app_id(Some(app_id)));
    config.ui_sets = sets;
    config.support_dir = Some(data_dir.to_owned());
    config.storage = Some(MemoryStorage::new([]));
    config.environment.locale = Locale::parse("zh-CN").ok_or("Invalid locale")?;
    config.environment.color_scheme = color_scheme;
    config.environment.reduce_motion = reduce_motion;
    let mut app = Headless::start(config).map_err(|error| error.to_string())?;
    app.set_viewport(size(Points(844.0), Points(390.0)))?;
    app.wait_until("runtime ready", Duration::from_secs(10), |screen| {
        screen.enabled("voice-toggle") == Ok(true)
    })?;
    Ok(app)
}

#[test]
fn app_update_card_and_skip_flow_in_landscape() -> Result<(), String> {
    let manifest: Value = serde_json::from_str(
        &std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("nsh.json"))
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let current_version = manifest["version"]
        .as_str()
        .ok_or("Missing version in nsh.json")?;
    let current_build = manifest["build"]
        .as_u64()
        .ok_or("Missing build in nsh.json")?;
    let app_id = "com.superlooi.updates-ui-test";
    for (color_scheme, reduce_motion) in [(ColorScheme::Light, false), (ColorScheme::Dark, true)] {
        let data = tempfile::tempdir().map_err(|error| error.to_string())?;
        seed_app_update_sqlite(data.path(), app_id)?;
        let mut app = open_real_app(data.path(), app_id, color_scheme, reduce_motion)?;

        app.press("connection-settings")?;
        app.wait_for("nav-settings-update-dot")?;
        app.press("nav-settings")?;

        app.wait_for("settings-app-update-card")?;
        app.wait_for("app-current-version-badge")?;
        app.wait_for("app-host-api-badge")?;
        app.wait_for(&format!("v{current_version} ({current_build})"))?;
        app.wait_for("宿主 API v12")?;
        app.wait_for("app-update-available-panel")?;
        app.wait_for("app-update-version-transition")?;
        app.wait_for(&format!("v{current_version} → v0.3.0"))?;
        app.wait_for("app-update-release-notes")?;
        app.wait_for("• 新增应用内自更新\n• 修复插件批量升级体验")?;
        app.wait_for("app-update-skip-btn")?;
        app.wait_for("app-update-check-btn")?;

        // Skip v0.3.0 hides nav indicator and reveals restore notice
        app.press("app-update-skip-btn")?;
        app.wait_for("app-update-skipped-banner")?;
        app.wait_for("已跳过 v0.3.0")?;
        app.wait_for_gone("nav-settings-update-dot", Duration::from_secs(3))?;

        // Unskip restores update panel and nav indicator
        app.press("app-update-unskip-btn")?;
        app.wait_for("app-update-available-panel")?;
        app.wait_for("nav-settings-update-dot")?;

        // Navigate to Plugins page and verify built-in plugin remains clean
        app.press("nav-plugins")?;
        app.wait_for("plugins-check-updates-btn")?;
        app.wait_for("plugin-vision-person-tracker")?;
        assert!(!app.shows("plugin-update-badge-vision-person-tracker"));
    }
    Ok(())
}

struct TempAppEntry(std::path::PathBuf);

impl Drop for TempAppEntry {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn build_component_harness_source() -> String {
    r#"
import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AppUpdateCard } from "./ui/AppUpdateCard";
import { PluginsSpaceView } from "./ui/PluginsSpaceView";
import { PluginsContextBar } from "./ui/PluginsContextBar";
import { ActionButton } from "./ui/Controls";

function Probe() {
  const activeView = signal<"settings" | "plugins">("settings");
  const inspectedId = signal<string | null>(null);
  const checking = signal(false);
  const updatingAll = signal(false);
  const pluginBusy = signal<string | null>(null);

  const appUpdate = signal<any>({
    current: { version: "0.2.0", build: 14, hostPluginApiVersion: 6 },
    status: "available",
    latest: {
      tagName: "v0.3.0",
      version: "0.3.0",
      releaseNotes: "• Android 支持应用内直装更新\n• 插件引擎支持原子回滚",
      htmlUrl: "https://github.com/GrinZero/super-looi/releases/tag/v0.3.0",
      androidApkUrl: "https://example.com/Super-LOOI-android-arm64.apk",
      androidApkSize: 48200000,
    },
    lastCheckedAt: "2026-12-05T10:00:00.000Z",
    installPermission: "denied",
  });

  const plugins = signal<any[]>([
    {
      id: "codex",
      version: "1.0.0",
      minHostApiVersion: 1,
      category: "productivity",
      icon: "terminal",
      installed: true,
      enabled: true,
      lifecycle: "active",
      dependencies: [],
      permissions: [],
      manifest: {
        id: "codex",
        version: "1.0.0",
        minHostApiVersion: 1,
        category: "productivity",
        icon: "terminal",
        author: { name: "Super LOOI" },
        permissions: [],
        name: { "zh-CN": "Codex 助手", "en-US": "Codex" },
        summary: { "zh-CN": "远程代码工作区插件", "en-US": "Workspace companion" },
      },
      update: {
        status: "update_available",
        currentVersion: "1.0.0",
        latestVersion: "1.2.0",
        releaseNotes: "• 新增工作区加速",
      },
    },
    {
      id: "werewolf-judge",
      version: "1.0.0",
      minHostApiVersion: 1,
      category: "games_social",
      icon: "users",
      installed: true,
      enabled: true,
      lifecycle: "stopped",
      dependencies: [],
      permissions: [],
      manifest: {
        id: "werewolf-judge",
        version: "1.0.0",
        minHostApiVersion: 1,
        category: "games_social",
        icon: "users",
        author: { name: "Super LOOI" },
        permissions: [],
        name: { "zh-CN": "狼人杀法官", "en-US": "Werewolf Judge" },
        summary: { "zh-CN": "桌面剧本主持插件", "en-US": "Tabletop moderator" },
      },
      update: {
        status: "host_upgrade_required",
        currentVersion: "1.0.0",
        latestVersion: "2.0.0",
        hostUpgradeTargetVersion: "2.0.0",
        requiredHostApiVersion: 99,
        releaseNotes: "• 需要升级 App",
      },
    },
  ]);

  const store: any = {
    effectiveLocale: () => "zh-CN",
    appUpdate,
    plugins,
    inspectedPluginId: inspectedId,
    setInspectedPluginId: (id: string | null) => inspectedId.set(id),
    pluginsCheckingUpdates: checking,
    pluginsUpdatingAll: updatingAll,
    pluginBusy,
    availablePluginUpdateCount: () =>
      plugins().filter((p) => p.installed !== false && p.update?.status === "update_available").length,
    hostUpgradeRequiredPluginCount: () =>
      plugins().filter((p) => p.installed !== false && p.update?.status === "host_upgrade_required").length,
    pluginViewContext: () => ({ uiError: () => "" }),
    permissionPrompts: () => [],
    checkAppUpdate: async () => {},
    skipAppUpdate: (version: string) => appUpdate.set({ ...appUpdate(), status: "skipped", skippedVersion: version }),
    unskipAppUpdate: () => appUpdate.set({ ...appUpdate(), status: "available", skippedVersion: undefined }),
    downloadAndInstallAppUpdate: async () => {
      appUpdate.set({
        ...appUpdate(),
        status: "downloading",
        downloadProgress: { downloadedBytes: 30_800_000, totalBytes: 48_200_000, percent: 64 },
      });
    },
    cancelAppUpdateDownload: () => appUpdate.set({ ...appUpdate(), status: "available", downloadProgress: undefined }),
    installDownloadedAppUpdate: async () => {},
    openAppInstallPermissionSettings: async () => {
      appUpdate.set({ ...appUpdate(), status: "downloaded", installPermission: "granted", downloadProgress: undefined });
    },
    openAppReleasePage: async () => {},
    reportExternalError: () => {},
    checkPluginUpdates: async () => {},
    updatePlugin: async (id: string) => {
      plugins.set(
        plugins().map((item) =>
          item.id === id
            ? {
                ...item,
                version: item.update?.latestVersion ?? item.version,
                update: { status: "up_to_date", currentVersion: item.update?.latestVersion ?? item.version },
              }
            : item,
        ),
      );
    },
    updateAllPlugins: async () => {},
    changePluginPackage: async () => {},
    setPluginEnabled: async () => {},
    openAppUpdateFromPlugins: () => {
      inspectedId.set(null);
      activeView.set("settings");
    },
  };

  return (
    <View class="flex-1 bg-background p-3 gap-2">
      <View class="flex-row items-center gap-2 shrink-0">
        <ActionButton testID="probe-tab-settings" compact label="设置视图" onPress={() => activeView.set("settings")} />
        <ActionButton testID="probe-tab-plugins" compact label="插件视图" onPress={() => activeView.set("plugins")} />
        <Button
          testID="probe-set-permission"
          class="min-h-8 px-2"
          onPress={() =>
            appUpdate.set({
              ...appUpdate(),
              status: "permission_required",
              downloadProgress: undefined,
            })
          }
        >
          <Text>Perm</Text>
        </Button>
        <Button
          testID="probe-set-error"
          class="min-h-8 px-2"
          onPress={() =>
            appUpdate.set({
              ...appUpdate(),
              status: "error",
              error: { stage: "app.update.verify", code: "ERR_APK_INVALID_ARCHIVE", reason: "Invalid APK archive" },
            })
          }
        >
          <Text>Error</Text>
        </Button>
      </View>
      <If when={activeView() === "settings"} else={
        <View class="flex-1 min-h-0 gap-2">
          <PluginsContextBar store={store} />
          <PluginsSpaceView store={store} />
        </View>
      }>
        <View class="flex-1 min-h-0">
          <AppUpdateCard store={store} />
        </View>
      </If>
    </View>
  );
}
mount(Probe);
"#
    .to_owned()
}

#[test]
fn plugin_updates_linkage_and_platform_update_states_in_landscape() -> Result<(), String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let harness_src = build_component_harness_source();

    // 1) Android platform states (download -> progress/cancel -> permission -> downloaded -> error) + plugin linkage
    for (idx, (color_scheme, reduce_motion)) in
        [(ColorScheme::Light, false), (ColorScheme::Dark, true)]
            .into_iter()
            .enumerate()
    {
        let entry = TempAppEntry(root.join(format!(
            ".tmp_updates_ui_probe_{}_{}.tsx",
            std::process::id(),
            idx
        )));
        std::fs::write(&entry.0, &harness_src).map_err(|error| error.to_string())?;

        let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
        let bundle = compile_tsx(&entry.0, &sets)?;
        let mut config = EngineConfig::new(bundle);
        config.ui_sets = sets;
        config.viewport = size(Points(844.0), Points(390.0));
        config.environment.locale = Locale::parse("zh-CN").ok_or("Invalid locale")?;
        config.environment.color_scheme = color_scheme;
        config.environment.reduce_motion = reduce_motion;
        config.environment.os = Os::Android;

        let mut app = Headless::start(config).map_err(|error| error.to_string())?;
        app.wait_for_within("settings-app-update-card", Duration::from_secs(5))?;
        app.wait_for("app-update-download-btn")?;

        // Trigger download state and inspect progress box & cancel button
        app.press("app-update-download-btn")?;
        app.wait_for("app-update-progress-box")?;
        app.wait_for("64% · 29.4 MB / 46.0 MB")?;
        app.wait_for("app-update-cancel-btn")?;

        // Verify permission_required -> downloaded transition on Android
        app.press("probe-set-permission")?;
        app.wait_for("app-update-permission-hint")?;
        app.wait_for("app-update-permission-btn")?;
        app.press("app-update-permission-btn")?;
        app.wait_for("app-update-install-btn")?;

        // Switch to Plugins catalog & verify batch update + host upgrade notice + detail linkage
        app.press("probe-tab-plugins")?;
        app.wait_for("plugins-update-all-btn")?;
        app.wait_for("全部更新 (1)")?;
        app.wait_for("plugins-host-upgrade-banner")?;
        app.wait_for("plugin-update-badge-codex")?;
        app.wait_for("plugin-host-upgrade-badge-werewolf-judge")?;

        // Open codex detail -> verify update banner & apply update
        app.press("plugin-codex")?;
        app.wait_for("plugin-detail-update-banner")?;
        app.wait_for("plugin-detail-update-btn")?;
        assert!(!app.shows("plugin-header-update-btn"));
        app.press("plugin-detail-update-btn")?;
        app.wait_for_gone("plugin-detail-update-banner", Duration::from_secs(3))?;

        // Open werewolf-judge detail -> verify host-upgrade banner & navigate back to App update
        app.press("plugin-back-to-list")?;
        app.wait_for("plugin-werewolf-judge")?;
        app.press("plugin-werewolf-judge")?;
        app.wait_for("plugin-detail-host-upgrade-banner")?;
        app.wait_for("plugin-detail-go-app-update-btn")?;
        app.press("plugin-detail-go-app-update-btn")?;
        app.wait_for("settings-app-update-card")?;

        // Verify structured error surface keeps exact stage and code
        app.press("probe-set-error")?;
        app.wait_for("app-update-error-banner")?;
        app.wait_for("[stage=app.update.verify code=ERR_APK_INVALID_ARCHIVE] Invalid APK archive")?;
    }

    // 2) iOS platform boundary: renders release download link instead of Android APK download
    {
        let entry = TempAppEntry(root.join(format!(
            ".tmp_updates_ui_probe_{}_ios.tsx",
            std::process::id()
        )));
        std::fs::write(&entry.0, &harness_src).map_err(|error| error.to_string())?;

        let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
        let bundle = compile_tsx(&entry.0, &sets)?;
        let mut config = EngineConfig::new(bundle);
        config.ui_sets = sets;
        config.viewport = size(Points(844.0), Points(390.0));
        config.environment.locale = Locale::parse("zh-CN").ok_or("Invalid locale")?;
        config.environment.color_scheme = ColorScheme::Dark;
        config.environment.os = Os::Ios;

        let mut app = Headless::start(config).map_err(|error| error.to_string())?;
        app.wait_for_within("settings-app-update-card", Duration::from_secs(5))?;
        app.wait_for("app-update-open-release-btn")?;
        app.wait_for("app-update-ios-hint")?;
        assert!(!app.shows("app-update-download-btn"));
    }

    Ok(())
}

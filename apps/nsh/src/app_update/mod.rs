//! App-owned native App update bridge (`AppUpdateHost`: bundle version, Android APK installer, iOS boundary).
use nsh_core::prelude::*;
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
mod ios;

#[cfg(target_os = "android")]
use android as platform;
#[cfg(target_os = "ios")]
use ios as platform;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod fallback {
    use std::path::Path;

    pub fn app_info_json() -> Option<String> {
        None
    }

    pub fn can_request_package_installs() -> String {
        "unavailable".to_owned()
    }

    pub fn open_install_permission_settings() -> Result<bool, String> {
        Ok(false)
    }

    pub fn install_apk(_host_path: &Path) -> Result<String, String> {
        Err(
            "[stage=app.update.native.installApk code=ERR_APP_INSTALLER_UNAVAILABLE] APK installation is only available on Android"
                .to_owned(),
        )
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
use fallback as platform;

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(super) fn format_backend_error(stage: &str, default_code: &str, detail: &str) -> String {
    let trimmed = detail.trim();
    if trimmed.starts_with("[stage=") {
        return trimmed.to_owned();
    }
    if let Some(rest) = trimmed.strip_prefix("ERR_") {
        let split_at = rest
            .find(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
            .unwrap_or(rest.len());
        let code = &trimmed[..4 + split_at];
        let message = trimmed[4 + split_at..].trim_start_matches(':').trim();
        let reason = if message.is_empty() { code } else { message };
        return format!("[stage={stage} code={code}] {reason}");
    }
    let reason = if trimmed.is_empty() {
        default_code
    } else {
        trimmed
    };
    format!("[stage={stage} code={default_code}] {reason}")
}

/// Validates and maps sandboxed virtual `/home/app-updates/<safe>.apk` paths into `node-compat/files/`.
pub(super) fn resolve_apk_host_path(
    files_root: &Path,
    virtual_path: &str,
) -> Result<PathBuf, String> {
    let stage = "app.update.native.installApk";
    let trimmed = virtual_path.trim();
    let file_name = trimmed.strip_prefix("/home/app-updates/").ok_or_else(|| {
        format!(
            "[stage={stage} code=ERR_INVALID_APK_PATH] APK path must stay under /home/app-updates/"
        )
    })?;
    if file_name.is_empty()
        || file_name.len() > 128
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
        || !file_name.ends_with(".apk")
        || !file_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(format!(
            "[stage={stage} code=ERR_INVALID_APK_PATH] Unsafe APK filename \"{file_name}\""
        ));
    }
    let dir = files_root.join("home").join("app-updates");
    let candidate = dir.join(file_name);
    let mut file = File::open(&candidate).map_err(|err| {
        format!("[stage={stage} code=ERR_APK_MISSING] Cannot open APK file: {err}")
    })?;
    let meta = file.metadata().map_err(|err| {
        format!("[stage={stage} code=ERR_APK_MISSING] Cannot stat APK file: {err}")
    })?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(format!(
            "[stage={stage} code=ERR_APK_EMPTY] Downloaded APK file is empty"
        ));
    }
    let mut magic = [0_u8; 4];
    file.read_exact(&mut magic).map_err(|err| {
        format!("[stage={stage} code=ERR_APK_INVALID_ARCHIVE] Truncated APK header: {err}")
    })?;
    if magic != [0x50, 0x4B, 0x03, 0x04] {
        return Err(format!(
            "[stage={stage} code=ERR_APK_INVALID_ARCHIVE] APK file is missing ZIP header"
        ));
    }
    Ok(candidate)
}

async fn run_blocking_op<T, F>(stage: &str, op: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let stage_owned = stage.to_owned();
    background(async move {
        tokio::task::spawn_blocking(op)
            .await
            .map_err(|err| format!("[stage={stage_owned} code=ERR_TASK_JOIN] {err}"))?
    })
    .await
    .map_err(|err| format!("[stage={stage} code=ERR_TASK_CANCELLED] {err:?}"))?
}

/// Native App update bridge exposed as `"super-looi/native"::AppUpdateHost`.
#[class]
pub struct AppUpdateHost {
    files_root: Option<PathBuf>,
}

impl AppUpdateHost {
    pub(crate) fn from_data_dir(data_dir: Option<&Path>) -> Self {
        Self {
            files_root: data_dir.map(|d| d.join("node-compat").join("files")),
        }
    }

    pub(crate) async fn open_install_permission_settings_direct(&self) -> Result<bool, String> {
        tokio::task::spawn_blocking(platform::open_install_permission_settings)
            .await
            .map_err(|e| {
                format!("[stage=app.update.native.openInstallPermissionSettings code=ERR_JOIN] {e}")
            })?
    }

    pub(crate) async fn install_apk_direct(&self, virtual_path: String) -> Result<String, String> {
        let root = self.files_root.clone().ok_or_else(|| {
            "[stage=app.update.native.installApk code=ERR_DATA_DIR_UNAVAILABLE] Host has no app data directory"
                .to_owned()
        })?;
        tokio::task::spawn_blocking(move || {
            let host_path = resolve_apk_host_path(&root, &virtual_path)?;
            platform::install_apk(&host_path)
        })
        .await
        .map_err(|e| format!("[stage=app.update.native.installApk code=ERR_JOIN] {e}"))?
    }
}

#[class]
impl AppUpdateHost {
    /// Open the native App update host bound to the app sandbox data directory.
    pub fn new(sys: System) -> Result<Self, String> {
        let files_root = if let Some(data) = sys.data_dir.as_ref() {
            sys.access
                .authorize_file_with_paths(data, data, &sys.paths, false)
                .map_err(|err| {
                    format!("[stage=app.update.native.init code=ERR_ACCESS_DENIED] {err:?}")
                })?;
            Some(data.join("node-compat").join("files"))
        } else {
            None
        };
        Ok(Self { files_root })
    }

    /// Returns JSON `{"version":"X.Y.Z","build":N}` from OS bundle metadata when available.
    pub fn app_info(&self) -> String {
        platform::app_info_json().unwrap_or_default()
    }

    /// Returns `"granted"`, `"denied"`, or `"unavailable"` for `REQUEST_INSTALL_PACKAGES`.
    pub fn can_request_package_installs(&self) -> String {
        platform::can_request_package_installs()
    }

    /// Opens Android unknown-app-sources permission settings (`false` when unavailable).
    pub async fn open_install_permission_settings(this: Instance<Self>) -> Result<bool, String> {
        let _ = this;
        run_blocking_op(
            "app.update.native.openInstallPermissionSettings",
            platform::open_install_permission_settings,
        )
        .await
    }

    /// Validates a staged `/home/app-updates/<file>.apk` and launches Android's package installer.
    pub async fn install_apk(this: Instance<Self>, virtual_path: String) -> Result<String, String> {
        let root = this
            .with(|host| host.files_root.clone())
            .ok_or_else(|| {
                "[stage=app.update.native.installApk code=ERR_DATA_DIR_UNAVAILABLE] Host has no app data directory"
                    .to_owned()
            })?;
        run_blocking_op("app.update.native.installApk", move || {
            let host_path = resolve_apk_host_path(&root, &virtual_path)?;
            platform::install_apk(&host_path)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_non_apk_and_empty_files() {
        let dir = tempfile::tempdir().unwrap();
        let updates = dir.path().join("home/app-updates");
        std::fs::create_dir_all(&updates).unwrap();

        let traversal =
            resolve_apk_host_path(dir.path(), "/home/app-updates/../secret.apk").unwrap_err();
        assert!(traversal.contains("ERR_INVALID_APK_PATH"));

        let wrong_prefix = resolve_apk_host_path(dir.path(), "/tmp/foo.apk").unwrap_err();
        assert!(wrong_prefix.contains("ERR_INVALID_APK_PATH"));

        let empty_path = updates.join("empty.apk");
        std::fs::write(&empty_path, b"").unwrap();
        let empty_err =
            resolve_apk_host_path(dir.path(), "/home/app-updates/empty.apk").unwrap_err();
        assert!(empty_err.contains("ERR_APK_EMPTY"));

        let bogus_path = updates.join("bogus.apk");
        std::fs::write(&bogus_path, b"not-a-zip").unwrap();
        let magic_err =
            resolve_apk_host_path(dir.path(), "/home/app-updates/bogus.apk").unwrap_err();
        assert!(magic_err.contains("ERR_APK_INVALID_ARCHIVE"));

        let valid_path = updates.join("Super-LOOI-0.3.0.apk");
        std::fs::write(&valid_path, b"PK\x03\x04test-apk-payload").unwrap();
        let ok =
            resolve_apk_host_path(dir.path(), "/home/app-updates/Super-LOOI-0.3.0.apk").unwrap();
        assert_eq!(ok, valid_path);
    }

    #[test]
    fn formats_backend_errors_consistently() {
        assert_eq!(
            format_backend_error(
                "app.update.native.installApk",
                "ERR_NATIVE",
                "ERR_ANDROID_APK_MISSING: Missing file"
            ),
            "[stage=app.update.native.installApk code=ERR_ANDROID_APK_MISSING] Missing file"
        );
    }
}

use nsh_core::prelude::*;

use std::path::{Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/development-plugins.rs"));

pub(crate) fn has_dev_plugins() -> bool {
    option_env!("LOOI_PLUGIN_DEV_URL").is_some()
}

pub(crate) fn bundled_dev_catalog() -> Option<&'static str> {
    bundled_development_catalog()
}

pub(crate) fn bundled_dev_file(digest: &str) -> Option<&'static [u8]> {
    bundled_development_file(digest)
}

pub(crate) async fn development_file(name: &str) -> Result<Vec<u8>, String> {
    let origin = option_env!("LOOI_PLUGIN_DEV_URL").ok_or("plugin.dev: no development server")?;
    let url = format!("{origin}/{name}");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("plugin.dev.fetch: {e:#}"))?
        .bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("plugin.dev.read: {e:#}"))
}

pub(crate) fn stage_file(directory: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    let temp = directory.join(format!("{name}.{}.part", uuid::Uuid::new_v4()));
    let result =
        std::fs::write(&temp, bytes).and_then(|()| std::fs::rename(&temp, directory.join(name)));
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

/// Node-compatible capabilities confined to this NSH surface's data directory.
#[class]
pub struct NodeCompat {
    bridge: quickjs_node_compat::Bridge,
    files: PathBuf,
}

#[class]
impl NodeCompat {
    /// Open the host-chosen app directory. JavaScript never supplies a host path.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("ERR_ACCESS_DENIED: host has no app data directory")?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, true)
            .map_err(|e| format!("ERR_ACCESS_DENIED: {e:?}"))?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, false)
            .map_err(|e| format!("ERR_ACCESS_DENIED: {e:?}"))?;
        let data = data.join("node-compat");
        #[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
        let runner = Some(
            std::sync::Arc::new(crate::linux_shell::LinuxShell::new(&data)?)
                as std::sync::Arc<dyn quickjs_node_compat::shell_runner::ShellRunner>,
        );
        #[cfg(not(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64")))]
        let runner = None;
        Ok(Self {
            files: data.join("files"),
            bridge: quickjs_node_compat::Bridge::with_shell_runner(&data, runner)?,
        })
    }
    pub fn has_development_plugins(&self) -> bool {
        option_env!("LOOI_PLUGIN_DEV_URL").is_some()
    }

    /// Read the initial signed plugin catalog carried by the development host.
    pub fn bundled_development_plugin_catalog(&self) -> Option<String> {
        bundled_development_catalog().map(str::to_owned)
    }

    pub async fn development_plugin_catalog(this: Instance<Self>) -> Result<String, String> {
        let _ = this;
        background(async {
            String::from_utf8(development_file("catalog").await?)
                .map_err(|e| format!("plugin.dev.catalog: {e}"))
        })
        .await
        .map_err(|e| format!("plugin.dev.catalog: {e:?}"))?
    }

    pub async fn stage_development_plugin(
        this: Instance<Self>,
        digest: String,
        tool: bool,
    ) -> Result<(), String> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("plugin.dev.digest: {digest}"));
        }
        let files = this.with(|host| host.files.clone());
        background(async move {
            let bytes = match bundled_development_file(&digest) {
                Some(bytes) => std::borrow::Cow::Borrowed(bytes),
                None => std::borrow::Cow::Owned(development_file(&digest).await?),
            };
            let (directory, name) = if tool {
                (files.join("workspace/.looi-plugin-tools"), digest)
            } else {
                (
                    files.join("home/plugin-packages"),
                    format!("{digest}.nshpkg"),
                )
            };
            stage_file(&directory, &name, &bytes)
                .map_err(|e| format!("plugin.dev.stage {name}: {e}"))
        })
        .await
        .map_err(|e| format!("plugin.dev.stage: {e:?}"))?
    }
    /// Execute a bounded synchronous filesystem, database or utility request.
    pub fn request(&self, request: String) -> String {
        self.bridge.request(&request)
    }
    /// Reserve a native operation before the engine creates an async task.
    pub fn begin(&self, kind: String, request: String) -> Result<String, String> {
        self.bridge.begin(&kind, request)
    }
    /// Await a single-use task ticket on NSH's engine executor.
    pub async fn wait(this: Instance<Self>, ticket: String) -> String {
        let task = this.with(|host| host.bridge.wait(&ticket));
        task.await
    }
    /// Cancel actors and close file, watch and database handles for app teardown.
    pub fn close(&self) {
        self.bridge.close();
    }
}

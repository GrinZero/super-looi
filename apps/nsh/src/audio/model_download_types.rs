//! Serde request/response types and configuration for the native streaming model downloader.

use super::fs_ops::{redact_secrets, statvfs_available_bytes};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Arc, time::Duration};

pub const DEFAULT_DISK_SPACE_MARGIN_BYTES: u64 = 100 * 1024 * 1024;
pub const DEFAULT_STALL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadManifestRequest {
    pub model_id: String,
    pub base_dir: String,
    pub files: Vec<DownloadFileSpec>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFileSpec {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    pub urls: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectModelRequest {
    pub model_id: String,
    pub base_dir: String,
    pub files: Vec<InspectFileSpec>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectFileSpec {
    pub name: String,
    pub size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadState {
    Idle,
    Downloading,
    Verifying,
    Ready,
    Error,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadErrorInfo {
    pub stage: String,
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    pub message: String,
}

impl DownloadErrorInfo {
    pub fn new(
        stage: &str,
        code: &str,
        status_code: Option<u16>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            stage: stage.into(),
            code: code.into(),
            status_code,
            message: redact_secrets(&message.into()),
        }
    }

    pub fn as_bridge_err(&self) -> String {
        format!("{}:{}:{}", self.stage, self.code, self.message)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressSnapshot {
    pub state: DownloadState,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub current_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verify_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<DownloadErrorInfo>,
}

impl Default for DownloadProgressSnapshot {
    fn default() -> Self {
        Self {
            state: DownloadState::Idle,
            downloaded_bytes: 0,
            total_bytes: 0,
            current_file: String::new(),
            download_ms: None,
            verify_ms: None,
            error: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedFileStatus {
    pub name: String,
    pub size: u64,
    pub ready: bool,
    pub part_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectModelSnapshot {
    pub model_id: String,
    pub state: String,
    pub installed_bytes: u64,
    pub total_bytes: u64,
    pub missing_bytes: u64,
    pub files: Vec<InspectedFileStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<DownloadErrorInfo>,
}

pub type DiskSpaceFn = Arc<dyn Fn(&Path) -> Result<u64, DownloadErrorInfo> + Send + Sync>;

#[derive(Clone)]
pub struct DownloaderConfig {
    pub disk_space_margin_bytes: u64,
    pub stall_timeout: Duration,
    pub disk_space_fn: DiskSpaceFn,
}

impl Default for DownloaderConfig {
    fn default() -> Self {
        Self {
            disk_space_margin_bytes: DEFAULT_DISK_SPACE_MARGIN_BYTES,
            stall_timeout: DEFAULT_STALL_TIMEOUT,
            disk_space_fn: Arc::new(statvfs_available_bytes),
        }
    }
}

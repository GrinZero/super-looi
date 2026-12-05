//! Native streaming model downloader manager: lifecycle, polling, cancellation, and deletion.

use super::sha256;
#[path = "model_download_fs.rs"]
mod fs_ops;
#[path = "model_download_types.rs"]
pub mod types;
#[path = "model_download_worker.rs"]
mod worker;

use fs_ops::{
    inspect_model_dir_snapshot, remove_dir_if_exists, resolve_sandbox_path, validate_single_segment,
};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
};
use tokio::sync::{mpsc, watch};
use types::{
    DownloadErrorInfo, DownloadFileSpec, DownloadManifestRequest, DownloadProgressSnapshot,
    DownloadState, DownloaderConfig,
};
use worker::execute_download_job;

pub(super) struct JobEntry {
    snapshot: DownloadProgressSnapshot,
    final_dir: Option<PathBuf>,
    cancel_flag: Option<Arc<AtomicBool>>,
    cancel_tx: Option<watch::Sender<bool>>,
    running: bool,
}

pub(super) struct SharedState {
    pub(super) jobs: Mutex<HashMap<String, JobEntry>>,
    pub(super) deleting_dirs: Mutex<HashSet<PathBuf>>,
    pub(super) cv: Condvar,
}

pub(super) struct DownloadTask {
    pub(super) model_id: String,
    pub(super) base_dir: PathBuf,
    pub(super) files: Vec<DownloadFileSpec>,
    pub(super) cancel_flag: Arc<AtomicBool>,
    pub(super) cancel_rx: watch::Receiver<bool>,
    pub(super) config: DownloaderConfig,
    pub(super) shared: Arc<SharedState>,
}

/// Manages background streaming downloads, progress polling, cancellation, and directory lifecycle.
pub struct ModelDownloadManager {
    node_compat_files_dir: PathBuf,
    config: DownloaderConfig,
    shared: Arc<SharedState>,
    worker_tx: Mutex<Option<mpsc::UnboundedSender<DownloadTask>>>,
    worker_thread: Mutex<Option<JoinHandle<()>>>,
}

impl ModelDownloadManager {
    pub fn new(node_compat_files_dir: PathBuf) -> Self {
        Self::with_config(node_compat_files_dir, DownloaderConfig::default())
    }

    pub fn with_config(node_compat_files_dir: PathBuf, config: DownloaderConfig) -> Self {
        Self {
            node_compat_files_dir,
            config,
            shared: Arc::new(SharedState {
                jobs: Mutex::new(HashMap::new()),
                deleting_dirs: Mutex::new(HashSet::new()),
                cv: Condvar::new(),
            }),
            worker_tx: Mutex::new(None),
            worker_thread: Mutex::new(None),
        }
    }

    pub fn start_model_download(&self, request_json: &str) -> Result<(), String> {
        let req: DownloadManifestRequest = serde_json::from_str(request_json).map_err(|e| {
            DownloadErrorInfo::new("model.download", "ERR_INVALID_REQUEST", None, e.to_string())
                .as_bridge_err()
        })?;
        validate_single_segment(&req.model_id, "modelId", "model.download")
            .map_err(|e| e.as_bridge_err())?;
        if req.files.is_empty() {
            return Err(DownloadErrorInfo::new(
                "model.download",
                "ERR_INVALID_REQUEST",
                None,
                "Manifest files must not be empty",
            )
            .as_bridge_err());
        }
        for file in &req.files {
            validate_single_segment(&file.name, "file name", "model.download")
                .map_err(|e| e.as_bridge_err())?;
            if file.urls.is_empty() || file.urls.iter().any(|u| u.trim().is_empty()) {
                return Err(DownloadErrorInfo::new(
                    "model.download",
                    "ERR_INVALID_REQUEST",
                    None,
                    format!("File {} must provide at least one non-empty URL", file.name),
                )
                .as_bridge_err());
            }
            if file.sha256.len() != 64 || !file.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(DownloadErrorInfo::new(
                    "model.download",
                    "ERR_INVALID_REQUEST",
                    None,
                    format!("File {} has invalid SHA-256 digest", file.name),
                )
                .as_bridge_err());
            }
        }
        let base_dir =
            resolve_sandbox_path(&req.base_dir, &self.node_compat_files_dir, "model.download")
                .map_err(|e| e.as_bridge_err())?;
        let final_dir = base_dir.join(&req.model_id);
        let total_bytes: u64 = req.files.iter().map(|f| f.size).sum();
        let current_file = req.files[0].name.clone();

        {
            let mut deleting = self
                .shared
                .deleting_dirs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            while deleting.contains(&final_dir) {
                deleting = self
                    .shared
                    .cv
                    .wait(deleting)
                    .unwrap_or_else(|e| e.into_inner());
            }
        }

        let (cancel_flag, cancel_rx) = {
            let mut jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = jobs.get(&req.model_id)
                && existing.running
            {
                return Ok(());
            }
            let flag = Arc::new(AtomicBool::new(false));
            let (cancel_tx, cancel_rx) = watch::channel(false);
            jobs.insert(
                req.model_id.clone(),
                JobEntry {
                    snapshot: DownloadProgressSnapshot {
                        state: DownloadState::Downloading,
                        downloaded_bytes: 0,
                        total_bytes,
                        current_file,
                        download_ms: None,
                        verify_ms: None,
                        error: None,
                    },
                    final_dir: Some(final_dir),
                    cancel_flag: Some(flag.clone()),
                    cancel_tx: Some(cancel_tx),
                    running: true,
                },
            );
            (flag, cancel_rx)
        };

        let task = DownloadTask {
            model_id: req.model_id.clone(),
            base_dir,
            files: req.files,
            cancel_flag,
            cancel_rx,
            config: self.config.clone(),
            shared: self.shared.clone(),
        };
        if let Err(err) = self.dispatch_task(task) {
            let mut jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = jobs.get_mut(&req.model_id) {
                entry.running = false;
                entry.snapshot.state = DownloadState::Error;
                entry.snapshot.error = Some(err.clone());
            }
            self.shared.cv.notify_all();
            return Err(err.as_bridge_err());
        }
        Ok(())
    }

    pub fn poll_model_download(&self, model_id: &str) -> String {
        let jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let snap = jobs
            .get(model_id)
            .map(|entry| entry.snapshot.clone())
            .unwrap_or_default();
        serde_json::to_string(&snap).unwrap_or_else(|_| {
            r#"{"state":"error","downloadedBytes":0,"totalBytes":0,"currentFile":"","error":{"stage":"model.download","code":"ERR_SERIALIZE","message":"Failed to serialize download snapshot"}}"#.into()
        })
    }

    pub fn cancel_model_download(&self, model_id: &str) -> Result<(), String> {
        let mut jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = jobs.get_mut(model_id)
            && entry.running
        {
            if let Some(flag) = &entry.cancel_flag {
                flag.store(true, Ordering::Release);
            }
            if let Some(tx) = &entry.cancel_tx {
                let _ = tx.send(true);
            }
            while jobs.get(model_id).is_some_and(|e| e.running) {
                jobs = self.shared.cv.wait(jobs).unwrap_or_else(|e| e.into_inner());
            }
        }
        Ok(())
    }

    pub fn inspect_model_dir(&self, request_json: &str) -> String {
        let active_job = serde_json::from_str::<serde_json::Value>(request_json)
            .ok()
            .and_then(|v| v.get("modelId")?.as_str().map(str::to_string))
            .and_then(|id| {
                let jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
                jobs.get(&id)
                    .map(|j| (j.snapshot.state, j.snapshot.error.clone()))
            });
        let snap =
            inspect_model_dir_snapshot(request_json, &self.node_compat_files_dir, active_job);
        serde_json::to_string(&snap).unwrap_or_else(|_| {
            r#"{"modelId":"","state":"error","installedBytes":0,"totalBytes":0,"missingBytes":0,"files":[],"error":{"stage":"model.inspect","code":"ERR_SERIALIZE","message":"Failed to serialize inspection snapshot"}}"#.into()
        })
    }

    pub fn delete_model_dir(&self, virtual_dir: &str) -> Result<(), String> {
        let final_dir =
            resolve_sandbox_path(virtual_dir, &self.node_compat_files_dir, "model.delete")
                .map_err(|e| e.as_bridge_err())?;
        let model_id = final_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if model_id.is_empty() {
            return Err(DownloadErrorInfo::new(
                "model.delete",
                "ERR_INVALID_PATH",
                None,
                "Target model directory is empty",
            )
            .as_bridge_err());
        }
        let stage_dir = final_dir
            .parent()
            .map(|p| p.join(".staging").join(&model_id));

        {
            let mut deleting = self
                .shared
                .deleting_dirs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            while deleting.contains(&final_dir) {
                deleting = self
                    .shared
                    .cv
                    .wait(deleting)
                    .unwrap_or_else(|e| e.into_inner());
            }
            deleting.insert(final_dir.clone());
        }
        let _guard = DeleteGuard {
            dir: final_dir.clone(),
            shared: self.shared.clone(),
        };

        {
            let mut jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<String> = jobs
                .iter()
                .filter(|(id, entry)| {
                    *id == &model_id || entry.final_dir.as_ref() == Some(&final_dir)
                })
                .map(|(id, _)| id.clone())
                .collect();
            for key in &keys {
                if let Some(entry) = jobs.get(key)
                    && entry.running
                {
                    if let Some(flag) = &entry.cancel_flag {
                        flag.store(true, Ordering::Release);
                    }
                    if let Some(tx) = &entry.cancel_tx {
                        let _ = tx.send(true);
                    }
                }
            }
            for key in &keys {
                while jobs.get(key).is_some_and(|e| e.running) {
                    jobs = self.shared.cv.wait(jobs).unwrap_or_else(|e| e.into_inner());
                }
                jobs.remove(key);
            }
        }

        remove_dir_if_exists(&final_dir, "model.delete").map_err(|e| e.as_bridge_err())?;
        if let Some(stage) = stage_dir {
            remove_dir_if_exists(&stage, "model.delete").map_err(|e| e.as_bridge_err())?;
        }
        Ok(())
    }

    fn dispatch_task(&self, task: DownloadTask) -> Result<(), DownloadErrorInfo> {
        let mut tx_guard = self.worker_tx.lock().unwrap_or_else(|e| e.into_inner());
        if tx_guard.is_none() {
            let (tx, mut rx) = mpsc::unbounded_channel::<DownloadTask>();
            let handle = thread::Builder::new()
                .name("looi-model-dl".into())
                .spawn(move || {
                    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    else {
                        return;
                    };
                    rt.block_on(async move {
                        let mut handles = Vec::new();
                        while let Some(job) = rx.recv().await {
                            handles.retain(|h: &tokio::task::JoinHandle<()>| !h.is_finished());
                            handles.push(tokio::spawn(execute_download_job(job)));
                        }
                        for h in handles {
                            let _ = h.await;
                        }
                    });
                })
                .map_err(|e| {
                    DownloadErrorInfo::new(
                        "model.download",
                        "ERR_THREAD_SPAWN",
                        None,
                        format!("Failed to start downloader thread: {e}"),
                    )
                })?;
            *tx_guard = Some(tx);
            *self.worker_thread.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
        }
        tx_guard.as_ref().unwrap().send(task).map_err(|_| {
            DownloadErrorInfo::new(
                "model.download",
                "ERR_WORKER_STOPPED",
                None,
                "Model downloader worker stopped",
            )
        })
    }
}

impl Drop for ModelDownloadManager {
    fn drop(&mut self) {
        {
            let jobs = self.shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
            for entry in jobs.values() {
                if let Some(flag) = &entry.cancel_flag {
                    flag.store(true, Ordering::Release);
                }
                if let Some(tx) = &entry.cancel_tx {
                    let _ = tx.send(true);
                }
            }
        }
        self.worker_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(handle) = self
            .worker_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = handle.join();
        }
    }
}

struct DeleteGuard {
    dir: PathBuf,
    shared: Arc<SharedState>,
}

impl Drop for DeleteGuard {
    fn drop(&mut self) {
        if let Ok(mut deleting) = self.shared.deleting_dirs.lock() {
            deleting.remove(&self.dir);
            self.shared.cv.notify_all();
        }
    }
}

#[cfg(test)]
#[path = "model_download_tests.rs"]
mod tests;

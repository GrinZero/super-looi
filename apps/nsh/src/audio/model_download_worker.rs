//! Async HTTP streaming download, Range resume, stall timeout, fallback mirrors, and SHA-256 verification.

use super::{
    DownloadTask, SharedState,
    fs_ops::{commit_staging_swap, file_size_if_exists, redact_secrets},
    sha256::Sha256,
    types::{DownloadErrorInfo, DownloadFileSpec, DownloadProgressSnapshot, DownloadState},
};
use reqwest::{Client, StatusCode, header};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::watch;

struct PreparedFile {
    spec: DownloadFileSpec,
    already_installed: bool,
    installed_source: Option<PathBuf>,
    part_bytes: u64,
}

enum JobOutcome {
    Cancelled,
    Failed(DownloadErrorInfo),
}

impl From<DownloadErrorInfo> for JobOutcome {
    fn from(err: DownloadErrorInfo) -> Self {
        Self::Failed(err)
    }
}

pub(super) async fn execute_download_job(task: DownloadTask) {
    let model_id = task.model_id.clone();
    let shared = task.shared.clone();
    let result = run_job_inner(&task).await;

    let mut jobs = shared.jobs.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = jobs.get_mut(&model_id) {
        entry.running = false;
        match result {
            Ok((download_ms, verify_ms)) => {
                entry.snapshot.state = DownloadState::Ready;
                entry.snapshot.downloaded_bytes = entry.snapshot.total_bytes;
                entry.snapshot.download_ms = Some(download_ms);
                entry.snapshot.verify_ms = Some(verify_ms);
                entry.snapshot.current_file.clear();
                entry.snapshot.error = None;
            }
            Err(JobOutcome::Cancelled) => {
                entry.snapshot.state = DownloadState::Cancelled;
                entry.snapshot.error = None;
            }
            Err(JobOutcome::Failed(err)) => {
                entry.snapshot.state = DownloadState::Error;
                entry.snapshot.error = Some(err);
            }
        }
    }
    shared.cv.notify_all();
}

fn check_cancelled(flag: &AtomicBool) -> Result<(), JobOutcome> {
    if flag.load(Ordering::Acquire) {
        Err(JobOutcome::Cancelled)
    } else {
        Ok(())
    }
}

async fn run_job_inner(task: &DownloadTask) -> Result<(u64, u64), JobOutcome> {
    check_cancelled(&task.cancel_flag)?;
    let final_dir = task.base_dir.join(&task.model_id);
    let stage_dir = task.base_dir.join(".staging").join(&task.model_id);

    let prepared = prepare_files(&task.files, &final_dir, &stage_dir, &task.cancel_flag).await?;
    check_cancelled(&task.cancel_flag)?;

    let initial_bytes: u64 = prepared
        .iter()
        .map(|p| {
            if p.already_installed {
                p.spec.size
            } else {
                p.part_bytes
            }
        })
        .sum();
    let total_bytes: u64 = task.files.iter().map(|f| f.size).sum();
    let missing_bytes = total_bytes.saturating_sub(initial_bytes);

    update_snapshot(&task.shared, &task.model_id, |s| {
        s.downloaded_bytes = initial_bytes.min(s.total_bytes);
    });

    let available = (task.config.disk_space_fn)(&task.base_dir)?;
    let required = missing_bytes.saturating_add(task.config.disk_space_margin_bytes);
    if available < required {
        return Err(DownloadErrorInfo::new(
            "model.disk_space",
            "ERR_INSUFFICIENT_DISK_SPACE",
            None,
            format!(
                "Insufficient disk space: need {:.1} MB ({:.1} MB model + {:.1} MB margin), available {:.1} MB",
                required as f64 / (1024.0 * 1024.0),
                missing_bytes as f64 / (1024.0 * 1024.0),
                task.config.disk_space_margin_bytes as f64 / (1024.0 * 1024.0),
                available as f64 / (1024.0 * 1024.0),
            ),
        )
        .into());
    }

    fs::create_dir_all(&stage_dir).map_err(|e| {
        DownloadErrorInfo::new("model.download", "ERR_FILESYSTEM", None, e.to_string())
    })?;

    let client = Client::builder()
        .user_agent("super-looi/1.0")
        .connect_timeout(task.config.stall_timeout)
        .build()
        .map_err(|e| {
            DownloadErrorInfo::new("model.download", "ERR_HTTP_CLIENT", None, e.to_string())
        })?;

    let (mut total_download_ms, mut total_verify_ms): (u64, u64) = (0, 0);
    for item in &prepared {
        check_cancelled(&task.cancel_flag)?;
        let staged_path = stage_dir.join(&item.spec.name);
        let part_path = stage_dir.join(format!("{}.part", item.spec.name));
        update_snapshot(&task.shared, &task.model_id, |s| {
            s.state = DownloadState::Downloading;
            s.current_file = item.spec.name.clone();
        });

        if item.already_installed {
            if !staged_path.exists()
                && let Some(src) = &item.installed_source
            {
                fs::copy(src, &staged_path).map_err(|e| {
                    DownloadErrorInfo::new("model.download", "ERR_FILESYSTEM", None, e.to_string())
                })?;
            }
            continue;
        }

        if item.part_bytes < item.spec.size {
            let d_start = Instant::now();
            download_with_fallback(&client, &item.spec, &part_path, item.part_bytes, task).await?;
            total_download_ms += d_start.elapsed().as_millis() as u64;
        }
        check_cancelled(&task.cancel_flag)?;

        update_snapshot(&task.shared, &task.model_id, |s| {
            s.state = DownloadState::Verifying;
        });
        let v_start = Instant::now();
        verify_part_file(&item.spec, &part_path, &task.cancel_flag).await?;
        total_verify_ms += v_start.elapsed().as_millis() as u64;
        check_cancelled(&task.cancel_flag)?;

        fs::rename(&part_path, &staged_path)
            .map_err(|e| verify_err("ERR_FILESYSTEM", e.to_string()))?;
    }

    check_cancelled(&task.cancel_flag)?;
    commit_staging_swap(&task.model_id, &task.base_dir, &stage_dir, &final_dir)?;
    Ok((total_download_ms, total_verify_ms))
}

fn verify_err(code: &str, msg: impl Into<String>) -> DownloadErrorInfo {
    DownloadErrorInfo::new("model.verify", code, None, msg)
}

async fn prepare_files(
    files: &[DownloadFileSpec],
    final_dir: &Path,
    stage_dir: &Path,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<Vec<PreparedFile>, JobOutcome> {
    let mut out = Vec::with_capacity(files.len());
    for spec in files {
        check_cancelled(cancel_flag)?;
        let mut installed_source = None;
        for candidate in [final_dir.join(&spec.name), stage_dir.join(&spec.name)] {
            if file_size_if_exists(&candidate) == Some(spec.size) {
                let path_clone = candidate.clone();
                let flag_clone = cancel_flag.clone();
                let hash = tokio::task::spawn_blocking(move || {
                    Sha256::hash_file(&path_clone, Some(&flag_clone))
                })
                .await
                .map_err(|_| verify_err("ERR_VERIFY_TASK", "Verify task aborted"))?;
                match hash {
                    Ok(digest) if digest.eq_ignore_ascii_case(&spec.sha256) => {
                        installed_source = Some(candidate);
                        break;
                    }
                    Ok(_) if candidate.starts_with(stage_dir) => {
                        let _ = fs::remove_file(&candidate);
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                        return Err(JobOutcome::Cancelled);
                    }
                    _ => {}
                }
            }
        }
        if let Some(src) = installed_source {
            out.push(PreparedFile {
                spec: spec.clone(),
                already_installed: true,
                installed_source: Some(src),
                part_bytes: spec.size,
            });
            continue;
        }
        let part_path = stage_dir.join(format!("{}.part", spec.name));
        let mut part_bytes = file_size_if_exists(&part_path).unwrap_or(0);
        if part_bytes > spec.size {
            let _ = fs::remove_file(&part_path);
            part_bytes = 0;
        }
        out.push(PreparedFile {
            spec: spec.clone(),
            already_installed: false,
            installed_source: None,
            part_bytes,
        });
    }
    Ok(out)
}

async fn download_with_fallback(
    client: &Client,
    spec: &DownloadFileSpec,
    part_path: &Path,
    initial_bytes: u64,
    task: &DownloadTask,
) -> Result<(), JobOutcome> {
    let mut last_err: Option<DownloadErrorInfo> = None;
    for (idx, url) in spec.urls.iter().enumerate() {
        check_cancelled(&task.cancel_flag)?;
        let resume_from = if idx == 0 {
            initial_bytes
        } else {
            file_size_if_exists(part_path).unwrap_or(0).min(spec.size)
        };
        match download_from_url(client, spec, url, part_path, resume_from, task).await {
            Ok(()) => return Ok(()),
            Err(JobOutcome::Cancelled) => return Err(JobOutcome::Cancelled),
            Err(JobOutcome::Failed(err)) => last_err = Some(err),
        }
    }
    Err(JobOutcome::Failed(last_err.unwrap_or_else(|| {
        DownloadErrorInfo::new(
            "model.download",
            "ERR_NO_URLS",
            None,
            format!("No download URLs configured for {}", spec.name),
        )
    })))
}

async fn download_from_url(
    client: &Client,
    spec: &DownloadFileSpec,
    url: &str,
    part_path: &Path,
    mut existing_bytes: u64,
    task: &DownloadTask,
) -> Result<(), JobOutcome> {
    if existing_bytes >= spec.size {
        return Ok(());
    }
    let mut req = client.get(url);
    if existing_bytes > 0 {
        req = req.header(header::RANGE, format!("bytes={existing_bytes}-"));
    }
    let mut cancel_rx = task.cancel_rx.clone();
    let mut response = await_with_stall_and_cancel(
        req.send(),
        task.config.stall_timeout,
        &task.cancel_flag,
        &mut cancel_rx,
        &spec.name,
    )
    .await?
    .map_err(|e| {
        DownloadErrorInfo::new(
            "model.download",
            "ERR_NETWORK_REQUEST",
            e.status().map(|s| s.as_u16()),
            e.to_string(),
        )
    })?;

    let status = response.status();
    if !status.is_success() {
        return Err(DownloadErrorInfo::new(
            "model.download",
            &format!("HTTP_{}", status.as_u16()),
            Some(status.as_u16()),
            format!(
                "Failed to download {} from {}: HTTP {}",
                spec.name,
                redact_secrets(url),
                status.as_u16()
            ),
        )
        .into());
    }

    let mut append = false;
    if existing_bytes > 0 {
        if status == StatusCode::PARTIAL_CONTENT {
            if let Some(cr) = response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                && let Some(start) = parse_content_range_start(cr)
                && start != existing_bytes
            {
                return Err(DownloadErrorInfo::new(
                    "model.download",
                    "ERR_RANGE_MISMATCH",
                    Some(status.as_u16()),
                    format!(
                        "Expected Content-Range starting at {existing_bytes}, got {start} for {}",
                        spec.name
                    ),
                )
                .into());
            }
            append = true;
        } else {
            let reset_bytes = existing_bytes;
            existing_bytes = 0;
            let _ = existing_bytes;
            update_snapshot(&task.shared, &task.model_id, |s| {
                s.downloaded_bytes = s.downloaded_bytes.saturating_sub(reset_bytes);
            });
        }
    }

    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(part_path)
        .map_err(|e| {
            DownloadErrorInfo::new("model.download", "ERR_FILESYSTEM", None, e.to_string())
        })?;

    loop {
        let chunk_res = await_with_stall_and_cancel(
            response.chunk(),
            task.config.stall_timeout,
            &task.cancel_flag,
            &mut cancel_rx,
            &spec.name,
        )
        .await?
        .map_err(|e| {
            DownloadErrorInfo::new(
                "model.download",
                "ERR_STREAM_READ",
                e.status().map(|s| s.as_u16()),
                e.to_string(),
            )
        })?;
        let Some(chunk) = chunk_res else {
            break;
        };
        check_cancelled(&task.cancel_flag)?;
        if !chunk.is_empty() {
            file.write_all(&chunk).map_err(|e| {
                DownloadErrorInfo::new("model.download", "ERR_FILESYSTEM", None, e.to_string())
            })?;
            let len = chunk.len() as u64;
            update_snapshot(&task.shared, &task.model_id, |s| {
                s.downloaded_bytes = s.downloaded_bytes.saturating_add(len).min(s.total_bytes);
            });
        }
    }
    file.flush().map_err(|e| {
        DownloadErrorInfo::new("model.download", "ERR_FILESYSTEM", None, e.to_string())
    })?;
    Ok(())
}

async fn await_with_stall_and_cancel<F, T>(
    fut: F,
    stall_timeout: Duration,
    cancel_flag: &AtomicBool,
    cancel_rx: &mut watch::Receiver<bool>,
    file_name: &str,
) -> Result<T, JobOutcome>
where
    F: std::future::Future<Output = T>,
{
    if cancel_flag.load(Ordering::Acquire) || *cancel_rx.borrow() {
        return Err(JobOutcome::Cancelled);
    }
    tokio::pin!(fut);
    let sleep = tokio::time::sleep(stall_timeout);
    tokio::pin!(sleep);
    tokio::select! {
        biased;
        _ = wait_cancel(cancel_rx) => Err(JobOutcome::Cancelled),
        val = &mut fut => Ok(val),
        _ = &mut sleep => Err(DownloadErrorInfo::new(
            "model.download",
            "ERR_DOWNLOAD_STALL",
            None,
            format!("Download stalled for {} ms on {file_name}", stall_timeout.as_millis()),
        ).into()),
    }
}

async fn wait_cancel(cancel_rx: &mut watch::Receiver<bool>) {
    while !*cancel_rx.borrow() {
        if cancel_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn verify_part_file(
    spec: &DownloadFileSpec,
    part_path: &Path,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<(), JobOutcome> {
    let actual_size = fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);
    if actual_size != spec.size {
        let _ = fs::remove_file(part_path);
        return Err(verify_err(
            "ERR_SIZE_MISMATCH",
            format!(
                "Size mismatch for {}: expected {} bytes, got {actual_size}",
                spec.name, spec.size
            ),
        )
        .into());
    }
    let path_clone = part_path.to_path_buf();
    let flag_clone = cancel_flag.clone();
    let digest =
        tokio::task::spawn_blocking(move || Sha256::hash_file(&path_clone, Some(&flag_clone)))
            .await
            .map_err(|_| verify_err("ERR_VERIFY_TASK", "Verify task aborted"))?
            .map_err(|e| {
                if e.kind() == io::ErrorKind::Interrupted {
                    JobOutcome::Cancelled
                } else {
                    let _ = fs::remove_file(part_path);
                    JobOutcome::Failed(verify_err("ERR_VERIFY_HASH", e.to_string()))
                }
            })?;
    if !digest.eq_ignore_ascii_case(&spec.sha256) {
        let _ = fs::remove_file(part_path);
        return Err(verify_err(
            "ERR_SHA256_MISMATCH",
            format!(
                "SHA-256 mismatch for {}: expected {}, got {digest}",
                spec.name, spec.sha256
            ),
        )
        .into());
    }
    Ok(())
}

fn parse_content_range_start(header_val: &str) -> Option<u64> {
    let rest = header_val.trim().strip_prefix("bytes")?.trim_start();
    let dash = rest.find('-')?;
    rest[..dash].parse::<u64>().ok()
}

fn update_snapshot(
    shared: &Arc<SharedState>,
    model_id: &str,
    mutate: impl FnOnce(&mut DownloadProgressSnapshot),
) {
    if let Ok(mut jobs) = shared.jobs.lock()
        && let Some(entry) = jobs.get_mut(model_id)
    {
        mutate(&mut entry.snapshot);
    }
}

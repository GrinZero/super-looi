//! Sandbox path resolution, libc::statvfs disk check, directory inspection, atomic staging swap, and secret redaction.

use super::types::{
    DownloadErrorInfo, DownloadState, InspectModelRequest, InspectModelSnapshot,
    InspectedFileStatus,
};
use std::{
    ffi::CString,
    fs, io,
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub fn statvfs_available_bytes(path: &Path) -> Result<u64, DownloadErrorInfo> {
    #[cfg(unix)]
    {
        let probe = path
            .ancestors()
            .find(|p| !p.as_os_str().is_empty() && p.exists())
            .unwrap_or_else(|| Path::new("/"));
        let c_path = CString::new(probe.to_string_lossy().as_bytes()).map_err(|e| {
            DownloadErrorInfo::new(
                "model.disk_space",
                "ERR_DISK_SPACE_CHECK",
                None,
                e.to_string(),
            )
        })?;
        let mut vfs: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut vfs) };
        if rc != 0 {
            return Err(DownloadErrorInfo::new(
                "model.disk_space",
                "ERR_DISK_SPACE_CHECK",
                None,
                format!("statvfs failed: {}", io::Error::last_os_error()),
            ));
        }
        let block_size = if vfs.f_frsize > 0 {
            u128::from(vfs.f_frsize)
        } else {
            u128::from(vfs.f_bsize)
        };
        let avail = u128::from(vfs.f_bavail).saturating_mul(block_size);
        Ok(u64::try_from(avail).unwrap_or(u64::MAX))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err(DownloadErrorInfo::new(
            "model.disk_space",
            "ERR_DISK_SPACE_CHECK",
            None,
            "statvfs requires Unix",
        ))
    }
}

pub fn resolve_sandbox_path(
    raw: &str,
    node_compat_files_dir: &Path,
    stage: &str,
) -> Result<PathBuf, DownloadErrorInfo> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return Err(DownloadErrorInfo::new(
            stage,
            "ERR_INVALID_PATH",
            None,
            "Invalid sandbox model path",
        ));
    }
    let mut rel = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(part) => rel.push(part),
            Component::ParentDir | Component::Prefix(_) => {
                return Err(DownloadErrorInfo::new(
                    stage,
                    "ERR_INVALID_PATH",
                    None,
                    "Path traversal '..' is not allowed in model path",
                ));
            }
        }
    }
    if trimmed == "/home" || trimmed.starts_with("/home/") {
        return Ok(node_compat_files_dir.join(rel));
    }
    Ok(PathBuf::from(trimmed))
}

pub fn validate_single_segment(
    value: &str,
    label: &str,
    stage: &str,
) -> Result<(), DownloadErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed != value
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err(DownloadErrorInfo::new(
            stage,
            "ERR_INVALID_PATH",
            None,
            format!("Invalid {label}"),
        ));
    }
    Ok(())
}

pub fn file_size_if_exists(path: &Path) -> Option<u64> {
    let meta = fs::metadata(path).ok()?;
    meta.is_file().then_some(meta.len())
}

pub fn remove_dir_if_exists(path: &Path, stage: &str) -> Result<(), DownloadErrorInfo> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(DownloadErrorInfo::new(
            stage,
            "ERR_FILESYSTEM",
            None,
            e.to_string(),
        )),
    }
}

pub fn commit_staging_swap(
    model_id: &str,
    base_dir: &Path,
    stage_dir: &Path,
    final_dir: &Path,
) -> Result<(), DownloadErrorInfo> {
    if !final_dir.exists() {
        return fs::rename(stage_dir, final_dir).map_err(|e| {
            DownloadErrorInfo::new("model.verify", "ERR_STAGING_SWAP", None, e.to_string())
        });
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let backup_dir = base_dir
        .join(".staging")
        .join(format!("{model_id}.backup-{nanos}"));
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    fs::rename(final_dir, &backup_dir).map_err(|e| {
        DownloadErrorInfo::new("model.verify", "ERR_STAGING_SWAP", None, e.to_string())
    })?;
    if let Err(e) = fs::rename(stage_dir, final_dir) {
        let _ = fs::rename(&backup_dir, final_dir);
        return Err(DownloadErrorInfo::new(
            "model.verify",
            "ERR_STAGING_SWAP",
            None,
            e.to_string(),
        ));
    }
    let _ = fs::remove_dir_all(&backup_dir);
    Ok(())
}

pub fn inspect_model_dir_snapshot(
    request_json: &str,
    node_compat_files_dir: &Path,
    active_job: Option<(DownloadState, Option<DownloadErrorInfo>)>,
) -> InspectModelSnapshot {
    let err_snap = |model_id: String, err: DownloadErrorInfo| InspectModelSnapshot {
        model_id,
        state: "error".into(),
        installed_bytes: 0,
        total_bytes: 0,
        missing_bytes: 0,
        files: Vec::new(),
        error: Some(err),
    };
    let req: InspectModelRequest = match serde_json::from_str(request_json) {
        Ok(v) => v,
        Err(e) => {
            return err_snap(
                String::new(),
                DownloadErrorInfo::new("model.inspect", "ERR_INVALID_REQUEST", None, e.to_string()),
            );
        }
    };
    if let Err(e) = validate_single_segment(&req.model_id, "modelId", "model.inspect") {
        return err_snap(req.model_id, e);
    }
    let base_dir = match resolve_sandbox_path(&req.base_dir, node_compat_files_dir, "model.inspect")
    {
        Ok(dir) => dir,
        Err(e) => return err_snap(req.model_id, e),
    };
    let final_dir = base_dir.join(&req.model_id);
    let stage_dir = base_dir.join(".staging").join(&req.model_id);
    let mut files = Vec::with_capacity(req.files.len());
    let mut installed_bytes = 0u64;
    let mut total_bytes = 0u64;
    for file in &req.files {
        if let Err(e) = validate_single_segment(&file.name, "file name", "model.inspect") {
            return err_snap(req.model_id, e);
        }
        total_bytes = total_bytes.saturating_add(file.size);
        let ready = file_size_if_exists(&final_dir.join(&file.name)) == Some(file.size);
        let part_bytes = if ready {
            0
        } else {
            let raw_part = file_size_if_exists(&stage_dir.join(&file.name))
                .or_else(|| file_size_if_exists(&stage_dir.join(format!("{}.part", file.name))))
                .unwrap_or(0);
            raw_part.min(file.size)
        };
        installed_bytes =
            installed_bytes.saturating_add(if ready { file.size } else { part_bytes });
        files.push(InspectedFileStatus {
            name: file.name.clone(),
            size: file.size,
            ready,
            part_bytes,
        });
    }
    let missing_bytes = total_bytes.saturating_sub(installed_bytes);
    let (active_state, last_error) = active_job
        .map(|(s, e)| (Some(s), e))
        .unwrap_or((None, None));
    let state = match active_state {
        Some(DownloadState::Downloading) => "downloading",
        Some(DownloadState::Verifying) => "verifying",
        _ if !files.is_empty() && files.iter().all(|f| f.ready) => "ready",
        _ if installed_bytes > 0 => "partial",
        _ => "not_installed",
    };
    InspectModelSnapshot {
        model_id: req.model_id,
        state: state.into(),
        installed_bytes,
        total_bytes,
        missing_bytes,
        files,
        error: last_error,
    }
}

pub fn redact_secrets(input: &str) -> String {
    let mut out = input.to_string();
    for marker in ["http://", "https://"] {
        let mut from = 0usize;
        while let Some(rel) = out[from..].find(marker) {
            let start = from + rel + marker.len();
            let rest = &out[start..];
            let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            if let Some(at) = rest[..end].find('@')
                && rest[..at].contains(':')
            {
                out.replace_range(start..start + at, "[redacted]:[redacted]");
                from = start + "[redacted]:[redacted]".len();
                continue;
            }
            from = start;
        }
    }
    for key in [
        "token=",
        "key=",
        "api_key=",
        "apikey=",
        "secret=",
        "auth=",
        "sig=",
        "signature=",
        "password=",
    ] {
        let mut idx = 0usize;
        while idx < out.len() {
            let Some(found) = out[idx..].to_ascii_lowercase().find(key) else {
                break;
            };
            let pos = idx + found;
            if pos == 0 || !matches!(out.as_bytes()[pos - 1], b'?' | b'&') {
                idx = pos + key.len();
                continue;
            }
            let val_start = pos + key.len();
            let val_end = out[val_start..]
                .find(['&', '#', ' ', '\t', '\r', '\n'])
                .map(|o| val_start + o)
                .unwrap_or(out.len());
            out.replace_range(val_start..val_end, "[redacted]");
            idx = val_start + "[redacted]".len();
        }
    }
    let mut idx = 0usize;
    while idx < out.len() {
        let Some(found) = out[idx..].to_ascii_lowercase().find("bearer ") else {
            break;
        };
        let val_start = idx + found + "bearer ".len();
        let val_end = out[val_start..]
            .find([' ', '\t', '\r', '\n', '"', '\''])
            .map(|o| val_start + o)
            .unwrap_or(out.len());
        if val_end > val_start {
            out.replace_range(val_start..val_end, "[redacted]");
            idx = val_start + "[redacted]".len();
        } else {
            idx = val_start;
        }
    }
    out
}

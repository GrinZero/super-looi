//! User files in the two Node sandbox roots. Adapted from Yi Zhang's
//! yizhang-unifr/super-looi@405b0c9 and 71ac4bc (reviewed at 1ab3ecc).
use nsh_core::prelude::*;
use rustix::fs::{Dir, FileType, Mode, OFlags, openat};
use std::{
    fs::File,
    io::{self, Read},
    os::unix::fs::{FileExt, MetadataExt},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[cfg(target_os = "ios")]
mod ios;
#[cfg(any(target_os = "ios", test))]
mod mirror;
#[cfg(test)]
mod tests;

const ROOTS: [(&str, &str); 2] = [("workspace", "Workspace"), ("home/exports", "Exports")];
const MAX_PER_ROOT: usize = 400;
const PREVIEW_BYTES: usize = 32 * 1024;

/// A file in the task browser. The host path never crosses the JS boundary.
#[derive(Clone, JsObject)]
pub struct WorkspaceFileEntry {
    #[prop(rename = "virtualPath")]
    pub virtual_path: String,
    #[prop(rename = "sizeBytes")]
    pub size_bytes: f64,
    #[prop(rename = "modifiedAtMs")]
    pub modified_at_ms: f64,
}

/// Newest files from both roots, bounded independently so exports stay reachable.
#[derive(Clone, JsObject)]
pub struct WorkspaceFileList {
    pub entries: Vec<WorkspaceFileEntry>,
    pub truncated: bool,
}

/// Bounded UTF-8 text, or a binary marker if the file cannot be previewed.
#[derive(Clone, JsObject)]
pub struct WorkspaceFilePreview {
    pub content: String,
    pub truncated: bool,
    pub binary: bool,
}

fn visible_part(part: &str) -> bool {
    if part.is_empty() || part.starts_with('.') || part.contains(['\\', '\0']) {
        return false;
    }
    let lower = part.to_lowercase();
    if matches!(
        lower.as_str(),
        "node_modules" | "__pycache__" | "target" | "schedules"
    ) {
        return false;
    }
    // Reject compound names (including camelCase) and backup/sidecar suffixes.
    const PRIVATE_NAMES: &[&str] = &[
        "vault",
        "keychain",
        "keystore",
        "credential",
        "secret",
        "token",
        "password",
        "privatekey",
        "apikey",
        "sqlite",
        "models",
        "onnx",
        "safetensors",
    ];
    const PRIVATE_PARTS: &[&str] = &[
        "auth",
        "env",
        "key",
        "keys",
        "pem",
        "p8",
        "p12",
        "pfx",
        "jks",
        "ppk",
        "rsa",
        "ed25519",
        "ecdsa",
        "db",
        "db3",
        "database",
        "model",
        "gguf",
        "ggml",
        "ort",
        "tflite",
        "mlmodel",
        "mlpackage",
        "mlmodelc",
        "pt",
        "pth",
        "ckpt",
        "bin",
        "weights",
    ];
    !PRIVATE_NAMES.iter().any(|word| lower.contains(word))
        && !lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| PRIVATE_PARTS.contains(&word))
}

fn denied() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "Not a public workspace file",
    )
}

// Resolve one component at a time relative to an already-open directory. Even
// /workspace and /home/exports themselves can be replaced by the guest.
fn directory(parent: &File, name: &str) -> io::Result<File> {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    Ok(openat(parent, name, flags, Mode::empty())?.into())
}

fn source_dir(data: &Path, relative: &str) -> io::Result<File> {
    let mut dir = File::open(data)?;
    for part in ["node-compat", "files"]
        .into_iter()
        .chain(relative.split('/'))
    {
        dir = directory(&dir, part)?;
    }
    Ok(dir)
}

fn regular_file(dir: &File, name: &str) -> io::Result<File> {
    let flags = OFlags::RDONLY | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    let file = File::from(openat(dir, name, flags, Mode::empty())?);
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(denied());
    }
    Ok(file)
}

// PEM labels include the key format, e.g. RSA, EC or OPENSSH. Plain
// mentions of "PRIVATE KEY" in task logs are ordinary text.
const KEY_MARKER: &[u8] = b" PRIVATE KEY-----";

fn contains_private_key(bytes: &[u8]) -> bool {
    bytes.windows(KEY_MARKER.len()).any(|s| s == KEY_MARKER)
}

fn sensitive_header(prefix: &[u8]) -> bool {
    prefix.starts_with(b"SQLite format 3\0")
        || prefix.starts_with(b"\x37\x7f\x06\x82") // SQLite WAL
        || prefix.starts_with(b"\x37\x7f\x06\x83")
        || prefix.starts_with(b"GGUF")
        || prefix.get(4..8) == Some(b"TFL3")
        || contains_private_key(prefix)
}

fn public_file(dir: &File, name: &str) -> io::Result<Option<File>> {
    let file = regular_file(dir, name)?;
    let mut header = [0; PREVIEW_BYTES];
    let read = file.read_at(&mut header, 0)?;
    Ok((!sensitive_header(&header[..read])).then_some(file))
}

fn resolve(data: &Path, path: &str) -> io::Result<File> {
    let relative = path.strip_prefix('/').ok_or_else(denied)?;
    if !ROOTS.iter().any(|(root, _)| {
        relative
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/'))
    }) || !relative.split('/').all(visible_part)
    {
        return Err(denied());
    }
    let (parent, name) = relative.rsplit_once('/').ok_or_else(denied)?;
    public_file(&source_dir(data, parent)?, name)?.ok_or_else(denied)
}

fn visit(
    data: &Path,
    root: &str,
    mut file: impl FnMut(&str, File) -> io::Result<()>,
) -> io::Result<()> {
    let mut pending = vec![root.to_owned()];
    while let Some(path) = pending.pop() {
        let dir = match source_dir(data, &path) {
            Ok(dir) => dir,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for entry in Dir::read_from(&dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if !visible_part(name) {
                continue;
            }
            let child = format!("{path}/{name}");
            match entry.file_type() {
                FileType::Directory => pending.push(child),
                FileType::RegularFile => match public_file(&dir, name) {
                    Ok(Some(source)) => file(&child, source)?,
                    Ok(None) => (),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                        ) =>
                    {
                        ()
                    }
                    Err(e) => return Err(e),
                },
                _ => (),
            }
        }
    }
    Ok(())
}

fn list(data: &Path) -> io::Result<WorkspaceFileList> {
    let mut entries = Vec::new();
    let mut truncated = false;
    let newest = |a: &WorkspaceFileEntry, b: &WorkspaceFileEntry| {
        b.modified_at_ms
            .total_cmp(&a.modified_at_ms)
            .then_with(|| a.virtual_path.cmp(&b.virtual_path))
    };
    for (root, _) in ROOTS {
        let mut recent = Vec::new();
        visit(data, root, |path, file| {
            let meta = file.metadata()?;
            let modified = meta
                .modified()?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            recent.push(WorkspaceFileEntry {
                virtual_path: format!("/{path}"),
                size_bytes: meta.len() as f64,
                modified_at_ms: modified.as_secs_f64() * 1000.0,
            });
            if recent.len() == MAX_PER_ROOT * 2 {
                recent.sort_unstable_by(newest);
                recent.truncate(MAX_PER_ROOT);
                truncated = true;
            }
            Ok(())
        })?;
        recent.sort_unstable_by(newest);
        truncated |= recent.len() > MAX_PER_ROOT;
        entries.extend(recent.into_iter().take(MAX_PER_ROOT));
    }
    entries.sort_unstable_by(newest);
    Ok(WorkspaceFileList { entries, truncated })
}

fn preview(file: File) -> io::Result<WorkspaceFilePreview> {
    let mut bytes = Vec::new();
    file.take(PREVIEW_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    // Validate the actual preview too, in case the file changed after open.
    if sensitive_header(&bytes) {
        return Err(denied());
    }
    let truncated = bytes.len() > PREVIEW_BYTES;
    bytes.truncate(PREVIEW_BYTES);
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => Some(text),
        Err(e) if truncated && e.error_len().is_none() => {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).ok()
        }
        Err(_) => None,
    }
    .filter(|text| !text.contains('\0'));
    Ok(WorkspaceFilePreview {
        content: text.unwrap_or_default().to_owned(),
        truncated: truncated && text.is_some(),
        binary: text.is_none(),
    })
}

async fn run<T: Send + 'static>(
    stage: &'static str,
    op: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    blocking(op)
        .await
        .map_err(|e| format!("[stage=workspace.{stage} code=ERR_JOIN] {e}"))?
        .map_err(|e| format!("[stage=workspace.{stage} code={:?}] {e}", e.kind()))
}

/// Asynchronous task file browser and iOS export host.
#[class]
pub struct WorkspaceFileHost {
    data: PathBuf,
}

#[class]
impl WorkspaceFileHost {
    /// Use the same private app directory and file grants as NodeCompat.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("[stage=workspace.init code=ERR_DATA_DIR] Missing app data directory")?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, false)
            .map_err(|e| format!("[stage=workspace.init code=ERR_ACCESS_DENIED] {e:?}"))?;
        Ok(Self { data: data.clone() })
    }

    /// List public task files most recently modified first.
    pub async fn list(this: Instance<Self>) -> Result<WorkspaceFileList, String> {
        let data = this.with(|host| host.data.clone());
        run("list", move || list(&data)).await
    }

    /// Preview plain text without rendering active content.
    pub async fn read_preview(
        this: Instance<Self>,
        virtual_path: String,
    ) -> Result<WorkspaceFilePreview, String> {
        let data = this.with(|host| host.data.clone());
        run("preview", move || preview(resolve(&data, &virtual_path)?)).await
    }

    /// Mirror public files to iOS Documents on a blocking worker.
    pub async fn sync_to_files_app(this: Instance<Self>) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            let data = this.with(|host| host.data.clone());
            run("sync", move || mirror::sync(&data, &ios::documents_dir()?)).await
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = this;
            Err("[stage=workspace.sync code=ERR_UNSUPPORTED] Requires iOS".into())
        }
    }

    /// Share a private snapshot. Returns false on user cancellation.
    pub async fn share_file(this: Instance<Self>, virtual_path: String) -> Result<bool, String> {
        #[cfg(target_os = "ios")]
        {
            let data = this.with(|host| host.data.clone());
            let snapshot =
                run("share", move || mirror::prepare_share(&data, &virtual_path)).await?;
            ios::share(snapshot).await
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (this, virtual_path);
            Err("[stage=workspace.share code=ERR_UNSUPPORTED] Requires iOS".into())
        }
    }
}

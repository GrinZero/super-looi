//! Model pack catalog inspection, `manifest.json` parsing, and safe streaming `.tar.bz2` installation.
use bzip2::bufread::MultiBzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    future::{Future, poll_fn},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Component, Path, PathBuf},
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::Poll,
    time::Duration,
};
use tar::{Archive, EntryType};
use tokio::sync::Notify;

pub const PACK_ZH_VITS_THERESA: &str = "zh-vits-theresa";
pub const PACK_SUPERTONIC_3_INT8: &str = "supertonic-3-int8";
pub const PACK_LOOI_VITS_ZH: &str = "looi-vits-zh";

pub const KNOWN_PACK_IDS: [&str; 3] = [
    PACK_ZH_VITS_THERESA,
    PACK_SUPERTONIC_3_INT8,
    PACK_LOOI_VITS_ZH,
];

const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 4096;

fn check_pack_size(stage: &str, bytes: u64, limit: u64) -> Result<(), TtsError> {
    if bytes > limit {
        return Err(TtsError::new(
            stage,
            "ERR_LOCAL_TTS_PACK_TOO_LARGE",
            format!("Model pack exceeds the {limit} byte limit"),
        ));
    }
    Ok(())
}

const PREFERRED_ZH_FSTS: [&str; 4] = ["phone.fst", "date.fst", "number.fst", "new_heteronym.fst"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TtsError {
    pub stage: String,
    pub code: String,
    pub reason: String,
}

impl TtsError {
    pub fn new(stage: &str, code: &str, reason: impl Into<String>) -> Self {
        Self {
            stage: stage.to_owned(),
            code: code.to_owned(),
            reason: reason.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelFamily {
    Vits,
    Supertonic,
}

impl ModelFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vits => "vits",
            Self::Supertonic => "supertonic",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct PackSpec {
    pub id: &'static str,
    pub family: ModelFamily,
    pub required_files: &'static [&'static str],
}

pub fn pack_spec(pack_id: &str) -> Option<PackSpec> {
    match pack_id {
        PACK_ZH_VITS_THERESA => Some(PackSpec {
            id: PACK_ZH_VITS_THERESA,
            family: ModelFamily::Vits,
            required_files: &["theresa.onnx", "tokens.txt", "lexicon.txt"],
        }),
        PACK_SUPERTONIC_3_INT8 => Some(PackSpec {
            id: PACK_SUPERTONIC_3_INT8,
            family: ModelFamily::Supertonic,
            required_files: &[
                "duration_predictor.int8.onnx",
                "text_encoder.int8.onnx",
                "vector_estimator.int8.onnx",
                "vocoder.int8.onnx",
                "tts.json",
                "unicode_indexer.bin",
                "voice.bin",
            ],
        }),
        PACK_LOOI_VITS_ZH => Some(PackSpec {
            id: PACK_LOOI_VITS_ZH,
            family: ModelFamily::Vits,
            required_files: &["model.onnx", "tokens.txt", "lexicon.txt", "manifest.json"],
        }),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StudentManifest {
    pub sid: i32,
    pub sample_rate: Option<u32>,
    pub name: Option<String>,
    pub version: Option<String>,
    pub languages: Option<Vec<String>>,
    pub sha256: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct RawStudentManifest {
    #[serde(alias = "speaker_id", alias = "speakerId")]
    sid: Option<i32>,
    #[serde(alias = "sampleRate")]
    sample_rate: Option<u32>,
    name: Option<String>,
    version: Option<String>,
    languages: Option<Vec<String>>,
    sha256: Option<HashMap<String, String>>,
}

pub fn parse_student_manifest(raw: &str) -> Result<StudentManifest, TtsError> {
    let parsed: RawStudentManifest = serde_json::from_str(raw).map_err(|error| {
        TtsError::new(
            "local_tts.pack.manifest",
            "ERR_LOCAL_TTS_INVALID_MANIFEST",
            format!("Invalid looi-vits-zh/manifest.json: {error}"),
        )
    })?;
    let sid = parsed.sid.unwrap_or(0);
    if sid < 0 {
        return Err(TtsError::new(
            "local_tts.pack.manifest",
            "ERR_LOCAL_TTS_INVALID_MANIFEST",
            format!("Invalid speaker id in manifest.json: {sid}"),
        ));
    }
    if let Some(rate) = parsed.sample_rate
        && !(8_000..=96_000).contains(&rate)
    {
        return Err(TtsError::new(
            "local_tts.pack.manifest",
            "ERR_LOCAL_TTS_INVALID_MANIFEST",
            format!("Unsupported sample_rate in manifest.json: {rate}"),
        ));
    }
    let languages = parsed.languages.and_then(|list| {
        let mut normalized = Vec::new();
        for item in list {
            let trimmed = item.trim().to_ascii_lowercase();
            if !trimmed.is_empty() && !normalized.contains(&trimmed) {
                normalized.push(trimmed);
            }
        }
        if normalized.is_empty() {
            None
        } else {
            Some(normalized)
        }
    });
    let sha256 = parsed.sha256.and_then(|map| {
        let normalized: HashMap<String, String> = map
            .into_iter()
            .filter_map(|(k, v)| {
                let key = k.trim().to_owned();
                let val = v.trim().to_ascii_lowercase();
                if key.is_empty() || val.is_empty() {
                    None
                } else {
                    Some((key, val))
                }
            })
            .collect();
        if normalized.is_empty() {
            None
        } else {
            Some(normalized)
        }
    });
    Ok(StudentManifest {
        sid,
        sample_rate: parsed.sample_rate,
        name: parsed.name.filter(|value| !value.trim().is_empty()),
        version: parsed.version.filter(|value| !value.trim().is_empty()),
        languages,
        sha256,
    })
}

#[derive(Clone, Debug)]
pub struct InspectedPack {
    pub id: String,
    pub family: ModelFamily,
    pub dir: PathBuf,
    pub installed: bool,
    pub complete: bool,
    pub missing_files: Vec<String>,
    pub bytes_on_disk: u64,
    pub manifest: Option<StudentManifest>,
    pub manifest_error: Option<String>,
}

#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
#[derive(Clone, Debug)]
pub enum ResolvedPackFiles {
    Vits {
        model: PathBuf,
        tokens: PathBuf,
        lexicon: PathBuf,
        rule_fsts: Vec<PathBuf>,
        manifest: Option<StudentManifest>,
    },
    Supertonic {
        duration_predictor: PathBuf,
        text_encoder: PathBuf,
        vector_estimator: PathBuf,
        vocoder: PathBuf,
        tts_json: PathBuf,
        unicode_indexer: PathBuf,
        voice_style: PathBuf,
    },
}

#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
#[derive(Clone, Debug)]
pub struct ResolvedPack {
    pub id: String,
    pub family: ModelFamily,
    pub files: ResolvedPackFiles,
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() {
            total = total.saturating_add(meta.len());
        } else if meta.is_dir() {
            total = total.saturating_add(dir_size_bytes(&entry_path));
        }
    }
    total
}

pub fn discover_rule_fsts(pack_dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for preferred in PREFERRED_ZH_FSTS {
        let candidate = pack_dir.join(preferred);
        if candidate.is_file() {
            found.push(candidate);
        }
    }
    let mut extras = Vec::new();
    if let Ok(entries) = fs::read_dir(pack_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if name.ends_with(".fst") && !PREFERRED_ZH_FSTS.contains(&name) {
                extras.push(path);
            }
        }
    }
    extras.sort();
    found.extend(extras);
    found
}

pub fn inspect_pack(tts_dir: &Path, spec: PackSpec) -> InspectedPack {
    let dir = tts_dir.join(spec.id);
    if !dir.is_dir() {
        return InspectedPack {
            id: spec.id.to_owned(),
            family: spec.family,
            dir,
            installed: false,
            complete: false,
            missing_files: spec.required_files.iter().map(|&f| f.to_owned()).collect(),
            bytes_on_disk: 0,
            manifest: None,
            manifest_error: None,
        };
    }
    let mut missing_files = Vec::new();
    for &file in spec.required_files {
        if !dir.join(file).is_file() {
            missing_files.push(file.to_owned());
        }
    }
    let mut manifest = None;
    let mut manifest_error = None;
    if spec.id == PACK_LOOI_VITS_ZH && missing_files.is_empty() {
        match fs::read_to_string(dir.join("manifest.json")) {
            Ok(raw) => match parse_student_manifest(&raw) {
                Ok(parsed) => manifest = Some(parsed),
                Err(err) => manifest_error = Some(err.reason),
            },
            Err(err) => manifest_error = Some(format!("Cannot read manifest.json: {err}")),
        }
    }
    let complete = missing_files.is_empty() && manifest_error.is_none();
    InspectedPack {
        id: spec.id.to_owned(),
        family: spec.family,
        bytes_on_disk: dir_size_bytes(&dir),
        dir,
        installed: true,
        complete,
        missing_files,
        manifest,
        manifest_error,
    }
}

pub fn inspect_all_packs(tts_dir: &Path) -> Vec<InspectedPack> {
    KNOWN_PACK_IDS
        .iter()
        .filter_map(|id| pack_spec(id))
        .map(|spec| inspect_pack(tts_dir, spec))
        .collect()
}

pub fn resolve_pack_for_load(tts_dir: &Path, pack_id: &str) -> Result<ResolvedPack, TtsError> {
    let spec = pack_spec(pack_id).ok_or_else(|| {
        TtsError::new(
            "local_tts.pack.resolve",
            "ERR_LOCAL_TTS_UNKNOWN_PACK",
            format!("Unsupported local TTS pack: {pack_id}"),
        )
    })?;
    let inspected = inspect_pack(tts_dir, spec);
    if !inspected.installed {
        return Err(TtsError::new(
            "local_tts.pack.resolve",
            "ERR_LOCAL_TTS_PACK_NOT_INSTALLED",
            format!("Local TTS pack '{pack_id}' is not installed"),
        ));
    }
    if !inspected.missing_files.is_empty() {
        return Err(TtsError::new(
            "local_tts.pack.resolve",
            "ERR_LOCAL_TTS_INCOMPLETE_PACK",
            format!(
                "Local TTS pack '{pack_id}' is missing required files: {}",
                inspected.missing_files.join(", ")
            ),
        ));
    }
    if let Some(error) = inspected.manifest_error {
        return Err(TtsError::new(
            "local_tts.pack.manifest",
            "ERR_LOCAL_TTS_INVALID_MANIFEST",
            error,
        ));
    }

    let dir = inspected.dir;
    let files = match spec.id {
        PACK_ZH_VITS_THERESA => ResolvedPackFiles::Vits {
            model: dir.join("theresa.onnx"),
            tokens: dir.join("tokens.txt"),
            lexicon: dir.join("lexicon.txt"),
            rule_fsts: discover_rule_fsts(&dir),
            manifest: None,
        },
        PACK_LOOI_VITS_ZH => ResolvedPackFiles::Vits {
            model: dir.join("model.onnx"),
            tokens: dir.join("tokens.txt"),
            lexicon: dir.join("lexicon.txt"),
            rule_fsts: discover_rule_fsts(&dir),
            manifest: inspected.manifest,
        },
        PACK_SUPERTONIC_3_INT8 => ResolvedPackFiles::Supertonic {
            duration_predictor: dir.join("duration_predictor.int8.onnx"),
            text_encoder: dir.join("text_encoder.int8.onnx"),
            vector_estimator: dir.join("vector_estimator.int8.onnx"),
            vocoder: dir.join("vocoder.int8.onnx"),
            tts_json: dir.join("tts.json"),
            unicode_indexer: dir.join("unicode_indexer.bin"),
            voice_style: dir.join("voice.bin"),
        },
        _ => unreachable!(),
    };
    Ok(ResolvedPack {
        id: spec.id.to_owned(),
        family: spec.family,
        files,
    })
}

#[derive(Clone, Debug, Default)]
pub struct DownloadProgress {
    pub active: bool,
    pub pack_id: String,
    pub stage: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub error_code: String,
    pub error_reason: String,
}

fn sanitize_archive_path(raw: &Path) -> Result<Option<PathBuf>, TtsError> {
    let mut clean = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(TtsError::new(
                    "local_tts.pack.extract",
                    "ERR_LOCAL_TTS_ARCHIVE_PATH",
                    format!("Unsafe archive entry path: {}", raw.display()),
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        Ok(None)
    } else {
        Ok(Some(clean))
    }
}

fn copy_with_cancel<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    cancel: &AtomicBool,
) -> Result<(), TtsError> {
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_CANCELLED",
                "Model pack installation cancelled",
            ));
        }
        let read = reader.read(&mut buffer).map_err(|error| {
            TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_EXTRACT_READ",
                format!("Failed reading model archive stream: {error}"),
            )
        })?;
        if read == 0 {
            break;
        }
        writer.write_all(&buffer[..read]).map_err(|error| {
            TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_EXTRACT_WRITE",
                format!("Failed writing extracted model file: {error}"),
            )
        })?;
    }
    Ok(())
}

fn has_all_required_files(dir: &Path, required: &[&str]) -> bool {
    required.iter().all(|file| dir.join(file).is_file())
}

fn missing_required_files(dir: &Path, required: &[&str]) -> Vec<String> {
    required
        .iter()
        .filter(|file| !dir.join(file).is_file())
        .map(|&file| file.to_owned())
        .collect()
}

fn pick_unwrapped_root(staging: &Path, required: &[&str]) -> PathBuf {
    if has_all_required_files(staging, required) {
        return staging.to_path_buf();
    }
    let Ok(entries) = fs::read_dir(staging) else {
        return staging.to_path_buf();
    };
    let children: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_none_or(|name| !name.starts_with('.'))
        })
        .collect();
    if children.len() == 1 && children[0].is_dir() {
        return children[0].clone();
    }
    staging.to_path_buf()
}

struct DirCleanupGuard(PathBuf);

impl Drop for DirCleanupGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Verified extracted pack sitting in `.staging`, auto-cleaned if dropped before `commit`.
pub struct StagedPack {
    tts_dir: PathBuf,
    pack_id: &'static str,
    candidate: PathBuf,
    _cleanup: DirCleanupGuard,
}

impl StagedPack {
    /// Atomically swap the verified staged pack into `<tts_dir>/<pack_id>`.
    pub fn commit(self) -> Result<(), TtsError> {
        let final_dir = self.tts_dir.join(self.pack_id);
        let backup_dir = self.tts_dir.join(format!(".{}.backup", self.pack_id));
        let _ = fs::remove_dir_all(&backup_dir);
        let had_existing = final_dir.exists();
        if had_existing {
            fs::rename(&final_dir, &backup_dir).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.install",
                    "ERR_LOCAL_TTS_INSTALL_SWAP",
                    format!("Cannot move previous model pack aside: {error}"),
                )
            })?;
        }
        if let Err(error) = fs::rename(&self.candidate, &final_dir) {
            if had_existing {
                let _ = fs::rename(&backup_dir, &final_dir);
            }
            return Err(TtsError::new(
                "local_tts.pack.install",
                "ERR_LOCAL_TTS_INSTALL_SWAP",
                format!("Cannot activate extracted model pack: {error}"),
            ));
        }
        if had_existing {
            let _ = fs::remove_dir_all(&backup_dir);
        }
        Ok(())
    }
}

/// Unpack and verify a `.tar.bz2` archive (single- or multi-stream) into a private staging dir.
pub fn extract_tar_bz2_to_staging(
    archive_path: &Path,
    tts_dir: &Path,
    spec: PackSpec,
    cancel: &AtomicBool,
) -> Result<StagedPack, TtsError> {
    fs::create_dir_all(tts_dir).map_err(|error| {
        TtsError::new(
            "local_tts.pack.extract",
            "ERR_LOCAL_TTS_STORAGE_INIT",
            format!("Cannot create TTS storage directory: {error}"),
        )
    })?;
    let staging = tts_dir.join(format!(".{}.staging", spec.id));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|error| {
        TtsError::new(
            "local_tts.pack.extract",
            "ERR_LOCAL_TTS_STORAGE_INIT",
            format!("Cannot create staging directory: {error}"),
        )
    })?;
    let cleanup = DirCleanupGuard(staging.clone());

    let file = File::open(archive_path).map_err(|error| {
        TtsError::new(
            "local_tts.pack.extract",
            "ERR_LOCAL_TTS_ARCHIVE_OPEN",
            format!("Cannot open downloaded archive: {error}"),
        )
    })?;
    let decoder = MultiBzDecoder::new(BufReader::with_capacity(256 * 1024, file));
    let mut archive = Archive::new(decoder);
    let entries = archive.entries().map_err(|error| {
        TtsError::new(
            "local_tts.pack.extract",
            "ERR_LOCAL_TTS_ARCHIVE_INVALID",
            format!("Cannot iterate tar.bz2 entries: {error}"),
        )
    })?;

    let mut extracted_bytes = 0u64;
    for (index, entry_result) in entries.enumerate() {
        if index >= MAX_ARCHIVE_ENTRIES {
            return Err(TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_PACK_TOO_LARGE",
                format!("Model pack exceeds {MAX_ARCHIVE_ENTRIES} archive entries"),
            ));
        }
        if cancel.load(Ordering::Acquire) {
            return Err(TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_CANCELLED",
                "Model pack installation cancelled",
            ));
        }
        let mut entry = entry_result.map_err(|error| {
            TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_ARCHIVE_INVALID",
                format!("Corrupt tar.bz2 entry: {error}"),
            )
        })?;
        let entry_type = entry.header().entry_type();
        if entry_type == EntryType::XGlobalHeader || entry_type == EntryType::XHeader {
            continue;
        }
        if !entry_type.is_file() && !entry_type.is_dir() {
            return Err(TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_ARCHIVE_ENTRY_TYPE",
                format!("Unsupported tar entry type: {entry_type:?}"),
            ));
        }
        let raw_path = entry.path().map_err(|error| {
            TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_ARCHIVE_PATH",
                format!("Invalid tar entry path: {error}"),
            )
        })?;
        let Some(rel_path) = sanitize_archive_path(&raw_path)? else {
            continue;
        };
        extracted_bytes = extracted_bytes.saturating_add(entry.size());
        check_pack_size(
            "local_tts.pack.extract",
            extracted_bytes,
            MAX_EXTRACTED_BYTES,
        )?;
        if rel_path.ends_with("manifest.json") {
            check_pack_size("local_tts.pack.extract", entry.size(), MAX_MANIFEST_BYTES)?;
        }
        let target_path = staging.join(&rel_path);
        if entry_type.is_dir() {
            fs::create_dir_all(&target_path).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.extract",
                    "ERR_LOCAL_TTS_EXTRACT_WRITE",
                    format!("Cannot create directory {}: {error}", target_path.display()),
                )
            })?;
            continue;
        }
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.extract",
                    "ERR_LOCAL_TTS_EXTRACT_WRITE",
                    format!("Cannot create parent directory: {error}"),
                )
            })?;
        }
        let out_file = File::create(&target_path).map_err(|error| {
            TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_EXTRACT_WRITE",
                format!("Cannot create file {}: {error}", target_path.display()),
            )
        })?;
        let mut writer = BufWriter::with_capacity(256 * 1024, out_file);
        copy_with_cancel(&mut entry, &mut writer, cancel)?;
        writer.flush().map_err(|error| {
            TtsError::new(
                "local_tts.pack.extract",
                "ERR_LOCAL_TTS_EXTRACT_WRITE",
                format!("Cannot flush file {}: {error}", target_path.display()),
            )
        })?;
    }

    let candidate = pick_unwrapped_root(&staging, spec.required_files);
    let missing = missing_required_files(&candidate, spec.required_files);
    if !missing.is_empty() {
        return Err(TtsError::new(
            "local_tts.pack.verify",
            "ERR_LOCAL_TTS_INCOMPLETE_PACK",
            format!(
                "Extracted archive for '{}' is missing required files: {}",
                spec.id,
                missing.join(", ")
            ),
        ));
    }
    if spec.id == PACK_LOOI_VITS_ZH {
        let raw_manifest =
            fs::read_to_string(candidate.join("manifest.json")).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.manifest",
                    "ERR_LOCAL_TTS_INVALID_MANIFEST",
                    format!("Cannot read extracted manifest.json: {error}"),
                )
            })?;
        let _ = parse_student_manifest(&raw_manifest)?;
    }

    Ok(StagedPack {
        tts_dir: tts_dir.to_path_buf(),
        pack_id: spec.id,
        candidate,
        _cleanup: cleanup,
    })
}

/// Safely unpack and immediately commit a `.tar.bz2` archive into `<tts_dir>/<pack_id>`.
#[cfg(test)]
pub fn extract_tar_bz2_atomic(
    archive_path: &Path,
    tts_dir: &Path,
    spec: PackSpec,
    cancel: &AtomicBool,
) -> Result<(), TtsError> {
    extract_tar_bz2_to_staging(archive_path, tts_dir, spec, cancel)?.commit()
}

/// Poll `fut` concurrently with an atomic cancellation flag + `Notify` so stalled network I/O
/// aborts immediately on `cancel_download()`.
pub async fn race_cancel<F, T>(fut: F, cancel: &AtomicBool, notify: &Notify) -> Result<T, TtsError>
where
    F: Future<Output = T>,
{
    let mut fut = pin!(fut);
    let mut notified = pin!(notify.notified());
    poll_fn(|cx| {
        if cancel.load(Ordering::Acquire) {
            return Poll::Ready(Err(TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_CANCELLED",
                "Model pack download cancelled",
            )));
        }
        if let Poll::Ready(value) = fut.as_mut().poll(cx) {
            return Poll::Ready(Ok(value));
        }
        if notified.as_mut().poll(cx).is_ready() {
            if cancel.load(Ordering::Acquire) {
                return Poll::Ready(Err(TtsError::new(
                    "local_tts.pack.download",
                    "ERR_LOCAL_TTS_CANCELLED",
                    "Model pack download cancelled",
                )));
            }
            notified.set(notify.notified());
            cx.waker().wake_by_ref();
        } else if cancel.load(Ordering::Acquire) {
            return Poll::Ready(Err(TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_CANCELLED",
                "Model pack download cancelled",
            )));
        }
        Poll::Pending
    })
    .await
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn update_progress(
    state: &Arc<Mutex<DownloadProgress>>,
    update: impl FnOnce(&mut DownloadProgress),
) {
    if let Ok(mut guard) = state.lock() {
        update(&mut guard);
    }
}

/// Returns `Some(base_url)` when `trimmed_url` points to a raw-file repo/directory (such as a
/// Hugging Face model repo `https://huggingface.co/<owner>/<repo>`), or `None` for `.tar.bz2`.
pub fn normalize_raw_files_base_url(trimmed_url: &str) -> Option<String> {
    let without_query = trimmed_url.split(['?', '#']).next().unwrap_or(trimmed_url);
    let cleaned = without_query.trim_end_matches('/');
    if cleaned.to_ascii_lowercase().ends_with(".tar.bz2") {
        return None;
    }
    let without_manifest = cleaned.strip_suffix("/manifest.json").unwrap_or(cleaned);
    if let Some(rest) = without_manifest.strip_prefix("https://huggingface.co/") {
        let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() == 2 {
            return Some(format!(
                "https://huggingface.co/{}/{}/resolve/main",
                parts[0], parts[1]
            ));
        }
        if parts.len() >= 4 && parts[2] == "tree" {
            let tail = parts[3..].join("/");
            return Some(format!(
                "https://huggingface.co/{}/{}/resolve/{}",
                parts[0], parts[1], tail
            ));
        }
    }
    Some(without_manifest.to_owned())
}

pub struct PackDownloadContext {
    pub progress: Arc<Mutex<DownloadProgress>>,
    pub cancel: Arc<AtomicBool>,
    pub cancel_notify: Arc<Notify>,
}

async fn download_single_file(
    client: &reqwest::Client,
    url: &str,
    auth_token: Option<&str>,
    dest: &Path,
    expected_sha256: Option<&str>,
    base_downloaded: u64,
    ctx: &PackDownloadContext,
) -> Result<u64, TtsError> {
    let progress = &ctx.progress;
    let cancel = &ctx.cancel;
    let cancel_notify = &ctx.cancel_notify;
    let mut request = client.get(url);
    if let Some(token) = auth_token {
        request = request.bearer_auth(token);
    }
    let mut response = race_cancel(request.send(), cancel, cancel_notify)
        .await?
        .map_err(|error| {
            let code = if error.is_timeout() {
                "ERR_LOCAL_TTS_DOWNLOAD_TIMEOUT"
            } else {
                "ERR_LOCAL_TTS_DOWNLOAD_NETWORK"
            };
            TtsError::new(
                "local_tts.pack.download",
                code,
                format!("Model pack download request failed: {error}"),
            )
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(TtsError::new(
            "local_tts.pack.download",
            &format!("HTTP_{}", status.as_u16()),
            format!("Model pack download returned HTTP {}", status.as_u16()),
        ));
    }
    let file_total = response.content_length().unwrap_or(0);
    let file_limit = if dest.ends_with("manifest.json") {
        MAX_MANIFEST_BYTES
    } else {
        MAX_DOWNLOAD_BYTES.saturating_sub(base_downloaded)
    };
    check_pack_size("local_tts.pack.download", file_total, file_limit)?;
    if file_total > 0 {
        update_progress(progress, |p| {
            p.total_bytes = base_downloaded.saturating_add(file_total);
        });
    }
    let mut file = BufWriter::with_capacity(
        256 * 1024,
        File::create(dest).map_err(|error| {
            TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_DOWNLOAD_WRITE",
                format!("Cannot create model file {}: {error}", dest.display()),
            )
        })?,
    );
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    loop {
        let maybe_chunk = race_cancel(response.chunk(), cancel, cancel_notify)
            .await?
            .map_err(|error| {
                let code = if error.is_timeout() {
                    "ERR_LOCAL_TTS_DOWNLOAD_TIMEOUT"
                } else {
                    "ERR_LOCAL_TTS_DOWNLOAD_STREAM"
                };
                TtsError::new(
                    "local_tts.pack.download",
                    code,
                    format!("Model pack stream failed after {downloaded} bytes: {error}"),
                )
            })?;
        let Some(chunk) = maybe_chunk else {
            break;
        };
        if cancel.load(Ordering::Acquire) {
            return Err(TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_CANCELLED",
                "Model pack download cancelled",
            ));
        }
        check_pack_size(
            "local_tts.pack.download",
            downloaded.saturating_add(chunk.len() as u64),
            file_limit,
        )?;
        file.write_all(&chunk).map_err(|error| {
            TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_DOWNLOAD_WRITE",
                format!("Failed writing model file: {error}"),
            )
        })?;
        hasher.update(&chunk);
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        update_progress(progress, |p| {
            p.downloaded_bytes = base_downloaded.saturating_add(downloaded);
        });
    }
    file.flush().map_err(|error| {
        TtsError::new(
            "local_tts.pack.download",
            "ERR_LOCAL_TTS_DOWNLOAD_WRITE",
            format!("Failed flushing model file: {error}"),
        )
    })?;
    if let Some(expected) = expected_sha256 {
        let actual = hex_encode(&hasher.finalize());
        if actual != expected {
            return Err(TtsError::new(
                "local_tts.pack.verify",
                "ERR_LOCAL_TTS_SHA256_MISMATCH",
                format!(
                    "SHA256 mismatch for {}: expected {expected}, got {actual}",
                    dest.display()
                ),
            ));
        }
    }
    Ok(downloaded)
}

async fn download_and_stage_raw_files(
    client: &reqwest::Client,
    tts_dir: PathBuf,
    spec: PackSpec,
    base_url: String,
    auth_token: Option<&str>,
    ctx: PackDownloadContext,
) -> Result<StagedPack, TtsError> {
    let staging = tts_dir.join(format!(".{}.staging", spec.id));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|error| {
        TtsError::new(
            "local_tts.pack.download",
            "ERR_LOCAL_TTS_STORAGE_INIT",
            format!("Cannot create staging directory: {error}"),
        )
    })?;
    let cleanup = DirCleanupGuard(staging.clone());

    let mut ordered_files: Vec<&'static str> = Vec::with_capacity(spec.required_files.len());
    if spec.required_files.contains(&"manifest.json") {
        ordered_files.push("manifest.json");
    }
    for &file_name in spec.required_files {
        if file_name != "manifest.json" && file_name != "model.onnx" {
            ordered_files.push(file_name);
        }
    }
    if spec.required_files.contains(&"model.onnx") {
        ordered_files.push("model.onnx");
    }

    let mut cumulative_bytes: u64 = 0;
    let mut file_hashes: HashMap<String, String> = HashMap::new();

    for file_name in ordered_files {
        let file_url = format!("{base_url}/{file_name}");
        let dest = staging.join(file_name);
        let expected_sha = file_hashes.get(file_name).map(String::as_str);
        let written = download_single_file(
            client,
            &file_url,
            auth_token,
            &dest,
            expected_sha,
            cumulative_bytes,
            &ctx,
        )
        .await?;
        cumulative_bytes = cumulative_bytes.saturating_add(written);

        if spec.id == PACK_LOOI_VITS_ZH && file_name == "manifest.json" {
            let raw = fs::read_to_string(&dest).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.manifest",
                    "ERR_LOCAL_TTS_INVALID_MANIFEST",
                    format!("Cannot read downloaded manifest.json: {error}"),
                )
            })?;
            let parsed = parse_student_manifest(&raw)?;
            if let Some(map) = parsed.sha256 {
                file_hashes = map;
            }
        }
    }

    Ok(StagedPack {
        tts_dir,
        pack_id: spec.id,
        candidate: staging,
        _cleanup: cleanup,
    })
}

/// Stream-download a `.tar.bz2` archive OR a raw-file repo (such as a Hugging Face repo),
/// verify SHA256 (when provided), and stage into a verified directory without touching the active pack.
pub async fn download_and_stage_pack(
    tts_dir: PathBuf,
    pack_id: String,
    url: String,
    expected_sha256: Option<String>,
    bearer_token: Option<String>,
    ctx: PackDownloadContext,
) -> Result<StagedPack, TtsError> {
    let PackDownloadContext {
        progress,
        cancel,
        cancel_notify,
    } = ctx;
    let spec = pack_spec(&pack_id).ok_or_else(|| {
        TtsError::new(
            "local_tts.pack.download",
            "ERR_LOCAL_TTS_UNKNOWN_PACK",
            format!("Unsupported local TTS pack: {pack_id}"),
        )
    })?;
    let trimmed_url = url.trim();
    if !trimmed_url.starts_with("https://") {
        return Err(TtsError::new(
            "local_tts.pack.download",
            "ERR_LOCAL_TTS_INVALID_URL",
            "Model pack URL must start with https://",
        ));
    }
    let auth_token = bearer_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let expected_sha = expected_sha256
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());

    update_progress(&progress, |p| {
        p.active = true;
        p.pack_id = pack_id.clone();
        p.stage = "downloading".into();
        p.downloaded_bytes = 0;
        p.total_bytes = 0;
        p.error_code.clear();
        p.error_reason.clear();
    });

    fs::create_dir_all(&tts_dir).map_err(|error| {
        TtsError::new(
            "local_tts.pack.download",
            "ERR_LOCAL_TTS_STORAGE_INIT",
            format!("Cannot create TTS storage directory: {error}"),
        )
    })?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| {
            TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_HTTP_CLIENT",
                format!("Cannot create HTTP client: {error}"),
            )
        })?;

    if let Some(raw_base_url) = normalize_raw_files_base_url(trimmed_url) {
        return download_and_stage_raw_files(
            &client,
            tts_dir,
            spec,
            raw_base_url,
            auth_token,
            PackDownloadContext {
                progress,
                cancel,
                cancel_notify,
            },
        )
        .await;
    }

    let tmp_archive = tts_dir.join(format!(".{}.download.tmp", spec.id));
    let _ = fs::remove_file(&tmp_archive);

    let mut request = client.get(trimmed_url);
    if let Some(token) = auth_token {
        request = request.bearer_auth(token);
    }

    let mut response = race_cancel(request.send(), &cancel, &cancel_notify)
        .await?
        .map_err(|error| {
            let code = if error.is_timeout() {
                "ERR_LOCAL_TTS_DOWNLOAD_TIMEOUT"
            } else {
                "ERR_LOCAL_TTS_DOWNLOAD_NETWORK"
            };
            TtsError::new(
                "local_tts.pack.download",
                code,
                format!("Model pack download request failed: {error}"),
            )
        })?;

    let status = response.status();
    if !status.is_success() {
        return Err(TtsError::new(
            "local_tts.pack.download",
            &format!("HTTP_{}", status.as_u16()),
            format!("Model pack download returned HTTP {}", status.as_u16()),
        ));
    }

    let total_bytes = response.content_length().unwrap_or(0);
    check_pack_size("local_tts.pack.download", total_bytes, MAX_DOWNLOAD_BYTES)?;
    update_progress(&progress, |p| {
        p.total_bytes = total_bytes;
    });

    let download_res: Result<String, TtsError> = async {
        let mut file = BufWriter::with_capacity(
            256 * 1024,
            File::create(&tmp_archive).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.download",
                    "ERR_LOCAL_TTS_DOWNLOAD_WRITE",
                    format!("Cannot create temporary archive file: {error}"),
                )
            })?,
        );
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;

        loop {
            let maybe_chunk = race_cancel(response.chunk(), &cancel, &cancel_notify)
                .await?
                .map_err(|error| {
                    let code = if error.is_timeout() {
                        "ERR_LOCAL_TTS_DOWNLOAD_TIMEOUT"
                    } else {
                        "ERR_LOCAL_TTS_DOWNLOAD_STREAM"
                    };
                    TtsError::new(
                        "local_tts.pack.download",
                        code,
                        format!("Model pack stream failed after {downloaded} bytes: {error}"),
                    )
                })?;
            let Some(chunk) = maybe_chunk else {
                break;
            };
            if cancel.load(Ordering::Acquire) {
                return Err(TtsError::new(
                    "local_tts.pack.download",
                    "ERR_LOCAL_TTS_CANCELLED",
                    "Model pack download cancelled",
                ));
            }
            check_pack_size(
                "local_tts.pack.download",
                downloaded.saturating_add(chunk.len() as u64),
                MAX_DOWNLOAD_BYTES,
            )?;
            file.write_all(&chunk).map_err(|error| {
                TtsError::new(
                    "local_tts.pack.download",
                    "ERR_LOCAL_TTS_DOWNLOAD_WRITE",
                    format!("Failed writing archive chunk: {error}"),
                )
            })?;
            hasher.update(&chunk);
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            update_progress(&progress, |p| {
                p.downloaded_bytes = downloaded;
            });
        }
        file.flush().map_err(|error| {
            TtsError::new(
                "local_tts.pack.download",
                "ERR_LOCAL_TTS_DOWNLOAD_WRITE",
                format!("Failed flushing downloaded archive: {error}"),
            )
        })?;
        Ok(hex_encode(&hasher.finalize()))
    }
    .await;

    let actual_sha = match download_res {
        Ok(sha) => sha,
        Err(error) => {
            let _ = fs::remove_file(&tmp_archive);
            return Err(error);
        }
    };

    if let Some(expected) = expected_sha
        && actual_sha != expected
    {
        let _ = fs::remove_file(&tmp_archive);
        return Err(TtsError::new(
            "local_tts.pack.verify",
            "ERR_LOCAL_TTS_SHA256_MISMATCH",
            format!("SHA256 mismatch: expected {expected}, got {actual_sha}"),
        ));
    }

    update_progress(&progress, |p| {
        p.stage = "extracting".into();
    });

    let archive_for_extract = tmp_archive.clone();
    let tts_dir_for_extract = tts_dir.clone();
    let cancel_for_extract = cancel.clone();
    let staged = tokio::task::spawn_blocking(move || {
        let res = extract_tar_bz2_to_staging(
            &archive_for_extract,
            &tts_dir_for_extract,
            spec,
            &cancel_for_extract,
        );
        let _ = fs::remove_file(&archive_for_extract);
        res
    })
    .await
    .map_err(|error| {
        let _ = fs::remove_file(&tmp_archive);
        TtsError::new(
            "local_tts.pack.extract",
            "ERR_LOCAL_TTS_EXTRACT_JOIN",
            format!("Extraction worker failed: {error}"),
        )
    })??;
    Ok(staged)
}

pub fn remove_pack_dir(tts_dir: &Path, pack_id: &str) -> Result<(), TtsError> {
    if pack_spec(pack_id).is_none() {
        return Err(TtsError::new(
            "local_tts.pack.remove",
            "ERR_LOCAL_TTS_UNKNOWN_PACK",
            format!("Unsupported local TTS pack: {pack_id}"),
        ));
    }
    let dir = tts_dir.join(pack_id);
    if !dir.exists() {
        return Ok(());
    }
    match fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(TtsError::new(
            "local_tts.pack.remove",
            "ERR_LOCAL_TTS_REMOVE_FAILED",
            format!("Cannot remove model pack '{pack_id}': {error}"),
        )),
    }
}

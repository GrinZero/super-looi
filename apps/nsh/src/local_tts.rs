//! App-owned offline TTS host (`LocalTtsHost`) backed by `sherpa-onnx` v2.0.3 on iOS and Android.
//! Keeps at most one TTS model resident in memory, streams `.tar.bz2` model packs directly into
//! App private storage, and outputs 24 kHz mono PCM16LE for the existing `VoiceAudio` queue.
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::Notify;

mod ffi;
#[cfg(any(target_os = "ios", target_os = "android", test))]
mod multilingual_g2p;
mod pack;

use crate::local_tts::ffi::PLAYBACK_RATE;
use ffi::OfflineTtsEngine;
use pack::{
    DownloadProgress, PackDownloadContext, ResolvedPackFiles, TtsError, download_and_stage_pack,
    inspect_all_packs, remove_pack_dir, resolve_pack_for_load, update_progress,
};

/// Structured failure preserved across the JS boundary.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsFailure {
    pub stage: String,
    pub code: String,
    pub reason: String,
}

impl From<TtsError> for LocalTtsFailure {
    fn from(value: TtsError) -> Self {
        Self {
            stage: value.stage,
            code: value.code,
            reason: value.reason,
        }
    }
}

/// On-disk state of one known local TTS model pack slot.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsPackStatus {
    pub id: String,
    pub family: String,
    pub installed: bool,
    pub complete: bool,
    pub missing_files: Vec<String>,
    pub bytes_on_disk: f64,
    pub installed_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sid: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sample_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_languages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_error: Option<String>,
}

/// Pollable download & extraction progress snapshot.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsDownloadStatus {
    pub active: bool,
    pub pack_id: String,
    pub stage: String,
    pub downloaded_bytes: f64,
    pub total_bytes: f64,
    pub error_code: String,
    pub error_reason: String,
}

/// Generic native pack operation result (`installPack`, `removePack`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsOpResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<LocalTtsFailure>,
}

/// Snapshot of the single resident offline TTS engine.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsModelStatus {
    pub loaded: bool,
    pub pack_id: String,
    pub family: String,
    pub sample_rate: u32,
    pub num_speakers: u32,
    pub speaking: bool,
}

/// Result returned by `LocalTtsHost.loadModel`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsLoadResult {
    pub ok: bool,
    pub pack_id: String,
    pub family: String,
    pub sample_rate: u32,
    pub num_speakers: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sid: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sample_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<LocalTtsFailure>,
}

/// Result returned by `LocalTtsHost.synthesize`.
#[derive(Clone, Debug)]
pub struct LocalTtsSynthResult {
    pub ok: bool,
    pub cancelled: bool,
    pub pcm24k: Vec<u8>,
    pub sample_rate: u32,
    pub native_sample_rate: u32,
    pub duration_ms: f64,
    pub synth_ms: f64,
    pub rtf: f64,
    pub failure: Option<LocalTtsFailure>,
}

#[derive(Clone, Debug, Default)]
struct ModelSnapshot {
    loaded: bool,
    pack_id: String,
    family: String,
    sample_rate: u32,
    num_speakers: u32,
}

struct SpeakingReset(Arc<AtomicBool>);

impl Drop for SpeakingReset {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn empty_load_error(pack_id: &str, error: TtsError) -> LocalTtsLoadResult {
    LocalTtsLoadResult {
        ok: false,
        pack_id: pack_id.to_owned(),
        family: String::new(),
        sample_rate: 0,
        num_speakers: 0,
        manifest_sid: None,
        manifest_sample_rate: None,
        failure: Some(error.into()),
    }
}

fn empty_synth_error(error: TtsError) -> LocalTtsSynthResult {
    LocalTtsSynthResult {
        ok: false,
        cancelled: false,
        pcm24k: Vec::new(),
        sample_rate: PLAYBACK_RATE,
        native_sample_rate: 0,
        duration_ms: 0.0,
        synth_ms: 0.0,
        rtf: 0.0,
        failure: Some(error.into()),
    }
}

/// Single-model local TTS engine host with on-demand pack download and cancellation.
pub struct LocalTtsHost {
    tts_dir: PathBuf,
    engine: Arc<tokio::sync::Mutex<Option<OfflineTtsEngine>>>,
    snapshot: Arc<Mutex<ModelSnapshot>>,
    active_generation: Arc<AtomicU64>,
    speaking: Arc<AtomicBool>,
    download_progress: Arc<Mutex<DownloadProgress>>,
    download_cancel: Arc<AtomicBool>,
    download_notify: Arc<Notify>,
    download_lock: Arc<tokio::sync::Mutex<()>>,
}

impl LocalTtsHost {
    /// True only on platforms where native offline TTS synthesis is compiled in (iOS and Android).
    pub fn supported(&self) -> bool {
        cfg!(any(target_os = "ios", target_os = "android"))
    }

    /// Absolute App sandbox path storing local TTS model packs.
    pub fn storage_dir(&self) -> String {
        self.tts_dir.to_string_lossy().into_owned()
    }

    /// Inspect all known model pack slots on disk.
    pub fn list_packs(&self) -> Vec<LocalTtsPackStatus> {
        inspect_all_packs(&self.tts_dir)
            .into_iter()
            .map(|entry| LocalTtsPackStatus {
                id: entry.id,
                family: entry.family.as_str().to_owned(),
                installed: entry.installed,
                complete: entry.complete,
                missing_files: entry.missing_files,
                bytes_on_disk: entry.bytes_on_disk as f64,
                // Each successful install swaps in a freshly populated staging directory.
                installed_revision: entry
                    .dir
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|elapsed| elapsed.as_nanos().to_string()),
                manifest_sid: entry.manifest.as_ref().map(|m| m.sid),
                manifest_sample_rate: entry.manifest.as_ref().and_then(|m| m.sample_rate),
                manifest_name: entry.manifest.as_ref().and_then(|m| m.name.clone()),
                manifest_version: entry.manifest.as_ref().and_then(|m| m.version.clone()),
                manifest_languages: entry.manifest.as_ref().and_then(|m| m.languages.clone()),
                manifest_error: entry.manifest_error,
            })
            .collect()
    }

    /// Poll live streaming download & extraction progress.
    pub fn download_status(&self) -> LocalTtsDownloadStatus {
        let guard = self
            .download_progress
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        LocalTtsDownloadStatus {
            active: guard.active,
            pack_id: guard.pack_id.clone(),
            stage: guard.stage.clone(),
            downloaded_bytes: guard.downloaded_bytes as f64,
            total_bytes: guard.total_bytes as f64,
            error_code: guard.error_code.clone(),
            error_reason: guard.error_reason.clone(),
        }
    }

    /// Request immediate cancellation of an in-flight download or extraction.
    pub fn cancel_download(&self) {
        self.download_cancel.store(true, Ordering::Release);
        self.download_notify.notify_waiters();
    }

    /// Instant status snapshot of the single loaded model.
    pub fn model_status(&self) -> LocalTtsModelStatus {
        let snap = self.snapshot.lock().unwrap_or_else(|e| e.into_inner());
        LocalTtsModelStatus {
            loaded: snap.loaded,
            pack_id: snap.pack_id.clone(),
            family: snap.family.clone(),
            sample_rate: snap.sample_rate,
            num_speakers: snap.num_speakers,
            speaking: self.speaking.load(Ordering::Acquire),
        }
    }

    /// Synchronously bump the cancellation token so any running synthesis aborts mid-sentence.
    pub fn cancel(&self) -> u32 {
        (self.active_generation.fetch_add(1, Ordering::AcqRel) + 1) as u32
    }

    /// Construct an idle local TTS host directly from a canonical `data_dir` for Runtime VM #2.
    pub(crate) fn from_data_dir(data_dir: &std::path::Path) -> Self {
        Self {
            tts_dir: data_dir.join("tts"),
            engine: Arc::new(tokio::sync::Mutex::new(None)),
            snapshot: Arc::new(Mutex::new(ModelSnapshot::default())),
            active_generation: Arc::new(AtomicU64::new(0)),
            speaking: Arc::new(AtomicBool::new(false)),
            download_progress: Arc::new(Mutex::new(DownloadProgress::default())),
            download_cancel: Arc::new(AtomicBool::new(false)),
            download_notify: Arc::new(Notify::new()),
            download_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub(crate) async fn install_pack(
        &self,
        pack_id: String,
        url: String,
        expected_sha256: Option<String>,
        bearer_token: Option<String>,
    ) -> LocalTtsOpResult {
        let Ok(download_guard) = self.download_lock.clone().try_lock_owned() else {
            return LocalTtsOpResult {
                ok: false,
                failure: Some(
                    TtsError::new(
                        "local_tts.pack.download",
                        "ERR_LOCAL_TTS_DOWNLOAD_BUSY",
                        "Another model pack operation is already in progress",
                    )
                    .into(),
                ),
            };
        };
        let tts_dir = self.tts_dir.clone();
        let progress = self.download_progress.clone();
        let cancel = self.download_cancel.clone();
        let cancel_notify = self.download_notify.clone();
        let engine = self.engine.clone();
        let snapshot = self.snapshot.clone();
        let active_generation = self.active_generation.clone();
        cancel.store(false, Ordering::Release);
        let result = tokio::spawn(async move {
            let _download_guard = download_guard;
            let staged_res = download_and_stage_pack(
                tts_dir,
                pack_id.clone(),
                url,
                expected_sha256,
                bearer_token,
                PackDownloadContext {
                    progress: progress.clone(),
                    cancel,
                    cancel_notify,
                },
            )
            .await;
            let commit_res = match staged_res {
                Ok(staged) => {
                    if snapshot
                        .lock()
                        .map(|s| s.loaded && s.pack_id == pack_id)
                        .unwrap_or(false)
                    {
                        active_generation.fetch_add(1, Ordering::AcqRel);
                    }
                    let mut engine_guard = engine.lock_owned().await;
                    if engine_guard.as_ref().is_some_and(|e| e.pack_id == pack_id) {
                        active_generation.fetch_add(1, Ordering::AcqRel);
                        let dropped = engine_guard.take();
                        if let Ok(mut snap) = snapshot.lock() {
                            *snap = ModelSnapshot::default();
                        }
                        let _ = tokio::task::spawn_blocking(move || drop(dropped)).await;
                    }
                    match tokio::task::spawn_blocking(move || staged.commit()).await {
                        Ok(res) => res,
                        Err(error) => Err(TtsError::new(
                            "local_tts.pack.install",
                            "ERR_LOCAL_TTS_INSTALL_JOIN",
                            format!("Install commit worker failed: {error}"),
                        )),
                    }
                }
                Err(error) => Err(error),
            };
            match &commit_res {
                Ok(()) => update_progress(&progress, |p| {
                    p.active = false;
                    p.pack_id = pack_id.clone();
                    p.stage = "ready".into();
                }),
                Err(error) => update_progress(&progress, |p| {
                    p.active = false;
                    p.pack_id = pack_id.clone();
                    p.stage = "error".into();
                    p.error_code = error.code.clone();
                    p.error_reason = error.reason.clone();
                }),
            }
            commit_res
        })
        .await;
        match result {
            Ok(Ok(())) => LocalTtsOpResult {
                ok: true,
                failure: None,
            },
            Ok(Err(error)) => LocalTtsOpResult {
                ok: false,
                failure: Some(error.into()),
            },
            Err(error) => LocalTtsOpResult {
                ok: false,
                failure: Some(
                    TtsError::new(
                        "local_tts.pack.download",
                        "ERR_LOCAL_TTS_DOWNLOAD_JOIN",
                        format!("Download background worker failed: {error}"),
                    )
                    .into(),
                ),
            },
        }
    }

    pub(crate) async fn remove_pack(&self, pack_id: String) -> LocalTtsOpResult {
        let Ok(_download_guard) = self.download_lock.clone().try_lock_owned() else {
            return LocalTtsOpResult {
                ok: false,
                failure: Some(
                    TtsError::new(
                        "local_tts.pack.remove",
                        "ERR_LOCAL_TTS_DOWNLOAD_BUSY",
                        "Cannot remove model pack while a download is in progress",
                    )
                    .into(),
                ),
            };
        };
        if self
            .snapshot
            .lock()
            .map(|s| s.loaded && s.pack_id == pack_id)
            .unwrap_or(false)
        {
            self.active_generation.fetch_add(1, Ordering::AcqRel);
        }
        let mut engine_guard = self.engine.clone().lock_owned().await;
        if engine_guard.as_ref().is_some_and(|e| e.pack_id == pack_id) {
            self.active_generation.fetch_add(1, Ordering::AcqRel);
            let dropped = engine_guard.take();
            if let Ok(mut snap) = self.snapshot.lock() {
                *snap = ModelSnapshot::default();
            }
            let _ = tokio::task::spawn_blocking(move || drop(dropped)).await;
        }
        let tts_dir = self.tts_dir.clone();
        let result = tokio::task::spawn_blocking(move || remove_pack_dir(&tts_dir, &pack_id))
            .await
            .map_err(|_| {
                TtsError::new(
                    "local_tts.pack.remove",
                    "ERR_LOCAL_TTS_REMOVE_JOIN",
                    "Model removal worker failed",
                )
            });
        drop(engine_guard);
        match result {
            Ok(Ok(())) => LocalTtsOpResult {
                ok: true,
                failure: None,
            },
            Ok(Err(error)) | Err(error) => LocalTtsOpResult {
                ok: false,
                failure: Some(error.into()),
            },
        }
    }

    pub(crate) async fn load_model(&self, pack_id: String) -> LocalTtsLoadResult {
        self.active_generation.fetch_add(1, Ordering::AcqRel);
        let mut guard = self.engine.clone().lock_owned().await;
        if let Some(previous) = guard.take() {
            if let Ok(mut snap) = self.snapshot.lock() {
                *snap = ModelSnapshot::default();
            }
            let _ = tokio::task::spawn_blocking(move || drop(previous)).await;
        }
        let tts_dir = self.tts_dir.clone();
        let pack_id_for_load = pack_id.clone();
        let load_outcome = tokio::task::spawn_blocking(move || {
            let resolved = resolve_pack_for_load(&tts_dir, &pack_id_for_load)?;
            let (manifest_sid, manifest_sample_rate) = match &resolved.files {
                ResolvedPackFiles::Vits {
                    manifest: Some(m), ..
                } => (Some(m.sid), m.sample_rate),
                _ => (None, None),
            };
            let loaded = OfflineTtsEngine::load(&resolved)?;
            Ok::<_, TtsError>((loaded, manifest_sid, manifest_sample_rate))
        })
        .await;
        let (loaded, manifest_sid, manifest_sample_rate) = match load_outcome {
            Ok(Ok(triple)) => triple,
            Ok(Err(error)) => return empty_load_error(&pack_id, error),
            Err(_) => {
                return empty_load_error(
                    &pack_id,
                    TtsError::new(
                        "local_tts.engine.load",
                        "ERR_LOCAL_TTS_LOAD_JOIN",
                        "Model load worker panicked or exited",
                    ),
                );
            }
        };
        let sample_rate = loaded.sample_rate;
        let num_speakers = loaded.num_speakers;
        let family = loaded.family.as_str().to_owned();
        if let Ok(mut snap) = self.snapshot.lock() {
            *snap = ModelSnapshot {
                loaded: true,
                pack_id: pack_id.clone(),
                family: family.clone(),
                sample_rate,
                num_speakers,
            };
        }
        *guard = Some(loaded);
        LocalTtsLoadResult {
            ok: true,
            pack_id,
            family,
            sample_rate,
            num_speakers,
            manifest_sid,
            manifest_sample_rate,
            failure: None,
        }
    }

    pub(crate) async fn unload_model(&self) -> LocalTtsModelStatus {
        self.active_generation.fetch_add(1, Ordering::AcqRel);
        let mut guard = self.engine.clone().lock_owned().await;
        if let Some(previous) = guard.take() {
            let _ = tokio::task::spawn_blocking(move || drop(previous)).await;
        }
        if let Ok(mut snap) = self.snapshot.lock() {
            *snap = ModelSnapshot::default();
        }
        LocalTtsModelStatus {
            loaded: false,
            pack_id: String::new(),
            family: String::new(),
            sample_rate: 0,
            num_speakers: 0,
            speaking: self.speaking.load(Ordering::Acquire),
        }
    }

    pub(crate) async fn synthesize(
        &self,
        text: String,
        sid: i32,
        speed: f64,
        lang: Option<String>,
        num_steps: Option<i32>,
        silence_scale: Option<f64>,
    ) -> LocalTtsSynthResult {
        let trimmed = text.trim().to_owned();
        if trimmed.is_empty() {
            return empty_synth_error(TtsError::new(
                "local_tts.engine.synthesize",
                "ERR_LOCAL_TTS_EMPTY_TEXT",
                "Cannot synthesize empty text",
            ));
        }
        let my_generation = self.active_generation.load(Ordering::Acquire);
        let guard = self.engine.clone().lock_owned().await;
        if self.active_generation.load(Ordering::Acquire) != my_generation {
            return LocalTtsSynthResult {
                ok: true,
                cancelled: true,
                pcm24k: Vec::new(),
                sample_rate: PLAYBACK_RATE,
                native_sample_rate: 0,
                duration_ms: 0.0,
                synth_ms: 0.0,
                rtf: 0.0,
                failure: None,
            };
        }
        if guard.is_none() {
            return empty_synth_error(TtsError::new(
                "local_tts.engine.synthesize",
                "ERR_LOCAL_TTS_NOT_LOADED",
                "No local TTS model is currently loaded",
            ));
        }
        self.speaking.store(true, Ordering::Release);
        let reset = SpeakingReset(self.speaking.clone());
        let active_gen_worker = self.active_generation.clone();
        let steps = num_steps.unwrap_or(0);
        let silence = silence_scale.unwrap_or(0.2) as f32;
        let speed_f32 = speed as f32;
        let outcome = tokio::task::spawn_blocking(move || {
            let _reset = reset;
            let engine_ref = guard.as_ref().expect("checked loaded");
            engine_ref.generate(
                &trimmed,
                sid,
                speed_f32,
                lang.as_deref(),
                steps,
                silence,
                &active_gen_worker,
                my_generation,
            )
        })
        .await;
        match outcome {
            Ok(Ok(generated)) => LocalTtsSynthResult {
                ok: true,
                cancelled: generated.cancelled,
                pcm24k: generated.pcm24k,
                sample_rate: PLAYBACK_RATE,
                native_sample_rate: generated.native_sample_rate,
                duration_ms: generated.duration_ms,
                synth_ms: generated.synth_ms,
                rtf: generated.rtf,
                failure: None,
            },
            Ok(Err(error)) => empty_synth_error(error),
            Err(_) => empty_synth_error(TtsError::new(
                "local_tts.engine.synthesize",
                "ERR_LOCAL_TTS_SYNTH_JOIN",
                "Synthesis worker panicked or exited",
            )),
        }
    }
}

impl Drop for LocalTtsHost {
    fn drop(&mut self) {
        self.active_generation.fetch_add(1, Ordering::AcqRel);
        self.download_cancel.store(true, Ordering::Release);
        self.download_notify.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::pack::{
        PACK_LOOI_VITS_ZH, PACK_SUPERTONIC_3_INT8, PACK_ZH_VITS_THERESA, discover_rule_fsts,
        extract_tar_bz2_atomic, inspect_all_packs, pack_spec, parse_student_manifest, race_cancel,
        remove_pack_dir, resolve_pack_for_load,
    };
    use super::*;
    use bzip2::{Compression, write::BzEncoder};
    use std::fs::{self, File};
    use std::io::Write;
    use tempfile::TempDir;

    fn build_tar_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_buf);
            for (name, data) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                builder.append_data(&mut header, *name, *data).unwrap();
            }
            builder.finish().unwrap();
        }
        tar_buf
    }

    fn write_tar_bz2(path: &std::path::Path, entries: &[(&str, &[u8])]) {
        let tar_bytes = build_tar_bytes(entries);
        let file = File::create(path).unwrap();
        let mut encoder = BzEncoder::new(file, Compression::fast());
        encoder.write_all(&tar_bytes).unwrap();
        encoder.finish().unwrap();
    }

    fn write_multistream_tar_bz2(path: &std::path::Path, entries: &[(&str, &[u8])]) {
        let tar_bytes = build_tar_bytes(entries);
        let mid = tar_bytes.len() / 2;
        let mut out = File::create(path).unwrap();
        for chunk in [&tar_bytes[..mid], &tar_bytes[mid..]] {
            let mut enc = BzEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(chunk).unwrap();
            let compressed = enc.finish().unwrap();
            out.write_all(&compressed).unwrap();
        }
    }

    #[test]
    fn parses_valid_and_rejects_invalid_student_manifest() {
        let default_sid = parse_student_manifest(
            r#"{"name":"LOOI Student","version":"1.0","sample_rate":22050}"#,
        )
        .unwrap();
        assert_eq!(default_sid.sid, 0);
        assert_eq!(default_sid.sample_rate, Some(22050));
        assert_eq!(default_sid.name.as_deref(), Some("LOOI Student"));
        assert_eq!(default_sid.version.as_deref(), Some("1.0"));

        let custom_sid = parse_student_manifest(r#"{"speaker_id":0,"sampleRate":24000}"#).unwrap();
        assert_eq!(custom_sid.sid, 0);
        assert_eq!(custom_sid.sample_rate, Some(24000));

        let bad_json = parse_student_manifest("{not json").unwrap_err();
        assert_eq!(bad_json.code, "ERR_LOCAL_TTS_INVALID_MANIFEST");

        let negative_sid = parse_student_manifest(r#"{"sid":-1}"#).unwrap_err();
        assert_eq!(negative_sid.code, "ERR_LOCAL_TTS_INVALID_MANIFEST");

        let bad_rate = parse_student_manifest(r#"{"sample_rate":100}"#).unwrap_err();
        assert_eq!(bad_rate.code, "ERR_LOCAL_TTS_INVALID_MANIFEST");
    }

    #[test]
    fn extracts_wrapped_and_multistream_tar_bz2_and_discovers_rule_fsts() {
        let temp = TempDir::new().unwrap();
        let archive = temp.path().join("theresa.tar.bz2");
        write_multistream_tar_bz2(
            &archive,
            &[
                ("vits-zh-hf-theresa/theresa.onnx", b"onnx-bytes-0123456789"),
                ("vits-zh-hf-theresa/tokens.txt", b"a 1\n"),
                ("vits-zh-hf-theresa/lexicon.txt", b"ni3 a\n"),
                ("vits-zh-hf-theresa/number.fst", b"fst1"),
                ("vits-zh-hf-theresa/phone.fst", b"fst2"),
                ("vits-zh-hf-theresa/custom.fst", b"fst3"),
            ],
        );

        let tts_dir = temp.path().join("tts");
        let cancel = AtomicBool::new(false);
        extract_tar_bz2_atomic(
            &archive,
            &tts_dir,
            pack_spec(PACK_ZH_VITS_THERESA).unwrap(),
            &cancel,
        )
        .unwrap();

        let packs = inspect_all_packs(&tts_dir);
        let theresa = packs.iter().find(|p| p.id == PACK_ZH_VITS_THERESA).unwrap();
        assert!(theresa.installed);
        assert!(theresa.complete);
        assert!(theresa.missing_files.is_empty());
        assert!(theresa.bytes_on_disk > 0);

        let fsts = discover_rule_fsts(&theresa.dir);
        let names: Vec<String> = fsts
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["phone.fst", "number.fst", "custom.fst"]);

        let resolved = resolve_pack_for_load(&tts_dir, PACK_ZH_VITS_THERESA).unwrap();
        assert_eq!(resolved.id, PACK_ZH_VITS_THERESA);

        remove_pack_dir(&tts_dir, PACK_ZH_VITS_THERESA).unwrap();
        assert!(!tts_dir.join(PACK_ZH_VITS_THERESA).exists());
        // Idempotent second removal succeeds.
        remove_pack_dir(&tts_dir, PACK_ZH_VITS_THERESA).unwrap();
    }

    #[test]
    fn rejects_oversized_manifest_and_cleans_staging() {
        let temp = TempDir::new().unwrap();
        let archive = temp.path().join("large.tar.bz2");
        let data = vec![b' '; 1024 * 1024 + 1];
        write_tar_bz2(&archive, &[("pack/manifest.json", &data)]);
        let err = extract_tar_bz2_atomic(
            &archive,
            temp.path(),
            pack_spec(PACK_LOOI_VITS_ZH).unwrap(),
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert_eq!(err.code, "ERR_LOCAL_TTS_PACK_TOO_LARGE");
        assert!(!temp.path().join(".looi-vits-zh.staging").exists());
    }

    #[test]
    fn rejects_incomplete_archive_without_clobbering_existing_pack() {
        let temp = TempDir::new().unwrap();
        let tts_dir = temp.path().join("tts");
        let existing_dir = tts_dir.join(PACK_SUPERTONIC_3_INT8);
        fs::create_dir_all(&existing_dir).unwrap();
        fs::write(existing_dir.join("sentinel.txt"), b"keep").unwrap();

        let bad_archive = temp.path().join("incomplete.tar.bz2");
        write_tar_bz2(&bad_archive, &[("supertonic/tts.json", b"{}")]);

        let cancel = AtomicBool::new(false);
        let err = extract_tar_bz2_atomic(
            &bad_archive,
            &tts_dir,
            pack_spec(PACK_SUPERTONIC_3_INT8).unwrap(),
            &cancel,
        )
        .unwrap_err();
        assert_eq!(err.code, "ERR_LOCAL_TTS_INCOMPLETE_PACK");
        assert!(existing_dir.join("sentinel.txt").is_file());
    }

    #[test]
    fn rejects_path_traversal_entries_in_archive() {
        let temp = TempDir::new().unwrap();
        let archive = temp.path().join("evil.tar.bz2");
        let file = File::create(&archive).unwrap();
        let encoder = BzEncoder::new(file, Compression::fast());
        let mut builder = tar::Builder::new(encoder);
        let mut header = tar::Header::new_gnu();
        let payload = b"owned";
        header.set_size(payload.len() as u64);
        header.set_mode(0o644);
        header.set_entry_type(tar::EntryType::Regular);
        let path_bytes = b"../escape.txt";
        header.as_gnu_mut().unwrap().name[..path_bytes.len()].copy_from_slice(path_bytes);
        header.set_cksum();
        builder.append(&header, &payload[..]).unwrap();
        let encoder = builder.into_inner().unwrap();
        encoder.finish().unwrap();

        let tts_dir = temp.path().join("tts");
        let cancel = AtomicBool::new(false);
        let err = extract_tar_bz2_atomic(
            &archive,
            &tts_dir,
            pack_spec(PACK_LOOI_VITS_ZH).unwrap(),
            &cancel,
        )
        .unwrap_err();
        assert_eq!(err.code, "ERR_LOCAL_TTS_ARCHIVE_PATH");
        assert!(!temp.path().join("escape.txt").exists());
    }

    #[test]
    fn student_slot_resolution_reads_manifest_and_desktop_reports_unsupported_host() {
        let temp = TempDir::new().unwrap();
        let tts_dir = temp.path().join("tts");
        let slot = tts_dir.join(PACK_LOOI_VITS_ZH);
        fs::create_dir_all(&slot).unwrap();
        fs::write(slot.join("model.onnx"), b"fake-onnx").unwrap();
        fs::write(slot.join("tokens.txt"), b"a 1\n").unwrap();
        fs::write(slot.join("lexicon.txt"), b"ni3 a\n").unwrap();
        fs::write(
            slot.join("manifest.json"),
            br#"{"sid":0,"sample_rate":44100,"name":"LOOI Student Ershuji 7-Lang","languages":["zh","en","de","fr","it","ja","ko"]}"#,
        )
        .unwrap();

        let resolved = resolve_pack_for_load(&tts_dir, PACK_LOOI_VITS_ZH).unwrap();
        match &resolved.files {
            ResolvedPackFiles::Vits {
                manifest: Some(m), ..
            } => {
                assert_eq!(m.sid, 0);
                assert_eq!(m.sample_rate, Some(44100));
                assert_eq!(
                    m.languages.as_deref(),
                    Some(
                        &[
                            "zh".to_owned(),
                            "en".to_owned(),
                            "de".to_owned(),
                            "fr".to_owned(),
                            "it".to_owned(),
                            "ja".to_owned(),
                            "ko".to_owned(),
                        ][..]
                    )
                );
            }
            other => panic!("expected Vits with manifest, got {other:?}"),
        }

        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            let err = OfflineTtsEngine::load(&resolved)
                .err()
                .expect("desktop error");
            assert_eq!(err.stage, "local_tts.host");
            assert_eq!(err.code, "ERR_LOCAL_TTS_UNSUPPORTED_HOST");
        }
    }

    #[test]
    fn extraction_aborts_when_cancelled() {
        let temp = TempDir::new().unwrap();
        let archive = temp.path().join("cancel.tar.bz2");
        write_tar_bz2(
            &archive,
            &[
                ("looi-vits-zh/model.onnx", b"1234"),
                ("looi-vits-zh/tokens.txt", b"a 1"),
                ("looi-vits-zh/lexicon.txt", b"a 1"),
                ("looi-vits-zh/manifest.json", br#"{"sid":0}"#),
            ],
        );
        let tts_dir = temp.path().join("tts");
        let cancel = AtomicBool::new(true);
        let err = extract_tar_bz2_atomic(
            &archive,
            &tts_dir,
            pack_spec(PACK_LOOI_VITS_ZH).unwrap(),
            &cancel,
        )
        .unwrap_err();
        assert_eq!(err.code, "ERR_LOCAL_TTS_CANCELLED");
        assert!(!tts_dir.join(PACK_LOOI_VITS_ZH).exists());
    }

    #[test]
    fn normalizes_hf_raw_repo_urls_and_keeps_tar_bz2_archive_mode() {
        assert_eq!(
            pack::normalize_raw_files_base_url("https://huggingface.co/example/voice-pack")
                .as_deref(),
            Some("https://huggingface.co/example/voice-pack/resolve/main")
        );
        assert_eq!(
            pack::normalize_raw_files_base_url(
                "https://huggingface.co/example/voice-pack/tree/main/"
            )
            .as_deref(),
            Some("https://huggingface.co/example/voice-pack/resolve/main")
        );
        assert_eq!(
            pack::normalize_raw_files_base_url(
                "https://huggingface.co/example/voice-pack/resolve/main/manifest.json"
            )
            .as_deref(),
            Some("https://huggingface.co/example/voice-pack/resolve/main")
        );
        assert_eq!(
            pack::normalize_raw_files_base_url(
                "https://huggingface.co/example/voice-pack/resolve/main/looi-vits-zh.tar.bz2"
            ),
            None
        );
    }

    #[tokio::test]
    async fn race_cancel_aborts_stalled_future_immediately() {
        let cancel = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        let cancel_trigger = cancel.clone();
        let notify_trigger = notify.clone();
        let handle = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            cancel_trigger.store(true, Ordering::Release);
            notify_trigger.notify_waiters();
        });
        let result = race_cancel(std::future::pending::<()>(), &cancel, &notify).await;
        handle.await.unwrap();
        let err = result.unwrap_err();
        assert_eq!(err.code, "ERR_LOCAL_TTS_CANCELLED");
    }
}

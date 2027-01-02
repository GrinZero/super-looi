//! Local ASR runners: `SenseVoiceRunner` (90s idle unload) and `StreamingAsrRunner` (50-frame drop-newest).

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[path = "asr_mobile.rs"]
mod mobile;

pub const SENSEVOICE_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
pub const MAX_STREAMING_FRAMES: usize = 50; // 1 second at 20 ms/frame

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamingPartial {
    pub text: String,
    pub is_endpoint: bool,
}

pub fn asr_error(code: &str, msg: impl std::fmt::Display) -> String {
    format!("asr.local:{code}:{msg}")
}

pub fn parse_wav_or_pcm16(bytes: &[u8], sample_rate: u32) -> Result<(u32, Vec<f32>), String> {
    if bytes.is_empty() {
        return Err(asr_error("ERR_AUDIO_EMPTY", "Audio buffer is empty"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        let (mut pos, mut ch, mut rate, mut bits, mut tag) = (12usize, 0u16, 0u32, 0u16, 0u16);
        let mut data: Option<&[u8]> = None;
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let len = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
            pos += 8;
            if pos + len > bytes.len() {
                return Err(asr_error("ERR_AUDIO_FORMAT", "Truncated WAV chunk"));
            }
            let body = &bytes[pos..pos + len];
            if id == b"fmt " && body.len() >= 16 {
                tag = u16::from_le_bytes([body[0], body[1]]);
                ch = u16::from_le_bytes([body[2], body[3]]);
                rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
                bits = u16::from_le_bytes([body[14], body[15]]);
            } else if id == b"data" {
                data = Some(body);
                break;
            }
            pos += len + (len & 1);
        }
        if tag != 1 || bits != 16 || ch == 0 || rate == 0 {
            return Err(asr_error(
                "ERR_AUDIO_FORMAT",
                format!("Unsupported WAV tag={tag} bits={bits} ch={ch} sr={rate}"),
            ));
        }
        let pcm = data.ok_or_else(|| asr_error("ERR_AUDIO_FORMAT", "WAV missing data chunk"))?;
        return Ok((rate, pcm16_to_mono_f32(pcm, ch as usize)?));
    }
    if sample_rate == 0 {
        return Err(asr_error(
            "ERR_AUDIO_FORMAT",
            "Sample rate must be positive",
        ));
    }
    Ok((sample_rate, pcm16_to_mono_f32(bytes, 1)?))
}

fn pcm16_to_mono_f32(bytes: &[u8], channels: usize) -> Result<Vec<f32>, String> {
    const INV_I16: f32 = 1.0 / 32768.0;
    let stride = channels * 2;
    if !bytes.len().is_multiple_of(stride) {
        return Err(asr_error("ERR_AUDIO_FORMAT", "PCM16 buffer is misaligned"));
    }
    if channels == 1 {
        return Ok(bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 * INV_I16)
            .collect());
    }
    let inv_scale = INV_I16 / channels as f32;
    let mut out = Vec::with_capacity(bytes.len() / stride);
    for frame in bytes.chunks_exact(stride) {
        let mut sum = 0.0f32;
        for c in 0..channels {
            sum += i16::from_le_bytes([frame[c * 2], frame[c * 2 + 1]]) as f32;
        }
        out.push(sum * inv_scale);
    }
    Ok(out)
}

pub fn strip_sensevoice_tags(raw: &str) -> String {
    let (mut out, mut rest) = (String::with_capacity(raw.len()), raw);
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("|>") {
            rest = &rest[start + 4 + end..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// Detected offline ASR model layout inside a model directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OfflineAsrModelFiles {
    SenseVoice {
        model: PathBuf,
        tokens: PathBuf,
    },
    Whisper {
        encoder: PathBuf,
        decoder: PathBuf,
        tokens: PathBuf,
    },
}

/// Detects whether `dir` contains a Whisper (`encoder.int8.onnx` + `decoder.int8.onnx`)
/// or SenseVoice (`model.int8.onnx`) offline ASR package.
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn resolve_offline_asr_files(dir: &Path) -> Result<OfflineAsrModelFiles, String> {
    let tokens = dir.join("tokens.txt");
    if !tokens.is_file() {
        return Err(asr_error(
            "ERR_MODEL_MISSING",
            format!("Missing file {}", tokens.display()),
        ));
    }
    let whisper_enc = dir.join("encoder.int8.onnx");
    let whisper_dec = dir.join("decoder.int8.onnx");
    if whisper_enc.is_file() || whisper_dec.is_file() {
        if !whisper_enc.is_file() {
            return Err(asr_error(
                "ERR_MODEL_MISSING",
                format!("Missing file {}", whisper_enc.display()),
            ));
        }
        if !whisper_dec.is_file() {
            return Err(asr_error(
                "ERR_MODEL_MISSING",
                format!("Missing file {}", whisper_dec.display()),
            ));
        }
        return Ok(OfflineAsrModelFiles::Whisper {
            encoder: whisper_enc,
            decoder: whisper_dec,
            tokens,
        });
    }
    let sv_model = dir.join("model.int8.onnx");
    if !sv_model.is_file() {
        return Err(asr_error(
            "ERR_MODEL_MISSING",
            format!("Missing file {}", sv_model.display()),
        ));
    }
    Ok(OfflineAsrModelFiles::SenseVoice {
        model: sv_model,
        tokens,
    })
}

pub trait SenseVoiceBackend: Send {
    fn decode(&mut self, sample_rate: u32, samples: &[f32]) -> Result<String, String>;
}

type SenseVoiceLoader =
    Arc<dyn Fn(&Path) -> Result<Box<dyn SenseVoiceBackend>, String> + Send + Sync>;

const MAX_PENDING_LOCAL_ASR_JOBS: usize = 8;

enum SenseVoiceMsg {
    SetDir(Option<PathBuf>),
    Prewarm,
    Unload(mpsc::Sender<()>),
    Transcribe {
        wav_or_pcm: Vec<u8>,
        sample_rate: u32,
        reply: mpsc::Sender<Result<String, String>>,
    },
    TranscribeF32 {
        utterance_id: String,
        sample_rate: u32,
        samples: Vec<f32>,
    },
    Shutdown,
}

#[derive(Default)]
struct PendingLocalAsrJob {
    result: Option<Result<String, String>>,
    metrics: Option<LocalAsrMetrics>,
    waiters: Vec<mpsc::Sender<Result<String, String>>>,
    cancelled: bool,
}

struct PendingLocalAsrState {
    stopped: bool,
    entries: VecDeque<(String, PendingLocalAsrJob)>,
}

struct SenseVoiceQueue {
    items: VecDeque<SenseVoiceMsg>,
    loaded: bool,
    stopped: bool,
}

struct StopSenseVoiceOnDrop {
    pair: Arc<(Mutex<SenseVoiceQueue>, Condvar)>,
    jobs: Arc<Mutex<PendingLocalAsrState>>,
}

impl Drop for StopSenseVoiceOnDrop {
    fn drop(&mut self) {
        {
            let mut q = self.pair.0.lock().unwrap_or_else(|e| e.into_inner());
            q.loaded = false;
            q.stopped = true;
            q.items.clear();
        }
        {
            let mut state = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            state.stopped = true;
            for (_, mut job) in state.entries.drain(..) {
                for waiter in job.waiters.drain(..) {
                    let _ = waiter.send(Err(asr_error(
                        "ERR_WORKER_STOPPED",
                        "SenseVoice worker stopped",
                    )));
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalAsrMetrics {
    pub model_load_ms: u64,
    pub decode_ms: u64,
    pub audio_ms: u64,
}

pub struct SenseVoiceRunner {
    queue: Arc<(Mutex<SenseVoiceQueue>, Condvar)>,
    jobs: Arc<Mutex<PendingLocalAsrState>>,
    last_metrics: Arc<Mutex<Option<LocalAsrMetrics>>>,
    next_utterance_seq: AtomicU64,
    worker: Option<JoinHandle<()>>,
}

impl SenseVoiceRunner {
    pub fn new() -> Self {
        Self::with_loader(SENSEVOICE_IDLE_TIMEOUT, Arc::new(mobile::load_sensevoice))
    }

    pub fn with_loader(idle_timeout: Duration, loader: SenseVoiceLoader) -> Self {
        let pair = Arc::new((
            Mutex::new(SenseVoiceQueue {
                items: VecDeque::new(),
                loaded: false,
                stopped: false,
            }),
            Condvar::new(),
        ));
        let jobs = Arc::new(Mutex::new(PendingLocalAsrState {
            stopped: false,
            entries: VecDeque::with_capacity(MAX_PENDING_LOCAL_ASR_JOBS),
        }));
        let last_metrics = Arc::new(Mutex::new(None));
        let (wp, wj, lm) = (pair.clone(), jobs.clone(), last_metrics.clone());
        let worker = thread::Builder::new()
            .name("looi-sensevoice".into())
            .spawn(move || Self::worker_loop(wp, wj, lm, idle_timeout, loader))
            .ok();
        if worker.is_none() {
            if let Ok(mut q) = pair.0.lock() {
                q.stopped = true;
            }
            if let Ok(mut state) = jobs.lock() {
                state.stopped = true;
            }
        }
        Self {
            queue: pair,
            jobs,
            last_metrics,
            next_utterance_seq: AtomicU64::new(0),
            worker,
        }
    }

    fn worker_dead(&self) -> bool {
        self.worker
            .as_ref()
            .is_none_or(|worker| worker.is_finished())
    }

    pub fn take_last_metrics_json(&self) -> String {
        let taken = self.last_metrics.lock().ok().and_then(|mut g| g.take());
        match taken {
            Some(m) => serde_json::json!({
                "modelLoadMs": m.model_load_ms,
                "decodeMs": m.decode_ms,
                "audioMs": m.audio_ms,
            })
            .to_string(),
            None => String::new(),
        }
    }

    pub fn set_model_dir(&self, dir: Option<PathBuf>) {
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            g.items.push_back(SenseVoiceMsg::SetDir(dir));
            cv.notify_one();
        }
    }

    pub fn prewarm(&self) {
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            g.items.push_back(SenseVoiceMsg::Prewarm);
            cv.notify_one();
        }
    }

    #[cfg(test)]
    pub fn is_loaded(&self) -> bool {
        self.queue.0.lock().map(|g| g.loaded).unwrap_or(false)
    }

    pub fn request_unload(&self) -> Result<mpsc::Receiver<()>, String> {
        if self.worker_dead() {
            return Err(asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"));
        }
        let (tx, rx) = mpsc::channel();
        let (lock, cv) = &*self.queue;
        let mut queue = lock
            .lock()
            .map_err(|_| asr_error("ERR_LOCK_POISONED", "SenseVoice queue unavailable"))?;
        if queue.stopped {
            return Err(asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"));
        }
        queue
            .items
            .retain(|msg| !matches!(msg, SenseVoiceMsg::Prewarm));
        queue.items.push_back(SenseVoiceMsg::Unload(tx));
        cv.notify_one();
        Ok(rx)
    }

    /// Submit a zero-copy `f32` utterance with a monotonic runner-scoped ID so
    /// restarting `GateWorker` across sessions can never collide with prior jobs.
    pub fn submit_utterance_f32(&self, sample_rate: u32, samples: Vec<f32>) -> String {
        let seq = self.next_utterance_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let utterance_id = format!("local_asr_{seq}");
        self.submit_utterance_f32_with_id(utterance_id.clone(), sample_rate, samples);
        utterance_id
    }

    pub fn submit_utterance_f32_with_id(
        &self,
        utterance_id: String,
        sample_rate: u32,
        samples: Vec<f32>,
    ) {
        let mut evicted_ids = Vec::new();
        if let Ok(mut state) = self.jobs.lock() {
            if state.stopped || self.worker_dead() {
                return;
            }
            while state.entries.len() >= MAX_PENDING_LOCAL_ASR_JOBS {
                let evict_pos = state
                    .entries
                    .iter()
                    .position(|(_, j)| j.result.is_some() || j.cancelled)
                    .or_else(|| state.entries.iter().position(|(_, j)| j.waiters.is_empty()))
                    .unwrap_or(0);
                if let Some((evicted_id, mut evicted_job)) = state.entries.remove(evict_pos) {
                    for waiter in evicted_job.waiters.drain(..) {
                        let _ = waiter.send(Err(asr_error(
                            "ERR_QUEUE_OVERFLOW",
                            "Local ASR utterance queue overflow",
                        )));
                    }
                    evicted_ids.push(evicted_id);
                }
            }
            state
                .entries
                .push_back((utterance_id.clone(), PendingLocalAsrJob::default()));
        }
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            if g.stopped {
                return;
            }
            if !evicted_ids.is_empty() {
                g.items.retain(|msg| {
                    !matches!(
                        msg,
                        SenseVoiceMsg::TranscribeF32 { utterance_id: id, .. }
                            if evicted_ids.iter().any(|e| e == id)
                    )
                });
            }
            g.items.push_back(SenseVoiceMsg::TranscribeF32 {
                utterance_id,
                sample_rate,
                samples,
            });
            cv.notify_one();
        }
    }

    pub fn await_utterance(&self, utterance_id: &str) -> Result<String, String> {
        let rx = {
            let mut state = self
                .jobs
                .lock()
                .map_err(|_| asr_error("ERR_LOCK_POISONED", "SenseVoice jobs unavailable"))?;
            let Some(pos) = state.entries.iter().position(|(id, _)| id == utterance_id) else {
                if state.stopped || self.worker_dead() {
                    return Err(asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"));
                }
                return Err(asr_error(
                    "ERR_UTTERANCE_NOT_FOUND",
                    format!("Local ASR utterance {utterance_id} not found"),
                ));
            };
            if state.entries[pos].1.cancelled {
                state.entries.remove(pos);
                return Err(asr_error("ERR_ASR_ABORTED", "Local ASR request aborted"));
            }
            if state.entries[pos].1.result.is_some() {
                let (_, job) = state.entries.remove(pos).unwrap();
                if let Some(metrics) = job.metrics
                    && let Ok(mut lm) = self.last_metrics.lock()
                {
                    *lm = Some(metrics);
                }
                return job.result.unwrap();
            }
            if state.stopped || self.worker_dead() {
                state.entries.remove(pos);
                return Err(asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"));
            }
            let (tx, rx) = mpsc::channel();
            state.entries[pos].1.waiters.push(tx);
            rx
        };
        let res = rx
            .recv()
            .map_err(|_| asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"))?;
        if let Ok(mut state) = self.jobs.lock()
            && let Some(pos) = state.entries.iter().position(|(id, _)| id == utterance_id)
            && let Some((_, job)) = state.entries.remove(pos)
            && let Some(metrics) = job.metrics
            && let Ok(mut lm) = self.last_metrics.lock()
        {
            *lm = Some(metrics);
        }
        res
    }

    pub fn cancel_utterance(&self, utterance_id: &str) {
        {
            let (lock, _) = &*self.queue;
            if let Ok(mut g) = lock.lock() {
                g.items.retain(|msg| {
                    !matches!(msg, SenseVoiceMsg::TranscribeF32 { utterance_id: id, .. } if id == utterance_id)
                });
            }
        }
        if let Ok(mut state) = self.jobs.lock()
            && let Some(pos) = state.entries.iter().position(|(id, _)| id == utterance_id)
        {
            let (_, mut job) = state.entries.remove(pos).unwrap();
            job.cancelled = true;
            for waiter in job.waiters.drain(..) {
                let _ = waiter.send(Err(asr_error(
                    "ERR_ASR_ABORTED",
                    "Local ASR request aborted",
                )));
            }
        }
    }

    /// Cancel all queued and pending zero-copy local ASR utterances when a session stops or releases models.
    pub fn cancel_all_pending(&self) {
        {
            let (lock, _) = &*self.queue;
            if let Ok(mut g) = lock.lock() {
                g.items
                    .retain(|msg| !matches!(msg, SenseVoiceMsg::TranscribeF32 { .. }));
            }
        }
        if let Ok(mut state) = self.jobs.lock() {
            for (_, mut job) in state.entries.drain(..) {
                job.cancelled = true;
                for waiter in job.waiters.drain(..) {
                    let _ = waiter.send(Err(asr_error(
                        "ERR_ASR_ABORTED",
                        "Local ASR request aborted",
                    )));
                }
            }
        }
    }

    pub fn transcribe(&self, wav_or_pcm: Vec<u8>, sample_rate: u32) -> Result<String, String> {
        if self.worker_dead() {
            return Err(asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"));
        }
        let (tx, rx) = mpsc::channel();
        {
            let (lock, cv) = &*self.queue;
            let mut g = lock
                .lock()
                .map_err(|_| asr_error("ERR_LOCK_POISONED", "SenseVoice queue unavailable"))?;
            if g.stopped {
                return Err(asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"));
            }
            g.items.push_back(SenseVoiceMsg::Transcribe {
                wav_or_pcm,
                sample_rate,
                reply: tx,
            });
            cv.notify_one();
        }
        rx.recv()
            .map_err(|_| asr_error("ERR_WORKER_STOPPED", "SenseVoice worker stopped"))?
    }

    fn decode_samples(
        dir: Option<&Path>,
        loaded: &mut Option<Box<dyn SenseVoiceBackend>>,
        loader: &SenseVoiceLoader,
        rate: u32,
        samples: &[f32],
    ) -> (Result<String, String>, Option<LocalAsrMetrics>) {
        if samples.is_empty() {
            return (
                Err(asr_error("ERR_AUDIO_EMPTY", "Audio buffer is empty")),
                None,
            );
        }
        if rate == 0 {
            return (
                Err(asr_error(
                    "ERR_AUDIO_FORMAT",
                    "Sample rate must be positive",
                )),
                None,
            );
        }
        let audio_ms = (samples.len() as u64).saturating_mul(1000) / (rate as u64);
        let model_load_ms = if loaded.is_none() {
            let Some(d) = dir else {
                return (
                    Err(asr_error(
                        "ERR_MODEL_DIR_UNSET",
                        "SenseVoice model directory is not configured",
                    )),
                    None,
                );
            };
            let load_start = Instant::now();
            match loader(d) {
                Ok(b) => {
                    *loaded = Some(b);
                    load_start.elapsed().as_millis() as u64
                }
                Err(e) => return (Err(e), None),
            }
        } else {
            0
        };
        let decode_start = Instant::now();
        let decoded = loaded
            .as_mut()
            .unwrap()
            .decode(rate, samples)
            .map(|t| strip_sensevoice_tags(&t));
        let decode_ms = decode_start.elapsed().as_millis() as u64;
        let metrics = decoded.is_ok().then_some(LocalAsrMetrics {
            model_load_ms,
            decode_ms,
            audio_ms,
        });
        (decoded, metrics)
    }

    fn worker_loop(
        pair: Arc<(Mutex<SenseVoiceQueue>, Condvar)>,
        jobs: Arc<Mutex<PendingLocalAsrState>>,
        last_metrics: Arc<Mutex<Option<LocalAsrMetrics>>>,
        idle: Duration,
        loader: SenseVoiceLoader,
    ) {
        let _stop_guard = StopSenseVoiceOnDrop {
            pair: pair.clone(),
            jobs: jobs.clone(),
        };
        let (lock, cv) = &*pair;
        let (mut dir, mut loaded): (Option<PathBuf>, Option<Box<dyn SenseVoiceBackend>>) =
            (None, None);
        loop {
            let msg = {
                let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
                g.loaded = loaded.is_some();
                while g.items.is_empty() {
                    if loaded.is_some() {
                        let (ng, to) = cv.wait_timeout(g, idle).unwrap_or_else(|e| e.into_inner());
                        g = ng;
                        if to.timed_out() && g.items.is_empty() {
                            loaded = None;
                            g.loaded = false;
                        }
                    } else {
                        g = cv.wait(g).unwrap_or_else(|e| e.into_inner());
                    }
                }
                g.items.pop_front().unwrap()
            };
            match msg {
                SenseVoiceMsg::Shutdown => break,
                SenseVoiceMsg::SetDir(next) => {
                    if next != dir {
                        dir = next;
                        loaded = None;
                    }
                }
                SenseVoiceMsg::Prewarm => {
                    if loaded.is_none()
                        && let Some(d) = dir.as_deref()
                        && let Ok(backend) = loader(d)
                    {
                        loaded = Some(backend);
                    }
                    if let Ok(mut g) = lock.lock() {
                        g.loaded = loaded.is_some();
                    }
                }
                SenseVoiceMsg::Unload(reply) => {
                    loaded = None;
                    lock.lock().unwrap_or_else(|e| e.into_inner()).loaded = false;
                    let _ = reply.send(());
                }
                SenseVoiceMsg::Transcribe {
                    wav_or_pcm,
                    sample_rate,
                    reply,
                } => {
                    let res = match parse_wav_or_pcm16(&wav_or_pcm, sample_rate) {
                        Ok((rate, samples)) => {
                            let (decoded, metrics) = Self::decode_samples(
                                dir.as_deref(),
                                &mut loaded,
                                &loader,
                                rate,
                                &samples,
                            );
                            if let Some(m) = metrics
                                && let Ok(mut lm) = last_metrics.lock()
                            {
                                *lm = Some(m);
                            }
                            decoded
                        }
                        Err(e) => Err(e),
                    };
                    if let Ok(mut g) = lock.lock() {
                        g.loaded = loaded.is_some();
                    }
                    let _ = reply.send(res);
                }
                SenseVoiceMsg::TranscribeF32 {
                    utterance_id,
                    sample_rate,
                    samples,
                } => {
                    let still_active = jobs
                        .lock()
                        .map(|state| {
                            state
                                .entries
                                .iter()
                                .any(|(id, j)| id == &utterance_id && !j.cancelled)
                        })
                        .unwrap_or(false);
                    if !still_active {
                        continue;
                    }
                    let (decoded, metrics) = Self::decode_samples(
                        dir.as_deref(),
                        &mut loaded,
                        &loader,
                        sample_rate,
                        &samples,
                    );
                    if let Some(m) = metrics
                        && let Ok(mut lm) = last_metrics.lock()
                    {
                        *lm = Some(m);
                    }
                    if let Ok(mut g) = lock.lock() {
                        g.loaded = loaded.is_some();
                    }
                    if let Ok(mut state) = jobs.lock()
                        && let Some((_, job)) =
                            state.entries.iter_mut().find(|(id, _)| id == &utterance_id)
                        && !job.cancelled
                    {
                        job.metrics = metrics;
                        let waiters: Vec<_> = std::mem::take(&mut job.waiters);
                        for waiter in waiters {
                            let _ = waiter.send(decoded.clone());
                        }
                        job.result = Some(decoded);
                    }
                }
            }
        }
    }
}

impl Drop for SenseVoiceRunner {
    fn drop(&mut self) {
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            g.items.push_back(SenseVoiceMsg::Shutdown);
            cv.notify_one();
        }
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}
/// Bounded 50-frame (1s) streaming queue that drops NEWEST incoming frames on overflow.
pub struct BoundedFrameQueue {
    frames: VecDeque<(u64, Vec<f32>)>,
    capacity: usize,
    dropped_newest: u64,
    stopped: bool,
    epoch: u64,
    pending_reset: bool,
}
impl BoundedFrameQueue {
    pub fn new(capacity: usize) -> Self {
        Self {
            frames: VecDeque::with_capacity(capacity),
            capacity,
            dropped_newest: 0,
            stopped: false,
            epoch: 0,
            pending_reset: false,
        }
    }
    pub fn push_drop_newest(&mut self, frame: Vec<f32>) -> bool {
        if self.stopped || self.frames.len() >= self.capacity {
            self.dropped_newest += 1;
            return false;
        }
        self.frames.push_back((self.epoch, frame));
        true
    }
    pub fn pop_tagged(&mut self) -> Option<(u64, Vec<f32>)> {
        self.frames.pop_front()
    }
    fn reset(&mut self) -> u64 {
        self.frames.clear();
        self.epoch = self.epoch.wrapping_add(1);
        self.pending_reset = true;
        self.epoch
    }
    pub fn len(&self) -> usize {
        self.frames.len()
    }
    pub fn dropped_newest(&self) -> u64 {
        self.dropped_newest
    }
}

pub trait StreamingBackend: Send {
    fn accept_and_decode(&mut self, samples: &[f32]) -> Result<Option<StreamingPartial>, String>;
    fn reset(&mut self);
}

pub struct StreamingAsrRunner {
    queue: Arc<(Mutex<BoundedFrameQueue>, Condvar)>,
    dropped_counter: Arc<AtomicU64>,
    reset_epoch: Arc<AtomicU64>,
    running: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl StreamingAsrRunner {
    pub fn start(
        dir: &Path,
        on_partial: impl Fn(StreamingPartial) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        Ok(Self::with_backend(
            Box::new(mobile::load_zipformer(dir)?),
            on_partial,
        ))
    }

    pub fn with_backend(
        mut backend: Box<dyn StreamingBackend>,
        on_partial: impl Fn(StreamingPartial) + Send + Sync + 'static,
    ) -> Self {
        let pair = Arc::new((
            Mutex::new(BoundedFrameQueue::new(MAX_STREAMING_FRAMES)),
            Condvar::new(),
        ));
        let dropped_counter = Arc::new(AtomicU64::new(0));
        let reset_epoch = Arc::new(AtomicU64::new(0));
        let running = Arc::new(AtomicBool::new(true));
        let (wp, we, wr) = (pair.clone(), reset_epoch.clone(), running.clone());
        let worker = thread::Builder::new()
            .name("looi-streaming-asr".into())
            .spawn(move || {
                let (lock, cv) = &*wp;
                while wr.load(Ordering::Acquire) {
                    let (need_reset, item) = {
                        let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while g.len() == 0
                            && !g.pending_reset
                            && !g.stopped
                            && wr.load(Ordering::Acquire)
                        {
                            g = cv.wait(g).unwrap_or_else(|e| e.into_inner());
                        }
                        if g.stopped || !wr.load(Ordering::Acquire) {
                            break;
                        }
                        let need_reset = std::mem::take(&mut g.pending_reset);
                        (need_reset, g.pop_tagged())
                    };
                    if need_reset {
                        backend.reset();
                    }
                    if let Some((frame_epoch, frame)) = item
                        && frame_epoch == we.load(Ordering::Acquire)
                        && let Ok(Some(partial)) = backend.accept_and_decode(&frame)
                        && frame_epoch == we.load(Ordering::Acquire)
                    {
                        on_partial(partial);
                    }
                }
            })
            .ok();
        Self {
            queue: pair,
            dropped_counter,
            reset_epoch,
            running,
            worker,
        }
    }

    #[cfg(test)]
    pub fn push_pcm16(&self, bytes: &[u8]) -> bool {
        let Ok(samples) = pcm16_to_mono_f32(bytes, 1) else {
            return false;
        };
        self.push_samples(samples)
    }

    pub fn push_i16(&self, samples: &[i16]) -> bool {
        const INV_I16: f32 = 1.0 / 32768.0;
        self.push_samples(samples.iter().map(|&s| s as f32 * INV_I16).collect())
    }

    fn push_samples(&self, samples: Vec<f32>) -> bool {
        if samples.is_empty() {
            return false;
        }
        let (lock, cv) = &*self.queue;
        let Ok(mut g) = lock.lock() else { return false };
        let ok = g.push_drop_newest(samples);
        self.dropped_counter
            .store(g.dropped_newest(), Ordering::Release);
        if ok {
            cv.notify_one();
        }
        ok
    }

    pub fn reset(&self) {
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            let next = g.reset();
            self.reset_epoch.store(next, Ordering::Release);
            cv.notify_one();
        }
    }

    #[cfg(test)]
    pub fn dropped_newest(&self) -> u64 {
        self.dropped_counter.load(Ordering::Acquire)
    }
}

impl Drop for StreamingAsrRunner {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
        let (lock, cv) = &*self.queue;
        if let Ok(mut g) = lock.lock() {
            g.stopped = true;
            cv.notify_all();
        }
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct SlowStreamingBackend {
        seen: Arc<Mutex<Vec<f32>>>,
        resets: Arc<AtomicUsize>,
        started: Option<mpsc::Sender<()>>,
        gate: mpsc::Receiver<()>,
        decoded_tx: mpsc::Sender<()>,
    }
    impl StreamingBackend for SlowStreamingBackend {
        fn accept_and_decode(
            &mut self,
            samples: &[f32],
        ) -> Result<Option<StreamingPartial>, String> {
            if let Some(tx) = self.started.take() {
                let _ = tx.send(());
            }
            let _ = self.gate.recv();
            let v = (samples[0] * 32768.0).round() as i32;
            self.seen.lock().unwrap().push(samples[0]);
            let _ = self.decoded_tx.send(());
            Ok(Some(StreamingPartial {
                text: format!("s{v}"),
                is_endpoint: false,
            }))
        }
        fn reset(&mut self) {
            self.resets.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn streaming_asr_50_frame_queue_drops_newest_on_overflow() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (started_tx, started_rx) = mpsc::channel();
        let (tx, rx) = mpsc::sync_channel::<()>(100);
        let (decoded_tx, decoded_rx) = mpsc::channel();
        let runner = StreamingAsrRunner::with_backend(
            Box::new(SlowStreamingBackend {
                seen: seen.clone(),
                resets: Arc::new(AtomicUsize::new(0)),
                started: Some(started_tx),
                gate: rx,
                decoded_tx,
            }),
            |_| {},
        );
        assert!(runner.push_pcm16(&1000i16.to_le_bytes().repeat(320)));
        started_rx.recv().unwrap();
        for i in 1..=65i16 {
            let accepted = runner.push_pcm16(&i.to_le_bytes().repeat(320));
            if i <= 50 {
                assert!(accepted, "frame {i} should fit in 50-frame queue");
            } else {
                assert!(!accepted, "frame {i} (>50) must drop NEWEST");
            }
        }
        assert_eq!(runner.dropped_newest(), 15);
        for _ in 0..51 {
            let _ = tx.send(());
        }
        for _ in 0..51 {
            decoded_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        drop(runner);
        let decoded = seen.lock().unwrap();
        assert_eq!(decoded.len(), 51);
        assert!((decoded[0] * 32768.0 - 1000.0).abs() < 0.1);
        assert!((decoded[1] * 32768.0 - 1.0).abs() < 0.1);
        assert!(
            (decoded[50] * 32768.0 - 50.0).abs() < 0.1,
            "oldest 50 queued frames preserved; newest dropped"
        );
    }

    #[test]
    fn streaming_asr_reset_clears_queue_drops_stale_partials_and_resets_backend() {
        let (seen, resets, partials) = (
            Arc::new(Mutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
            Arc::new(Mutex::new(Vec::new())),
        );
        let ((started_tx, started_rx), (tx, rx), (decoded_tx, decoded_rx)) = (
            mpsc::channel(),
            mpsc::sync_channel::<()>(16),
            mpsc::channel(),
        );
        let partials_c = partials.clone();
        let runner = StreamingAsrRunner::with_backend(
            Box::new(SlowStreamingBackend {
                seen: seen.clone(),
                resets: resets.clone(),
                started: Some(started_tx),
                gate: rx,
                decoded_tx,
            }),
            move |p| partials_c.lock().unwrap().push(p.text),
        );
        assert!(runner.push_pcm16(&1i16.to_le_bytes().repeat(320)));
        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(runner.push_pcm16(&2i16.to_le_bytes().repeat(320)));
        assert!(runner.push_pcm16(&3i16.to_le_bytes().repeat(320)));
        runner.reset();
        assert!(runner.push_i16(&[99i16; 320]));
        let _ = tx.send(());
        decoded_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let _ = tx.send(());
        decoded_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        drop(runner);
        assert_eq!(
            resets.load(Ordering::SeqCst),
            1,
            "backend.reset() must run on worker"
        );
        assert_eq!(
            seen.lock().unwrap().len(),
            2,
            "queued stale frames 2 and 3 must be dropped"
        );
        assert_eq!(
            partials.lock().unwrap().as_slice(),
            ["s99"],
            "in-flight stale partial s1 must be dropped"
        );
    }

    #[test]
    fn sensevoice_idle_unload_lazy_reload_and_error_format() {
        let loads = Arc::new(AtomicUsize::new(0));
        let loads_c = loads.clone();
        struct EchoAsr;
        impl SenseVoiceBackend for EchoAsr {
            fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
                Ok("<|zh|><|NEUTRAL|>你好世界。".into())
            }
        }
        let runner = SenseVoiceRunner::with_loader(
            Duration::from_millis(60),
            Arc::new(move |_| {
                loads_c.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(EchoAsr))
            }),
        );
        runner.prewarm();
        let err = runner.transcribe(vec![0; 640], 16000).unwrap_err();
        assert!(
            err.starts_with("asr.local:ERR_MODEL_DIR_UNSET:"),
            "got {err}"
        );
        runner.set_model_dir(Some(PathBuf::from("/tmp/sv")));
        assert_eq!(
            runner.transcribe(vec![0; 640], 16000).unwrap(),
            "你好世界。"
        );
        let metrics: serde_json::Value =
            serde_json::from_str(&runner.take_last_metrics_json()).unwrap();
        assert_eq!(metrics["audioMs"], 20);
        assert!(metrics["modelLoadMs"].is_u64() && metrics["decodeMs"].is_u64());
        assert_eq!(runner.take_last_metrics_json(), "");
        assert!(runner.is_loaded() && loads.load(Ordering::SeqCst) == 1);
        thread::sleep(Duration::from_millis(140));
        assert!(
            !runner.is_loaded(),
            "model should unload after idle timeout"
        );
        runner.prewarm();
        for _ in 0..40 {
            if runner.is_loaded() {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            runner.is_loaded(),
            "prewarm should load model in background"
        );
        assert_eq!(loads.load(Ordering::SeqCst), 2);
        assert_eq!(
            runner.transcribe(vec![0; 640], 16000).unwrap(),
            "你好世界。"
        );
        assert_eq!(
            loads.load(Ordering::SeqCst),
            2,
            "transcribe should reuse prewarmed model"
        );
        thread::sleep(Duration::from_millis(140));
        assert!(
            !runner.is_loaded(),
            "prewarmed model must still unload after idle timeout"
        );

        runner.transcribe(vec![0; 640], 16000).unwrap();
        runner.request_unload().unwrap().recv().unwrap();
        assert!(
            !runner.is_loaded(),
            "manual release should unload immediately"
        );
        assert_eq!(
            runner.transcribe(vec![0; 640], 16000).unwrap(),
            "你好世界。"
        );
        assert_eq!(loads.load(Ordering::SeqCst), 4);

        let fail_runner = SenseVoiceRunner::with_loader(
            Duration::from_millis(60),
            Arc::new(|_| Err("bad model".into())),
        );
        fail_runner.set_model_dir(Some(PathBuf::from("/tmp/bad")));
        fail_runner.prewarm();
        assert_eq!(
            fail_runner.transcribe(vec![0; 640], 16000).unwrap_err(),
            "bad model"
        );
    }

    #[test]
    fn resolves_whisper_and_sensevoice_offline_asr_directories() {
        let dir = tempfile::tempdir().unwrap();
        let sv_dir = dir.path().join("sensevoice");
        std::fs::create_dir_all(&sv_dir).unwrap();
        std::fs::write(sv_dir.join("model.int8.onnx"), b"sv").unwrap();
        std::fs::write(sv_dir.join("tokens.txt"), b"tok").unwrap();
        assert!(matches!(
            resolve_offline_asr_files(&sv_dir),
            Ok(OfflineAsrModelFiles::SenseVoice { .. })
        ));

        let wh_dir = dir.path().join("whisper-small");
        std::fs::create_dir_all(&wh_dir).unwrap();
        std::fs::write(wh_dir.join("encoder.int8.onnx"), b"enc").unwrap();
        std::fs::write(wh_dir.join("decoder.int8.onnx"), b"dec").unwrap();
        std::fs::write(wh_dir.join("tokens.txt"), b"tok").unwrap();
        assert!(matches!(
            resolve_offline_asr_files(&wh_dir),
            Ok(OfflineAsrModelFiles::Whisper { .. })
        ));

        let partial_dir = dir.path().join("whisper-partial");
        std::fs::create_dir_all(&partial_dir).unwrap();
        std::fs::write(partial_dir.join("encoder.int8.onnx"), b"enc").unwrap();
        std::fs::write(partial_dir.join("tokens.txt"), b"tok").unwrap();
        let err = resolve_offline_asr_files(&partial_dir).unwrap_err();
        assert!(err.starts_with("asr.local:ERR_MODEL_MISSING:"));
    }
}

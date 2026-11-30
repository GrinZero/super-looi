//! App-owned raw PCM bridge. Construction never opens a microphone.
use nsh_core::prelude::*;
use serde::Deserialize;
use std::{
    collections::VecDeque,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

#[path = "audio/asr.rs"]
mod asr;
#[path = "audio/gate.rs"]
mod gate;
#[cfg(target_os = "ios")]
#[path = "audio/ios.rs"]
mod ios;
#[path = "audio/kws.rs"]
mod kws;
#[path = "audio/mel.rs"]
mod mel;
#[path = "audio/model_download.rs"]
mod model_download;
#[path = "audio/pcm.rs"]
mod pcm;
#[path = "audio/sha256.rs"]
mod sha256;
#[cfg(target_os = "ios")]
use ios as platform;
#[cfg(target_os = "android")]
#[path = "audio/android.rs"]
mod android;
#[cfg(target_os = "android")]
use android as platform;

static AUDIO_OWNER: AtomicBool = AtomicBool::new(false);
type SharedAudio = Arc<Mutex<AudioBuffers>>;
const MAX_KWS_CHUNKS: usize = 50;
const MAX_GATE_CHUNKS: usize = 100;
const MAX_CASCADED_EVENTS: usize = 256;
#[derive(Clone, Copy, PartialEq, Eq)]
enum CaptureMode {
    KwsStandby,
    RealtimeCapture,
    CascadedCall,
}

#[derive(Clone, Default)]
struct CascadedSettings {
    gate: gate::GateConfig,
    streaming_enabled: bool,
    zipformer_dir: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CascadedConfigInput {
    pause_preset: Option<String>,
    vad_threshold_idle: Option<f32>,
    vad_threshold_speaking: Option<f32>,
    settle_ms: Option<u32>,
    pre_roll_ms: Option<u32>,
    streaming_enabled: Option<bool>,
    sense_voice_dir: Option<String>,
    zipformer_dir: Option<String>,
}

type GateSettingsState = (gate::GateConfig, bool, Option<PathBuf>, u64);

struct GateWorker {
    stop: Arc<AtomicBool>,
    cfg_ver: Arc<AtomicU64>,
    settings: Arc<Mutex<GateSettingsState>>,
}

type StreamingFactory =
    Box<dyn FnMut(&Path, Arc<Mutex<SharedAudio>>) -> Option<asr::StreamingAsrRunner> + Send>;

impl GateWorker {
    fn start(
        active_shared: Arc<Mutex<SharedAudio>>,
        trial_dir: PathBuf,
        initial: CascadedSettings,
    ) -> Result<Self, String> {
        let (neural_gate, init_degraded) =
            gate::mobile::build_gate(initial.gate.clone(), Some(&trial_dir));
        let streaming_factory: StreamingFactory = Box::new(|dir, sink| {
            asr::StreamingAsrRunner::start(dir, move |p| {
                if let Ok(sh) = sink.lock()
                    && let Ok(mut b) = sh.lock()
                {
                    b.push_cascaded_event(CascadedAudioEvent::streaming_partial(
                        p.text,
                        p.is_endpoint,
                    ));
                }
            })
            .ok()
        });
        Self::with_runner(
            active_shared,
            initial,
            neural_gate,
            init_degraded,
            streaming_factory,
        )
    }

    fn with_runner(
        active_shared: Arc<Mutex<SharedAudio>>,
        initial: CascadedSettings,
        mut neural_gate: gate::NeuralGate,
        init_degraded: Option<(String, String)>,
        mut streaming_factory: StreamingFactory,
    ) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let cfg_ver = Arc::new(AtomicU64::new(1));
        let settings = Arc::new(Mutex::new((
            initial.gate.clone(),
            initial.streaming_enabled,
            initial.zipformer_dir.clone(),
            1u64,
        )));
        let (stopping, ver_ref, cfg_ref) = (stop.clone(), cfg_ver.clone(), settings.clone());
        std::thread::Builder::new()
            .name("looi-gate".into())
            .spawn(move || {
                if let Some((stage, reason)) = init_degraded
                    && let Ok(shared) = active_shared.lock()
                    && let Ok(mut buf) = shared.lock()
                {
                    buf.push_cascaded_event(CascadedAudioEvent::gate_degraded(stage, reason));
                }
                let mut seen_epoch = active_shared
                    .lock()
                    .ok()
                    .and_then(|s| s.lock().ok().map(|b| b.gate_epoch))
                    .unwrap_or(0);
                let mut seen_cfg_ver = 0u64;
                let mut seen_streaming_cfg: (bool, Option<PathBuf>) = (false, None);
                let mut streaming: Option<asr::StreamingAsrRunner> = None;
                let (mut mic_sum_sq, mut mic_count, mut mic_zero_emitted) = (0.0f64, 0usize, false);
                while !stopping.load(Ordering::Acquire) {
                    if let Ok(g) = cfg_ref.lock()
                        && g.3 != seen_cfg_ver
                    {
                        seen_cfg_ver = g.3;
                        neural_gate.update_config(g.0.clone());
                        let next_streaming = (g.1, g.2.clone());
                        if next_streaming != seen_streaming_cfg {
                            seen_streaming_cfg = next_streaming;
                            streaming = if g.1 {
                                g.2.as_deref()
                                    .and_then(|dir| streaming_factory(dir, active_shared.clone()))
                            } else {
                                None
                            };
                        }
                    }
                    let shared = match active_shared.lock() {
                        Ok(s) => s.clone(),
                        Err(_) => break,
                    };
                    let (epoch, chunks, ai_speaking) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.gate_queue.is_empty()
                            && state.gate_epoch == seen_epoch
                            && ver_ref.load(Ordering::Acquire) == seen_cfg_ver
                            && !stopping.load(Ordering::Acquire)
                        {
                            let sig = state.gate_notify.clone();
                            state = sig.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        let ai = state.pending_samples > state.cue_pending_samples
                            || state.system_tts_speaking;
                        (
                            state.gate_epoch,
                            state.gate_queue.drain(..).collect::<Vec<_>>(),
                            ai,
                        )
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if epoch != seen_epoch {
                        neural_gate.reset();
                        if let Some(runner) = &streaming {
                            runner.reset();
                        }
                        mic_sum_sq = 0.0;
                        mic_count = 0;
                        if !mic_zero_emitted {
                            if let Ok(mut state) = shared.lock() {
                                state.push_cascaded_event(CascadedAudioEvent::mic_level(0.0));
                            }
                            mic_zero_emitted = true;
                        }
                        seen_epoch = epoch;
                    }
                    for chunk in chunks {
                        mic_zero_emitted = false;
                        for pair in chunk.as_chunks::<2>().0 {
                            let s = i16::from_le_bytes(*pair);
                            let f = f64::from(s) / 32768.0;
                            mic_sum_sq += f * f;
                            mic_count += 1;
                            if mic_count >= 640 {
                                let level = ((mic_sum_sq / mic_count as f64).sqrt() * 3.2).min(1.0);
                                mic_sum_sq = 0.0;
                                mic_count = 0;
                                if let Ok(mut state) = shared.lock() {
                                    state.push_cascaded_event(CascadedAudioEvent::mic_level(level));
                                }
                            }
                        }
                        let outputs = neural_gate.step_chunk_with_streaming(
                            &chunk,
                            ai_speaking,
                            |stream_ev| {
                                if let Some(runner) = &streaming {
                                    match stream_ev {
                                        gate::GateStreamEvent::Reset => runner.reset(),
                                        gate::GateStreamEvent::Pcm16(samples) => {
                                            runner.push_i16(samples);
                                        }
                                    }
                                }
                            },
                        );
                        for ev in outputs {
                            let mapped = match ev {
                                gate::GateOutput::SpeechStart { duration_ms, rms } => {
                                    CascadedAudioEvent::speech_start(duration_ms, rms)
                                }
                                gate::GateOutput::UtteranceWav {
                                    wav,
                                    duration_ms,
                                    rms,
                                } => CascadedAudioEvent::utterance_wav(wav, duration_ms, rms),
                                gate::GateOutput::Degraded { stage, reason } => {
                                    CascadedAudioEvent::gate_degraded(stage, reason)
                                }
                            };
                            if let Ok(mut state) = shared.lock() {
                                state.push_cascaded_event(mapped);
                            }
                        }
                    }
                }
            })
            .map_err(|_| "gate.init:ERR_THREAD_SPAWN:Cannot start neural gate worker")?;
        Ok(Self {
            stop,
            cfg_ver,
            settings,
        })
    }

    fn update(&self, next: &CascadedSettings) {
        if let Ok(mut g) = self.settings.lock() {
            g.0 = next.gate.clone();
            g.1 = next.streaming_enabled;
            g.2 = next.zipformer_dir.clone();
            g.3 = g.3.wrapping_add(1);
            self.cfg_ver.store(g.3, Ordering::Release);
        }
    }

    fn stop(&mut self, shared: &SharedAudio) {
        self.stop.store(true, Ordering::Release);
        if let Ok(state) = shared.lock() {
            state.gate_notify.notify_all();
        }
    }
}

struct KwsWorker {
    stop: Arc<AtomicBool>,
}
impl KwsWorker {
    fn start(shared: SharedAudio, directory: PathBuf) -> Result<Self, String> {
        Self::with_spotter(shared, kws::KeywordSpotter::new(&directory)?)
    }
    fn with_spotter(shared: SharedAudio, mut spotter: kws::KeywordSpotter) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let _ = std::thread::Builder::new()
            .name("looi-kws".into())
            .spawn(move || {
                let mut seen_epoch = u64::MAX;
                while !stopping.load(Ordering::Acquire) {
                    let (epoch, chunks) = {
                        let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                        while state.kws_queue.is_empty() && !stopping.load(Ordering::Acquire) {
                            let signal = state.kws_notify.clone();
                            state = signal.wait(state).unwrap_or_else(|e| e.into_inner());
                        }
                        (
                            state.kws_epoch,
                            state.kws_queue.drain(..).collect::<Vec<_>>(),
                        )
                    };
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    if epoch != seen_epoch {
                        spotter.reset();
                        seen_epoch = epoch;
                    }
                    for chunk in chunks {
                        if let Some(word) = spotter.accept_pcm16(&chunk) {
                            let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                            if state.kws_epoch == seen_epoch
                                && state.mode == CaptureMode::KwsStandby
                            {
                                state.detected_wake_word = Some(word);
                            }
                            break;
                        }
                    }
                }
            })
            .map_err(|_| "Cannot start local wake worker")?;
        Ok(Self { stop })
    }
    fn stop(&mut self, shared: &SharedAudio) {
        self.stop.store(true, Ordering::Release);
        if let Ok(state) = shared.lock() {
            state.kws_notify.notify_all();
        }
        // The worker owns its old session buffers and frees its model there.
        // A route change never waits for inference or model destruction.
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(super) struct AudioBuffers {
    capture: VecDeque<(Vec<u8>, u64)>,
    partial: Vec<u8>,
    playback: VecDeque<i16>,
    captured_samples: u64,
    dropped_packets: u32,
    pending_samples: usize,
    cue_pending_samples: usize,
    cue_queued_samples: usize,
    generation: u64,
    muted: bool,
    error: String,
    error_code: String,
    mode: CaptureMode,
    kws_queue: VecDeque<Vec<u8>>,
    kws_epoch: u64,
    kws_notify: Arc<Condvar>,
    detected_wake_word: Option<String>,
    suppress_until_sample: u64,
    gate_queue: VecDeque<Vec<u8>>,
    gate_epoch: u64,
    gate_notify: Arc<Condvar>,
    cascaded_events: VecDeque<CascadedAudioEvent>,
    pub(super) system_tts_speaking: bool,
}

impl Default for AudioBuffers {
    fn default() -> Self {
        Self {
            capture: VecDeque::with_capacity(pcm::MAX_CAPTURE_PACKETS),
            partial: Vec::with_capacity(2048),
            playback: VecDeque::new(),
            captured_samples: 0,
            dropped_packets: 0,
            pending_samples: 0,
            cue_pending_samples: 0,
            cue_queued_samples: 0,
            generation: 0,
            muted: false,
            error: String::new(),
            error_code: String::new(),
            mode: CaptureMode::RealtimeCapture,
            kws_queue: VecDeque::with_capacity(MAX_KWS_CHUNKS),
            kws_epoch: 0,
            kws_notify: Arc::new(Condvar::new()),
            detected_wake_word: None,
            suppress_until_sample: 0,
            gate_queue: VecDeque::with_capacity(MAX_GATE_CHUNKS),
            gate_epoch: 0,
            gate_notify: Arc::new(Condvar::new()),
            cascaded_events: VecDeque::with_capacity(MAX_CASCADED_EVENTS),
            system_tts_speaking: false,
        }
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
impl AudioBuffers {
    pub(super) fn push_cascaded_event(&mut self, ev: CascadedAudioEvent) {
        if self.cascaded_events.len() == MAX_CASCADED_EVENTS {
            self.cascaded_events.pop_front();
        }
        self.cascaded_events.push_back(ev);
    }
    fn switch_mode(&mut self, next: CaptureMode) {
        self.mode = next;
        self.muted = false;
        self.capture.clear();
        self.partial.clear();
        self.kws_queue.clear();
        self.gate_queue.clear();
        self.cascaded_events.clear();
        self.detected_wake_word = None;
        self.kws_epoch = self.kws_epoch.wrapping_add(1);
        self.gate_epoch = self.gate_epoch.wrapping_add(1);
        self.suppress_until_sample = self.captured_samples + 2400;
        self.kws_notify.notify_one();
        self.gate_notify.notify_one();
    }
    fn captured(&mut self, bytes: &[u8]) {
        if !self.error.is_empty() {
            return;
        }
        if self.muted || self.captured_samples < self.suppress_until_sample {
            let had_gate = !self.gate_queue.is_empty();
            self.partial.clear();
            self.kws_queue.clear();
            self.gate_queue.clear();
            self.kws_epoch = self.kws_epoch.wrapping_add(1);
            self.gate_epoch = self.gate_epoch.wrapping_add(1);
            if had_gate {
                self.gate_notify.notify_one();
            }
            self.captured_samples += (bytes.len() / 2) as u64;
            return;
        }
        if self.mode == CaptureMode::KwsStandby {
            self.captured_samples += (bytes.len() / 2) as u64;
            if self.kws_queue.len() == MAX_KWS_CHUNKS {
                self.kws_queue.clear();
                self.kws_epoch = self.kws_epoch.wrapping_add(1);
            }
            self.kws_queue.push_back(bytes.to_vec());
            self.kws_notify.notify_one();
            return;
        }
        if self.mode == CaptureMode::CascadedCall {
            self.captured_samples += (bytes.len() / 2) as u64;
            if self.gate_queue.len() == MAX_GATE_CHUNKS {
                self.gate_queue.pop_front();
            }
            self.gate_queue.push_back(bytes.to_vec());
            self.gate_notify.notify_one();
            return;
        }
        self.partial.extend_from_slice(bytes);
        while self.partial.len() >= pcm::PACKET_SAMPLES * 2 {
            let packet: Vec<u8> = self.partial.drain(..pcm::PACKET_SAMPLES * 2).collect();
            if self.capture.len() == pcm::MAX_CAPTURE_PACKETS {
                self.capture.pop_front();
                self.dropped_packets += 1;
            }
            self.capture.push_back((packet, self.captured_samples));
            self.captured_samples += pcm::PACKET_SAMPLES as u64;
        }
    }
    fn clear_playback(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.playback.clear();
        self.pending_samples = 0;
        self.cue_pending_samples = 0;
        self.cue_queued_samples = 0;
    }
}

/// A 20 ms, mono PCM16LE microphone packet. Timestamps are sample based.
#[derive(Clone, JsObject)]
pub struct VoiceCapturePacket {
    /// Exactly 640 bytes at 16 kHz, never written to disk.
    pub pcm: Vec<u8>,
    /// Milliseconds since this capture session began.
    pub timestamp_ms: f64,
    /// Wire sample rate, always 16000.
    pub sample_rate: u32,
}

/// Observable native audio state. AEC effectiveness requires physical hardware.
#[derive(Clone, JsObject)]
pub struct VoiceAudioStatus {
    /// idle, running, or error.
    pub state: String,
    /// granted, denied, undetermined, unavailable, or unknown.
    pub permission: String,
    /// Native output route or unavailable.
    pub route: String,
    /// Whether this explicitly started session captures a microphone.
    pub capture: bool,
    /// Whether captured packets are suppressed.
    pub muted: bool,
    /// Queued playback duration; capped at five seconds.
    pub queued_playback_ms: f64,
    /// Packets discarded because the caller did not drain in time.
    pub dropped_capture_packets: u32,
    /// Sanitized failure, without audio or credentials.
    pub error: String,
    pub error_code: String,
    /// Android focus request retained for wake recovery: waiting, ready, or empty.
    pub wake_focus: String,
    pub capture_mode: String,
    pub wake_word: String,
    pub kws_ready: bool,
}

#[derive(Clone, Default, JsObject)]
pub struct CascadedAudioEvent {
    pub kind: String,
    pub pcm: Vec<u8>,
    pub duration_ms: u32,
    pub rms: f64,
    pub text: String,
    pub is_endpoint: bool,
    pub stage: String,
    pub reason: String,
    pub utterance_id: String,
    pub char_offset: u32,
    pub char_length: u32,
    pub cancelled: bool,
}

impl CascadedAudioEvent {
    fn mic_level(rms: f64) -> Self {
        Self {
            kind: "mic_level".into(),
            rms,
            ..Default::default()
        }
    }
    fn speech_start(duration_ms: u32, rms: f64) -> Self {
        Self {
            kind: "speech_start".into(),
            duration_ms,
            rms,
            ..Default::default()
        }
    }
    fn utterance_wav(pcm: Vec<u8>, duration_ms: u32, rms: f64) -> Self {
        Self {
            kind: "utterance_wav".into(),
            pcm,
            duration_ms,
            rms,
            ..Default::default()
        }
    }
    fn streaming_partial(text: String, is_endpoint: bool) -> Self {
        Self {
            kind: "streaming_partial".into(),
            text,
            is_endpoint,
            ..Default::default()
        }
    }
    fn gate_degraded(stage: String, reason: String) -> Self {
        Self {
            kind: "gate_degraded".into(),
            stage,
            reason,
            ..Default::default()
        }
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub(super) fn system_tts_progress(
        utterance_id: String,
        char_offset: u32,
        char_length: u32,
    ) -> Self {
        Self {
            kind: "system_tts_progress".into(),
            stage: "tts.system".into(),
            utterance_id,
            char_offset,
            char_length,
            ..Default::default()
        }
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub(super) fn system_tts_done(utterance_id: String, cancelled: bool) -> Self {
        Self {
            kind: "system_tts_done".into(),
            stage: "tts.system".into(),
            utterance_id,
            cancelled,
            ..Default::default()
        }
    }
}

/// Explicit-lifetime mobile PCM capture/playback. Call stop on background/disconnect.
#[class]
pub struct VoiceAudio {
    shared: SharedAudio,
    active_shared: Arc<Mutex<SharedAudio>>,
    native: Option<platform::Audio>,
    capture: bool,
    owns_session: bool,
    kws_worker: Option<KwsWorker>,
    gate_worker: Option<GateWorker>,
    kws_directory: PathBuf,
    node_compat_files_dir: PathBuf,
    wake_generation: u32,
    cascaded: CascadedSettings,
    sense_voice: Arc<asr::SenseVoiceRunner>,
    system_tts: platform::SystemTts,
    downloader: model_download::ModelDownloadManager,
}

#[class]
impl VoiceAudio {
    /// Create an idle bridge; neither capture nor permission prompts begin here.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("Private app storage unavailable")?;
        for write in [true, false] {
            sys.access
                .authorize_file_with_paths(data, data, &sys.paths, write)
                .map_err(|_| "Wake model storage access denied")?;
        }
        let shared = Arc::new(Mutex::new(AudioBuffers::default()));
        let active_shared = Arc::new(Mutex::new(shared.clone()));
        let node_compat_files_dir = data.join("node-compat/files");
        Ok(Self {
            shared,
            active_shared: active_shared.clone(),
            native: None,
            capture: false,
            owns_session: false,
            kws_worker: None,
            gate_worker: None,
            kws_directory: data.join("kws"),
            node_compat_files_dir: node_compat_files_dir.clone(),
            wake_generation: 0,
            cascaded: CascadedSettings::default(),
            sense_voice: Arc::new(asr::SenseVoiceRunner::new()),
            system_tts: platform::SystemTts::new(active_shared),
            downloader: model_download::ModelDownloadManager::new(node_compat_files_dir),
        })
    }

    /// Request microphone permission explicitly; poll status for the result.
    pub fn request_permission(&self) -> Result<String, String> {
        platform::request_permission()
    }

    /// Start output and optionally microphone capture after explicit user action.
    pub fn start(&mut self, capture: bool) -> Result<(), String> {
        self.stop();
        self.start_device(capture, false)
    }

    /// Queue bounded 24 kHz mono PCM16LE. A full queue fails with backpressure.
    pub fn enqueue(&mut self, pcm: Vec<u8>, sample_rate: u32) -> Result<(), String> {
        self.refresh_native();
        if self.native.is_none() {
            let state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            return Err(if state.error.is_empty() {
                "Voice audio is not running".into()
            } else {
                state.error.clone()
            });
        }
        if sample_rate != pcm::PLAYBACK_RATE
            || pcm.len() % 2 != 0
            || pcm.len() > pcm::MAX_PLAYBACK_SAMPLES * 2
        {
            return Err("Expected bounded 24000 Hz mono PCM16LE".into());
        }
        {
            let mut buffers = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            if !buffers.error.is_empty() {
                return Err(buffers.error.clone());
            }
            if buffers.pending_samples + pcm.len() / 2 > pcm::MAX_PLAYBACK_SAMPLES {
                return Err("Voice playback queue is full".into());
            }
            buffers.playback.extend(
                pcm.chunks_exact(2)
                    .map(|s| i16::from_le_bytes([s[0], s[1]])),
            );
            buffers.pending_samples += pcm.len() / 2;
        }
        let result = self.native.as_mut().unwrap().flush();
        if let Err(error) = &result {
            if let Ok(mut state) = self.shared.lock() {
                state.error = error.clone();
            }
            self.refresh_native();
        }
        result
    }

    /// Stop queued speech immediately when the user interrupts.
    pub fn clear_playback(&mut self) {
        if let Ok(mut buffers) = self.shared.lock() {
            buffers.clear_playback();
        }
        if let Some(native) = self.native.as_mut() {
            native.clear_playback();
        }
    }

    /// Reserve wake startup synchronously, before its async task is polled.
    pub fn begin_wake(&mut self) -> u32 {
        self.wake_generation = self.wake_generation.wrapping_add(1);
        self.wake_generation
    }

    /// Load the wake model off the engine thread, then start local capture.
    /// False means stop cancelled this preparation before capture began.
    pub async fn start_wake(
        this: Instance<Self>,
        generation: u32,
        resume_focus: Option<bool>,
    ) -> Result<bool, String> {
        let resume_focus = resume_focus == Some(true);
        if this.with(|audio| audio.wake_generation != generation) {
            return Ok(false);
        }
        let prepared = this.with_mut(|audio| -> Result<Option<PathBuf>, String> {
            audio.refresh_native();
            if audio.native.is_some() && audio.capture && audio.kws_worker.is_some() {
                audio.set_capture_mode("kws".into())?;
                return Ok(None);
            }
            Ok(Some(audio.kws_directory.clone()))
        })?;
        let Some(directory) = prepared else {
            return Ok(true);
        };
        let spotter = blocking(move || kws::KeywordSpotter::new(&directory))
            .await
            .map_err(|_| "Cannot load local wake model")??;
        if this.with(|audio| audio.wake_generation != generation) {
            let _ = blocking(move || drop(spotter)).await;
            return Ok(false);
        }
        this.with_mut(|audio| {
            audio.refresh_native();
            if resume_focus {
                match audio.wake_focus().as_str() {
                    "waiting" => return Ok(false),
                    "ready" => {}
                    _ => {
                        let state = audio.shared.lock().map_err(|_| "Audio state unavailable")?;
                        return Err(format!("{}: {}", state.error_code, state.error));
                    }
                }
                audio.clear_streams();
                if let Err(error) = audio.start_device(true, true) {
                    if error.starts_with("AUDIO_FOCUS_NOT_READY:") && !audio.wake_focus().is_empty()
                    {
                        return Ok(false);
                    }
                    return Err(error);
                }
            } else {
                audio.start(true)?;
            }
            audio.kws_worker = Some(KwsWorker::with_spotter(audio.shared.clone(), spotter)?);
            audio
                .shared
                .lock()
                .map_err(|_| "Audio state unavailable")?
                .switch_mode(CaptureMode::KwsStandby);
            Ok(true)
        })
    }

    /// Change local wake listening, realtime capture, or cascaded call gating without restarting devices.
    pub fn set_capture_mode(&mut self, mode: String) -> Result<(), String> {
        let next = match mode.as_str() {
            "kws" => CaptureMode::KwsStandby,
            "conversation" => CaptureMode::RealtimeCapture,
            "cascaded" => CaptureMode::CascadedCall,
            _ => return Err("Unsupported capture mode".into()),
        };
        if self.native.is_none() || !self.capture {
            self.start(true)?;
        }
        // Clear stale queued events before spawning GateWorker so early gate_degraded events are preserved.
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.switch_mode(next);
        }
        if next == CaptureMode::KwsStandby && self.kws_worker.is_none() {
            self.kws_worker = Some(KwsWorker::start(
                self.shared.clone(),
                self.kws_directory.clone(),
            )?);
        }
        if next == CaptureMode::CascadedCall && self.gate_worker.is_none() {
            self.gate_worker = Some(GateWorker::start(
                self.active_shared.clone(),
                self.kws_directory.clone(),
                self.cascaded.clone(),
            )?);
        }
        Ok(())
    }

    /// Update cascaded VAD/turn thresholds, streaming ASR toggle, and local model directories.
    pub fn set_cascaded_config(&mut self, config_json: String) -> Result<(), String> {
        let input: CascadedConfigInput = serde_json::from_str(&config_json)
            .map_err(|e| format!("gate.config:ERR_INVALID_JSON:{e}"))?;
        let sense_voice_dir = input
            .sense_voice_dir
            .as_deref()
            .map(|dir| self.resolve_model_dir(dir))
            .transpose()?;
        let zipformer_dir = input
            .zipformer_dir
            .as_deref()
            .map(|dir| self.resolve_model_dir(dir))
            .transpose()?;
        if let Some(preset) = input.pause_preset.as_deref() {
            self.cascaded.gate.pause_preset = gate::PausePreset::from_str(preset);
        }
        if let Some(v) = input.vad_threshold_idle {
            self.cascaded.gate.vad_threshold_idle = v.clamp(0.05, 0.99);
        }
        if let Some(v) = input.vad_threshold_speaking {
            self.cascaded.gate.vad_threshold_speaking = v.clamp(0.05, 0.99);
        }
        if let Some(v) = input.settle_ms {
            self.cascaded.gate.settle_ms = v;
        }
        if let Some(v) = input.pre_roll_ms {
            self.cascaded.gate.pre_roll_ms = v;
        }
        if let Some(v) = input.streaming_enabled {
            self.cascaded.streaming_enabled = v;
        }
        if let Some(dir) = sense_voice_dir {
            self.sense_voice.set_model_dir(dir);
        }
        if let Some(dir) = zipformer_dir {
            self.cascaded.zipformer_dir = dir;
        }
        if let Some(worker) = &self.gate_worker {
            worker.update(&self.cascaded);
            if let Ok(state) = self.shared.lock() {
                state.gate_notify.notify_one();
            }
        }
        Ok(())
    }

    /// Set the linear playback gain (ducking) with an optional ramp duration in milliseconds.
    pub fn set_playback_gain(
        &mut self,
        gain_linear: f64,
        ramp_ms: Option<u32>,
    ) -> Result<(), String> {
        if !gain_linear.is_finite() || !(0.0..=2.0).contains(&gain_linear) {
            return Err("audio.duck:ERR_INVALID_GAIN:Gain must be finite in [0.0, 2.0]".into());
        }
        self.refresh_native();
        let Some(native) = self.native.as_mut() else {
            return Err("audio.duck:ERR_NOT_RUNNING:Voice audio is not running".into());
        };
        native.set_playback_gain(gain_linear, ramp_ms.unwrap_or(40))
    }

    /// Drain queued cascaded gate, streaming ASR, and system TTS events on the engine thread.
    pub fn drain_cascaded_events(&mut self) -> Vec<CascadedAudioEvent> {
        self.refresh_native();
        self.shared
            .lock()
            .map(|mut b| b.cascaded_events.drain(..).collect())
            .unwrap_or_default()
    }

    /// Run offline SenseVoice ASR on a WAV or mono PCM16LE buffer on a blocking worker thread.
    pub async fn transcribe_local(
        this: Instance<Self>,
        wav_or_pcm: Vec<u8>,
        sample_rate: u32,
    ) -> Result<String, String> {
        let runner = this.with(|audio| audio.sense_voice.clone());
        blocking(move || runner.transcribe(wav_or_pcm, sample_rate))
            .await
            .map_err(|_| asr::asr_error("ERR_THREAD_CANCELLED", "Local ASR task cancelled"))?
    }

    /// Preload the local SenseVoice recognizer in the background if a model directory is set.
    pub fn prewarm_local_asr(&self) {
        self.sense_voice.prewarm();
    }

    /// Speak text using the platform system TTS engine, emitting progress and completion events.
    pub fn speak_system_tts(
        &mut self,
        utterance_id: String,
        text: String,
        lang: String,
    ) -> Result<(), String> {
        self.system_tts.speak(&utterance_id, &text, &lang)
    }

    /// Stop any active platform system TTS playback immediately.
    pub fn stop_system_tts(&mut self) {
        self.system_tts.stop();
        if let Ok(mut b) = self.shared.lock() {
            b.system_tts_speaking = false;
        }
    }

    /// Start streaming model download in the background with disk preflight, Range resume, and SHA-256 verification.
    pub fn start_model_download(&mut self, request_json: String) -> Result<(), String> {
        self.downloader.start_model_download(&request_json)
    }

    /// Poll live native model download progress, state, and stage-attributed error JSON for a model ID.
    pub fn poll_model_download(&self, model_id: String) -> String {
        self.downloader.poll_model_download(&model_id)
    }

    /// Cancel an active native model download and wait for background file handles to close cleanly.
    pub fn cancel_model_download(&mut self, model_id: String) -> Result<(), String> {
        self.downloader.cancel_model_download(&model_id)
    }

    /// Inspect installed model files and `.part` staging progress natively without reading file contents into JS.
    pub fn inspect_model_dir(&self, request_json: String) -> String {
        self.downloader.inspect_model_dir(&request_json)
    }

    /// Cancel any active download for the target model directory and remove both final and staging files.
    pub fn delete_model_dir(&mut self, virtual_dir: String) -> Result<(), String> {
        self.downloader.delete_model_dir(&virtual_dir)
    }

    /// Queue a non-interruptible audio cue without counting toward `queued_playback_ms` or capture suppression.
    pub fn enqueue_cue(&mut self, pcm: Vec<u8>, sample_rate: u32) -> Result<(), String> {
        let cue_samples = pcm.len() / 2;
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.cue_pending_samples += cue_samples;
            state.cue_queued_samples += cue_samples;
        }
        let result = self.enqueue(pcm, sample_rate);
        if result.is_err()
            && let Ok(mut state) = self.shared.lock()
        {
            state.cue_pending_samples = state.cue_pending_samples.saturating_sub(cue_samples);
            state.cue_queued_samples = state.cue_queued_samples.saturating_sub(cue_samples);
        }
        result
    }

    /// A short two-note cue through the existing 24 kHz output stream.
    pub fn play_ready_cue(&mut self) -> Result<(), String> {
        let mut pcm = Vec::with_capacity(2880 * 2);
        for n in 0..2880 {
            let frequency = if n < 1440 { 880.0 } else { 1320.0 };
            let phase = (n % 1440) as f64 / 1440.0;
            let envelope = (std::f64::consts::PI * phase).sin().powi(2);
            let sample = (envelope
                * 0.19
                * (2.0 * std::f64::consts::PI * frequency * n as f64 / 24000.0).sin()
                * i16::MAX as f64) as i16;
            pcm.extend_from_slice(&sample.to_le_bytes());
        }
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.suppress_until_sample = state.captured_samples + 3200;
            state.capture.clear();
            state.partial.clear();
        }
        self.enqueue_cue(pcm, 24000)
    }

    /// Tactile magnetic snap / undock cue through the 24 kHz output stream with KWS echo suppression.
    pub fn play_dock_cue(&mut self, docked: bool) -> Result<(), String> {
        let total_samples: usize = if docked { 3600 } else { 2640 };
        let mut pcm = Vec::with_capacity(total_samples * 2);
        if docked {
            // 30 ms tactile magnetic click followed by 120 ms ascending D5 -> D6 chime
            for n in 0..720 {
                let progress = n as f64 / 720.0;
                let decay = (1.0 - progress).powi(4);
                let click = (decay
                    * 0.22
                    * (2.0 * std::f64::consts::PI * 220.0 * n as f64 / 24000.0).sin()
                    * i16::MAX as f64) as i16;
                pcm.extend_from_slice(&click.to_le_bytes());
            }
            for i in 0..2880 {
                let frequency = if i < 1440 { 587.33 } else { 1174.66 };
                let phase = (i % 1440) as f64 / 1440.0;
                let envelope = (std::f64::consts::PI * phase).sin().powi(2);
                let fundamental =
                    (2.0 * std::f64::consts::PI * frequency * i as f64 / 24000.0).sin();
                let overtone =
                    (2.0 * std::f64::consts::PI * (frequency * 2.0) * i as f64 / 24000.0).sin();
                let sample =
                    (envelope * (0.18 * fundamental + 0.05 * overtone) * i16::MAX as f64) as i16;
                pcm.extend_from_slice(&sample.to_le_bytes());
            }
        } else {
            // 110 ms gentle descending A5 -> D5 float cue
            for n in 0..2640 {
                let frequency = if n < 1320 { 880.0 } else { 587.33 };
                let phase = (n % 1320) as f64 / 1320.0;
                let envelope = (std::f64::consts::PI * phase).sin().powi(2);
                let sample = (envelope
                    * 0.15
                    * (2.0 * std::f64::consts::PI * frequency * n as f64 / 24000.0).sin()
                    * i16::MAX as f64) as i16;
                pcm.extend_from_slice(&sample.to_le_bytes());
            }
        }
        let suppress_16k = ((total_samples as u64) * 16000 / 24000) + 1400;
        {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            state.suppress_until_sample = state
                .suppress_until_sample
                .max(state.captured_samples + suppress_16k);
            if state.mode == CaptureMode::KwsStandby {
                state.kws_queue.clear();
                state.kws_epoch = state.kws_epoch.wrapping_add(1);
            }
        }
        self.enqueue_cue(pcm, 24000)
    }

    /// Suppress capture and discard already queued microphone packets.
    pub fn set_muted(&self, muted: bool) {
        if let Ok(mut buffers) = self.shared.lock() {
            buffers.muted = muted;
            buffers.capture.clear();
            buffers.captured_samples += (buffers.partial.len() / 2) as u64;
            buffers.partial.clear();
            if muted {
                buffers.kws_queue.clear();
                buffers.gate_queue.clear();
                buffers.kws_epoch = buffers.kws_epoch.wrapping_add(1);
                buffers.gate_epoch = buffers.gate_epoch.wrapping_add(1);
                buffers.kws_notify.notify_one();
                buffers.gate_notify.notify_one();
            }
        }
    }

    /// Drain at most 500 ms of captured data on the JS/engine thread.
    pub fn drain_capture(&mut self) -> Vec<VoiceCapturePacket> {
        self.refresh_native();
        self.shared
            .lock()
            .map(|mut b| {
                b.capture
                    .drain(..)
                    .map(|(pcm, timestamp)| VoiceCapturePacket {
                        pcm,
                        timestamp_ms: timestamp as f64 / 16.0,
                        sample_rate: pcm::CAPTURE_RATE,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Poll native state; no audio thread invokes JavaScript callbacks.
    pub fn status(&mut self) -> VoiceAudioStatus {
        self.refresh_native();
        let mut buffers = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        VoiceAudioStatus {
            state: if !buffers.error.is_empty() {
                "error"
            } else if self.native.is_some() {
                "running"
            } else {
                "idle"
            }
            .into(),
            permission: platform::permission(),
            route: self
                .native
                .as_ref()
                .map(|a| a.route())
                .unwrap_or_else(|| "unavailable".into()),
            capture: self.capture && self.native.is_some(),
            muted: buffers.muted,
            queued_playback_ms: buffers
                .pending_samples
                .saturating_sub(buffers.cue_pending_samples) as f64
                / 24.0,
            dropped_capture_packets: buffers.dropped_packets,
            error: buffers.error.clone(),
            error_code: buffers.error_code.clone(),
            wake_focus: self.wake_focus(),
            capture_mode: if self.native.is_none() {
                "idle"
            } else {
                match buffers.mode {
                    CaptureMode::KwsStandby => "kws",
                    CaptureMode::RealtimeCapture => "conversation",
                    CaptureMode::CascadedCall => "cascaded",
                }
            }
            .into(),
            wake_word: buffers.detected_wake_word.take().unwrap_or_default(),
            kws_ready: self.kws_worker.is_some(),
        }
    }

    /// Idempotently stop devices, release audio focus, and discard all audio.
    pub fn stop(&mut self) {
        self.wake_generation = self.wake_generation.wrapping_add(1);
        self.clear_streams();
        self.release_owner();
    }
}

impl VoiceAudio {
    fn resolve_model_dir(&self, raw: &str) -> Result<Option<PathBuf>, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if trimmed != "/home" && !trimmed.starts_with("/home/") {
            return Ok(Some(PathBuf::from(trimmed)));
        }
        if trimmed.contains('\0') || trimmed.contains('\\') {
            return Err("gate.config:ERR_INVALID_PATH:Invalid sandbox model directory".into());
        }
        let mut rel = PathBuf::new();
        for component in Path::new(trimmed).components() {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(part) => rel.push(part),
                Component::ParentDir | Component::Prefix(_) => {
                    return Err("gate.config:ERR_INVALID_PATH:Path traversal '..' is not allowed in model directory".into());
                }
            }
        }
        Ok(Some(self.node_compat_files_dir.join(rel)))
    }

    fn clear_streams(&mut self) {
        self.system_tts.stop();
        if let Some(mut worker) = self.kws_worker.take() {
            worker.stop(&self.shared);
        }
        if let Some(mut worker) = self.gate_worker.take() {
            worker.stop(&self.shared);
        }
        self.native.take();
        self.capture = false;
        if let Ok(mut buffers) = self.shared.lock() {
            *buffers = AudioBuffers::default();
        }
    }

    fn wake_focus(&self) -> String {
        #[cfg(target_os = "android")]
        if self.owns_session {
            return platform::wake_focus();
        }
        String::new()
    }

    fn start_device(&mut self, capture: bool, resume_focus: bool) -> Result<(), String> {
        if !resume_focus
            && AUDIO_OWNER
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return Err("Another voice audio session is active".into());
        }
        self.owns_session = true;
        // Completion handlers from a stopped session retain its old buffers;
        // they can never decrement a subsequent session's playback counters.
        self.shared = Arc::new(Mutex::new(AudioBuffers::default()));
        if let Ok(mut active) = self.active_shared.lock() {
            *active = self.shared.clone();
        }
        #[cfg(target_os = "android")]
        let started = platform::Audio::start(self.shared.clone(), capture, resume_focus);
        #[cfg(not(target_os = "android"))]
        let started = platform::Audio::start(self.shared.clone(), capture);
        match started {
            Ok(native) => {
                self.native = Some(native);
                self.capture = capture;
                Ok(())
            }
            Err(error) => {
                if let Ok(mut buffers) = self.shared.lock() {
                    if buffers.error.is_empty() {
                        buffers.error = error.clone();
                    }
                }
                if !(resume_focus
                    && error.starts_with("AUDIO_FOCUS_NOT_READY:")
                    && !self.wake_focus().is_empty())
                {
                    self.release_owner();
                }
                Err(error)
            }
        }
    }

    fn refresh_native(&mut self) {
        if let Some(native) = self.native.as_mut() {
            native.refresh();
        }
        if self.native.is_some()
            && self
                .shared
                .lock()
                .is_ok_and(|state| !state.error.is_empty())
        {
            self.native.take();
            self.capture = false;
            if let Some(mut worker) = self.kws_worker.take() {
                worker.stop(&self.shared);
            }
            if let Some(mut worker) = self.gate_worker.take() {
                worker.stop(&self.shared);
            }
        }
        if self.native.is_none() && self.owns_session && self.wake_focus().is_empty() {
            #[cfg(target_os = "android")]
            platform::report_focus_end(&self.shared);
            self.release_owner();
        }
    }
    fn release_owner(&mut self) {
        if self.owns_session {
            #[cfg(target_os = "android")]
            platform::release_focus();
            AUDIO_OWNER.store(false, Ordering::Release);
            self.owns_session = false;
        }
    }
}
impl Drop for VoiceAudio {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod platform {
    use super::SharedAudio;
    use std::sync::{Arc, Mutex};
    pub struct Audio;
    pub struct SystemTts;
    impl SystemTts {
        pub fn new(_: Arc<Mutex<SharedAudio>>) -> Self {
            Self
        }
        pub fn speak(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Err("tts.system:ERR_UNSUPPORTED_PLATFORM:System TTS requires iOS".into())
        }
        pub fn stop(&self) {}
    }
    pub fn permission() -> String {
        "unavailable".into()
    }
    pub fn request_permission() -> Result<String, String> {
        Err("Native voice audio requires iOS or Android".into())
    }
    impl Audio {
        pub fn start(_: SharedAudio, _: bool) -> Result<Self, String> {
            Err("Native voice audio requires iOS or Android".into())
        }
        pub fn flush(&mut self) -> Result<(), String> {
            Ok(())
        }
        pub fn clear_playback(&mut self) {}
        pub fn set_playback_gain(&mut self, _: f64, _: u32) -> Result<(), String> {
            Ok(())
        }
        pub fn refresh(&mut self) {}
        pub fn route(&self) -> String {
            "unavailable".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slow_consumers_have_bounded_capture_and_monotonic_timestamps() {
        let mut audio = AudioBuffers::default();
        for _ in 0..100 {
            audio.captured(&[0; 640]);
        }
        assert_eq!(audio.capture.len(), 25);
        assert_eq!(audio.dropped_packets, 75);
        assert_eq!(audio.capture.front().unwrap().1, 75 * 320);
    }
    #[test]
    fn mute_discards_packets_and_clear_invalidates_completions() {
        let mut audio = AudioBuffers::default();
        audio.muted = true;
        audio.captured(&[0; 640]);
        assert!(audio.capture.is_empty());
        assert_eq!(audio.captured_samples, 320);
        audio.playback.push_back(2);
        audio.pending_samples = 1;
        audio.clear_playback();
        assert_eq!(audio.pending_samples, 0);
        assert_eq!(audio.generation, 1);
    }

    #[test]
    fn interrupted_sessions_cannot_repopulate_capture() {
        let mut audio = AudioBuffers::default();
        audio.error = "interrupted".into();
        audio.captured(&[1; 640]);
        assert!(audio.capture.is_empty());
        assert!(audio.partial.is_empty());
    }

    #[test]
    fn kws_mode_keeps_pcm_out_of_js_and_switch_resets_mute() {
        let mut audio = AudioBuffers::default();
        audio.switch_mode(CaptureMode::KwsStandby);
        for _ in 0..58 {
            audio.captured(&[0; 640]);
        }
        let epoch_before_overflow = audio.kws_epoch;
        for _ in 58..70 {
            audio.captured(&[0; 640]);
        }
        assert_eq!(audio.kws_queue.len(), 12);
        assert_eq!(audio.kws_epoch, epoch_before_overflow + 1);
        assert!(audio.capture.is_empty());
        assert_eq!(audio.captured_samples, 70 * 320);
        audio.muted = true;
        let epoch = audio.kws_epoch;
        audio.switch_mode(CaptureMode::RealtimeCapture);
        assert!(!audio.muted);
        assert!(audio.kws_queue.is_empty());
        assert_eq!(audio.kws_epoch, epoch + 1);
        assert_eq!(audio.suppress_until_sample, audio.captured_samples + 2400);
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    fn test_audio(shared: SharedAudio, capture: bool) -> VoiceAudio {
        let active_shared = Arc::new(Mutex::new(shared.clone()));
        VoiceAudio {
            shared,
            active_shared: active_shared.clone(),
            native: None,
            capture,
            owns_session: false,
            kws_worker: None,
            gate_worker: None,
            kws_directory: PathBuf::new(),
            node_compat_files_dir: PathBuf::new(),
            wake_generation: 0,
            cascaded: CascadedSettings::default(),
            sense_voice: Arc::new(asr::SenseVoiceRunner::new()),
            system_tts: platform::SystemTts::new(active_shared),
            downloader: model_download::ModelDownloadManager::new(PathBuf::new()),
        }
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn native_error_reset_still_wakes_waiting_kws_worker() {
        use std::sync::mpsc;
        use std::time::Duration;

        let shared = Arc::new(Mutex::new(AudioBuffers::default()));
        let old_notify = shared.lock().unwrap().kws_notify.clone();
        let stopping = Arc::new(AtomicBool::new(false));
        let (waiting_tx, waiting_rx) = mpsc::channel();
        let (exited_tx, exited_rx) = mpsc::channel();
        let worker_shared = shared.clone();
        let worker_stopping = stopping.clone();
        let worker = std::thread::spawn(move || {
            let mut state = worker_shared.lock().unwrap();
            waiting_tx.send(()).unwrap();
            while !worker_stopping.load(Ordering::Acquire) {
                let notify = state.kws_notify.clone();
                state = notify.wait(state).unwrap();
            }
            exited_tx.send(()).unwrap();
        });
        waiting_rx.recv().unwrap();

        {
            let mut state = shared.lock().unwrap();
            state.error = "Native microphone interrupted".into();
        }
        let mut audio = test_audio(shared.clone(), true);
        audio.refresh_native();
        stopping.store(true, Ordering::Release);
        shared.lock().unwrap().kws_notify.notify_all();
        let woke = exited_rx.recv_timeout(Duration::from_secs(1)).is_ok();
        if !woke {
            old_notify.notify_all();
        }
        worker.join().unwrap();
        assert!(
            woke,
            "KWS worker stayed asleep on the replaced condition variable"
        );
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn construction_is_idle_and_unsupported_start_is_observable() {
        let mut audio = test_audio(Arc::new(Mutex::new(AudioBuffers::default())), false);
        let idle = audio.status();
        assert_eq!(idle.state, "idle");
        assert!(!idle.capture);
        assert!(audio.start(false).is_err());
        assert_eq!(audio.status().state, "error");
        assert!(audio.drain_capture().is_empty());
        audio.stop();
        assert_eq!(audio.status().state, "idle");
        assert!(
            audio
                .set_cascaded_config(r#"{"pausePreset":"fast","streamingEnabled":true}"#.into())
                .is_ok()
        );
        assert!(audio.set_playback_gain(0.2512, Some(40)).is_err());
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn cascaded_config_resolves_sandbox_home_paths_and_rejects_traversal() {
        use std::time::Duration;
        let seen_sv_dir = Arc::new(Mutex::new(None::<PathBuf>));
        let seen_sv_clone = seen_sv_dir.clone();
        struct OkAsr;
        impl asr::SenseVoiceBackend for OkAsr {
            fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
                Ok("ok".into())
            }
        }
        let mut audio = test_audio(Arc::new(Mutex::new(AudioBuffers::default())), false);
        audio.node_compat_files_dir = PathBuf::from("/app-data/node-compat/files");
        audio.sense_voice = Arc::new(asr::SenseVoiceRunner::with_loader(
            Duration::from_secs(1),
            Arc::new(move |dir| {
                *seen_sv_clone.lock().unwrap() = Some(dir.to_path_buf());
                Ok(Box::new(OkAsr))
            }),
        ));

        audio
            .set_cascaded_config(
                r#"{"senseVoiceDir":"/home/voice-models/sensevoice","zipformerDir":"/home/voice-models/zipformer"}"#
                    .into(),
            )
            .unwrap();
        assert_eq!(
            audio.cascaded.zipformer_dir,
            Some(PathBuf::from(
                "/app-data/node-compat/files/home/voice-models/zipformer"
            ))
        );
        assert_eq!(
            audio.sense_voice.transcribe(vec![0; 640], 16000).unwrap(),
            "ok"
        );
        assert_eq!(
            *seen_sv_dir.lock().unwrap(),
            Some(PathBuf::from(
                "/app-data/node-compat/files/home/voice-models/sensevoice"
            ))
        );

        assert_eq!(
            audio.resolve_model_dir("/home").unwrap(),
            Some(PathBuf::from("/app-data/node-compat/files/home"))
        );
        assert_eq!(
            audio.resolve_model_dir("/var/mobile/models").unwrap(),
            Some(PathBuf::from("/var/mobile/models"))
        );

        for bad in [
            r#"{"senseVoiceDir":"/home/../secret"}"#,
            r#"{"zipformerDir":"/home/voice-models/../../etc"}"#,
            r#"{"senseVoiceDir":"/home/voice-models/sensevoice","zipformerDir":"/home/.."}"#,
        ] {
            let err = audio.set_cascaded_config(bad.into()).unwrap_err();
            assert!(
                err.starts_with("gate.config:ERR_INVALID_PATH:"),
                "unexpected error: {err}"
            );
        }
        assert_eq!(
            audio.cascaded.zipformer_dir,
            Some(PathBuf::from(
                "/app-data/node-compat/files/home/voice-models/zipformer"
            )),
            "failed config update must not overwrite previously valid zipformer_dir"
        );
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn voice_audio_model_download_bridge_inspect_cancel_and_delete() {
        let tmp = tempfile::tempdir().unwrap();
        let mut audio = test_audio(Arc::new(Mutex::new(AudioBuffers::default())), false);
        audio.node_compat_files_dir = tmp.path().to_path_buf();
        audio.downloader = model_download::ModelDownloadManager::new(tmp.path().to_path_buf());

        let idle: serde_json::Value =
            serde_json::from_str(&audio.poll_model_download("sensevoice".into())).unwrap();
        assert_eq!(idle["state"], "idle");

        let inspected: serde_json::Value = serde_json::from_str(&audio.inspect_model_dir(
            r#"{"modelId":"sensevoice","baseDir":"/home/voice-models","files":[{"name":"tokens.txt","size":10}]}"#.into(),
        ))
        .unwrap();
        assert_eq!(inspected["state"], "not_installed");
        assert_eq!(inspected["missingBytes"], 10);

        let bad_start = audio
            .start_model_download(
                r#"{"modelId":"../escape","baseDir":"/home/voice-models","files":[]}"#.into(),
            )
            .unwrap_err();
        assert!(bad_start.starts_with("model.download:ERR_INVALID_PATH:"));

        audio.cancel_model_download("sensevoice".into()).unwrap();
        let stage_dir = tmp.path().join("home/voice-models/.staging/sensevoice");
        std::fs::create_dir_all(&stage_dir).unwrap();
        std::fs::write(stage_dir.join("tokens.txt.part"), b"12345").unwrap();
        let partial: serde_json::Value = serde_json::from_str(&audio.inspect_model_dir(
            r#"{"modelId":"sensevoice","baseDir":"/home/voice-models","files":[{"name":"tokens.txt","size":10}]}"#.into(),
        ))
        .unwrap();
        assert_eq!(partial["state"], "partial");
        assert_eq!(partial["installedBytes"], 5);

        audio
            .delete_model_dir("/home/voice-models/sensevoice".into())
            .unwrap();
        assert!(!stage_dir.exists());
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn enqueue_cue_accounting_and_rollback_and_prewarm_local_asr() {
        use std::sync::atomic::AtomicUsize;
        use std::time::Duration;

        let shared = Arc::new(Mutex::new(AudioBuffers::default()));
        let mut audio = test_audio(shared.clone(), false);
        assert!(audio.enqueue_cue(vec![0u8; 4800], 24000).is_err());
        {
            let buf = shared.lock().unwrap();
            assert_eq!(buf.cue_pending_samples, 0);
            assert_eq!(buf.cue_queued_samples, 0);
        }

        audio.native = Some(platform::Audio);
        audio.enqueue_cue(vec![0u8; 4800], 24000).unwrap();
        assert_eq!(audio.status().queued_playback_ms, 0.0);
        {
            let buf = shared.lock().unwrap();
            assert_eq!(buf.pending_samples, 2400);
            assert_eq!(buf.cue_pending_samples, 2400);
            assert_eq!(buf.cue_queued_samples, 2400);
            assert_eq!(buf.suppress_until_sample, 0);
            assert!(buf.pending_samples <= buf.cue_pending_samples);
        }

        assert!(audio.enqueue_cue(vec![0u8; 4800], 16000).is_err());
        {
            let buf = shared.lock().unwrap();
            assert_eq!(buf.cue_pending_samples, 2400);
            assert_eq!(buf.cue_queued_samples, 2400);
        }

        let loads = Arc::new(AtomicUsize::new(0));
        let loads_c = loads.clone();
        struct OkAsr;
        impl asr::SenseVoiceBackend for OkAsr {
            fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
                Ok("ok".into())
            }
        }
        audio.sense_voice = Arc::new(asr::SenseVoiceRunner::with_loader(
            Duration::from_secs(1),
            Arc::new(move |_| {
                loads_c.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(OkAsr))
            }),
        ));
        audio
            .set_cascaded_config(r#"{"senseVoiceDir":"/tmp/sv-prewarm"}"#.into())
            .unwrap();
        audio.prewarm_local_asr();
        for _ in 0..40 {
            if audio.sense_voice.is_loaded() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(audio.sense_voice.is_loaded());
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    #[test]
    fn gate_worker_emits_mic_level_and_isolates_streaming_asr() {
        use std::sync::atomic::AtomicUsize;
        use std::time::Duration;

        struct TestVad;
        impl gate::VadBackend for TestVad {
            fn speech_prob(&mut self, frame: &[f32]) -> Result<f32, String> {
                let rms = (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt();
                Ok(if rms > 0.05 { 0.9 } else { 0.05 })
            }
            fn reset(&mut self) {}
        }
        struct TestTurn;
        impl gate::TurnBackend for TestTurn {
            fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
                Ok(true)
            }
        }
        struct MockStream {
            samples_fed: Arc<AtomicUsize>,
            resets: Arc<AtomicUsize>,
        }
        impl asr::StreamingBackend for MockStream {
            fn accept_and_decode(
                &mut self,
                samples: &[f32],
            ) -> Result<Option<asr::StreamingPartial>, String> {
                self.samples_fed.fetch_add(samples.len(), Ordering::SeqCst);
                Ok(None)
            }
            fn reset(&mut self) {
                self.resets.fetch_add(1, Ordering::SeqCst);
            }
        }

        let shared = Arc::new(Mutex::new(AudioBuffers::default()));
        shared
            .lock()
            .unwrap()
            .switch_mode(CaptureMode::CascadedCall);
        let active_shared = Arc::new(Mutex::new(shared.clone()));
        let mut audio = test_audio(shared.clone(), true);
        audio.active_shared = active_shared.clone();

        let (fed, resets) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (fed_c, resets_c) = (fed.clone(), resets.clone());
        let cfg = CascadedSettings {
            gate: gate::GateConfig {
                pause_preset: gate::PausePreset::Fast,
                ..Default::default()
            },
            streaming_enabled: true,
            zipformer_dir: Some(PathBuf::from("/tmp/zipformer")),
        };
        let neural_gate = gate::NeuralGate::new(
            cfg.gate.clone(),
            Some(Box::new(TestVad)),
            Some(Box::new(TestTurn)),
        );
        let mut worker = GateWorker::with_runner(
            active_shared,
            cfg,
            neural_gate,
            None,
            Box::new(move |_, _| {
                Some(asr::StreamingAsrRunner::with_backend(
                    Box::new(MockStream {
                        samples_fed: fed_c.clone(),
                        resets: resets_c.clone(),
                    }),
                    |_| {},
                ))
            }),
        )
        .unwrap();

        let silence_320 = vec![0u8; 640];
        {
            let mut buf = shared.lock().unwrap();
            buf.suppress_until_sample = 0;
            buf.captured(&silence_320);
            buf.captured(&silence_320);
        }
        for _ in 0..40 {
            if !shared.lock().unwrap().cascaded_events.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let silent_evs = audio.drain_cascaded_events();
        assert_eq!(silent_evs.len(), 1);
        assert_eq!(silent_evs[0].kind, "mic_level");
        assert_eq!(silent_evs[0].rms, 0.0);
        assert_eq!(
            fed.load(Ordering::SeqCst),
            0,
            "silence must not feed streaming"
        );

        let speech_512: Vec<u8> = 6000i16.to_le_bytes().repeat(512);
        {
            let mut buf = shared.lock().unwrap();
            for _ in 0..4 {
                buf.captured(&speech_512);
            }
        }
        for _ in 0..40 {
            if fed.load(Ordering::SeqCst) >= 4 * 512 && resets.load(Ordering::SeqCst) >= 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let speech_evs = audio.drain_cascaded_events();
        assert!(
            speech_evs
                .iter()
                .any(|e| e.kind == "mic_level" && e.rms > 0.5)
        );
        assert!(speech_evs.iter().any(|e| e.kind == "speech_start"));
        assert!(fed.load(Ordering::SeqCst) >= 4 * 512);

        let silence_512 = vec![0u8; 1024];
        {
            let mut buf = shared.lock().unwrap();
            for _ in 0..8 {
                buf.captured(&silence_512);
            }
        }
        for _ in 0..40 {
            if resets.load(Ordering::SeqCst) >= 2 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let end_evs = audio.drain_cascaded_events();
        assert!(end_evs.iter().any(|e| e.kind == "utterance_wav"));
        assert!(
            resets.load(Ordering::SeqCst) >= 2,
            "UtteranceWav must immediately reset streaming ASR"
        );

        audio.set_muted(true);
        for _ in 0..40 {
            let has_zero = shared
                .lock()
                .unwrap()
                .cascaded_events
                .iter()
                .any(|e| e.kind == "mic_level" && e.rms == 0.0);
            if has_zero {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let mute_evs = audio.drain_cascaded_events();
        assert_eq!(
            mute_evs
                .iter()
                .filter(|e| e.kind == "mic_level" && e.rms == 0.0)
                .count(),
            1
        );
        worker.stop(&shared);
    }
}

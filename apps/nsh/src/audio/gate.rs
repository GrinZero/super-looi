//! End-of-turn neural gating (`Silero VAD v6.2` + `Smart-Turn v3.2`), energy fallback, and `NativeTrial`.

use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread::{self, JoinHandle},
};

#[path = "gate_mobile.rs"]
pub mod mobile;

pub const GATE_SAMPLE_RATE: u32 = 16_000;
pub const VAD_FRAME_SAMPLES: usize = 512; // 32 ms at 16 kHz
pub const SETTLE_MS: u32 = 400;
pub const PRE_ROLL_MS: u32 = 300;
const IDLE_ONSET_MS: u32 = 120;
const SPEAKING_ONSET_MS: u32 = 320;
/// Minimum microphone RMS energy required to trigger barge-in while AI audio is playing.
/// Hardware VPIO suppresses most speaker bleed but Silero VAD is scale-invariant and can still
/// score quiet residual echo as speech without an energy floor.
const SPEAKING_BARGE_MIN_RMS: f32 = 0.045;
const SMART_TURN_PROBE_MS: u32 = 200;
const MAX_UTTERANCE_SAMPLES: usize = 16_000 * 30;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
const SMART_TURN_MAX_SAMPLES: usize = 16_000 * 8;
const INV_I16: f32 = 1.0 / 32768.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PausePreset {
    Fast,
    Balanced,
    Patient,
}
impl PausePreset {
    pub fn from_str(s: &str) -> Self {
        match s {
            "fast" => Self::Fast,
            "patient" => Self::Patient,
            _ => Self::Balanced,
        }
    }
    pub fn pause_ms(self) -> u32 {
        match self {
            Self::Fast => 200,
            Self::Balanced => 600,
            Self::Patient => 1200,
        }
    }
    pub fn cap_ms(self) -> u32 {
        match self {
            Self::Fast => 3000,
            Self::Balanced => 3500,
            Self::Patient => 5000,
        }
    }
    pub fn energy_hangover_ms(self) -> u32 {
        match self {
            Self::Fast => 700,
            Self::Balanced => 1000,
            Self::Patient => 1600,
        }
    }
}

#[derive(Clone, Debug)]
pub struct GateConfig {
    pub pause_preset: PausePreset,
    pub vad_threshold_idle: f32,
    pub vad_threshold_speaking: f32,
    pub settle_ms: u32,
    pub pre_roll_ms: u32,
    /// When false (native local-ASR zero-copy mode), emits `GateOutput::UtteranceF32`
    /// instead of encoding a RIFF/WAV byte buffer.
    pub emit_wav: bool,
}
impl Default for GateConfig {
    fn default() -> Self {
        Self {
            pause_preset: PausePreset::Balanced,
            vad_threshold_idle: 0.50,
            vad_threshold_speaking: 0.85,
            settle_ms: SETTLE_MS,
            pre_roll_ms: PRE_ROLL_MS,
            emit_wav: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum GateOutput {
    SpeechStart {
        duration_ms: u32,
        rms: f64,
    },
    UtteranceWav {
        wav: Vec<u8>,
        duration_ms: u32,
        rms: f64,
    },
    UtteranceF32 {
        samples: Vec<f32>,
        duration_ms: u32,
        rms: f64,
    },
    Degraded {
        stage: String,
        reason: String,
    },
}

pub trait VadBackend: Send {
    fn speech_prob(&mut self, frame_512: &[f32]) -> Result<f32, String>;
    fn reset(&mut self);
}
pub trait TurnBackend: Send {
    fn is_complete(&mut self, samples_16k: &[f32]) -> Result<bool, String>;
}
pub trait TurnProbe: Send {
    fn submit(&mut self, samples_16k: &[f32]);
    fn poll(&mut self) -> Result<Option<bool>, String>;
    fn reset(&mut self);
}

pub struct SyncTurnProbe {
    backend: Box<dyn TurnBackend>,
    probe_id: u64,
    result: Option<(u64, Result<bool, String>)>,
}
impl SyncTurnProbe {
    pub fn new(backend: Box<dyn TurnBackend>) -> Self {
        Self {
            backend,
            probe_id: 0,
            result: None,
        }
    }
}
impl TurnProbe for SyncTurnProbe {
    fn submit(&mut self, samples_16k: &[f32]) {
        self.probe_id = self.probe_id.wrapping_add(1);
        self.result = Some((self.probe_id, self.backend.is_complete(samples_16k)));
    }
    fn poll(&mut self) -> Result<Option<bool>, String> {
        match self.result.take() {
            Some((id, res)) if id == self.probe_id => res.map(Some),
            _ => Ok(None),
        }
    }
    fn reset(&mut self) {
        self.probe_id = self.probe_id.wrapping_add(1);
        self.result = None;
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
struct AsyncProbeShared {
    current_id: u64,
    pending: Option<(u64, Vec<f32>)>,
    result: Option<(u64, Result<bool, String>)>,
    stopped: bool,
}
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
struct StopOnDrop(Arc<(Mutex<AsyncProbeShared>, Condvar)>);
impl Drop for StopOnDrop {
    fn drop(&mut self) {
        if let Ok(mut g) = self.0.0.lock() {
            g.stopped = true;
            self.0.1.notify_all();
        }
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub struct AsyncTurnProbe {
    probe_id: u64,
    awaiting: bool,
    shared: Arc<(Mutex<AsyncProbeShared>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
impl AsyncTurnProbe {
    pub fn new(mut backend: Box<dyn TurnBackend>) -> Self {
        let shared = Arc::new((
            Mutex::new(AsyncProbeShared {
                current_id: 0,
                pending: None,
                result: None,
                stopped: false,
            }),
            Condvar::new(),
        ));
        let ws = shared.clone();
        let worker = thread::Builder::new()
            .name("looi-smart-turn".into())
            .spawn(move || {
                let _guard = StopOnDrop(ws.clone());
                loop {
                    let (id, samples) = {
                        let mut g = ws.0.lock().unwrap_or_else(|e| e.into_inner());
                        while !g.stopped && g.pending.is_none() {
                            g = ws.1.wait(g).unwrap_or_else(|e| e.into_inner());
                        }
                        if g.stopped {
                            break;
                        }
                        let Some((id, samples)) = g.pending.take() else {
                            continue;
                        };
                        if id != g.current_id {
                            continue;
                        }
                        (id, samples)
                    };
                    let res = backend.is_complete(&samples);
                    if let Ok(mut g) = ws.0.lock()
                        && !g.stopped
                        && id == g.current_id
                    {
                        g.result = Some((id, res));
                    }
                }
            })
            .ok();
        if worker.is_none()
            && let Ok(mut g) = shared.0.lock()
        {
            g.stopped = true;
        }
        Self {
            probe_id: 0,
            awaiting: false,
            shared,
            worker,
        }
    }
}
impl TurnProbe for AsyncTurnProbe {
    fn submit(&mut self, samples_16k: &[f32]) {
        self.probe_id = self.probe_id.wrapping_add(1);
        self.awaiting = true;
        if let Ok(mut g) = self.shared.0.lock() {
            g.current_id = self.probe_id;
            g.result = None;
            let tail = if samples_16k.len() > SMART_TURN_MAX_SAMPLES {
                &samples_16k[samples_16k.len() - SMART_TURN_MAX_SAMPLES..]
            } else {
                samples_16k
            };
            g.pending = (!g.stopped).then(|| (self.probe_id, tail.to_vec()));
            if g.stopped {
                g.result = Some((self.probe_id, Err("Smart-Turn worker stopped".into())));
            }
            self.shared.1.notify_one();
        }
    }
    fn poll(&mut self) -> Result<Option<bool>, String> {
        if !self.awaiting {
            return Ok(None);
        }
        let Ok(mut g) = self.shared.0.lock() else {
            self.awaiting = false;
            return Err("Smart-Turn probe lock poisoned".into());
        };
        if let Some((id, res)) = g.result.take()
            && id == self.probe_id
        {
            self.awaiting = false;
            return res.map(Some);
        }
        if g.stopped {
            self.awaiting = false;
            return Err("Smart-Turn worker stopped".into());
        }
        Ok(None)
    }
    fn reset(&mut self) {
        self.probe_id = self.probe_id.wrapping_add(1);
        self.awaiting = false;
        if let Ok(mut g) = self.shared.0.lock() {
            g.current_id = self.probe_id;
            g.pending = None;
            g.result = None;
        }
    }
}
impl Drop for AsyncTurnProbe {
    fn drop(&mut self) {
        if let Ok(mut g) = self.shared.0.lock() {
            g.stopped = true;
            g.pending = None;
            self.shared.1.notify_all();
        }
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}

/// Adaptive noise floor + hysteresis energy gate used as zero-dependency fallback.
pub struct EnergyGate {
    noise_floor: f32,
    active: bool,
}
impl Default for EnergyGate {
    fn default() -> Self {
        Self {
            noise_floor: 0.005,
            active: false,
        }
    }
}
impl EnergyGate {
    pub fn reset(&mut self) {
        self.active = false;
    }
    #[cfg(test)]
    pub fn noise_floor(&self) -> f32 {
        self.noise_floor
    }
    pub fn is_speech(&mut self, frame: &[f32], speaking_boost: bool) -> (bool, f32) {
        let rms = frame_rms(frame);
        let enter = (self.noise_floor * if speaking_boost { 4.5 } else { 3.0 })
            .max(if speaking_boost { 0.025 } else { 0.012 });
        if self.active {
            if rms < enter * 0.6 {
                self.active = false;
            }
        } else if rms >= enter {
            self.active = true;
        }
        if !self.active {
            let alpha = if rms < self.noise_floor { 0.08 } else { 0.015 };
            self.noise_floor = (self.noise_floor * (1.0 - alpha) + rms * alpha).clamp(0.001, 0.12);
        }
        (self.active, rms)
    }
}

fn native_trial_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Circuit breaker tracking first-inference crash safety for native ORT models.
pub struct NativeTrial {
    marker_path: Option<PathBuf>,
}
impl NativeTrial {
    pub fn new(dir: Option<&Path>) -> Self {
        Self {
            marker_path: dir.map(|d| d.join("gate_native_trial.lock")),
        }
    }
    pub fn run<T>(
        &self,
        init_and_probe: impl FnOnce() -> Result<T, (String, String)>,
    ) -> Result<T, (String, String)> {
        let _trial_guard = self.marker_path.as_ref().map(|_| {
            native_trial_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
        });
        if let Some(path) = &self.marker_path {
            if let Ok(prior) = fs::read_to_string(path) {
                let stage = if prior.trim() == "gate.infer" {
                    "gate.infer"
                } else {
                    "gate.init"
                };
                return Err((
                    stage.into(),
                    "Previous native gate trial crashed; circuit-breaker fell back to EnergyGate"
                        .into(),
                ));
            }
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(path, "gate.init");
        }
        let result = init_and_probe();
        if let Some(path) = &self.marker_path {
            let _ = fs::remove_file(path);
        }
        result
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub fn mark_infer(&self) {
        if let Some(path) = &self.marker_path {
            let _ = fs::write(path, "gate.infer");
        }
    }
}

#[derive(Clone, Copy)]
pub enum GateStreamEvent<'a> {
    Reset,
    Pcm16(&'a [i16]),
}

pub struct NeuralGate {
    config: GateConfig,
    vad: Option<Box<dyn VadBackend>>,
    turn: Option<Box<dyn TurnProbe>>,
    energy: EnergyGate,
    degraded: bool,
    turn_unavailable: bool,
    turn_probe_failed: bool,
    pending_i16: Vec<i16>,
    pending_head: usize,
    pre_roll_i16: VecDeque<i16>,
    onset_i16: Vec<i16>,
    utterance_i16: Vec<i16>,
    utterance_f32: Vec<f32>,
    utterance_sum_sq: f64,
    in_speech: bool,
    silence_samples: usize,
    smart_turn_submitted: bool,
    smart_turn_complete: Option<bool>,
    prev_ai_speaking: bool,
    settle_remaining_samples: usize,
}

impl NeuralGate {
    pub fn new(
        config: GateConfig,
        vad: Option<Box<dyn VadBackend>>,
        turn: Option<Box<dyn TurnBackend>>,
    ) -> Self {
        Self::with_probe(
            config,
            vad,
            turn.map(|t| Box::new(SyncTurnProbe::new(t)) as Box<dyn TurnProbe>),
        )
    }
    pub fn with_probe(
        config: GateConfig,
        vad: Option<Box<dyn VadBackend>>,
        turn: Option<Box<dyn TurnProbe>>,
    ) -> Self {
        Self {
            degraded: vad.is_none(),
            turn_unavailable: turn.is_none(),
            turn_probe_failed: false,
            config,
            vad,
            turn,
            energy: EnergyGate::default(),
            pending_i16: Vec::with_capacity(VAD_FRAME_SAMPLES * 2),
            pending_head: 0,
            pre_roll_i16: VecDeque::new(),
            onset_i16: Vec::new(),
            utterance_i16: Vec::new(),
            utterance_f32: Vec::new(),
            utterance_sum_sq: 0.0,
            in_speech: false,
            silence_samples: 0,
            smart_turn_submitted: false,
            smart_turn_complete: None,
            prev_ai_speaking: false,
            settle_remaining_samples: 0,
        }
    }
    #[cfg(test)]
    pub fn is_degraded(&self) -> bool {
        self.degraded
    }
    pub fn update_config(&mut self, config: GateConfig) {
        self.config = config;
    }
    fn reset_pause_probe(&mut self) {
        self.smart_turn_submitted = false;
        self.smart_turn_complete = None;
        self.turn_probe_failed = false;
        if let Some(turn) = &mut self.turn {
            turn.reset();
        }
    }
    pub fn reset(&mut self) {
        self.pending_i16.clear();
        self.pending_head = 0;
        self.pre_roll_i16.clear();
        self.onset_i16.clear();
        self.utterance_i16.clear();
        self.utterance_f32.clear();
        self.utterance_sum_sq = 0.0;
        self.in_speech = false;
        self.silence_samples = 0;
        self.settle_remaining_samples = 0;
        self.reset_pause_probe();
        self.energy.reset();
        if let Some(vad) = &mut self.vad {
            vad.reset();
        }
    }
    #[cfg(test)]
    pub fn process_pcm16(&mut self, bytes: &[u8], ai_speaking: bool) -> Vec<GateOutput> {
        self.step_chunk_with_streaming(bytes, ai_speaking, |_| {})
    }
    pub fn step_chunk_with_streaming(
        &mut self,
        bytes: &[u8],
        ai_speaking: bool,
        mut on_stream: impl FnMut(GateStreamEvent<'_>),
    ) -> Vec<GateOutput> {
        if ai_speaking && !self.prev_ai_speaking {
            self.settle_remaining_samples = (self.config.settle_ms as usize) * 16;
        } else if !ai_speaking && self.prev_ai_speaking {
            // A pending barge-in must not satisfy the shorter listening threshold.
            self.flush_onset_to_preroll();
        }
        self.prev_ai_speaking = ai_speaking;
        let incoming_samples = bytes.len() / 2;
        self.pending_i16.reserve(incoming_samples);
        for pair in bytes.as_chunks::<2>().0 {
            self.pending_i16.push(i16::from_le_bytes(*pair));
        }
        let mut outputs = Vec::new();
        let (mut frame_f32, mut frame_i16) =
            ([0.0f32; VAD_FRAME_SAMPLES], [0i16; VAD_FRAME_SAMPLES]);
        while self.pending_i16.len() - self.pending_head >= VAD_FRAME_SAMPLES {
            let start = self.pending_head;
            frame_i16.copy_from_slice(&self.pending_i16[start..start + VAD_FRAME_SAMPLES]);
            for (dst, &s) in frame_f32.iter_mut().zip(frame_i16.iter()) {
                *dst = s as f32 * INV_I16;
            }
            self.pending_head += VAD_FRAME_SAMPLES;
            self.step_frame(
                &frame_f32,
                &frame_i16,
                ai_speaking,
                &mut outputs,
                &mut on_stream,
            );
        }
        if self.pending_head == self.pending_i16.len() {
            self.pending_i16.clear();
            self.pending_head = 0;
        } else if self.pending_head >= 4096 {
            self.pending_i16.drain(..self.pending_head);
            self.pending_head = 0;
        }
        outputs
    }

    fn step_frame(
        &mut self,
        frame_f32: &[f32; VAD_FRAME_SAMPLES],
        frame_i16: &[i16; VAD_FRAME_SAMPLES],
        ai_speaking: bool,
        outputs: &mut Vec<GateOutput>,
        on_stream: &mut impl FnMut(GateStreamEvent<'_>),
    ) {
        let frame_sq = frame_sum_sq(frame_f32);
        let rms = (frame_sq / VAD_FRAME_SAMPLES as f32).sqrt();
        let active = self.eval_vad_frame(frame_f32, ai_speaking, outputs);
        if !self.in_speech {
            if self.settle_remaining_samples > 0 {
                self.settle_remaining_samples = self
                    .settle_remaining_samples
                    .saturating_sub(VAD_FRAME_SAMPLES);
                self.flush_onset_to_preroll();
                self.push_preroll(frame_i16);
                return;
            }
            // Quiet echo cannot start the timer, but soft syllables can continue it.
            if active
                && (!ai_speaking || !self.onset_i16.is_empty() || rms >= SPEAKING_BARGE_MIN_RMS)
            {
                self.onset_i16.extend_from_slice(frame_i16);
                let required = (if ai_speaking {
                    SPEAKING_ONSET_MS
                } else {
                    IDLE_ONSET_MS
                }) as usize
                    * 16;
                if self.onset_i16.len() >= required {
                    let duration_ms = (self.onset_i16.len() as u32) / 16;
                    let onset_rms = pcm16_rms(&self.onset_i16);
                    if ai_speaking && !self.check_barge_onset(onset_rms) {
                        return;
                    }
                    self.utterance_i16.extend(self.pre_roll_i16.drain(..));
                    self.utterance_i16.append(&mut self.onset_i16);
                    self.utterance_f32.reserve(self.utterance_i16.len());
                    let mut init_sq = 0.0f64;
                    for &s in &self.utterance_i16 {
                        let f = s as f32 * INV_I16;
                        init_sq += f64::from(f) * f64::from(f);
                        self.utterance_f32.push(f);
                    }
                    self.utterance_sum_sq = init_sq;
                    self.in_speech = true;
                    self.silence_samples = 0;
                    self.smart_turn_submitted = false;
                    self.smart_turn_complete = None;
                    self.turn_probe_failed = false;
                    on_stream(GateStreamEvent::Reset);
                    on_stream(GateStreamEvent::Pcm16(&self.utterance_i16));
                    outputs.push(GateOutput::SpeechStart {
                        duration_ms,
                        rms: f64::from(onset_rms),
                    });
                }
            } else {
                self.flush_onset_to_preroll();
                self.push_preroll(frame_i16);
            }
            return;
        }
        self.utterance_f32.extend_from_slice(frame_f32);
        self.utterance_sum_sq += f64::from(frame_sq);
        if self.config.emit_wav {
            self.utterance_i16.extend_from_slice(frame_i16);
        }
        if active {
            self.silence_samples = 0;
            self.reset_pause_probe();
        } else {
            self.silence_samples += VAD_FRAME_SAMPLES;
        }
        if !self.degraded
            && !self.turn_unavailable
            && !self.smart_turn_submitted
            && self.silence_samples >= (SMART_TURN_PROBE_MS as usize) * 16
        {
            self.smart_turn_submitted = true;
            if let Some(turn) = &mut self.turn {
                turn.submit(&self.utterance_f32);
            }
        }
        if !self.degraded
            && !self.turn_unavailable
            && self.smart_turn_submitted
            && self.smart_turn_complete.is_none()
            && !self.turn_probe_failed
            && let Some(turn) = &mut self.turn
        {
            match turn.poll() {
                Ok(Some(complete)) => self.smart_turn_complete = Some(complete),
                Ok(None) => {}
                Err(err) => {
                    self.turn_probe_failed = true;
                    outputs.push(GateOutput::Degraded {
                        stage: "gate.turn_infer".into(),
                        reason: err,
                    });
                }
            }
        }
        let pause_samples = (self.config.pause_preset.pause_ms() as usize) * 16;
        let hangover_samples = (self.config.pause_preset.energy_hangover_ms() as usize) * 16;
        let cap_samples = (self.config.pause_preset.cap_ms() as usize) * 16;
        let use_hangover = self.degraded || self.turn_unavailable || self.turn_probe_failed;
        let sample_count = self.utterance_f32.len();
        let should_commit = sample_count >= MAX_UTTERANCE_SAMPLES
            || self.silence_samples >= cap_samples
            || (self.smart_turn_complete == Some(true) && self.silence_samples >= pause_samples)
            || (use_hangover && self.silence_samples >= hangover_samples);
        if should_commit {
            let total_rms = (self.utterance_sum_sq / sample_count.max(1) as f64)
                .sqrt()
                .max(f64::from(rms));
            let duration_ms = (sample_count as u32) / 16;
            self.in_speech = false;
            self.silence_samples = 0;
            self.utterance_sum_sq = 0.0;
            self.reset_pause_probe();
            on_stream(GateStreamEvent::Reset);
            if self.config.emit_wav {
                let wav = if self.utterance_i16.len() == self.utterance_f32.len() {
                    encode_wav_16k(&self.utterance_i16)
                } else {
                    let quantized: Vec<i16> = self
                        .utterance_f32
                        .iter()
                        .map(|&s| {
                            (s * 32768.0).clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16
                        })
                        .collect();
                    encode_wav_16k(&quantized)
                };
                self.utterance_i16.clear();
                self.utterance_f32.clear();
                outputs.push(GateOutput::UtteranceWav {
                    wav,
                    duration_ms,
                    rms: total_rms,
                });
            } else {
                self.utterance_i16.clear();
                let samples = std::mem::take(&mut self.utterance_f32);
                outputs.push(GateOutput::UtteranceF32 {
                    samples,
                    duration_ms,
                    rms: total_rms,
                });
            }
        } else {
            on_stream(GateStreamEvent::Pcm16(frame_i16));
        }
    }

    fn eval_vad_frame(
        &mut self,
        frame_f32: &[f32],
        ai_speaking: bool,
        outputs: &mut Vec<GateOutput>,
    ) -> bool {
        if !self.degraded
            && let Some(vad) = &mut self.vad
        {
            match vad.speech_prob(frame_f32) {
                Ok(prob) => {
                    let base = if ai_speaking {
                        self.config.vad_threshold_speaking
                    } else {
                        self.config.vad_threshold_idle
                    };
                    return prob >= if self.in_speech { base * 0.7 } else { base };
                }
                Err(err) => {
                    self.degraded = true;
                    self.vad = None;
                    self.turn = None;
                    self.turn_unavailable = true;
                    outputs.push(GateOutput::Degraded {
                        stage: "gate.infer".into(),
                        reason: err,
                    });
                }
            }
        }
        self.energy.is_speech(frame_f32, ai_speaking).0
    }

    fn check_barge_onset(&mut self, rms: f32) -> bool {
        // A single peak can dominate RMS. Require sustained energy in at least
        // half the voiced frames, allowing soft syllables within a command.
        let mut loud = 0;
        let mut next_start = self.onset_i16.len();
        for (index, frame) in self
            .onset_i16
            .as_chunks::<VAD_FRAME_SAMPLES>()
            .0
            .iter()
            .enumerate()
        {
            if pcm16_rms(frame) >= SPEAKING_BARGE_MIN_RMS {
                loud += 1;
                if index > 0 {
                    next_start = next_start.min(index * VAD_FRAME_SAMPLES);
                }
            }
        }
        if rms >= SPEAKING_BARGE_MIN_RMS && loud * 2 * VAD_FRAME_SAMPLES >= self.onset_i16.len() {
            return true;
        }
        // Retain the next potential onset even when the current window failed.
        let tail = self.onset_i16.split_off(next_start);
        self.flush_onset_to_preroll();
        self.onset_i16 = tail;
        false
    }

    fn flush_onset_to_preroll(&mut self) {
        if self.onset_i16.is_empty() {
            return;
        }
        let max_len = (self.config.pre_roll_ms as usize) * 16;
        if max_len == 0 {
            self.onset_i16.clear();
            return;
        }
        self.pre_roll_i16.extend(self.onset_i16.drain(..));
        if self.pre_roll_i16.len() > max_len {
            let excess = self.pre_roll_i16.len() - max_len;
            self.pre_roll_i16.drain(..excess);
        }
    }

    fn push_preroll(&mut self, frame_i16: &[i16]) {
        let max_len = (self.config.pre_roll_ms as usize) * 16;
        if max_len == 0 {
            return;
        }
        self.pre_roll_i16.extend(frame_i16);
        if self.pre_roll_i16.len() > max_len {
            let excess = self.pre_roll_i16.len() - max_len;
            self.pre_roll_i16.drain(..excess);
        }
    }
}

#[inline]
fn frame_sum_sq(samples: &[f32]) -> f32 {
    samples.iter().map(|&s| s * s).sum::<f32>()
}

fn pcm16_rms(samples: &[i16]) -> f32 {
    let energy = samples
        .iter()
        .map(|&s| (s as f32 * INV_I16).powi(2))
        .sum::<f32>();
    (energy / samples.len() as f32).sqrt()
}

fn frame_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (frame_sum_sq(samples) / samples.len() as f32).sqrt()
}

pub fn encode_wav_16k(samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut out = vec![0u8; 44 + data_bytes as usize];
    out[0..4].copy_from_slice(b"RIFF");
    out[4..8].copy_from_slice(&(36 + data_bytes).to_le_bytes());
    out[8..16].copy_from_slice(b"WAVEfmt ");
    out[16..20].copy_from_slice(&16u32.to_le_bytes());
    out[20..22].copy_from_slice(&1u16.to_le_bytes());
    out[22..24].copy_from_slice(&1u16.to_le_bytes());
    out[24..28].copy_from_slice(&GATE_SAMPLE_RATE.to_le_bytes());
    out[28..32].copy_from_slice(&(GATE_SAMPLE_RATE * 2).to_le_bytes());
    out[32..34].copy_from_slice(&2u16.to_le_bytes());
    out[34..36].copy_from_slice(&16u16.to_le_bytes());
    out[36..40].copy_from_slice(b"data");
    out[40..44].copy_from_slice(&data_bytes.to_le_bytes());
    for (dst, &s) in out[44..]
        .as_chunks_mut::<2>()
        .0
        .iter_mut()
        .zip(samples.iter())
    {
        *dst = s.to_le_bytes();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    };
    use std::time::{Duration, Instant};

    struct MockVad(f32);
    impl VadBackend for MockVad {
        fn speech_prob(&mut self, frame: &[f32]) -> Result<f32, String> {
            if self.0 < 0.0 {
                return Err("ORT mock infer failure".into());
            }
            Ok(if frame_rms(frame) > 0.05 { 0.9 } else { 0.05 })
        }
        fn reset(&mut self) {}
    }
    struct MockTurn(bool);
    impl TurnBackend for MockTurn {
        fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
            Ok(self.0)
        }
    }
    fn pcm_chunk(val: i16, samples: usize) -> Vec<u8> {
        val.to_le_bytes().repeat(samples)
    }
    fn start_speech(gate: &mut NeuralGate) {
        assert!(matches!(
            gate.process_pcm16(&pcm_chunk(6000, 4 * 512), false)
                .as_slice(),
            [GateOutput::SpeechStart { .. }]
        ));
    }
    fn rec(events: &mut Vec<(&'static str, usize)>, ev: GateStreamEvent<'_>) {
        match ev {
            GateStreamEvent::Reset => events.push(("reset", 0)),
            GateStreamEvent::Pcm16(s) => events.push(("pcm", s.len())),
        }
    }

    #[test]
    fn confident_vad_cannot_interrupt_playback_on_quiet_echo() {
        struct ConfidentVad;
        impl VadBackend for ConfidentVad {
            fn speech_prob(&mut self, _: &[f32]) -> Result<f32, String> {
                Ok(0.99)
            }
            fn reset(&mut self) {}
        }
        let mut gate = NeuralGate::new(
            GateConfig::default(),
            Some(Box::new(ConfidentVad)),
            Some(Box::new(MockTurn(true))),
        );
        assert!(
            gate.process_pcm16(&pcm_chunk(900, 30 * 512), true)
                .is_empty()
        );
        assert!(gate.process_pcm16(&pcm_chunk(16000, 512), true).is_empty());
        assert!(
            gate.process_pcm16(&pcm_chunk(900, 9 * 512), true)
                .is_empty()
        );
        // A rejected window with a second peak can leave nine candidate frames.
        assert!(
            gate.process_pcm16(&pcm_chunk(1600, 2 * 512), true)
                .is_empty()
        );
        assert!(
            gate.process_pcm16(&pcm_chunk(900, 8 * 512), true)
                .is_empty()
        );
        assert!(gate.process_pcm16(&pcm_chunk(900, 512), false).is_empty());
        gate.reset();
        assert!(
            gate.process_pcm16(&pcm_chunk(900, 30 * 512), true)
                .is_empty()
        );
        // A rejected window ends with the first frame of a real command.
        assert!(gate.process_pcm16(&pcm_chunk(1600, 512), true).is_empty());
        assert!(
            gate.process_pcm16(&pcm_chunk(900, 8 * 512), true)
                .is_empty()
        );
        assert!(
            gate.process_pcm16(&pcm_chunk(6000, 5 * 512), true)
                .is_empty()
        );
        assert!(gate.process_pcm16(&pcm_chunk(900, 512), true).is_empty());
        assert!(matches!(
            gate.process_pcm16(&pcm_chunk(6000, 4 * 512), true)
                .as_slice(),
            [GateOutput::SpeechStart { .. }]
        ));
    }

    #[test]
    fn energy_gate_adapts_noise_floor_and_hysteresis() {
        let mut gate = EnergyGate::default();
        for _ in 0..80 {
            assert!(!gate.is_speech(&[0.010; 512], false).0);
        }
        let adapted = gate.noise_floor();
        assert!(
            adapted > 0.007,
            "noise floor should rise from 0.005 toward 0.010, got {adapted}"
        );
        assert!(
            gate.is_speech(&[0.1; 512], false).0 && gate.is_speech(&[adapted * 2.1; 512], false).0
        );
    }

    #[test]
    fn pre_roll_300ms_and_settle_400ms_and_smart_turn_presets() {
        let mut gate = NeuralGate::new(
            GateConfig {
                pause_preset: PausePreset::Balanced,
                ..Default::default()
            },
            Some(Box::new(MockVad(1.0))),
            Some(Box::new(MockTurn(true))),
        );
        assert!(
            gate.process_pcm16(&pcm_chunk(6000, 12 * 512), true)
                .is_empty(),
            "SETTLE_MS=400 blocks early triggers"
        );
        gate.reset();
        assert!(
            gate.process_pcm16(&pcm_chunk(100, 13 * 512), false)
                .is_empty()
        );
        assert!(matches!(
            gate.process_pcm16(&pcm_chunk(6000, 4 * 512), false)
                .as_slice(),
            [GateOutput::SpeechStart {
                duration_ms: 128,
                ..
            }]
        ));
        let Some(GateOutput::UtteranceWav {
            wav, duration_ms, ..
        }) = gate
            .process_pcm16(&pcm_chunk(0, 19 * 512), false)
            .into_iter()
            .next()
        else {
            panic!("expected UtteranceWav");
        };
        assert_eq!(&wav[0..4], b"RIFF");
        assert!(duration_ms >= 1028 && wav.len() == 44 + (duration_ms as usize) * 32);
    }

    #[test]
    fn native_trial_fallback_and_gate_degraded() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("gate_native_trial.lock"), "gate.infer").unwrap();
        let (gate, degraded) = mobile::build_gate(GateConfig::default(), Some(dir.path()));
        assert!(gate.is_degraded() && degraded.unwrap().0 == "gate.infer");
        let mut live = NeuralGate::new(
            GateConfig::default(),
            Some(Box::new(MockVad(-1.0))),
            Some(Box::new(MockTurn(true))),
        );
        let out = live.process_pcm16(&pcm_chunk(0, 512), false);
        assert!(
            live.is_degraded()
                && matches!(out.as_slice(), [GateOutput::Degraded { stage, .. }] if stage == "gate.infer")
        );
    }

    #[test]
    fn async_turn_probe_is_non_blocking_and_drops_stale_probes() {
        struct BlockedTurn(mpsc::Sender<()>, mpsc::Receiver<bool>, mpsc::Sender<()>);
        impl TurnBackend for BlockedTurn {
            fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
                let _ = self.0.send(());
                let r = self.1.recv().unwrap_or(false);
                let _ = self.2.send(());
                Ok(r)
            }
        }
        let ((enter_tx, enter_rx), (release_tx, release_rx), (done_tx, done_rx)) =
            (mpsc::channel(), mpsc::channel(), mpsc::channel());
        let probe = AsyncTurnProbe::new(Box::new(BlockedTurn(enter_tx, release_rx, done_tx)));
        let mut gate = NeuralGate::with_probe(
            GateConfig {
                pause_preset: PausePreset::Balanced,
                ..Default::default()
            },
            Some(Box::new(MockVad(1.0))),
            Some(Box::new(probe)),
        );
        start_speech(&mut gate);
        let t0 = Instant::now();
        assert!(gate.process_pcm16(&pcm_chunk(0, 7 * 512), false).is_empty());
        assert!(
            t0.elapsed() < Duration::from_millis(50),
            "Gate must not block on slow Smart-Turn"
        );
        enter_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(
            gate.process_pcm16(&pcm_chunk(6000, 2 * 512), false)
                .is_empty()
        );
        release_tx.send(true).unwrap();
        done_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(
            gate.process_pcm16(&pcm_chunk(0, 19 * 512), false)
                .is_empty(),
            "stale probe result must be dropped"
        );
        enter_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        release_tx.send(true).unwrap();
        done_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let committed = (0..5).any(|_| {
            thread::sleep(Duration::from_millis(5));
            matches!(
                gate.process_pcm16(&pcm_chunk(0, 512), false).as_slice(),
                [GateOutput::UtteranceWav { .. }]
            )
        });
        assert!(committed, "fresh probe result should commit pause");
    }

    #[test]
    fn turn_infer_error_keeps_vad_alive_and_uses_energy_hangover() {
        struct FailOnceTurn(AtomicUsize);
        impl TurnBackend for FailOnceTurn {
            fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
                if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err("mock turn err".into())
                } else {
                    Ok(true)
                }
            }
        }
        let mut gate = NeuralGate::new(
            GateConfig {
                pause_preset: PausePreset::Balanced,
                ..Default::default()
            },
            Some(Box::new(MockVad(1.0))),
            Some(Box::new(FailOnceTurn(AtomicUsize::new(0)))),
        );
        start_speech(&mut gate);
        let evs = gate.process_pcm16(&pcm_chunk(0, 7 * 512), false);
        assert!(
            matches!(evs.as_slice(), [GateOutput::Degraded { stage, reason }] if stage == "gate.turn_infer" && reason == "mock turn err")
        );
        assert!(
            !gate.is_degraded()
                && gate
                    .process_pcm16(&pcm_chunk(0, 12 * 512), false)
                    .is_empty(),
            "waits for energy_hangover_ms=1000"
        );
        assert!(matches!(
            gate.process_pcm16(&pcm_chunk(0, 13 * 512), false)
                .as_slice(),
            [GateOutput::UtteranceWav { .. }]
        ));
        start_speech(&mut gate);
        assert!(
            matches!(
                gate.process_pcm16(&pcm_chunk(0, 19 * 512), false)
                    .as_slice(),
                [GateOutput::UtteranceWav { .. }]
            ),
            "next pause uses Smart-Turn 600ms again"
        );
        let mut no_turn = NeuralGate::new(
            GateConfig {
                pause_preset: PausePreset::Fast,
                ..Default::default()
            },
            Some(Box::new(MockVad(1.0))),
            None,
        );
        start_speech(&mut no_turn);
        assert!(
            no_turn
                .process_pcm16(&pcm_chunk(0, 21 * 512), false)
                .is_empty()
        );
        assert!(matches!(
            no_turn.process_pcm16(&pcm_chunk(0, 512), false).as_slice(),
            [GateOutput::UtteranceWav { .. }]
        ));
    }

    #[test]
    fn streaming_hook_skips_settle_silence_and_handles_chunk_transitions() {
        let mut gate = NeuralGate::new(
            GateConfig {
                pause_preset: PausePreset::Fast,
                ..Default::default()
            },
            Some(Box::new(MockVad(1.0))),
            Some(Box::new(MockTurn(true))),
        );
        let mut events = Vec::new();
        assert!(
            gate.step_chunk_with_streaming(&pcm_chunk(6000, 13 * 512), true, |ev| rec(
                &mut events,
                ev
            ))
            .is_empty()
        );
        assert!(
            events.is_empty(),
            "SETTLE_MS frames must not reach streaming"
        );
        gate.reset();
        let mut mixed = pcm_chunk(0, 2 * 512);
        mixed.extend(pcm_chunk(6000, 6 * 512));
        let evs = gate.step_chunk_with_streaming(&mixed, false, |ev| rec(&mut events, ev));
        assert!(matches!(evs.as_slice(), [GateOutput::SpeechStart { .. }]));
        assert_eq!(
            events,
            vec![("reset", 0), ("pcm", 6 * 512), ("pcm", 512), ("pcm", 512)]
        );
        events.clear();
        let end = gate
            .step_chunk_with_streaming(&pcm_chunk(0, 9 * 512), false, |ev| rec(&mut events, ev));
        assert!(
            matches!(end.as_slice(), [GateOutput::UtteranceWav { .. }])
                && events.last() == Some(&("reset", 0))
        );
    }
}

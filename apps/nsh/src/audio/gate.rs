//! End-of-turn neural gating (`Silero VAD v6.2` + `Smart-Turn v3.2`), energy fallback, and `NativeTrial`.

use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
};

#[path = "gate_mobile.rs"]
pub mod mobile;

pub const GATE_SAMPLE_RATE: u32 = 16_000;
pub const VAD_FRAME_SAMPLES: usize = 512; // 32 ms at 16 kHz
pub const SETTLE_MS: u32 = 400;
pub const PRE_ROLL_MS: u32 = 300;
const IDLE_ONSET_MS: u32 = 120;
const SPEAKING_ONSET_MS: u32 = 200;
const SMART_TURN_PROBE_MS: u32 = 200;
const MAX_UTTERANCE_SAMPLES: usize = 16_000 * 30;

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
}
impl Default for GateConfig {
    fn default() -> Self {
        Self {
            pause_preset: PausePreset::Balanced,
            vad_threshold_idle: 0.50,
            vad_threshold_speaking: 0.72,
            settle_ms: SETTLE_MS,
            pre_roll_ms: PRE_ROLL_MS,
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
            g.pending = (!g.stopped).then(|| (self.probe_id, samples_16k.to_vec()));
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
    pre_roll_i16: VecDeque<i16>,
    onset_i16: Vec<i16>,
    utterance_i16: Vec<i16>,
    utterance_f32: Vec<f32>,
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
            pre_roll_i16: VecDeque::new(),
            onset_i16: Vec::new(),
            utterance_i16: Vec::new(),
            utterance_f32: Vec::new(),
            in_speech: false,
            silence_samples: 0,
            smart_turn_submitted: false,
            smart_turn_complete: None,
            prev_ai_speaking: false,
            settle_remaining_samples: 0,
        }
    }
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
        self.pre_roll_i16.clear();
        self.onset_i16.clear();
        self.utterance_i16.clear();
        self.utterance_f32.clear();
        self.in_speech = false;
        self.silence_samples = 0;
        self.settle_remaining_samples = 0;
        self.reset_pause_probe();
        self.energy.reset();
        if let Some(vad) = &mut self.vad {
            vad.reset();
        }
    }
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
        }
        self.prev_ai_speaking = ai_speaking;
        for pair in bytes.as_chunks::<2>().0 {
            self.pending_i16.push(i16::from_le_bytes(*pair));
        }
        let mut outputs = Vec::new();
        let (mut frame_f32, mut frame_i16, mut offset) =
            ([0.0f32; VAD_FRAME_SAMPLES], [0i16; VAD_FRAME_SAMPLES], 0);
        while self.pending_i16.len() - offset >= VAD_FRAME_SAMPLES {
            frame_i16.copy_from_slice(&self.pending_i16[offset..offset + VAD_FRAME_SAMPLES]);
            for (dst, &s) in frame_f32.iter_mut().zip(frame_i16.iter()) {
                *dst = s as f32 / 32768.0;
            }
            offset += VAD_FRAME_SAMPLES;
            self.step_frame(
                &frame_f32,
                &frame_i16,
                ai_speaking,
                &mut outputs,
                &mut on_stream,
            );
        }
        if offset > 0 {
            self.pending_i16.drain(..offset);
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
        let rms = frame_rms(frame_f32);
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
            if active {
                self.onset_i16.extend_from_slice(frame_i16);
                let required = (if ai_speaking {
                    SPEAKING_ONSET_MS
                } else {
                    IDLE_ONSET_MS
                }) as usize
                    * 16;
                if self.onset_i16.len() >= required {
                    let duration_ms = (self.onset_i16.len() as u32) / 16;
                    let onset_rms = (self
                        .onset_i16
                        .iter()
                        .map(|&s| {
                            let f = s as f32 / 32768.0;
                            f * f
                        })
                        .sum::<f32>()
                        / self.onset_i16.len().max(1) as f32)
                        .sqrt() as f64;
                    self.utterance_i16.extend(self.pre_roll_i16.drain(..));
                    self.utterance_i16.append(&mut self.onset_i16);
                    self.utterance_f32
                        .extend(self.utterance_i16.iter().map(|&s| s as f32 / 32768.0));
                    self.in_speech = true;
                    self.silence_samples = 0;
                    self.smart_turn_submitted = false;
                    self.smart_turn_complete = None;
                    self.turn_probe_failed = false;
                    on_stream(GateStreamEvent::Reset);
                    on_stream(GateStreamEvent::Pcm16(&self.utterance_i16));
                    outputs.push(GateOutput::SpeechStart {
                        duration_ms,
                        rms: onset_rms,
                    });
                }
            } else {
                self.flush_onset_to_preroll();
                self.push_preroll(frame_i16);
            }
            return;
        }
        self.utterance_f32.extend_from_slice(frame_f32);
        self.utterance_i16.extend_from_slice(frame_i16);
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
        let should_commit = self.utterance_i16.len() >= MAX_UTTERANCE_SAMPLES
            || self.silence_samples >= cap_samples
            || (self.smart_turn_complete == Some(true) && self.silence_samples >= pause_samples)
            || (use_hangover && self.silence_samples >= hangover_samples);
        if should_commit {
            let total_rms = frame_rms(&self.utterance_f32).max(rms) as f64;
            let duration_ms = (self.utterance_i16.len() as u32) / 16;
            let wav = encode_wav_16k(&self.utterance_i16);
            self.utterance_i16.clear();
            self.utterance_f32.clear();
            self.in_speech = false;
            self.silence_samples = 0;
            self.reset_pause_probe();
            on_stream(GateStreamEvent::Reset);
            outputs.push(GateOutput::UtteranceWav {
                wav,
                duration_ms,
                rms: total_rms,
            });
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

    fn flush_onset_to_preroll(&mut self) {
        if self.onset_i16.is_empty() {
            return;
        }
        let max_len = (self.config.pre_roll_ms as usize) * 16;
        for i in self.onset_i16.drain(..) {
            self.pre_roll_i16.push_back(i);
            while self.pre_roll_i16.len() > max_len {
                self.pre_roll_i16.pop_front();
            }
        }
    }

    fn push_preroll(&mut self, frame_i16: &[i16]) {
        let max_len = (self.config.pre_roll_ms as usize) * 16;
        if max_len == 0 {
            return;
        }
        self.pre_roll_i16.extend(frame_i16);
        while self.pre_roll_i16.len() > max_len {
            self.pre_roll_i16.pop_front();
        }
    }
}

fn frame_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|&s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

pub fn encode_wav_16k(samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    for b in [
        &b"RIFF"[..],
        &(36 + data_bytes).to_le_bytes(),
        b"WAVEfmt ",
        &16u32.to_le_bytes(),
        &1u16.to_le_bytes(),
        &1u16.to_le_bytes(),
        &GATE_SAMPLE_RATE.to_le_bytes(),
        &(GATE_SAMPLE_RATE * 2).to_le_bytes(),
        &2u16.to_le_bytes(),
        &16u16.to_le_bytes(),
        b"data",
        &data_bytes.to_le_bytes(),
    ] {
        out.extend_from_slice(b);
    }
    for &s in samples {
        out.extend_from_slice(&s.to_le_bytes());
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

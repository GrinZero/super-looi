//! End-of-turn neural gating (`Silero VAD v6.2` + `Smart-Turn v3.2`), energy fallback, and `NativeTrial`.

#[cfg(any(target_os = "ios", target_os = "android"))]
use super::mel::WhisperMel;
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
};

pub const GATE_SAMPLE_RATE: u32 = 16_000;
pub const VAD_FRAME_SAMPLES: usize = 512; // 32 ms at 16 kHz
pub const SETTLE_MS: u32 = 400;
pub const PRE_ROLL_MS: u32 = 300;
const IDLE_ONSET_MS: u32 = 120;
const SPEAKING_ONSET_MS: u32 = 200;
const SMART_TURN_PROBE_MS: u32 = 200;
const MAX_UTTERANCE_SAMPLES: usize = 16_000 * 30;
#[cfg(any(target_os = "ios", target_os = "android"))]
const SILERO_CTX: usize = 64;
#[cfg(any(target_os = "ios", target_os = "android"))]
const SILERO_STATE: usize = 256;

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
        match self { Self::Fast => 200, Self::Balanced => 600, Self::Patient => 1200 }
    }
    pub fn cap_ms(self) -> u32 {
        match self { Self::Fast => 3000, Self::Balanced => 3500, Self::Patient => 5000 }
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
        Self { pause_preset: PausePreset::Balanced, vad_threshold_idle: 0.50, vad_threshold_speaking: 0.72, settle_ms: SETTLE_MS, pre_roll_ms: PRE_ROLL_MS }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum GateOutput {
    SpeechStart { duration_ms: u32, rms: f64 },
    UtteranceWav { wav: Vec<u8>, duration_ms: u32, rms: f64 },
    Degraded { stage: String, reason: String },
}

pub trait VadBackend: Send {
    fn speech_prob(&mut self, frame_512: &[f32]) -> Result<f32, String>;
    fn reset(&mut self);
}

pub trait TurnBackend: Send {
    fn is_complete(&mut self, samples_16k: &[f32]) -> Result<bool, String>;
}

/// Adaptive noise floor + hysteresis energy gate used as zero-dependency fallback.
pub struct EnergyGate {
    noise_floor: f32,
    active: bool,
}

impl Default for EnergyGate {
    fn default() -> Self { Self { noise_floor: 0.005, active: false } }
}

impl EnergyGate {
    pub fn reset(&mut self) { self.active = false; }
    pub fn noise_floor(&self) -> f32 { self.noise_floor }
    pub fn is_speech(&mut self, frame: &[f32], speaking_boost: bool) -> (bool, f32) {
        let rms = frame_rms(frame);
        let enter = (self.noise_floor * if speaking_boost { 4.5 } else { 3.0 })
            .max(if speaking_boost { 0.025 } else { 0.012 });
        if self.active {
            if rms < enter * 0.6 { self.active = false; }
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
        Self { marker_path: dir.map(|d| d.join("gate_native_trial.lock")) }
    }
    pub fn run<T>(&self, init_and_probe: impl FnOnce() -> Result<T, (String, String)>) -> Result<T, (String, String)> {
        if let Some(path) = &self.marker_path {
            if let Ok(prior) = fs::read_to_string(path) {
                let stage = if prior.trim() == "gate.infer" { "gate.infer" } else { "gate.init" };
                return Err((stage.into(), "Previous native gate trial crashed; circuit-breaker fell back to EnergyGate".into()));
            }
            if let Some(parent) = path.parent() { let _ = fs::create_dir_all(parent); }
            let _ = fs::write(path, "gate.init");
        }
        let result = init_and_probe();
        if let Some(path) = &self.marker_path { let _ = fs::remove_file(path); }
        result
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub fn mark_infer(&self) {
        if let Some(path) = &self.marker_path { let _ = fs::write(path, "gate.infer"); }
    }
}

pub struct NeuralGate {
    config: GateConfig,
    vad: Option<Box<dyn VadBackend>>,
    turn: Option<Box<dyn TurnBackend>>,
    energy: EnergyGate,
    degraded: bool,
    pending_f32: Vec<f32>,
    pending_i16: Vec<i16>,
    pre_roll_i16: VecDeque<i16>,
    pre_roll_f32: VecDeque<f32>,
    onset_i16: Vec<i16>,
    onset_f32: Vec<f32>,
    utterance_i16: Vec<i16>,
    utterance_f32: Vec<f32>,
    in_speech: bool,
    silence_samples: usize,
    smart_turn_checked: bool,
    smart_turn_complete: Option<bool>,
    prev_ai_speaking: bool,
    settle_remaining_samples: usize,
}

impl NeuralGate {
    pub fn new(config: GateConfig, vad: Option<Box<dyn VadBackend>>, turn: Option<Box<dyn TurnBackend>>) -> Self {
        Self {
            degraded: vad.is_none(),
            config,
            vad,
            turn,
            energy: EnergyGate::default(),
            pending_f32: Vec::with_capacity(VAD_FRAME_SAMPLES * 2),
            pending_i16: Vec::with_capacity(VAD_FRAME_SAMPLES * 2),
            pre_roll_i16: VecDeque::new(),
            pre_roll_f32: VecDeque::new(),
            onset_i16: Vec::new(),
            onset_f32: Vec::new(),
            utterance_i16: Vec::new(),
            utterance_f32: Vec::new(),
            in_speech: false,
            silence_samples: 0,
            smart_turn_checked: false,
            smart_turn_complete: None,
            prev_ai_speaking: false,
            settle_remaining_samples: 0,
        }
    }
    pub fn is_degraded(&self) -> bool { self.degraded }
    pub fn update_config(&mut self, config: GateConfig) { self.config = config; }
    pub fn reset(&mut self) {
        self.pending_f32.clear();
        self.pending_i16.clear();
        self.pre_roll_i16.clear();
        self.pre_roll_f32.clear();
        self.onset_i16.clear();
        self.onset_f32.clear();
        self.utterance_i16.clear();
        self.utterance_f32.clear();
        self.in_speech = false;
        self.silence_samples = 0;
        self.smart_turn_checked = false;
        self.smart_turn_complete = None;
        self.settle_remaining_samples = 0;
        self.energy.reset();
        if let Some(vad) = &mut self.vad { vad.reset(); }
    }

    pub fn process_pcm16(&mut self, bytes: &[u8], ai_speaking: bool) -> Vec<GateOutput> {
        if ai_speaking && !self.prev_ai_speaking {
            self.settle_remaining_samples = (self.config.settle_ms as usize) * 16;
        }
        self.prev_ai_speaking = ai_speaking;
        for pair in bytes.chunks_exact(2) {
            let s = i16::from_le_bytes([pair[0], pair[1]]);
            self.pending_i16.push(s);
            self.pending_f32.push(s as f32 / 32768.0);
        }
        let mut outputs = Vec::new();
        while self.pending_f32.len() >= VAD_FRAME_SAMPLES {
            let frame_f32: Vec<f32> = self.pending_f32.drain(..VAD_FRAME_SAMPLES).collect();
            let frame_i16: Vec<i16> = self.pending_i16.drain(..VAD_FRAME_SAMPLES).collect();
            self.step_frame(&frame_f32, &frame_i16, ai_speaking, &mut outputs);
        }
        outputs
    }

    fn step_frame(&mut self, frame_f32: &[f32], frame_i16: &[i16], ai_speaking: bool, outputs: &mut Vec<GateOutput>) {
        let rms = frame_rms(frame_f32);
        let active = self.eval_vad_frame(frame_f32, ai_speaking, outputs);
        if !self.in_speech {
            if self.settle_remaining_samples > 0 {
                self.settle_remaining_samples = self.settle_remaining_samples.saturating_sub(VAD_FRAME_SAMPLES);
                self.flush_onset_to_preroll();
                self.push_preroll(frame_f32, frame_i16);
                return;
            }
            if active {
                self.onset_f32.extend_from_slice(frame_f32);
                self.onset_i16.extend_from_slice(frame_i16);
                let required = (if ai_speaking { SPEAKING_ONSET_MS } else { IDLE_ONSET_MS }) as usize * 16;
                if self.onset_i16.len() >= required {
                    let onset_rms = frame_rms(&self.onset_f32) as f64;
                    let duration_ms = (self.onset_i16.len() as u32) / 16;
                    self.utterance_i16.extend(self.pre_roll_i16.drain(..));
                    self.utterance_f32.extend(self.pre_roll_f32.drain(..));
                    self.utterance_i16.extend(self.onset_i16.drain(..));
                    self.utterance_f32.extend(self.onset_f32.drain(..));
                    self.in_speech = true;
                    self.silence_samples = 0;
                    self.smart_turn_checked = false;
                    self.smart_turn_complete = None;
                    outputs.push(GateOutput::SpeechStart { duration_ms, rms: onset_rms });
                }
            } else {
                self.flush_onset_to_preroll();
                self.push_preroll(frame_f32, frame_i16);
            }
            return;
        }
        self.utterance_f32.extend_from_slice(frame_f32);
        self.utterance_i16.extend_from_slice(frame_i16);
        if active {
            self.silence_samples = 0;
            self.smart_turn_checked = false;
            self.smart_turn_complete = None;
        } else {
            self.silence_samples += VAD_FRAME_SAMPLES;
        }
        if !self.degraded && !self.smart_turn_checked && self.silence_samples >= (SMART_TURN_PROBE_MS as usize) * 16 {
            self.smart_turn_checked = true;
            if let Some(turn) = &mut self.turn {
                match turn.is_complete(&self.utterance_f32) {
                    Ok(complete) => self.smart_turn_complete = Some(complete),
                    Err(err) => {
                        self.degraded = true;
                        self.vad = None;
                        self.turn = None;
                        outputs.push(GateOutput::Degraded { stage: "gate.infer".into(), reason: err });
                    }
                }
            }
        }
        let pause_samples = (self.config.pause_preset.pause_ms() as usize) * 16;
        let cap_samples = (self.config.pause_preset.cap_ms() as usize) * 16;
        let should_commit = self.utterance_i16.len() >= MAX_UTTERANCE_SAMPLES
            || self.silence_samples >= cap_samples
            || ((self.degraded || self.smart_turn_complete == Some(true)) && self.silence_samples >= pause_samples);
        if should_commit {
            let total_rms = frame_rms(&self.utterance_f32).max(rms) as f64;
            let duration_ms = (self.utterance_i16.len() as u32) / 16;
            let wav = encode_wav_16k(&self.utterance_i16);
            self.utterance_i16.clear();
            self.utterance_f32.clear();
            self.in_speech = false;
            self.silence_samples = 0;
            self.smart_turn_checked = false;
            self.smart_turn_complete = None;
            outputs.push(GateOutput::UtteranceWav { wav, duration_ms, rms: total_rms });
        }
    }

    fn eval_vad_frame(&mut self, frame_f32: &[f32], ai_speaking: bool, outputs: &mut Vec<GateOutput>) -> bool {
        if !self.degraded {
            if let Some(vad) = &mut self.vad {
                match vad.speech_prob(frame_f32) {
                    Ok(prob) => {
                        let base = if ai_speaking { self.config.vad_threshold_speaking } else { self.config.vad_threshold_idle };
                        return prob >= if self.in_speech { base * 0.7 } else { base };
                    }
                    Err(err) => {
                        self.degraded = true;
                        self.vad = None;
                        self.turn = None;
                        outputs.push(GateOutput::Degraded { stage: "gate.infer".into(), reason: err });
                    }
                }
            }
        }
        self.energy.is_speech(frame_f32, ai_speaking).0
    }

    fn flush_onset_to_preroll(&mut self) {
        if self.onset_i16.is_empty() { return; }
        let max_len = (self.config.pre_roll_ms as usize) * 16;
        for (f, i) in self.onset_f32.drain(..).zip(self.onset_i16.drain(..)) {
            self.pre_roll_f32.push_back(f);
            self.pre_roll_i16.push_back(i);
            while self.pre_roll_i16.len() > max_len {
                self.pre_roll_i16.pop_front();
                self.pre_roll_f32.pop_front();
            }
        }
    }

    fn push_preroll(&mut self, frame_f32: &[f32], frame_i16: &[i16]) {
        let max_len = (self.config.pre_roll_ms as usize) * 16;
        if max_len == 0 { return; }
        self.pre_roll_f32.extend(frame_f32);
        self.pre_roll_i16.extend(frame_i16);
        while self.pre_roll_i16.len() > max_len {
            self.pre_roll_i16.pop_front();
            self.pre_roll_f32.pop_front();
        }
    }
}

fn frame_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() { return 0.0; }
    (samples.iter().map(|&s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

pub fn encode_wav_16k(samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&GATE_SAMPLE_RATE.to_le_bytes());
    out.extend_from_slice(&(GATE_SAMPLE_RATE * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples { out.extend_from_slice(&s.to_le_bytes()); }
    out
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub mod mobile {
    use super::*;
    use crate::audio::mel::ort_mobile::{api_fn, check, ort, run_smart_turn, session_from_bytes, tensor};
    use std::{ffi::{c_char, c_void}, ptr};

    pub struct SileroVad { session: *mut c_void, context: [f32; SILERO_CTX], state: [f32; SILERO_STATE] }
    unsafe impl Send for SileroVad {}
    impl Drop for SileroVad {
        fn drop(&mut self) { if let Ok(c) = ort() { unsafe { let f: unsafe extern "C" fn(*mut c_void) = api_fn(c.api, 95); f(self.session); } } }
    }
    impl VadBackend for SileroVad {
        fn reset(&mut self) { self.context.fill(0.0); self.state.fill(0.0); }
        fn speech_prob(&mut self, frame_512: &[f32]) -> Result<f32, String> {
            let ctx = ort()?;
            let mut buf = [0.0f32; SILERO_CTX + VAD_FRAME_SAMPLES];
            buf[..SILERO_CTX].copy_from_slice(&self.context);
            buf[SILERO_CTX..].copy_from_slice(frame_512);
            self.context.copy_from_slice(&frame_512[VAD_FRAME_SAMPLES - SILERO_CTX..]);
            let mut sr = [16_000i64];
            unsafe {
                let rel: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 96);
                let ins = [tensor(ctx, &mut buf, &[1, 576], 1)?, tensor(ctx, &mut self.state, &[2, 1, 128], 1)?, tensor(ctx, &mut sr, &[], 7)?];
                let (in_n, out_n) = ([c"input".as_ptr(), c"state".as_ptr(), c"sr".as_ptr()], [c"output".as_ptr(), c"stateN".as_ptr()]);
                let mut outs = [ptr::null_mut::<c_void>(); 2];
                let run: unsafe extern "C" fn(*mut c_void, *const c_void, *const *const c_char, *const *mut c_void, usize, *const *const c_char, usize, *mut *mut c_void) -> *mut c_void = api_fn(ctx.api, 9);
                let res = check(ctx.api, run(self.session, ptr::null(), in_n.as_ptr(), ins.as_ptr(), 3, out_n.as_ptr(), 2, outs.as_mut_ptr()));
                for t in ins { rel(t); }
                if let Err(e) = res { for o in outs { if !o.is_null() { rel(o); } } return Err(e); }
                let gd: unsafe extern "C" fn(*mut c_void, *mut *mut c_void) -> *mut c_void = api_fn(ctx.api, 51);
                let (mut p0, mut p1) = (ptr::null_mut(), ptr::null_mut());
                let (r0, r1) = (check(ctx.api, gd(outs[0], &mut p0)), check(ctx.api, gd(outs[1], &mut p1)));
                let prob = if r0.is_ok() && !p0.is_null() { *(p0 as *const f32) } else { 0.0 };
                if r1.is_ok() && !p1.is_null() { self.state.copy_from_slice(std::slice::from_raw_parts(p1 as *const f32, SILERO_STATE)); }
                for o in outs { if !o.is_null() { rel(o); } }
                r0?; r1?; Ok(prob)
            }
        }
    }
    pub struct OrtSmartTurn { session: *mut c_void, mel: WhisperMel }
    unsafe impl Send for OrtSmartTurn {}
    impl Drop for OrtSmartTurn {
        fn drop(&mut self) { if let Ok(c) = ort() { unsafe { let f: unsafe extern "C" fn(*mut c_void) = api_fn(c.api, 95); f(self.session); } } }
    }
    impl TurnBackend for OrtSmartTurn {
        fn is_complete(&mut self, samples_16k: &[f32]) -> Result<bool, String> { run_smart_turn(self.session, &self.mel, samples_16k) }
    }
    pub fn build_gate(config: GateConfig, trial_dir: Option<&Path>) -> (NeuralGate, Option<(String, String)>) {
        let trial = NativeTrial::new(trial_dir);
        let res = trial.run(|| {
            let mut vad = SileroVad { session: session_from_bytes(include_bytes!(env!("LOOI_SILERO_VAD_PATH"))).map_err(|e| ("gate.init".into(), e))?, context: [0.0; SILERO_CTX], state: [0.0; SILERO_STATE] };
            let mut turn = OrtSmartTurn { session: session_from_bytes(include_bytes!(env!("LOOI_SMART_TURN_PATH"))).map_err(|e| ("gate.init".into(), e))?, mel: WhisperMel::new() };
            trial.mark_infer();
            vad.speech_prob(&[0.0; VAD_FRAME_SAMPLES]).map_err(|e| ("gate.infer".into(), e))?;
            turn.is_complete(&[0.0; 1600]).map_err(|e| ("gate.infer".into(), e))?;
            vad.reset();
            Ok((vad, turn))
        });
        match res {
            Ok((vad, turn)) => (NeuralGate::new(config, Some(Box::new(vad)), Some(Box::new(turn))), None),
            Err((s, r)) => (NeuralGate::new(config, None, None), Some((s, r))),
        }
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod mobile {
    use super::*;
    pub fn build_gate(config: GateConfig, trial_dir: Option<&Path>) -> (NeuralGate, Option<(String, String)>) {
        let trial = NativeTrial::new(trial_dir);
        let res: Result<(Box<dyn VadBackend>, Box<dyn TurnBackend>), (String, String)> =
            trial.run(|| Err(("gate.init".into(), "Neural VAD requires iOS or Android".into())));
        match res {
            Ok((v, t)) => (NeuralGate::new(config, Some(v), Some(t)), None),
            Err((s, r)) => (NeuralGate::new(config, None, None), Some((s, r))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct MockVad(f32);
    impl VadBackend for MockVad {
        fn speech_prob(&mut self, frame: &[f32]) -> Result<f32, String> {
            if self.0 < 0.0 { return Err("ORT mock infer failure".into()); }
            Ok(if frame_rms(frame) > 0.05 { 0.9 } else { 0.05 })
        }
        fn reset(&mut self) {}
    }
    struct MockTurn(bool);
    impl TurnBackend for MockTurn {
        fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> { Ok(self.0) }
    }
    fn pcm_chunk(val: i16, samples: usize) -> Vec<u8> { val.to_le_bytes().repeat(samples) }

    #[test]
    fn energy_gate_adapts_noise_floor_and_hysteresis() {
        let mut gate = EnergyGate::default();
        for _ in 0..80 { assert!(!gate.is_speech(&[0.010; 512], false).0); }
        let adapted = gate.noise_floor();
        assert!(adapted > 0.007, "noise floor should rise from 0.005 toward 0.010, got {adapted}");
        assert!(gate.is_speech(&[0.1; 512], false).0);
        assert!(gate.is_speech(&[adapted * 2.1; 512], false).0, "hysteresis keeps speech active");
    }

    #[test]
    fn pre_roll_300ms_and_settle_400ms_and_smart_turn_presets() {
        let mut gate = NeuralGate::new(GateConfig { pause_preset: PausePreset::Balanced, ..Default::default() }, Some(Box::new(MockVad(1.0))), Some(Box::new(MockTurn(true))));
        assert!(gate.process_pcm16(&pcm_chunk(6000, 12 * 512), true).is_empty(), "SETTLE_MS=400 blocks early triggers");
        gate.reset();
        assert!(gate.process_pcm16(&pcm_chunk(100, 13 * 512), false).is_empty());
        assert!(matches!(gate.process_pcm16(&pcm_chunk(6000, 4 * 512), false).as_slice(), [GateOutput::SpeechStart { duration_ms: 128, .. }]));
        let end_evs = gate.process_pcm16(&pcm_chunk(0, 19 * 512), false);
        let Some(GateOutput::UtteranceWav { wav, duration_ms, .. }) = end_evs.into_iter().next() else { panic!("expected UtteranceWav"); };
        assert_eq!(&wav[0..4], b"RIFF");
        assert!(duration_ms >= 1028, "expected >= 1028ms with 300ms pre-roll, got {duration_ms}");
        assert_eq!(wav.len(), 44 + (duration_ms as usize) * 32);
    }

    #[test]
    fn native_trial_fallback_and_gate_degraded() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("gate_native_trial.lock"), "gate.infer").unwrap();
        let (gate, degraded) = mobile::build_gate(GateConfig::default(), Some(dir.path()));
        assert!(gate.is_degraded());
        assert_eq!(degraded.unwrap().0, "gate.infer");
        let mut live = NeuralGate::new(GateConfig::default(), Some(Box::new(MockVad(-1.0))), Some(Box::new(MockTurn(true))));
        let out = live.process_pcm16(&pcm_chunk(0, 512), false);
        assert!(live.is_degraded());
        assert!(matches!(out.as_slice(), [GateOutput::Degraded { stage, .. }] if stage == "gate.infer"));
    }
}

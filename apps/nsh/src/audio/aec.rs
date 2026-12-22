use super::echo_gate::EchoRefTracker;
use std::sync::{Arc, Mutex};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum AecMode {
    #[default]
    Auto,
    Software,
    System,
    Off,
}

impl AecMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "software" => Ok(Self::Software),
            "system" => Ok(Self::System),
            "off" => Ok(Self::Off),
            _ => Err(format!(
                "audio.aec:ERR_INVALID_MODE:{value} (expected auto, software, system or off)"
            )),
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Software => "software",
            Self::System => "system",
            Self::Off => "off",
        }
    }
}

#[derive(Clone, Default)]
pub struct AecTelemetry {
    pub mode: String,
    pub backend: String,
    pub active: bool,
    pub system_available: bool,
    pub system_enabled: bool,
    pub bypassed: bool,
    pub delay_ms: i32,
    pub erle_db: f64,
    pub detail: String,
}
impl AecTelemetry {
    pub fn idle(mode: AecMode) -> Self {
        Self {
            mode: mode.as_str().into(),
            backend: "none".into(),
            delay_ms: -1,
            ..Self::default()
        }
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub fn software(&mut self) {
        self.backend = "sonora_aec3".into();
        self.active = true;
    }
}

// Causal polyphase windowed sinc. Integer phase persists across callback boundaries.
// 128 phases bound the table even when the input and output clocks are coprime.
const TAPS: usize = 63;
const PHASES: usize = 128;
const RATE: u32 = 16000;
pub(super) struct AntiAliasedResampler {
    rate: u32,
    phase: u32,
    history: [f32; TAPS],
    cursor: usize,
    filters: Vec<[f32; TAPS]>,
}
impl AntiAliasedResampler {
    pub(super) fn new(rate: u32) -> Self {
        let cutoff = 0.46 * (RATE as f64 / rate as f64).min(1.);
        let phases = if rate == RATE { 0 } else { PHASES };
        let filters = (0..phases)
            .map(|p| {
                let mut taps = std::array::from_fn(|i| {
                    let x = i as f64 - 31.0 - p as f64 / PHASES as f64;
                    let a = std::f64::consts::PI * x;
                    let sinc = if a.abs() < 1e-10 {
                        2. * cutoff
                    } else {
                        (2. * cutoff * a).sin() / a
                    };
                    let w = std::f64::consts::TAU * i as f64 / (TAPS - 1) as f64;
                    (sinc * (0.42 - 0.5 * w.cos() + 0.08 * (2. * w).cos())) as f32
                });
                let sum = taps.iter().sum::<f32>();
                for t in &mut taps {
                    *t /= sum;
                }
                taps
            })
            .collect();
        Self {
            rate,
            phase: 0,
            history: [0.; TAPS],
            cursor: 0,
            filters,
        }
    }
    fn reset(&mut self) {
        self.history.fill(0.);
        self.phase = 0;
        self.cursor = 0;
    }

    pub(super) fn push(&mut self, sample: f32) -> impl Iterator<Item = f32> + '_ {
        let cursor = self.cursor;
        self.history[cursor] = sample;
        self.cursor = (cursor + 1) % TAPS;
        let accumulated = self.phase as u64 + RATE as u64;
        let rate = u64::from(self.rate);
        let count = accumulated.checked_div(rate).unwrap_or(0);
        self.phase = (accumulated - count * rate) as u32;
        (1..=count).map(move |n| {
            if self.rate == RATE {
                return sample;
            }
            let phase = (accumulated - n * rate) as usize * PHASES / RATE as usize;
            self.filters[phase]
                .iter()
                .enumerate()
                .map(|(i, t)| t * self.history[(cursor + TAPS - i) % TAPS])
                .sum()
        })
    }
}

const FRAME: usize = 160;
type Frame = [f32; FRAME];
struct Dsp {
    apm: sonora::AudioProcessing,
    resampler: Option<AntiAliasedResampler>,
    latest_delay: Option<i32>,
    partial: Frame,
    used: usize,
    capture: Vec<i16>,
    delay: i32,
    erle: f64,
    echo_ref: Option<Arc<EchoRefTracker>>,
}
impl Dsp {
    fn reset_render(&mut self) {
        if let Some(resampler) = &mut self.resampler {
            resampler.reset();
        }
        self.used = 0;
        self.latest_delay = None;
        if let Some(ref_tracker) = &self.echo_ref {
            ref_tracker.clear_render_history();
        }
    }
    fn new() -> Self {
        let config = sonora::Config {
            echo_canceller: Some(Default::default()),
            high_pass_filter: Some(Default::default()),
            ..Default::default()
        };
        Self {
            apm: sonora::AudioProcessing::builder().config(config).build(),
            resampler: None,
            latest_delay: None,
            partial: [0.; FRAME],
            used: 0,
            capture: Vec::with_capacity(FRAME),
            delay: -1,
            erle: 0.,
            echo_ref: None,
        }
    }
}
pub struct AecEngine(Mutex<Dsp>);
impl AecEngine {
    #[cfg(test)]
    pub fn new() -> Self {
        Self(Mutex::new(Dsp::new()))
    }
    pub fn with_echo_ref(echo_ref: Arc<EchoRefTracker>) -> Self {
        let mut dsp = Dsp::new();
        dsp.echo_ref = Some(echo_ref);
        Self(Mutex::new(dsp))
    }
    #[cfg(any(target_os = "ios", test))]
    pub fn set_delay_ms(&self, delay_ms: i32) {
        let clamped = delay_ms.clamp(0, 500);
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.latest_delay = Some(clamped);
        if let Some(ref_tracker) = &state.echo_ref {
            ref_tracker.record_measured_delay_ms(clamped);
        }
    }
    pub fn metrics(&self) -> (i32, f64) {
        let s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        (s.delay, s.erle)
    }
    pub fn reset_render(&self) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .reset_render();
    }
    #[cfg(any(target_os = "android", test))]
    pub fn push_render_24k_i16(&self, samples: &[i16], delay: Option<i32>) -> Result<(), String> {
        self.push(samples.iter().map(|&x| x as f32 / 32768.), 24000, delay)
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub fn push_render_f32(
        &self,
        samples: &[f32],
        rate: u32,
        delay: Option<i32>,
    ) -> Result<(), String> {
        self.push(samples.iter().copied(), rate, delay)
    }
    fn push(
        &self,
        samples: impl Iterator<Item = f32>,
        rate: u32,
        delay: Option<i32>,
    ) -> Result<(), String> {
        if rate == 0 {
            return Ok(());
        }
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.resampler.as_ref().is_some_and(|r| r.rate != rate) {
            state.used = 0;
            state.resampler = None;
        }
        if let Some(ms) = delay {
            let clamped = ms.clamp(0, 500);
            state.latest_delay = Some(clamped);
            if let Some(ref_tracker) = &state.echo_ref {
                ref_tracker.record_measured_delay_ms(clamped);
            }
        }
        let Dsp {
            resampler,
            partial,
            used,
            apm,
            echo_ref,
            ..
        } = &mut *state;
        let converter = resampler.get_or_insert_with(|| AntiAliasedResampler::new(rate));
        let mut scratch = [0.; FRAME];
        for sample in samples {
            for y in converter.push(sample) {
                partial[*used] = y;
                *used += 1;
                if *used == FRAME {
                    *used = 0;
                    if let Some(ref_tracker) = echo_ref.as_ref() {
                        let sum_sq: f32 = partial.iter().map(|&v| v * v).sum();
                        ref_tracker.record_render_10ms_rms((sum_sq / FRAME as f32).sqrt());
                    }
                    apm.process_render_f32(&[partial], &mut [&mut scratch])
                        .map_err(|e| format!("audio.aec.render:{e:?}"))?;
                }
            }
        }
        Ok(())
    }
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    pub fn process_capture_16k_i16(
        &self,
        samples: &[i16],
        out: &mut Vec<i16>,
    ) -> Result<(), String> {
        self.process_capture_16k_i16_with_delay(samples, out, |_| None)
    }

    #[cfg(any(target_os = "ios", target_os = "android", test))]
    pub fn process_capture_16k_i16_with_delay(
        &self,
        samples: &[i16],
        out: &mut Vec<i16>,
        mut subframe_delay_ms: impl FnMut(usize) -> Option<i32>,
    ) -> Result<(), String> {
        out.clear();
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut subframe_idx = 0usize;
        for &x in samples {
            state.capture.push(x);
            if state.capture.len() != FRAME {
                continue;
            }
            let mic: Frame = std::array::from_fn(|i| state.capture[i] as f32 / 32768.);
            state.capture.clear();
            let mut result = [0.; FRAME];
            if let Some(ms) = subframe_delay_ms(subframe_idx) {
                let clamped = ms.clamp(0, 500);
                state.latest_delay = Some(clamped);
                if let Some(ref_tracker) = &state.echo_ref {
                    ref_tracker.record_measured_delay_ms(clamped);
                }
            }
            subframe_idx += 1;
            if let Some(ms) = state.latest_delay {
                state
                    .apm
                    .set_stream_delay_ms(ms.clamp(0, 500))
                    .map_err(|e| format!("audio.aec.delay:{e:?}"))?;
            }
            state
                .apm
                .process_capture_f32(&[&mic], &mut [&mut result])
                .map_err(|e| format!("audio.aec.capture:{e:?}"))?;
            out.extend(result.map(|s| {
                if s.is_finite() {
                    (s * 32768.).round().clamp(-32768., 32767.) as i16
                } else {
                    0
                }
            }));
            let (delay, raw_erle) = {
                let stats = state.apm.statistics();
                (
                    stats.delay_ms.unwrap_or(-1),
                    stats.echo_return_loss_enhancement.unwrap_or(0.),
                )
            };
            state.delay = delay;
            state.erle = if raw_erle.is_finite() { raw_erle } else { 0. };
            if let Some(ref_tracker) = &state.echo_ref {
                ref_tracker.record_aec_metrics(state.delay, state.erle);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "aec_tests.rs"]
mod tests;

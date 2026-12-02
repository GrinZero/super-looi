use std::{collections::VecDeque, sync::Mutex};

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
struct Resampler {
    rate: u32,
    phase: u32,
    history: [f32; TAPS],
    cursor: usize,
    filters: Vec<[f32; TAPS]>,
}
impl Resampler {
    fn new(rate: u32) -> Self {
        let cutoff = 0.46 * (RATE as f64 / rate as f64).min(1.);
        let filters = (0..PHASES)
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
    fn push(&mut self, sample: f32, mut emit: impl FnMut(f32)) {
        if self.rate == RATE {
            emit(sample);
            return;
        }
        self.history[self.cursor] = sample;
        self.phase += RATE;
        while self.phase >= self.rate {
            self.phase -= self.rate;
            let filter = &self.filters[self.phase as usize * PHASES / RATE as usize];
            let mut sum = 0.;
            for (i, t) in filter.iter().enumerate() {
                sum += t * self.history[(self.cursor + TAPS - i) % TAPS];
            }
            emit(sum);
        }
        self.cursor = (self.cursor + 1) % TAPS;
    }
}

const FRAME: usize = 160;
type Frame = [f32; FRAME];
struct Dsp {
    apm: sonora::AudioProcessing,
    resampler: Option<Resampler>,
    render: VecDeque<(Frame, Option<i32>)>,
    partial: Frame,
    used: usize,
    capture: Vec<i16>,
    delay: i32,
    erle: f64,
}
impl Dsp {
    fn reset_render(&mut self) {
        let mut fresh = Self::new();
        std::mem::swap(&mut fresh.capture, &mut self.capture);
        *self = fresh;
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
            render: VecDeque::with_capacity(50),
            partial: [0.; FRAME],
            used: 0,
            capture: Vec::with_capacity(FRAME),
            delay: -1,
            erle: 0.,
        }
    }
}
pub struct AecEngine(Mutex<Dsp>);
impl AecEngine {
    pub fn new() -> Self {
        Self(Mutex::new(Dsp::new()))
    }
    pub fn metrics(&self) -> (i32, f64) {
        let s = self.0.lock().unwrap();
        (s.delay, s.erle)
    }
    pub fn reset_render(&self) {
        self.0.lock().unwrap().reset_render();
    }
    pub fn push_render_24k_i16(&self, samples: &[i16], delay: Option<i32>) {
        self.push(samples.iter().map(|&x| x as f32 / 32768.), 24000, delay);
    }
    pub fn push_render_f32(&self, samples: &[f32], rate: u32, delay: Option<i32>) {
        self.push(samples.iter().copied(), rate, delay);
    }
    fn push(&self, samples: impl Iterator<Item = f32>, rate: u32, delay: Option<i32>) {
        assert!(rate > 0);
        let mut state = self.0.lock().unwrap();
        if state.resampler.as_ref().is_some_and(|r| r.rate != rate) {
            state.reset_render();
        }
        let Dsp {
            resampler,
            partial,
            used,
            render,
            ..
        } = &mut *state;
        let converter = resampler.get_or_insert_with(|| Resampler::new(rate));
        for x in samples {
            converter.push(x, |y| {
                partial[*used] = y;
                *used += 1;
                if *used == FRAME {
                    if render.len() == 50 {
                        render.pop_front();
                    }
                    render.push_back((*partial, delay));
                    *used = 0;
                }
            });
        }
    }
    pub fn process_capture_16k_i16(
        &self,
        samples: &[i16],
        out: &mut Vec<i16>,
    ) -> Result<(), String> {
        out.clear();
        let mut state = self.0.lock().unwrap();
        for &x in samples {
            state.capture.push(x);
            if state.capture.len() != FRAME {
                continue;
            }
            let mic: Frame = std::array::from_fn(|i| state.capture[i] as f32 / 32768.);
            state.capture.clear();
            let (reference, delay) = state.render.pop_front().unwrap_or(([0.; FRAME], None));
            let mut result = [0.; FRAME];
            state
                .apm
                .process_render_f32(&[&reference], &mut [&mut result])
                .map_err(|e| format!("audio.aec.render:{e:?}"))?;
            if let Some(ms) = delay {
                state
                    .apm
                    .set_stream_delay_ms(ms.clamp(0, 500))
                    .map_err(|e| format!("audio.aec.delay:{e:?}"))?;
            }
            state
                .apm
                .process_capture_f32(&[&mic], &mut [&mut result])
                .map_err(|e| format!("audio.aec.capture:{e:?}"))?;
            out.extend(result.map(|s| (s * 32768.).round() as i16));
            state.delay = state.apm.statistics().delay_ms.unwrap_or(-1);
            state.erle = state
                .apm
                .statistics()
                .echo_return_loss_enhancement
                .unwrap_or(0.);
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "aec_tests.rs"]
mod tests;

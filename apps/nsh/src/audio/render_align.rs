//! Pure-Rust render-to-capture delay aligner with timestamp drift compensation,
//! outlier rejection, EMA smoothing, and strict `[0, 500]` ms clamping for Sonora AEC3.

use std::sync::Mutex;

pub const MIN_AEC_DELAY_MS: i32 = 0;
pub const MAX_AEC_DELAY_MS: i32 = 500;
const OUTLIER_JUMP_MS: f64 = 50.0;
const OUTLIER_CONFIRM_COUNT: u32 = 4;
const EMA_ALPHA: f64 = 0.20;
#[cfg(any(target_os = "ios", test))]
const MAX_TIMESTAMP_OFFSET_MS: f64 = 80.0;

#[derive(Default)]
struct AlignerState {
    #[cfg(any(target_os = "ios", test))]
    last_render_host_ns: Option<u64>,
    #[cfg(any(target_os = "ios", test))]
    last_render_buffer_ms: f64,
    #[cfg(any(target_os = "ios", test))]
    last_session_input_ms: Option<f64>,
    #[cfg(any(target_os = "ios", test))]
    last_session_output_ms: Option<f64>,
    #[cfg(any(target_os = "ios", test))]
    last_render_sample_time: Option<i64>,
    #[cfg(any(target_os = "ios", test))]
    render_gap_count: u64,
    smoothed_delay_ms: Option<f64>,
    pending_jump_count: u32,
    #[cfg(any(target_os = "ios", test))]
    latest_delay_ms: i32,
}

/// Thread-safe timestamp-aware delay estimator shared between render and capture callbacks.
pub struct DelayAligner(Mutex<AlignerState>);

impl Default for DelayAligner {
    fn default() -> Self {
        Self(Mutex::new(AlignerState {
            #[cfg(any(target_os = "ios", test))]
            latest_delay_ms: -1,
            ..AlignerState::default()
        }))
    }
}

impl DelayAligner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a render callback observation (`host_ns` optional monotonic nanoseconds).
    #[cfg(any(target_os = "ios", test))]
    pub fn observe_render(
        &self,
        host_ns: Option<u64>,
        sample_time: Option<i64>,
        frame_count: u32,
        sample_rate: f64,
        session_input_latency_s: Option<f64>,
        session_output_latency_s: Option<f64>,
    ) -> Option<i32> {
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let (Some(prev), Some(curr)) = (s.last_render_sample_time, sample_time) {
            let expected = prev.saturating_add(i64::from(frame_count));
            if (curr - expected).abs() > i64::from(frame_count.max(160)) {
                s.render_gap_count = s.render_gap_count.saturating_add(1);
            }
        }
        if sample_time.is_some() {
            s.last_render_sample_time = sample_time;
        }
        if let Some(ns) = host_ns {
            s.last_render_host_ns = Some(ns);
        }
        if sample_rate.is_finite() && sample_rate > 0.0 {
            s.last_render_buffer_ms =
                (f64::from(frame_count) * 1000.0 / sample_rate).clamp(0.0, 200.0);
        }
        if let Some(v) = session_input_latency_s.filter(|v| v.is_finite() && *v >= 0.0) {
            s.last_session_input_ms = Some((v * 1000.0).min(MAX_AEC_DELAY_MS as f64));
        }
        if let Some(v) = session_output_latency_s.filter(|v| v.is_finite() && *v >= 0.0) {
            s.last_session_output_ms = Some((v * 1000.0).min(MAX_AEC_DELAY_MS as f64));
        }
        if let (Some(in_ms), Some(out_ms)) = (s.last_session_input_ms, s.last_session_output_ms) {
            if s.smoothed_delay_ms.is_none() {
                let raw = (in_ms + out_ms).clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64);
                s.smoothed_delay_ms = Some(raw);
                s.latest_delay_ms = raw.round() as i32;
            }
            return Some(s.latest_delay_ms);
        }
        None
    }

    /// Record a capture callback observation and update the smoothed render->capture delay.
    #[cfg(any(target_os = "ios", test))]
    pub fn observe_capture(
        &self,
        host_ns: Option<u64>,
        session_input_latency_s: Option<f64>,
        session_output_latency_s: Option<f64>,
    ) -> Option<i32> {
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(v) = session_input_latency_s.filter(|v| v.is_finite() && *v >= 0.0) {
            s.last_session_input_ms = Some((v * 1000.0).min(MAX_AEC_DELAY_MS as f64));
        }
        if let Some(v) = session_output_latency_s.filter(|v| v.is_finite() && *v >= 0.0) {
            s.last_session_output_ms = Some((v * 1000.0).min(MAX_AEC_DELAY_MS as f64));
        }
        let base_ms = match (s.last_session_input_ms, s.last_session_output_ms) {
            (Some(in_ms), Some(out_ms)) => in_ms + out_ms,
            _ => return (s.latest_delay_ms >= 0).then_some(s.latest_delay_ms),
        };
        let timestamp_adj_ms = match (host_ns, s.last_render_host_ns) {
            (Some(cap_ns), Some(ren_ns)) => {
                // Positive offset means capture ran after the latest render tap pushed reference audio;
                // subtracting half the render buffer removes periodic callback phase sawtooth.
                let diff_ms = (cap_ns as f64 - ren_ns as f64) / 1_000_000.0;
                if diff_ms.is_finite() && diff_ms.abs() <= MAX_TIMESTAMP_OFFSET_MS {
                    (s.last_render_buffer_ms * 0.5 - diff_ms).clamp(-40.0, 40.0)
                } else {
                    0.0
                }
            }
            _ => 0.0,
        };
        let sample_ms =
            (base_ms + timestamp_adj_ms).clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64);
        Some(Self::update_smoothed(&mut s, sample_ms))
    }

    /// Direct pipeline-queue delay update (used by Android AAudio read/write queue accounting).
    #[cfg(any(target_os = "android", test))]
    pub fn observe_queue_delay_ms(&self, output_queue_ms: f64, input_queue_ms: f64) -> Option<i32> {
        if !output_queue_ms.is_finite() || !input_queue_ms.is_finite() {
            return None;
        }
        let raw = (output_queue_ms.max(0.0) + input_queue_ms.max(0.0))
            .clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64);
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Some(Self::update_smoothed(&mut s, raw))
    }

    fn update_smoothed(s: &mut AlignerState, sample_ms: f64) -> i32 {
        match s.smoothed_delay_ms {
            None => {
                s.smoothed_delay_ms = Some(sample_ms);
                s.pending_jump_count = 0;
            }
            Some(prev) => {
                if (sample_ms - prev).abs() > OUTLIER_JUMP_MS {
                    s.pending_jump_count = s.pending_jump_count.saturating_add(1);
                    if s.pending_jump_count >= OUTLIER_CONFIRM_COUNT {
                        s.smoothed_delay_ms = Some(sample_ms);
                        s.pending_jump_count = 0;
                    }
                } else {
                    s.pending_jump_count = 0;
                    s.smoothed_delay_ms = Some(prev * (1.0 - EMA_ALPHA) + sample_ms * EMA_ALPHA);
                }
            }
        }
        let rounded = s
            .smoothed_delay_ms
            .unwrap_or(sample_ms)
            .round()
            .clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64) as i32;
        #[cfg(any(target_os = "ios", test))]
        {
            s.latest_delay_ms = rounded;
        }
        rounded
    }

    #[cfg(test)]
    pub fn latest_delay_ms(&self) -> i32 {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .latest_delay_ms
    }

    #[cfg(test)]
    pub fn render_gap_count(&self) -> u64 {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .render_gap_count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smooths_timestamp_offset_and_rejects_single_outlier() {
        let aligner = DelayAligner::new();
        assert_eq!(
            aligner.observe_render(
                Some(1_000_000_000),
                Some(0),
                480,
                48_000.0,
                Some(0.015),
                Some(0.025)
            ),
            Some(40)
        );
        // Capture arrives 5 ms after render tap with 10 ms buffer -> offset 0 -> 40 ms
        assert_eq!(
            aligner.observe_capture(Some(1_005_000_000), Some(0.015), Some(0.025)),
            Some(40)
        );
        // Single transient outlier (e.g. route glitch reporting 300 ms) is ignored.
        assert_eq!(
            aligner.observe_capture(Some(1_005_000_000), Some(0.100), Some(0.200)),
            Some(40)
        );
        // Sustained new route delay is adopted after confirmation count.
        for _ in 0..3 {
            aligner.observe_capture(Some(1_005_000_000), Some(0.100), Some(0.200));
        }
        assert_eq!(aligner.latest_delay_ms(), 300);
    }

    #[test]
    fn clamps_queue_delay_and_counts_render_gaps() {
        let aligner = DelayAligner::new();
        assert_eq!(aligner.observe_queue_delay_ms(400.0, 250.0), Some(500));
        aligner.observe_render(Some(1_000_000), Some(0), 480, 48_000.0, None, None);
        aligner.observe_render(Some(11_000_000), Some(480), 480, 48_000.0, None, None);
        assert_eq!(aligner.render_gap_count(), 0);
        aligner.observe_render(Some(50_000_000), Some(2400), 480, 48_000.0, None, None);
        assert_eq!(aligner.render_gap_count(), 1);
    }
}

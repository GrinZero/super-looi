//! Pure-Rust render-to-capture delay aligner with outlier rejection, EMA smoothing,
//! and strict `[0, 500]` ms clamping for Sonora AEC3.
//!
//! - iOS: uses the known `AVAudioSession` input + output hardware latency baseline directly
//!   without bogus cross-tap buffer-start-time phase arithmetic (which conflates unrelated
//!   480-frame render and 1024-frame capture callback phases).
//! - Android: computes per-chunk output wait (`out_start_frame - out_read_after`) after
//!   `AAudioStream_write` returns and input age (`in_written_after - in_read_before`) after
//!   `AAudioStream_read` returns, stepping down by 10 ms per AEC subframe.

use std::sync::Mutex;

pub const MIN_AEC_DELAY_MS: i32 = 0;
pub const MAX_AEC_DELAY_MS: i32 = 500;
const OUTLIER_JUMP_MS: f64 = 50.0;
const OUTLIER_CONFIRM_COUNT: u32 = 4;
const EMA_ALPHA: f64 = 0.20;

#[derive(Default)]
struct AlignerState {
    #[cfg(any(target_os = "ios", test))]
    last_render_sample_time: Option<i64>,
    #[cfg(any(target_os = "ios", test))]
    render_gap_count: u64,
    smoothed_delay_ms: Option<f64>,
    pending_jump_count: u32,
    latest_delay_ms: i32,
}

/// Thread-safe delay estimator with outlier rejection and EMA smoothing.
pub struct DelayAligner(Mutex<AlignerState>);

impl Default for DelayAligner {
    fn default() -> Self {
        Self(Mutex::new(AlignerState {
            latest_delay_ms: -1,
            ..AlignerState::default()
        }))
    }
}

impl DelayAligner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Track render `sampleTime` continuity for gap diagnostics without biasing delay estimates.
    #[cfg(any(target_os = "ios", test))]
    pub fn observe_render_sample_time(&self, sample_time: Option<i64>, frame_count: u32) {
        let Some(curr) = sample_time else {
            return;
        };
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = s.last_render_sample_time {
            let expected = prev.saturating_add(i64::from(frame_count));
            if (curr - expected).abs() > i64::from(frame_count.max(160)) {
                s.render_gap_count = s.render_gap_count.saturating_add(1);
            }
        }
        s.last_render_sample_time = Some(curr);
    }

    /// Update the smoothed delay baseline from known `AVAudioSession` hardware latencies (seconds).
    #[cfg(any(target_os = "ios", test))]
    pub fn observe_ios_session_latency(
        &self,
        input_latency_s: Option<f64>,
        output_latency_s: Option<f64>,
    ) -> Option<i32> {
        let (in_s, out_s) = (input_latency_s?, output_latency_s?);
        if !in_s.is_finite() || in_s < 0.0 || !out_s.is_finite() || out_s < 0.0 {
            return None;
        }
        let sample_ms =
            ((in_s + out_s) * 1000.0).clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64);
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Some(Self::update_smoothed(&mut s, sample_ms))
    }

    /// Compute Android output wait time (ms) for the first sample of the just-written block,
    /// measured AFTER `AAudioStream_write` returns (automatically subtracting frames played during
    /// a blocking write).
    #[cfg(any(target_os = "android", test))]
    pub fn android_output_wait_ms(out_start_frame: i64, out_read_after: i64, out_rate: u32) -> f64 {
        let rate = f64::from(out_rate.max(8_000));
        let wait_frames = (out_start_frame - out_read_after).max(0) as f64;
        (wait_frames * 1000.0 / rate).clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64)
    }

    /// Compute Android input age (ms) for the first sample of the just-read block, measured AFTER
    /// `AAudioStream_read` returns (always includes the returned block duration even when idle).
    #[cfg(any(target_os = "android", test))]
    pub fn android_input_age_ms(
        in_written_after: i64,
        in_read_before: i64,
        read_frames: usize,
        in_rate: u32,
    ) -> f64 {
        let rate = f64::from(in_rate.max(8_000));
        let age_frames = (in_written_after - in_read_before).max(read_frames as i64) as f64;
        (age_frames * 1000.0 / rate).clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64)
    }

    /// Per-10ms AEC subframe delay estimate (ms), stepping input age down by `subframe_index * 10`.
    #[cfg(any(target_os = "android", test))]
    pub fn android_subframe_delay_ms(
        out_wait_ms: f64,
        in_age_ms: f64,
        subframe_index: usize,
    ) -> i32 {
        let adjusted_in = (in_age_ms - (subframe_index as f64) * 10.0).max(0.0);
        (out_wait_ms.max(0.0) + adjusted_in)
            .round()
            .clamp(MIN_AEC_DELAY_MS as f64, MAX_AEC_DELAY_MS as f64) as i32
    }

    /// Smooth a combined pipeline delay sample (ms) for Android AAudio.
    #[cfg(any(target_os = "android", test))]
    pub fn observe_queue_delay_ms(&self, out_wait_ms: f64, in_age_ms: f64) -> Option<i32> {
        if !out_wait_ms.is_finite() || !in_age_ms.is_finite() {
            return None;
        }
        let raw = (out_wait_ms.max(0.0) + in_age_ms.max(0.0))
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
        s.latest_delay_ms = rounded;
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
    fn ios_session_latency_stays_invariant_to_callback_phase_and_rejects_outliers() {
        let aligner = DelayAligner::new();
        // Simulate arbitrary 480 vs 1024 render/capture ordering; baseline stays strictly 40 ms.
        assert_eq!(
            aligner.observe_ios_session_latency(Some(0.015), Some(0.025)),
            Some(40)
        );
        for (sample_time, frames) in [(0, 480), (480, 480), (960, 480), (1440, 1024)] {
            aligner.observe_render_sample_time(Some(sample_time), frames);
            assert_eq!(
                aligner.observe_ios_session_latency(Some(0.015), Some(0.025)),
                Some(40)
            );
        }
        // Single transient outlier is ignored; sustained route change is adopted.
        assert_eq!(
            aligner.observe_ios_session_latency(Some(0.100), Some(0.200)),
            Some(40)
        );
        for _ in 0..3 {
            aligner.observe_ios_session_latency(Some(0.100), Some(0.200));
        }
        assert_eq!(aligner.latest_delay_ms(), 300);
    }

    #[test]
    fn android_first_sample_delay_handles_idle_read_short_read_immediate_and_blocking_write() {
        // Idle complete read (320 frames @ 16 kHz, zero backlog): age = 20 ms (NOT 0 ms!).
        assert!((DelayAligner::android_input_age_ms(320, 0, 320, 16_000) - 20.0).abs() < 1e-6);
        // Short read (160 frames read when 240 had been captured): age = 15 ms.
        assert!((DelayAligner::android_input_age_ms(240, 0, 160, 16_000) - 15.0).abs() < 1e-6);
        // Immediate write with 240 frames already queued @ 24 kHz: wait = 10 ms.
        assert!((DelayAligner::android_output_wait_ms(240, 0, 24_000) - 10.0).abs() < 1e-6);
        // Blocking 20 ms write: 480 frames played while write blocked -> wait = (480 - 480) = 0 ms.
        assert!((DelayAligner::android_output_wait_ms(480, 480, 24_000) - 0.0).abs() < 1e-6);
        // Combined subframe step-down: first 10 ms subframe = 30 ms, second = 20 ms.
        assert_eq!(DelayAligner::android_subframe_delay_ms(10.0, 20.0, 0), 30);
        assert_eq!(DelayAligner::android_subframe_delay_ms(10.0, 20.0, 1), 20);
        // Clamp bounds & render gap diagnostic.
        let aligner = DelayAligner::new();
        assert_eq!(aligner.observe_queue_delay_ms(400.0, 250.0), Some(500));
        aligner.observe_render_sample_time(Some(0), 480);
        aligner.observe_render_sample_time(Some(480), 480);
        assert_eq!(aligner.render_gap_count(), 0);
        aligner.observe_render_sample_time(Some(2400), 480);
        assert_eq!(aligner.render_gap_count(), 1);
    }
}

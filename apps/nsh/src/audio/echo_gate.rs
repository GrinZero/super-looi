//! Sample-clock-driven echo suppression gate with:
//! - Independent strict deadlines for `SystemTts`, `CueSpeech`, and regular `Playback`;
//! - Windowed onset evidence with single-talk `learned_erle_db` memory;
//! - Stage-safe hold-and-commit buffering (never emits silence and backfills, never flushes
//!   unconfirmed protected samples on expiry);
//! - Normalized cross-correlation (NCC) check against recent 16 kHz render reference waveform
//!   to reject pure far-end residuals after small acoustic path shifts (+1~2 ms).

use std::{
    collections::VecDeque,
    sync::{
        Mutex,
        atomic::{AtomicI32, AtomicU32, AtomicU64, Ordering},
    },
};

pub const GATE_SAMPLE_RATE_HZ: u64 = 16_000;
#[cfg(test)]
pub const GATE_FRAME_SAMPLES: usize = 320; // 20 ms @ 16 kHz

/// Independent hangovers after playback ends or is interrupted.
pub const PLAYBACK_HANGOVER_SAMPLES: u64 = 7_200; // 450 ms @ 16 kHz
pub const CUE_SPEECH_HANGOVER_SAMPLES: u64 = 7_200; // 450 ms @ 16 kHz
pub const SYSTEM_TTS_HANGOVER_SAMPLES: u64 = 9_600; // 600 ms @ 16 kHz (no software AEC ref)

/// Near-end RMS floors (normalized 0.0..=1.0).
const CONVERGED_BARGE_IN_RMS: f64 = 0.032; // ~-30 dBFS when AEC3 ERLE >= 8 dB
const CUE_CONVERGED_BARGE_IN_RMS: f64 = 0.050; // ~-26 dBFS during short wake-ack clip
const QUIET_FAR_BARGE_IN_RMS: f64 = 0.035; // active playback queue with near-silent far-end
const BASE_BARGE_IN_RMS: f64 = 0.055; // unconverged / no-ERLE playback
const CUE_SPEECH_BARGE_IN_RMS: f64 = 0.080; // unconverged short wake-ack
const HANGOVER_BARGE_IN_RMS: f64 = 0.055; // hangover tail
const MAX_BARGE_IN_RMS: f64 = 0.240;
const FAR_END_ACTIVE_RMS: f64 = 0.005;
const AEC_CONVERGED_ERLE_DB: f64 = 8.0;

/// Windowed onset evidence thresholds (allows 4 Hz syllable troughs ~80-120 ms).
const PLAYBACK_ONSET_VOICED_SAMPLES: u64 = 2_560; // 160 ms voiced
const CUE_SPEECH_ONSET_VOICED_SAMPLES: u64 = 2_880; // 180 ms voiced
const HANGOVER_ONSET_VOICED_SAMPLES: u64 = 1_600; // 100 ms voiced
const MAX_ONSET_SILENCE_GAP_SAMPLES: u64 = 2_560; // 160 ms max gap inside candidate
const PLAYBACK_HOLD_CAP_SAMPLES: usize = 5_760; // 360 ms
const CUE_HOLD_CAP_SAMPLES: usize = 5_760; // 360 ms
const HANGOVER_HOLD_CAP_SAMPLES: usize = 3_840; // 240 ms
const BARGE_IN_HOLD_SAMPLES: u64 = 4_800; // 300 ms

/// Far-end render waveform ring for lag-tolerant residual correlation checks (500 ms @ 16 kHz).
const REF_WAVE_CAP: usize = 8_000;
/// Correlation analysis window length (up to 640 samples = 40 ms @ 16 kHz).
const CORR_WINDOW_SAMPLES: usize = 640;
/// Maximum lag searched in the reference waveform (220 ms @ 16 kHz).
const CORR_MAX_LAG_SAMPLES: usize = 3_520;
/// Lag consistency tolerance when verifying an earlier non-overlapping window (±0.5 ms @ 16 kHz).
const CORR_LAG_TOLERANCE_SAMPLES: usize = 8;
/// If two non-overlapping voiced windows both correlate with recent render audio at the SAME
/// physical lag (>= threshold), treat the candidate as echo leakage (e.g. +1~2 ms path shift).
const ECHO_CORR_CONFIRM_THRESHOLD: f64 = 0.36;
/// Higher dual-window threshold used to withhold barge-in hold renewal during active playback.
const ECHO_CORR_RENEW_THRESHOLD: f64 = 0.50;
/// Minimum RMS of the earlier verification window so silent troughs never produce bogus verdicts.
const CORR_MIN_WINDOW_RMS: f64 = 0.015;

/// Ring of 10 ms render RMS buckets (~640 ms) indexed lock-free across audio threads.
const REF_BUCKET_COUNT: usize = 64;
const REF_BUCKET_MS: i32 = 10;
const FAR_END_ENV_DECAY_PER_20MS: f64 = 0.88;
const MAX_POOLED_BUFFERS: usize = 64;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlaybackSource {
    #[default]
    None,
    Playback,
    CueSpeech,
    SystemTts,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct EchoGateSnapshot {
    pub suppressed: bool,
    pub reason: String,
    pub hangover_ms: u32,
    pub barge_in_active: bool,
    pub holding: bool,
    pub suppressed_frames: u64,
    pub barge_in_count: u64,
    pub last_barge_in_reason: String,
    pub ref_delay_ms: i32,
    pub far_end_rms: f64,
}

/// One ordered output chunk produced by `EchoGate::process_chunk`.
#[derive(Clone, Debug)]
pub struct EmittedChunk {
    pub sample_ts: u64,
    pub sample_count: usize,
    pub suppressed: bool,
    /// Empty when `suppressed == true` to avoid allocating silence buffers in the gate.
    pub pcm: Vec<u8>,
}

struct PendingChunk {
    sample_ts: u64,
    sample_count: usize,
    voiced: bool,
    pcm: Vec<u8>,
}

struct RenderWaveRing {
    samples: Vec<f32>,
    write_pos: usize,
    len: usize,
}

impl Default for RenderWaveRing {
    fn default() -> Self {
        Self {
            samples: vec![0.0; REF_WAVE_CAP],
            write_pos: 0,
            len: 0,
        }
    }
}

impl RenderWaveRing {
    fn clear(&mut self) {
        self.samples.fill(0.0);
        self.write_pos = 0;
        self.len = 0;
    }

    fn push_slice(&mut self, data: &[f32]) {
        for &v in data {
            self.samples[self.write_pos] = if v.is_finite() { v } else { 0.0 };
            self.write_pos = (self.write_pos + 1) % REF_WAVE_CAP;
            if self.len < REF_WAVE_CAP {
                self.len += 1;
            }
        }
    }

    fn copy_contiguous_tail(&self, dst: &mut Vec<f32>) {
        dst.clear();
        if self.len == 0 {
            return;
        }
        dst.reserve(self.len);
        let start = if self.len < REF_WAVE_CAP {
            0
        } else {
            self.write_pos
        };
        let first = self.len.min(REF_WAVE_CAP - start);
        dst.extend_from_slice(&self.samples[start..start + first]);
        if self.len > first {
            dst.extend_from_slice(&self.samples[..self.len - first]);
        }
    }
}

/// Lock-free render-reference energy & alignment telemetry plus a lightweight 16 kHz waveform
/// ring used only on rare candidate-confirmation / renewal checks.
pub struct EchoRefTracker {
    buckets: [AtomicU32; REF_BUCKET_COUNT],
    write_seq: AtomicU64,
    aec_delay_ms: AtomicI32,
    measured_delay_ms: AtomicI32,
    erle_db_x100: AtomicI32,
    wave: Mutex<RenderWaveRing>,
}

impl Default for EchoRefTracker {
    fn default() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU32::new(0)),
            write_seq: AtomicU64::new(0),
            aec_delay_ms: AtomicI32::new(-1),
            measured_delay_ms: AtomicI32::new(-1),
            erle_db_x100: AtomicI32::new(0),
            wave: Mutex::new(RenderWaveRing::default()),
        }
    }
}

impl EchoRefTracker {
    pub fn record_render_10ms_rms(&self, rms: f32) {
        let clamped = if rms.is_finite() {
            rms.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let seq = self.write_seq.load(Ordering::Relaxed);
        let idx = (seq as usize) % REF_BUCKET_COUNT;
        self.buckets[idx].store(clamped.to_bits(), Ordering::Relaxed);
        self.write_seq.store(seq.wrapping_add(1), Ordering::Release);
    }

    pub fn record_render_10ms_frame(&self, frame: &[f32]) {
        if frame.is_empty() {
            return;
        }
        let sum_sq: f32 = frame.iter().map(|&v| v * v).sum();
        self.record_render_10ms_rms((sum_sq / frame.len() as f32).sqrt());
        if let Ok(mut wave) = self.wave.try_lock() {
            wave.push_slice(frame);
        }
    }

    pub fn record_aec_metrics(&self, delay_ms: i32, erle_db: f64) {
        self.aec_delay_ms
            .store(delay_ms.clamp(-1, 500), Ordering::Release);
        let x100 = if erle_db.is_finite() {
            (erle_db.clamp(-20.0, 80.0) * 100.0).round() as i32
        } else {
            0
        };
        self.erle_db_x100.store(x100, Ordering::Release);
    }

    pub fn record_measured_delay_ms(&self, delay_ms: i32) {
        self.measured_delay_ms
            .store(delay_ms.clamp(-1, 500), Ordering::Release);
    }

    pub fn clear_render_history(&self) {
        for slot in &self.buckets {
            slot.store(0, Ordering::Relaxed);
        }
        self.write_seq.store(0, Ordering::Release);
        if let Ok(mut wave) = self.wave.try_lock() {
            wave.clear();
        }
    }

    pub fn measured_delay_ms(&self) -> i32 {
        self.measured_delay_ms.load(Ordering::Acquire)
    }

    pub fn erle_db(&self) -> f64 {
        f64::from(self.erle_db_x100.load(Ordering::Acquire)) / 100.0
    }

    pub fn effective_delay_ms(&self) -> i32 {
        let measured = self.measured_delay_ms.load(Ordering::Acquire);
        if measured >= 0 {
            return measured;
        }
        self.aec_delay_ms.load(Ordering::Acquire)
    }

    /// Peak render RMS around the estimated acoustic echo lag (covers ±20 ms jitter).
    pub fn delayed_far_rms(&self) -> f64 {
        let total = self.write_seq.load(Ordering::Acquire);
        if total == 0 {
            return 0.0;
        }
        let delay = self.effective_delay_ms();
        let center_back = if delay >= 0 {
            ((delay + REF_BUCKET_MS / 2) / REF_BUCKET_MS).clamp(0, (REF_BUCKET_COUNT - 1) as i32)
                as u64
        } else {
            2
        };
        let mut peak = 0.0_f64;
        let mut seen = false;
        for delta in 0..=4u64 {
            let back = (center_back + delta).saturating_sub(2).max(1);
            if back > total {
                continue;
            }
            seen = true;
            let seq = total - back;
            let idx = (seq as usize) % REF_BUCKET_COUNT;
            let val = f64::from(f32::from_bits(self.buckets[idx].load(Ordering::Relaxed)));
            if val.is_finite() && val > peak {
                peak = val;
            }
        }
        if !seen {
            for back in 1..=total.min(4) {
                let seq = total - back;
                let idx = (seq as usize) % REF_BUCKET_COUNT;
                let val = f64::from(f32::from_bits(self.buckets[idx].load(Ordering::Relaxed)));
                if val.is_finite() && val > peak {
                    peak = val;
                }
            }
        }
        peak
    }

    fn window_ncc_with_ref(near: &[f32], mean_x: f64, energy_x: f64, seg: &[f32]) -> f64 {
        let n = near.len();
        let mean_y: f64 = seg.iter().map(|&v| f64::from(v)).sum::<f64>() / n as f64;
        let mut dot = 0.0_f64;
        let mut energy_y = 0.0_f64;
        for (&vx, &vy) in near.iter().zip(seg.iter()) {
            let dx = f64::from(vx) - mean_x;
            let dy = f64::from(vy) - mean_y;
            dot += dx * dy;
            energy_y += dy * dy;
        }
        if energy_y < 1e-8 {
            0.0
        } else {
            (dot.abs() / (energy_x * energy_y).sqrt()).clamp(0.0, 1.0)
        }
    }

    fn window_stats(near: &[f32]) -> Option<(f64, f64)> {
        let n = near.len();
        if n < 64 {
            return None;
        }
        let mean_x: f64 = near.iter().map(|&v| f64::from(v)).sum::<f64>() / n as f64;
        let mut energy_x = 0.0_f64;
        for &v in near {
            let d = f64::from(v) - mean_x;
            energy_x += d * d;
        }
        let rms = (energy_x / n as f64).sqrt();
        if !rms.is_finite() || rms < CORR_MIN_WINDOW_RMS || energy_x < 1e-8 {
            return None;
        }
        Some((mean_x, energy_x))
    }

    /// Verify whether two non-overlapping voiced windows inside `candidate` (whose end aligns with
    /// the latest render reference time) both exceed `threshold` at a **consistent physical lag**
    /// (`best_lag ± CORR_LAG_TOLERANCE_SAMPLES`). A single accidental short-window peak between two
    /// independent voices never rejects a genuine near-end barge-in.
    pub fn consistent_dual_window_echo_match(
        &self,
        candidate: &[f32],
        threshold: f64,
        scratch: &mut Vec<f32>,
    ) -> bool {
        let total = candidate.len();
        let w = if total >= CORR_WINDOW_SAMPLES * 2 {
            CORR_WINDOW_SAMPLES
        } else if total >= 320 * 2 {
            320
        } else {
            return false;
        };
        let late_start = total - w;
        let late = &candidate[late_start..total];
        let Some((late_mean, late_energy)) = Self::window_stats(late) else {
            return false;
        };

        // Pick the highest-energy non-overlapping earlier window in `0..late_start`.
        let step = 160usize;
        let mut best_early_start = None;
        let mut best_early_energy = 0.0_f64;
        let mut pos = 0usize;
        while pos + w <= late_start {
            if let Some((_, e)) = Self::window_stats(&candidate[pos..pos + w])
                && e > best_early_energy
            {
                best_early_energy = e;
                best_early_start = Some(pos);
            }
            pos += step;
        }
        let Some(early_start) = best_early_start else {
            return false;
        };
        let early = &candidate[early_start..early_start + w];
        let Some((early_mean, early_energy)) = Self::window_stats(early) else {
            return false;
        };

        let Ok(wave) = self.wave.try_lock() else {
            return false;
        };
        wave.copy_contiguous_tail(scratch);
        drop(wave);
        let shift_from_end = total - early_start;
        if scratch.len() < shift_from_end {
            return false;
        }
        let max_lag = (scratch.len() - shift_from_end).min(CORR_MAX_LAG_SAMPLES);
        let ref_len = scratch.len();

        // Coarse search on `late` (step 4 samples = 0.25 ms), then fine 1-sample refinement.
        let mut best_lag = 0usize;
        let mut best_late = 0.0_f64;
        let mut lag = 0usize;
        while lag <= max_lag {
            let start = ref_len - w - lag;
            let c =
                Self::window_ncc_with_ref(late, late_mean, late_energy, &scratch[start..start + w]);
            if c > best_late {
                best_late = c;
                best_lag = lag;
            }
            lag += 4;
        }
        let fine_start = best_lag.saturating_sub(4);
        let fine_end = (best_lag + 4).min(max_lag);
        for l in fine_start..=fine_end {
            let start = ref_len - w - l;
            let c =
                Self::window_ncc_with_ref(late, late_mean, late_energy, &scratch[start..start + w]);
            if c > best_late {
                best_late = c;
                best_lag = l;
            }
        }
        if best_late < threshold {
            return false;
        }

        // Verify the non-overlapping earlier voiced window near the EXACT SAME physical lag.
        let check_start = best_lag.saturating_sub(CORR_LAG_TOLERANCE_SAMPLES);
        let check_end = (best_lag + CORR_LAG_TOLERANCE_SAMPLES).min(max_lag);
        for l in check_start..=check_end {
            let early_ref_start = ref_len - shift_from_end - l;
            let c = Self::window_ncc_with_ref(
                early,
                early_mean,
                early_energy,
                &scratch[early_ref_start..early_ref_start + w],
            );
            if c >= threshold {
                return true;
            }
        }
        false
    }
}

pub struct EchoGate {
    /// Independent strict cutoff for system TTS (no software AEC reference).
    system_tts_hangover_until_sample: u64,
    /// Independent cutoff for `cue_has_speech` wake-ack (never renewed by regular playback).
    cue_speech_hangover_until_sample: u64,
    /// Independent cutoff for regular software-referenced playback.
    playback_hangover_until_sample: u64,
    far_end_rms_env: f64,
    /// Peak ERLE observed during single-talk (decays on route shifts or high-NCC residuals).
    learned_erle_db: f64,
    pending: VecDeque<PendingChunk>,
    pending_total_samples: usize,
    pending_voiced_samples: u64,
    /// Highest onset requirement seen since the current candidate window opened; prevents
    /// lowering requirements mid-candidate when transitioning playback -> hangover.
    pending_required_samples: u64,
    trailing_silence_samples: u64,
    free_bufs: Vec<Vec<u8>>,
    corr_wave_scratch: Vec<f32>,
    corr_near_scratch: Vec<f32>,
    /// Rolling 160 ms post-AEC tail kept strictly for dual-window lag verification on hold renewal.
    recent_open_tail: VecDeque<f32>,
    last_expected_sample_ts: Option<u64>,
    barge_in_active: bool,
    barge_in_hold_until_sample: u64,
    suppressed_frames: u64,
    barge_in_count: u64,
    last_barge_in_reason: String,
    last_suppressed: bool,
    last_reason: &'static str,
    last_far_rms: f64,
    last_delay_ms: i32,
}

impl Default for EchoGate {
    fn default() -> Self {
        Self {
            system_tts_hangover_until_sample: 0,
            cue_speech_hangover_until_sample: 0,
            playback_hangover_until_sample: 0,
            far_end_rms_env: 0.0,
            learned_erle_db: 0.0,
            pending: VecDeque::with_capacity(32),
            pending_total_samples: 0,
            pending_voiced_samples: 0,
            pending_required_samples: 0,
            trailing_silence_samples: 0,
            free_bufs: Vec::with_capacity(32),
            corr_wave_scratch: Vec::with_capacity(REF_WAVE_CAP),
            corr_near_scratch: Vec::with_capacity(CORR_WINDOW_SAMPLES * 4),
            recent_open_tail: VecDeque::with_capacity(CORR_WINDOW_SAMPLES * 2),
            last_expected_sample_ts: None,
            barge_in_active: false,
            barge_in_hold_until_sample: 0,
            suppressed_frames: 0,
            barge_in_count: 0,
            last_barge_in_reason: String::new(),
            last_suppressed: false,
            last_reason: "none",
            last_far_rms: 0.0,
            last_delay_ms: -1,
        }
    }
}

/// Active playback sources accompanying a capture chunk.
#[derive(Clone, Copy, Debug, Default)]
pub struct PlaybackActivity {
    pub playback: bool,
    pub speech_cue: bool,
    pub system_tts: bool,
}

impl EchoGate {
    pub fn active_source(
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
    ) -> PlaybackSource {
        if system_tts_active {
            PlaybackSource::SystemTts
        } else if speech_cue_active {
            PlaybackSource::CueSpeech
        } else if playback_active {
            PlaybackSource::Playback
        } else {
            PlaybackSource::None
        }
    }

    /// Extend only the matching source's independent hangover deadline.
    pub fn note_playback_activity(&mut self, source: PlaybackSource, current_sample: u64) {
        match source {
            PlaybackSource::None => {}
            PlaybackSource::SystemTts => {
                let target = current_sample.saturating_add(SYSTEM_TTS_HANGOVER_SAMPLES);
                self.system_tts_hangover_until_sample =
                    self.system_tts_hangover_until_sample.max(target);
            }
            PlaybackSource::CueSpeech => {
                let target = current_sample.saturating_add(CUE_SPEECH_HANGOVER_SAMPLES);
                self.cue_speech_hangover_until_sample =
                    self.cue_speech_hangover_until_sample.max(target);
            }
            PlaybackSource::Playback => {
                let target = current_sample.saturating_add(PLAYBACK_HANGOVER_SAMPLES);
                self.playback_hangover_until_sample =
                    self.playback_hangover_until_sample.max(target);
            }
        }
    }

    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn is_protected(
        &self,
        current_sample: u64,
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
    ) -> bool {
        system_tts_active
            || current_sample < self.system_tts_hangover_until_sample
            || speech_cue_active
            || current_sample < self.cue_speech_hangover_until_sample
            || playback_active
            || current_sample < self.playback_hangover_until_sample
    }

    /// Drop held onset candidates and active barge-in state (keeps valid hangover deadlines).
    /// Returns the number of held samples discarded so callers can advance silence timelines.
    pub fn abort_pending_and_barge_in(&mut self) -> usize {
        let dropped = self.pending_total_samples;
        while let Some(item) = self.pending.pop_front() {
            self.recycle_buf(item.pcm);
        }
        self.pending_total_samples = 0;
        self.pending_voiced_samples = 0;
        self.pending_required_samples = 0;
        self.trailing_silence_samples = 0;
        self.barge_in_active = false;
        self.barge_in_hold_until_sample = 0;
        self.recent_open_tail.clear();
        self.last_expected_sample_ts = None;
        dropped
    }

    fn alloc_buf(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut buf = self
            .free_bufs
            .pop()
            .unwrap_or_else(|| Vec::with_capacity(bytes.len().max(640)));
        buf.clear();
        buf.extend_from_slice(bytes);
        buf
    }

    fn recycle_buf(&mut self, mut buf: Vec<u8>) {
        if self.free_bufs.len() < MAX_POOLED_BUFFERS {
            buf.clear();
            self.free_bufs.push(buf);
        }
    }

    fn flush_pending_into(&mut self, out: &mut Vec<EmittedChunk>, suppress: bool) {
        while let Some(item) = self.pending.pop_front() {
            self.pending_total_samples =
                self.pending_total_samples.saturating_sub(item.sample_count);
            if item.voiced {
                self.pending_voiced_samples = self
                    .pending_voiced_samples
                    .saturating_sub(item.sample_count as u64);
            }
            if suppress {
                self.recycle_buf(item.pcm);
                self.suppressed_frames = self.suppressed_frames.saturating_add(1);
                out.push(EmittedChunk {
                    sample_ts: item.sample_ts,
                    sample_count: item.sample_count,
                    suppressed: true,
                    pcm: Vec::new(),
                });
            } else {
                out.push(EmittedChunk {
                    sample_ts: item.sample_ts,
                    sample_count: item.sample_count,
                    suppressed: false,
                    pcm: item.pcm,
                });
            }
        }
        self.pending_total_samples = 0;
        self.pending_voiced_samples = 0;
        self.pending_required_samples = 0;
        self.trailing_silence_samples = 0;
    }

    /// Compute normalized PCM16LE RMS in `[0.0, 1.0]`.
    pub fn frame_rms_le(bytes: &[u8]) -> f64 {
        let samples = bytes.len() / 2;
        if samples == 0 {
            return 0.0;
        }
        let mut sum_sq = 0.0_f64;
        for pair in bytes.as_chunks::<2>().0 {
            let s = f64::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0;
            sum_sq += s * s;
        }
        (sum_sq / samples as f64).sqrt().clamp(0.0, 1.0)
    }

    fn candidate_is_consistent_echo(&mut self, ref_tracker: &EchoRefTracker) -> bool {
        self.corr_near_scratch.clear();
        for chunk in &self.pending {
            for pair in chunk.pcm.as_chunks::<2>().0 {
                self.corr_near_scratch
                    .push(f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0);
            }
        }
        ref_tracker.consistent_dual_window_echo_match(
            &self.corr_near_scratch,
            ECHO_CORR_CONFIRM_THRESHOLD,
            &mut self.corr_wave_scratch,
        )
    }

    fn push_open_tail(&mut self, bytes: &[u8]) {
        let cap = CORR_WINDOW_SAMPLES * 4;
        for pair in bytes.as_chunks::<2>().0 {
            if self.recent_open_tail.len() >= cap {
                self.recent_open_tail.pop_front();
            }
            self.recent_open_tail
                .push_back(f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0);
        }
    }

    fn seed_open_tail_from_pending(&mut self) {
        self.recent_open_tail.clear();
        let cap = CORR_WINDOW_SAMPLES * 4;
        for chunk in &self.pending {
            for pair in chunk.pcm.as_chunks::<2>().0 {
                if self.recent_open_tail.len() >= cap {
                    self.recent_open_tail.pop_front();
                }
                self.recent_open_tail
                    .push_back(f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0);
            }
        }
    }

    fn open_tail_is_consistent_echo(&mut self, ref_tracker: &EchoRefTracker) -> bool {
        self.corr_near_scratch.clear();
        self.corr_near_scratch
            .extend(self.recent_open_tail.iter().copied());
        ref_tracker.consistent_dual_window_echo_match(
            &self.corr_near_scratch,
            ECHO_CORR_RENEW_THRESHOLD,
            &mut self.corr_wave_scratch,
        )
    }

    fn double_talk_threshold(
        source: PlaybackSource,
        in_hangover: bool,
        far_rms: f64,
        erle_db: f64,
    ) -> f64 {
        if far_rms > FAR_END_ACTIVE_RMS {
            if erle_db >= AEC_CONVERGED_ERLE_DB {
                let erle_clamped = erle_db.clamp(0.0, 30.0);
                let expected_residual = far_rms * 10.0_f64.powf(-erle_clamped / 20.0) * 2.0;
                let base = if source == PlaybackSource::CueSpeech {
                    CUE_CONVERGED_BARGE_IN_RMS
                } else {
                    CONVERGED_BARGE_IN_RMS
                };
                expected_residual.max(base).min(MAX_BARGE_IN_RMS)
            } else {
                let base = if source == PlaybackSource::CueSpeech {
                    CUE_SPEECH_BARGE_IN_RMS
                } else if in_hangover {
                    HANGOVER_BARGE_IN_RMS
                } else {
                    BASE_BARGE_IN_RMS
                };
                (far_rms * 0.45).max(base).min(MAX_BARGE_IN_RMS)
            }
        } else if source == PlaybackSource::CueSpeech {
            if erle_db >= AEC_CONVERGED_ERLE_DB {
                CUE_CONVERGED_BARGE_IN_RMS
            } else {
                CUE_SPEECH_BARGE_IN_RMS
            }
        } else if in_hangover {
            HANGOVER_BARGE_IN_RMS
        } else {
            QUIET_FAR_BARGE_IN_RMS
        }
    }

    fn onset_required_samples(source: PlaybackSource, in_hangover: bool) -> u64 {
        if source == PlaybackSource::CueSpeech {
            CUE_SPEECH_ONSET_VOICED_SAMPLES
        } else if in_hangover {
            HANGOVER_ONSET_VOICED_SAMPLES
        } else {
            PLAYBACK_ONSET_VOICED_SAMPLES
        }
    }

    fn hold_cap_samples(source: PlaybackSource, in_hangover: bool) -> usize {
        if source == PlaybackSource::CueSpeech {
            CUE_HOLD_CAP_SAMPLES
        } else if in_hangover {
            HANGOVER_HOLD_CAP_SAMPLES
        } else {
            PLAYBACK_HOLD_CAP_SAMPLES
        }
    }

    /// Process one capture chunk at `sample_ts`, pushing zero or more ordered output chunks into `out`.
    pub fn process_chunk(
        &mut self,
        bytes: &[u8],
        sample_ts: u64,
        activity: PlaybackActivity,
        ref_tracker: &EchoRefTracker,
        out: &mut Vec<EmittedChunk>,
    ) {
        let PlaybackActivity {
            playback: playback_active,
            speech_cue: speech_cue_active,
            system_tts: system_tts_active,
        } = activity;
        out.clear();
        let sample_count = bytes.len() / 2;
        if sample_count == 0 {
            return;
        }

        // Discontinuous sample timeline (mute/suppress/gap): drop stale candidate & barge-in state.
        if let Some(expected) = self.last_expected_sample_ts
            && sample_ts != expected
        {
            let _ = self.abort_pending_and_barge_in();
        }
        self.last_expected_sample_ts = Some(sample_ts.saturating_add(sample_count as u64));

        // 1) Extend each active source's OWN independent hangover deadline.
        let end_ts = sample_ts.saturating_add(sample_count as u64);
        if system_tts_active {
            self.note_playback_activity(PlaybackSource::SystemTts, end_ts);
        }
        if speech_cue_active {
            self.note_playback_activity(PlaybackSource::CueSpeech, end_ts);
        }
        if playback_active {
            self.note_playback_activity(PlaybackSource::Playback, end_ts);
        }

        // 2) Update far-end energy envelope & single-talk learned ERLE.
        let delay_ms = ref_tracker.effective_delay_ms();
        let ref_rms_now = ref_tracker.delayed_far_rms();
        let erle_now = ref_tracker.erle_db();
        if !self.barge_in_active && self.pending.is_empty() && erle_now.is_finite() {
            if erle_now >= self.learned_erle_db {
                self.learned_erle_db = erle_now.min(40.0);
            } else if erle_now > 0.0 {
                self.learned_erle_db = self.learned_erle_db * 0.998 + erle_now * 0.002;
            }
        }
        let erle_db = self.learned_erle_db;
        let decay = FAR_END_ENV_DECAY_PER_20MS.powf(sample_count as f64 / 320.0);
        self.far_end_rms_env = if ref_rms_now >= self.far_end_rms_env {
            ref_rms_now
        } else {
            (self.far_end_rms_env * decay).max(ref_rms_now)
        };
        if self.far_end_rms_env < 1e-4 {
            self.far_end_rms_env = 0.0;
        }
        self.last_far_rms = self.far_end_rms_env;
        self.last_delay_ms = delay_ms;

        // 3) Independent strict system TTS protection checked FIRST.
        let system_tts_strict =
            system_tts_active || sample_ts < self.system_tts_hangover_until_sample;
        if system_tts_strict {
            self.flush_pending_into(out, true);
            self.barge_in_active = false;
            self.barge_in_hold_until_sample = 0;
            self.suppressed_frames = self.suppressed_frames.saturating_add(1);
            self.last_suppressed = true;
            self.last_reason = if system_tts_active {
                "system_tts"
            } else {
                "hangover"
            };
            out.push(EmittedChunk {
                sample_ts,
                sample_count,
                suppressed: true,
                pcm: Vec::new(),
            });
            return;
        }

        // 4) Independent cue_speech vs regular playback vs hangover resolution.
        let cue_in_window = speech_cue_active || sample_ts < self.cue_speech_hangover_until_sample;
        let pb_in_window = playback_active || sample_ts < self.playback_hangover_until_sample;
        if !cue_in_window && !pb_in_window {
            // Unconfirmed protected candidate MUST be emitted as silence on expiry (never leaked).
            self.flush_pending_into(out, true);
            self.barge_in_active = false;
            self.barge_in_hold_until_sample = 0;
            self.last_suppressed = false;
            self.last_reason = "none";
            out.push(EmittedChunk {
                sample_ts,
                sample_count,
                suppressed: false,
                pcm: bytes.to_vec(),
            });
            return;
        }

        let (effective_source, in_hangover, reason_label) = if cue_in_window {
            let tail = !speech_cue_active;
            (
                PlaybackSource::CueSpeech,
                tail,
                if tail { "hangover" } else { "cue_speech" },
            )
        } else {
            let tail = !playback_active;
            (
                PlaybackSource::Playback,
                tail,
                if tail { "hangover" } else { "playback" },
            )
        };
        let near_rms = Self::frame_rms_le(bytes);
        let threshold = Self::double_talk_threshold(
            effective_source,
            in_hangover,
            self.far_end_rms_env,
            erle_db,
        );

        // 5) Active barge-in: check expiry FIRST before allowing renewal.
        if self.barge_in_active {
            if sample_ts >= self.barge_in_hold_until_sample {
                self.barge_in_active = false;
                self.barge_in_hold_until_sample = 0;
                self.recent_open_tail.clear();
            } else {
                self.push_open_tail(bytes);
                if near_rms >= threshold * 0.72 {
                    let echo_like = self.far_end_rms_env > FAR_END_ACTIVE_RMS
                        && self.open_tail_is_consistent_echo(ref_tracker);
                    if !echo_like {
                        self.barge_in_hold_until_sample =
                            sample_ts.saturating_add(sample_count as u64 + BARGE_IN_HOLD_SAMPLES);
                    }
                }
                self.last_suppressed = false;
                self.last_reason = "none";
                out.push(EmittedChunk {
                    sample_ts,
                    sample_count,
                    suppressed: false,
                    pcm: bytes.to_vec(),
                });
                return;
            }
        }

        // 6) Stage-safe hold-and-commit windowed double-talk detector.
        let voiced = near_rms >= threshold;
        if self.pending.is_empty() && !voiced {
            self.suppressed_frames = self.suppressed_frames.saturating_add(1);
            self.last_suppressed = true;
            self.last_reason = reason_label;
            out.push(EmittedChunk {
                sample_ts,
                sample_count,
                suppressed: true,
                pcm: Vec::new(),
            });
            return;
        }

        let stage_required = Self::onset_required_samples(effective_source, in_hangover);
        let buf = self.alloc_buf(bytes);
        self.pending.push_back(PendingChunk {
            sample_ts,
            sample_count,
            voiced,
            pcm: buf,
        });
        self.pending_total_samples = self.pending_total_samples.saturating_add(sample_count);
        // Never relax an already-open candidate's requirement on playback -> hangover transition.
        self.pending_required_samples = self.pending_required_samples.max(stage_required);
        if voiced {
            self.pending_voiced_samples = self
                .pending_voiced_samples
                .saturating_add(sample_count as u64);
            self.trailing_silence_samples = 0;
        } else {
            self.trailing_silence_samples = self
                .trailing_silence_samples
                .saturating_add(sample_count as u64);
        }

        // Only confirm barge-in on an actively voiced frame meeting the strictest candidate requirement.
        if voiced && self.pending_voiced_samples >= self.pending_required_samples {
            if self.far_end_rms_env > FAR_END_ACTIVE_RMS
                && self.candidate_is_consistent_echo(ref_tracker)
            {
                // Two non-overlapping voiced windows both match recent far-end audio at the
                // SAME physical lag (e.g. +1~2 ms path shift). Reject as silence & reset ERLE.
                self.learned_erle_db = 0.0;
                self.flush_pending_into(out, true);
                self.last_suppressed = true;
                self.last_reason = reason_label;
                return;
            }
            self.seed_open_tail_from_pending();
            self.barge_in_active = true;
            self.barge_in_hold_until_sample =
                sample_ts.saturating_add(sample_count as u64 + BARGE_IN_HOLD_SAMPLES);
            self.barge_in_count = self.barge_in_count.saturating_add(1);
            self.last_barge_in_reason = if in_hangover {
                "barge_in_hangover".into()
            } else if effective_source == PlaybackSource::CueSpeech {
                "barge_in_cue_speech".into()
            } else if erle_db >= AEC_CONVERGED_ERLE_DB {
                "barge_in_near_end_erle".into()
            } else {
                "barge_in_near_end".into()
            };
            self.last_suppressed = false;
            self.last_reason = "none";
            self.flush_pending_into(out, false);
            return;
        }

        if self.trailing_silence_samples > MAX_ONSET_SILENCE_GAP_SAMPLES {
            self.flush_pending_into(out, true);
            self.last_suppressed = true;
            self.last_reason = reason_label;
            return;
        }

        let hold_cap = Self::hold_cap_samples(effective_source, in_hangover);
        while self.pending_total_samples > hold_cap
            && let Some(oldest) = self.pending.pop_front()
        {
            self.pending_total_samples = self
                .pending_total_samples
                .saturating_sub(oldest.sample_count);
            if oldest.voiced {
                self.pending_voiced_samples = self
                    .pending_voiced_samples
                    .saturating_sub(oldest.sample_count as u64);
            }
            self.recycle_buf(oldest.pcm);
            self.suppressed_frames = self.suppressed_frames.saturating_add(1);
            out.push(EmittedChunk {
                sample_ts: oldest.sample_ts,
                sample_count: oldest.sample_count,
                suppressed: true,
                pcm: Vec::new(),
            });
        }
        while self.pending.front().is_some_and(|c| !c.voiced)
            && let Some(oldest) = self.pending.pop_front()
        {
            self.pending_total_samples = self
                .pending_total_samples
                .saturating_sub(oldest.sample_count);
            self.recycle_buf(oldest.pcm);
            self.suppressed_frames = self.suppressed_frames.saturating_add(1);
            out.push(EmittedChunk {
                sample_ts: oldest.sample_ts,
                sample_count: oldest.sample_count,
                suppressed: true,
                pcm: Vec::new(),
            });
        }
        if self.pending.is_empty() {
            self.pending_required_samples = 0;
        }

        self.last_suppressed = true;
        self.last_reason = reason_label;
    }

    pub fn snapshot(
        &self,
        current_sample: u64,
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
    ) -> EchoGateSnapshot {
        let sys_remaining = self
            .system_tts_hangover_until_sample
            .saturating_sub(current_sample);
        let cue_remaining = self
            .cue_speech_hangover_until_sample
            .saturating_sub(current_sample);
        let pb_remaining = self
            .playback_hangover_until_sample
            .saturating_sub(current_sample);

        let reason = if system_tts_active {
            "system_tts"
        } else if sys_remaining > 0 {
            "hangover"
        } else if speech_cue_active {
            "cue_speech"
        } else if cue_remaining > 0 {
            "hangover"
        } else if playback_active {
            "playback"
        } else if pb_remaining > 0 {
            "hangover"
        } else {
            self.last_reason
        };

        let hangover_samples = if system_tts_active {
            SYSTEM_TTS_HANGOVER_SAMPLES.max(sys_remaining)
        } else if speech_cue_active {
            CUE_SPEECH_HANGOVER_SAMPLES.max(cue_remaining)
        } else if playback_active {
            PLAYBACK_HANGOVER_SAMPLES.max(pb_remaining)
        } else {
            sys_remaining.max(cue_remaining).max(pb_remaining)
        };

        EchoGateSnapshot {
            suppressed: self.last_suppressed,
            reason: reason.into(),
            hangover_ms: (hangover_samples / (GATE_SAMPLE_RATE_HZ / 1000)) as u32,
            barge_in_active: self.barge_in_active,
            holding: !self.pending.is_empty(),
            suppressed_frames: self.suppressed_frames,
            barge_in_count: self.barge_in_count,
            last_barge_in_reason: self.last_barge_in_reason.clone(),
            ref_delay_ms: self.last_delay_ms,
            far_end_rms: self.last_far_rms,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone_frame(amplitude: i16, samples: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(samples * 2);
        for i in 0..samples {
            let s = if (i / 16) % 2 == 0 {
                amplitude
            } else {
                -amplitude
            };
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }

    fn act(playback: bool, speech_cue: bool, system_tts: bool) -> PlaybackActivity {
        PlaybackActivity {
            playback,
            speech_cue,
            system_tts,
        }
    }

    #[test]
    fn suppresses_playback_and_hangover_echo_without_delayed_flush() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        for _ in 0..10 {
            ref_tracker.record_render_10ms_rms(0.25);
        }
        ref_tracker.record_aec_metrics(40, 12.0);
        let echo = tone_frame(900, GATE_FRAME_SAMPLES);
        let mut sample = 0u64;
        let mut emitted = Vec::new();

        for _ in 0..10 {
            gate.process_chunk(
                &echo,
                sample,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
            assert_eq!(emitted.len(), 1);
            assert!(emitted[0].suppressed);
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(gate.snapshot(sample, true, false, false).reason, "playback");

        let stop_sample = sample;
        while sample < stop_sample + PLAYBACK_HANGOVER_SAMPLES {
            gate.process_chunk(
                &echo,
                sample,
                act(false, false, false),
                &ref_tracker,
                &mut emitted,
            );
            assert_eq!(emitted.len(), 1);
            assert!(
                emitted[0].suppressed,
                "expected hangover suppression at sample {sample}"
            );
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            gate.snapshot(stop_sample + 320, false, false, false).reason,
            "hangover"
        );

        gate.process_chunk(
            &echo,
            sample,
            act(false, false, false),
            &ref_tracker,
            &mut emitted,
        );
        assert_eq!(emitted.len(), 1);
        assert!(!emitted[0].suppressed);
    }

    #[test]
    fn system_tts_strict_deadline_is_independent_from_regular_playback() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        let loud = tone_frame(6_000, GATE_FRAME_SAMPLES);
        let mut emitted = Vec::new();

        gate.process_chunk(
            &loud,
            0,
            act(false, false, true),
            &ref_tracker,
            &mut emitted,
        );
        gate.note_playback_activity(PlaybackSource::SystemTts, 320);
        let tts_stop = 320u64;
        let mut sample = tts_stop;
        while sample < tts_stop + SYSTEM_TTS_HANGOVER_SAMPLES {
            gate.process_chunk(
                &loud,
                sample,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
            assert!(
                emitted.iter().all(|c| c.suppressed),
                "system TTS strict window must hold at sample {sample}"
            );
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            gate.snapshot(tts_stop + 320, true, false, false)
                .barge_in_count,
            0
        );

        let mut gate2 = EchoGate::default();
        gate2.note_playback_activity(PlaybackSource::SystemTts, 320);
        let later = 320 + 160_000;
        gate2.note_playback_activity(PlaybackSource::Playback, later);
        let mut sample2 = later;
        let mut released = false;
        for _ in 0..12 {
            gate2.process_chunk(
                &tone_frame(7_000, GATE_FRAME_SAMPLES),
                sample2,
                act(false, false, false),
                &ref_tracker,
                &mut emitted,
            );
            if emitted.iter().any(|c| !c.suppressed) {
                released = true;
                break;
            }
            sample2 += GATE_FRAME_SAMPLES as u64;
        }
        assert!(
            released,
            "stale SystemTts must not permanently block later playback hangover barge-in"
        );
    }

    #[test]
    fn cue_speech_deadline_expires_independently_during_following_regular_playback() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        let mut emitted = Vec::new();
        let mut sample = 0u64;

        // Play cue_speech for 1 frame then clear.
        gate.process_chunk(
            &tone_frame(0, GATE_FRAME_SAMPLES),
            sample,
            act(false, true, false),
            &ref_tracker,
            &mut emitted,
        );
        sample += GATE_FRAME_SAMPLES as u64;

        // Wait 200 ms, then start continuous regular playback lasting 4 seconds.
        let pb_start = sample + 3_200;
        while sample < pb_start {
            gate.process_chunk(
                &tone_frame(0, GATE_FRAME_SAMPLES),
                sample,
                act(false, false, false),
                &ref_tracker,
                &mut emitted,
            );
            sample += GATE_FRAME_SAMPLES as u64;
        }
        let speech_start = pb_start + 64_000; // +4 s regular playback
        while sample < speech_start {
            gate.process_chunk(
                &tone_frame(0, GATE_FRAME_SAMPLES),
                sample,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(gate.snapshot(sample, true, false, false).reason, "playback");

        // Feed 50 frames of amplitude 2050 (~0.0626 RMS: above playback 0.035, below cue 0.080).
        let mid_speech = tone_frame(2_050, GATE_FRAME_SAMPLES);
        let mut nonzero = 0usize;
        for _ in 0..50 {
            gate.process_chunk(
                &mid_speech,
                sample,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
            nonzero += emitted.iter().filter(|c| !c.suppressed).count();
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            nonzero, 50,
            "regular playback must NOT inherit stale CueSpeech 0.080 threshold"
        );
    }

    #[test]
    fn stage_transitions_never_release_unconfirmed_protected_samples() {
        let ref_tracker = EchoRefTracker::default();
        let mut emitted = Vec::new();

        // Reproduction A: 6 frames amplitude 1200 (~0.0366 RMS) in playback (< 160 ms),
        // then clear queue -> hangover + silence MUST NOT trigger barge-in.
        let mut gate_a = EchoGate::default();
        let low = tone_frame(1_200, GATE_FRAME_SAMPLES);
        let sil = tone_frame(0, GATE_FRAME_SAMPLES);
        let mut sample = 0u64;
        let mut nonzero_a = 0usize;
        for _ in 0..6 {
            gate_a.process_chunk(
                &low,
                sample,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
            nonzero_a += emitted.iter().filter(|c| !c.suppressed).count();
            sample += GATE_FRAME_SAMPLES as u64;
        }
        for _ in 0..10 {
            gate_a.process_chunk(
                &sil,
                sample,
                act(false, false, false),
                &ref_tracker,
                &mut emitted,
            );
            nonzero_a += emitted.iter().filter(|c| !c.suppressed).count();
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            nonzero_a, 0,
            "repro A leaked unconfirmed frames on playback->hangover"
        );
        assert_eq!(
            gate_a.snapshot(sample, false, false, false).barge_in_count,
            0
        );

        // Reproduction B: 4 frames amplitude 3200 (80 ms < 100 ms) at end of hangover,
        // then unprotected silence frame -> the 4 protected frames MUST be emitted as silence.
        let mut gate_b = EchoGate::default();
        let cand = tone_frame(3_200, GATE_FRAME_SAMPLES);
        gate_b.process_chunk(&sil, 0, act(true, false, false), &ref_tracker, &mut emitted);
        let mut ts = 320u64;
        for _ in 0..19 {
            gate_b.process_chunk(
                &sil,
                ts,
                act(false, false, false),
                &ref_tracker,
                &mut emitted,
            );
            ts += 320;
        }
        let mut protected_out = Vec::new();
        for _ in 0..4 {
            gate_b.process_chunk(
                &cand,
                ts,
                act(false, false, false),
                &ref_tracker,
                &mut emitted,
            );
            protected_out.extend(emitted.iter().cloned());
            ts += 320;
        }
        // Expiry frame (unprotected silence)
        gate_b.process_chunk(
            &sil,
            ts,
            act(false, false, false),
            &ref_tracker,
            &mut emitted,
        );
        protected_out.extend(emitted.iter().cloned());
        for chunk in protected_out.iter().filter(|c| c.sample_ts < ts) {
            assert!(
                chunk.suppressed,
                "repro B leaked unconfirmed protected frame at ts={}",
                chunk.sample_ts
            );
        }
        assert_eq!(gate_b.snapshot(ts, false, false, false).barge_in_count, 0);
    }

    #[test]
    fn hold_and_commit_preserves_all_10ms_onset_chunks_in_order() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        for _ in 0..12 {
            ref_tracker.record_render_10ms_rms(0.10);
        }
        let user_10ms = tone_frame(6_500, 160);
        let mut emitted = Vec::new();
        let mut all_out = Vec::new();
        let mut sample = 0u64;
        for _ in 0..24 {
            gate.process_chunk(
                &user_10ms,
                sample,
                act(false, true, false),
                &ref_tracker,
                &mut emitted,
            );
            all_out.extend(emitted.iter().cloned());
            sample += 160;
        }
        assert_eq!(all_out.len(), 24);
        for (i, chunk) in all_out.iter().enumerate() {
            assert_eq!(chunk.sample_ts, (i as u64) * 160);
            assert_eq!(chunk.sample_count, 160);
            assert!(!chunk.suppressed);
        }
    }

    #[test]
    fn abort_and_barge_in_expiry_prevent_cross_mute_leakage() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        let cand = tone_frame(3_200, GATE_FRAME_SAMPLES);
        let mut emitted = Vec::new();
        let mut sample = 0u64;
        for _ in 0..7 {
            gate.process_chunk(
                &cand,
                sample,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert!(gate.has_pending());
        let dropped = gate.abort_pending_and_barge_in();
        assert_eq!(dropped, 7 * GATE_FRAME_SAMPLES);
        sample += 16_000;
        gate.note_playback_activity(PlaybackSource::Playback, sample);
        gate.process_chunk(
            &cand,
            sample,
            act(true, false, false),
            &ref_tracker,
            &mut emitted,
        );
        assert!(emitted.is_empty());

        for i in 1..10 {
            gate.process_chunk(
                &tone_frame(6_500, GATE_FRAME_SAMPLES),
                sample + i * GATE_FRAME_SAMPLES as u64,
                act(true, false, false),
                &ref_tracker,
                &mut emitted,
            );
        }
        assert!(gate.snapshot(sample, true, false, false).barge_in_active);
        let after_mute = sample + 16_000;
        gate.note_playback_activity(PlaybackSource::Playback, after_mute);
        gate.process_chunk(
            &tone_frame(1_500, GATE_FRAME_SAMPLES),
            after_mute,
            act(true, false, false),
            &ref_tracker,
            &mut emitted,
        );
        assert!(emitted.iter().all(|c| c.suppressed));
        assert!(
            !gate
                .snapshot(after_mute, true, false, false)
                .barge_in_active
        );
    }

    #[test]
    fn ref_tracker_reads_delayed_bucket_and_clears() {
        let tracker = EchoRefTracker::default();
        for _ in 0..5 {
            tracker.record_render_10ms_rms(0.4);
        }
        for _ in 0..4 {
            tracker.record_render_10ms_rms(0.0);
        }
        tracker.record_measured_delay_ms(60);
        assert!((tracker.delayed_far_rms() - 0.4).abs() < 1e-4);
        tracker.clear_render_history();
        assert_eq!(tracker.delayed_far_rms(), 0.0);
    }
}

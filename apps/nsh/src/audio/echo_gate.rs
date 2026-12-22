//! Sample-clock-driven echo suppression gate with near-end double-talk (barge-in) release.

use std::{
    collections::VecDeque,
    sync::atomic::{AtomicI32, AtomicU32, AtomicU64, Ordering},
};

pub const GATE_SAMPLE_RATE_HZ: u64 = 16_000;
#[cfg(test)]
pub const GATE_FRAME_SAMPLES: usize = 320; // 20 ms @ 16 kHz
#[cfg(test)]
pub const GATE_FRAME_BYTES: usize = GATE_FRAME_SAMPLES * 2;

/// Hangover after regular playback or spoken wake-ack drains or is interrupted.
pub const PLAYBACK_HANGOVER_SAMPLES: u64 = 7_200; // 450 ms @ 16 kHz
/// Longer hangover after system TTS stops because it bypasses software AEC reference.
pub const SYSTEM_TTS_HANGOVER_SAMPLES: u64 = 9_600; // 600 ms @ 16 kHz

/// Near-end RMS floors (normalized 0.0..=1.0).
const BASE_BARGE_IN_RMS: f64 = 0.060; // ~-24 dBFS
const CUE_SPEECH_BARGE_IN_RMS: f64 = 0.090; // ~-21 dBFS
const HANGOVER_BARGE_IN_RMS: f64 = 0.075; // ~-22.5 dBFS
const MAX_BARGE_IN_RMS: f64 = 0.280; // ~-11 dBFS
const FAR_END_ACTIVE_RMS: f64 = 0.005;

/// Sustained onset durations before opening double-talk barge-in (multiples of 20 ms).
const PLAYBACK_ONSET_SAMPLES: u64 = 3_200; // 200 ms (matches NeuralGate SPEAKING_ONSET_MS)
const CUE_SPEECH_ONSET_SAMPLES: u64 = 3_840; // 240 ms
const HANGOVER_ONSET_SAMPLES: u64 = 1_920; // 120 ms
/// Hold barge-in open across brief inter-syllable pauses.
const BARGE_IN_HOLD_SAMPLES: u64 = 4_800; // 300 ms
/// Maximum candidate onset frames kept only during an active above-threshold streak.
const MAX_ONSET_PREROLL_FRAMES: usize = 12; // 240 ms

/// Ring of 10 ms render RMS buckets (~640 ms) indexed lock-free across audio threads.
const REF_BUCKET_COUNT: usize = 64;
const REF_BUCKET_MS: i32 = 10;
const FAR_END_ENV_DECAY_PER_20MS: f64 = 0.88; // ~160 ms half-life to bridge room lag

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlaybackSource {
    #[default]
    None,
    Playback,
    CueSpeech,
    SystemTts,
}

impl PlaybackSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Playback => "playback",
            Self::CueSpeech => "cue_speech",
            Self::SystemTts => "system_tts",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct EchoGateSnapshot {
    pub suppressed: bool,
    pub reason: String,
    pub hangover_ms: u32,
    pub barge_in_active: bool,
    pub suppressed_frames: u64,
    pub barge_in_count: u64,
    pub last_barge_in_reason: String,
    pub ref_delay_ms: i32,
    pub far_end_rms: f64,
}

/// Lock-free render-reference energy & alignment telemetry shared between render/AEC and capture.
pub struct EchoRefTracker {
    buckets: [AtomicU32; REF_BUCKET_COUNT],
    write_seq: AtomicU64,
    aec_delay_ms: AtomicI32,
    measured_delay_ms: AtomicI32,
    erle_db_x100: AtomicI32,
}

impl Default for EchoRefTracker {
    fn default() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU32::new(0)),
            write_seq: AtomicU64::new(0),
            aec_delay_ms: AtomicI32::new(-1),
            measured_delay_ms: AtomicI32::new(-1),
            erle_db_x100: AtomicI32::new(0),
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
            2 // 20 ms default lookback when no delay estimate is available yet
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
            // Startup window before `total` reaches `center_back`: inspect the most recent buckets.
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
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateDecision {
    pub suppress: bool,
    /// When `Some`, replace the trailing muted window with these confirmed onset bytes
    /// (preserving exact sample timing and total emitted length without bursting stale echo).
    pub onset_preroll: Option<Vec<u8>>,
}

pub struct EchoGate {
    hangover_until_sample: u64,
    last_active_source: PlaybackSource,
    far_end_rms_env: f64,
    onset_samples: u64,
    onset_preroll: VecDeque<Vec<u8>>,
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
            hangover_until_sample: 0,
            last_active_source: PlaybackSource::None,
            far_end_rms_env: 0.0,
            onset_samples: 0,
            onset_preroll: VecDeque::with_capacity(MAX_ONSET_PREROLL_FRAMES),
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

impl EchoGate {
    #[cfg(test)]
    pub fn reset(&mut self) {
        *self = Self::default();
    }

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

    pub fn hangover_samples_for(source: PlaybackSource) -> u64 {
        match source {
            PlaybackSource::SystemTts => SYSTEM_TTS_HANGOVER_SAMPLES,
            PlaybackSource::Playback | PlaybackSource::CueSpeech => PLAYBACK_HANGOVER_SAMPLES,
            PlaybackSource::None => 0,
        }
    }

    /// Extend the sample-clock hangover window immediately (e.g. on enqueue, clear, or TTS stop).
    pub fn note_playback_activity(&mut self, source: PlaybackSource, current_sample: u64) {
        if source == PlaybackSource::None {
            return;
        }
        let target = current_sample.saturating_add(Self::hangover_samples_for(source));
        if target >= self.hangover_until_sample {
            self.hangover_until_sample = target;
        }
        // SystemTts takes highest conservativeness while its hangover is running.
        if self.last_active_source != PlaybackSource::SystemTts
            || source == PlaybackSource::SystemTts
        {
            self.last_active_source = source;
        } else if current_sample >= self.hangover_until_sample {
            self.last_active_source = source;
        }
    }

    pub fn is_protected(
        &self,
        current_sample: u64,
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
    ) -> bool {
        playback_active
            || speech_cue_active
            || system_tts_active
            || current_sample < self.hangover_until_sample
    }

    #[cfg(test)]
    pub fn current_reason(
        &self,
        current_sample: u64,
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
    ) -> &'static str {
        let active = Self::active_source(playback_active, speech_cue_active, system_tts_active);
        if active != PlaybackSource::None {
            active.as_str()
        } else if current_sample < self.hangover_until_sample {
            "hangover"
        } else {
            "none"
        }
    }

    fn clear_onset(&mut self) {
        self.onset_samples = 0;
        self.onset_preroll.clear();
    }

    /// Compute normalized PCM16LE RMS in `[0.0, 1.0]`.
    pub fn frame_rms_le(bytes: &[u8]) -> f64 {
        let samples = bytes.len() / 2;
        if samples == 0 {
            return 0.0;
        }
        let mut sum_sq = 0.0_f64;
        for pair in bytes.chunks_exact(2) {
            let s = f64::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0;
            sum_sq += s * s;
        }
        (sum_sq / samples as f64).sqrt().clamp(0.0, 1.0)
    }

    fn double_talk_threshold(
        source: PlaybackSource,
        in_hangover: bool,
        far_rms: f64,
        erle_db: f64,
    ) -> f64 {
        if far_rms > FAR_END_ACTIVE_RMS {
            let leak_gain = if erle_db > 0.0 {
                let erle_clamped = erle_db.clamp(0.0, 30.0);
                let expected = 10.0_f64.powf(-erle_clamped / 20.0);
                (expected * 2.5).max(0.28)
            } else {
                0.55
            };
            let base = if source == PlaybackSource::CueSpeech {
                CUE_SPEECH_BARGE_IN_RMS
            } else {
                BASE_BARGE_IN_RMS
            };
            (far_rms * leak_gain).max(base).min(MAX_BARGE_IN_RMS)
        } else if source == PlaybackSource::CueSpeech {
            CUE_SPEECH_BARGE_IN_RMS
        } else if in_hangover {
            HANGOVER_BARGE_IN_RMS
        } else {
            BASE_BARGE_IN_RMS
        }
    }

    fn onset_required_samples(source: PlaybackSource, in_hangover: bool) -> u64 {
        if source == PlaybackSource::CueSpeech {
            CUE_SPEECH_ONSET_SAMPLES
        } else if in_hangover {
            HANGOVER_ONSET_SAMPLES
        } else {
            PLAYBACK_ONSET_SAMPLES
        }
    }

    /// Evaluate one capture chunk (typically 20 ms / 320 samples @ 16 kHz) at `current_sample`.
    pub fn process_frame(
        &mut self,
        bytes: &[u8],
        current_sample: u64,
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
        ref_tracker: &EchoRefTracker,
    ) -> GateDecision {
        let sample_count = (bytes.len() / 2) as u64;
        let active_source =
            Self::active_source(playback_active, speech_cue_active, system_tts_active);
        if active_source != PlaybackSource::None {
            self.note_playback_activity(active_source, current_sample.saturating_add(sample_count));
        }

        let delay_ms = ref_tracker.effective_delay_ms();
        let ref_rms_now = ref_tracker.delayed_far_rms();
        let erle_db = ref_tracker.erle_db();
        self.far_end_rms_env = if ref_rms_now >= self.far_end_rms_env {
            ref_rms_now
        } else {
            (self.far_end_rms_env * FAR_END_ENV_DECAY_PER_20MS).max(ref_rms_now)
        };
        if self.far_end_rms_env < 1e-4 {
            self.far_end_rms_env = 0.0;
        }
        self.last_far_rms = self.far_end_rms_env;
        self.last_delay_ms = delay_ms;

        let in_hangover =
            active_source == PlaybackSource::None && current_sample < self.hangover_until_sample;
        if active_source == PlaybackSource::None && !in_hangover {
            self.last_active_source = PlaybackSource::None;
            self.barge_in_active = false;
            self.barge_in_hold_until_sample = 0;
            self.clear_onset();
            self.last_suppressed = false;
            self.last_reason = "none";
            return GateDecision {
                suppress: false,
                onset_preroll: None,
            };
        }

        // System TTS bypasses software AEC reference; stay conservative and mute both active and hangover windows.
        if active_source == PlaybackSource::SystemTts
            || (in_hangover && self.last_active_source == PlaybackSource::SystemTts)
        {
            self.barge_in_active = false;
            self.barge_in_hold_until_sample = 0;
            self.clear_onset();
            self.suppressed_frames = self.suppressed_frames.saturating_add(1);
            self.last_suppressed = true;
            self.last_reason = if active_source == PlaybackSource::SystemTts {
                "system_tts"
            } else {
                "hangover"
            };
            return GateDecision {
                suppress: true,
                onset_preroll: None,
            };
        }

        let effective_source = if active_source != PlaybackSource::None {
            active_source
        } else {
            self.last_active_source
        };
        let near_rms = Self::frame_rms_le(bytes);
        let threshold = Self::double_talk_threshold(
            effective_source,
            in_hangover,
            self.far_end_rms_env,
            erle_db,
        );

        if self.barge_in_active {
            if near_rms >= threshold * 0.72 {
                self.barge_in_hold_until_sample =
                    current_sample.saturating_add(sample_count + BARGE_IN_HOLD_SAMPLES);
            }
            if current_sample < self.barge_in_hold_until_sample {
                self.last_suppressed = false;
                self.last_reason = "none";
                return GateDecision {
                    suppress: false,
                    onset_preroll: None,
                };
            }
            self.barge_in_active = false;
            self.barge_in_hold_until_sample = 0;
            self.clear_onset();
        }

        if near_rms >= threshold {
            self.onset_samples = self.onset_samples.saturating_add(sample_count);
            if self.onset_preroll.len() >= MAX_ONSET_PREROLL_FRAMES {
                self.onset_preroll.pop_front();
            }
            self.onset_preroll.push_back(bytes.to_vec());
            let required = Self::onset_required_samples(effective_source, in_hangover);
            if self.onset_samples >= required {
                self.barge_in_active = true;
                self.barge_in_hold_until_sample =
                    current_sample.saturating_add(sample_count + BARGE_IN_HOLD_SAMPLES);
                self.barge_in_count = self.barge_in_count.saturating_add(1);
                self.last_barge_in_reason = if in_hangover {
                    "barge_in_hangover".into()
                } else if effective_source == PlaybackSource::CueSpeech {
                    "barge_in_cue_speech".into()
                } else if erle_db > 0.0 {
                    "barge_in_near_end_erle".into()
                } else {
                    "barge_in_near_end".into()
                };
                let mut flattened =
                    Vec::with_capacity(self.onset_preroll.iter().map(|f| f.len()).sum::<usize>());
                for f in self.onset_preroll.drain(..) {
                    flattened.extend_from_slice(&f);
                }
                self.onset_samples = 0;
                self.last_suppressed = false;
                self.last_reason = "none";
                return GateDecision {
                    suppress: false,
                    onset_preroll: Some(flattened),
                };
            }
        } else {
            // Pure far-end echo or transient spike: discard candidate immediately; never flush after playback.
            self.clear_onset();
        }

        self.suppressed_frames = self.suppressed_frames.saturating_add(1);
        self.last_suppressed = true;
        self.last_reason = if active_source != PlaybackSource::None {
            active_source.as_str()
        } else {
            "hangover"
        };
        GateDecision {
            suppress: true,
            onset_preroll: None,
        }
    }

    pub fn snapshot(
        &self,
        current_sample: u64,
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
    ) -> EchoGateSnapshot {
        let remaining_samples = self.hangover_until_sample.saturating_sub(current_sample);
        let hangover_ms = if playback_active || speech_cue_active || system_tts_active {
            (Self::hangover_samples_for(Self::active_source(
                playback_active,
                speech_cue_active,
                system_tts_active,
            )) / (GATE_SAMPLE_RATE_HZ / 1000)) as u32
        } else {
            (remaining_samples / (GATE_SAMPLE_RATE_HZ / 1000)) as u32
        };
        EchoGateSnapshot {
            suppressed: self.last_suppressed,
            reason: self.last_reason.into(),
            hangover_ms,
            barge_in_active: self.barge_in_active,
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

    fn tone_frame(amplitude: i16) -> Vec<u8> {
        let mut out = Vec::with_capacity(GATE_FRAME_BYTES);
        for i in 0..GATE_FRAME_SAMPLES {
            let s = if (i / 16) % 2 == 0 {
                amplitude
            } else {
                -amplitude
            };
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }

    #[test]
    fn suppresses_playback_and_hangover_echo_without_delayed_flush() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        for _ in 0..10 {
            ref_tracker.record_render_10ms_rms(0.25);
        }
        ref_tracker.record_aec_metrics(40, 12.0);
        let echo = tone_frame(1_200); // ~0.037 RMS residual
        let mut sample = 0u64;

        // 10 frames during playback: all suppressed
        for _ in 0..10 {
            let d = gate.process_frame(&echo, sample, true, false, false, &ref_tracker);
            assert!(d.suppress);
            assert!(d.onset_preroll.is_none());
            sample += GATE_FRAME_SAMPLES as u64;
        }
        let snap = gate.snapshot(sample, true, false, false);
        assert_eq!(snap.reason, "playback");
        assert_eq!(snap.suppressed_frames, 10);

        // Playback stops -> hangover stays active for 450 ms (22.5 frames -> 23 frames)
        let stop_sample = sample;
        while sample < stop_sample + PLAYBACK_HANGOVER_SAMPLES {
            let d = gate.process_frame(&echo, sample, false, false, false, &ref_tracker);
            assert!(
                d.suppress,
                "expected hangover suppression at sample {sample}"
            );
            assert!(d.onset_preroll.is_none());
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            gate.snapshot(stop_sample + 320, false, false, false).reason,
            "hangover"
        );

        // After hangover expires: passes through immediately without flushing old frames
        let d = gate.process_frame(&echo, sample, false, false, false, &ref_tracker);
        assert!(!d.suppress);
        assert!(d.onset_preroll.is_none());
        assert_eq!(gate.snapshot(sample, false, false, false).reason, "none");
    }

    #[test]
    fn cue_speech_and_system_tts_are_strictly_protected() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        let wake_ack_echo = tone_frame(2_200); // ~0.067 RMS (above base, below cue threshold)
        let mut sample = 0u64;
        for _ in 0..20 {
            let d = gate.process_frame(&wake_ack_echo, sample, false, true, false, &ref_tracker);
            assert!(d.suppress);
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            gate.snapshot(sample, false, true, false).reason,
            "cue_speech"
        );

        // System TTS suppresses even loud speech for the entire active + 600 ms hangover window.
        let loud = tone_frame(12_000);
        let tts_start = sample;
        for _ in 0..10 {
            let d = gate.process_frame(&loud, sample, false, false, true, &ref_tracker);
            assert!(d.suppress);
            assert!(d.onset_preroll.is_none());
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert_eq!(
            gate.snapshot(sample, false, false, true).reason,
            "system_tts"
        );
        let tts_stop = sample;
        while sample < tts_stop + SYSTEM_TTS_HANGOVER_SAMPLES {
            let d = gate.process_frame(&loud, sample, false, false, false, &ref_tracker);
            assert!(d.suppress, "system TTS hangover must remain muted");
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert!(tts_stop - tts_start == 10 * GATE_FRAME_SAMPLES as u64);
        assert!(
            !gate
                .process_frame(&loud, sample, false, false, false, &ref_tracker)
                .suppress
        );
    }

    #[test]
    fn sustained_near_end_speech_releases_barge_in_with_onset_preroll() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        for _ in 0..12 {
            ref_tracker.record_render_10ms_rms(0.15);
        }
        ref_tracker.record_aec_metrics(40, 18.0);
        let user = tone_frame(6_500); // ~0.198 RMS, clearly above residual echo threshold
        let mut sample = 0u64;
        let mut triggered_at = None;
        let mut preroll_len = 0usize;

        for i in 0..15 {
            let d = gate.process_frame(&user, sample, true, false, false, &ref_tracker);
            if !d.suppress {
                triggered_at = Some(i);
                preroll_len = d.onset_preroll.as_ref().map_or(0, Vec::len);
                break;
            }
            sample += GATE_FRAME_SAMPLES as u64;
        }

        // 200 ms onset = 10th frame (index 9)
        assert_eq!(triggered_at, Some(9));
        assert_eq!(preroll_len, 10 * GATE_FRAME_BYTES);
        let snap = gate.snapshot(sample, true, false, false);
        assert!(snap.barge_in_active);
        assert_eq!(snap.barge_in_count, 1);
        assert_eq!(snap.last_barge_in_reason, "barge_in_near_end_erle");

        // Inter-syllable silence stays open inside the 300 ms hold window.
        let silence = tone_frame(0);
        let d_hold = gate.process_frame(
            &silence,
            sample + GATE_FRAME_SAMPLES as u64,
            true,
            false,
            false,
            &ref_tracker,
        );
        assert!(!d_hold.suppress);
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

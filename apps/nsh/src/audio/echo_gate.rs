//! Sample-clock-driven echo suppression gate with windowed double-talk detection
//! and bounded hold-and-commit onset buffering (never emits silence and backfills later).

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
/// Independent strict hangover after system TTS stops (bypasses software AEC reference).
pub const SYSTEM_TTS_HANGOVER_SAMPLES: u64 = 9_600; // 600 ms @ 16 kHz

/// Near-end RMS floors (normalized 0.0..=1.0).
const CONVERGED_BARGE_IN_RMS: f64 = 0.032; // ~-30 dBFS when AEC3 ERLE >= 8 dB
const CUE_CONVERGED_BARGE_IN_RMS: f64 = 0.050; // ~-26 dBFS during short wake-ack clip
const QUIET_FAR_BARGE_IN_RMS: f64 = 0.035; // active playback queue with near-silent far-end
const BASE_BARGE_IN_RMS: f64 = 0.055; // unconverged / no-ERLE playback
const CUE_SPEECH_BARGE_IN_RMS: f64 = 0.080; // unconverged short wake-ack
const HANGOVER_BARGE_IN_RMS: f64 = 0.055; // hangover tail
const MAX_BARGE_IN_RMS: f64 = 0.240; // cap so very loud playback never blocks shouting barge-in
const FAR_END_ACTIVE_RMS: f64 = 0.005;
const AEC_CONVERGED_ERLE_DB: f64 = 8.0;

/// Windowed onset evidence thresholds (allows 4 Hz syllable troughs ~80-120 ms).
const PLAYBACK_ONSET_VOICED_SAMPLES: u64 = 2_560; // 160 ms voiced within hold window
const CUE_SPEECH_ONSET_VOICED_SAMPLES: u64 = 2_880; // 180 ms voiced within hold window
const HANGOVER_ONSET_VOICED_SAMPLES: u64 = 1_600; // 100 ms voiced within hold window
/// Maximum consecutive sub-threshold gap tolerated inside an active onset candidate.
const MAX_ONSET_SILENCE_GAP_SAMPLES: u64 = 2_560; // 160 ms
/// Sample-based hold-and-commit caps (works identically for 10 ms, 20 ms, or arbitrary chunk sizes).
const PLAYBACK_HOLD_CAP_SAMPLES: usize = 5_760; // 360 ms
const CUE_HOLD_CAP_SAMPLES: usize = 5_760; // 360 ms
const HANGOVER_HOLD_CAP_SAMPLES: usize = 3_840; // 240 ms
/// Hold barge-in open across brief inter-syllable pauses.
const BARGE_IN_HOLD_SAMPLES: u64 = 4_800; // 300 ms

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
}

pub struct EchoGate {
    /// Strict cutoff for system TTS (no software AEC reference). Checked independently first.
    system_tts_hangover_until_sample: u64,
    /// Shared cutoff for software-referenced playback / spoken wake-ack only.
    playback_hangover_until_sample: u64,
    playback_source: PlaybackSource,
    far_end_rms_env: f64,
    /// Peak ERLE observed during single-talk (slowly decays on route change); prevents the classic
    /// double-talk paradox where near-end speech lowers instantaneous ERLE and raises the gate.
    learned_erle_db: f64,
    pending: VecDeque<PendingChunk>,
    pending_total_samples: usize,
    pending_voiced_samples: u64,
    trailing_silence_samples: u64,
    free_bufs: Vec<Vec<u8>>,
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
            playback_hangover_until_sample: 0,
            playback_source: PlaybackSource::None,
            far_end_rms_env: 0.0,
            learned_erle_db: 0.0,
            pending: VecDeque::with_capacity(32),
            pending_total_samples: 0,
            pending_voiced_samples: 0,
            trailing_silence_samples: 0,
            free_bufs: Vec::with_capacity(32),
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

    /// Extend the independent hangover deadline for `source` without clobbering system TTS strictness.
    pub fn note_playback_activity(&mut self, source: PlaybackSource, current_sample: u64) {
        match source {
            PlaybackSource::None => {}
            PlaybackSource::SystemTts => {
                let target = current_sample.saturating_add(SYSTEM_TTS_HANGOVER_SAMPLES);
                self.system_tts_hangover_until_sample =
                    self.system_tts_hangover_until_sample.max(target);
            }
            PlaybackSource::Playback | PlaybackSource::CueSpeech => {
                let expired = current_sample >= self.playback_hangover_until_sample;
                if expired || self.playback_source != PlaybackSource::CueSpeech {
                    self.playback_source = source;
                } else if source == PlaybackSource::CueSpeech {
                    self.playback_source = PlaybackSource::CueSpeech;
                }
                let target = current_sample.saturating_add(PLAYBACK_HANGOVER_SAMPLES);
                self.playback_hangover_until_sample =
                    self.playback_hangover_until_sample.max(target);
            }
        }
    }

    fn expire_stale_playback_source(&mut self, current_sample: u64) {
        if current_sample >= self.playback_hangover_until_sample {
            self.playback_source = PlaybackSource::None;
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
            || playback_active
            || speech_cue_active
            || current_sample < self.playback_hangover_until_sample
    }

    /// Drop any held onset candidates and active barge-in state (keeps valid hangover deadlines).
    /// Returns the number of held samples discarded so callers can advance silence timelines.
    pub fn abort_pending_and_barge_in(&mut self) -> usize {
        let dropped = self.pending_total_samples;
        while let Some(item) = self.pending.pop_front() {
            self.recycle_buf(item.pcm);
        }
        self.pending_total_samples = 0;
        self.pending_voiced_samples = 0;
        self.trailing_silence_samples = 0;
        self.barge_in_active = false;
        self.barge_in_hold_until_sample = 0;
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
        self.trailing_silence_samples = 0;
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
        playback_active: bool,
        speech_cue_active: bool,
        system_tts_active: bool,
        ref_tracker: &EchoRefTracker,
        out: &mut Vec<EmittedChunk>,
    ) {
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

        // 1) Expire stale playback source FIRST, then extend active sources independently.
        self.expire_stale_playback_source(sample_ts);
        if system_tts_active {
            self.note_playback_activity(
                PlaybackSource::SystemTts,
                sample_ts.saturating_add(sample_count as u64),
            );
        }
        if speech_cue_active {
            self.note_playback_activity(
                PlaybackSource::CueSpeech,
                sample_ts.saturating_add(sample_count as u64),
            );
        } else if playback_active {
            self.note_playback_activity(
                PlaybackSource::Playback,
                sample_ts.saturating_add(sample_count as u64),
            );
        }

        // 2) Update far-end energy envelope & delay metrics.
        let delay_ms = ref_tracker.effective_delay_ms();
        let ref_rms_now = ref_tracker.delayed_far_rms();
        let erle_now = ref_tracker.erle_db();
        if !self.barge_in_active && self.pending.is_empty() && erle_now.is_finite() {
            if erle_now >= self.learned_erle_db {
                self.learned_erle_db = erle_now.min(40.0);
            } else if erle_now > 0.0 {
                // Very slow decay so real route degradation eventually lowers confidence,
                // while brief double-talk dips never slam the gate shut.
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

        // 3) Check independent strict system TTS protection FIRST.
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

        // 4) Check software-referenced playback / cue_speech / hangover.
        let pb_active = playback_active || speech_cue_active;
        let in_hangover = !pb_active && sample_ts < self.playback_hangover_until_sample;
        if !pb_active && !in_hangover {
            // Unprotected: release any held candidate in order, then pass current chunk.
            self.flush_pending_into(out, false);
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

        let effective_source = if speech_cue_active {
            PlaybackSource::CueSpeech
        } else if playback_active {
            if self.playback_source == PlaybackSource::CueSpeech {
                PlaybackSource::CueSpeech
            } else {
                PlaybackSource::Playback
            }
        } else {
            self.playback_source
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
            } else {
                if near_rms >= threshold * 0.72 {
                    self.barge_in_hold_until_sample =
                        sample_ts.saturating_add(sample_count as u64 + BARGE_IN_HOLD_SAMPLES);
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

        // 6) Hold-and-commit windowed double-talk detector.
        let voiced = near_rms >= threshold;
        if self.pending.is_empty() && !voiced {
            self.suppressed_frames = self.suppressed_frames.saturating_add(1);
            self.last_suppressed = true;
            self.last_reason = if pb_active {
                effective_source.as_str()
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

        let buf = self.alloc_buf(bytes);
        self.pending.push_back(PendingChunk {
            sample_ts,
            sample_count,
            voiced,
            pcm: buf,
        });
        self.pending_total_samples = self.pending_total_samples.saturating_add(sample_count);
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

        let required = Self::onset_required_samples(effective_source, in_hangover);
        if self.pending_voiced_samples >= required {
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
            // Candidate faded before confirmation: emit paced silence and never flush later.
            self.flush_pending_into(out, true);
            self.last_suppressed = true;
            self.last_reason = if pb_active {
                effective_source.as_str()
            } else {
                "hangover"
            };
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
        // Trim any leading silent frames if the candidate already evicted earlier onset frames.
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

        self.last_suppressed = true;
        self.last_reason = if pb_active {
            effective_source.as_str()
        } else {
            "hangover"
        };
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
        let pb_remaining = self
            .playback_hangover_until_sample
            .saturating_sub(current_sample);
        let hangover_samples = if system_tts_active {
            SYSTEM_TTS_HANGOVER_SAMPLES.max(sys_remaining)
        } else if sys_remaining > 0 {
            sys_remaining.max(pb_remaining)
        } else if playback_active || speech_cue_active {
            PLAYBACK_HANGOVER_SAMPLES.max(pb_remaining)
        } else {
            pb_remaining
        };
        let reason = if system_tts_active {
            "system_tts"
        } else if current_sample < self.system_tts_hangover_until_sample
            || (!(playback_active || speech_cue_active)
                && current_sample < self.playback_hangover_until_sample)
        {
            "hangover"
        } else if speech_cue_active {
            "cue_speech"
        } else if playback_active {
            "playback"
        } else {
            self.last_reason
        };
        EchoGateSnapshot {
            suppressed: self.last_suppressed,
            reason: reason.into(),
            hangover_ms: (hangover_samples / (GATE_SAMPLE_RATE_HZ / 1000)) as u32,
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

    #[test]
    fn suppresses_playback_and_hangover_echo_without_delayed_flush() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        for _ in 0..10 {
            ref_tracker.record_render_10ms_rms(0.25);
        }
        ref_tracker.record_aec_metrics(40, 12.0);
        let echo = tone_frame(900, GATE_FRAME_SAMPLES); // ~0.027 RMS residual
        let mut sample = 0u64;
        let mut emitted = Vec::new();

        for _ in 0..10 {
            gate.process_chunk(
                &echo,
                sample,
                true,
                false,
                false,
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
                false,
                false,
                false,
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
            false,
            false,
            false,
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

        // Reproduction A: Stop system TTS and immediately start regular playback;
        // 600 ms strict window MUST remain muted despite regular playback overlapping.
        gate.process_chunk(&loud, 0, false, false, true, &ref_tracker, &mut emitted);
        gate.note_playback_activity(PlaybackSource::SystemTts, 320);
        let tts_stop = 320u64;
        let mut sample = tts_stop;
        while sample < tts_stop + SYSTEM_TTS_HANGOVER_SAMPLES {
            gate.process_chunk(
                &loud,
                sample,
                true,
                false,
                false,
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

        // Reproduction B: Finish system TTS, wait 10s, then play regular audio and clear;
        // normal barge-in MUST work during the regular playback hangover!
        let mut gate2 = EchoGate::default();
        gate2.note_playback_activity(PlaybackSource::SystemTts, 320);
        let later = 320 + 160_000; // +10 seconds
        gate2.note_playback_activity(PlaybackSource::Playback, later);
        let mut sample2 = later;
        let mut released = false;
        for _ in 0..12 {
            gate2.process_chunk(
                &tone_frame(7_000, GATE_FRAME_SAMPLES),
                sample2,
                false,
                false,
                false,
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
                false,
                true,
                false,
                &ref_tracker,
                &mut emitted,
            );
            all_out.extend(emitted.iter().cloned());
            sample += 160;
        }
        // All 24 chunks (240 ms) emitted strictly once in order with contiguous timestamps.
        assert_eq!(all_out.len(), 24);
        for (i, chunk) in all_out.iter().enumerate() {
            assert_eq!(chunk.sample_ts, (i as u64) * 160);
            assert_eq!(chunk.sample_count, 160);
            assert!(
                !chunk.suppressed,
                "chunk {i} must be preserved without swallowing onset"
            );
        }
    }

    #[test]
    fn abort_and_barge_in_expiry_prevent_cross_mute_leakage() {
        let mut gate = EchoGate::default();
        let ref_tracker = EchoRefTracker::default();
        let cand = tone_frame(3_200, GATE_FRAME_SAMPLES);
        let mut emitted = Vec::new();
        let mut sample = 0u64;
        // Collect 7 frames (< 8 required = 160 ms)
        for _ in 0..7 {
            gate.process_chunk(
                &cand,
                sample,
                true,
                false,
                false,
                &ref_tracker,
                &mut emitted,
            );
            sample += GATE_FRAME_SAMPLES as u64;
        }
        assert!(gate.has_pending());
        // Simulate 1s mute
        let dropped = gate.abort_pending_and_barge_in();
        assert_eq!(dropped, 7 * GATE_FRAME_SAMPLES);
        sample += 16_000;
        gate.note_playback_activity(PlaybackSource::Playback, sample);
        gate.process_chunk(
            &cand,
            sample,
            true,
            false,
            false,
            &ref_tracker,
            &mut emitted,
        );
        assert!(
            emitted.is_empty(),
            "single frame after mute must NOT combine with pre-mute candidate"
        );

        // Now confirm barge-in, then mute 1s, then send one quiet frame -> must NOT renew expired hold.
        for i in 1..10 {
            gate.process_chunk(
                &tone_frame(6_500, GATE_FRAME_SAMPLES),
                sample + i * GATE_FRAME_SAMPLES as u64,
                true,
                false,
                false,
                &ref_tracker,
                &mut emitted,
            );
        }
        assert!(gate.snapshot(sample, true, false, false).barge_in_active);
        let after_mute = sample + 16_000;
        gate.note_playback_activity(PlaybackSource::Playback, after_mute);
        // Discontinuous timestamp automatically clears expired barge-in state.
        gate.process_chunk(
            &tone_frame(1_500, GATE_FRAME_SAMPLES),
            after_mute,
            true,
            false,
            false,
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

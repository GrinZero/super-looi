//! Pre-allocated 2.0-second stereo ring buffer for non-blocking KWS standby DoA snapshots.

use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};

const RING_DURATION_SEC: usize = 2;
const DEFAULT_SAMPLE_RATE: u32 = 48_000;
const MIN_SPEECH_WIN_SEC: f64 = 0.35;
const MAX_SPEECH_WIN_SEC: f64 = 1.40;
const FALLBACK_BACKTRACK_START_SEC: f64 = 1.25;
const FALLBACK_BACKTRACK_END_SEC: f64 = 0.10;

/// Extracted stereo speech window and leading ambient-noise reference window at wake detection.
#[derive(Clone, Debug)]
pub struct WakeWindowSnapshot {
    pub sample_rate: u32,
    pub channels: u32,
    pub speech_ch0: Vec<i16>,
    pub speech_ch1: Vec<i16>,
    pub noise_ch0: Vec<i16>,
    pub used_word_timestamps: bool,
    pub self_playback_active: bool,
}

/// Fixed-capacity stereo ring buffer populated only in `KwsStandby` without heap churn.
pub struct WakeAudioRingBuffer {
    sample_rate: u32,
    channels: u32,
    capacity: usize,
    ch0: Vec<i16>,
    ch1: Vec<i16>,
    write_pos: usize,
    len: usize,
    total_frames: u64,
    kws_stream_start_frame_16k: u64,
    last_playback_active_frame: Option<u64>,
}

impl Default for WakeAudioRingBuffer {
    fn default() -> Self {
        Self::new(DEFAULT_SAMPLE_RATE, 2)
    }
}

impl WakeAudioRingBuffer {
    pub fn new(sample_rate: u32, channels: u32) -> Self {
        let rate = sample_rate.max(8_000);
        let cap = (rate as usize) * RING_DURATION_SEC;
        Self {
            sample_rate: rate,
            channels: channels.max(1),
            capacity: cap,
            ch0: vec![0i16; cap],
            ch1: vec![0i16; cap],
            write_pos: 0,
            len: 0,
            total_frames: 0,
            kws_stream_start_frame_16k: 0,
            last_playback_active_frame: None,
        }
    }

    pub fn configure(&mut self, sample_rate: u32, channels: u32) {
        let rate = sample_rate.max(8_000);
        let cap = (rate as usize) * RING_DURATION_SEC;
        if self.sample_rate != rate || self.capacity != cap {
            self.ch0.resize(cap, 0);
            self.ch1.resize(cap, 0);
            self.sample_rate = rate;
            self.capacity = cap;
        }
        self.channels = channels.max(1);
        self.clear();
    }

    pub fn clear(&mut self) {
        self.ch0.fill(0);
        self.ch1.fill(0);
        self.write_pos = 0;
        self.len = 0;
        self.total_frames = 0;
        self.last_playback_active_frame = None;
    }

    pub fn set_kws_stream_start(&mut self, start_16k: u64) {
        self.kws_stream_start_frame_16k = start_16k;
    }

    pub fn kws_stream_start(&self) -> u64 {
        self.kws_stream_start_frame_16k
    }

    /// Append interleaved samples into the pre-allocated ring without allocating.
    pub fn push_interleaved(
        &mut self,
        interleaved: &[i16],
        channels: usize,
        playback_active: bool,
    ) {
        if channels == 0 || interleaved.len() < channels || self.capacity == 0 {
            return;
        }
        if channels as u32 != self.channels {
            self.channels = channels as u32;
        }
        for frame in interleaved.chunks_exact(channels) {
            let s0 = frame[0];
            let s1 = if channels >= 2 { frame[1] } else { s0 };
            self.ch0[self.write_pos] = s0;
            self.ch1[self.write_pos] = s1;
            self.write_pos += 1;
            if self.write_pos == self.capacity {
                self.write_pos = 0;
            }
            if self.len < self.capacity {
                self.len += 1;
            }
            self.total_frames = self.total_frames.wrapping_add(1);
        }
        if playback_active {
            self.last_playback_active_frame = Some(self.total_frames);
        }
    }

    fn oldest_frame(&self) -> u64 {
        self.total_frames.saturating_sub(self.len as u64)
    }

    fn read_range(&self, start_frame: u64, end_frame: u64) -> (Vec<i16>, Vec<i16>) {
        let oldest = self.oldest_frame();
        let clamped_start = start_frame.max(oldest).min(self.total_frames);
        let clamped_end = end_frame.max(clamped_start).min(self.total_frames);
        let count = (clamped_end - clamped_start) as usize;
        if count == 0 || self.capacity == 0 {
            return (Vec::new(), Vec::new());
        }
        let mut out0 = Vec::with_capacity(count);
        let mut out1 = Vec::with_capacity(count);
        let offset_from_oldest = (clamped_start - oldest) as usize;
        let oldest_idx = if self.len < self.capacity {
            0
        } else {
            self.write_pos
        };
        let start_idx = (oldest_idx + offset_from_oldest) % self.capacity;
        let first_len = count.min(self.capacity - start_idx);
        let second_len = count - first_len;
        out0.extend_from_slice(&self.ch0[start_idx..start_idx + first_len]);
        out1.extend_from_slice(&self.ch1[start_idx..start_idx + first_len]);
        if second_len > 0 {
            out0.extend_from_slice(&self.ch0[..second_len]);
            out1.extend_from_slice(&self.ch1[..second_len]);
        }
        (out0, out1)
    }

    /// Extract wake-word window and leading ambient-noise window using KWS timestamps with energy fallback.
    pub fn extract_wake_window(
        &self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
    ) -> WakeWindowSnapshot {
        let trigger_frame = self.total_frames;
        let rate = f64::from(self.sample_rate);
        let kws_elapsed_sec =
            current_16k_samples.saturating_sub(self.kws_stream_start_frame_16k) as f64 / 16_000.0;

        let valid_ts = match (kw_start_sec, kw_end_sec) {
            (Some(s), Some(e))
                if s.is_finite()
                    && e.is_finite()
                    && s >= 0.0
                    && e >= s
                    && f64::from(s) <= kws_elapsed_sec + 0.5 =>
            {
                let start_ago_sec = (kws_elapsed_sec - f64::from(s)).clamp(0.05, 1.90);
                let end_ago_sec = (kws_elapsed_sec - f64::from(e)).clamp(0.0, start_ago_sec);
                let mut sp_start_ago = start_ago_sec + 0.05;
                let mut sp_end_ago = (end_ago_sec - 0.05).max(0.0);
                let mut dur = sp_start_ago - sp_end_ago;
                if dur < MIN_SPEECH_WIN_SEC {
                    let expand = MIN_SPEECH_WIN_SEC - dur;
                    sp_start_ago = (sp_start_ago + expand * 0.65).min(1.90);
                    sp_end_ago = (sp_end_ago - expand * 0.35).max(0.0);
                    dur = sp_start_ago - sp_end_ago;
                }
                if dur > MAX_SPEECH_WIN_SEC {
                    sp_start_ago = sp_end_ago + MAX_SPEECH_WIN_SEC;
                }
                let speech_start =
                    trigger_frame.saturating_sub((sp_start_ago * rate).round() as u64);
                let speech_end = trigger_frame.saturating_sub((sp_end_ago * rate).round() as u64);
                let noise_start_ago = (start_ago_sec + 0.70).min(1.98);
                let noise_end_ago = (start_ago_sec + 0.15).min(noise_start_ago);
                let noise_start =
                    trigger_frame.saturating_sub((noise_start_ago * rate).round() as u64);
                let noise_end = trigger_frame.saturating_sub((noise_end_ago * rate).round() as u64);
                Some((speech_start, speech_end, noise_start, noise_end))
            }
            _ => None,
        };

        let (speech_start, speech_end, noise_start, noise_end, used_word_timestamps) =
            if let Some((ss, se, ns, ne)) = valid_ts {
                (ss, se, ns, ne, true)
            } else {
                let ss = trigger_frame
                    .saturating_sub((FALLBACK_BACKTRACK_START_SEC * rate).round() as u64);
                let se = trigger_frame
                    .saturating_sub((FALLBACK_BACKTRACK_END_SEC * rate).round() as u64);
                let ns = trigger_frame.saturating_sub((1.95 * rate).round() as u64);
                let ne = trigger_frame.saturating_sub((1.30 * rate).round() as u64);
                (ss, se, ns, ne, false)
            };

        let (speech_ch0, speech_ch1) = self.read_range(speech_start, speech_end);
        let (noise_ch0, _) = self.read_range(noise_start, noise_end);
        let self_playback_active = self
            .last_playback_active_frame
            .is_some_and(|frame| frame >= speech_start && frame <= speech_end);

        WakeWindowSnapshot {
            sample_rate: self.sample_rate,
            channels: self.channels,
            speech_ch0,
            speech_ch1,
            noise_ch0,
            used_word_timestamps,
            self_playback_active,
        }
    }
}

/// Lock-separated stereo ring handle so audio tap callbacks never contend with `SharedAudio`.
pub struct SharedWakeRing {
    ring: Mutex<WakeAudioRingBuffer>,
    record_enabled: AtomicBool,
    suppressed: AtomicBool,
    playback_active: AtomicBool,
}

impl Default for SharedWakeRing {
    fn default() -> Self {
        Self {
            ring: Mutex::new(WakeAudioRingBuffer::default()),
            record_enabled: AtomicBool::new(false),
            suppressed: AtomicBool::new(false),
            playback_active: AtomicBool::new(false),
        }
    }
}

impl SharedWakeRing {
    pub fn set_record_enabled(&self, enabled: bool) {
        self.record_enabled.store(enabled, Ordering::Release);
    }

    pub fn set_suppressed(&self, suppressed: bool) {
        self.suppressed.store(suppressed, Ordering::Release);
    }

    pub fn set_playback_active(&self, active: bool) {
        self.playback_active.store(active, Ordering::Release);
    }

    pub fn should_record(&self) -> bool {
        self.record_enabled.load(Ordering::Acquire) && !self.suppressed.load(Ordering::Acquire)
    }

    pub fn push_if_enabled(&self, interleaved: &[i16], channels: usize) {
        if !self.should_record() {
            return;
        }
        let playback = self.playback_active.load(Ordering::Acquire);
        if let Ok(mut ring) = self.ring.lock() {
            ring.push_interleaved(interleaved, channels, playback);
        }
    }

    pub fn configure(&self, sample_rate: u32, channels: u32) {
        if let Ok(mut ring) = self.ring.lock() {
            ring.configure(sample_rate, channels);
        }
    }

    pub fn clear(&self) {
        if let Ok(mut ring) = self.ring.lock() {
            ring.clear();
        }
    }

    pub fn set_kws_stream_start(&self, start_16k: u64) {
        if let Ok(mut ring) = self.ring.lock() {
            ring.set_kws_stream_start(start_16k);
        }
    }

    pub fn extract_wake_window(
        &self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
    ) -> WakeWindowSnapshot {
        let ring = self.ring.lock().unwrap_or_else(|e| e.into_inner());
        ring.extract_wake_window(kw_start_sec, kw_end_sec, current_16k_samples)
    }
}

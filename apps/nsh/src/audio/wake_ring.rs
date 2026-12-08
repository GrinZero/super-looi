//! Pre-allocated 2.0-second stereo ring buffer for non-blocking KWS standby DoA snapshots.

use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU32, Ordering},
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
    pub ambient_noise_floor_rms: Option<f64>,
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
    noise_floor_rms: Option<f64>,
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
            noise_floor_rms: None,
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
        self.noise_floor_rms = None;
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
        } else {
            // Continuously track standby room noise floor (same asymmetric tracker as Phase-0).
            let sub_step = ((self.sample_rate / 50) as usize).max(160);
            let frames = interleaved.len() / channels;
            let mut idx = 0usize;
            while idx < frames {
                let take = (frames - idx).min(sub_step);
                let mut sub_e = 0.0;
                for f in 0..take {
                    let s = f64::from(interleaved[(idx + f) * channels]) / 32768.0;
                    sub_e += s * s;
                }
                let sub_rms = (sub_e / (take as f64)).sqrt();
                if sub_rms > 1e-6 {
                    self.noise_floor_rms = Some(match self.noise_floor_rms {
                        Some(prev) if sub_rms < prev => 0.55 * prev + 0.45 * sub_rms,
                        Some(prev) => 0.995 * prev + 0.005 * sub_rms,
                        None => sub_rms,
                    });
                }
                idx += take;
            }
        }
    }

    fn range_peak_rms(&self, start_frame: u64, end_frame: u64) -> f64 {
        let oldest = self.oldest_frame();
        let clamped_start = start_frame.max(oldest).min(self.total_frames);
        let clamped_end = end_frame.max(clamped_start).min(self.total_frames);
        let count = (clamped_end - clamped_start) as usize;
        if count == 0 || self.capacity == 0 {
            return 0.0;
        }
        let step = ((self.sample_rate / 50) as usize).max(160);
        let offset_from_oldest = (clamped_start - oldest) as usize;
        let oldest_idx = if self.len < self.capacity {
            0
        } else {
            self.write_pos
        };
        let mut peak = 0.0_f64;
        let mut pos = 0usize;
        while pos < count {
            let take = (count - pos).min(step);
            let mut e = 0.0;
            for k in 0..take {
                let ring_idx = (oldest_idx + offset_from_oldest + pos + k) % self.capacity;
                let s = f64::from(self.ch0[ring_idx]) / 32768.0;
                e += s * s;
            }
            let rms = (e / (take as f64)).sqrt();
            if rms > peak {
                peak = rms;
            }
            pos += take;
        }
        peak
    }

    fn oldest_frame(&self) -> u64 {
        self.total_frames.saturating_sub(self.len as u64)
    }

    fn read_range_into(
        &self,
        start_frame: u64,
        end_frame: u64,
        out0: &mut Vec<i16>,
        mut out1: Option<&mut Vec<i16>>,
    ) {
        out0.clear();
        if let Some(ref mut buf1) = out1 {
            buf1.clear();
        }
        let oldest = self.oldest_frame();
        let clamped_start = start_frame.max(oldest).min(self.total_frames);
        let clamped_end = end_frame.max(clamped_start).min(self.total_frames);
        let count = (clamped_end - clamped_start) as usize;
        if count == 0 || self.capacity == 0 {
            return;
        }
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
        if let Some(ref mut buf1) = out1 {
            buf1.extend_from_slice(&self.ch1[start_idx..start_idx + first_len]);
        }
        if second_len > 0 {
            out0.extend_from_slice(&self.ch0[..second_len]);
            if let Some(ref mut buf1) = out1 {
                buf1.extend_from_slice(&self.ch1[..second_len]);
            }
        }
    }

    /// Copy raw integer wake-word and ambient-noise slices into pre-allocated `out` without extra work under lock.
    pub fn extract_wake_window_into(
        &self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
        out: &mut WakeWindowSnapshot,
    ) {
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

        let fb_ss =
            trigger_frame.saturating_sub((FALLBACK_BACKTRACK_START_SEC * rate).round() as u64);
        let fb_se =
            trigger_frame.saturating_sub((FALLBACK_BACKTRACK_END_SEC * rate).round() as u64);
        let fb_ns = trigger_frame.saturating_sub((1.95 * rate).round() as u64);
        let fb_ne = trigger_frame.saturating_sub((1.30 * rate).round() as u64);

        let (speech_start, speech_end, noise_start, noise_end, used_word_timestamps) =
            if let Some((ss, se, ns, ne)) = valid_ts {
                // Verify that the KWS timestamp window actually covers the wake-word speech energy;
                // if KWS token timestamps drifted onto post-speech silence, fall back to the 1.25 s tail.
                let ts_peak = self.range_peak_rms(ss, se);
                let tail_peak = self.range_peak_rms(fb_ss, trigger_frame);
                if tail_peak > 1e-3 && ts_peak < tail_peak * 0.55 {
                    (fb_ss, trigger_frame, fb_ns, fb_ne, false)
                } else {
                    (ss, se, ns, ne, true)
                }
            } else {
                (fb_ss, fb_se, fb_ns, fb_ne, false)
            };

        self.read_range_into(
            speech_start,
            speech_end,
            &mut out.speech_ch0,
            Some(&mut out.speech_ch1),
        );
        self.read_range_into(noise_start, noise_end, &mut out.noise_ch0, None);
        out.sample_rate = self.sample_rate;
        out.channels = self.channels;
        out.ambient_noise_floor_rms = self.noise_floor_rms;
        out.used_word_timestamps = used_word_timestamps;
        out.self_playback_active = self
            .last_playback_active_frame
            .is_some_and(|frame| frame >= speech_start && frame <= speech_end);
    }

    /// Extract wake-word window and leading ambient-noise window using KWS timestamps with energy fallback.
    pub fn extract_wake_window(
        &self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
    ) -> WakeWindowSnapshot {
        let mut out = WakeWindowSnapshot {
            sample_rate: self.sample_rate,
            channels: self.channels,
            speech_ch0: Vec::with_capacity(self.capacity),
            speech_ch1: Vec::with_capacity(self.capacity),
            noise_ch0: Vec::with_capacity(self.capacity),
            ambient_noise_floor_rms: None,
            used_word_timestamps: false,
            self_playback_active: false,
        };
        self.extract_wake_window_into(kw_start_sec, kw_end_sec, current_16k_samples, &mut out);
        out
    }

    /// Extract wake window using the current model origin FIRST, then advance origin for the next epoch.
    #[cfg_attr(
        not(any(target_os = "ios", target_os = "android", test)),
        allow(dead_code)
    )]
    pub fn extract_wake_window_and_set_origin(
        &mut self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
        next_origin_16k: u64,
    ) -> WakeWindowSnapshot {
        let snap = self.extract_wake_window(kw_start_sec, kw_end_sec, current_16k_samples);
        self.set_kws_stream_start(next_origin_16k);
        snap
    }
}

/// Lock-separated stereo ring handle so audio tap callbacks never contend with `SharedAudio`.
pub struct SharedWakeRing {
    ring: Mutex<WakeAudioRingBuffer>,
    sample_rate: AtomicU32,
    record_enabled: AtomicBool,
    suppressed: AtomicBool,
    playback_active: AtomicBool,
}

impl Default for SharedWakeRing {
    fn default() -> Self {
        Self {
            ring: Mutex::new(WakeAudioRingBuffer::default()),
            sample_rate: AtomicU32::new(DEFAULT_SAMPLE_RATE),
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

    /// Non-blocking write for real-time audio callbacks: drops frame rather than stalling on snapshot lock.
    pub fn push_if_enabled(&self, interleaved: &[i16], channels: usize) {
        if !self.should_record() {
            return;
        }
        let playback = self.playback_active.load(Ordering::Acquire);
        if let Ok(mut ring) = self.ring.try_lock() {
            ring.push_interleaved(interleaved, channels, playback);
        }
    }

    pub fn configure(&self, sample_rate: u32, channels: u32) {
        let rate = sample_rate.max(8_000);
        self.sample_rate.store(rate, Ordering::Release);
        if let Ok(mut ring) = self.ring.lock() {
            ring.configure(rate, channels);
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

    fn prealloc_snapshot(&self) -> WakeWindowSnapshot {
        let rate = self.sample_rate.load(Ordering::Acquire).max(8_000) as usize;
        let cap = rate * RING_DURATION_SEC;
        WakeWindowSnapshot {
            sample_rate: rate as u32,
            channels: 2,
            speech_ch0: Vec::with_capacity(cap),
            speech_ch1: Vec::with_capacity(cap),
            noise_ch0: Vec::with_capacity(cap),
            ambient_noise_floor_rms: None,
            used_word_timestamps: false,
            self_playback_active: false,
        }
    }

    #[cfg_attr(
        not(any(target_os = "ios", target_os = "android", test)),
        allow(dead_code)
    )]
    pub fn extract_wake_window(
        &self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
    ) -> WakeWindowSnapshot {
        let mut snap = self.prealloc_snapshot();
        let ring = self.ring.lock().unwrap_or_else(|e| e.into_inner());
        ring.extract_wake_window_into(kw_start_sec, kw_end_sec, current_16k_samples, &mut snap);
        snap
    }

    /// Atomically extract snapshot with pre-allocated storage using current origin, then set next origin.
    pub fn extract_wake_window_and_set_origin(
        &self,
        kw_start_sec: Option<f32>,
        kw_end_sec: Option<f32>,
        current_16k_samples: u64,
        next_origin_16k: u64,
    ) -> WakeWindowSnapshot {
        let mut snap = self.prealloc_snapshot();
        let mut ring = self.ring.lock().unwrap_or_else(|e| e.into_inner());
        ring.extract_wake_window_into(kw_start_sec, kw_end_sec, current_16k_samples, &mut snap);
        ring.set_kws_stream_start(next_origin_16k);
        snap
    }

    #[cfg(test)]
    pub(super) fn lock_for_test(&self) -> std::sync::MutexGuard<'_, WakeAudioRingBuffer> {
        self.ring.lock().unwrap_or_else(|e| e.into_inner())
    }
}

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
pub const MONO_REWIND_SAMPLE_RATE: usize = 16_000;
pub const MONO_REWIND_DURATION_SEC: usize = 16;
pub const MONO_REWIND_CAPACITY_SAMPLES: usize = MONO_REWIND_SAMPLE_RATE * MONO_REWIND_DURATION_SEC; // 256_000 = 512 KiB
pub const MONO_PACKET_SAMPLES_16K: usize = 320; // 20 ms @ 16 kHz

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

/// Pre-allocated 16s (512 KiB @ 16 kHz mono) single-writer multi-reader rewind ring.
///
/// Fed unconditionally from `AudioBuffers::captured()` across 1-mic, stereo, iOS Simulator,
/// `KwsStandby`, `RealtimeCapture`, and `CascadedCall` modes. Never cleared on `switch_mode`.
pub struct MonoRewindRing16k {
    capacity: usize,
    samples: Vec<i16>,
    write_pos: usize,
    len: usize,
    total_samples_16k: u64,
}

impl Default for MonoRewindRing16k {
    fn default() -> Self {
        Self::new(MONO_REWIND_CAPACITY_SAMPLES)
    }
}

impl MonoRewindRing16k {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(MONO_PACKET_SAMPLES_16K);
        Self {
            capacity: cap,
            samples: vec![0i16; cap],
            write_pos: 0,
            len: 0,
            total_samples_16k: 0,
        }
    }

    pub fn clear(&mut self) {
        self.samples.fill(0);
        self.write_pos = 0;
        self.len = 0;
        self.total_samples_16k = 0;
    }

    #[inline]
    pub fn total_samples_16k(&self) -> u64 {
        self.total_samples_16k
    }

    #[inline]
    pub fn oldest_sample_16k(&self) -> u64 {
        self.total_samples_16k.saturating_sub(self.len as u64)
    }

    #[inline]
    pub fn push_sample(&mut self, s: i16) {
        self.samples[self.write_pos] = s;
        self.write_pos += 1;
        if self.write_pos == self.capacity {
            self.write_pos = 0;
        }
        if self.len < self.capacity {
            self.len += 1;
        }
        self.total_samples_16k = self.total_samples_16k.wrapping_add(1);
    }

    pub fn push_pcm16_le(&mut self, bytes: &[u8]) {
        for pair in bytes.chunks_exact(2) {
            self.push_sample(i16::from_le_bytes([pair[0], pair[1]]));
        }
    }

    pub fn push_silence(&mut self, count: usize) {
        for _ in 0..count {
            self.push_sample(0);
        }
    }

    /// Overwrite the trailing `bytes.len() / 2` samples in place without altering ring indices.
    /// Used to restore confirmed near-end barge-in onset without creating a delayed burst.
    pub fn overwrite_recent_pcm16_le(&mut self, bytes: &[u8]) {
        let count = bytes.len() / 2;
        if count == 0 || self.len == 0 || self.capacity == 0 {
            return;
        }
        let apply = count.min(self.len);
        let skip_samples = count - apply;
        let start_pos = (self.write_pos + self.capacity - apply) % self.capacity;
        for (i, pair) in bytes[skip_samples * 2..].chunks_exact(2).enumerate() {
            let idx = (start_pos + i) % self.capacity;
            self.samples[idx] = i16::from_le_bytes([pair[0], pair[1]]);
        }
    }

    pub fn read_samples_range(&self, from_sample_16k: u64, to_sample_16k: u64) -> (u64, Vec<i16>) {
        let oldest = self.oldest_sample_16k();
        let clamped_start = from_sample_16k.max(oldest).min(self.total_samples_16k);
        let clamped_end = to_sample_16k.max(clamped_start).min(self.total_samples_16k);
        let count = (clamped_end - clamped_start) as usize;
        if count == 0 || self.capacity == 0 {
            return (clamped_start, Vec::new());
        }
        let mut out = Vec::with_capacity(count);
        let offset_from_oldest = (clamped_start - oldest) as usize;
        let oldest_idx = if self.len < self.capacity {
            0
        } else {
            self.write_pos
        };
        let start_idx = (oldest_idx + offset_from_oldest) % self.capacity;
        let first_len = count.min(self.capacity - start_idx);
        let second_len = count - first_len;
        out.extend_from_slice(&self.samples[start_idx..start_idx + first_len]);
        if second_len > 0 {
            out.extend_from_slice(&self.samples[..second_len]);
        }
        (clamped_start, out)
    }

    /// Slices complete 20ms (320-sample / 640-byte) mono PCM16LE packets starting at `from_sample_16k`.
    pub fn slice_packets_20ms(&self, from_sample_16k: u64) -> Vec<(Vec<u8>, u64)> {
        let (actual_start, samples) =
            self.read_samples_range(from_sample_16k, self.total_samples_16k);
        let mut packets = Vec::with_capacity(samples.len() / MONO_PACKET_SAMPLES_16K);
        let mut offset_samples = 0u64;
        for chunk in samples.chunks_exact(MONO_PACKET_SAMPLES_16K) {
            let mut bytes = Vec::with_capacity(MONO_PACKET_SAMPLES_16K * 2);
            for &s in chunk {
                bytes.extend_from_slice(&s.to_le_bytes());
            }
            packets.push((bytes, actual_start + offset_samples));
            offset_samples += MONO_PACKET_SAMPLES_16K as u64;
        }
        packets
    }
}

/// Lock-separated dual-view ring handle:
/// - 2.0s stereo DoA window (`ring`), cleared on standby resets/disable;
/// - 16s mono 16kHz rewind ring (`mono_rewind`), preserved across `switch_mode` wake handoffs.
pub struct SharedWakeRing {
    ring: Mutex<WakeAudioRingBuffer>,
    mono_rewind: Mutex<MonoRewindRing16k>,
    sample_rate: AtomicU32,
    record_enabled: AtomicBool,
    suppressed: AtomicBool,
    playback_active: AtomicBool,
}

impl Default for SharedWakeRing {
    fn default() -> Self {
        Self {
            ring: Mutex::new(WakeAudioRingBuffer::default()),
            mono_rewind: Mutex::new(MonoRewindRing16k::default()),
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

    /// Feed 16 kHz mono PCM16LE into the 16s rewind ring (called from `AudioBuffers::captured`).
    pub fn push_mono_16k_le(&self, bytes: &[u8]) {
        if let Ok(mut mono) = self.mono_rewind.lock() {
            mono.push_pcm16_le(bytes);
        }
    }

    /// Advance 16s rewind timeline with silence during muted/suppressed windows so sample indices stay aligned.
    pub fn push_mono_16k_silence(&self, sample_count: usize) {
        if let Ok(mut mono) = self.mono_rewind.lock() {
            mono.push_silence(sample_count);
        }
    }

    /// Restore confirmed near-end onset samples in place over the trailing silenced window.
    pub fn overwrite_recent_mono_16k_le(&self, bytes: &[u8]) {
        if let Ok(mut mono) = self.mono_rewind.lock() {
            mono.overwrite_recent_pcm16_le(bytes);
        }
    }

    pub fn mono_total_samples_16k(&self) -> u64 {
        self.mono_rewind
            .lock()
            .map(|m| m.total_samples_16k())
            .unwrap_or(0)
    }

    pub fn read_mono_16k_range(&self, from_sample_16k: u64, to_sample_16k: u64) -> (u64, Vec<i16>) {
        self.mono_rewind
            .lock()
            .map(|m| m.read_samples_range(from_sample_16k, to_sample_16k))
            .unwrap_or((from_sample_16k, Vec::new()))
    }

    pub fn take_mono_rewind_packets_20ms(&self, from_sample_16k: u64) -> Vec<(Vec<u8>, u64)> {
        self.mono_rewind
            .lock()
            .map(|m| m.slice_packets_20ms(from_sample_16k))
            .unwrap_or_default()
    }

    pub fn configure(&self, sample_rate: u32, channels: u32) {
        let rate = sample_rate.max(8_000);
        self.sample_rate.store(rate, Ordering::Release);
        if let Ok(mut ring) = self.ring.lock() {
            ring.configure(rate, channels);
        }
    }

    /// Clears ONLY the 2.0s stereo DoA window; preserves the 16s mono rewind ring across wake transitions.
    pub fn clear(&self) {
        if let Ok(mut ring) = self.ring.lock() {
            ring.clear();
        }
    }

    #[allow(dead_code)]
    pub fn clear_all(&self) {
        self.clear();
        if let Ok(mut mono) = self.mono_rewind.lock() {
            mono.clear();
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

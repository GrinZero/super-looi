#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(super) struct AudioBuffers {
    capture: VecDeque<(Vec<u8>, u64)>,
    partial: Vec<u8>,
    playback: VecDeque<i16>,
    captured_samples: u64,
    dropped_packets: u32,
    pending_samples: usize,
    cue_pending_samples: usize,
    cue_queued_samples: usize,
    generation: u64,
    muted: bool,
    error: String,
    error_code: String,
    mode: CaptureMode,
    kws_queue: VecDeque<(Vec<u8>, u64)>,
    kws_epoch: u64,
    kws_notify: Arc<Condvar>,
    retired: bool,
    wake_seq: u32,
    detected_wake_word: Option<String>,
    detected_wake_seq: Option<u32>,
    detected_wake_doa: Option<WakeDoaSnapshot>,
    detected_wake_doa_seq: Option<u32>,
    suppress_until_sample: u64,
    gate_queue: VecDeque<Vec<u8>>,
    gate_epoch: u64,
    gate_notify: Arc<Condvar>,
    cascaded_events: VecDeque<CascadedAudioEvent>,
    pub(super) system_tts_speaking: bool,
    pub(super) wake_doa_enabled: bool,
    pub(super) doa_available: bool,
    pub(super) doa_degrade_code: String,
    pub(super) doa_degrade_reason: String,
    pub(super) mic_geometry: doa::MicArrayGeometry,
    pub(super) wake_ring: Arc<wake_ring::SharedWakeRing>,
    pub(super) kws_stream_start_16k: u64,
}

impl Default for AudioBuffers {
    fn default() -> Self {
        Self {
            capture: VecDeque::with_capacity(pcm::MAX_CAPTURE_PACKETS),
            partial: Vec::with_capacity(2048),
            playback: VecDeque::new(),
            captured_samples: 0,
            dropped_packets: 0,
            pending_samples: 0,
            cue_pending_samples: 0,
            cue_queued_samples: 0,
            generation: 0,
            muted: false,
            error: String::new(),
            error_code: String::new(),
            mode: CaptureMode::RealtimeCapture,
            kws_queue: VecDeque::with_capacity(MAX_KWS_CHUNKS),
            kws_epoch: 0,
            kws_notify: Arc::new(Condvar::new()),
            retired: false,
            wake_seq: 0,
            detected_wake_word: None,
            detected_wake_seq: None,
            detected_wake_doa: None,
            detected_wake_doa_seq: None,
            suppress_until_sample: 0,
            gate_queue: VecDeque::with_capacity(MAX_GATE_CHUNKS),
            gate_epoch: 0,
            gate_notify: Arc::new(Condvar::new()),
            cascaded_events: VecDeque::with_capacity(MAX_CASCADED_EVENTS),
            system_tts_speaking: false,
            wake_doa_enabled: true,
            doa_available: false,
            doa_degrade_code: String::new(),
            doa_degrade_reason: String::new(),
            mic_geometry: doa::MicArrayGeometry::default(),
            wake_ring: Arc::new(wake_ring::SharedWakeRing::default()),
            kws_stream_start_16k: 0,
        }
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
impl AudioBuffers {
    pub(super) fn sync_wake_ring_flags(&self) {
        let rec = self.wake_doa_enabled
            && self.doa_available
            && self.mode == CaptureMode::KwsStandby
            && !self.muted
            && self.error.is_empty();
        self.wake_ring.set_record_enabled(rec);
        self.wake_ring
            .set_suppressed(self.captured_samples < self.suppress_until_sample);
        let playback = self.pending_samples > self.cue_pending_samples || self.system_tts_speaking;
        self.wake_ring.set_playback_active(playback);
    }

    pub(super) fn push_cascaded_event(&mut self, ev: CascadedAudioEvent) {
        if self.cascaded_events.len() == MAX_CASCADED_EVENTS {
            self.cascaded_events.pop_front();
        }
        self.cascaded_events.push_back(ev);
    }
    fn switch_mode(&mut self, next: CaptureMode) {
        self.mode = next;
        self.muted = false;
        self.capture.clear();
        self.partial.clear();
        self.kws_queue.clear();
        self.gate_queue.clear();
        self.cascaded_events.clear();
        self.detected_wake_word = None;
        self.detected_wake_seq = None;
        if next == CaptureMode::KwsStandby {
            self.detected_wake_doa = None;
            self.detected_wake_doa_seq = None;
        }
        self.kws_epoch = self.kws_epoch.wrapping_add(1);
        self.gate_epoch = self.gate_epoch.wrapping_add(1);
        self.suppress_until_sample = self.captured_samples + 2400;
        self.kws_stream_start_16k = self.suppress_until_sample;
        self.wake_ring.clear();
        self.wake_ring
            .set_kws_stream_start(self.kws_stream_start_16k);
        self.sync_wake_ring_flags();
        self.kws_notify.notify_one();
        self.gate_notify.notify_one();
    }
    pub(super) fn configure_stereo_doa(
        &mut self,
        sample_rate: u32,
        channels: u32,
        doa_available: bool,
        geometry: doa::MicArrayGeometry,
        degrade_code: String,
        degrade_reason: String,
    ) {
        self.doa_available = doa_available;
        self.mic_geometry = geometry;
        self.doa_degrade_code = degrade_code;
        self.doa_degrade_reason = degrade_reason;
        self.wake_ring.configure(sample_rate, channels);
        self.wake_ring
            .set_kws_stream_start(self.kws_stream_start_16k);
        self.sync_wake_ring_flags();
    }
    fn captured(&mut self, bytes: &[u8]) {
        if bytes.is_empty() || !self.error.is_empty() {
            return;
        }
        if self.muted || self.captured_samples < self.suppress_until_sample {
            let had_gate = !self.gate_queue.is_empty();
            self.partial.clear();
            self.kws_queue.clear();
            self.gate_queue.clear();
            self.kws_epoch = self.kws_epoch.wrapping_add(1);
            self.gate_epoch = self.gate_epoch.wrapping_add(1);
            if had_gate {
                self.gate_notify.notify_one();
            }
            self.captured_samples += (bytes.len() / 2) as u64;
            self.sync_wake_ring_flags();
            return;
        }
        if self.mode == CaptureMode::KwsStandby {
            let chunk_start_16k = self.captured_samples;
            self.captured_samples += (bytes.len() / 2) as u64;
            if self.kws_queue.len() == MAX_KWS_CHUNKS {
                self.kws_queue.clear();
                self.kws_epoch = self.kws_epoch.wrapping_add(1);
            }
            self.kws_queue.push_back((bytes.to_vec(), chunk_start_16k));
            self.sync_wake_ring_flags();
            self.kws_notify.notify_one();
            return;
        }
        if self.mode == CaptureMode::CascadedCall {
            self.captured_samples += (bytes.len() / 2) as u64;
            if self.gate_queue.len() == MAX_GATE_CHUNKS {
                self.gate_queue.pop_front();
            }
            self.gate_queue.push_back(bytes.to_vec());
            self.gate_notify.notify_one();
            return;
        }
        self.partial.extend_from_slice(bytes);
        while self.partial.len() >= pcm::PACKET_SAMPLES * 2 {
            let packet: Vec<u8> = self.partial.drain(..pcm::PACKET_SAMPLES * 2).collect();
            if self.capture.len() == pcm::MAX_CAPTURE_PACKETS {
                self.capture.pop_front();
                self.dropped_packets += 1;
            }
            self.capture.push_back((packet, self.captured_samples));
            self.captured_samples += pcm::PACKET_SAMPLES as u64;
        }
    }
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    fn fail(&mut self, code: &str, error: &str) {
        if !self.error.is_empty() {
            return;
        }
        self.error = error.into();
        self.error_code = code.into();
        self.capture.clear();
        self.partial.clear();
        self.clear_playback();
        self.sync_wake_ring_flags();
    }

    fn clear_playback(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.playback.clear();
        self.pending_samples = 0;
        self.cue_pending_samples = 0;
        self.cue_queued_samples = 0;
        self.sync_wake_ring_flags();
    }
}

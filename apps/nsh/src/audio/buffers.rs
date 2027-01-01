const PARTIAL_PREALLOC_BYTES: usize = (32_768 * 2 + 1 + 160) * 2;
const KWS_CHUNK_PREALLOC_BYTES: usize = 8_192;
const GATE_CHUNK_PREALLOC_BYTES: usize = 4_096;
const FASTPATH_CHUNK_PREALLOC_BYTES: usize = 4_096;
pub(super) const MAX_FASTPATH_CHUNKS: usize = 100;
pub(super) const MAX_FASTPATH_EVENTS: usize = 128;
pub(super) const MAX_FASTPATH_HOLD_SAMPLES: u64 = 16_000; // <= 1000ms @ 16 kHz
pub(super) const WAKE_REWIND_PRE_ROLL_SAMPLES: u64 = 4_800; // 300ms @ 16 kHz
const ZERO_PACKET_BYTES: [u8; pcm::PACKET_SAMPLES * 2] = [0u8; pcm::PACKET_SAMPLES * 2];

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(super) struct AudioBuffers {
    capture: VecDeque<(Vec<u8>, u64)>,
    free_capture_packets: Vec<Vec<u8>>,
    partial: Vec<u8>,
    playback: VecDeque<i16>,
    captured_samples: u64,
    dropped_packets: u32,
    pending_samples: usize,
    cue_pending_samples: usize,
    cue_queued_samples: usize,
    cue_has_speech: bool,
    generation: u64,
    muted: bool,
    error: String,
    error_code: String,
    mode: CaptureMode,
    kws_queue: VecDeque<(Vec<u8>, u64)>,
    free_kws_chunks: Vec<Vec<u8>>,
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
    free_gate_chunks: Vec<Vec<u8>>,
    gate_epoch: u64,
    gate_notify: Arc<Condvar>,
    cascaded_events: VecDeque<CascadedAudioEvent>,
    pub(super) fastpath_queue: VecDeque<(Vec<u8>, u64)>,
    pub(super) free_fastpath_chunks: Vec<Vec<u8>>,
    pub(super) fastpath_epoch: u64,
    pub(super) fastpath_notify: Arc<Condvar>,
    pub(super) fastpath_events: VecDeque<FastPathAudioEvent>,
    pub(super) fastpath_hold: bool,
    pub(super) fastpath_hold_timed_out: bool,
    pub(super) fastpath_hold_start_sample: u64,
    pub(super) fastpath_held_capture: VecDeque<(Vec<u8>, u64)>,
    pub(super) fastpath_wake_signal: Option<(u32, u64)>,
    pub(super) fastpath_standby_eval_active: bool,
    pub(super) active_cascaded_utterance_id: String,
    pub(super) system_tts_speaking: bool,
    pub(super) wake_doa_enabled: bool,
    pub(super) doa_available: bool,
    pub(super) doa_degrade_code: String,
    pub(super) doa_degrade_reason: String,
    pub(super) mic_geometry: doa::MicArrayGeometry,
    pub(super) wake_ring: Arc<wake_ring::SharedWakeRing>,
    pub(super) echo_gate: echo_gate::EchoGate,
    pub(super) echo_ref: Arc<echo_gate::EchoRefTracker>,
    gate_scratch: Vec<echo_gate::EmittedChunk>,
    pub(super) kws_stream_start_16k: u64,
    webrtc_capture_tx: Arc<Mutex<Option<std::sync::mpsc::SyncSender<Vec<i16>>>>>,
    webrtc_capture_active: Arc<AtomicBool>,
}

impl Default for AudioBuffers {
    fn default() -> Self {
        Self {
            capture: VecDeque::with_capacity(pcm::MAX_CAPTURE_PACKETS),
            free_capture_packets: (0..pcm::MAX_CAPTURE_PACKETS)
                .map(|_| Vec::with_capacity(pcm::PACKET_SAMPLES * 2))
                .collect(),
            partial: Vec::with_capacity(PARTIAL_PREALLOC_BYTES),
            playback: VecDeque::new(),
            captured_samples: 0,
            dropped_packets: 0,
            pending_samples: 0,
            cue_pending_samples: 0,
            cue_queued_samples: 0,
            cue_has_speech: false,
            generation: 1,
            muted: false,
            error: String::new(),
            error_code: String::new(),
            mode: CaptureMode::RealtimeCapture,
            kws_queue: VecDeque::with_capacity(MAX_KWS_CHUNKS),
            free_kws_chunks: (0..MAX_KWS_CHUNKS)
                .map(|_| Vec::with_capacity(KWS_CHUNK_PREALLOC_BYTES))
                .collect(),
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
            free_gate_chunks: (0..MAX_GATE_CHUNKS)
                .map(|_| Vec::with_capacity(GATE_CHUNK_PREALLOC_BYTES))
                .collect(),
            gate_epoch: 0,
            gate_notify: Arc::new(Condvar::new()),
            cascaded_events: VecDeque::with_capacity(MAX_CASCADED_EVENTS),
            fastpath_queue: VecDeque::with_capacity(MAX_FASTPATH_CHUNKS),
            free_fastpath_chunks: (0..MAX_FASTPATH_CHUNKS)
                .map(|_| Vec::with_capacity(FASTPATH_CHUNK_PREALLOC_BYTES))
                .collect(),
            fastpath_epoch: 0,
            fastpath_notify: Arc::new(Condvar::new()),
            fastpath_events: VecDeque::with_capacity(MAX_FASTPATH_EVENTS),
            fastpath_hold: false,
            fastpath_hold_timed_out: false,
            fastpath_hold_start_sample: 0,
            fastpath_held_capture: VecDeque::with_capacity(56),
            fastpath_wake_signal: None,
            fastpath_standby_eval_active: false,
            active_cascaded_utterance_id: String::new(),
            system_tts_speaking: false,
            wake_doa_enabled: true,
            doa_available: false,
            doa_degrade_code: String::new(),
            doa_degrade_reason: String::new(),
            mic_geometry: doa::MicArrayGeometry::default(),
            wake_ring: Arc::new(wake_ring::SharedWakeRing::default()),
            echo_gate: echo_gate::EchoGate::default(),
            echo_ref: Arc::new(echo_gate::EchoRefTracker::default()),
            gate_scratch: Vec::with_capacity(32),
            kws_stream_start_16k: 0,
            webrtc_capture_tx: Arc::new(Mutex::new(None)),
            webrtc_capture_active: Arc::new(AtomicBool::new(false)),
        }
    }
}

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
impl AudioBuffers {
    pub(super) fn preserve_wake_detection_from(&mut self, prev: &mut AudioBuffers) {
        self.wake_seq = prev.wake_seq;
        self.detected_wake_word = prev.detected_wake_word.take();
        self.detected_wake_seq = prev.detected_wake_seq.take();
        self.detected_wake_doa = prev.detected_wake_doa.take();
        self.detected_wake_doa_seq = prev.detected_wake_doa_seq.take();
    }

    pub(super) fn bind_webrtc_tap(&mut self, tap: &WebRtcAudioTap) {
        self.webrtc_capture_tx = tap.capture_tx_slot();
        self.webrtc_capture_active = tap.capture_active_flag();
    }

    pub(super) fn playback_sources(&self) -> (bool, bool, bool) {
        let playback_active = self.pending_samples > self.cue_pending_samples;
        let speech_cue_active = self.cue_has_speech && self.cue_pending_samples > 0;
        let system_tts_active = self.system_tts_speaking;
        (playback_active, speech_cue_active, system_tts_active)
    }

    pub(super) fn note_playback_enqueued(&mut self, is_cue: bool, has_speech: bool) {
        if is_cue && !has_speech {
            return;
        }
        let source = if is_cue {
            echo_gate::PlaybackSource::CueSpeech
        } else {
            echo_gate::PlaybackSource::Playback
        };
        self.echo_gate
            .note_playback_activity(source, self.captured_samples);
    }

    pub(super) fn note_playback_retired(&mut self, prev_playback: bool, prev_cue_speech: bool) {
        let prev_source = echo_gate::EchoGate::active_source(prev_playback, prev_cue_speech, false);
        if prev_source != echo_gate::PlaybackSource::None {
            self.echo_gate
                .note_playback_activity(prev_source, self.captured_samples);
        }
    }

    pub(super) fn set_system_tts_speaking(&mut self, speaking: bool) {
        if self.system_tts_speaking || speaking {
            self.echo_gate.note_playback_activity(
                echo_gate::PlaybackSource::SystemTts,
                self.captured_samples,
            );
        }
        self.system_tts_speaking = speaking;
        self.sync_wake_ring_flags();
    }

    pub(super) fn echo_gate_snapshot(&self) -> echo_gate::EchoGateSnapshot {
        let (pb, cue, tts) = self.playback_sources();
        self.echo_gate.snapshot(self.captured_samples, pb, cue, tts)
    }

    pub(super) fn abort_gate_pending_to_ring(&mut self) {
        let dropped = self.echo_gate.abort_pending_and_barge_in();
        if dropped > 0 {
            self.wake_ring.push_mono_16k_silence(dropped);
        }
    }

    pub(super) fn set_muted(&mut self, muted: bool) {
        self.muted = muted;
        self.capture.clear();
        self.clear_fastpath_hold(true);
        self.captured_samples += (self.partial.len() / 2) as u64;
        self.partial.clear();
        self.abort_gate_pending_to_ring();
        if muted {
            self.clear_kws_queue();
            self.clear_gate_queue();
            self.clear_fastpath_queue();
            self.kws_epoch = self.kws_epoch.wrapping_add(1);
            self.gate_epoch = self.gate_epoch.wrapping_add(1);
            self.fastpath_epoch = self.fastpath_epoch.wrapping_add(1);
            self.kws_notify.notify_one();
            self.gate_notify.notify_one();
            self.fastpath_notify.notify_one();
        }
        self.sync_wake_ring_flags();
    }

    fn emit_webrtc_capture(&self, bytes: &[u8]) {
        if !self.muted
            && self.webrtc_capture_active.load(Ordering::Acquire)
            && let Ok(guard) = self.webrtc_capture_tx.try_lock()
            && let Some(tx) = guard.as_ref()
        {
            let mut samples = Vec::with_capacity(bytes.len() / 2);
            for chunk in bytes.as_chunks::<2>().0 {
                samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
            }
            if !samples.is_empty() {
                let _ = tx.try_send(samples);
            }
        }
    }

    fn emit_webrtc_silence(&self, sample_count: usize) {
        if sample_count == 0 || self.muted || !self.webrtc_capture_active.load(Ordering::Acquire) {
            return;
        }
        if let Ok(guard) = self.webrtc_capture_tx.try_lock()
            && let Some(tx) = guard.as_ref()
        {
            let _ = tx.try_send(vec![0i16; sample_count]);
        }
    }

    fn enqueue_fastpath_silence(&mut self, sample_count: usize, chunk_start_16k: u64) {
        let mut remaining_bytes = sample_count * 2;
        let mut ts = chunk_start_16k;
        while remaining_bytes > 0 {
            let take = remaining_bytes.min(ZERO_PACKET_BYTES.len());
            self.enqueue_fastpath_chunk(&ZERO_PACKET_BYTES[..take], ts);
            ts += (take / 2) as u64;
            remaining_bytes -= take;
        }
    }

    fn push_realtime_packet(&mut self, mut packet: Vec<u8>, pkt_ts: u64, is_silence: bool) {
        if is_silence {
            packet.clear();
            packet.extend_from_slice(&ZERO_PACKET_BYTES);
        }
        if self.fastpath_hold {
            if self.fastpath_held_capture.len() >= pcm::MAX_CAPTURE_PACKETS
                && let Some((mut dropped, _)) = self.fastpath_held_capture.pop_front()
                && self.free_capture_packets.len() < pcm::MAX_CAPTURE_PACKETS
            {
                dropped.clear();
                self.free_capture_packets.push(dropped);
            }
            self.fastpath_held_capture.push_back((packet, pkt_ts));
            if self
                .captured_samples
                .saturating_sub(self.fastpath_hold_start_sample)
                >= MAX_FASTPATH_HOLD_SAMPLES
            {
                self.clear_fastpath_hold(false);
                self.fastpath_hold_timed_out = true;
                let cur_gen = self.generation;
                self.push_fastpath_event(FastPathAudioEvent {
                    kind: "fastpath_miss".into(),
                    generation: cur_gen,
                    reason: "fastpath_hold_timeout_1000ms".into(),
                    ..Default::default()
                });
            }
        } else {
            if self.capture.len() == pcm::MAX_CAPTURE_PACKETS
                && let Some((mut dropped, _)) = self.capture.pop_front()
            {
                if self.free_capture_packets.len() < pcm::MAX_CAPTURE_PACKETS {
                    dropped.clear();
                    self.free_capture_packets.push(dropped);
                }
                self.dropped_packets += 1;
            }
            self.capture.push_back((packet, pkt_ts));
        }
    }

    pub(super) fn sync_wake_ring_flags(&self) {
        let rec = self.wake_doa_enabled
            && self.doa_available
            && self.mode == CaptureMode::KwsStandby
            && !self.muted
            && self.error.is_empty();
        self.wake_ring.set_record_enabled(rec);
        self.wake_ring
            .set_suppressed(self.captured_samples < self.suppress_until_sample);
        let (pb, cue, tts) = self.playback_sources();
        let protected = self
            .echo_gate
            .is_protected(self.captured_samples, pb, cue, tts);
        self.wake_ring.set_playback_active(protected);
    }

    pub(super) fn push_cascaded_event(&mut self, ev: CascadedAudioEvent) {
        if self.cascaded_events.len() == MAX_CASCADED_EVENTS {
            if let Some(pos) = self
                .cascaded_events
                .iter()
                .position(|e| e.kind == "mic_level")
            {
                self.cascaded_events.remove(pos);
            } else {
                self.cascaded_events.pop_front();
            }
        }
        self.cascaded_events.push_back(ev);
    }

    pub(super) fn push_fastpath_event(&mut self, mut ev: FastPathAudioEvent) {
        if ev.kind == "emergency_stop" {
            self.clear_playback();
            self.clear_fastpath_hold(true);
            self.fastpath_hold_timed_out = false;
            ev.generation = self.generation;
        } else if ev.generation == 0 {
            ev.generation = self.generation;
        }
        if self.fastpath_events.len() == MAX_FASTPATH_EVENTS {
            if let Some(pos) = self
                .fastpath_events
                .iter()
                .position(|e| e.kind != "emergency_stop")
            {
                self.fastpath_events.remove(pos);
            } else {
                self.fastpath_events.pop_front();
            }
        }
        self.fastpath_events.push_back(ev);
    }

    pub(super) fn set_fastpath_hold(&mut self, enabled: bool) {
        if enabled {
            if !self.fastpath_hold {
                self.fastpath_hold = true;
                self.fastpath_hold_timed_out = false;
                self.fastpath_hold_start_sample = self.captured_samples;
            }
        } else {
            self.clear_fastpath_hold(false);
        }
    }

    pub(super) fn clear_fastpath_hold(&mut self, drop_held: bool) {
        self.fastpath_hold = false;
        self.fastpath_hold_start_sample = 0;
        if drop_held {
            while let Some((mut pkt, _)) = self.fastpath_held_capture.pop_front() {
                if self.free_capture_packets.len() < pcm::MAX_CAPTURE_PACKETS {
                    pkt.clear();
                    self.free_capture_packets.push(pkt);
                }
            }
        } else {
            while let Some((pkt, ts)) = self.fastpath_held_capture.pop_front() {
                if self.capture.len() == pcm::MAX_CAPTURE_PACKETS
                    && let Some((mut dropped, _)) = self.capture.pop_front()
                {
                    if self.free_capture_packets.len() < pcm::MAX_CAPTURE_PACKETS {
                        dropped.clear();
                        self.free_capture_packets.push(dropped);
                    }
                    self.dropped_packets += 1;
                }
                self.capture.push_back((pkt, ts));
            }
        }
    }

    pub(super) fn recycle_fastpath_chunks<I>(&mut self, chunks: I)
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        for mut buf in chunks {
            if self.free_fastpath_chunks.len() >= MAX_FASTPATH_CHUNKS {
                break;
            }
            buf.clear();
            self.free_fastpath_chunks.push(buf);
        }
    }

    pub(super) fn clear_fastpath_queue(&mut self) {
        while let Some((mut buf, _)) = self.fastpath_queue.pop_front() {
            if self.free_fastpath_chunks.len() < MAX_FASTPATH_CHUNKS {
                buf.clear();
                self.free_fastpath_chunks.push(buf);
            }
        }
    }

    fn enqueue_fastpath_chunk(&mut self, bytes: &[u8], chunk_start_16k: u64) {
        if self.fastpath_queue.len() == MAX_FASTPATH_CHUNKS
            && let Some((mut dropped, _)) = self.fastpath_queue.pop_front()
            && self.free_fastpath_chunks.len() < MAX_FASTPATH_CHUNKS
        {
            dropped.clear();
            self.free_fastpath_chunks.push(dropped);
        }
        let mut chunk = self
            .free_fastpath_chunks
            .pop()
            .unwrap_or_else(|| Vec::with_capacity(bytes.len().max(FASTPATH_CHUNK_PREALLOC_BYTES)));
        chunk.clear();
        chunk.extend_from_slice(bytes);
        self.fastpath_queue.push_back((chunk, chunk_start_16k));
        self.fastpath_notify.notify_one();
    }

    pub(super) fn recycle_gate_chunks<I>(&mut self, chunks: I)
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        for mut buf in chunks {
            if self.free_gate_chunks.len() >= MAX_GATE_CHUNKS {
                break;
            }
            buf.clear();
            self.free_gate_chunks.push(buf);
        }
    }

    pub(super) fn clear_gate_queue(&mut self) {
        while let Some(mut buf) = self.gate_queue.pop_front() {
            if self.free_gate_chunks.len() < MAX_GATE_CHUNKS {
                buf.clear();
                self.free_gate_chunks.push(buf);
            }
        }
    }
    pub(super) fn recycle_kws_chunks<I>(&mut self, chunks: I)
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        for mut buf in chunks {
            if self.free_kws_chunks.len() >= MAX_KWS_CHUNKS {
                break;
            }
            buf.clear();
            self.free_kws_chunks.push(buf);
        }
    }

    pub(super) fn clear_kws_queue(&mut self) {
        while let Some((mut buf, _)) = self.kws_queue.pop_front() {
            if self.free_kws_chunks.len() < MAX_KWS_CHUNKS {
                buf.clear();
                self.free_kws_chunks.push(buf);
            }
        }
    }

    fn switch_mode(&mut self, next: CaptureMode) {
        let prev_mode = self.mode;
        self.mode = next;
        self.muted = false;
        while let Some((mut pkt, _)) = self.capture.pop_front() {
            if self.free_capture_packets.len() < pcm::MAX_CAPTURE_PACKETS {
                pkt.clear();
                self.free_capture_packets.push(pkt);
            }
        }
        self.captured_samples += (self.partial.len() / 2) as u64;
        self.partial.clear();
        self.abort_gate_pending_to_ring();
        self.clear_fastpath_hold(true);
        self.fastpath_hold_timed_out = false;
        self.clear_kws_queue();
        self.clear_gate_queue();
        self.clear_fastpath_queue();
        self.cascaded_events.clear();
        self.fastpath_events.clear();
        self.fastpath_wake_signal = None;
        self.fastpath_standby_eval_active = false;
        self.active_cascaded_utterance_id.clear();
        self.detected_wake_word = None;
        self.detected_wake_seq = None;
        if next == CaptureMode::KwsStandby {
            self.detected_wake_doa = None;
            self.detected_wake_doa_seq = None;
        }
        self.kws_epoch = self.kws_epoch.wrapping_add(1);
        self.gate_epoch = self.gate_epoch.wrapping_add(1);
        self.fastpath_epoch = self.fastpath_epoch.wrapping_add(1);
        if next == CaptureMode::KwsStandby {
            self.suppress_until_sample = self.captured_samples + 2400;
            self.kws_stream_start_16k = self.suppress_until_sample;
        } else if prev_mode == CaptureMode::KwsStandby {
            // Wake handoff: never apply 2400-sample (150ms) suppression gate.
            self.suppress_until_sample = self.captured_samples;
            self.kws_stream_start_16k = self.captured_samples;
        } else {
            self.suppress_until_sample = self.captured_samples;
        }
        // Clears ONLY the 2.0s stereo DoA ring; 16s mono rewind ring is preserved across switch_mode.
        self.wake_ring.clear();
        self.wake_ring
            .set_kws_stream_start(self.kws_stream_start_16k);
        self.sync_wake_ring_flags();
        self.kws_notify.notify_one();
        self.gate_notify.notify_one();
        self.fastpath_notify.notify_one();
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
            self.captured_samples += (self.partial.len() / 2) as u64;
            self.partial.clear();
            self.abort_gate_pending_to_ring();
            self.clear_fastpath_hold(true);
            self.fastpath_hold_timed_out = false;
            self.clear_kws_queue();
            self.clear_gate_queue();
            self.clear_fastpath_queue();
            self.kws_epoch = self.kws_epoch.wrapping_add(1);
            self.gate_epoch = self.gate_epoch.wrapping_add(1);
            self.fastpath_epoch = self.fastpath_epoch.wrapping_add(1);
            if had_gate {
                self.gate_notify.notify_one();
            }
            let sample_count = bytes.len() / 2;
            self.wake_ring.push_mono_16k_silence(sample_count);
            self.captured_samples += sample_count as u64;
            self.sync_wake_ring_flags();
            return;
        }

        let (pb, cue_speech, sys_tts) = self.playback_sources();

        if self.mode == CaptureMode::KwsStandby {
            let sample_ts = self.captured_samples;
            let sample_count = bytes.len() / 2;
            let fastpath_active =
                self.fastpath_standby_eval_active || self.fastpath_wake_signal.is_some();
            // Gate rewind ring and WebRTC for ALL playback sources and hangovers regardless of
            // whether FastPath post-wake evaluation is active. KWS detector keeps raw post-AEC audio.
            let run_gate = self
                .echo_gate
                .is_protected(sample_ts, pb, cue_speech, sys_tts)
                || self.echo_gate.has_pending();
            if run_gate {
                let mut emitted = std::mem::take(&mut self.gate_scratch);
                self.echo_gate.process_chunk(
                    bytes,
                    sample_ts,
                    crate::audio::echo_gate::PlaybackActivity {
                        playback: pb,
                        speech_cue: cue_speech,
                        system_tts: sys_tts,
                    },
                    &self.echo_ref,
                    &mut emitted,
                );
                for chunk in emitted.drain(..) {
                    let ring_start = self.wake_ring.mono_total_samples_16k();
                    if chunk.suppressed {
                        self.wake_ring.push_mono_16k_silence(chunk.sample_count);
                        self.emit_webrtc_silence(chunk.sample_count);
                        if fastpath_active {
                            self.enqueue_fastpath_silence(chunk.sample_count, ring_start);
                        }
                    } else {
                        self.wake_ring.push_mono_16k_le(&chunk.pcm);
                        self.emit_webrtc_capture(&chunk.pcm);
                        if fastpath_active {
                            self.enqueue_fastpath_chunk(&chunk.pcm, ring_start);
                        }
                    }
                }
                self.gate_scratch = emitted;
            } else {
                let chunk_start_16k = self.wake_ring.mono_total_samples_16k();
                self.wake_ring.push_mono_16k_le(bytes);
                self.emit_webrtc_capture(bytes);
                if fastpath_active {
                    self.enqueue_fastpath_chunk(bytes, chunk_start_16k);
                }
            }
            self.captured_samples += sample_count as u64;
            if self.kws_queue.len() == MAX_KWS_CHUNKS {
                self.clear_kws_queue();
                self.kws_epoch = self.kws_epoch.wrapping_add(1);
            }
            let mut chunk = self
                .free_kws_chunks
                .pop()
                .unwrap_or_else(|| Vec::with_capacity(bytes.len().max(KWS_CHUNK_PREALLOC_BYTES)));
            chunk.clear();
            chunk.extend_from_slice(bytes);
            self.kws_queue.push_back((chunk, sample_ts));
            self.sync_wake_ring_flags();
            self.kws_notify.notify_one();
            return;
        }

        if self.mode == CaptureMode::CascadedCall {
            let sample_ts = self.captured_samples;
            let sample_count = bytes.len() / 2;
            let chunk_start_16k = self.wake_ring.mono_total_samples_16k();
            let run_gate = self
                .echo_gate
                .is_protected(sample_ts, pb, cue_speech, sys_tts)
                || self.echo_gate.has_pending();
            if run_gate {
                let mut emitted = std::mem::take(&mut self.gate_scratch);
                self.echo_gate.process_chunk(
                    bytes,
                    sample_ts,
                    crate::audio::echo_gate::PlaybackActivity {
                        playback: pb,
                        speech_cue: cue_speech,
                        system_tts: sys_tts,
                    },
                    &self.echo_ref,
                    &mut emitted,
                );
                for chunk in emitted.drain(..) {
                    if chunk.suppressed {
                        self.wake_ring.push_mono_16k_silence(chunk.sample_count);
                    } else {
                        self.wake_ring.push_mono_16k_le(&chunk.pcm);
                    }
                }
                self.gate_scratch = emitted;
            } else {
                self.wake_ring.push_mono_16k_le(bytes);
            }
            // CascadedCall runs its own NeuralGate on `gate_queue` and WebRTC tap.
            self.emit_webrtc_capture(bytes);
            self.enqueue_fastpath_chunk(bytes, chunk_start_16k);
            self.captured_samples += sample_count as u64;
            if self.gate_queue.len() == MAX_GATE_CHUNKS
                && let Some(mut dropped) = self.gate_queue.pop_front()
                && self.free_gate_chunks.len() < MAX_GATE_CHUNKS
            {
                dropped.clear();
                self.free_gate_chunks.push(dropped);
            }
            let mut chunk = self
                .free_gate_chunks
                .pop()
                .unwrap_or_else(|| Vec::with_capacity(bytes.len().max(GATE_CHUNK_PREALLOC_BYTES)));
            chunk.clear();
            chunk.extend_from_slice(bytes);
            self.gate_queue.push_back(chunk);
            self.gate_notify.notify_one();
            self.sync_wake_ring_flags();
            return;
        }

        // RealtimeCapture: packetize to exact 20 ms frames and run hold-and-commit gating so
        // every consumer (capture, pre-capture, FastPath, MonoRewindRing16k, WebRTC) receives
        // each frame exactly once in strict timestamp order with full barge-in onset intact.
        self.partial.extend_from_slice(bytes);
        while self.partial.len() >= pcm::PACKET_SAMPLES * 2 {
            let packet_bytes = pcm::PACKET_SAMPLES * 2;
            let pkt_ts = self.captured_samples;
            self.captured_samples += pcm::PACKET_SAMPLES as u64;
            let (pb_now, cue_now, tts_now) = self.playback_sources();
            let mut emitted = std::mem::take(&mut self.gate_scratch);
            self.echo_gate.process_chunk(
                &self.partial[..packet_bytes],
                pkt_ts,
                crate::audio::echo_gate::PlaybackActivity {
                    playback: pb_now,
                    speech_cue: cue_now,
                    system_tts: tts_now,
                },
                &self.echo_ref,
                &mut emitted,
            );
            self.partial.drain(..packet_bytes);
            for chunk in emitted.drain(..) {
                let ring_start = self.wake_ring.mono_total_samples_16k();
                if chunk.suppressed {
                    self.wake_ring.push_mono_16k_silence(chunk.sample_count);
                    self.enqueue_fastpath_silence(chunk.sample_count, ring_start);
                    self.emit_webrtc_silence(chunk.sample_count);
                    let pkt = self
                        .free_capture_packets
                        .pop()
                        .unwrap_or_else(|| Vec::with_capacity(packet_bytes));
                    self.push_realtime_packet(pkt, chunk.sample_ts, true);
                } else {
                    self.wake_ring.push_mono_16k_le(&chunk.pcm);
                    self.enqueue_fastpath_chunk(&chunk.pcm, ring_start);
                    self.emit_webrtc_capture(&chunk.pcm);
                    self.push_realtime_packet(chunk.pcm, chunk.sample_ts, false);
                }
            }
            self.gate_scratch = emitted;
        }
        self.sync_wake_ring_flags();
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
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
        let (pb, cue_speech, _) = self.playback_sources();
        self.note_playback_retired(pb, cue_speech);
        let next_gen = self.generation.wrapping_add(1);
        self.generation = if next_gen == 0 { 1 } else { next_gen };
        self.playback.clear();
        self.pending_samples = 0;
        self.cue_pending_samples = 0;
        self.cue_queued_samples = 0;
        self.cue_has_speech = false;
        self.sync_wake_ring_flags();
    }
}

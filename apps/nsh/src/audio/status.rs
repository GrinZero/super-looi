impl VoiceAudio {
    pub(super) fn enqueue_with_flags(
        &mut self,
        pcm: Vec<u8>,
        sample_rate: u32,
        is_cue: bool,
        has_speech: bool,
    ) -> Result<(), String> {
        self.refresh_native();
        if self.native.is_none() {
            let state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            return Err(if state.error.is_empty() {
                "Voice audio is not running".into()
            } else {
                state.error.clone()
            });
        }
        if sample_rate != pcm::PLAYBACK_RATE
            || !pcm.len().is_multiple_of(2)
            || pcm.len() > pcm::MAX_PLAYBACK_SAMPLES * 2
        {
            return Err("Expected bounded 24000 Hz mono PCM16LE".into());
        }
        let sample_count = pcm.len() / 2;
        {
            let mut buffers = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            if !buffers.error.is_empty() {
                return Err(buffers.error.clone());
            }
            if buffers.pending_samples + sample_count > pcm::MAX_PLAYBACK_SAMPLES {
                return Err("Voice playback queue is full".into());
            }
            buffers.playback.extend(
                pcm.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|s| i16::from_le_bytes([s[0], s[1]])),
            );
            buffers.pending_samples += sample_count;
            if is_cue {
                buffers.cue_pending_samples += sample_count;
                buffers.cue_queued_samples += sample_count;
                if has_speech && sample_count > 0 {
                    buffers.cue_has_speech = true;
                }
            }
            buffers.note_playback_enqueued(is_cue, has_speech && sample_count > 0);
            buffers.sync_wake_ring_flags();
        }
        let result = self.native.as_mut().unwrap().flush();
        if let Err(error) = &result {
            if let Ok(mut state) = self.shared.lock() {
                state.error = error.clone();
            }
            self.refresh_native();
        }
        result
    }

    pub(super) fn build_status(&mut self) -> VoiceAudioStatus {
        self.refresh_native();
        let telemetry = self
            .native
            .as_ref()
            .map(|a| a.aec_status(self.aec_mode))
            .unwrap_or_else(|| aec::AecTelemetry::idle(self.aec_mode));
        let mut buffers = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        let wake_word = buffers.detected_wake_word.take().unwrap_or_default();
        let wake_seq = if wake_word.is_empty() {
            buffers.detected_wake_seq.take();
            0
        } else {
            buffers.detected_wake_seq.take().unwrap_or(0)
        };
        let (wake_doa, wake_doa_seq) = if !wake_word.is_empty()
            && buffers.detected_wake_doa.is_some()
            && buffers.detected_wake_doa_seq == Some(wake_seq)
        {
            (
                buffers.detected_wake_doa.take(),
                buffers.detected_wake_doa_seq.take().unwrap_or(0),
            )
        } else {
            (None, 0)
        };
        let gate_snap = buffers.echo_gate_snapshot();
        let measured_delay_ms = buffers.echo_ref.measured_delay_ms();
        VoiceAudioStatus {
            aec_mode: telemetry.mode,
            aec_backend: telemetry.backend,
            aec_active: telemetry.active,
            aec_system_available: telemetry.system_available,
            aec_system_enabled: telemetry.system_enabled,
            aec_bypassed: telemetry.bypassed,
            aec_delay_ms: telemetry.delay_ms,
            aec_erle_db: telemetry.erle_db,
            aec_detail: telemetry.detail,
            aec_measured_delay_ms: measured_delay_ms,
            echo_gate_suppressed: gate_snap.suppressed,
            echo_gate_reason: gate_snap.reason,
            echo_gate_hangover_ms: gate_snap.hangover_ms,
            echo_gate_barge_in_active: gate_snap.barge_in_active,
            echo_gate_holding: gate_snap.holding,
            echo_gate_suppressed_frames: gate_snap.suppressed_frames,
            echo_gate_barge_in_count: gate_snap.barge_in_count,
            echo_gate_last_barge_in_reason: gate_snap.last_barge_in_reason,
            echo_ref_rms: gate_snap.far_end_rms,
            state: if !buffers.error.is_empty() {
                "error"
            } else if self.native.is_some() {
                "running"
            } else {
                "idle"
            }
            .into(),
            permission: platform::permission(),
            route: self
                .native
                .as_ref()
                .map(|a| a.route())
                .unwrap_or_else(|| "unavailable".into()),
            capture: self.capture && self.native.is_some(),
            muted: buffers.muted,
            queued_playback_ms: buffers
                .pending_samples
                .saturating_sub(buffers.cue_pending_samples) as f64
                / 24.0,
            dropped_capture_packets: buffers.dropped_packets,
            error: buffers.error.clone(),
            error_code: buffers.error_code.clone(),
            wake_focus: self.wake_focus(),
            capture_mode: if self.native.is_none() {
                "idle"
            } else {
                match buffers.mode {
                    CaptureMode::KwsStandby => "kws",
                    CaptureMode::RealtimeCapture => "conversation",
                    CaptureMode::CascadedCall => "cascaded",
                }
            }
            .into(),
            wake_word,
            wake_seq,
            kws_ready: self.kws_worker.is_some(),
            wake_doa,
            wake_doa_seq,
        }
    }
}

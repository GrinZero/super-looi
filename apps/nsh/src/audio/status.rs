impl VoiceAudio {
    pub(super) fn build_status(&mut self) -> VoiceAudioStatus {
        self.refresh_native();
        let telemetry = self
            .native
            .as_ref()
            .map(|a| a.aec_status(self.aec_mode))
            .unwrap_or_else(|| aec::AecTelemetry::idle(self.aec_mode));
        let mut buffers = self.shared.lock().unwrap_or_else(|e| e.into_inner());
        let wake_word = buffers.detected_wake_word.take().unwrap_or_default();
        let wake_doa = if wake_word.is_empty() {
            buffers.detected_wake_doa.take();
            None
        } else {
            buffers.detected_wake_doa.take()
        };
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
            kws_ready: self.kws_worker.is_some(),
            wake_doa,
        }
    }
}

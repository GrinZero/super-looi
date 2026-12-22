fn serialize_bytes_b64<S: serde::Serializer>(
    bytes: &[u8],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    use base64::Engine as _;
    serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// A 20 ms, mono PCM16LE microphone packet. Timestamps are sample based.
#[derive(Clone, serde::Serialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCapturePacket {
    /// Exactly 640 bytes at 16 kHz, never written to disk.
    #[serde(serialize_with = "serialize_bytes_b64")]
    pub pcm: Vec<u8>,
    /// Milliseconds since this capture session began.
    pub timestamp_ms: f64,
    /// Wire sample rate, always 16000.
    pub sample_rate: u32,
}

/// Structured DoA estimate attached to a wake-word detection status poll.
#[derive(Clone, Default, serde::Serialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct WakeDoaSnapshot {
    /// "valid" | "rejected" | "degraded" | "unavailable"
    pub status: String,
    pub azimuth_deg: f64,
    pub confidence: f64,
    pub snr_db: f64,
    pub psr: f64,
    pub inlier_ratio: f64,
    pub compute_ms: f64,
    pub mic_geometry_source: String,
    pub degrade_code: String,
    pub degrade_reason: String,
}

/// Observable native audio state. AEC effectiveness requires physical hardware.
#[derive(Clone, serde::Serialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct VoiceAudioStatus {
    pub aec_mode: String,
    pub aec_backend: String,
    pub aec_active: bool,
    pub aec_system_available: bool,
    pub aec_system_enabled: bool,
    pub aec_bypassed: bool,
    pub aec_delay_ms: i32,
    pub aec_erle_db: f64,
    pub aec_detail: String,
    pub aec_measured_delay_ms: i32,
    pub echo_gate_suppressed: bool,
    pub echo_gate_reason: String,
    pub echo_gate_hangover_ms: u32,
    pub echo_gate_barge_in_active: bool,
    pub echo_gate_holding: bool,
    pub echo_gate_suppressed_frames: u64,
    pub echo_gate_barge_in_count: u64,
    pub echo_gate_last_barge_in_reason: String,
    pub echo_ref_rms: f64,
    /// idle, running, or error.
    pub state: String,
    /// granted, denied, undetermined, unavailable, or unknown.
    pub permission: String,
    /// Native output route or unavailable.
    pub route: String,
    /// Whether this explicitly started session captures a microphone.
    pub capture: bool,
    /// Whether captured packets are suppressed.
    pub muted: bool,
    /// Queued playback duration; capped at five seconds.
    pub queued_playback_ms: f64,
    /// Packets discarded because the caller did not drain in time.
    pub dropped_capture_packets: u32,
    /// Sanitized failure, without audio or credentials.
    pub error: String,
    pub error_code: String,
    /// Android focus request retained for wake recovery: waiting, ready, or empty.
    pub wake_focus: String,
    pub capture_mode: String,
    pub wake_word: String,
    pub wake_seq: u32,
    pub kws_ready: bool,
    pub wake_doa: Option<WakeDoaSnapshot>,
    pub wake_doa_seq: u32,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}
fn is_zero_f64(v: &f64) -> bool {
    *v == 0.0
}
fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Clone, Default, serde::Serialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct CascadedAudioEvent {
    pub kind: String,
    #[serde(
        serialize_with = "serialize_bytes_b64",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub pcm: Vec<u8>,
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub duration_ms: u32,
    #[serde(skip_serializing_if = "is_zero_f64")]
    pub rms: f64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(skip_serializing_if = "is_false")]
    pub is_endpoint: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub stage: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub utterance_id: String,
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub char_offset: u32,
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub char_length: u32,
    #[serde(skip_serializing_if = "is_false")]
    pub cancelled: bool,
}

/// Lightweight batched tick snapshot for cascaded sessions (avoids per-tick JNI/ObjC queries).
#[derive(Clone, Default, serde::Serialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct CascadedTickSnapshot {
    pub state: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error_code: String,
    pub queued_playback_ms: f64,
    pub events: Vec<CascadedAudioEvent>,
}

impl CascadedAudioEvent {
    fn mic_level(rms: f64) -> Self {
        Self {
            kind: "mic_level".into(),
            rms,
            ..Default::default()
        }
    }
    fn speech_start(duration_ms: u32, rms: f64) -> Self {
        Self {
            kind: "speech_start".into(),
            duration_ms,
            rms,
            ..Default::default()
        }
    }
    fn utterance_wav(pcm: Vec<u8>, duration_ms: u32, rms: f64) -> Self {
        Self {
            kind: "utterance_wav".into(),
            pcm,
            duration_ms,
            rms,
            ..Default::default()
        }
    }
    fn utterance_local(utterance_id: String, duration_ms: u32, rms: f64) -> Self {
        Self {
            kind: "utterance_wav".into(),
            utterance_id,
            duration_ms,
            rms,
            ..Default::default()
        }
    }
    fn streaming_partial(text: String, is_endpoint: bool) -> Self {
        Self {
            kind: "streaming_partial".into(),
            text,
            is_endpoint,
            ..Default::default()
        }
    }
    fn gate_degraded(stage: String, reason: String) -> Self {
        Self {
            kind: "gate_degraded".into(),
            stage,
            reason,
            ..Default::default()
        }
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub(super) fn system_tts_progress(
        utterance_id: String,
        char_offset: u32,
        char_length: u32,
    ) -> Self {
        Self {
            kind: "system_tts_progress".into(),
            stage: "tts.system".into(),
            utterance_id,
            char_offset,
            char_length,
            ..Default::default()
        }
    }
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    pub(super) fn system_tts_done(utterance_id: String, cancelled: bool) -> Self {
        Self {
            kind: "system_tts_done".into(),
            stage: "tts.system".into(),
            utterance_id,
            cancelled,
            ..Default::default()
        }
    }
}

/// Flat on-device Fast-Path decision and emergency-stop event emitted by `FastPathWorker`.
#[derive(Clone, Default, serde::Serialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct FastPathAudioEvent {
    /// `"fastpath_hit" | "fastpath_enrich" | "fastpath_miss" | "emergency_stop"`
    pub kind: String,
    pub utterance_id: String,
    pub action_kind: String,
    pub entity_id: String,
    pub control_id: String,
    pub value_json: String,
    pub top_k_json: String,
    pub confidence: f64,
    pub early_exit: bool,
    pub rewind_from_sample_16k: u64,
    pub generation: u64,
    pub reason: String,
}

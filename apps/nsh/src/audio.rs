//! App-owned raw PCM bridge. Construction never opens a microphone.
use nsh_core::prelude::*;
use serde::Deserialize;
use std::{
    collections::VecDeque,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/aec.rs"]
mod aec;
#[path = "audio/asr.rs"]
mod asr;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/doa.rs"]
mod doa;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/echo_gate.rs"]
mod echo_gate;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/fastpath/mod.rs"]
mod fastpath;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/fft.rs"]
mod fft;
#[path = "audio/gate.rs"]
mod gate;
#[cfg(target_os = "ios")]
#[path = "audio/ios.rs"]
mod ios;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/ios_policy.rs"]
mod ios_policy;
#[path = "audio/kws.rs"]
mod kws;
#[path = "audio/mel.rs"]
mod mel;
#[path = "audio/model_download.rs"]
mod model_download;
#[path = "audio/pcm.rs"]
mod pcm;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/render_align.rs"]
mod render_align;
#[path = "audio/sha256.rs"]
mod sha256;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
#[path = "audio/wake_ring.rs"]
mod wake_ring;
#[cfg(target_os = "ios")]
use ios as platform;
#[cfg(target_os = "android")]
#[path = "audio/android.rs"]
mod android;
#[cfg(target_os = "android")]
use android as platform;

#[path = "audio/cues.rs"]
mod cues;
#[path = "audio/webrtc_tap.rs"]
mod webrtc_tap;
pub(crate) use webrtc_tap::WebRtcAudioTap;

static AUDIO_OWNER: AtomicBool = AtomicBool::new(false);
type SharedAudio = Arc<Mutex<AudioBuffers>>;
const MAX_KWS_CHUNKS: usize = 50;
const MAX_GATE_CHUNKS: usize = 100;
const MAX_CASCADED_EVENTS: usize = 256;
#[derive(Clone, Copy, PartialEq, Eq)]
enum CaptureMode {
    KwsStandby,
    RealtimeCapture,
    CascadedCall,
}

#[derive(Clone, Default)]
struct CascadedSettings {
    gate: gate::GateConfig,
    streaming_enabled: bool,
    zipformer_dir: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CascadedConfigInput {
    asr_mode: Option<String>,
    pause_preset: Option<String>,
    vad_threshold_idle: Option<f32>,
    vad_threshold_speaking: Option<f32>,
    settle_ms: Option<u32>,
    pre_roll_ms: Option<u32>,
    streaming_enabled: Option<bool>,
    sense_voice_dir: Option<String>,
    zipformer_dir: Option<String>,
}

include!("audio/workers.rs");

include!("audio/buffers.rs");

include!("audio/packets.rs");

/// Explicit-lifetime mobile PCM capture/playback. Call stop on background/disconnect.
#[class]
pub struct VoiceAudio {
    aec_mode: aec::AecMode,
    shared: SharedAudio,
    active_shared: Arc<Mutex<SharedAudio>>,
    native: Option<platform::Audio>,
    capture: bool,
    owns_session: bool,
    kws_worker: Option<KwsWorker>,
    gate_worker: Option<GateWorker>,
    fastpath_worker: Option<FastPathWorker>,
    fastpath_engine: Arc<fastpath::FastPathEngine>,
    kws_directory: PathBuf,
    node_compat_files_dir: PathBuf,
    wake_generation: u32,
    wake_doa_enabled: bool,
    device_wake_doa_enabled: bool,
    cascaded: CascadedSettings,
    sense_voice: Arc<asr::SenseVoiceRunner>,
    system_tts: platform::SystemTts,
    downloader: model_download::ModelDownloadManager,
    webrtc_tap: Arc<WebRtcAudioTap>,
    webrtc_started_audio: bool,
}

include!("audio/bridge.rs");

include!("audio/status.rs");

include!("audio/device.rs");

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod platform {
    use super::SharedAudio;
    use std::sync::{Arc, Mutex};
    pub struct Audio;
    pub struct SystemTts;
    impl SystemTts {
        pub fn new(_: Arc<Mutex<SharedAudio>>) -> Self {
            Self
        }
        pub fn speak(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Err("tts.system:ERR_UNSUPPORTED_PLATFORM:System TTS requires iOS".into())
        }
        pub fn stop(&self) {}
    }
    pub fn permission() -> String {
        "unavailable".into()
    }
    pub fn request_permission() -> Result<String, String> {
        Err("Native voice audio requires iOS or Android".into())
    }
    pub fn orientation_sign() -> f64 {
        1.0
    }
    impl Audio {
        pub fn aec_status(&self, mode: super::aec::AecMode) -> super::aec::AecTelemetry {
            super::aec::AecTelemetry::idle(mode)
        }
        pub fn start(_: SharedAudio, _: super::aec::AecMode, _: bool) -> Result<Self, String> {
            Err("Native voice audio requires iOS or Android".into())
        }
        pub fn flush(&mut self) -> Result<(), String> {
            Ok(())
        }
        pub fn clear_playback(&mut self) {}
        pub fn set_playback_gain(&mut self, _: f64, _: u32) -> Result<(), String> {
            Ok(())
        }
        pub fn refresh(&mut self) {}
        pub fn route(&self) -> String {
            "unavailable".into()
        }
        pub fn playback_flusher(&self) -> Option<super::webrtc_tap::PlaybackFlusher> {
            None
        }
    }
}

#[cfg(test)]
#[path = "audio/bridge_tests.rs"]
mod bridge_tests;
#[cfg(test)]
#[path = "audio/fastpath_tests.rs"]
mod fastpath_tests;
#[cfg(test)]
#[path = "audio/gate_worker_tests.rs"]
mod gate_worker_tests;
#[cfg(test)]
#[path = "audio/perf_local_asr_bench_tests.rs"]
mod perf_local_asr_bench_tests;
#[cfg(test)]
#[path = "audio/wake_audio_round2_tests.rs"]
mod wake_audio_round2_tests;
#[cfg(test)]
#[path = "audio/wake_audio_tests.rs"]
mod wake_audio_tests;

use super::aec::AecMode;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct IosCapturePolicy {
    pub stereo_session: bool,
    pub session_mode: &'static str,
    pub enable_vpio: bool,
    pub fallback_to_software_on_vpio_fail: bool,
    pub use_software_aec: bool,
}

pub(super) fn resolve_ios_capture_policy(
    mode: AecMode,
    capture: bool,
    wake_doa_enabled: bool,
) -> IosCapturePolicy {
    if !capture {
        return IosCapturePolicy {
            stereo_session: false,
            session_mode: "AVAudioSessionModeSpokenAudio",
            enable_vpio: false,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: false,
        };
    }
    match (mode, wake_doa_enabled) {
        (AecMode::Auto, true) => IosCapturePolicy {
            stereo_session: true,
            session_mode: "AVAudioSessionModeDefault",
            enable_vpio: false,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: true,
        },
        (AecMode::Auto, false) => IosCapturePolicy {
            stereo_session: false,
            session_mode: "AVAudioSessionModeVoiceChat",
            enable_vpio: true,
            fallback_to_software_on_vpio_fail: true,
            use_software_aec: false,
        },
        (AecMode::System, _) => IosCapturePolicy {
            stereo_session: false,
            session_mode: "AVAudioSessionModeVoiceChat",
            enable_vpio: true,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: false,
        },
        (AecMode::Software, true) => IosCapturePolicy {
            stereo_session: true,
            session_mode: "AVAudioSessionModeDefault",
            enable_vpio: false,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: true,
        },
        (AecMode::Software, false) => IosCapturePolicy {
            stereo_session: false,
            session_mode: "AVAudioSessionModeDefault",
            enable_vpio: false,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: true,
        },
        (AecMode::Off, true) => IosCapturePolicy {
            stereo_session: true,
            session_mode: "AVAudioSessionModeDefault",
            enable_vpio: false,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: false,
        },
        (AecMode::Off, false) => IosCapturePolicy {
            stereo_session: false,
            session_mode: "AVAudioSessionModeDefault",
            enable_vpio: false,
            fallback_to_software_on_vpio_fail: false,
            use_software_aec: false,
        },
    }
}

//! Native WebRTC media engine for embodied control:
//! - Hardware H.264 video (iOS VideoToolbox / Android MediaCodec -> `str0m` RTP)
//! - Bidirectional 48 kHz Opus audio (`opus-pure` <-> `VoiceAudio` AEC3 capture/playback)
//! - Unordered `"teleop"` DataChannel (`servo.drive` / `body.stop` / `telemetry`)

mod codec;
mod lan_ip;
mod session;

#[cfg(test)]
mod tests;

pub(crate) use session::{
    EmbodiedWebRtcHost, MobileWebRtcCloseParams, MobileWebRtcIceParams, MobileWebRtcOfferParams,
    MobileWebRtcReconfigureParams, on_app_backgrounded,
};

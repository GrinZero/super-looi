//! Streaming, bounded mono PCM16 conversion. No audio is persisted.

pub const CAPTURE_RATE: u32 = 16_000;
pub const PLAYBACK_RATE: u32 = 24_000;
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub const PACKET_SAMPLES: usize = 320;
// 150 packets * 20 ms = 3000 ms bounded pre-capture FIFO for zero-wait wake-to-speech.
pub const MAX_CAPTURE_PACKETS: usize = 150;
pub const MAX_PLAYBACK_SAMPLES: usize = PLAYBACK_RATE as usize * 5;

#[cfg(any(target_os = "ios", test))]
pub fn quantize_sample(sample: f32) -> i16 {
    let sample = if sample.is_finite() { sample } else { 0.0 };
    (sample.clamp(-1.0, 1.0) * 32768.0)
        .round()
        .clamp(-32768.0, 32767.0) as i16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saturation_and_non_finite_are_safe() {
        assert_eq!(quantize_sample(-2.0), i16::MIN);
        assert_eq!(quantize_sample(2.0), i16::MAX);
        assert_eq!(quantize_sample(f32::NAN), 0);
    }
}

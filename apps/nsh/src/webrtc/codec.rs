//! Pure-Rust Opus 48 kHz mono voice codec (`opus-pure`) and PCM resampling helpers
//! bridging `VoiceAudio` (16 kHz capture / 24 kHz playback) with WebRTC RTP.

use opus_pure::{Application, MAX_PACKET_BYTES, OpusDecoder, OpusEncoder};

/// Standard 20 ms Opus frame size at 48 kHz mono.
pub(crate) const OPUS_FRAME_SAMPLES_48K: usize = 960;

/// Maximum decoded mono samples per Opus packet (120 ms @ 48 kHz).
const MAX_DECODE_SAMPLES_48K: usize = 5760;

/// Encodes 16 kHz (or direct 48 kHz) mono PCM16 into 48 kHz 20 ms Opus packets.
pub(crate) struct OpusVoiceEncoder {
    encoder: OpusEncoder,
    last_16k_sample: i16,
    has_prev_sample: bool,
    pending_48k: Vec<i16>,
    packet_buf: Vec<u8>,
}

impl OpusVoiceEncoder {
    pub(crate) fn new() -> Result<Self, String> {
        let mut encoder = OpusEncoder::new(48_000, 1, Application::Voip)
            .map_err(|e| format!("Failed to initialize pure-Rust Opus encoder: {e}"))?;
        encoder.bitrate_bps = 32_000;
        Ok(Self {
            encoder,
            last_16k_sample: 0,
            has_prev_sample: false,
            pending_48k: Vec::with_capacity(OPUS_FRAME_SAMPLES_48K * 2),
            packet_buf: vec![0u8; MAX_PACKET_BYTES],
        })
    }

    /// Upsamples 16 kHz mono PCM16 to 48 kHz (exact 3x linear interpolation) and
    /// returns zero or more encoded 20 ms (960-sample) Opus packets.
    pub(crate) fn push_pcm_16k(&mut self, samples_16k: &[i16]) -> Vec<Vec<u8>> {
        if samples_16k.is_empty() {
            return Vec::new();
        }
        self.pending_48k.reserve(samples_16k.len() * 3);
        for &cur in samples_16k {
            let prev = if self.has_prev_sample {
                self.last_16k_sample
            } else {
                self.has_prev_sample = true;
                cur
            };
            let p = prev as i32;
            let c = cur as i32;
            self.pending_48k.push(((p * 2 + c) / 3) as i16);
            self.pending_48k.push(((p + c * 2) / 3) as i16);
            self.pending_48k.push(cur);
            self.last_16k_sample = cur;
        }

        let mut packets = Vec::new();
        while self.pending_48k.len() >= OPUS_FRAME_SAMPLES_48K {
            let frame = &self.pending_48k[..OPUS_FRAME_SAMPLES_48K];
            if let Ok(n) =
                self.encoder
                    .encode_s16(frame, OPUS_FRAME_SAMPLES_48K, &mut self.packet_buf)
                && n > 0
            {
                packets.push(self.packet_buf[..n].to_vec());
            }
            self.pending_48k.drain(..OPUS_FRAME_SAMPLES_48K);
        }
        packets
    }

    /// Directly encodes one 48 kHz mono 20 ms (960-sample) PCM16 frame.
    #[cfg(test)]
    pub(crate) fn encode_frame_48k(&mut self, frame_48k: &[i16]) -> Result<Vec<u8>, String> {
        if frame_48k.len() != OPUS_FRAME_SAMPLES_48K {
            return Err(format!(
                "Expected {} samples for 20ms @ 48kHz, got {}",
                OPUS_FRAME_SAMPLES_48K,
                frame_48k.len()
            ));
        }
        let n = self
            .encoder
            .encode_s16(frame_48k, OPUS_FRAME_SAMPLES_48K, &mut self.packet_buf)
            .map_err(|e| format!("Opus encode failed: {e}"))?;
        Ok(self.packet_buf[..n].to_vec())
    }
}

/// Decodes incoming WebRTC Opus packets to 48 kHz mono PCM16 and downsamples to 24 kHz
/// for `VoiceAudio` speaker playback + AEC3 render reference.
pub(crate) struct OpusVoiceDecoder {
    decoder: OpusDecoder,
    decode_buf: Vec<i16>,
}

impl OpusVoiceDecoder {
    pub(crate) fn new() -> Result<Self, String> {
        let decoder = OpusDecoder::new(48_000, 1)
            .map_err(|e| format!("Failed to initialize pure-Rust Opus decoder: {e}"))?;
        Ok(Self {
            decoder,
            decode_buf: vec![0i16; MAX_DECODE_SAMPLES_48K],
        })
    }

    /// Decodes an Opus packet to 48 kHz mono PCM16.
    #[cfg(test)]
    pub(crate) fn decode_to_48k(&mut self, packet: &[u8]) -> Result<Vec<i16>, String> {
        if packet.is_empty() {
            return Ok(Vec::new());
        }
        let samples = self
            .decoder
            .decode_s16(packet, MAX_DECODE_SAMPLES_48K, &mut self.decode_buf)
            .map_err(|e| format!("Opus decode failed: {e}"))?;
        Ok(self.decode_buf[..samples].to_vec())
    }

    /// Decodes an Opus packet and decimates 48 kHz -> 24 kHz (exact 2:1 averaging filter).
    pub(crate) fn decode_to_24k(&mut self, packet: &[u8]) -> Result<Vec<i16>, String> {
        if packet.is_empty() {
            return Ok(Vec::new());
        }
        let samples_48k = self
            .decoder
            .decode_s16(packet, MAX_DECODE_SAMPLES_48K, &mut self.decode_buf)
            .map_err(|e| format!("Opus decode failed: {e}"))?;
        let out_len = samples_48k / 2;
        let mut out_24k = Vec::with_capacity(out_len);
        for pair in self.decode_buf[..out_len * 2].as_chunks::<2>().0 {
            out_24k.push(((pair[0] as i32 + pair[1] as i32) >> 1) as i16);
        }
        Ok(out_24k)
    }
}

/// Checks whether an H.264 Annex-B byte buffer contains an IDR slice NALU (type 5).
#[cfg(test)]
pub(crate) fn is_annex_b_keyframe(data: &[u8]) -> bool {
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            let nalu_idx = if data[i + 2] == 1 {
                Some(i + 3)
            } else if i + 4 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                Some(i + 4)
            } else {
                None
            };
            if let Some(idx) = nalu_idx {
                if (data[idx] & 0x1F) == 5 {
                    return true;
                }
                i = idx + 1;
                continue;
            }
        }
        i += 1;
    }
    false
}

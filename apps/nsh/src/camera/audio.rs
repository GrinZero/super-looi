//! MISS audio belongs to the preview consumer of a shared video session.
use super::media::Decoder;
use opus_decoder::OpusDecoder;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Audio {
    requested_at: Option<Instant>,
    playing: bool,
    error: Option<String>,
    opus: Option<OpusDecoder>,
}

impl Audio {
    pub fn request(&mut self, enabled: bool, output: &Decoder) {
        output.stop_audio();
        *self = Self {
            requested_at: enabled.then(Instant::now),
            ..Self::default()
        };
    }

    pub fn status(&self) -> &str {
        if let Some(error) = &self.error {
            error
        } else if self.playing {
            "playing"
        } else if self.requested_at.is_some() {
            "waiting"
        } else {
            "off"
        }
    }

    pub fn check_deadline(&self) -> Result<(), String> {
        if !self.playing
            && self
                .requested_at
                .is_some_and(|time| time.elapsed() >= Duration::from_secs(10))
        {
            return Err("[stage=camera.audio.receive code=camera_audio_timeout] no audio packet within 10 seconds".into());
        }
        Ok(())
    }

    pub fn fail(&mut self, error: String, output: &Decoder) {
        self.request(false, output);
        self.error = Some(error);
    }

    pub fn receive(
        &mut self,
        codec: u32,
        flags: u32,
        bytes: &[u8],
        output: &Decoder,
    ) -> Result<(), String> {
        if self.requested_at.is_none() {
            return Ok(());
        }
        let rate = if codec == 1032 {
            48000
        } else if (flags >> 3) & 15 == 0 {
            8000
        } else {
            16000
        };
        let samples = match codec {
            1026 | 1027 => bytes.iter().map(|&b| decode_g711(codec, b)).collect(),
            1024 if bytes.len().is_multiple_of(2) => bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| i16::from_le_bytes([b[0], b[1]]))
                .collect(),
            1032 => {
                let error = |e| format!("[stage=camera.audio.opus] {e}");
                if self.opus.is_none() {
                    self.opus = Some(OpusDecoder::new(rate, 1).map_err(error)?);
                }
                let decoder = self.opus.as_mut().unwrap();
                let mut samples = vec![0; decoder.max_frame_size_per_channel()];
                let size = decoder.decode(bytes, &mut samples, false).map_err(error)?;
                samples.truncate(size);
                samples
            }
            _ => {
                return Err(format!(
                    "[stage=camera.audio.decode code={codec}] unsupported audio packet ({} bytes)",
                    bytes.len()
                ));
            }
        };
        if !samples.is_empty() {
            self.playing |= output.play_audio(rate, &samples)?;
        }
        Ok(())
    }
}

fn decode_g711(codec: u32, byte: u8) -> i16 {
    if codec == 1026 {
        let bits = !byte;
        let magnitude = (((i32::from(bits & 15) << 3) + 132) << ((bits >> 4) & 7)) - 132;
        if bits & 128 != 0 {
            -magnitude as i16
        } else {
            magnitude as i16
        }
    } else {
        let bits = byte ^ 0x55;
        let segment = (bits >> 4) & 7;
        let linear = i16::from(bits & 15) << 4;
        let magnitude = if segment == 0 {
            linear + 8
        } else {
            (linear + 264) << (segment - 1)
        };
        if bits & 128 != 0 {
            magnitude
        } else {
            -magnitude
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn g711_silence_and_peaks() {
        assert_eq!(
            [0xff, 0x7f, 0x00, 0x80].map(|b| decode_g711(1026, b)),
            [0, 0, -32124, 32124]
        );
        assert_eq!(
            [0xd5, 0x55, 0xaa, 0x2a].map(|b| decode_g711(1027, b)),
            [8, -8, 32256, -32256]
        );
    }
}

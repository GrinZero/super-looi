fn install_render_tap(
    mixer: &AnyObject,
    session: &AnyObject,
    aec: Arc<AecEngine>,
    shared: SharedAudio,
) -> Result<(), String> {
    unsafe {
        let format: Retained<AnyObject> = msg_send![mixer, outputFormatForBus: 0usize];
        let channels: u32 = msg_send![&format, channelCount];
        let rate: f64 = msg_send![&format, sampleRate];
        let kind: usize = msg_send![&format, commonFormat];
        let interleaved: bool = msg_send![&format, isInterleaved];
        if !(1..=8).contains(&channels) || !(8_000.0..=192_000.0).contains(&rate) || kind != 1 {
            return Err(format!(
                "audio.aec.mixer:ERR_FORMAT:channels={channels},rate={rate},format={kind}"
            ));
        }
        // Route changes stop the engine, so these session latencies belong to this tap.
        let input: f64 = msg_send![session, inputLatency];
        let output: f64 = msg_send![session, outputLatency];
        let delay = (input.is_finite() && input >= 0. && output.is_finite() && output >= 0.)
            .then(|| ((input + output) * 1000.).round() as i32);
        let channels = channels as usize;
        let scratch = Mutex::new(Vec::<f32>::with_capacity(32_768));
        let tap = RcBlock::new(move |buffer: *mut AnyObject, _time: *mut AnyObject| {
            let Some(buffer) = buffer.as_ref() else {
                return;
            };
            let length: u32 = msg_send![buffer, frameLength];
            let data: *const *const f32 = msg_send![buffer, floatChannelData];
            if data.is_null() || !(1..=32_768).contains(&length) {
                return;
            }
            // Interleaved AVAudioPCMBuffer has one pointer, planar buffers have one per channel.
            let planes = std::slice::from_raw_parts(data, if interleaved { 1 } else { channels });
            if planes.iter().any(|p| p.is_null()) {
                return;
            }
            let mut mono = scratch.lock().unwrap_or_else(|e| e.into_inner());
            mono.clear();
            mono.resize(length as usize, 0.);
            if interleaved {
                let samples = std::slice::from_raw_parts(planes[0], mono.len() * channels);
                for (to, frame) in mono.iter_mut().zip(samples.chunks_exact(channels)) {
                    *to = frame.iter().sum::<f32>() / channels as f32;
                }
            } else {
                for &ptr in planes {
                    let samples = std::slice::from_raw_parts(ptr, mono.len());
                    for (to, &sample) in mono.iter_mut().zip(samples) {
                        *to += sample / channels as f32;
                    }
                }
            }
            if let Err(error) = aec.push_render_f32(&mono, rate.round() as u32, delay)
                && let Ok(mut state) = shared.lock()
            {
                state.fail("AEC_RENDER", &error);
            }
        });
        let _: () =
            msg_send![mixer,installTapOnBus:0usize,bufferSize:480u32,format:&*format,block:&*tap];
    }
    Ok(())
}

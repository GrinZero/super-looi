fn install_render_tap(mixer: &AnyObject, aec: Arc<AecEngine>) -> Result<(), String> {
    unsafe {
        let format: Retained<AnyObject> = msg_send![mixer,outputFormatForBus:0usize];
        let channels: u32 = msg_send![&format, channelCount];
        let rate: f64 = msg_send![&format, sampleRate];
        let kind: usize = msg_send![&format, commonFormat];
        let interleaved: bool = msg_send![&format, isInterleaved];
        if channels == 0 || rate < 1. || kind != 1 {
            return Err(format!(
                "audio.aec.mixer:ERR_FORMAT:channels={channels},rate={rate},format={kind}"
            ));
        }
        let tap = RcBlock::new(move |buffer: *mut AnyObject, _time: *mut AnyObject| {
            let length: u32 = msg_send![buffer, frameLength];
            let data: *const *const f32 = msg_send![buffer, floatChannelData];
            let mut mono = vec![0.; length as usize];
            for c in 0..channels as usize {
                for (i, x) in mono.iter_mut().enumerate() {
                    *x += if interleaved {
                        *(*data).add(i * channels as usize + c)
                    } else {
                        *(*data.add(c)).add(i)
                    } / channels as f32;
                }
            }
            aec.push_render_f32(&mono, rate.round() as u32, None);
        });
        let _: () =
            msg_send![mixer,installTapOnBus:0usize,bufferSize:480u32,format:&*format,block:&*tap];
    }
    Ok(())
}

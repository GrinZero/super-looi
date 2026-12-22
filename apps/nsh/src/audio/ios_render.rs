#[repr(C)]
struct MachTimebaseInfo {
    numer: u32,
    denom: u32,
}

unsafe extern "C" {
    fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
}

fn host_time_to_ns(ticks: u64) -> Option<u64> {
    if ticks == 0 {
        return None;
    }
    let mut info = MachTimebaseInfo { numer: 0, denom: 0 };
    if unsafe { mach_timebase_info(&mut info) } != 0 || info.denom == 0 {
        return None;
    }
    let ns = (u128::from(ticks) * u128::from(info.numer)) / u128::from(info.denom);
    u64::try_from(ns).ok()
}

unsafe fn read_audio_time(time: *mut AnyObject) -> (Option<u64>, Option<i64>) {
    let Some(t) = (unsafe { time.as_ref() }) else {
        return (None, None);
    };
    let host_valid: bool = unsafe { msg_send![t, isHostTimeValid] };
    let sample_valid: bool = unsafe { msg_send![t, isSampleTimeValid] };
    let host_ns = if host_valid {
        let ticks: u64 = unsafe { msg_send![t, hostTime] };
        host_time_to_ns(ticks)
    } else {
        None
    };
    let sample_time = if sample_valid {
        Some(unsafe { msg_send![t, sampleTime] })
    } else {
        None
    };
    (host_ns, sample_time)
}

unsafe fn read_session_latencies(session: &AnyObject) -> (Option<f64>, Option<f64>) {
    let input: f64 = unsafe { msg_send![session, inputLatency] };
    let output: f64 = unsafe { msg_send![session, outputLatency] };
    (
        (input.is_finite() && input >= 0.0).then_some(input),
        (output.is_finite() && output >= 0.0).then_some(output),
    )
}

fn install_render_tap(
    mixer: &AnyObject,
    session: Retained<AnyObject>,
    aec: Arc<AecEngine>,
    aligner: Arc<super::render_align::DelayAligner>,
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
        let (in_lat, out_lat) = read_session_latencies(&session);
        aligner.observe_render(None, None, 480, rate, in_lat, out_lat);
        let channels = channels as usize;
        let scratch = Mutex::new(Vec::<f32>::with_capacity(32_768));
        let tap = RcBlock::new(move |buffer: *mut AnyObject, time: *mut AnyObject| {
            let Some(buffer) = buffer.as_ref() else {
                return;
            };
            let length: u32 = msg_send![buffer, frameLength];
            let data: *const *const f32 = msg_send![buffer, floatChannelData];
            if data.is_null() || !(1..=32_768).contains(&length) {
                return;
            }
            let (host_ns, sample_time) = read_audio_time(time);
            let (in_lat, out_lat) = read_session_latencies(&session);
            let delay = aligner.observe_render(host_ns, sample_time, length, rate, in_lat, out_lat);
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

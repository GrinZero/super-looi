//! Android DoA geometry metadata lookup and stereo-to-16kHz capture processing helper.
use super::super::aec::{AecEngine, AntiAliasedResampler};
use super::super::doa::{DEFAULT_LANDSCAPE_BASELINE_M, MicArrayGeometry};
use super::super::wake_ring::SharedWakeRing;
use super::super::{SharedAudio, pcm};
use crate::android_jni::{self, CachedClass};
use jni::objects::JString;

static META_CLASS: CachedClass = CachedClass::new("com.superlooi.nsh.WakeAudioMetadata");

pub fn orientation_sign() -> f64 {
    let Ok(vm) = android_jni::java_vm() else {
        return 1.0;
    };
    let Ok(mut env) = vm.attach_current_thread() else {
        return 1.0;
    };
    let res = env.with_local_frame(8, |env| {
        let class = META_CLASS.get(env)?;
        env.call_static_method(class, "displayOrientationSign", "()I", &[])?
            .i()
    });
    match res {
        Ok(sign) if sign < 0 => -1.0,
        _ => {
            let _ = env.exception_clear();
            1.0
        }
    }
}

pub fn mic_geometry() -> MicArrayGeometry {
    let Ok(vm) = android_jni::java_vm() else {
        return MicArrayGeometry::default();
    };
    let Ok(mut env) = vm.attach_current_thread() else {
        return MicArrayGeometry::default();
    };
    let raw: Result<String, jni::errors::Error> = env.with_local_frame(8, |env| {
        let class = META_CLASS.get(env)?;
        let val = env
            .call_static_method(class, "micGeometrySpec", "()Ljava/lang/String;", &[])?
            .l()?;
        Ok(env.get_string(&JString::from(val))?.into())
    });
    let Ok(spec) = raw else {
        let _ = env.exception_clear();
        return MicArrayGeometry::default();
    };
    let mut parts = spec.splitn(3, '|');
    let baseline = parts
        .next()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.03)
        .unwrap_or(DEFAULT_LANDSCAPE_BASELINE_M);
    let sign = parts
        .next()
        .and_then(|s| s.parse::<f64>().ok())
        .map(|v| if v < 0.0 { -1.0 } else { 1.0 })
        .unwrap_or(1.0);
    let source = parts
        .next()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("default_landscape")
        .to_owned();
    MicArrayGeometry {
        baseline_m: baseline,
        orientation_sign: sign,
        source,
    }
}

pub fn process_captured_chunk(
    raw_interleaved: &[i16],
    channels: usize,
    in_rate: u32,
    resampler: &mut AntiAliasedResampler,
    aec: Option<&AecEngine>,
    delay_ctx: Option<(&super::super::render_align::DelayAligner, f64, f64)>,
    shared: &SharedAudio,
    wake_ring: &SharedWakeRing,
    downmixed: &mut Vec<i16>,
    clean: &mut Vec<i16>,
    bytes: &mut Vec<u8>,
) -> Result<(), String> {
    bytes.clear();
    let mono_slice = if channels == 1 && in_rate == pcm::CAPTURE_RATE {
        raw_interleaved
    } else {
        downmixed.clear();
        for frame in raw_interleaved.chunks_exact(channels) {
            let sum: f32 = frame.iter().map(|&s| f32::from(s) / 32768.0).sum();
            let mono = sum / (channels as f32);
            for q in resampler.push(mono) {
                let clamped = if q.is_finite() {
                    q.clamp(-1.0, 1.0)
                } else {
                    0.0
                };
                downmixed.push((clamped * 32768.0).round().clamp(-32768.0, 32767.0) as i16);
            }
        }
        downmixed.as_slice()
    };
    let samples = if let Some(engine) = aec {
        if let Some((aligner, out_wait_ms, in_age_ms)) = delay_ctx {
            engine.process_capture_16k_i16_with_delay(mono_slice, clean, |subframe_idx| {
                let raw_ms = super::super::render_align::DelayAligner::android_subframe_delay_ms(
                    out_wait_ms,
                    in_age_ms,
                    subframe_idx,
                );
                aligner.observe_queue_delay_ms(f64::from(raw_ms), 0.0)
            })?;
        } else {
            engine.process_capture_16k_i16(mono_slice, clean)?;
        }
        clean.as_slice()
    } else {
        mono_slice
    };
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    if channels >= 2 {
        wake_ring.push_if_enabled(raw_interleaved, channels);
    }
    if let Ok(mut state) = shared.lock() {
        state.captured(bytes);
    }
    Ok(())
}

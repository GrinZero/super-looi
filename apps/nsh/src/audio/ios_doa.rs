//! Rust FFI bindings for `native/ios/WakeAudioIos.m` stereo BuiltInMic configuration.
use serde_json::Value;
use std::ffi::{CStr, c_char};

pub const MAX_TAP_FRAMES: usize = 32_768;

pub struct TapScratch {
    pub mono: Vec<f32>,
    pub raw: Vec<i16>,
    pub clean: Vec<i16>,
    pub bytes: Vec<u8>,
    pub stereo: Vec<i16>,
}

impl TapScratch {
    pub fn new() -> Self {
        Self {
            mono: vec![0.0; MAX_TAP_FRAMES],
            raw: Vec::with_capacity(MAX_TAP_FRAMES),
            clean: Vec::with_capacity(MAX_TAP_FRAMES),
            bytes: Vec::with_capacity(MAX_TAP_FRAMES * 2),
            stereo: Vec::with_capacity(MAX_TAP_FRAMES * 2),
        }
    }

    pub unsafe fn fill_mono_and_stereo(&mut self, pointers: &[*const f32], len: usize) {
        let channels = pointers.len();
        self.mono[..len].fill(0.0);
        for &pointer in pointers {
            for (to, &from) in self.mono[..len]
                .iter_mut()
                .zip(unsafe { std::slice::from_raw_parts(pointer, len) })
            {
                *to += from / channels as f32;
            }
        }
        if channels >= 2 {
            self.stereo.clear();
            let p0 = unsafe { std::slice::from_raw_parts(pointers[0], len) };
            let p1 = unsafe { std::slice::from_raw_parts(pointers[1], len) };
            for i in 0..len {
                self.stereo.push(super::pcm::quantize_sample(p0[i]));
                self.stereo.push(super::pcm::quantize_sample(p1[i]));
            }
        }
    }
}

unsafe extern "C" {
    fn looi_wake_audio_free_cstr(ptr: *mut c_char);
    fn looi_wake_audio_orientation_sign() -> i32;
    fn looi_wake_audio_configure_stereo(stereo_preferred: bool) -> *mut c_char;
}

pub struct IosStereoSession {
    pub doa_available: bool,
    pub orientation_sign: f64,
    pub degrade_code: String,
    pub degrade_reason: String,
}

pub fn orientation_sign() -> f64 {
    let sign = unsafe { looi_wake_audio_orientation_sign() };
    if sign < 0 { -1.0 } else { 1.0 }
}

pub fn configure_stereo_session(stereo_preferred: bool) -> Result<IosStereoSession, String> {
    let ptr = unsafe { looi_wake_audio_configure_stereo(stereo_preferred) };
    if ptr.is_null() {
        return Err("iOS stereo session configuration returned null".into());
    }
    let json = unsafe {
        let text = CStr::from_ptr(ptr).to_string_lossy().into_owned();
        looi_wake_audio_free_cstr(ptr);
        text
    };
    let parsed: Value = serde_json::from_str(&json).unwrap_or_default();
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = parsed["degradeCode"].as_str().unwrap_or("ERR_IOS_AUDIO");
        let reason = parsed["degradeReason"].as_str().unwrap_or(json.as_str());
        return Err(format!("iOS stereo session failed ({code}): {reason}"));
    }
    Ok(IosStereoSession {
        doa_available: parsed["doaAvailable"].as_bool().unwrap_or(false),
        orientation_sign: if parsed["orientationSign"].as_i64().unwrap_or(1) < 0 {
            -1.0
        } else {
            1.0
        },
        degrade_code: parsed["degradeCode"].as_str().unwrap_or("").to_owned(),
        degrade_reason: parsed["degradeReason"].as_str().unwrap_or("").to_owned(),
    })
}

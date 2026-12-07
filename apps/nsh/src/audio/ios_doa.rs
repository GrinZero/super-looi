//! Rust FFI bindings for `native/ios/WakeAudioIos.m` stereo BuiltInMic configuration.
use serde_json::Value;
use std::ffi::{CStr, c_char};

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

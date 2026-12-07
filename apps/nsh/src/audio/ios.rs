//! AVAudioEngine ownership stays in the app crate, independent of the NSH host.
use super::aec::{AecEngine, AecMode, AecTelemetry, AntiAliasedResampler};
use super::{CascadedAudioEvent, SharedAudio, doa, pcm};

#[path = "ios_doa.rs"]
mod ios_doa;
use crate::application_lifecycle;
use block2::RcBlock;
pub use ios_doa::orientation_sign;
use objc2::{
    msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject},
};
use objc2_foundation::NSString;
use std::{
    ffi::{CStr, CString, c_char, c_void},
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::JoinHandle,
};

unsafe extern "C" {
    fn looi_player_set_gain(player_ptr: *const c_void, target_gain: f32, ramp_ms: u32);
    fn looi_system_tts_create(
        ctx: *mut c_void,
        on_progress: unsafe extern "C" fn(*mut c_void, *const c_char, u32, u32),
        on_done: unsafe extern "C" fn(*mut c_void, *const c_char, u8),
    ) -> *mut c_void;
    fn looi_system_tts_speak(
        handle: *mut c_void,
        uid: *const c_char,
        text: *const c_char,
        lang: *const c_char,
    ) -> i32;
    fn looi_system_tts_stop(handle: *mut c_void);
    fn looi_system_tts_destroy(handle: *mut c_void);
}

static SESSION_RESTORE: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);

#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {
    static AVAudioSessionInterruptionNotification: *const NSString;
    static AVAudioSessionRouteChangeNotification: *const NSString;
    static AVAudioEngineConfigurationChangeNotification: *const NSString;
}

#[link(name = "UIKit", kind = "framework")]
unsafe extern "C" {
    static UIApplicationWillResignActiveNotification: *const NSString;
    static UIApplicationDidEnterBackgroundNotification: *const NSString;
}

fn class(name: &std::ffi::CStr) -> Result<&'static AnyClass, String> {
    AnyClass::get(name).ok_or_else(|| "Native audio framework unavailable".into())
}

fn session() -> Result<Retained<AnyObject>, String> {
    // SAFETY: documented AVAudioSession singleton selector.
    unsafe { Ok(msg_send![class(c"AVAudioSession")?, sharedInstance]) }
}

fn audio_failure(stage: &str, error: Option<&AnyObject>) -> String {
    let Some(error) = error else {
        return format!("iOS audio {stage} failed: API returned NO without NSError");
    };
    unsafe {
        let domain: Retained<NSString> = msg_send![error, domain];
        let code: isize = msg_send![error, code];
        let reason: Retained<NSString> = msg_send![error, localizedDescription];
        format!("iOS audio {stage} failed: {domain} ({code}): {reason}")
    }
}

pub fn permission() -> String {
    let Ok(session) = session() else {
        return "unavailable".into();
    };
    // AVAudioSessionRecordPermission values are four-character constants.
    let value: usize = unsafe { msg_send![&session, recordPermission] };
    match value {
        0x67726e74 => "granted",
        0x64656e79 => "denied",
        0x756e6474 => "undetermined",
        _ => "unknown",
    }
    .into()
}

pub fn request_permission() -> Result<String, String> {
    if !application_lifecycle::is_active() {
        return Err("Microphone permission requires an active application".into());
    }
    unsafe {
        let bundle: Retained<AnyObject> = msg_send![class(c"NSBundle")?, mainBundle];
        let key = NSString::from_str("NSMicrophoneUsageDescription");
        let description: Option<Retained<AnyObject>> =
            msg_send![&bundle, objectForInfoDictionaryKey: &*key];
        if description.is_none() {
            return Err("Microphone usage description is missing from the native plugin".into());
        }
        let session = session()?;
        if permission() == "undetermined" {
            let completion = RcBlock::new(move |_granted: objc2::runtime::Bool| {});
            let _: () = msg_send![&session, requestRecordPermission: &*completion];
        }
    }
    Ok(permission())
}

include!("ios_render.rs");

pub struct Audio {
    telemetry: AecTelemetry,
    aec: Option<Arc<AecEngine>>,
    shared: SharedAudio,
    engine: Retained<AnyObject>,
    player: Retained<AnyObject>,
    input: Option<Retained<AnyObject>>,
    format: Retained<AnyObject>,
    session: Retained<AnyObject>,
    before_category: Retained<NSString>,
    before_mode: Retained<NSString>,
    before_options: usize,
    mixer_tap: Option<Retained<AnyObject>>,
    tap_installed: bool,
    interrupted: Arc<AtomicBool>,
    observers: Vec<Retained<AnyObject>>,
}

impl Audio {
    pub fn aec_status(&self, _mode: AecMode) -> AecTelemetry {
        let mut status = self.telemetry.clone();
        if let Some(aec) = &self.aec {
            (status.delay_ms, status.erle_db) = aec.metrics();
        }
        status
    }

    pub fn start(shared: SharedAudio, mode: AecMode, capture: bool) -> Result<Self, String> {
        // A new session must not race the previous session's category restore.
        let restoring = SESSION_RESTORE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(restoring) = restoring {
            let _ = restoring.join();
        }
        if !application_lifecycle::is_active() {
            return Err("Voice audio requires an active application".into());
        }
        if capture && permission() != "granted" {
            return Err(format!("Microphone permission is {}", permission()));
        }
        // All selectors and signatures below are AVFAudio's documented API.
        unsafe {
            let session = session()?;
            let before_category = msg_send![&session, category];
            let before_mode = msg_send![&session, mode];
            let before_options = msg_send![&session, categoryOptions];
            let engine: Retained<AnyObject> = msg_send![class(c"AVAudioEngine")?, new];
            let player: Retained<AnyObject> = msg_send![class(c"AVAudioPlayerNode")?, new];
            let alloc: Allocated<AnyObject> = msg_send![class(c"AVAudioFormat")?, alloc];
            let format: Option<Retained<AnyObject>> = msg_send![alloc, initStandardFormatWithSampleRate: pcm::PLAYBACK_RATE as f64, channels: 1u32];
            let format = format.ok_or("Cannot create voice PCM format")?;
            let mut audio = Self {
                telemetry: AecTelemetry::idle(mode),
                aec: None,
                mixer_tap: None,
                shared,
                engine,
                player,
                input: None,
                format,
                session,
                before_category,
                before_mode,
                before_options,
                tap_installed: false,
                interrupted: Arc::new(AtomicBool::new(false)),
                observers: Vec::new(),
            };
            let wake_doa_enabled = audio
                .shared
                .lock()
                .map(|s| s.wake_doa_enabled)
                .unwrap_or(true);
            let zero_switch_stereo = capture && mode != AecMode::System && wake_doa_enabled;
            let mut ios_stereo = None;
            if zero_switch_stereo {
                let stereo_info = ios_doa::configure_stereo_session(true)?;
                ios_stereo = Some(stereo_info);
            } else {
                let category = NSString::from_str(if capture {
                    "AVAudioSessionCategoryPlayAndRecord"
                } else {
                    "AVAudioSessionCategoryPlayback"
                });
                let session_mode = NSString::from_str(if capture && mode == AecMode::System {
                    "AVAudioSessionModeVoiceChat"
                } else if capture {
                    "AVAudioSessionModeDefault"
                } else {
                    "AVAudioSessionModeSpokenAudio"
                });
                let mut error: *mut AnyObject = ptr::null_mut();
                let configured: bool = msg_send![&audio.session, setCategory: &*category, mode: &*session_mode, options: if capture { 12usize } else { 0usize }, error: &mut error];
                if !configured {
                    return Err(audio_failure("set_category", error.as_ref()));
                }
                error = ptr::null_mut();
                let active: bool = msg_send![&audio.session, setActive: true, error: &mut error];
                if !active {
                    return Err(audio_failure("activate_session", error.as_ref()));
                }
            }
            if capture {
                let input: Retained<AnyObject> = msg_send![&audio.engine, inputNode];
                if zero_switch_stereo {
                    audio.telemetry.software();
                } else if mode == AecMode::System {
                    let mut error: *mut AnyObject = ptr::null_mut();
                    let ok: bool =
                        msg_send![&input,setVoiceProcessingEnabled:true,error:&mut error];
                    let enabled: bool = msg_send![&input, isVoiceProcessingEnabled];
                    let query: bool =
                        msg_send![&input,respondsToSelector:objc2::sel!(isVoiceProcessingBypassed)];
                    let bypassed = query && {
                        let flag: bool = msg_send![&input, isVoiceProcessingBypassed];
                        flag
                    };
                    let t = &mut audio.telemetry;
                    t.system_available = ok;
                    t.system_enabled = enabled;
                    t.bypassed = bypassed;
                    t.backend = "ios_vpio".into();
                    t.active = enabled && !bypassed;
                    if !ok {
                        t.detail = audio_failure("enable_voice_processing", error.as_ref());
                    } else if !enabled {
                        t.detail = "iOS isVoiceProcessingEnabled returned false".into();
                    }
                } else if mode == AecMode::Software {
                    audio.telemetry.software();
                }
                if audio.telemetry.backend == "sonora_aec3" {
                    audio.aec = Some(Arc::new(AecEngine::new()));
                }
                audio.input = Some(input);
            }
            let _: () = msg_send![&audio.engine, attachNode: &*audio.player];
            let mixer: Retained<AnyObject> = msg_send![&audio.engine, mainMixerNode];
            let _: () = msg_send![&audio.engine, connect: &*audio.player, to: &*mixer, format: &*audio.format];
            if let Some(input) = &audio.input {
                let format: Retained<AnyObject> = msg_send![input, outputFormatForBus: 0usize];
                // Voice-processing I/O requires matching client formats on both
                // nodes; the mixer converts the 24 kHz playback into this format.
                if audio.telemetry.system_enabled {
                    let output: Retained<AnyObject> = msg_send![&audio.engine, outputNode];
                    let _: () =
                        msg_send![&audio.engine, connect: &*mixer, to: &*output, format: &*format];
                }
                let rate: f64 = msg_send![&format, sampleRate];
                let channels: u32 = msg_send![&format, channelCount];
                let common_format: usize = msg_send![&format, commonFormat];
                let interleaved: bool = msg_send![&format, isInterleaved];
                if !(8_000.0..=192_000.0).contains(&rate)
                    || channels == 0
                    || channels > 8
                    || common_format != 1
                    || interleaved
                {
                    return Err("Microphone PCM format unavailable".into());
                }
                if let Some(stereo_info) = ios_stereo {
                    let doa_avail = stereo_info.doa_available && channels >= 2;
                    let (degrade_code, degrade_reason) = if !stereo_info.doa_available {
                        (stereo_info.degrade_code, stereo_info.degrade_reason)
                    } else if channels < 2 {
                        (
                            "ERR_DOA_MONO_ONLY".into(),
                            format!("inputNode opened {channels} ch instead of stereo"),
                        )
                    } else {
                        (String::new(), String::new())
                    };
                    if let Ok(mut st) = audio.shared.lock() {
                        st.configure_stereo_doa(
                            rate.round() as u32,
                            channels,
                            doa_avail,
                            doa::MicArrayGeometry {
                                baseline_m: doa::DEFAULT_LANDSCAPE_BASELINE_M,
                                orientation_sign: stereo_info.orientation_sign,
                                source: "ios_stereo".into(),
                            },
                            degrade_code,
                            degrade_reason,
                        );
                    }
                }
                if let Some(aec) = audio.aec.clone() {
                    install_render_tap(&mixer, &audio.session, aec, audio.shared.clone())?;
                    audio.mixer_tap = Some(mixer);
                }
                let aec = audio.aec.clone();
                let capture_shared = audio.shared.clone();
                let converter = Mutex::new(AntiAliasedResampler::new(rate.round() as u32));
                let stereo_scratch = Mutex::new(Vec::<i16>::with_capacity(2048));
                let tap = RcBlock::new(move |buffer: *mut AnyObject, _time: *mut AnyObject| {
                    let Some(buffer) = buffer.as_ref() else {
                        return;
                    };
                    let length: u32 = msg_send![buffer, frameLength];
                    let data: *const *const f32 = msg_send![buffer, floatChannelData];
                    if data.is_null() || length == 0 || length > 32_768 {
                        return;
                    }
                    let pointers = std::slice::from_raw_parts(data, channels as usize);
                    if pointers.iter().any(|p| p.is_null()) {
                        return;
                    }
                    let mut mono = vec![0.0; length as usize];
                    for &pointer in pointers {
                        for (to, &from) in mono
                            .iter_mut()
                            .zip(std::slice::from_raw_parts(pointer, length as usize))
                        {
                            *to += from / channels as f32;
                        }
                    }
                    let mut raw = Vec::with_capacity(length as usize);
                    {
                        let mut resampler = converter.lock().unwrap_or_else(|e| e.into_inner());
                        for sample in mono {
                            raw.extend(resampler.push(sample).map(pcm::quantize_sample));
                        }
                    }
                    let mut clean = Vec::new();
                    let pcm = if let Some(aec) = &aec {
                        if let Err(e) = aec.process_capture_16k_i16(&raw, &mut clean) {
                            if let Ok(mut state) = capture_shared.lock() {
                                state.fail("AEC_PROCESS", &e);
                            }
                            return;
                        }
                        clean
                    } else {
                        raw
                    };
                    let bytes: Vec<_> = pcm.into_iter().flat_map(i16::to_le_bytes).collect();
                    let mut stereo_buf = stereo_scratch.lock().unwrap_or_else(|e| e.into_inner());
                    if channels >= 2 {
                        stereo_buf.clear();
                        let p0 = std::slice::from_raw_parts(pointers[0], length as usize);
                        let p1 = std::slice::from_raw_parts(pointers[1], length as usize);
                        for i in 0..(length as usize) {
                            stereo_buf.push(pcm::quantize_sample(p0[i]));
                            stereo_buf.push(pcm::quantize_sample(p1[i]));
                        }
                    }
                    if let Ok(mut state) = capture_shared.lock() {
                        if channels >= 2 {
                            state.push_stereo_interleaved(&stereo_buf, 2);
                        }
                        state.captured(&bytes);
                    }
                });
                let _: () = msg_send![input, installTapOnBus: 0usize, bufferSize: 1024u32, format: &*format, block: &*tap];
                audio.tap_installed = true;
            }
            let _: () = msg_send![&audio.engine, prepare];
            let mut error: *mut AnyObject = ptr::null_mut();
            let started: bool = msg_send![&audio.engine, startAndReturnError: &mut error];
            if !started {
                return Err(audio_failure("start_engine", error.as_ref()));
            }
            let _: () = msg_send![&audio.player, play];
            audio.observe_interruptions()?;
            // Cover a transition that raced the initial foreground check.
            if !application_lifecycle::is_active() {
                return Err("Application left the foreground while starting voice audio".into());
            }
            Ok(audio)
        }
    }

    pub fn flush(&mut self) -> Result<(), String> {
        if self.interrupted.load(Ordering::Acquire) {
            return Err("Voice audio was interrupted; explicit restart required".into());
        }
        let (samples, generation) = {
            let mut state = self.shared.lock().map_err(|_| "Audio state unavailable")?;
            let samples = state.playback.drain(..).collect::<Vec<_>>();
            state.cue_queued_samples = state.cue_queued_samples.saturating_sub(samples.len());
            (samples, state.generation)
        };
        if samples.is_empty() {
            return Ok(());
        }
        unsafe {
            let alloc: Allocated<AnyObject> = msg_send![class(c"AVAudioPCMBuffer")?, alloc];
            let buffer: Option<Retained<AnyObject>> = msg_send![alloc, initWithPCMFormat: &*self.format, frameCapacity: samples.len() as u32];
            let buffer = buffer.ok_or("Cannot allocate voice playback buffer")?;
            let _: () = msg_send![&buffer, setFrameLength: samples.len() as u32];
            let channels: *mut *mut f32 = msg_send![&buffer, floatChannelData];
            if channels.is_null() || (*channels).is_null() {
                return Err("Voice playback PCM unavailable".into());
            }
            for (out, sample) in std::slice::from_raw_parts_mut(*channels, samples.len())
                .iter_mut()
                .zip(&samples)
            {
                *out = *sample as f32 / 32768.0;
            }
            let shared = self.shared.clone();
            let count = samples.len();
            let completion = RcBlock::new(move |_kind: isize| {
                if let Ok(mut state) = shared.lock() {
                    if state.generation == generation {
                        state.pending_samples = state.pending_samples.saturating_sub(count);
                        state.cue_pending_samples = state.cue_pending_samples.saturating_sub(count);
                    }
                }
            });
            // AVAudioPlayerNodeCompletionDataPlayedBack (2) keeps backpressure
            // until native output has played, rather than merely consumed data.
            let _: () = msg_send![&self.player, scheduleBuffer: &*buffer, completionCallbackType: 2isize, completionHandler: &*completion];
        }
        Ok(())
    }

    pub fn clear_playback(&mut self) {
        if self.interrupted.load(Ordering::Acquire) {
            return;
        }
        unsafe {
            let _: () = msg_send![&self.player, stop];
            if let Some(aec) = &self.aec {
                aec.reset_render();
            }
            let _: () = msg_send![&self.player, play];
        }
    }

    pub fn set_playback_gain(&mut self, gain_linear: f64, ramp_ms: u32) -> Result<(), String> {
        if self.interrupted.load(Ordering::Acquire) {
            return Err("audio.duck:ERR_INTERRUPTED:Voice audio was interrupted".into());
        }
        let player_ptr: *const AnyObject = Retained::as_ptr(&self.player);
        unsafe { looi_player_set_gain(player_ptr.cast(), gain_linear as f32, ramp_ms) };
        Ok(())
    }

    pub fn refresh(&mut self) {
        let running: bool = unsafe { msg_send![&self.engine, isRunning] };
        let interrupted = self.interrupted.load(Ordering::Acquire);
        let active = application_lifecycle::is_active();
        if !running || interrupted || !active {
            if let Ok(mut state) = self.shared.lock() {
                if state.error.is_empty() {
                    state.error = format!(
                        "iOS audio refresh failed: engine_running={running}, interrupted={interrupted}, application_active={active}"
                    );
                }
            }
        }
    }

    pub fn route(&self) -> String {
        unsafe {
            let route: Retained<AnyObject> = msg_send![&self.session, currentRoute];
            let outputs: Retained<AnyObject> = msg_send![&route, outputs];
            let port: Option<Retained<AnyObject>> = msg_send![&outputs, firstObject];
            port.map(|port| {
                let kind: Retained<NSString> = msg_send![&port, portType];
                kind.to_string()
            })
            .unwrap_or_else(|| "unavailable".into())
        }
    }
}
include!("ios_lifecycle.rs");
include!("ios_tts.rs");

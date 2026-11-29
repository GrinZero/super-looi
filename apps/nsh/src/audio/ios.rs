//! AVAudioEngine ownership stays in the app crate, independent of the NSH host.
use super::{CascadedAudioEvent, SharedAudio, pcm};
use crate::application_lifecycle;
use block2::RcBlock;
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
    fn looi_system_tts_speak(handle: *mut c_void, uid: *const c_char, text: *const c_char, lang: *const c_char) -> i32;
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

pub struct Audio {
    shared: SharedAudio,
    engine: Retained<AnyObject>,
    player: Retained<AnyObject>,
    input: Option<Retained<AnyObject>>,
    format: Retained<AnyObject>,
    session: Retained<AnyObject>,
    before_category: Retained<NSString>,
    before_mode: Retained<NSString>,
    before_options: usize,
    tap_installed: bool,
    interrupted: Arc<AtomicBool>,
    observers: Vec<Retained<AnyObject>>,
}

impl Audio {
    pub fn start(shared: SharedAudio, capture: bool) -> Result<Self, String> {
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
            let category = NSString::from_str(if capture {
                "AVAudioSessionCategoryPlayAndRecord"
            } else {
                "AVAudioSessionCategoryPlayback"
            });
            let mode = NSString::from_str(if capture {
                "AVAudioSessionModeVoiceChat"
            } else {
                "AVAudioSessionModeSpokenAudio"
            });
            let mut error: *mut AnyObject = ptr::null_mut();
            let configured: bool = msg_send![&audio.session, setCategory: &*category, mode: &*mode, options: if capture { 12usize } else { 0usize }, error: &mut error];
            if !configured {
                return Err(audio_failure("set_category", error.as_ref()));
            }
            error = ptr::null_mut();
            let active: bool = msg_send![&audio.session, setActive: true, error: &mut error];
            if !active {
                return Err(audio_failure("activate_session", error.as_ref()));
            }
            if capture {
                let input: Retained<AnyObject> = msg_send![&audio.engine, inputNode];
                // This also enables processing on the output node. Configure it
                // while stopped, before connecting nodes or reading their formats.
                error = ptr::null_mut();
                let enabled: bool =
                    msg_send![&input, setVoiceProcessingEnabled: true, error: &mut error];
                if !enabled {
                    return Err(audio_failure("enable_voice_processing", error.as_ref()));
                }
                let enabled: bool = msg_send![&input, isVoiceProcessingEnabled];
                if !enabled {
                    return Err("iOS audio enable_voice_processing failed: isVoiceProcessingEnabled is false after a successful request".into());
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
                let output: Retained<AnyObject> = msg_send![&audio.engine, outputNode];
                let _: () =
                    msg_send![&audio.engine, connect: &*mixer, to: &*output, format: &*format];
                let rate: f64 = msg_send![&format, sampleRate];
                let channels: u32 = msg_send![&format, channelCount];
                let common_format: usize = msg_send![&format, commonFormat];
                let interleaved: bool = msg_send![&format, isInterleaved];
                if rate < 8_000.0
                    || rate > 192_000.0
                    || channels == 0
                    || channels > 8
                    || common_format != 1
                    || interleaved
                {
                    return Err("Microphone PCM format unavailable".into());
                }
                let capture_shared = audio.shared.clone();
                let converter = std::sync::Mutex::new(pcm::Resampler::new(rate.round() as u32));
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
                    let mut bytes = Vec::with_capacity(length as usize * 4);
                    if let Ok(mut converter) = converter.lock() {
                        converter.push(&mono, &mut bytes);
                    }
                    if let Ok(mut state) = capture_shared.lock() {
                        state.captured(&bytes);
                    }
                });
                let _: () = msg_send![input, installTapOnBus: 0usize, bufferSize: 1024u32, format: &*format, block: &*tap];
                audio.tap_installed = true;
            }
            let _: () = msg_send![&audio.engine, prepare];
            error = ptr::null_mut();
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

    fn observe_interruptions(&mut self) -> Result<(), String> {
        unsafe {
            let center: Retained<AnyObject> =
                msg_send![class(c"NSNotificationCenter")?, defaultCenter];
            for name in [
                UIApplicationWillResignActiveNotification,
                UIApplicationDidEnterBackgroundNotification,
                AVAudioSessionInterruptionNotification,
                AVAudioSessionRouteChangeNotification,
                AVAudioEngineConfigurationChangeNotification,
            ] {
                let name = name
                    .as_ref()
                    .ok_or("Native audio notification unavailable")?;
                let shared = self.shared.clone();
                let notification_name = name.to_string();
                let interrupted = self.interrupted.clone();
                let engine = self.engine.clone();
                let player = self.player.clone();
                let session = self.session.clone();
                let block = RcBlock::new(move |_notification: *mut AnyObject| {
                    // A one-way latch rejects resumption even when the route or
                    // application becomes active again. This is native-only:
                    // suspended JavaScript cannot keep the microphone running.
                    if interrupted.swap(true, Ordering::AcqRel) {
                        return;
                    }
                    if let Ok(mut state) = shared.lock() {
                        state.error = format!("iOS audio interrupted: {notification_name}");
                        state.capture.clear();
                        state.partial.clear();
                        state.clear_playback();
                    }
                    let _: () = msg_send![&engine, stop];
                    let _: () = msg_send![&player, stop];
                    let mut error: *mut AnyObject = ptr::null_mut();
                    let _: bool = msg_send![&session, setActive: false, withOptions: 1usize, error: &mut error];
                });
                // nil queue delivers synchronously on the native notification
                // posting thread. No JavaScript or NSH callbacks are involved.
                let observer: Retained<AnyObject> = msg_send![&center, addObserverForName: name, object: ptr::null::<AnyObject>(), queue: ptr::null::<AnyObject>(), usingBlock: &*block];
                self.observers.push(observer);
            }
        }
        Ok(())
    }
}

impl Drop for Audio {
    fn drop(&mut self) {
        unsafe {
            self.interrupted.store(true, Ordering::Release);
            if let Ok(center_class) = class(c"NSNotificationCenter") {
                let center: Retained<AnyObject> = msg_send![center_class, defaultCenter];
                for observer in self.observers.drain(..) {
                    let _: () = msg_send![&center, removeObserver: &*observer];
                }
            }
            let _: () = msg_send![&self.player, stop];
            let _: () = msg_send![&self.engine, stop];
            if self.tap_installed {
                if let Some(input) = &self.input {
                    let _: () = msg_send![input, removeTapOnBus: 0usize];
                }
            }
            let category = self.before_category.to_string();
            let mode = self.before_mode.to_string();
            let options = self.before_options;
            // Recording is already stopped. Only the blocking system-session
            // deactivation and restore remain; no Objective-C object crosses threads.
            let restoring = std::thread::spawn(move || {
                objc2::rc::autoreleasepool(|_| {
                    if let Ok(session) = session() {
                        let category = NSString::from_str(&category);
                        let mode = NSString::from_str(&mode);
                        let mut error: *mut AnyObject = ptr::null_mut();
                        let _: bool = msg_send![&session, setActive: false, withOptions: 1usize, error: &mut error];
                        let _: bool = msg_send![&session, setCategory: &*category, mode: &*mode, options: options, error: &mut error];
                    }
                });
            });
            *SESSION_RESTORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(restoring);
        }
    }
}

struct SystemTtsSink { active_shared: Arc<Mutex<SharedAudio>> }

unsafe extern "C" fn on_tts_progress(ctx: *mut c_void, uid: *const c_char, offset: u32, len: u32) {
    if ctx.is_null() || uid.is_null() { return; }
    let sink = unsafe { &*(ctx as *const SystemTtsSink) };
    let uid = unsafe { CStr::from_ptr(uid) }.to_string_lossy().into_owned();
    if let Ok(shared) = sink.active_shared.lock() && let Ok(mut buf) = shared.lock() {
        buf.push_cascaded_event(CascadedAudioEvent::system_tts_progress(uid, offset, len));
    }
}

unsafe extern "C" fn on_tts_done(ctx: *mut c_void, uid: *const c_char, cancelled: u8) {
    if ctx.is_null() || uid.is_null() { return; }
    let sink = unsafe { &*(ctx as *const SystemTtsSink) };
    let uid = unsafe { CStr::from_ptr(uid) }.to_string_lossy().into_owned();
    if let Ok(shared) = sink.active_shared.lock() && let Ok(mut buf) = shared.lock() {
        buf.system_tts_speaking = false;
        buf.push_cascaded_event(CascadedAudioEvent::system_tts_done(uid, cancelled != 0));
    }
}

pub struct SystemTts { handle: *mut c_void, sink: *mut SystemTtsSink, active_shared: Arc<Mutex<SharedAudio>> }
unsafe impl Send for SystemTts {}

impl SystemTts {
    pub fn new(active_shared: Arc<Mutex<SharedAudio>>) -> Self {
        let sink = Box::into_raw(Box::new(SystemTtsSink { active_shared: active_shared.clone() }));
        let handle = unsafe { looi_system_tts_create(sink.cast(), on_tts_progress, on_tts_done) };
        Self { handle, sink, active_shared }
    }
    pub fn speak(&self, utterance_id: &str, text: &str, lang: &str) -> Result<(), String> {
        let uid = CString::new(utterance_id).map_err(|_| "tts.system:ERR_INVALID_ID:Invalid utterance id")?;
        let body = CString::new(text).map_err(|_| "tts.system:ERR_INVALID_TEXT:Invalid TTS text")?;
        let lang_c = CString::new(lang).map_err(|_| "tts.system:ERR_INVALID_LANG:Invalid TTS lang")?;
        if let Ok(shared) = self.active_shared.lock() && let Ok(mut buf) = shared.lock() { buf.system_tts_speaking = true; }
        let rc = unsafe { looi_system_tts_speak(self.handle, uid.as_ptr(), body.as_ptr(), lang_c.as_ptr()) };
        if rc != 0 {
            if let Ok(shared) = self.active_shared.lock() && let Ok(mut buf) = shared.lock() { buf.system_tts_speaking = false; }
            return Err(format!("tts.system:ERR_SPEAK_FAILED:AVSpeechSynthesizer returned {rc}"));
        }
        Ok(())
    }
    pub fn stop(&self) { unsafe { looi_system_tts_stop(self.handle) }; }
}

impl Drop for SystemTts {
    fn drop(&mut self) {
        unsafe { looi_system_tts_destroy(self.handle); drop(Box::from_raw(self.sink)); }
    }
}

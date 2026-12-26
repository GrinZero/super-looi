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

struct IosFlusherInner {
    shared: SharedAudio,
    player: Retained<AnyObject>,
    format: Retained<AnyObject>,
    interrupted: Arc<AtomicBool>,
}

// SAFETY: AVAudioPlayerNode::scheduleBuffer is thread-safe, and Audio::drop acquires
// the flusher Mutex and clears IosFlusherInner before stopping the player/engine.
unsafe impl Send for IosFlusherInner {}

fn flush_ios_player(
    shared: &SharedAudio,
    player: &AnyObject,
    format: &AnyObject,
    interrupted: &AtomicBool,
) -> Result<(), String> {
    if interrupted.load(Ordering::Acquire) {
        return Err("Voice audio was interrupted; explicit restart required".into());
    }
    let (samples, cue_count, generation) = {
        let mut state = shared.lock().map_err(|_| "Audio state unavailable")?;
        let samples = state.playback.drain(..).collect::<Vec<_>>();
        let cue_count = state.cue_queued_samples.min(samples.len());
        state.cue_queued_samples = state.cue_queued_samples.saturating_sub(cue_count);
        (samples, cue_count, state.generation)
    };
    if samples.is_empty() {
        return Ok(());
    }
    unsafe {
        let alloc: Allocated<AnyObject> = msg_send![class(c"AVAudioPCMBuffer")?, alloc];
        let buffer: Option<Retained<AnyObject>> =
            msg_send![alloc, initWithPCMFormat: format, frameCapacity: samples.len() as u32];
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
        let shared = shared.clone();
        let count = samples.len();
        let completion = RcBlock::new(move |_kind: isize| {
            if let Ok(mut state) = shared.lock() {
                if state.generation == generation {
                    let (prev_pb, prev_cue_speech, _) = state.playback_sources();
                    state.note_playback_retired(prev_pb, prev_cue_speech);
                    state.pending_samples = state.pending_samples.saturating_sub(count);
                    state.cue_pending_samples = state.cue_pending_samples.saturating_sub(cue_count);
                    if state.cue_pending_samples == 0 {
                        state.cue_has_speech = false;
                    }
                    state.sync_wake_ring_flags();
                }
            }
        });
        let _: () = msg_send![player, scheduleBuffer: &*buffer, completionCallbackType: 2isize, completionHandler: &*completion];
    }
    Ok(())
}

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
    flusher_guard: Arc<Mutex<Option<IosFlusherInner>>>,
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
                flusher_guard: Arc::new(Mutex::new(None)),
            };
            let use_stereo_doa = audio
                .shared
                .lock()
                .map(|s| s.wake_doa_enabled && s.mode == super::CaptureMode::KwsStandby)
                .unwrap_or(false);
            let policy =
                super::ios_policy::resolve_ios_capture_policy(mode, capture, use_stereo_doa);
            let mut ios_stereo = None;
            if policy.stereo_session {
                let stereo_info = ios_doa::configure_stereo_session(true)?;
                ios_stereo = Some(stereo_info);
            } else {
                let category = NSString::from_str(if capture {
                    "AVAudioSessionCategoryPlayAndRecord"
                } else {
                    "AVAudioSessionCategoryPlayback"
                });
                let session_mode = NSString::from_str(policy.session_mode);
                let mut error: *mut AnyObject = ptr::null_mut();
                // Include AVAudioSessionCategoryOptionMixWithOthers (1) so in-app WKWebView
                // media playback coexists with PlayAndRecord (KWS standby & voice sessions).
                let configured: bool = msg_send![&audio.session, setCategory: &*category, mode: &*session_mode, options: if capture { 13usize } else { 1usize }, error: &mut error];
                if !configured {
                    return Err(audio_failure("set_category", error.as_ref()));
                }
                error = ptr::null_mut();
                let active: bool = msg_send![&audio.session, setActive: true, error: &mut error];
                if !active {
                    return Err(audio_failure("activate_session", error.as_ref()));
                }
                if capture {
                    // A restored playback-only session has no available inputs. Clear
                    // stereo preferences after activation and before acquiring inputNode.
                    ios_doa::reset_mono_session();
                }
            }
            if capture {
                let input: Retained<AnyObject> = msg_send![&audio.engine, inputNode];
                if policy.enable_vpio {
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
                    if policy.fallback_to_software_on_vpio_fail && !t.active {
                        if bypassed && ok {
                            t.detail =
                                "iOS VoiceProcessingIO bypassed; fell back to Sonora AEC3".into();
                        }
                        if !ok || !enabled {
                            let default_mode = NSString::from_str("AVAudioSessionModeDefault");
                            error = ptr::null_mut();
                            let configured: bool =
                                msg_send![&audio.session,setMode:&*default_mode,error:&mut error];
                            if !configured {
                                return Err(format!(
                                    "{}; {}",
                                    t.detail,
                                    audio_failure("fallback_set_mode", error.as_ref())
                                ));
                            }
                        }
                        t.software();
                    }
                } else if policy.use_software_aec {
                    audio.telemetry.software();
                }
                if audio.telemetry.backend == "sonora_aec3" {
                    let echo_ref = audio
                        .shared
                        .lock()
                        .map(|s| s.echo_ref.clone())
                        .unwrap_or_default();
                    audio.aec = Some(Arc::new(AecEngine::with_echo_ref(echo_ref)));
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
                eprintln!(
                    "[ios-audio] started capture=true stereo_doa={} backend={} active={} sys_enabled={} bypassed={} ch={} rate={:.0} detail={}",
                    policy.stereo_session,
                    audio.telemetry.backend,
                    audio.telemetry.active,
                    audio.telemetry.system_enabled,
                    audio.telemetry.bypassed,
                    channels,
                    rate,
                    audio.telemetry.detail,
                );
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
                let aligner = Arc::new(super::render_align::DelayAligner::new());
                if let Some(aec) = audio.aec.clone() {
                    install_render_tap(
                        &mixer,
                        &audio.session,
                        aec,
                        aligner.clone(),
                        audio.shared.clone(),
                    )?;
                    audio.mixer_tap = Some(mixer);
                }
                let aec = audio.aec.clone();
                let capture_shared = audio.shared.clone();
                let wake_ring = audio
                    .shared
                    .lock()
                    .map(|s| s.wake_ring.clone())
                    .unwrap_or_default();
                let converter = Mutex::new(AntiAliasedResampler::new(rate.round() as u32));
                let scratch = Mutex::new(ios_doa::TapScratch::new());
                let tap = RcBlock::new(move |buffer: *mut AnyObject, _time: *mut AnyObject| {
                    let Some(buffer) = buffer.as_ref() else {
                        return;
                    };
                    let length: u32 = msg_send![buffer, frameLength];
                    let data: *const *const f32 = msg_send![buffer, floatChannelData];
                    let len = length as usize;
                    if data.is_null() || len == 0 || len > ios_doa::MAX_TAP_FRAMES {
                        return;
                    }
                    let pointers = std::slice::from_raw_parts(data, channels as usize);
                    if pointers.iter().any(|p| p.is_null()) {
                        return;
                    }
                    let mut sc = scratch.lock().unwrap_or_else(|e| e.into_inner());
                    sc.fill_mono_and_stereo(pointers, len);
                    let ios_doa::TapScratch {
                        mono,
                        raw,
                        clean,
                        bytes,
                        stereo,
                    } = &mut *sc;
                    raw.clear();
                    {
                        let mut resampler = converter.lock().unwrap_or_else(|e| e.into_inner());
                        for &sample in &mono[..len] {
                            raw.extend(resampler.push(sample).map(pcm::quantize_sample));
                        }
                    }
                    let pcm_slice: &[i16] = if let Some(aec) = &aec {
                        clean.clear();
                        if let Err(e) = aec.process_capture_16k_i16(raw, clean) {
                            if let Ok(mut state) = capture_shared.try_lock() {
                                state.fail("AEC_PROCESS", &e);
                            }
                            return;
                        }
                        clean.as_slice()
                    } else {
                        raw.as_slice()
                    };
                    bytes.clear();
                    for &s in pcm_slice {
                        bytes.extend_from_slice(&s.to_le_bytes());
                    }
                    if channels >= 2 {
                        wake_ring.push_if_enabled(stereo, 2);
                    }
                    if let Ok(mut state) = capture_shared.try_lock() {
                        state.captured(bytes);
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
            if let Ok(mut guard) = audio.flusher_guard.lock() {
                *guard = Some(IosFlusherInner {
                    shared: audio.shared.clone(),
                    player: audio.player.clone(),
                    format: audio.format.clone(),
                    interrupted: audio.interrupted.clone(),
                });
            }
            Ok(audio)
        }
    }

    pub fn flush(&mut self) -> Result<(), String> {
        flush_ios_player(&self.shared, &self.player, &self.format, &self.interrupted)
    }

    pub fn playback_flusher(&self) -> Option<super::webrtc_tap::PlaybackFlusher> {
        let guard = self.flusher_guard.clone();
        Some(Arc::new(move || {
            let locked = guard
                .lock()
                .map_err(|_| "iOS audio flusher lock poisoned".to_owned())?;
            let Some(inner) = locked.as_ref() else {
                return Ok(());
            };
            flush_ios_player(
                &inner.shared,
                &inner.player,
                &inner.format,
                &inner.interrupted,
            )
        }))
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

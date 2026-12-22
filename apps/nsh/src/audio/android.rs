//! AAudio is loaded on demand, so Android <26 can still load the application.
use super::aec::{AecEngine, AecMode, AecTelemetry, AntiAliasedResampler};
use super::{CascadedAudioEvent, SharedAudio, pcm};

#[path = "android_doa.rs"]
mod android_doa;
use crate::android_jni::{self, CachedClass};
pub use android_doa::orientation_sign;
use jni::{
    JNIEnv,
    objects::{JClass, JString, JValue},
    sys::{jboolean, jint},
};
use std::{
    collections::VecDeque,
    ffi::{CStr, c_char, c_void},
    ptr,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
};

static HOST_CLASS: CachedClass = CachedClass::new("com.superlooi.nsh.SuperLooiHost");
static SYSTEM_TTS_SHARED: Mutex<Option<Arc<Mutex<SharedAudio>>>> = Mutex::new(None);

fn with_java<T>(
    operation: impl FnOnce(&mut JNIEnv<'_>, &JClass<'_>) -> jni::errors::Result<T>,
) -> Result<T, String> {
    let vm = android_jni::java_vm()?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| format!("Android audio VM attachment failed: {error}"))?;
    let result = env.with_local_frame(16, |env| {
        let class = HOST_CLASS.get(env)?;
        operation(env, class.as_obj().into())
    });
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.map_err(|error| format!("Android audio host bridge call failed: {error}"))
}

fn java_string(method: &str) -> Result<String, String> {
    with_java(|env, class| {
        let value = env
            .call_static_method(class, method, "()Ljava/lang/String;", &[])?
            .l()?;
        let value = JString::from(value);
        Ok(env.get_string(&value)?.into())
    })
}

pub fn wake_focus() -> String {
    java_string("voiceWakeFocus").unwrap_or_default()
}

pub fn release_focus() {
    let _ = with_java(|env, class| {
        env.call_static_method(class, "endVoiceAudio", "()V", &[])?;
        Ok(())
    });
}

fn report_interruption(shared: &SharedAudio) -> bool {
    match java_string("voiceAudioInterruption") {
        Ok(code) if code.is_empty() => false,
        Ok(code) => {
            let detail = match code.as_str() {
                "ACTIVITY_PAUSED" => "The Android Activity paused",
                "AUDIOFOCUS_LOSS" => "Android revoked the audio focus request (-1)",
                "AUDIOFOCUS_LOSS_TRANSIENT" => "Android temporarily took audio focus (-2)",
                "AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK" => "Android requested audio ducking (-3)",
                _ => "Android reported an audio focus change",
            };
            fail(shared, &code, detail);
            true
        }
        Err(error) => {
            fail(shared, "ANDROID_AUDIO_BRIDGE", &error);
            true
        }
    }
}

pub fn report_focus_end(shared: &SharedAudio) {
    if let Ok(code) = java_string("voiceAudioInterruption") {
        let detail = match code.as_str() {
            "AUDIOFOCUS_LOSS" => "Android revoked the audio focus request (-1)",
            "ACTIVITY_PAUSED" => "The Android Activity paused",
            _ => return,
        };
        if let Ok(mut state) = shared.lock()
            && matches!(
                state.error_code.as_str(),
                "AUDIOFOCUS_LOSS_TRANSIENT"
                    | "AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK"
                    | "AUDIO_FOCUS_NOT_READY"
            )
        {
            state.error = detail.into();
            state.error_code = code;
        }
    }
}

fn end_streams() {
    let _ = with_java(|env, class| {
        env.call_static_method(class, "endVoiceStreams", "()V", &[])?;
        Ok(())
    });
}

pub fn permission() -> String {
    java_string("voicePermission").unwrap_or_else(|_| "unknown".into())
}
pub fn request_permission() -> Result<String, String> {
    java_string("requestVoicePermission")
}

fn attach_voice_aec(session_id: i32) -> Result<String, String> {
    with_java(|env, class| {
        let value = env
            .call_static_method(
                class,
                "attachVoiceAec",
                "(I)Ljava/lang/String;",
                &[JValue::Int(session_id)],
            )?
            .l()?;
        let value = JString::from(value);
        Ok(env.get_string(&value)?.into())
    })
}

include!("android_tts_events.rs");

include!("aaudio.rs");

include!("android_gain.rs");

pub struct Audio {
    telemetry: AecTelemetry,
    aec: Option<Arc<AecEngine>>,
    shared: SharedAudio,
    running: Arc<AtomicBool>,
    workers: Vec<JoinHandle<()>>,
    device: Arc<AtomicI32>,
    gain_cmd: Arc<AtomicU64>,
}

impl Audio {
    pub fn aec_status(&self, _mode: AecMode) -> AecTelemetry {
        let mut status = self.telemetry.clone();
        if let Some(aec) = &self.aec {
            (status.delay_ms, status.erle_db) = aec.metrics();
        }
        status
    }

    pub fn start(
        shared: SharedAudio,
        mode: AecMode,
        capture: bool,
        resume_focus: bool,
    ) -> Result<Self, String> {
        let api = Api::get()?;
        if capture && permission() != "granted" {
            return Err(format!("Microphone permission is {}", permission()));
        }
        let wake_doa_enabled = shared.lock().map(|s| s.wake_doa_enabled).unwrap_or(true);
        let normal_mode = capture && mode != AecMode::System && wake_doa_enabled;
        let focus_error: String = with_java(|env, class| {
            let result = env
                .call_static_method(
                    class,
                    "beginVoiceAudio",
                    "(ZZZ)Ljava/lang/String;",
                    &[
                        JValue::Bool(capture as u8),
                        JValue::Bool(resume_focus as u8),
                        JValue::Bool(normal_mode as u8),
                    ],
                )?
                .l()?;
            let result = JString::from(result);
            Ok(env.get_string(&result)?.into())
        })?;
        if let Some((code, detail)) = focus_error.split_once(": ") {
            fail(&shared, code, detail);
            return Err(focus_error);
        }
        let mut telemetry = AecTelemetry::idle(mode);
        if capture && matches!(mode, AecMode::Auto | AecMode::Software) {
            telemetry.software();
        }
        let echo_ref = shared
            .lock()
            .map(|s| s.echo_ref.clone())
            .unwrap_or_default();
        let mut audio = Self {
            aec: telemetry
                .active
                .then(|| Arc::new(AecEngine::with_echo_ref(echo_ref))),
            telemetry,
            shared,
            running: Arc::new(AtomicBool::new(true)),
            workers: Vec::new(),
            device: Arc::new(AtomicI32::new(0)),
            gain_cmd: Arc::new(AtomicU64::new(pack_gain_command(1.0, 0, 0))),
        };
        let out_wait_ms_x100 = Arc::new(AtomicI32::new(0));
        let delay_aligner = Arc::new(super::render_align::DelayAligner::new());
        let output = api.stream(false, false, normal_mode)?;
        audio.device.store(
            unsafe { (api.device)(output.handle as Handle) },
            Ordering::Release,
        );
        let input_opened = if capture {
            if mode == AecMode::System {
                let s = api.stream(true, true, false)?;
                Some((s, pcm::CAPTURE_RATE, 1u32, String::new(), String::new()))
            } else {
                Some(api.open_stereo_or_mono_input(normal_mode)?)
            }
        } else {
            None
        };
        if let Some((input, in_rate, in_channels, degrade_code, degrade_reason)) = input_opened {
            if mode == AecMode::System {
                let sid = api
                    .get_session_id
                    .map(|get| unsafe { get(input.handle as Handle) })
                    .unwrap_or(-1);
                let result = attach_voice_aec(sid)
                    .unwrap_or_else(|e| format!("AEC_ERROR:attachVoiceAec:{e}"));
                audio.telemetry.backend = "android_hal".into();
                audio.telemetry.system_available = matches!(
                    result.as_str(),
                    "OK:enabled=true" | "AEC_CREATE_NULL" | "AEC_GET_ENABLED_FALSE"
                ) || result.starts_with("AEC_ENABLE_FAILED_");
                audio.telemetry.system_enabled = result == "OK:enabled=true";
                audio.telemetry.active = audio.telemetry.system_enabled;
                if !audio.telemetry.active {
                    audio.telemetry.detail = result;
                }
            }
            if normal_mode {
                let geo = android_doa::mic_geometry();
                let doa_avail = in_channels >= 2;
                if let Ok(mut st) = audio.shared.lock() {
                    st.configure_stereo_doa(
                        in_rate,
                        in_channels,
                        doa_avail,
                        geo,
                        degrade_code,
                        degrade_reason,
                    );
                }
            }
            let aec = audio.aec.clone();
            let shared = audio.shared.clone();
            let wake_ring = audio
                .shared
                .lock()
                .map(|s| s.wake_ring.clone())
                .unwrap_or_default();
            let running = audio.running.clone();
            let ch_usize = in_channels.max(1) as usize;
            let frames_per_read = ((in_rate.max(8_000) / 50) as usize).max(160);
            let capture_out_wait_ms_x100 = out_wait_ms_x100.clone();
            let capture_aligner = delay_aligner.clone();
            audio.workers.push(thread::spawn(move || {
                let mut buffer = vec![0i16; frames_per_read * ch_usize];
                let mut resampler = AntiAliasedResampler::new(in_rate.max(8_000));
                let mut downmixed = Vec::with_capacity(frames_per_read);
                let mut bytes = Vec::with_capacity(frames_per_read * 2);
                let mut clean = Vec::with_capacity(frames_per_read);
                while running.load(Ordering::Acquire) {
                    // Snapshot starting frame position BEFORE read so idle complete reads still
                    // report the full returned block duration instead of 0 ms.
                    let in_read_before = unsafe { (api.frames_read)(input.handle as Handle) };
                    let count = unsafe {
                        (api.read)(
                            input.handle as Handle,
                            buffer.as_mut_ptr().cast(),
                            frames_per_read as i32,
                            20_000_000,
                        )
                    };
                    if count < 0 {
                        if running.load(Ordering::Acquire) && !report_interruption(&shared) {
                            fail(
                                &shared,
                                &format!("AAUDIO_{count}"),
                                "AAudioStream_read failed",
                            );
                        }
                        running.store(false, Ordering::Release);
                        break;
                    }
                    if count > 0 && running.load(Ordering::Acquire) {
                        let in_written_after =
                            unsafe { (api.frames_written)(input.handle as Handle) };
                        let in_age_ms = super::render_align::DelayAligner::android_input_age_ms(
                            in_written_after,
                            in_read_before,
                            count as usize,
                            in_rate,
                        );
                        let out_wait_ms =
                            f64::from(capture_out_wait_ms_x100.load(Ordering::Acquire)) / 100.0;
                        let raw_interleaved = &buffer[..(count as usize) * ch_usize];
                        if let Err(e) = android_doa::process_captured_chunk(
                            raw_interleaved,
                            ch_usize,
                            in_rate,
                            &mut resampler,
                            aec.as_deref(),
                            Some((&capture_aligner, out_wait_ms, in_age_ms)),
                            &shared,
                            &wake_ring,
                            &mut downmixed,
                            &mut clean,
                            &mut bytes,
                        ) {
                            fail(&shared, "AEC_PROCESS", &e);
                            running.store(false, Ordering::Release);
                            break;
                        }
                    }
                }
                drop(input);
            }));
        }
        let shared = audio.shared.clone();
        let running = audio.running.clone();
        let device = audio.device.clone();
        let gain_cmd = audio.gain_cmd.clone();
        let aec = audio.aec.clone();
        let render_out_wait_ms_x100 = out_wait_ms_x100;
        audio.workers.push(thread::spawn(move || {
            let mut seen_generation = 0;
            let mut focus_tick = 0u32;
            let mut played_chunks = VecDeque::new();
            let mut ramp = GainRamp::new();
            while running.load(Ordering::Acquire) {
                // The application marks focus lost when it backgrounds. This
                // native check also runs while JS is suspended or disconnected.
                focus_tick = focus_tick.wrapping_add(1);
                if focus_tick % 5 == 0 {
                    device.store(
                        unsafe { (api.device)(output.handle as Handle) },
                        Ordering::Release,
                    );
                }
                if focus_tick % 5 == 0 && report_interruption(&shared) {
                    running.store(false, Ordering::Release);
                    break;
                }
                ramp.sync(gain_cmd.load(Ordering::Acquire));
                let mut raw_buffer = [0i16; 480];
                let (count, cue_count, generation) = match shared.lock() {
                    Ok(mut state) => {
                        let count = state.playback.len().min(raw_buffer.len());
                        let cue_count = state.cue_queued_samples.min(count);
                        for sample in &mut raw_buffer[..count] {
                            *sample = state.playback.pop_front().unwrap();
                        }
                        (count, cue_count, state.generation)
                    }
                    Err(_) => {
                        running.store(false, Ordering::Release);
                        break;
                    }
                };
                if generation != seen_generation {
                    played_chunks.clear();
                    if let Err((code, error)) = api.clear_output(output.handle as Handle, &running)
                    {
                        if running.load(Ordering::Acquire) {
                            fail(&shared, &code, &error);
                        }
                        running.store(false, Ordering::Release);
                        break;
                    }
                    if let Some(aec) = &aec {
                        aec.reset_render();
                    }
                    seen_generation = generation;
                }
                let current = shared
                    .lock()
                    .map(|s| s.generation == generation)
                    .unwrap_or(false);
                if !current {
                    continue;
                }
                retire_played(
                    &shared,
                    &mut played_chunks,
                    unsafe { (api.frames_read)(output.handle as Handle) },
                    generation,
                );
                let mut scaled_buffer = [0i16; 480];
                let mut next_ramp = ramp;
                next_ramp.apply(&raw_buffer, &mut scaled_buffer);
                // Snapshot first-frame index BEFORE write, then read `frames_read` AFTER write
                // returns so frames played during a blocking write are automatically subtracted.
                let out_start_frame = unsafe { (api.frames_written)(output.handle as Handle) };
                let written = unsafe {
                    (api.write)(
                        output.handle as Handle,
                        scaled_buffer.as_mut_ptr().cast(),
                        480,
                        20_000_000,
                    )
                };
                if written < 0 {
                    if running.load(Ordering::Acquire) && !report_interruption(&shared) {
                        fail(
                            &shared,
                            &format!("AAUDIO_{written}"),
                            "AAudioStream_write failed",
                        );
                    }
                    running.store(false, Ordering::Release);
                    break;
                }
                let written_usize = written as usize;
                if written_usize > 0 {
                    let out_read_after = unsafe { (api.frames_read)(output.handle as Handle) };
                    let out_wait_ms = super::render_align::DelayAligner::android_output_wait_ms(
                        out_start_frame,
                        out_read_after,
                        pcm::PLAYBACK_RATE,
                    );
                    render_out_wait_ms_x100
                        .store((out_wait_ms * 100.0).round() as i32, Ordering::Release);
                    if let Some(aec) = &aec
                        && let Err(e) =
                            aec.push_render_24k_i16(&scaled_buffer[..written_usize], None)
                    {
                        fail(&shared, "AEC_RENDER", &e);
                        running.store(false, Ordering::Release);
                        break;
                    }
                }
                if written_usize >= scaled_buffer.len() {
                    ramp = next_ramp;
                } else {
                    ramp.advance(written_usize);
                }
                if let Ok(mut state) = shared.lock() {
                    if state.generation == generation {
                        let consumed = count.min(written_usize);
                        let cue_written = cue_count.min(consumed);
                        state.cue_queued_samples =
                            state.cue_queued_samples.saturating_sub(cue_written);
                        if consumed != 0 {
                            let end_frame =
                                unsafe { (api.frames_written)(output.handle as Handle) }
                                    - (written_usize - consumed) as i64;
                            played_chunks.push_back(PlayedChunk {
                                end_frame,
                                samples: consumed,
                                cue_samples: cue_written,
                            });
                        }
                        // A partial timed write must keep speech that has not
                        // reached the device, unscaled and in order, before the next chunk.
                        for &sample in raw_buffer[consumed..count].iter().rev() {
                            state.playback.push_front(sample);
                        }
                    }
                }
                retire_played(
                    &shared,
                    &mut played_chunks,
                    unsafe { (api.frames_read)(output.handle as Handle) },
                    generation,
                );
            }
            drop(output);
            end_streams();
        }));
        Ok(audio)
    }

    pub fn flush(&mut self) -> Result<(), String> {
        Ok(())
    }
    pub fn clear_playback(&mut self) { /* Worker observes generation and flushes native output. */
    }
    pub fn set_playback_gain(&mut self, gain_linear: f64, ramp_ms: u32) -> Result<(), String> {
        if !self.running.load(Ordering::Acquire) {
            return Err("audio.duck:ERR_INTERRUPTED:Voice audio was interrupted".into());
        }
        store_gain_command(&self.gain_cmd, gain_linear, ramp_ms);
        Ok(())
    }
    pub fn refresh(&mut self) {
        if self.running.load(Ordering::Acquire) && report_interruption(&self.shared) {
            self.running.store(false, Ordering::Release);
        }
    }
    pub fn route(&self) -> String {
        format!("android-device-{}", self.device.load(Ordering::Acquire))
    }
    pub fn playback_flusher(&self) -> Option<super::webrtc_tap::PlaybackFlusher> {
        // Android's AAudio output worker continuously drains `AudioBuffers::playback`.
        None
    }
}

fn fail(shared: &SharedAudio, code: &str, error: &str) {
    if let Ok(mut state) = shared.lock() {
        state.fail(code, error);
    }
}

impl Drop for Audio {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
        end_streams();
    }
}

include!("android_tts.rs");

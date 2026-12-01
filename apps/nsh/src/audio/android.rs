//! AAudio is loaded on demand, so Android <26 can still load the application.
use super::{CascadedAudioEvent, SharedAudio, pcm};
use jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JClass, JString, JValue},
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

static JAVA: OnceLock<(JavaVM, GlobalRef)> = OnceLock::new();
static SYSTEM_TTS_SHARED: Mutex<Option<Arc<Mutex<SharedAudio>>>> = Mutex::new(None);

/// Registered by the app-owned Application plugin, independent of JNI_OnLoad.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_superlooi_nsh_SuperLooiApplication_registerAudioVm(
    env: JNIEnv<'_>,
    class: JClass<'_>,
) {
    if let (Ok(vm), Ok(class)) = (env.get_java_vm(), env.new_global_ref(class)) {
        let _ = JAVA.set((vm, class));
    }
}

fn with_java<T>(
    operation: impl FnOnce(&mut JNIEnv<'_>, &JClass<'_>) -> jni::errors::Result<T>,
) -> Result<T, String> {
    let (vm, class) = JAVA
        .get()
        .ok_or("Android audio application plugin is not initialized")?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| format!("Android audio VM attachment failed: {error}"))?;
    let result = env.with_local_frame(16, |env| operation(env, class.as_obj().into()));
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.map_err(|error| format!("Android audio application plugin call failed: {error}"))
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

fn attach_voice_aec(session_id: i32) {
    let _ = with_java(|env, class| {
        let _ = env
            .call_static_method(
                class,
                "attachVoiceAec",
                "(I)Ljava/lang/String;",
                &[JValue::Int(session_id)],
            )?
            .l()?;
        Ok(())
    });
}

fn active_tts_shared() -> Option<Arc<Mutex<SharedAudio>>> {
    SYSTEM_TTS_SHARED
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_superlooi_nsh_SuperLooiApplication_onSystemTtsProgress(
    mut env: JNIEnv<'_>,
    _: JClass<'_>,
    utterance_id: JString<'_>,
    char_offset: jint,
    char_length: jint,
) {
    let Ok(uid) = env.get_string(&utterance_id).map(String::from) else {
        let _ = env.exception_clear();
        return;
    };
    let Some(active) = active_tts_shared() else {
        return;
    };
    if let Ok(shared) = active.lock()
        && let Ok(mut buf) = shared.lock()
    {
        buf.push_cascaded_event(CascadedAudioEvent::system_tts_progress(
            uid,
            char_offset.max(0) as u32,
            char_length.max(0) as u32,
        ));
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_superlooi_nsh_SuperLooiApplication_onSystemTtsDone(
    mut env: JNIEnv<'_>,
    _: JClass<'_>,
    utterance_id: JString<'_>,
    cancelled: jboolean,
    still_speaking: jboolean,
    error_reason: JString<'_>,
) {
    let Ok(uid) = env.get_string(&utterance_id).map(String::from) else {
        let _ = env.exception_clear();
        return;
    };
    let reason = env
        .get_string(&error_reason)
        .map(String::from)
        .unwrap_or_default();
    let Some(active) = active_tts_shared() else {
        return;
    };
    if let Ok(shared) = active.lock()
        && let Ok(mut buf) = shared.lock()
    {
        buf.system_tts_speaking = still_speaking != 0;
        if reason.is_empty() {
            buf.push_cascaded_event(CascadedAudioEvent::system_tts_done(uid, cancelled != 0));
        } else {
            buf.push_cascaded_event(CascadedAudioEvent {
                kind: "system_tts_done".into(),
                stage: "tts.system".into(),
                reason,
                utterance_id: uid,
                cancelled: cancelled != 0,
                ..Default::default()
            });
        }
    }
}

type Handle = *mut c_void;
type SetInt = unsafe extern "C" fn(Handle, i32);
type ResultCall = unsafe extern "C" fn(Handle) -> i32;
type GetInt = unsafe extern "C" fn(Handle) -> i32;
type GetLong = unsafe extern "C" fn(Handle) -> i64;
type Transfer = unsafe extern "C" fn(Handle, *mut c_void, i32, i64) -> i32;

#[link(name = "dl")]
unsafe extern "C" {
    fn dlopen(name: *const c_char, flags: i32) -> Handle;
    fn dlsym(handle: Handle, name: *const c_char) -> Handle;
}

struct Api {
    create: unsafe extern "C" fn(*mut Handle) -> i32,
    delete: ResultCall,
    set_direction: SetInt,
    set_rate: SetInt,
    set_channels: SetInt,
    set_format: SetInt,
    set_usage: Option<SetInt>,
    set_input_preset: Option<SetInt>,
    set_session_id: Option<SetInt>,
    get_session_id: Option<GetInt>,
    open: unsafe extern "C" fn(Handle, *mut Handle) -> i32,
    close: ResultCall,
    start: ResultCall,
    stop: ResultCall,
    pause: ResultCall,
    flush: ResultCall,
    state: GetInt,
    wait: unsafe extern "C" fn(Handle, i32, *mut i32, i64) -> i32,
    rate: GetInt,
    channels: GetInt,
    format: GetInt,
    device: GetInt,
    read: Transfer,
    write: Transfer,
    frames_written: GetLong,
    frames_read: GetLong,
}

static API: OnceLock<Result<Api, String>> = OnceLock::new();

impl Api {
    fn transition_output(
        &self,
        handle: Handle,
        running: &AtomicBool,
        operation: &str,
        request: ResultCall,
        expected: i32,
    ) -> Result<(), (String, String)> {
        const AAUDIO_ERROR_TIMEOUT: i32 = -885;
        let failure = |code, state| {
            (
                format!("AAUDIO_{code}"),
                format!(
                    "AAudio output {operation}: result={code}, state={state}, expected={expected}"
                ),
            )
        };
        let result = unsafe { request(handle) };
        if result != 0 {
            return Err(failure(result, unsafe { (self.state)(handle) }));
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        loop {
            if !running.load(Ordering::Acquire) {
                return Ok(());
            }
            let state = unsafe { (self.state)(handle) };
            if state == expected {
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return Err(failure(AAUDIO_ERROR_TIMEOUT, state));
            }
            let mut next = state;
            let result =
                unsafe { (self.wait)(handle, state, &mut next, remaining.as_nanos() as i64) };
            if result != 0 && result != AAUDIO_ERROR_TIMEOUT {
                return Err(failure(result, next));
            }
        }
    }

    fn clear_output(&self, handle: Handle, running: &AtomicBool) -> Result<(), (String, String)> {
        for (operation, request, expected) in [
            ("pause", self.pause, 6), // PAUSED
            ("flush", self.flush, 8), // FLUSHED
            ("start", self.start, 4), // STARTED
        ] {
            if !running.load(Ordering::Acquire) {
                break;
            }
            self.transition_output(handle, running, operation, request, expected)?;
        }
        Ok(())
    }

    fn get() -> Result<&'static Self, String> {
        API.get_or_init(Self::load).as_ref().map_err(Clone::clone)
    }
    fn load() -> Result<Self, String> {
        // The handle deliberately lives for the process lifetime. Function
        // pointers must remain valid until the last audio worker exits.
        unsafe {
            let library = dlopen(c"libaaudio.so".as_ptr(), 2);
            if library.is_null() {
                return Err("Native voice audio requires Android API 26 or later".into());
            }
            fn symbol(library: Handle, name: &CStr) -> Result<Handle, String> {
                let pointer = unsafe { dlsym(library, name.as_ptr()) };
                if pointer.is_null() {
                    Err("Native AAudio API unavailable on this Android version".into())
                } else {
                    Ok(pointer)
                }
            }
            macro_rules! required {
                ($name:literal, $ty:ty) => {
                    std::mem::transmute::<Handle, $ty>(symbol(library, $name)?)
                };
            }
            macro_rules! optional {
                ($name:literal, $ty:ty) => {{
                    let p = dlsym(library, $name.as_ptr());
                    if p.is_null() {
                        None
                    } else {
                        Some(std::mem::transmute::<Handle, $ty>(p))
                    }
                }};
            }
            Ok(Self {
                create: required!(
                    c"AAudio_createStreamBuilder",
                    unsafe extern "C" fn(*mut Handle) -> i32
                ),
                delete: required!(c"AAudioStreamBuilder_delete", ResultCall),
                set_direction: required!(c"AAudioStreamBuilder_setDirection", SetInt),
                set_rate: required!(c"AAudioStreamBuilder_setSampleRate", SetInt),
                set_channels: required!(c"AAudioStreamBuilder_setChannelCount", SetInt),
                set_format: required!(c"AAudioStreamBuilder_setFormat", SetInt),
                set_usage: optional!(c"AAudioStreamBuilder_setUsage", SetInt),
                set_input_preset: optional!(c"AAudioStreamBuilder_setInputPreset", SetInt),
                set_session_id: optional!(c"AAudioStreamBuilder_setSessionId", SetInt),
                get_session_id: optional!(c"AAudioStream_getSessionId", GetInt),
                open: required!(
                    c"AAudioStreamBuilder_openStream",
                    unsafe extern "C" fn(Handle, *mut Handle) -> i32
                ),
                close: required!(c"AAudioStream_close", ResultCall),
                start: required!(c"AAudioStream_requestStart", ResultCall),
                stop: required!(c"AAudioStream_requestStop", ResultCall),
                pause: required!(c"AAudioStream_requestPause", ResultCall),
                flush: required!(c"AAudioStream_requestFlush", ResultCall),
                state: required!(c"AAudioStream_getState", GetInt),
                wait: required!(
                    c"AAudioStream_waitForStateChange",
                    unsafe extern "C" fn(Handle, i32, *mut i32, i64) -> i32
                ),
                rate: required!(c"AAudioStream_getSampleRate", GetInt),
                channels: required!(c"AAudioStream_getChannelCount", GetInt),
                format: required!(c"AAudioStream_getFormat", GetInt),
                device: required!(c"AAudioStream_getDeviceId", GetInt),
                read: required!(c"AAudioStream_read", Transfer),
                write: required!(c"AAudioStream_write", Transfer),
                frames_written: required!(c"AAudioStream_getFramesWritten", GetLong),
                frames_read: required!(c"AAudioStream_getFramesRead", GetLong),
            })
        }
    }

    fn stream(&'static self, input: bool) -> Result<Stream, String> {
        unsafe {
            let mut builder = ptr::null_mut();
            if (self.create)(&mut builder) != 0 || builder.is_null() {
                return Err("Cannot create native voice audio stream".into());
            }
            (self.set_direction)(builder, if input { 1 } else { 0 });
            (self.set_rate)(
                builder,
                if input {
                    pcm::CAPTURE_RATE
                } else {
                    pcm::PLAYBACK_RATE
                } as i32,
            );
            (self.set_channels)(builder, 1);
            (self.set_format)(builder, 1); // AAUDIO_FORMAT_PCM_I16
            if input {
                if let Some(set) = self.set_input_preset {
                    set(builder, 7); // AAUDIO_INPUT_PRESET_VOICE_COMMUNICATION
                }
                if let Some(set) = self.set_session_id {
                    set(builder, 0); // AAUDIO_SESSION_ID_ALLOCATE
                }
            } else if let Some(set) = self.set_usage {
                set(builder, 2); // AAUDIO_USAGE_VOICE_COMMUNICATION
            }
            let mut handle = ptr::null_mut();
            let result = (self.open)(builder, &mut handle);
            (self.delete)(builder);
            if result != 0 || handle.is_null() {
                return Err(format!(
                    "Native {} device unavailable ({result}); check permission and route",
                    if input { "microphone" } else { "speaker" }
                ));
            }
            let stream = Stream {
                handle: handle as usize,
                api: self,
            };
            if input {
                if let Some(get_sid) = self.get_session_id {
                    let session_id = get_sid(handle);
                    if session_id > 0 {
                        attach_voice_aec(session_id);
                    }
                }
            }
            let expected_rate = if input {
                pcm::CAPTURE_RATE
            } else {
                pcm::PLAYBACK_RATE
            } as i32;
            if (self.rate)(handle) != expected_rate
                || (self.channels)(handle) != 1
                || (self.format)(handle) != 1
            {
                return Err("Native device cannot provide the required mono PCM format".into());
            }
            let status = (self.start)(handle);
            if status != 0 {
                return Err(format!("AAudioStream_requestStart failed ({status})"));
            }
            Ok(stream)
        }
    }
}

struct Stream {
    handle: usize,
    api: &'static Api,
}

struct PlayedChunk {
    end_frame: i64,
    samples: usize,
    cue_samples: usize,
}

fn retire_played(
    shared: &SharedAudio,
    chunks: &mut VecDeque<PlayedChunk>,
    frame: i64,
    generation: u64,
) {
    if let Ok(mut state) = shared.lock() {
        if state.generation != generation {
            chunks.clear();
            return;
        }
        while chunks.front().is_some_and(|chunk| chunk.end_frame <= frame) {
            let chunk = chunks.pop_front().unwrap();
            state.pending_samples = state.pending_samples.saturating_sub(chunk.samples);
            state.cue_pending_samples = state.cue_pending_samples.saturating_sub(chunk.cue_samples);
        }
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        unsafe {
            (self.api.stop)(self.handle as Handle);
            (self.api.close)(self.handle as Handle);
        }
    }
}

fn pack_gain_command(gain_linear: f64, ramp_ms: u32, seq: u16) -> u64 {
    let clamped_gain = gain_linear.clamp(0.0, 2.0) as f32;
    let clamped_ms = ramp_ms.min(u16::MAX as u32) as u64;
    (clamped_gain.to_bits() as u64) | (clamped_ms << 32) | ((seq as u64) << 48)
}

fn unpack_gain_command(packed: u64) -> (f32, u32, u16) {
    let gain = f32::from_bits(packed as u32);
    let ramp_ms = ((packed >> 32) & 0xFFFF) as u32;
    let seq = ((packed >> 48) & 0xFFFF) as u16;
    (gain, ramp_ms, seq)
}

fn store_gain_command(slot: &AtomicU64, gain_linear: f64, ramp_ms: u32) {
    let mut current = slot.load(Ordering::Acquire);
    loop {
        let (_, _, prev_seq) = unpack_gain_command(current);
        let next = pack_gain_command(gain_linear, ramp_ms, prev_seq.wrapping_add(1));
        match slot.compare_exchange_weak(current, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

#[derive(Clone, Copy)]
struct GainRamp {
    current: f32,
    start: f32,
    target: f32,
    total_steps: u32,
    step: u32,
    seen_seq: u16,
}

impl GainRamp {
    fn new() -> Self {
        Self {
            current: 1.0,
            start: 1.0,
            target: 1.0,
            total_steps: 0,
            step: 0,
            seen_seq: 0,
        }
    }

    fn sync(&mut self, packed: u64) {
        let (target, ramp_ms, seq) = unpack_gain_command(packed);
        if seq == self.seen_seq {
            return;
        }
        self.seen_seq = seq;
        self.start = self.current;
        self.target = if target.is_finite() {
            target.clamp(0.0, 2.0)
        } else {
            1.0
        };
        self.total_steps = ((ramp_ms as u64 * pcm::PLAYBACK_RATE as u64) / 1000) as u32;
        self.step = 0;
        if self.total_steps == 0 || (self.target - self.start).abs() < 1e-6 {
            self.current = self.target;
            self.total_steps = 0;
        }
    }

    fn is_unity_steady(&self) -> bool {
        self.step >= self.total_steps && (self.current - 1.0).abs() < 1e-6
    }

    #[inline]
    fn next_gain(&mut self) -> f32 {
        if self.step < self.total_steps {
            self.step += 1;
            let t = self.step as f32 / self.total_steps as f32;
            self.current = self.start + (self.target - self.start) * t;
            if self.step >= self.total_steps {
                self.current = self.target;
            }
        }
        self.current
    }

    fn apply(&mut self, raw: &[i16], out: &mut [i16]) {
        debug_assert_eq!(raw.len(), out.len());
        if self.is_unity_steady() {
            out.copy_from_slice(raw);
            return;
        }
        for (src, dst) in raw.iter().zip(out.iter_mut()) {
            let g = self.next_gain();
            *dst = ((*src as f32) * g)
                .round()
                .clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
    }

    fn advance(&mut self, samples: usize) {
        if self.step >= self.total_steps {
            return;
        }
        let next = (self.step as u64 + samples as u64).min(self.total_steps as u64) as u32;
        self.step = next;
        if self.step >= self.total_steps {
            self.current = self.target;
        } else {
            let t = self.step as f32 / self.total_steps as f32;
            self.current = self.start + (self.target - self.start) * t;
        }
    }
}

pub struct Audio {
    shared: SharedAudio,
    running: Arc<AtomicBool>,
    workers: Vec<JoinHandle<()>>,
    device: Arc<AtomicI32>,
    gain_cmd: Arc<AtomicU64>,
}

impl Audio {
    pub fn start(shared: SharedAudio, capture: bool, resume_focus: bool) -> Result<Self, String> {
        let api = Api::get()?;
        if capture && permission() != "granted" {
            return Err(format!("Microphone permission is {}", permission()));
        }
        let focus_error: String = with_java(|env, class| {
            let result = env
                .call_static_method(
                    class,
                    "beginVoiceAudio",
                    "(ZZ)Ljava/lang/String;",
                    &[
                        JValue::Bool(capture as u8),
                        JValue::Bool(resume_focus as u8),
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
        let mut audio = Self {
            shared,
            running: Arc::new(AtomicBool::new(true)),
            workers: Vec::new(),
            device: Arc::new(AtomicI32::new(0)),
            gain_cmd: Arc::new(AtomicU64::new(pack_gain_command(1.0, 0, 0))),
        };
        let output = api.stream(false)?;
        audio.device.store(
            unsafe { (api.device)(output.handle as Handle) },
            Ordering::Release,
        );
        let input = if capture {
            Some(api.stream(true)?)
        } else {
            None
        };
        if let Some(input) = input {
            let shared = audio.shared.clone();
            let running = audio.running.clone();
            audio.workers.push(thread::spawn(move || {
                let mut buffer = [0i16; 320];
                while running.load(Ordering::Acquire) {
                    let count = unsafe {
                        (api.read)(
                            input.handle as Handle,
                            buffer.as_mut_ptr().cast(),
                            320,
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
                        let mut bytes = Vec::with_capacity(count as usize * 2);
                        for sample in &buffer[..count as usize] {
                            bytes.extend_from_slice(&sample.to_le_bytes());
                        }
                        if let Ok(mut state) = shared.lock() {
                            state.captured(&bytes);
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
}

fn fail(shared: &SharedAudio, code: &str, error: &str) {
    if let Ok(mut state) = shared.lock() {
        if !state.error.is_empty() {
            return;
        }
        state.error = error.into();
        state.error_code = code.into();
        state.capture.clear();
        state.partial.clear();
        state.clear_playback();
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

pub struct SystemTts {
    active_shared: Arc<Mutex<SharedAudio>>,
}

impl SystemTts {
    pub fn new(active_shared: Arc<Mutex<SharedAudio>>) -> Self {
        if let Ok(mut slot) = SYSTEM_TTS_SHARED.lock() {
            *slot = Some(active_shared.clone());
        }
        Self { active_shared }
    }

    pub fn speak(&self, utterance_id: &str, text: &str, lang: &str) -> Result<(), String> {
        if utterance_id.is_empty() {
            return Err("tts.system:ERR_INVALID_ID:Invalid utterance id".into());
        }
        if let Ok(mut slot) = SYSTEM_TTS_SHARED.lock() {
            *slot = Some(self.active_shared.clone());
        }
        if text.is_empty() {
            if let Ok(shared) = self.active_shared.lock()
                && let Ok(mut buf) = shared.lock()
            {
                buf.push_cascaded_event(CascadedAudioEvent::system_tts_done(
                    utterance_id.to_string(),
                    false,
                ));
            }
            return Ok(());
        }
        if let Ok(shared) = self.active_shared.lock()
            && let Ok(mut buf) = shared.lock()
        {
            buf.system_tts_speaking = true;
        }
        let result = with_java(|env, class| {
            let j_uid = env.new_string(utterance_id)?;
            let j_text = env.new_string(text)?;
            let j_lang = env.new_string(lang)?;
            let err_obj = env
                .call_static_method(
                    class,
                    "systemTtsSpeak",
                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[
                        JValue::Object(&j_uid),
                        JValue::Object(&j_text),
                        JValue::Object(&j_lang),
                    ],
                )?
                .l()?;
            let err_jstr = JString::from(err_obj);
            Ok(String::from(env.get_string(&err_jstr)?))
        });
        match result {
            Ok(err) if err.is_empty() => Ok(()),
            Ok(err) => {
                if let Ok(shared) = self.active_shared.lock()
                    && let Ok(mut buf) = shared.lock()
                {
                    buf.system_tts_speaking = false;
                }
                if err.starts_with("tts.system:") {
                    Err(err)
                } else {
                    Err(format!("tts.system:ERR_SPEAK_FAILED:{err}"))
                }
            }
            Err(err) => {
                if let Ok(shared) = self.active_shared.lock()
                    && let Ok(mut buf) = shared.lock()
                {
                    buf.system_tts_speaking = false;
                }
                Err(format!("tts.system:ERR_BRIDGE_UNAVAILABLE:{err}"))
            }
        }
    }

    pub fn stop(&self) {
        let _ = with_java(|env, class| {
            env.call_static_method(class, "systemTtsStop", "()V", &[])?;
            Ok(())
        });
        if let Ok(shared) = self.active_shared.lock()
            && let Ok(mut buf) = shared.lock()
        {
            buf.system_tts_speaking = false;
        }
    }
}

impl Drop for SystemTts {
    fn drop(&mut self) {
        self.stop();
        if let Ok(mut slot) = SYSTEM_TTS_SHARED.lock()
            && slot
                .as_ref()
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.active_shared))
        {
            *slot = None;
        }
    }
}

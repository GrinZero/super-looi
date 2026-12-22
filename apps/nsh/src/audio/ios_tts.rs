struct SystemTtsSink {
    active_shared: Arc<Mutex<SharedAudio>>,
    active_utterance_id: Mutex<Option<String>>,
}

unsafe extern "C" fn on_tts_progress(ctx: *mut c_void, uid: *const c_char, offset: u32, len: u32) {
    if ctx.is_null() || uid.is_null() {
        return;
    }
    let sink = unsafe { &*(ctx as *const SystemTtsSink) };
    let uid = unsafe { CStr::from_ptr(uid) }
        .to_string_lossy()
        .into_owned();
    if let Ok(shared) = sink.active_shared.lock()
        && let Ok(mut buf) = shared.lock()
    {
        buf.push_cascaded_event(CascadedAudioEvent::system_tts_progress(uid, offset, len));
    }
}

unsafe extern "C" fn on_tts_done(ctx: *mut c_void, uid: *const c_char, cancelled: u8) {
    if ctx.is_null() || uid.is_null() {
        return;
    }
    let sink = unsafe { &*(ctx as *const SystemTtsSink) };
    let uid = unsafe { CStr::from_ptr(uid) }
        .to_string_lossy()
        .into_owned();
    let matches_active = if let Ok(mut active_id) = sink.active_utterance_id.lock() {
        if active_id.as_deref() == Some(uid.as_str()) {
            *active_id = None;
            true
        } else {
            active_id.is_none()
        }
    } else {
        true
    };
    if let Ok(shared) = sink.active_shared.lock()
        && let Ok(mut buf) = shared.lock()
    {
        if matches_active {
            buf.set_system_tts_speaking(false);
        }
        buf.push_cascaded_event(CascadedAudioEvent::system_tts_done(uid, cancelled != 0));
    }
}

pub struct SystemTts {
    handle: *mut c_void,
    sink: *mut SystemTtsSink,
    active_shared: Arc<Mutex<SharedAudio>>,
}
unsafe impl Send for SystemTts {}

impl SystemTts {
    pub fn new(active_shared: Arc<Mutex<SharedAudio>>) -> Self {
        let sink = Box::into_raw(Box::new(SystemTtsSink {
            active_shared: active_shared.clone(),
            active_utterance_id: Mutex::new(None),
        }));
        let handle = unsafe { looi_system_tts_create(sink.cast(), on_tts_progress, on_tts_done) };
        Self {
            handle,
            sink,
            active_shared,
        }
    }
    pub fn speak(&self, utterance_id: &str, text: &str, lang: &str) -> Result<(), String> {
        let uid = CString::new(utterance_id)
            .map_err(|_| "tts.system:ERR_INVALID_ID:Invalid utterance id")?;
        let body =
            CString::new(text).map_err(|_| "tts.system:ERR_INVALID_TEXT:Invalid TTS text")?;
        let lang_c =
            CString::new(lang).map_err(|_| "tts.system:ERR_INVALID_LANG:Invalid TTS lang")?;
        let sink = unsafe { &*self.sink };
        if let Ok(mut active_id) = sink.active_utterance_id.lock() {
            *active_id = Some(utterance_id.to_owned());
        }
        if let Ok(shared) = self.active_shared.lock()
            && let Ok(mut buf) = shared.lock()
        {
            buf.set_system_tts_speaking(true);
        }
        let rc = unsafe {
            looi_system_tts_speak(self.handle, uid.as_ptr(), body.as_ptr(), lang_c.as_ptr())
        };
        if rc != 0 {
            let still_active = if let Ok(mut active_id) = sink.active_utterance_id.lock() {
                if active_id.as_deref() == Some(utterance_id) {
                    *active_id = None;
                    true
                } else {
                    false
                }
            } else {
                true
            };
            if still_active
                && let Ok(shared) = self.active_shared.lock()
                && let Ok(mut buf) = shared.lock()
            {
                buf.set_system_tts_speaking(false);
            }
            return Err(format!(
                "tts.system:ERR_SPEAK_FAILED:AVSpeechSynthesizer returned {rc}"
            ));
        }
        Ok(())
    }
    pub fn stop(&self) {
        let sink = unsafe { &*self.sink };
        if let Ok(mut active_id) = sink.active_utterance_id.lock() {
            *active_id = None;
        }
        if let Ok(shared) = self.active_shared.lock()
            && let Ok(mut buf) = shared.lock()
        {
            buf.set_system_tts_speaking(false);
        }
        unsafe { looi_system_tts_stop(self.handle) };
    }
}

impl Drop for SystemTts {
    fn drop(&mut self) {
        unsafe {
            looi_system_tts_destroy(self.handle);
            drop(Box::from_raw(self.sink));
        }
    }
}

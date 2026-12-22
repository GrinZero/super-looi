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
            buf.set_system_tts_speaking(true);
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
                    buf.set_system_tts_speaking(false);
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
                    buf.set_system_tts_speaking(false);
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
            buf.set_system_tts_speaking(false);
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

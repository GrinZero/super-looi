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

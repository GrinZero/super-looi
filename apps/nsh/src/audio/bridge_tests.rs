use super::*;

#[test]
fn slow_consumers_have_bounded_capture_and_monotonic_timestamps() {
    let mut audio = AudioBuffers::default();
    let overflow = 75usize;
    for _ in 0..(pcm::MAX_CAPTURE_PACKETS + overflow) {
        audio.captured(&[0; 640]);
    }
    assert_eq!(audio.capture.len(), pcm::MAX_CAPTURE_PACKETS);
    assert_eq!(audio.dropped_packets, overflow as u32);
    assert_eq!(audio.capture.front().unwrap().1, (overflow as u64) * 320);
}
#[test]
fn mute_discards_packets_and_clear_invalidates_completions() {
    let mut audio = AudioBuffers::default();
    audio.muted = true;
    audio.captured(&[0; 640]);
    assert!(audio.capture.is_empty());
    assert_eq!(audio.captured_samples, 320);
    audio.playback.push_back(2);
    audio.pending_samples = 1;
    let gen_before = audio.generation;
    audio.clear_playback();
    assert_eq!(audio.pending_samples, 0);
    assert_eq!(audio.generation, gen_before + 1);
}

#[test]
fn interrupted_sessions_cannot_repopulate_capture() {
    let mut audio = AudioBuffers::default();
    audio.error = "interrupted".into();
    audio.captured(&[1; 640]);
    assert!(audio.capture.is_empty());
    assert!(audio.partial.is_empty());
}

#[test]
fn kws_mode_keeps_pcm_out_of_js_and_switch_resets_mute() {
    let mut audio = AudioBuffers::default();
    audio.switch_mode(CaptureMode::KwsStandby);
    assert_eq!(audio.suppress_until_sample, audio.captured_samples + 2400);
    for _ in 0..58 {
        audio.captured(&[0; 640]);
    }
    let epoch_before_overflow = audio.kws_epoch;
    for _ in 58..70 {
        audio.captured(&[0; 640]);
    }
    assert_eq!(audio.kws_queue.len(), 12);
    assert_eq!(audio.kws_epoch, epoch_before_overflow + 1);
    assert!(audio.capture.is_empty());
    assert_eq!(audio.captured_samples, 70 * 320);
    let rewind_before_switch = audio.wake_ring.mono_total_samples_16k();
    assert_eq!(rewind_before_switch, 70 * 320);
    audio.muted = true;
    let epoch = audio.kws_epoch;
    audio.switch_mode(CaptureMode::RealtimeCapture);
    assert!(!audio.muted);
    assert!(audio.kws_queue.is_empty());
    assert_eq!(audio.kws_epoch, epoch + 1);
    // Wake handoff must NOT apply a 2400-sample (150ms) suppression gate or clear the 16s mono rewind ring.
    assert_eq!(audio.suppress_until_sample, audio.captured_samples);
    assert_eq!(
        audio.wake_ring.mono_total_samples_16k(),
        rewind_before_switch
    );
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) fn test_audio(shared: SharedAudio, capture: bool) -> VoiceAudio {
    let active_shared = Arc::new(Mutex::new(shared.clone()));
    let webrtc_tap = Arc::new(WebRtcAudioTap::new(active_shared.clone()));
    if let Ok(mut b) = shared.lock() {
        b.bind_webrtc_tap(&webrtc_tap);
    }
    VoiceAudio {
        shared,
        active_shared: active_shared.clone(),
        aec_mode: Default::default(),
        native: None,
        capture,
        owns_session: false,
        kws_worker: None,
        gate_worker: None,
        fastpath_worker: None,
        fastpath_engine: Arc::new(fastpath::FastPathEngine::new()),
        kws_directory: PathBuf::new(),
        node_compat_files_dir: PathBuf::new(),
        wake_generation: 0,
        wake_doa_enabled: true,
        device_wake_doa_enabled: true,
        cascaded: CascadedSettings::default(),
        sense_voice: Arc::new(asr::SenseVoiceRunner::new()),
        system_tts: platform::SystemTts::new(active_shared),
        downloader: model_download::ModelDownloadManager::new(PathBuf::new()),
        webrtc_tap,
        webrtc_started_audio: false,
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn aec_settings_report_idle_and_validate_modes() {
    let mut audio = test_audio(Default::default(), false);
    let status = audio.status();
    assert_eq!(status.aec_mode, "auto");
    assert_eq!(status.aec_backend, "none");
    assert!(
        !status.aec_active
            && !status.aec_system_available
            && !status.aec_system_enabled
            && !status.aec_bypassed
    );
    assert_eq!(
        (status.aec_delay_ms, status.aec_erle_db, status.aec_detail),
        (-1, 0., String::new())
    );
    for mode in [" Software ", "SYSTEM", "off", "auto"] {
        audio.set_aec_mode(mode.into()).unwrap();
        assert_eq!(audio.status().aec_mode, mode.trim().to_ascii_lowercase());
    }
    assert!(
        audio
            .set_aec_mode("wrong".into())
            .unwrap_err()
            .starts_with("audio.aec:ERR_INVALID_MODE:")
    );
}
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn native_error_reset_still_wakes_waiting_kws_worker() {
    use std::sync::mpsc;
    use std::time::Duration;

    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    let old_notify = shared.lock().unwrap().kws_notify.clone();
    let stopping = Arc::new(AtomicBool::new(false));
    let (waiting_tx, waiting_rx) = mpsc::channel();
    let (exited_tx, exited_rx) = mpsc::channel();
    let worker_shared = shared.clone();
    let worker_stopping = stopping.clone();
    let worker = std::thread::spawn(move || {
        let mut state = worker_shared.lock().unwrap();
        waiting_tx.send(()).unwrap();
        while !worker_stopping.load(Ordering::Acquire) {
            let notify = state.kws_notify.clone();
            state = notify.wait(state).unwrap();
        }
        exited_tx.send(()).unwrap();
    });
    waiting_rx.recv().unwrap();

    {
        let mut state = shared.lock().unwrap();
        state.error = "Native microphone interrupted".into();
    }
    let mut audio = test_audio(shared.clone(), true);
    audio.refresh_native();
    stopping.store(true, Ordering::Release);
    shared.lock().unwrap().kws_notify.notify_all();
    let woke = exited_rx.recv_timeout(Duration::from_secs(1)).is_ok();
    if !woke {
        old_notify.notify_all();
    }
    worker.join().unwrap();
    assert!(
        woke,
        "KWS worker stayed asleep on the replaced condition variable"
    );
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn construction_is_idle_and_unsupported_start_is_observable() {
    let mut audio = test_audio(Arc::new(Mutex::new(AudioBuffers::default())), false);
    let idle = audio.status();
    assert_eq!(idle.state, "idle");
    assert!(!idle.capture);
    assert!(audio.start(false).is_err());
    assert_eq!(audio.status().state, "error");
    assert!(audio.drain_capture().is_empty());
    audio.stop();
    assert_eq!(audio.status().state, "idle");
    assert!(
        audio
            .set_cascaded_config(r#"{"pausePreset":"fast","streamingEnabled":true}"#.into())
            .is_ok()
    );
    assert!(audio.set_playback_gain(0.2512, Some(40)).is_err());
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn cascaded_config_resolves_sandbox_home_paths_and_rejects_traversal() {
    use std::time::Duration;
    let seen_sv_dir = Arc::new(Mutex::new(None::<PathBuf>));
    let seen_sv_clone = seen_sv_dir.clone();
    struct OkAsr;
    impl asr::SenseVoiceBackend for OkAsr {
        fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
            Ok("ok".into())
        }
    }
    let mut audio = test_audio(Arc::new(Mutex::new(AudioBuffers::default())), false);
    audio.node_compat_files_dir = PathBuf::from("/app-data/node-compat/files");
    audio.sense_voice = Arc::new(asr::SenseVoiceRunner::with_loader(
        Duration::from_secs(1),
        Arc::new(move |dir| {
            *seen_sv_clone.lock().unwrap() = Some(dir.to_path_buf());
            Ok(Box::new(OkAsr))
        }),
    ));

    audio
            .set_cascaded_config(
                r#"{"senseVoiceDir":"/home/voice-models/sensevoice","zipformerDir":"/home/voice-models/zipformer"}"#
                    .into(),
            )
            .unwrap();
    assert_eq!(
        audio.cascaded.zipformer_dir,
        Some(PathBuf::from(
            "/app-data/node-compat/files/home/voice-models/zipformer"
        ))
    );
    assert_eq!(
        audio.sense_voice.transcribe(vec![0; 640], 16000).unwrap(),
        "ok"
    );
    assert_eq!(
        *seen_sv_dir.lock().unwrap(),
        Some(PathBuf::from(
            "/app-data/node-compat/files/home/voice-models/sensevoice"
        ))
    );

    assert_eq!(
        audio.resolve_model_dir("/home").unwrap(),
        Some(PathBuf::from("/app-data/node-compat/files/home"))
    );
    assert_eq!(
        audio.resolve_model_dir("/var/mobile/models").unwrap(),
        Some(PathBuf::from("/var/mobile/models"))
    );

    for bad in [
        r#"{"senseVoiceDir":"/home/../secret"}"#,
        r#"{"zipformerDir":"/home/voice-models/../../etc"}"#,
        r#"{"senseVoiceDir":"/home/voice-models/sensevoice","zipformerDir":"/home/.."}"#,
    ] {
        let err = audio.set_cascaded_config(bad.into()).unwrap_err();
        assert!(
            err.starts_with("gate.config:ERR_INVALID_PATH:"),
            "unexpected error: {err}"
        );
    }
    assert_eq!(
        audio.cascaded.zipformer_dir,
        Some(PathBuf::from(
            "/app-data/node-compat/files/home/voice-models/zipformer"
        )),
        "failed config update must not overwrite previously valid zipformer_dir"
    );
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn voice_audio_model_download_bridge_inspect_cancel_and_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let mut audio = test_audio(Arc::new(Mutex::new(AudioBuffers::default())), false);
    audio.node_compat_files_dir = tmp.path().to_path_buf();
    audio.downloader = model_download::ModelDownloadManager::new(tmp.path().to_path_buf());

    let idle: serde_json::Value =
        serde_json::from_str(&audio.poll_model_download("sensevoice".into())).unwrap();
    assert_eq!(idle["state"], "idle");

    let inspected: serde_json::Value = serde_json::from_str(&audio.inspect_model_dir(
            r#"{"modelId":"sensevoice","baseDir":"/home/voice-models","files":[{"name":"tokens.txt","size":10}]}"#.into(),
        ))
        .unwrap();
    assert_eq!(inspected["state"], "not_installed");
    assert_eq!(inspected["missingBytes"], 10);

    let bad_start = audio
        .start_model_download(
            r#"{"modelId":"../escape","baseDir":"/home/voice-models","files":[]}"#.into(),
        )
        .unwrap_err();
    assert!(bad_start.starts_with("model.download:ERR_INVALID_PATH:"));

    audio.cancel_model_download("sensevoice".into()).unwrap();
    let stage_dir = tmp.path().join("home/voice-models/.staging/sensevoice");
    std::fs::create_dir_all(&stage_dir).unwrap();
    std::fs::write(stage_dir.join("tokens.txt.part"), b"12345").unwrap();
    let partial: serde_json::Value = serde_json::from_str(&audio.inspect_model_dir(
            r#"{"modelId":"sensevoice","baseDir":"/home/voice-models","files":[{"name":"tokens.txt","size":10}]}"#.into(),
        ))
        .unwrap();
    assert_eq!(partial["state"], "partial");
    assert_eq!(partial["installedBytes"], 5);

    audio
        .delete_model_dir("/home/voice-models/sensevoice".into())
        .unwrap();
    assert!(!stage_dir.exists());
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn enqueue_cue_accounting_and_rollback_and_prewarm_local_asr() {
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;

    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    let mut audio = test_audio(shared.clone(), false);
    assert!(audio.enqueue_cue(vec![0u8; 4800], 24000).is_err());
    {
        let buf = shared.lock().unwrap();
        assert_eq!(buf.cue_pending_samples, 0);
        assert_eq!(buf.cue_queued_samples, 0);
    }

    audio.native = Some(platform::Audio);
    audio.enqueue_cue(vec![0u8; 4800], 24000).unwrap();
    assert_eq!(audio.status().queued_playback_ms, 0.0);
    {
        let buf = shared.lock().unwrap();
        assert_eq!(buf.pending_samples, 2400);
        assert_eq!(buf.cue_pending_samples, 2400);
        assert_eq!(buf.cue_queued_samples, 2400);
        assert_eq!(buf.suppress_until_sample, 0);
        assert!(buf.pending_samples <= buf.cue_pending_samples);
    }

    assert!(audio.enqueue_cue(vec![0u8; 4800], 16000).is_err());
    {
        let buf = shared.lock().unwrap();
        assert_eq!(buf.cue_pending_samples, 2400);
        assert_eq!(buf.cue_queued_samples, 2400);
    }

    let loads = Arc::new(AtomicUsize::new(0));
    let loads_c = loads.clone();
    struct OkAsr;
    impl asr::SenseVoiceBackend for OkAsr {
        fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
            Ok("ok".into())
        }
    }
    audio.sense_voice = Arc::new(asr::SenseVoiceRunner::with_loader(
        Duration::from_secs(1),
        Arc::new(move |_| {
            loads_c.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(OkAsr))
        }),
    ));
    audio
        .set_cascaded_config(r#"{"senseVoiceDir":"/tmp/sv-prewarm"}"#.into())
        .unwrap();
    audio.prewarm_local_asr();
    for _ in 0..40 {
        if audio.sense_voice.is_loaded() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(audio.sense_voice.is_loaded());
    assert_eq!(loads.load(Ordering::SeqCst), 1);
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn wake_ack_and_soft_cue_preserve_capture_and_track_speech_gate_flag() {
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    let mut audio = test_audio(shared.clone(), false);
    assert!(audio.play_wake_ack_pcm(vec![0u8; 4800], 24000).is_err());
    {
        let buf = shared.lock().unwrap();
        assert!(!buf.cue_has_speech);
        assert_eq!(buf.cue_pending_samples, 0);
    }

    audio.native = Some(platform::Audio);
    {
        let mut buf = shared.lock().unwrap();
        buf.capture.push_back((vec![1u8; 640], 0));
    }

    audio.play_wake_soft_cue().unwrap();
    assert_eq!(audio.status().queued_playback_ms, 0.0);
    {
        let buf = shared.lock().unwrap();
        assert_eq!(buf.capture.len(), 1);
        assert_eq!(buf.suppress_until_sample, 0);
        assert!(!buf.cue_has_speech);
        assert!(buf.cue_pending_samples > 0);
    }

    audio.play_wake_ack_pcm(vec![0u8; 4800], 24000).unwrap();
    assert_eq!(audio.status().queued_playback_ms, 0.0);
    {
        let buf = shared.lock().unwrap();
        assert_eq!(buf.capture.len(), 1);
        assert_eq!(buf.suppress_until_sample, 0);
        assert!(buf.cue_has_speech);
        assert!(buf.cue_pending_samples >= 2400);
    }

    assert!(audio.play_wake_ack_pcm(vec![0u8; 4800], 16000).is_err());
    {
        let buf = shared.lock().unwrap();
        assert!(buf.cue_has_speech);
    }

    audio.clear_playback();
    {
        let buf = shared.lock().unwrap();
        assert!(!buf.cue_has_speech);
        assert_eq!(buf.cue_pending_samples, 0);
        assert_eq!(buf.pending_samples, 0);
    }
}

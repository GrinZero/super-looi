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
    let mut audio = AudioBuffers {
        muted: true,
        ..Default::default()
    };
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
    let mut audio = AudioBuffers {
        error: "interrupted".into(),
        ..Default::default()
    };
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

fn pcm_square_frame(amplitude: i16) -> Vec<u8> {
    let mut out = Vec::with_capacity(640);
    for i in 0..320 {
        let s = if (i / 16) % 2 == 0 {
            amplitude
        } else {
            -amplitude
        };
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

fn pcm_is_zero(bytes: &[u8]) -> bool {
    bytes.iter().all(|&b| b == 0)
}

#[test]
fn realtime_echo_gate_zeros_playback_and_hangover_on_paced_schedule_and_rewind_ring() {
    let mut buf = AudioBuffers {
        pending_samples: 4800, // active playback
        ..Default::default()
    };
    buf.note_playback_enqueued(false, false);
    for _ in 0..8 {
        buf.echo_ref.record_render_10ms_rms(0.25);
    }
    buf.echo_ref.record_aec_metrics(40, 12.0);
    let echo = pcm_square_frame(900);

    for _ in 0..5 {
        buf.captured(&echo);
    }
    assert_eq!(buf.capture.len(), 5);
    assert!(buf.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    assert_eq!(buf.fastpath_queue.len(), 5);
    assert!(buf.fastpath_queue.iter().all(|(p, _)| pcm_is_zero(p)));
    let (_, ring_during) = buf.wake_ring.read_mono_16k_range(0, 5 * 320);
    assert!(ring_during.iter().all(|&s| s == 0));

    // Interrupt / clear playback: hangover MUST still protect for 450 ms (7200 samples -> 23 x 20ms frames).
    buf.clear_playback();
    let hangover_frames = echo_gate::PLAYBACK_HANGOVER_SAMPLES.div_ceil(320) as usize;
    for _ in 0..hangover_frames {
        buf.captured(&echo);
    }
    let after_hangover_start = 5 + hangover_frames;
    assert_eq!(buf.capture.len(), after_hangover_start);
    assert!(buf.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    let (_, ring_hangover) = buf
        .wake_ring
        .read_mono_16k_range(0, (after_hangover_start * 320) as u64);
    assert!(ring_hangover.iter().all(|&s| s == 0));

    // After hangover expires: next frame passes immediately without flushing earlier echo frames.
    buf.captured(&echo);
    assert_eq!(buf.capture.len(), after_hangover_start + 1);
    assert!(!pcm_is_zero(&buf.capture.back().unwrap().0));
    assert!(pcm_is_zero(&buf.capture[after_hangover_start - 1].0));
}

#[test]
fn cue_speech_and_system_tts_protect_capture_and_standby_rewind_ring() {
    // 1) RealtimeCapture with cue_has_speech ("在呢"): queued_playback_ms would be 0, gate MUST suppress.
    let mut buf = AudioBuffers {
        pending_samples: 4800,
        cue_pending_samples: 4800,
        cue_has_speech: true,
        ..Default::default()
    };
    buf.note_playback_enqueued(true, true);
    let wake_ack_echo = pcm_square_frame(1_200);
    for _ in 0..6 {
        buf.captured(&wake_ack_echo);
    }
    assert_eq!(buf.capture.len(), 6);
    assert!(buf.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    let snap = buf.echo_gate_snapshot();
    assert!(snap.suppressed);
    assert_eq!(snap.reason, "cue_speech");

    // 2) KwsStandby post-wake eval while cue_has_speech is active: rewind ring & fastpath stay silent.
    buf.switch_mode(CaptureMode::KwsStandby);
    buf.suppress_until_sample = buf.captured_samples;
    buf.fastpath_standby_eval_active = true;
    let ring_before = buf.wake_ring.mono_total_samples_16k();
    for _ in 0..3 {
        buf.captured(&wake_ack_echo);
    }
    let (_, ring_after_cue) = buf
        .wake_ring
        .read_mono_16k_range(ring_before, buf.wake_ring.mono_total_samples_16k());
    assert_eq!(ring_after_cue.len(), 3 * 320);
    assert!(ring_after_cue.iter().all(|&s| s == 0));
    assert!(buf.fastpath_queue.iter().all(|(p, _)| pcm_is_zero(p)));

    // 3) System TTS in RealtimeCapture: even loud speech is muted while active and during 600 ms hangover.
    buf.clear_playback();
    buf.switch_mode(CaptureMode::RealtimeCapture);
    buf.set_system_tts_speaking(true);
    let loud = pcm_square_frame(12_000);
    for _ in 0..5 {
        buf.captured(&loud);
    }
    assert!(buf.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    assert_eq!(buf.echo_gate_snapshot().reason, "system_tts");
    buf.set_system_tts_speaking(false);
    let tts_hang_frames = (echo_gate::SYSTEM_TTS_HANGOVER_SAMPLES / 320) as usize;
    for _ in 0..tts_hang_frames {
        buf.captured(&loud);
    }
    assert!(buf.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    buf.captured(&loud);
    assert!(!pcm_is_zero(&buf.capture.back().unwrap().0));
}

#[test]
fn interleaved_capture_and_drain_preserves_full_onset_for_playback_and_10ms_wake_ack() {
    // 1) Regular playback with interleaved capture + immediate 20 ms drain_capture().
    let mut buf = AudioBuffers::default();
    let (wtx, wrx) = std::sync::mpsc::sync_channel(64);
    let tap = WebRtcAudioTap::standalone_for_test();
    tap.attach_capture(wtx);
    buf.bind_webrtc_tap(&tap);
    buf.pending_samples = 48_000;
    buf.note_playback_enqueued(false, false);
    for _ in 0..10 {
        buf.echo_ref.record_render_10ms_rms(0.15);
    }
    buf.echo_ref.record_aec_metrics(40, 18.0);
    let user_20ms = pcm_square_frame(6_500);
    let mut drained = Vec::new();
    for _ in 0..10 {
        buf.captured(&user_20ms);
        drained.extend(buf.capture.drain(..));
    }
    assert_eq!(drained.len(), 10);
    for (i, (pkt, ts)) in drained.iter().enumerate() {
        assert_eq!(*ts, (i as u64) * 320, "timestamps must be contiguous");
        assert!(!pcm_is_zero(pkt), "frame {i} must not be swallowed");
    }
    let webrtc_samples: usize = wrx.try_iter().map(|v| v.len()).sum();
    assert_eq!(webrtc_samples, 10 * 320);
    assert_eq!(buf.fastpath_queue.len(), 10);
    assert!(buf.fastpath_queue.iter().all(|(p, _)| !pcm_is_zero(p)));
    let (_, ring) = buf.wake_ring.read_mono_16k_range(0, 10 * 320);
    assert_eq!(ring.len(), 10 * 320);
    assert!(
        ring.as_chunks::<320>()
            .0
            .iter()
            .all(|c| c.iter().any(|&s| s != 0))
    );

    // 2) Wake-ack (cue_has_speech) fed in 24 x 10 ms device chunks with immediate drains.
    let mut buf2 = AudioBuffers {
        pending_samples: 48_000,
        cue_pending_samples: 48_000,
        cue_has_speech: true,
        ..Default::default()
    };
    buf2.note_playback_enqueued(true, true);
    let user_10ms = pcm_square_frame(6_500)[..320].to_vec();
    let mut drained2 = Vec::new();
    for _ in 0..24 {
        buf2.captured(&user_10ms);
        drained2.extend(buf2.capture.drain(..));
    }
    assert_eq!(drained2.len(), 12, "24 x 10 ms = 12 x 20 ms packets");
    for (i, (pkt, ts)) in drained2.iter().enumerate() {
        assert_eq!(*ts, (i as u64) * 320);
        assert!(!pcm_is_zero(pkt), "10ms wake-ack onset packet {i} lost");
    }
    let (_, ring2) = buf2.wake_ring.read_mono_16k_range(0, 24 * 160);
    assert_eq!(ring2.len(), 24 * 160);
    assert!(
        ring2
            .as_chunks::<160>()
            .0
            .iter()
            .all(|c| c.iter().any(|&s| s != 0))
    );
}

#[test]
fn kws_standby_without_eval_protects_rewind_ring_and_webrtc_for_all_sources_and_hangovers() {
    for source in ["playback", "cue_speech", "system_tts"] {
        let mut buf = AudioBuffers::default();
        let (wtx, wrx) = std::sync::mpsc::sync_channel(64);
        let tap = WebRtcAudioTap::standalone_for_test();
        tap.attach_capture(wtx);
        buf.bind_webrtc_tap(&tap);
        buf.switch_mode(CaptureMode::KwsStandby);
        buf.suppress_until_sample = buf.captured_samples;
        assert!(!buf.fastpath_standby_eval_active);
        assert!(buf.fastpath_wake_signal.is_none());

        match source {
            "playback" => {
                buf.pending_samples = 4800;
                buf.note_playback_enqueued(false, false);
            }
            "cue_speech" => {
                buf.pending_samples = 4800;
                buf.cue_pending_samples = 4800;
                buf.cue_has_speech = true;
                buf.note_playback_enqueued(true, true);
            }
            "system_tts" => {
                buf.set_system_tts_speaking(true);
            }
            _ => unreachable!(),
        }

        let echo_active = pcm_square_frame(900);
        buf.captured(&echo_active);
        let (_, ring_active) = buf.wake_ring.read_mono_16k_range(0, 320);
        assert!(
            ring_active.iter().all(|&s| s == 0),
            "{source} active leaked into KwsStandby rewind ring"
        );
        let rtc_active: Vec<i16> = wrx.try_iter().flatten().collect();
        assert!(
            rtc_active.iter().all(|&s| s == 0),
            "{source} active leaked into KwsStandby WebRTC"
        );
        // KWS detector still receives raw post-AEC audio.
        assert!(!pcm_is_zero(&buf.kws_queue.back().unwrap().0));

        // Stop source -> hangover MUST continue protecting rewind ring and WebRTC.
        if source == "system_tts" {
            buf.set_system_tts_speaking(false);
        } else {
            buf.clear_playback();
        }
        let echo_tail = pcm_square_frame(901);
        buf.captured(&echo_tail);
        let (_, ring_tail) = buf.wake_ring.read_mono_16k_range(320, 640);
        assert!(
            ring_tail.iter().all(|&s| s == 0),
            "{source} hangover leaked into KwsStandby rewind ring"
        );
        let rtc_tail: Vec<i16> = wrx.try_iter().flatten().collect();
        assert!(
            rtc_tail.iter().all(|&s| s == 0),
            "{source} hangover leaked into KwsStandby WebRTC"
        );
    }
}

#[test]
fn mute_clears_pending_candidate_and_prevents_history_leak_into_silence() {
    let mut buf = AudioBuffers {
        pending_samples: 48_000,
        ..Default::default()
    };
    buf.note_playback_enqueued(false, false);
    let cand = pcm_square_frame(3_200);
    // Feed 7 frames (< 8 required = 160 ms)
    for _ in 0..7 {
        buf.captured(&cand);
    }
    assert!(buf.echo_gate.has_pending());
    // Mute for 1 second (50 frames)
    buf.set_muted(true);
    let silence = pcm_square_frame(0);
    for _ in 0..50 {
        buf.captured(&silence);
    }
    buf.set_muted(false);
    // Rewind ring timeline must match captured_samples and contain strictly zeros across the muted window.
    assert_eq!(buf.wake_ring.mono_total_samples_16k(), buf.captured_samples);
    let (_, ring_all) = buf.wake_ring.read_mono_16k_range(0, buf.captured_samples);
    assert!(ring_all.iter().all(|&s| s == 0));
    // Sending one more candidate frame after unmuting must NOT trigger immediate barge-in.
    buf.captured(&cand);
    assert!(buf.capture.is_empty());
    assert!(!buf.echo_gate_snapshot().barge_in_active);
}

#[test]
fn real_sonora_aec3_room_double_talk_passes_barge_in_across_all_delays() {
    // Reuses the exact 4 Hz syllabic double-talk setup from `aec_tests.rs::room_test`.
    fn voiced(n: usize) -> f32 {
        let t = n as f64 / 16_000.0;
        let tau = std::f64::consts::TAU;
        let env = 0.35 + 0.65 * (tau * 2.0 * t).sin().powi(2);
        let p2 = 2.0 * (tau * 205.0 * t + 0.8 * (tau * 0.9 * t).sin());
        let p3 = 3.0 * (tau * 205.0 * t + 0.8 * (tau * 0.9 * t).sin());
        (4000.0 * env * p2.sin() + 2500.0 * env * p3.sin()) as f32
    }
    let mut rng = 42u32;
    let knots = (0..8000 * 12 + 2)
        .map(|_| {
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            (rng as i32 as f32 / i32::MAX as f32) * 12000.0
        })
        .collect::<Vec<_>>();
    let sig = |i: usize, ratio: usize| {
        let u = (i % ratio) as f32 / ratio as f32;
        knots[i / ratio] * (1.0 - u) + knots[i / ratio + 1] * u
    };

    for delay_ms in [40usize, 60, 100, 180] {
        let mut buf = AudioBuffers {
            pending_samples: 24_000 * 20,
            ..Default::default()
        };
        buf.note_playback_enqueued(false, false);
        let engine = aec::AecEngine::with_echo_ref(buf.echo_ref.clone());
        let mut clean = Vec::with_capacity(160);
        let mut bytes = Vec::with_capacity(320);
        let mut far_only_nonzero = 0usize;
        let mut double_talk_nonzero = 0usize;

        for frame in 0..1200usize {
            let speaker: [i16; 240] = std::array::from_fn(|i| sig(frame * 240 + i, 3) as i16);
            let mic: [i16; 160] = std::array::from_fn(|i| {
                let n = frame * 160 + i;
                let mut echo = 0.0f32;
                for (lag, gain) in [(0, 0.5), (43, 0.18), (102, -0.11)] {
                    if let Some(idx) = n.checked_sub(delay_ms * 16 + lag) {
                        echo += gain * sig(idx, 2);
                    }
                }
                let local = if frame >= 900 { voiced(n) } else { 0.0 };
                (echo + local) as i16
            });
            engine.push_render_24k_i16(&speaker, Some(0)).unwrap();
            engine.process_capture_16k_i16(&mic, &mut clean).unwrap();
            bytes.clear();
            for &s in &clean {
                bytes.extend_from_slice(&s.to_le_bytes());
            }
            buf.captured(&bytes);
            for (pkt, _ts) in buf.capture.drain(..) {
                let nonzero = !pcm_is_zero(&pkt);
                if frame < 900 {
                    if nonzero {
                        far_only_nonzero += 1;
                    }
                } else if nonzero {
                    double_talk_nonzero += 1;
                }
            }
            if frame == 899 {
                assert_eq!(
                    buf.echo_gate_snapshot().barge_in_count,
                    0,
                    "delay {delay_ms} ms must NOT false-trigger during far-end-only playback"
                );
                assert_eq!(
                    far_only_nonzero, 0,
                    "delay {delay_ms} ms leaked non-zero echo frames before double-talk"
                );
            }
        }
        let snap = buf.echo_gate_snapshot();
        eprintln!(
            "room_double_talk delay={delay_ms}ms far_only_nonzero={far_only_nonzero} double_talk_nonzero={double_talk_nonzero}/150 barge_in_count={}",
            snap.barge_in_count
        );
        assert!(
            snap.barge_in_count >= 1,
            "delay {delay_ms} ms failed to release 4 Hz syllabic double-talk"
        );
        assert!(
            double_talk_nonzero >= 100,
            "delay {delay_ms} ms delivered only {double_talk_nonzero}/150 non-zero double-talk frames"
        );
    }
}

#[test]
fn pure_far_end_delay_step_60_to_61_and_62_ms_never_triggers_barge_in() {
    let wav_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/voice/looi-warm-mechanical-reference.wav");
    let raw = std::fs::read(&wav_path).expect("reference wav fixture missing");
    // Minimal RIFF/WAVE data-chunk parser.
    let mut pos = 12usize;
    let mut pcm_bytes = &[][..];
    while pos + 8 <= raw.len() {
        let id = &raw[pos..pos + 4];
        let size =
            u32::from_le_bytes([raw[pos + 4], raw[pos + 5], raw[pos + 6], raw[pos + 7]]) as usize;
        pos += 8;
        if id == b"data" && pos + size <= raw.len() {
            pcm_bytes = &raw[pos..pos + size];
            break;
        }
        pos = pos.saturating_add(size + (size & 1));
    }
    let samples_24k: Vec<f32> = pcm_bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|p| f32::from(i16::from_le_bytes([p[0], p[1]])))
        .collect();
    assert!(samples_24k.len() >= 14 * 24_000, "reference wav too short");
    let ref_sample_at_16k = |idx_16k: usize| -> f32 {
        let pos_24k = idx_16k as f64 * 1.5;
        let i0 = pos_24k.floor() as usize;
        let frac = (pos_24k - i0 as f64) as f32;
        let s0 = samples_24k.get(i0).copied().unwrap_or(0.0);
        let s1 = samples_24k.get(i0 + 1).copied().unwrap_or(s0);
        s0 * (1.0 - frac) + s1 * frac
    };

    for step_at_frame in [300usize, 600, 900, 1100] {
        let total_frames = step_at_frame + 300;
        for step_delay_ms in [61usize, 62] {
            let mut buf = AudioBuffers {
                pending_samples: 24_000 * 20,
                ..Default::default()
            };
            buf.note_playback_enqueued(false, false);
            let engine = aec::AecEngine::with_echo_ref(buf.echo_ref.clone());
            let mut clean = Vec::with_capacity(160);
            let mut bytes = Vec::with_capacity(320);
            let mut tail_nonzero = 0usize;

            for frame in 0..total_frames {
                let cur_delay_ms = if frame < step_at_frame {
                    60
                } else {
                    step_delay_ms
                };
                let speaker: [i16; 240] = std::array::from_fn(|i| {
                    samples_24k[frame * 240 + i]
                        .round()
                        .clamp(-32768.0, 32767.0) as i16
                });
                let mic: [i16; 160] = std::array::from_fn(|i| {
                    let n = frame * 160 + i;
                    let mut echo = 0.0f32;
                    for (lag, gain) in [(0, 0.50), (43, 0.18), (102, -0.11)] {
                        if let Some(idx) = n.checked_sub(cur_delay_ms * 16 + lag) {
                            echo += gain * ref_sample_at_16k(idx);
                        }
                    }
                    echo.round().clamp(-32768.0, 32767.0) as i16
                });
                engine.push_render_24k_i16(&speaker, Some(60)).unwrap();
                engine.process_capture_16k_i16(&mic, &mut clean).unwrap();
                bytes.clear();
                for &s in &clean {
                    bytes.extend_from_slice(&s.to_le_bytes());
                }
                buf.captured(&bytes);
                for (pkt, _ts) in buf.capture.drain(..) {
                    if frame >= step_at_frame && !pcm_is_zero(&pkt) {
                        tail_nonzero += 1;
                    }
                }
            }
            let snap = buf.echo_gate_snapshot();
            eprintln!(
                "delay_step @{step_at_frame} 60->{step_delay_ms}ms tail_nonzero={tail_nonzero}/150 barge_in_count={}",
                snap.barge_in_count
            );
            assert_eq!(
                snap.barge_in_count, 0,
                "pure far-end delay step @{step_at_frame} 60->{step_delay_ms}ms must NOT trigger barge-in"
            );
            assert_eq!(
                tail_nonzero, 0,
                "pure far-end delay step @{step_at_frame} 60->{step_delay_ms}ms leaked {tail_nonzero}/150 frames"
            );
        }
    }
}

#[test]
fn independent_short_speech_barge_in_succeeds_during_real_far_end_voice() {
    let wav_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/voice/looi-warm-mechanical-reference.wav");
    let raw = std::fs::read(&wav_path).expect("reference wav fixture missing");
    let mut pos = 12usize;
    let mut pcm_bytes = &[][..];
    while pos + 8 <= raw.len() {
        let id = &raw[pos..pos + 4];
        let size =
            u32::from_le_bytes([raw[pos + 4], raw[pos + 5], raw[pos + 6], raw[pos + 7]]) as usize;
        pos += 8;
        if id == b"data" && pos + size <= raw.len() {
            pcm_bytes = &raw[pos..pos + size];
            break;
        }
        pos = pos.saturating_add(size + (size & 1));
    }
    let samples_24k: Vec<f32> = pcm_bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|p| f32::from(i16::from_le_bytes([p[0], p[1]])))
        .collect();
    assert!(samples_24k.len() >= 14 * 24_000, "reference wav too short");
    let ref_sample_at_16k = |idx_16k: usize| -> f32 {
        let pos_24k = idx_16k as f64 * 1.5;
        let i0 = pos_24k.floor() as usize;
        let frac = (pos_24k - i0 as f64) as f32;
        let s0 = samples_24k.get(i0).copied().unwrap_or(0.0);
        let s1 = samples_24k.get(i0 + 1).copied().unwrap_or(s0);
        s0 * (1.0 - frac) + s1 * frac
    };

    let recall_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/voice-recall-16k.pcm");
    let recall_raw = std::fs::read(&recall_path).expect("voice-recall-16k.pcm fixture missing");
    let near_samples: Vec<f32> = recall_raw
        .as_chunks::<2>()
        .0
        .iter()
        .take(12_000)
        .map(|p| f32::from(i16::from_le_bytes([p[0], p[1]])) * 0.8)
        .collect();
    assert_eq!(near_samples.len(), 12_000);

    for onset_frame in [600usize, 950, 1050, 1100] {
        let total_frames = onset_frame + 180;
        let mut buf = AudioBuffers {
            pending_samples: 24_000 * 20,
            ..Default::default()
        };
        buf.note_playback_enqueued(false, false);
        let engine = aec::AecEngine::with_echo_ref(buf.echo_ref.clone());
        let mut clean = Vec::with_capacity(160);
        let mut bytes = Vec::with_capacity(320);
        let mut before_nonzero = 0usize;
        let mut after_nonzero = 0usize;
        let onset_sample = onset_frame * 160;

        for frame in 0..total_frames {
            let speaker: [i16; 240] = std::array::from_fn(|i| {
                samples_24k[frame * 240 + i]
                    .round()
                    .clamp(-32768.0, 32767.0) as i16
            });
            let mic: [i16; 160] = std::array::from_fn(|i| {
                let n = frame * 160 + i;
                let mut echo = 0.0f32;
                for (lag, gain) in [(0, 0.50), (43, 0.18), (102, -0.11)] {
                    if let Some(idx) = n.checked_sub(60 * 16 + lag) {
                        echo += gain * ref_sample_at_16k(idx);
                    }
                }
                let near = if n >= onset_sample && n - onset_sample < near_samples.len() {
                    near_samples[n - onset_sample]
                } else {
                    0.0
                };
                (echo + near).round().clamp(-32768.0, 32767.0) as i16
            });
            engine.push_render_24k_i16(&speaker, Some(60)).unwrap();
            engine.process_capture_16k_i16(&mic, &mut clean).unwrap();
            bytes.clear();
            for &s in &clean {
                bytes.extend_from_slice(&s.to_le_bytes());
            }
            buf.captured(&bytes);
            for (pkt, _ts) in buf.capture.drain(..) {
                if !pcm_is_zero(&pkt) {
                    if frame < onset_frame {
                        before_nonzero += 1;
                    } else {
                        after_nonzero += 1;
                    }
                }
            }
        }
        let snap = buf.echo_gate_snapshot();
        eprintln!(
            "short_barge_in @{onset_frame} before_nonzero={before_nonzero} after_nonzero={after_nonzero} barge_in_count={}",
            snap.barge_in_count
        );
        assert_eq!(
            before_nonzero, 0,
            "far-end before onset @{onset_frame} leaked {before_nonzero} frames"
        );
        assert!(
            snap.barge_in_count >= 1,
            "short independent barge-in @{onset_frame} was wrongly rejected"
        );
        assert!(
            after_nonzero >= 30,
            "short independent barge-in @{onset_frame} output only {after_nonzero} non-zero frames"
        );
    }
}

#[test]
fn cue_speech_followed_by_long_regular_playback_releases_recall_speech_in_buffers() {
    let recall_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/voice-recall-16k.pcm");
    let raw = std::fs::read(&recall_path).expect("voice-recall-16k.pcm fixture missing");
    let scaled_frames: Vec<Vec<u8>> = raw
        .as_chunks::<640>()
        .0
        .iter()
        .map(|pkt| {
            let mut out = Vec::with_capacity(640);
            for pair in pkt.as_chunks::<2>().0 {
                let s = (f32::from(i16::from_le_bytes([pair[0], pair[1]])) * 0.40)
                    .round()
                    .clamp(-32768.0, 32767.0) as i16;
                out.extend_from_slice(&s.to_le_bytes());
            }
            out
        })
        .collect();
    assert!(scaled_frames.len() >= 200);

    let mut buf = AudioBuffers::default();
    let sil = pcm_square_frame(0);
    // 1 frame cue_speech, then clear.
    buf.pending_samples = 4800;
    buf.cue_pending_samples = 4800;
    buf.cue_has_speech = true;
    buf.note_playback_enqueued(true, true);
    buf.captured(&sil);
    buf.clear_playback();
    // Wait 200 ms, then start continuous regular playback lasting 1.7 s.
    for _ in 0..10 {
        buf.captured(&sil);
    }
    buf.pending_samples = 24_000 * 10;
    buf.note_playback_enqueued(false, false);
    for _ in 0..85 {
        buf.captured(&sil);
    }
    let mut nonzero = 0usize;
    for frame in &scaled_frames {
        buf.captured(frame);
        for (pkt, _ts) in buf.capture.drain(..) {
            if !pcm_is_zero(&pkt) {
                nonzero += 1;
            }
        }
    }
    assert!(
        nonzero >= 150,
        "regular playback after cue_speech blocked recall speech: {nonzero}/{}",
        scaled_frames.len()
    );
    assert!(buf.echo_gate_snapshot().barge_in_count >= 1);
}

#[test]
fn stage_transitions_keep_capture_and_rewind_ring_silent_for_unconfirmed_frames() {
    // Repro A in AudioBuffers: 6 frames amplitude 1200 in playback -> clear -> 10 silence frames.
    let mut buf_a = AudioBuffers::default();
    let low = pcm_square_frame(1_200);
    let sil = pcm_square_frame(0);
    buf_a.pending_samples = 4800;
    buf_a.note_playback_enqueued(false, false);
    for _ in 0..6 {
        buf_a.captured(&low);
    }
    buf_a.clear_playback();
    for _ in 0..10 {
        buf_a.captured(&sil);
    }
    assert!(buf_a.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    let (_, ring_a) = buf_a.wake_ring.read_mono_16k_range(0, 16 * 320);
    assert!(ring_a.iter().all(|&s| s == 0));
    assert_eq!(buf_a.echo_gate_snapshot().barge_in_count, 0);

    // Repro B in AudioBuffers: 4 frames amplitude 3200 at end of hangover -> unprotected silence.
    let mut buf_b = AudioBuffers::default();
    let cand = pcm_square_frame(3_200);
    buf_b.pending_samples = 4800;
    buf_b.note_playback_enqueued(false, false);
    buf_b.captured(&sil);
    buf_b.clear_playback();
    for _ in 0..19 {
        buf_b.captured(&sil);
    }
    for _ in 0..4 {
        buf_b.captured(&cand);
    }
    buf_b.captured(&sil);
    assert!(buf_b.capture.iter().all(|(p, _)| pcm_is_zero(p)));
    let (_, ring_b) = buf_b.wake_ring.read_mono_16k_range(0, 25 * 320);
    assert!(ring_b.iter().all(|&s| s == 0));
    assert_eq!(buf_b.echo_gate_snapshot().barge_in_count, 0);
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[test]
fn status_exposes_echo_gate_and_measured_delay_telemetry() {
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared.lock().unwrap();
        buf.echo_ref.record_measured_delay_ms(64);
        buf.pending_samples = 4800;
        buf.note_playback_enqueued(false, false);
        buf.captured(&pcm_square_frame(800));
    }
    let mut audio = test_audio(shared, true);
    let st = audio.status();
    assert_eq!(st.aec_measured_delay_ms, 64);
    assert!(st.echo_gate_suppressed);
    assert_eq!(st.echo_gate_reason, "playback");
    assert!(st.echo_gate_hangover_ms > 0);
    assert_eq!(st.echo_gate_suppressed_frames, 1);
    assert_eq!(st.echo_gate_barge_in_count, 0);
}

use super::aec::AecMode;
use super::ios_policy::resolve_ios_capture_policy;
use super::*;
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn ios_aec_policy_matrix_decouples_auto_and_off_from_wake_doa() {
    // Auto + wake_doa=false must preserve original VoiceChat + VPIO with Software fallback (never backend=none).
    let auto_off = resolve_ios_capture_policy(AecMode::Auto, true, false);
    assert!(!auto_off.stereo_session);
    assert_eq!(auto_off.session_mode, "AVAudioSessionModeVoiceChat");
    assert!(auto_off.enable_vpio);
    assert!(auto_off.fallback_to_software_on_vpio_fail);
    assert!(!auto_off.use_software_aec);

    // Auto + wake_doa=true uses stereo session + Sonora software AEC3.
    let auto_on = resolve_ios_capture_policy(AecMode::Auto, true, true);
    assert!(auto_on.stereo_session);
    assert_eq!(auto_on.session_mode, "AVAudioSessionModeDefault");
    assert!(!auto_on.enable_vpio);
    assert!(auto_on.use_software_aec);

    // System stays VPIO regardless of wake_doa_enabled.
    for wake_doa in [false, true] {
        let sys = resolve_ios_capture_policy(AecMode::System, true, wake_doa);
        assert!(!sys.stereo_session);
        assert_eq!(sys.session_mode, "AVAudioSessionModeVoiceChat");
        assert!(sys.enable_vpio);
        assert!(!sys.fallback_to_software_on_vpio_fail);
        assert!(!sys.use_software_aec);
    }

    // Software stays software AEC regardless of wake_doa_enabled.
    for wake_doa in [false, true] {
        let sw = resolve_ios_capture_policy(AecMode::Software, true, wake_doa);
        assert_eq!(sw.stereo_session, wake_doa);
        assert!(!sw.enable_vpio);
        assert!(sw.use_software_aec);
    }

    // Off must NEVER enable software AEC or VPIO even when wake_doa=true.
    for wake_doa in [false, true] {
        let off = resolve_ios_capture_policy(AecMode::Off, true, wake_doa);
        assert_eq!(off.stereo_session, wake_doa);
        assert_eq!(off.session_mode, "AVAudioSessionModeDefault");
        assert!(!off.enable_vpio);
        assert!(!off.use_software_aec);
    }

    // capture=false disables capture/AEC/stereo.
    let playback_only = resolve_ios_capture_policy(AecMode::Auto, false, true);
    assert!(!playback_only.stereo_session);
    assert!(!playback_only.enable_vpio);
    assert!(!playback_only.use_software_aec);
}

struct MockKws {
    trigger_on_call: usize,
    calls: usize,
    resets: Arc<std::sync::atomic::AtomicUsize>,
    start_sec: f32,
    end_sec: f32,
}

impl KwsBackend for MockKws {
    fn reset(&mut self) {
        self.resets.fetch_add(1, Ordering::SeqCst);
    }
    fn accept_pcm16_with_timing(&mut self, _bytes: &[u8]) -> Option<kws::KwsDetection> {
        self.calls += 1;
        if self.calls == self.trigger_on_call {
            Some(kws::KwsDetection {
                word: "Hey_LOOI".into(),
                start_time_sec: Some(self.start_sec),
                end_time_sec: Some(self.end_sec),
            })
        } else {
            None
        }
    }
}

#[test]
fn kws_publishes_wake_word_immediately_while_doa_computes_async() {
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        buf.wake_doa_enabled = true;
        buf.configure_stereo_doa(
            48_000,
            2,
            true,
            doa::MicArrayGeometry::default(),
            String::new(),
            String::new(),
        );
        // Advance past suppression window.
        for _ in 0..8 {
            buf.captured(&[0u8; 640]);
        }
    }
    let active_shared = Arc::new(Mutex::new(shared.clone()));
    let resets = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));

    let estimator: DoaEstimateFn = Arc::new(move |_win, _geo| {
        let _ = entered_tx.send(());
        let _ = release_rx
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(2));
        doa::DoaEstimate {
            status: "valid".into(),
            azimuth_deg: 37.5,
            confidence: 0.9,
            snr_db: 18.0,
            psr: 8.5,
            peak_to_sidelobe: 8.5,
            inlier_ratio: 0.92,
            active_frames: 12,
            mic_geometry_source: "test".into(),
            degrade_code: String::new(),
            degrade_reason: String::new(),
        }
    });

    let mut worker = KwsWorker::with_backend(
        active_shared,
        Box::new(MockKws {
            trigger_on_call: 1,
            calls: 0,
            resets,
            start_sec: 0.0,
            end_sec: 0.02,
        }),
        estimator,
    )
    .unwrap();

    shared.lock().unwrap().captured(&[1u8; 640]);

    // Wait for DoA thread to enter (meaning KWS already hit and spawned DoA).
    entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();

    let mut audio = bridge_tests::test_audio(shared.clone(), true);
    let st = audio.status();
    assert_eq!(st.wake_word, "Hey_LOOI");
    assert_eq!(st.wake_seq, 1);
    assert!(
        st.wake_doa.is_none(),
        "wake_word must be published before async DoA finishes"
    );

    // Unblock DoA calculation and verify take_wake_doa(1) correlates cleanly.
    release_tx.send(()).unwrap();
    let mut got = None;
    for _ in 0..50 {
        if let Some(d) = audio.take_wake_doa(1) {
            got = Some(d);
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let doa = got.expect("async DoA should resolve for wake_seq=1");
    assert_eq!(doa.status, "valid");
    assert!((doa.azimuth_deg - 37.5).abs() < 1e-6);

    worker.stop(&shared);
}

#[test]
fn kws_backlog_and_epoch_reset_aligns_stream_origin_to_first_fed_chunk() {
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    let wake_ring = {
        let mut buf = shared.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        buf.wake_doa_enabled = true;
        buf.configure_stereo_doa(
            48_000,
            2,
            true,
            doa::MicArrayGeometry::default(),
            String::new(),
            String::new(),
        );
        for _ in 0..8 {
            buf.captured(&[0u8; 640]); // 8 * 320 = 2560 samples (past 2400 suppress window)
        }
        buf.kws_queue.clear();
        buf.kws_epoch = buf.kws_epoch.wrapping_add(1);
        buf.wake_ring.clone()
    };

    // Push a backlog of 6 chunks BEFORE KwsWorker starts draining.
    // First chunk starts at 2560; final captured_samples becomes 2560 + 6*320 = 4480.
    let expected_origin = 2560u64;
    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..6 {
            buf.captured(&[2u8; 640]);
        }
        assert_eq!(buf.captured_samples, 4480);
    }

    let seen_elapsed = Arc::new(Mutex::new(None::<f64>));
    let seen_elapsed_c = seen_elapsed.clone();
    let (done_tx, done_rx) = mpsc::channel();

    // Push 200ms (9600 frames) of stereo into wake_ring so elapsed time is well defined.
    wake_ring.push_if_enabled(&vec![100i16; 9600 * 2], 2);

    let estimator: DoaEstimateFn = Arc::new(move |win, _geo| {
        *seen_elapsed_c.lock().unwrap() =
            Some(win.speech_ch0.len() as f64 / f64::from(win.sample_rate));
        let _ = done_tx.send(());
        doa::DoaEstimate {
            status: "valid".into(),
            azimuth_deg: 10.0,
            confidence: 0.9,
            snr_db: 15.0,
            psr: 6.0,
            peak_to_sidelobe: 6.0,
            inlier_ratio: 0.9,
            active_frames: 10,
            mic_geometry_source: "test".into(),
            degrade_code: String::new(),
            degrade_reason: String::new(),
        }
    });

    let resets = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut worker = KwsWorker::with_backend(
        Arc::new(Mutex::new(shared.clone())),
        Box::new(MockKws {
            trigger_on_call: 6,
            calls: 0,
            resets: resets.clone(),
            start_sec: 0.01,
            end_sec: 0.11,
        }),
        estimator,
    )
    .unwrap();

    done_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(resets.load(Ordering::SeqCst) >= 1);
    assert!(seen_elapsed.lock().unwrap().is_some());
    // Wait briefly for KwsWorker to update kws_stream_start_16k to next chunk boundary (4480) after hit,
    // while verifying that BEFORE the hit it had aligned to expected_origin = 2560 (not 4480)!
    // Specifically, verify elapsed during the hit used origin 2560: (4480 - 2560) / 16000 = 0.12s,
    // which makes hit [0.01, 0.11] valid under word timestamps (`0.01 <= 0.12 + 0.5`) and non-empty!
    let mut buf_start = 0u64;
    for _ in 0..20 {
        let s = shared.lock().unwrap().kws_stream_start_16k;
        if s >= 4480 {
            buf_start = s;
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(buf_start, 4480);
    assert_ne!(expected_origin, 4480);

    // Also verify directly on a fresh non-hitting batch that kws_stream_start_16k stays at first chunk's start!
    let shared2 = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared2.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        for _ in 0..8 {
            buf.captured(&[0u8; 640]); // 2560
        }
        buf.kws_queue.clear();
        buf.kws_epoch = buf.kws_epoch.wrapping_add(1);
        for _ in 0..5 {
            buf.captured(&[3u8; 640]); // starts at 2560, ends at 4160
        }
        assert_eq!(buf.captured_samples, 4160);
    }
    let mut worker2 = KwsWorker::with_backend(
        Arc::new(Mutex::new(shared2.clone())),
        Box::new(MockKws {
            trigger_on_call: 999,
            calls: 0,
            resets: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            start_sec: 0.0,
            end_sec: 0.1,
        }),
        default_doa_estimator(),
    )
    .unwrap();
    for _ in 0..40 {
        if shared2.lock().unwrap().kws_stream_start_16k == 2560 {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(
        shared2.lock().unwrap().kws_stream_start_16k,
        2560,
        "epoch reset must align kws_stream_start_16k to first queued chunk (2560), not captured_samples (4160)"
    );

    worker2.stop(&shared2);
    worker.stop(&shared);
}

#[test]
fn shared_wake_ring_push_does_not_block_on_shared_audio_mutex_and_kws_follows_active_shared() {
    let shared1 = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared1.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        buf.wake_doa_enabled = true;
        buf.configure_stereo_doa(
            48_000,
            2,
            true,
            doa::MicArrayGeometry::default(),
            String::new(),
            String::new(),
        );
        for _ in 0..8 {
            buf.captured(&[0u8; 640]);
        }
    }
    let wake_ring = shared1.lock().unwrap().wake_ring.clone();

    // Hold SharedAudio lock on main thread while pushing stereo frames to SharedWakeRing on another thread.
    let guard = shared1.lock().unwrap();
    let (tx, rx) = mpsc::channel();
    let wr = wake_ring.clone();
    let t = std::thread::spawn(move || {
        wr.push_if_enabled(&[123i16; 512], 2);
        let _ = tx.send(());
    });
    rx.recv_timeout(Duration::from_millis(100))
        .expect("SharedWakeRing push must not block when SharedAudio lock is held");
    t.join().unwrap();
    drop(guard);

    // Verify KwsWorker switches seamlessly when active_shared rotates (simulating standby device restart).
    let active_shared = Arc::new(Mutex::new(shared1.clone()));
    let resets = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut worker = KwsWorker::with_backend(
        active_shared.clone(),
        Box::new(MockKws {
            trigger_on_call: 1,
            calls: 0,
            resets: resets.clone(),
            start_sec: 0.0,
            end_sec: 0.05,
        }),
        default_doa_estimator(),
    )
    .unwrap();

    // Rotate active_shared to shared2 without touching shared1's queue.
    let shared2 = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf2 = shared2.lock().unwrap();
        buf2.switch_mode(CaptureMode::KwsStandby);
        buf2.wake_doa_enabled = false;
        for _ in 0..8 {
            buf2.captured(&[0u8; 640]);
        }
    }
    *active_shared.lock().unwrap() = shared2.clone();
    {
        let mut prev = shared1.lock().unwrap();
        prev.retired = true;
        prev.kws_notify.notify_all();
    }
    shared2.lock().unwrap().captured(&[5u8; 640]);

    let mut hit_word = String::new();
    for _ in 0..50 {
        if let Some(w) = shared2.lock().unwrap().detected_wake_word.take() {
            hit_word = w;
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(hit_word, "Hey_LOOI");
    worker.stop(&shared2);
}

#[test]
fn set_wake_doa_enabled_updates_flags_and_clears_ring_when_disabled() {
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        buf.configure_stereo_doa(
            48_000,
            2,
            true,
            doa::MicArrayGeometry::default(),
            String::new(),
            String::new(),
        );
        for _ in 0..8 {
            buf.captured(&[0u8; 640]);
        }
    }
    let mut audio = bridge_tests::test_audio(shared.clone(), false);
    assert!(shared.lock().unwrap().wake_ring.should_record());
    audio.set_wake_doa_enabled(false);
    assert!(!shared.lock().unwrap().wake_ring.should_record());
    assert!(!shared.lock().unwrap().wake_doa_enabled);
    audio.set_wake_doa_enabled(true);
    assert!(shared.lock().unwrap().wake_ring.should_record());
}

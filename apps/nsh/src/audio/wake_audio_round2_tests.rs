use super::aec::{AecEngine, AntiAliasedResampler};
use super::*;
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Round2MockKws {
    trigger_on_call: usize,
    calls: usize,
    start_sec: f32,
    end_sec: f32,
}

impl KwsBackend for Round2MockKws {
    fn reset(&mut self) {}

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

fn directional_stereo_2s(sample_rate: u32, delay_samples: isize) -> Vec<i16> {
    let total_frames = (sample_rate as usize) * 2;
    let active_start = (sample_rate as usize) / 2; // 0.5s
    let active_end = sample_rate as usize; // 1.0s
    let mut mono = vec![0.0f64; total_frames];
    for (i, slot) in mono[active_start..active_end].iter_mut().enumerate() {
        let t = i as f64 / f64::from(sample_rate);
        // Broadband speech-like harmonic complex so GCC-PHAT has a sharp peak.
        let env = 0.5
            - 0.5 * (std::f64::consts::TAU * i as f64 / (active_end - active_start) as f64).cos();
        let sig = 0.40 * (std::f64::consts::TAU * 350.0 * t).sin()
            + 0.30 * (std::f64::consts::TAU * 820.0 * t).sin()
            + 0.20 * (std::f64::consts::TAU * 1550.0 * t).sin()
            + 0.10 * (std::f64::consts::TAU * 2400.0 * t).sin();
        *slot = env * sig * 14_000.0;
    }
    let mut interleaved = Vec::with_capacity(total_frames * 2);
    for i in 0..total_frames {
        let ch0 = mono[i].round().clamp(-32768.0, 32767.0) as i16;
        let idx1 = i as isize - delay_samples;
        let ch1_val = if idx1 >= 0 && (idx1 as usize) < total_frames {
            mono[idx1 as usize]
        } else {
            0.0
        };
        let ch1 = ch1_val.round().clamp(-32768.0, 32767.0) as i16;
        interleaved.push(ch0);
        interleaved.push(ch1);
    }
    interleaved
}

#[test]
fn r4_kws_worker_extracts_window_using_old_origin_before_advancing_to_next_origin() {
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
        // Clear initial 2400-sample suppression window.
        for _ in 0..8 {
            buf.captured(&[0u8; 640]); // 2560 samples
        }
        buf.kws_queue.clear();
        buf.kws_epoch = buf.kws_epoch.wrapping_add(1);
        buf.wake_ring.clone()
    };

    // Push 2.0s directional stereo into wake_ring where ONLY [0.5s, 1.0s] has signal.
    // Negative delay on ch1 means sound hits ch1 (right mic) first -> positive azimuth.
    let stereo = directional_stereo_2s(48_000, -12);
    wake_ring.push_if_enabled(&stereo, 2);

    let (done_tx, done_rx) = mpsc::channel();
    let real_estimator = default_doa_estimator();
    let wrapped_estimator: DoaEstimateFn = Arc::new(move |win, geo| {
        let est = real_estimator(win, geo);
        let non_zero = win.speech_ch0.iter().filter(|&&s| s != 0).count();
        let _ = done_tx.send((win.used_word_timestamps, non_zero, est.clone()));
        est
    });

    let mut worker = KwsWorker::with_backend(
        Arc::new(Mutex::new(shared.clone())),
        Box::new(Round2MockKws {
            trigger_on_call: 50,
            calls: 0,
            start_sec: 0.5,
            end_sec: 1.0,
        }),
        wrapped_estimator,
    )
    .unwrap();

    // Feed 50 chunks * 640 samples (1280 bytes) = 32,000 16k samples (2.0s) within MAX_KWS_CHUNKS=50.
    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..50 {
            buf.captured(&[0u8; 1280]);
        }
        assert_eq!(buf.captured_samples, 34_560);
    }

    let (used_ts, non_zero, est) = done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(
        used_ts,
        "R4: hit must use word timestamps from old model origin"
    );
    assert!(
        non_zero > 20_000,
        "R4: extracted window must capture the 0.5-1.0s signal (>20,000 samples), got {non_zero}"
    );
    assert_eq!(est.status, "valid");
    assert!(
        est.azimuth_deg > 20.0 && est.azimuth_deg < 85.0,
        "R4: expected positive azimuth toward delayed ch1, got {}",
        est.azimuth_deg
    );

    // Next-epoch origin must now be advanced to captured_16k (34560).
    let next_origin = shared.lock().unwrap().kws_stream_start_16k;
    assert_eq!(next_origin, 34_560);
    worker.stop(&shared);
}

#[test]
fn r5_switch_mode_immediately_after_wake_word_visible_cannot_clear_frozen_window() {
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
            buf.captured(&[0u8; 640]);
        }
        buf.kws_queue.clear();
        buf.kws_epoch = buf.kws_epoch.wrapping_add(1);
        buf.wake_ring.clone()
    };

    // Positive delay on ch1 means sound hits ch0 (left mic) first -> negative azimuth.
    let stereo = directional_stereo_2s(48_000, 10);
    wake_ring.push_if_enabled(&stereo, 2);

    // Gate the DoA thread execution until AFTER switch_mode(RealtimeCapture) clears wake_ring!
    let (gate_tx, gate_rx) = mpsc::channel::<()>();
    let gate_rx = Arc::new(Mutex::new(gate_rx));
    let (res_tx, res_rx) = mpsc::channel();
    let real_estimator = default_doa_estimator();
    let gated_estimator: DoaEstimateFn = Arc::new(move |win, geo| {
        let _ = gate_rx.lock().unwrap().recv_timeout(Duration::from_secs(2));
        let non_zero = win.speech_ch0.iter().filter(|&&s| s != 0).count();
        let est = real_estimator(win, geo);
        let _ = res_tx.send((non_zero, est.clone()));
        est
    });

    let mut worker = KwsWorker::with_backend(
        Arc::new(Mutex::new(shared.clone())),
        Box::new(Round2MockKws {
            trigger_on_call: 50,
            calls: 0,
            start_sec: 0.5,
            end_sec: 1.0,
        }),
        gated_estimator,
    )
    .unwrap();

    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..50 {
            buf.captured(&[0u8; 1280]);
        }
    }

    // Tight-poll status() and immediately clear ring via switch_mode(RealtimeCapture) before DoA runs.
    let mut audio = bridge_tests::test_audio(shared.clone(), true);
    let mut wake_seq = 0u32;
    for _ in 0..200 {
        let st = audio.status();
        if st.wake_word == "Hey_LOOI" {
            wake_seq = st.wake_seq;
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(wake_seq > 0, "Expected wake_word to be published");

    // Immediately switch_mode(RealtimeCapture) -> clears wake_ring while DoA hasn't run yet!
    shared
        .lock()
        .unwrap()
        .switch_mode(CaptureMode::RealtimeCapture);
    gate_tx.send(()).unwrap();

    let (non_zero, est) = res_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(
        non_zero > 20_000,
        "R5: frozen window must remain intact after switch_mode clear"
    );
    assert_eq!(est.status, "valid");

    // Wait briefly for DoA thread to publish snapshot back to SharedAudio.
    let mut published = None;
    for _ in 0..50 {
        if let Some(snap) = audio.take_wake_doa(wake_seq) {
            published = Some(snap);
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let snap =
        published.expect("R5: take_wake_doa must still return valid snapshot after switch_mode");
    assert_eq!(snap.status, "valid");
    assert!(
        snap.azimuth_deg < -15.0,
        "Expected negative azimuth, got {}",
        snap.azimuth_deg
    );
    worker.stop(&shared);
}

#[test]
fn r6_doa_thread_spawn_failure_publishes_degraded_snapshot_instead_of_silently_dropping() {
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        buf.wake_doa_enabled = true;
        buf.configure_stereo_doa(
            48_000,
            2,
            true,
            doa::MicArrayGeometry {
                baseline_m: 0.09,
                orientation_sign: 1.0,
                source: "ios_stereo".into(),
            },
            String::new(),
            String::new(),
        );
        for _ in 0..8 {
            buf.captured(&[0u8; 640]);
        }
    }

    let failing_spawner: DoaSpawnFn = Arc::new(|_task| {
        Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            "EAGAIN thread limit reached",
        ))
    });

    let mut worker = KwsWorker::with_backend_and_spawner(
        Arc::new(Mutex::new(shared.clone())),
        Box::new(Round2MockKws {
            trigger_on_call: 1,
            calls: 0,
            start_sec: 0.0,
            end_sec: 0.02,
        }),
        default_doa_estimator(),
        failing_spawner,
    )
    .unwrap();

    shared.lock().unwrap().captured(&[1u8; 640]);

    let mut audio = bridge_tests::test_audio(shared.clone(), true);
    let mut wake_seq = 0u32;
    let mut initial_doa = None;
    for _ in 0..100 {
        let st = audio.status();
        if st.wake_word == "Hey_LOOI" {
            wake_seq = st.wake_seq;
            initial_doa = st.wake_doa;
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(wake_seq > 0);

    let mut snap = initial_doa;
    for _ in 0..50 {
        if snap.is_some() {
            break;
        }
        snap = audio.take_wake_doa(wake_seq);
        if snap.is_none() {
            std::thread::sleep(Duration::from_millis(2));
        }
    }
    let snap = snap.expect("R6: DoA thread spawn failure must publish degraded snapshot");
    assert_eq!(snap.status, "degraded");
    assert_eq!(snap.degrade_code, "ERR_DOA_WORKER_SPAWN");
    assert!(snap.degrade_reason.contains("EAGAIN thread limit reached"));
    assert_eq!(snap.mic_geometry_source, "ios_stereo");
    worker.stop(&shared);
}

#[test]
fn r7_shared_wake_ring_try_lock_never_blocks_callback_and_8khz_aec_bounds_never_exceed_upper_limit()
{
    let ring = Arc::new(wake_ring::SharedWakeRing::default());
    ring.configure(48_000, 2);
    ring.set_record_enabled(true);
    ring.set_suppressed(false);

    // Hold ring's internal lock via another extract or direct contention check:
    // Use a thread holding configure/extract is fast, so let's verify non-blocking try_lock semantics
    // and also verify 8 kHz -> 16 kHz upsampling + AEC carryover upper bound.
    let mut resampler = AntiAliasedResampler::new(8_000);
    let aec = AecEngine::new();
    const MAX_TAP_FRAMES: usize = 32_768;
    const MAX_RESAMPLED_16K: usize = MAX_TAP_FRAMES * 2 + 1;
    const MAX_AEC_CLEAN: usize = MAX_RESAMPLED_16K + 160;

    let mut raw = Vec::with_capacity(MAX_RESAMPLED_16K);
    let mut clean = Vec::with_capacity(MAX_AEC_CLEAN);
    let raw_cap0 = raw.capacity();
    let clean_cap0 = clean.capacity();

    // First prime AEC with 159 samples (max cross-callback partial frame).
    aec.process_capture_16k_i16(&vec![100i16; 159], &mut clean)
        .unwrap();
    assert_eq!(clean.len(), 0);

    for _ in 0..MAX_TAP_FRAMES {
        raw.extend(resampler.push(0.25).map(pcm::quantize_sample));
    }
    assert!(
        raw.len() <= MAX_RESAMPLED_16K,
        "8kHz->16kHz len {} > {}",
        raw.len(),
        MAX_RESAMPLED_16K
    );
    assert_eq!(raw.capacity(), raw_cap0, "raw must not reallocate");

    aec.process_capture_16k_i16(&raw, &mut clean).unwrap();
    assert!(
        clean.len() <= MAX_AEC_CLEAN,
        "AEC clean len {} > {}",
        clean.len(),
        MAX_AEC_CLEAN
    );
    assert_eq!(clean.capacity(), clean_cap0, "clean must not reallocate");

    // Verify push_if_enabled does NOT block even while ring Mutex is held by snapshot extraction.
    let guard = ring.lock_for_test();
    let ring_c = ring.clone();
    let (tx, rx) = mpsc::channel();
    let t = std::thread::spawn(move || {
        let t_start = Instant::now();
        ring_c.push_if_enabled(&[999i16; 2048], 2);
        let _ = tx.send(t_start.elapsed());
    });
    let elapsed_while_locked = rx
        .recv_timeout(Duration::from_millis(20))
        .expect("R7: push_if_enabled must never block when ring Mutex is held");
    assert!(elapsed_while_locked < Duration::from_millis(10));
    t.join().unwrap();
    drop(guard);

    // After lock is released, push_if_enabled succeeds normally (push 1.5s = 72,000 stereo frames for fallback window).
    ring.push_if_enabled(&vec![321i16; 72_000 * 2], 2);
    let snap = ring.extract_wake_window_and_set_origin(None, None, 16_000, 16_000);
    assert_eq!(snap.sample_rate, 48_000);
    assert!(snap.speech_ch0.iter().any(|&s| s == 321));
    assert!(!snap.speech_ch0.iter().any(|&s| s == 999));
}

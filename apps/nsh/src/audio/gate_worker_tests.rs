#![cfg(not(any(target_os = "ios", target_os = "android")))]
use super::bridge_tests::test_audio;
use super::*;
#[test]
fn gate_worker_emits_mic_level_and_isolates_streaming_asr() {
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;

    struct TestVad;
    impl gate::VadBackend for TestVad {
        fn speech_prob(&mut self, frame: &[f32]) -> Result<f32, String> {
            let rms = (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt();
            Ok(if rms > 0.05 { 0.9 } else { 0.05 })
        }
        fn reset(&mut self) {}
    }
    struct TestTurn;
    impl gate::TurnBackend for TestTurn {
        fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
            Ok(true)
        }
    }
    struct MockStream {
        samples_fed: Arc<AtomicUsize>,
        resets: Arc<AtomicUsize>,
    }
    impl asr::StreamingBackend for MockStream {
        fn accept_and_decode(
            &mut self,
            samples: &[f32],
        ) -> Result<Option<asr::StreamingPartial>, String> {
            self.samples_fed.fetch_add(samples.len(), Ordering::SeqCst);
            Ok(None)
        }
        fn reset(&mut self) {
            self.resets.fetch_add(1, Ordering::SeqCst);
        }
    }

    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    shared
        .lock()
        .unwrap()
        .switch_mode(CaptureMode::CascadedCall);
    let active_shared = Arc::new(Mutex::new(shared.clone()));
    let mut audio = test_audio(shared.clone(), true);
    audio.active_shared = active_shared.clone();

    let (fed, resets) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (fed_c, resets_c) = (fed.clone(), resets.clone());
    let cfg = CascadedSettings {
        gate: gate::GateConfig {
            pause_preset: gate::PausePreset::Fast,
            ..Default::default()
        },
        streaming_enabled: true,
        zipformer_dir: Some(PathBuf::from("/tmp/zipformer")),
    };
    let neural_gate = gate::NeuralGate::new(
        cfg.gate.clone(),
        Some(Box::new(TestVad)),
        Some(Box::new(TestTurn)),
    );
    let mut worker = GateWorker::with_runner(
        active_shared,
        cfg,
        neural_gate,
        None,
        Arc::new(move |_, _| {
            Some(asr::StreamingAsrRunner::with_backend(
                Box::new(MockStream {
                    samples_fed: fed_c.clone(),
                    resets: resets_c.clone(),
                }),
                |_| {},
            ))
        }),
        audio.sense_voice.clone(),
    )
    .unwrap();

    let silence_320 = vec![0u8; 640];
    {
        let mut buf = shared.lock().unwrap();
        buf.suppress_until_sample = 0;
        buf.captured(&silence_320);
        buf.captured(&silence_320);
    }
    for _ in 0..40 {
        if shared.lock().unwrap().cascaded_events.len() >= 2 {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let silent_evs = audio.drain_cascaded_events();
    assert_eq!(silent_evs.len(), 2);
    assert!(
        silent_evs
            .iter()
            .all(|e| e.kind == "mic_level" && e.rms == 0.0)
    );
    assert_eq!(
        fed.load(Ordering::SeqCst),
        0,
        "silence must not feed streaming"
    );

    let speech_512: Vec<u8> = 6000i16.to_le_bytes().repeat(512);
    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..4 {
            buf.captured(&speech_512);
        }
    }
    for _ in 0..40 {
        if fed.load(Ordering::SeqCst) >= 4 * 512 && resets.load(Ordering::SeqCst) >= 1 {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let speech_evs = audio.drain_cascaded_events();
    assert!(
        speech_evs
            .iter()
            .any(|e| e.kind == "mic_level" && e.rms > 0.5)
    );
    assert!(speech_evs.iter().any(|e| e.kind == "speech_start"));
    assert!(fed.load(Ordering::SeqCst) >= 4 * 512);

    let silence_512 = vec![0u8; 1024];
    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..8 {
            buf.captured(&silence_512);
        }
    }
    for _ in 0..40 {
        if resets.load(Ordering::SeqCst) >= 2 {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let end_evs = audio.drain_cascaded_events();
    assert!(end_evs.iter().any(|e| e.kind == "utterance_wav"));
    assert!(
        resets.load(Ordering::SeqCst) >= 2,
        "UtteranceWav must immediately reset streaming ASR"
    );

    audio.set_muted(true);
    for _ in 0..40 {
        let has_zero = shared
            .lock()
            .unwrap()
            .cascaded_events
            .iter()
            .any(|e| e.kind == "mic_level" && e.rms == 0.0);
        if has_zero {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let mute_evs = audio.drain_cascaded_events();
    assert_eq!(
        mute_evs
            .iter()
            .filter(|e| e.kind == "mic_level" && e.rms == 0.0)
            .count(),
        1
    );
    worker.stop(&shared);
}

#[test]
fn gate_worker_zero_copy_local_asr_dispatch_cancel_and_nonblocking_start() {
    use std::sync::{atomic::AtomicUsize, mpsc};
    use std::time::{Duration, Instant};

    struct FastVad;
    impl gate::VadBackend for FastVad {
        fn speech_prob(&mut self, frame: &[f32]) -> Result<f32, String> {
            let rms = (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt();
            Ok(if rms > 0.05 { 0.9 } else { 0.05 })
        }
        fn reset(&mut self) {}
    }
    struct DoneTurn;
    impl gate::TurnBackend for DoneTurn {
        fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
            Ok(true)
        }
    }

    let decoded_calls = Arc::new(AtomicUsize::new(0));
    let decoded_calls_c = decoded_calls.clone();
    let (gate_tx, gate_rx) = mpsc::channel::<()>();
    let gate_rx = Arc::new(Mutex::new(gate_rx));
    let gate_rx_c = gate_rx.clone();

    struct CountingAsr {
        calls: Arc<AtomicUsize>,
        block_first: Arc<Mutex<mpsc::Receiver<()>>>,
    }
    impl asr::SenseVoiceBackend for CountingAsr {
        fn decode(&mut self, sr: u32, samples: &[f32]) -> Result<String, String> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                let _ = self
                    .block_first
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(1));
            }
            Ok(format!("<|zh|>识别#{n}:{sr}:{}", samples.len()))
        }
    }

    let runner = Arc::new(asr::SenseVoiceRunner::with_loader(
        Duration::from_secs(30),
        Arc::new(move |_| {
            Ok(Box::new(CountingAsr {
                calls: decoded_calls_c.clone(),
                block_first: gate_rx_c.clone(),
            }))
        }),
    ));
    runner.set_model_dir(Some(PathBuf::from("/tmp/sv-zero-copy")));

    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    shared
        .lock()
        .unwrap()
        .switch_mode(CaptureMode::CascadedCall);
    let active_shared = Arc::new(Mutex::new(shared.clone()));
    let mut audio = test_audio(shared.clone(), true);
    audio.active_shared = active_shared.clone();
    audio.sense_voice = runner.clone();

    let cfg = CascadedSettings {
        gate: gate::GateConfig {
            pause_preset: gate::PausePreset::Fast,
            emit_wav: false,
            ..Default::default()
        },
        streaming_enabled: false,
        zipformer_dir: None,
    };

    // 1. Verify start_with_builder returns immediately even when build_gate takes 80ms.
    let t0 = Instant::now();
    let mut worker = GateWorker::start_with_builder(
        active_shared,
        cfg,
        Box::new(|gate_cfg| {
            std::thread::sleep(Duration::from_millis(80));
            (
                gate::NeuralGate::new(gate_cfg, Some(Box::new(FastVad)), Some(Box::new(DoneTurn))),
                None,
            )
        }),
        Arc::new(|_, _| None),
        runner.clone(),
    )
    .unwrap();
    assert!(
        t0.elapsed() < Duration::from_millis(30),
        "GateWorker startup must not block caller thread (took {:?})",
        t0.elapsed()
    );

    // 2. Push one spoken utterance + silence and verify zero-copy UtteranceF32 -> empty pcm + utterance_id.
    let speech_512: Vec<u8> = 6000i16.to_le_bytes().repeat(512);
    let silence_512 = vec![0u8; 1024];
    {
        let mut buf = shared.lock().unwrap();
        buf.suppress_until_sample = 0;
        for _ in 0..5 {
            buf.captured(&speech_512);
        }
        for _ in 0..8 {
            buf.captured(&silence_512);
        }
    }
    let mut local_utt_id = String::new();
    for _ in 0..60 {
        let snap = audio.poll_cascaded_tick();
        assert_eq!(snap.state, audio.status().state);
        if let Some(ev) = snap.events.iter().find(|e| e.kind == "utterance_wav") {
            assert!(
                ev.pcm.is_empty(),
                "zero-copy local ASR event must not carry WAV bytes over JSON/Base64"
            );
            assert!(
                ev.utterance_id.starts_with("local_asr_"),
                "expected local_asr_* id, got {}",
                ev.utterance_id
            );
            local_utt_id = ev.utterance_id.clone();
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !local_utt_id.is_empty(),
        "expected zero-copy utterance event"
    );

    // 3. Queue two more utterances while #0 is blocked; cancel #1 before unblocking -> #1 must never decode.
    let id_cancel = runner.submit_utterance_f32(16_000, vec![0.1; 1600]);
    let id_keep = runner.submit_utterance_f32(16_000, vec![0.2; 3200]);
    assert_ne!(local_utt_id, id_cancel);
    assert_ne!(id_cancel, id_keep);
    runner.cancel_utterance(&id_cancel);
    let _ = gate_tx.send(());

    let text0 = runner.await_utterance(&local_utt_id).unwrap();
    assert!(text0.starts_with("识别#0:16000:"), "got {text0}");
    let text2 = runner.await_utterance(&id_keep).unwrap();
    assert_eq!(text2, "识别#1:16000:3200");
    assert_eq!(
        decoded_calls.load(Ordering::SeqCst),
        2,
        "cancelled queued utterance must not consume decode time"
    );

    worker.stop(&shared);
}

#[test]
fn sensevoice_overflow_panic_cancel_all_and_gate_toggle_regressions() {
    use std::sync::mpsc;
    use std::time::Duration;

    // 1. Queue overflow notifies blocked waiter with ERR_QUEUE_OVERFLOW (never ERR_WORKER_STOPPED),
    //    and cancel_all_pending aborts pending waiters cleanly.
    let (gate_tx, gate_rx) = mpsc::channel::<()>();
    let gate_rx = Arc::new(Mutex::new(gate_rx));
    let gate_rx_c = gate_rx.clone();
    struct BlockingAsr(Arc<Mutex<mpsc::Receiver<()>>>);
    impl asr::SenseVoiceBackend for BlockingAsr {
        fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
            let _ = self.0.lock().unwrap().recv_timeout(Duration::from_secs(2));
            Ok("ok".into())
        }
    }
    let runner = Arc::new(asr::SenseVoiceRunner::with_loader(
        Duration::from_secs(30),
        Arc::new(move |_| Ok(Box::new(BlockingAsr(gate_rx_c.clone())))),
    ));
    runner.set_model_dir(Some(PathBuf::from("/tmp/sv-overflow")));

    let id0 = runner.submit_utterance_f32(16_000, vec![0.1; 320]);
    let r_wait = runner.clone();
    let id0_c = id0.clone();
    let waiter0 = std::thread::spawn(move || r_wait.await_utterance(&id0_c));

    // Fill the remaining 7 slots of MAX_PENDING_LOCAL_ASR_JOBS (8) before triggering overflow
    // so every entry has an active waiter before the 9th submission evicts id0.
    let mut waiters = Vec::new();
    for _ in 0..7 {
        let id = runner.submit_utterance_f32(16_000, vec![0.1; 320]);
        let rc = runner.clone();
        waiters.push(std::thread::spawn(move || rc.await_utterance(&id)));
    }
    std::thread::sleep(Duration::from_millis(40));
    let _extra = runner.submit_utterance_f32(16_000, vec![0.1; 320]);
    let overflow_err = waiter0.join().unwrap().unwrap_err();
    assert!(
        overflow_err.starts_with("asr.local:ERR_QUEUE_OVERFLOW:"),
        "expected ERR_QUEUE_OVERFLOW on eviction, got {overflow_err}"
    );
    runner.cancel_all_pending();
    let _ = gate_tx.send(());
    for h in waiters {
        let err = h.join().unwrap().unwrap_err();
        assert!(
            err.starts_with("asr.local:ERR_ASR_ABORTED:"),
            "expected ERR_ASR_ABORTED after cancel_all_pending, got {err}"
        );
    }

    // 2. Worker panic must wake await_utterance immediately with ERR_WORKER_STOPPED (never hang).
    struct PanicAsr;
    impl asr::SenseVoiceBackend for PanicAsr {
        fn decode(&mut self, _: u32, _: &[f32]) -> Result<String, String> {
            panic!("simulated backend panic");
        }
    }
    let panic_runner = Arc::new(asr::SenseVoiceRunner::with_loader(
        Duration::from_secs(30),
        Arc::new(|_| Ok(Box::new(PanicAsr))),
    ));
    panic_runner.set_model_dir(Some(PathBuf::from("/tmp/sv-panic")));
    let pid = panic_runner.submit_utterance_f32(16_000, vec![0.1; 320]);
    let panic_err = panic_runner.await_utterance(&pid).unwrap_err();
    assert!(
        panic_err.starts_with("asr.local:ERR_WORKER_STOPPED:"),
        "expected ERR_WORKER_STOPPED after worker panic, got {panic_err}"
    );

    // 3. Stopped GateWorker must not emit stale gate_degraded after stop().
    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    shared
        .lock()
        .unwrap()
        .switch_mode(CaptureMode::CascadedCall);
    let active_shared = Arc::new(Mutex::new(shared.clone()));
    let mut worker = GateWorker::start_with_builder(
        active_shared,
        CascadedSettings::default(),
        Box::new(|cfg| {
            std::thread::sleep(Duration::from_millis(40));
            (
                gate::NeuralGate::new(cfg, None, None),
                Some(("gate.init".into(), "stale failure".into())),
            )
        }),
        Arc::new(|_, _| None),
        runner.clone(),
    )
    .unwrap();
    worker.stop(&shared);
    worker.thread.join().unwrap();
    assert!(
        shared.lock().unwrap().cascaded_events.is_empty(),
        "stopped GateWorker must not push stale gate_degraded"
    );

    // 4. NeuralGate mid-utterance emit_wav false -> true switch must preserve full sample count.
    struct AlwaysSpeechVad {
        speech_frames: usize,
    }
    impl gate::VadBackend for AlwaysSpeechVad {
        fn speech_prob(&mut self, _: &[f32]) -> Result<f32, String> {
            if self.speech_frames > 0 {
                self.speech_frames -= 1;
                Ok(0.95)
            } else {
                Ok(0.05)
            }
        }
        fn reset(&mut self) {}
    }
    struct InstantTurn;
    impl gate::TurnBackend for InstantTurn {
        fn is_complete(&mut self, _: &[f32]) -> Result<bool, String> {
            Ok(true)
        }
    }
    let mut cfg = gate::GateConfig {
        pause_preset: gate::PausePreset::Fast,
        emit_wav: false,
        ..Default::default()
    };
    let mut ng = gate::NeuralGate::new(
        cfg.clone(),
        Some(Box::new(AlwaysSpeechVad { speech_frames: 10 })),
        Some(Box::new(InstantTurn)),
    );
    let tone_512: Vec<u8> = 5000i16.to_le_bytes().repeat(512);
    for _ in 0..7 {
        let _ = ng.process_pcm16(&tone_512, false);
    }
    cfg.emit_wav = true;
    ng.update_config(cfg);
    let mut wav_out = None;
    for _ in 0..16 {
        for ev in ng.process_pcm16(&tone_512, false) {
            if let gate::GateOutput::UtteranceWav {
                wav, duration_ms, ..
            } = ev
            {
                wav_out = Some((wav, duration_ms));
            }
        }
    }
    let (wav, duration_ms) = wav_out.expect("expected UtteranceWav after mid-speech toggle");
    let (_, parsed) = asr::parse_wav_or_pcm16(&wav, 16_000).unwrap();
    assert_eq!(
        (parsed.len() as u32) / 16,
        duration_ms,
        "WAV sample count must match full utterance duration_ms after emit_wav switch"
    );
}

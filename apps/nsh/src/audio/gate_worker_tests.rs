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
        Box::new(move |_, _| {
            Some(asr::StreamingAsrRunner::with_backend(
                Box::new(MockStream {
                    samples_fed: fed_c.clone(),
                    resets: resets_c.clone(),
                }),
                |_| {},
            ))
        }),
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

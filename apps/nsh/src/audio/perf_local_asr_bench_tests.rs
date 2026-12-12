#![cfg(not(any(target_os = "ios", target_os = "android")))]
use super::*;
use base64::Engine as _;
use std::time::Instant;

fn make_sine_f32(len: usize) -> Vec<f32> {
    (0..len)
        .map(|i| 0.4 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 16_000.0).sin())
        .collect()
}

fn make_sine_i16(len: usize) -> Vec<i16> {
    (0..len)
        .map(|i| {
            (12000.0 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 16_000.0).sin()) as i16
        })
        .collect()
}

#[test]
fn bench_local_asr_cascade_hot_paths() {
    // 1. WhisperMel::compute_into across 2s / 4s / 8s utterances
    let mel = mel::WhisperMel::new();
    let mut padded = vec![0.0f32; mel::MEL_WINDOW_SAMPLES];
    let mut spec = vec![0.0f32; mel::N_MELS * mel::N_FRAMES];
    let mut checksum = 0.0f64;

    for (label, secs, iters) in [("2s", 2usize, 100usize), ("4s", 4, 100), ("8s", 8, 50)] {
        let samples = make_sine_f32(secs * 16_000);
        // Warmup so CPU turbo clocks settle before measuring
        for _ in 0..20 {
            mel.compute_into(&samples, &mut padded, &mut spec);
        }
        let t0 = Instant::now();
        for _ in 0..iters {
            mel.compute_into(&samples, &mut padded, &mut spec);
            checksum += spec[mel::N_MELS * mel::N_FRAMES - 1] as f64;
        }
        let per_call_us = t0.elapsed().as_secs_f64() * 1e6 / iters as f64;
        println!(
            "[RUST_BENCH:whisper_mel_{label}] us_per_call={per_call_us:.2} iters={iters} checksum={checksum:.3}"
        );
    }

    // 2. encode_wav_16k & parse_wav_or_pcm16 (3s utterance = 48,000 samples / 96 KB)
    let pcm_i16 = make_sine_i16(48_000);
    let wav_iters = 200usize;
    let t0 = Instant::now();
    let mut wav = Vec::new();
    for _ in 0..wav_iters {
        wav = gate::encode_wav_16k(&pcm_i16);
    }
    let encode_us = t0.elapsed().as_secs_f64() * 1e6 / wav_iters as f64;

    let t1 = Instant::now();
    let mut parsed_len = 0usize;
    for _ in 0..wav_iters {
        let (_, f32s) = asr::parse_wav_or_pcm16(&wav, 16_000).unwrap();
        parsed_len = f32s.len();
    }
    let parse_us = t1.elapsed().as_secs_f64() * 1e6 / wav_iters as f64;
    println!(
        "[RUST_BENCH:wav_codec_3s] encode_us={encode_us:.2} parse_us={parse_us:.2} samples={parsed_len}"
    );

    // 3. Legacy Rust -> JSON/Base64 -> JS -> Base64/JSON -> Rust -> WAV -> f32 roundtrip (3s utterance)
    let rt_iters = 100usize;
    let t2 = Instant::now();
    let mut sink_len = 0usize;
    for _ in 0..rt_iters {
        let wav_bytes = gate::encode_wav_16k(&pcm_i16);
        let ev = CascadedAudioEvent::utterance_wav(wav_bytes, 3000, 0.25);
        let wire_down = serde_json::to_string(&ev).unwrap();
        let parsed_down: serde_json::Value = serde_json::from_str(&wire_down).unwrap();
        let b64_down = parsed_down["pcm"].as_str().unwrap();
        let js_bytes = base64::engine::general_purpose::STANDARD
            .decode(b64_down)
            .unwrap();
        let b64_up = base64::engine::general_purpose::STANDARD.encode(&js_bytes);
        let wire_up = serde_json::json!({ "pcmBase64": b64_up, "sampleRate": 16000 }).to_string();
        let parsed_up: serde_json::Value = serde_json::from_str(&wire_up).unwrap();
        let rust_bytes = base64::engine::general_purpose::STANDARD
            .decode(parsed_up["pcmBase64"].as_str().unwrap())
            .unwrap();
        let (_, f32s) = asr::parse_wav_or_pcm16(&rust_bytes, 16_000).unwrap();
        sink_len += f32s.len();
    }
    let legacy_rt_us = t2.elapsed().as_secs_f64() * 1e6 / rt_iters as f64;
    println!(
        "[RUST_BENCH:legacy_local_asr_bridge_3s] us_per_call={legacy_rt_us:.2} sink={sink_len}"
    );

    // 3b. Optimized Zero-Copy Local ASR Handoff (3s utterance = 48,000 f32s, no WAV/Base64)
    let pcm_f32 = make_sine_f32(48_000);
    struct ZeroCopyEcho;
    impl asr::SenseVoiceBackend for ZeroCopyEcho {
        fn decode(&mut self, _: u32, samples: &[f32]) -> Result<String, String> {
            Ok(if samples.is_empty() { "" } else { "你好" }.into())
        }
    }
    let zc_runner = asr::SenseVoiceRunner::with_loader(
        std::time::Duration::from_secs(30),
        Arc::new(|_| Ok(Box::new(ZeroCopyEcho))),
    );
    zc_runner.set_model_dir(Some(PathBuf::from("/tmp/sv-bench")));
    let _ = zc_runner.transcribe(vec![0u8; 640], 16_000).unwrap();
    let zc_iters = 100usize;
    // Measure pure handoff + wire JSON overhead (excluding mutex-queued mock decode vs full roundtrip)
    let t2b = Instant::now();
    let mut zc_bytes = 0usize;
    for i in 0..zc_iters {
        let id = format!("local_asr_{i}");
        let ev = CascadedAudioEvent::utterance_local(id.clone(), 3000, 0.25);
        let wire_down = serde_json::to_string(&ev).unwrap();
        let parsed_down: serde_json::Value = serde_json::from_str(&wire_down).unwrap();
        let wire_up = serde_json::json!({ "utteranceId": parsed_down["utteranceId"] }).to_string();
        let parsed_up: serde_json::Value = serde_json::from_str(&wire_up).unwrap();
        zc_bytes += wire_down.len() + parsed_up["utteranceId"].as_str().unwrap().len();
    }
    let zc_wire_us = t2b.elapsed().as_secs_f64() * 1e6 / zc_iters as f64;
    let t2c = Instant::now();
    for _ in 0..20usize {
        let id = zc_runner.submit_utterance_f32(16_000, pcm_f32.clone());
        let txt = zc_runner.await_utterance(&id).unwrap();
        assert_eq!(txt, "你好");
    }
    let zc_e2e_us = t2c.elapsed().as_secs_f64() * 1e6 / 20.0;
    println!(
        "[RUST_BENCH:zero_copy_local_asr_bridge_3s] wire_us={zc_wire_us:.2} e2e_dispatch_us={zc_e2e_us:.2} wire_bytes={} speedup_vs_legacy={:.1}x",
        zc_bytes / zc_iters,
        legacy_rt_us / zc_wire_us.max(0.01)
    );

    // 4. NeuralGate frame throughput over 10s of 16kHz PCM16LE (mock instant VAD)
    struct FastVad;
    impl gate::VadBackend for FastVad {
        fn speech_prob(&mut self, frame: &[f32]) -> Result<f32, String> {
            Ok(if frame[0].abs() > 0.01 { 0.9 } else { 0.05 })
        }
        fn reset(&mut self) {}
    }
    let speech_10s: Vec<u8> = make_sine_i16(160_000)
        .into_iter()
        .flat_map(|s| s.to_le_bytes())
        .collect();
    let silence_1s = vec![0u8; 32_000];
    let gate_iters = 20usize;
    let mut gate =
        gate::NeuralGate::new(gate::GateConfig::default(), Some(Box::new(FastVad)), None);
    let t3 = Instant::now();
    let mut committed = 0usize;
    for _ in 0..gate_iters {
        gate.reset();
        for chunk in speech_10s.chunks(640) {
            committed += gate.process_pcm16(chunk, false).len();
        }
        for chunk in silence_1s.chunks(640) {
            committed += gate.process_pcm16(chunk, false).len();
        }
    }
    let gate_10s_us = t3.elapsed().as_secs_f64() * 1e6 / gate_iters as f64;
    println!("[RUST_BENCH:neural_gate_10s] us_per_10s={gate_10s_us:.2} events={committed}");

    // 5. CascadedAudioEvent mic_level serialization (10,000 events)
    let mic_ev = CascadedAudioEvent::mic_level(0.42);
    let t4 = Instant::now();
    let mut mic_bytes = 0usize;
    for _ in 0..10_000 {
        mic_bytes += serde_json::to_string(&mic_ev).unwrap().len();
    }
    let mic_json_us = t4.elapsed().as_secs_f64() * 1e6;
    println!(
        "[RUST_BENCH:mic_level_json_10k] total_us={mic_json_us:.2} bytes_per_ev={}",
        mic_bytes / 10_000
    );
}

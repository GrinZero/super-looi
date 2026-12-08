use super::super::wake_ring::WakeAudioRingBuffer;
use super::*;
use std::f64::consts::PI;

fn synthesize_stereo_speech(
    rate: u32,
    duration_sec: f64,
    baseline_m: f64,
    azimuth_deg: f64,
    speech_amp: f64,
    noise_amp: f64,
    seed_init: u64,
) -> (Vec<i16>, Vec<i16>) {
    let total = (f64::from(rate) * duration_sec) as usize;
    let tdoa_sec = baseline_m * azimuth_deg.to_radians().sin() / SPEED_OF_SOUND_M_S;
    let lag_samples = tdoa_sec * f64::from(rate);
    let mut seed = seed_init;
    let mut next_noise = || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let u = ((seed >> 33) as f64) / ((u32::MAX >> 1) as f64) - 1.0;
        u * noise_amp
    };

    let sample_voice = |t: f64| -> f64 {
        if t < 0.0 || t > duration_sec {
            return 0.0;
        }
        let env = (PI * (t / 0.35)).sin().abs().max(0.15);
        let mut sum = 0.0;
        for k in 0..18 {
            let freq = 350.0 + (k as f64) * 183.7 + 45.0 * (2.0 * PI * 3.1 * t).sin();
            sum += (2.0 * PI * freq * t + (k as f64) * 0.7).sin() / 18.0;
        }
        speech_amp * env * 2.2 * sum
    };

    let mut ch0 = Vec::with_capacity(total);
    let mut ch1 = Vec::with_capacity(total);
    for i in 0..total {
        // Right-side (+azimuth) sound hits ch1 (right mic) first and ch0 (left mic) delayed by lag_samples.
        let t0 = ((i as f64) - lag_samples) / f64::from(rate);
        let t1 = (i as f64) / f64::from(rate);
        let v0 = ((sample_voice(t0) + next_noise()).clamp(-0.98, 0.98) * 32767.0).round() as i16;
        let v1 = ((sample_voice(t1) + next_noise()).clamp(-0.98, 0.98) * 32767.0).round() as i16;
        ch0.push(v0);
        ch1.push(v1);
    }
    (ch0, ch1)
}

#[test]
fn gcc_phat_estimates_minus60_zero_and_plus60_degrees() {
    let rate = 48_000u32;
    let baseline = 0.150;
    let localizer = GccPhat2MicLocalizer;
    let geo = MicArrayGeometry {
        baseline_m: baseline,
        orientation_sign: 1.0,
        source: "test_synth".into(),
    };
    for expected in [-60.0_f64, 0.0, 60.0] {
        let (speech_ch0, speech_ch1) =
            synthesize_stereo_speech(rate, 0.75, baseline, expected, 0.35, 0.004, 17);
        let snapshot = WakeWindowSnapshot {
            sample_rate: rate,
            channels: 2,
            speech_ch0,
            speech_ch1,
            noise_ch0: vec![12; 12_000],
            ambient_noise_floor_rms: None,
            used_word_timestamps: true,
            self_playback_active: false,
        };
        let est = localizer.estimate(&snapshot, &geo);
        assert_eq!(est.status, "valid", "failed at {expected}: {est:?}");
        assert!(
            (est.azimuth_deg - expected).abs() < 4.5,
            "expected {expected}, got {:.2}",
            est.azimuth_deg
        );
        assert!(est.confidence > 0.4);
    }
}

#[test]
fn landscape_180_flip_inverts_azimuth_sign() {
    let rate = 48_000u32;
    let baseline = 0.150;
    let localizer = GccPhat2MicLocalizer;
    let (speech_ch0, speech_ch1) =
        synthesize_stereo_speech(rate, 0.70, baseline, 48.0, 0.35, 0.004, 29);
    let snapshot = WakeWindowSnapshot {
        sample_rate: rate,
        channels: 2,
        speech_ch0,
        speech_ch1,
        noise_ch0: vec![10; 10_000],
        ambient_noise_floor_rms: None,
        used_word_timestamps: true,
        self_playback_active: false,
    };
    let left_est = localizer.estimate(
        &snapshot,
        &MicArrayGeometry {
            baseline_m: baseline,
            orientation_sign: 1.0,
            source: "android_mic_info".into(),
        },
    );
    let right_est = localizer.estimate(
        &snapshot,
        &MicArrayGeometry {
            baseline_m: baseline,
            orientation_sign: -1.0,
            source: "android_mic_info".into(),
        },
    );
    assert_eq!(left_est.status, "valid");
    assert_eq!(right_est.status, "valid");
    assert!((left_est.azimuth_deg + right_est.azimuth_deg).abs() < 0.1);
}

#[test]
fn rejects_pseudo_stereo_low_snr_uncorrelated_noise_and_self_playback() {
    let rate = 48_000u32;
    let localizer = GccPhat2MicLocalizer;
    let geo = MicArrayGeometry::default();

    // 1. Pseudo-stereo (L == R)
    let (mono_sig, _) = synthesize_stereo_speech(rate, 0.65, 0.150, 0.0, 0.35, 0.004, 3);
    let pseudo_snap = WakeWindowSnapshot {
        sample_rate: rate,
        channels: 2,
        speech_ch0: mono_sig.clone(),
        speech_ch1: mono_sig,
        noise_ch0: vec![10; 8_000],
        ambient_noise_floor_rms: None,
        used_word_timestamps: true,
        self_playback_active: false,
    };
    let pseudo = localizer.estimate(&pseudo_snap, &geo);
    assert_eq!(pseudo.status, "degraded");
    assert_eq!(pseudo.degrade_code, "ERR_DOA_PSEUDO_STEREO");

    // 2. Low SNR (weak speech over strong noise)
    let (weak0, weak1) = synthesize_stereo_speech(rate, 0.65, 0.150, 35.0, 0.015, 0.18, 91);
    let low_snr_snap = WakeWindowSnapshot {
        sample_rate: rate,
        channels: 2,
        speech_ch0: weak0,
        speech_ch1: weak1,
        noise_ch0: vec![2200; 12_000],
        ambient_noise_floor_rms: None,
        used_word_timestamps: true,
        self_playback_active: false,
    };
    let low_snr = localizer.estimate(&low_snr_snap, &geo);
    assert_ne!(low_snr.status, "valid");

    // 3. Uncorrelated white noise across ch0 & ch1
    let (n0, _) = synthesize_stereo_speech(rate, 0.65, 0.150, 0.0, 0.0, 0.20, 101);
    let (n1, _) = synthesize_stereo_speech(rate, 0.65, 0.150, 0.0, 0.0, 0.20, 777);
    let uncorr_snap = WakeWindowSnapshot {
        sample_rate: rate,
        channels: 2,
        speech_ch0: n0,
        speech_ch1: n1,
        noise_ch0: vec![300; 8_000],
        ambient_noise_floor_rms: None,
        used_word_timestamps: false,
        self_playback_active: false,
    };
    let uncorr = localizer.estimate(&uncorr_snap, &geo);
    assert_ne!(uncorr.status, "valid");

    // 4. Self-playback active
    let (sp0, sp1) = synthesize_stereo_speech(rate, 0.65, 0.150, 45.0, 0.35, 0.004, 55);
    let self_snap = WakeWindowSnapshot {
        sample_rate: rate,
        channels: 2,
        speech_ch0: sp0,
        speech_ch1: sp1,
        noise_ch0: vec![10; 8_000],
        ambient_noise_floor_rms: None,
        used_word_timestamps: true,
        self_playback_active: true,
    };
    let self_est = localizer.estimate(&self_snap, &geo);
    assert_eq!(self_est.status, "rejected");
    assert_eq!(self_est.degrade_code, "ERR_DOA_SELF_PLAYBACK");
}

#[test]
fn wake_ring_buffer_aligns_kws_word_window_and_envelope_fallback() {
    let rate = 48_000u32;
    let mut ring = WakeAudioRingBuffer::new(rate, 2);
    ring.set_kws_stream_start(0);

    // Push 2.5 s so ring wraps around (capacity is 2.0 s)
    // Put quiet ambient in [0..1.5s], speech at 45 deg in [1.5s..2.2s], quiet in [2.2s..2.5s]
    let (sp0, sp1) = synthesize_stereo_speech(rate, 0.70, 0.150, 45.0, 0.35, 0.004, 42);
    let total_48k = (rate as usize) * 5 / 2;
    let speech_start_idx = (rate as usize) * 3 / 2;
    let mut interleaved = Vec::with_capacity(total_48k * 2);
    for i in 0..total_48k {
        if i >= speech_start_idx && i - speech_start_idx < sp0.len() {
            let k = i - speech_start_idx;
            interleaved.push(sp0[k]);
            interleaved.push(sp1[k]);
        } else {
            interleaved.push(15);
            interleaved.push(15);
        }
    }
    ring.push_interleaved(&interleaved, 2, false);

    // KWS 16k stream duration = 2.5s -> 40000 samples. Word is at [1.50s, 2.20s].
    let snap = ring.extract_wake_window(Some(1.50), Some(2.20), 40_000);
    assert!(snap.used_word_timestamps);
    assert!(!snap.self_playback_active);
    let est = GccPhat2MicLocalizer.estimate(&snap, &MicArrayGeometry::default());
    assert_eq!(est.status, "valid", "aligned window failed: {est:?}");
    assert!((est.azimuth_deg - 45.0).abs() < 6.0);

    // Fallback path when timestamps are missing
    let fb = ring.extract_wake_window(None, None, 40_000);
    assert!(!fb.used_word_timestamps);
    let fb_est = GccPhat2MicLocalizer.estimate(&fb, &MicArrayGeometry::default());
    assert_eq!(fb_est.status, "valid", "fallback window failed: {fb_est:?}");
    assert!((fb_est.azimuth_deg - 45.0).abs() < 6.0);
}

#[test]
fn handles_transient_in_lead_noise_and_early_tabletop_reflection() {
    let rate = 48_000u32;
    let baseline = 0.1426;
    let localizer = GccPhat2MicLocalizer;
    let geo = MicArrayGeometry {
        baseline_m: baseline,
        orientation_sign: 1.0,
        source: "android_mic_info".into(),
    };
    let (mut sp0, mut sp1) = synthesize_stereo_speech(rate, 0.45, baseline, 65.0, 0.30, 0.005, 73);
    // Add an early tabletop reflection (~0.8 ms = 38 samples) at 40% amplitude with different arrival.
    let refl_delay = 38usize;
    let orig0 = sp0.clone();
    let orig1 = sp1.clone();
    for i in refl_delay..sp0.len() {
        sp0[i] = (i32::from(sp0[i]) + (i32::from(orig0[i - refl_delay]) * 2 / 5))
            .clamp(-32768, 32767) as i16;
        sp1[i] = (i32::from(sp1[i]) + (i32::from(orig1[i - refl_delay]) * 2 / 5))
            .clamp(-32768, 32767) as i16;
    }
    // Lead noise has a brief loud tap/breath burst that should not poison the 15th-percentile floor.
    let mut noise = vec![20i16; 24_000];
    for sample in &mut noise[8_000..11_000] {
        *sample = 14_000;
    }
    let snap = WakeWindowSnapshot {
        sample_rate: rate,
        channels: 2,
        speech_ch0: sp0,
        speech_ch1: sp1,
        noise_ch0: noise,
        ambient_noise_floor_rms: None,
        used_word_timestamps: true,
        self_playback_active: false,
    };
    let est = localizer.estimate(&snap, &geo);
    assert_eq!(
        est.status, "valid",
        "indoor reflection + transient noise failed: {est:?}"
    );
    assert!(
        (est.azimuth_deg - 65.0).abs() < 8.0,
        "expected ~65 deg, got {:.2}",
        est.azimuth_deg
    );
    assert!(
        est.snr_db > 10.0,
        "expected true SNR > 10 dB, got {:.1}",
        est.snr_db
    );
}

#[test]
fn recovers_speech_when_kws_timestamps_drift_onto_trailing_silence() {
    let rate = 48_000u32;
    let mut ring = WakeAudioRingBuffer::new(rate, 2);
    ring.set_kws_stream_start(0);

    // 2.0s standby: quiet [0..0.9s], directional speech at -55 deg in [0.9s..1.45s], trailing silence [1.45s..2.0s].
    let (sp0, sp1) = synthesize_stereo_speech(rate, 0.55, 0.1426, -55.0, 0.32, 0.004, 19);
    let total_48k = (rate as usize) * 2;
    let speech_start_idx = (rate as usize) * 9 / 10;
    let mut interleaved = Vec::with_capacity(total_48k * 2);
    for i in 0..total_48k {
        if i >= speech_start_idx && i - speech_start_idx < sp0.len() {
            let k = i - speech_start_idx;
            interleaved.push(sp0[k]);
            interleaved.push(sp1[k]);
        } else {
            interleaved.push(15);
            interleaved.push(15);
        }
    }
    ring.push_interleaved(&interleaved, 2, false);

    // Simulate drifted Sherpa-ONNX timestamps pointing at the silent tail [1.80s, 1.98s].
    let snap = ring.extract_wake_window(Some(1.80), Some(1.98), 32_000);
    assert!(
        !snap.used_word_timestamps,
        "drifted silent timestamp window should fall back to energy tail"
    );
    assert!(snap.ambient_noise_floor_rms.is_some());
    let est = GccPhat2MicLocalizer.estimate(
        &snap,
        &MicArrayGeometry {
            baseline_m: 0.1426,
            orientation_sign: 1.0,
            source: "android_mic_info".into(),
        },
    );
    assert_eq!(
        est.status, "valid",
        "drifted timestamp recovery failed: {est:?}"
    );
    assert!(
        (est.azimuth_deg + 55.0).abs() < 8.0,
        "expected ~-55 deg, got {:.2}",
        est.azimuth_deg
    );
}

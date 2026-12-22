use super::*;

#[test]
fn render_resampling_rejects_aliases_and_preserves_phase_across_chunks() {
    for rate in [24000, 44100, 48000] {
        let convert = |freq: f32, chunk: usize| {
            let samples = (0..rate)
                .map(|i| (std::f32::consts::TAU * i as f32 * freq / rate as f32).sin())
                .collect::<Vec<_>>();
            let mut engine = AntiAliasedResampler::new(rate);
            let mut output = Vec::new();
            for part in samples.chunks(chunk) {
                for &x in part {
                    output.extend(engine.push(x));
                }
            }
            output
        };
        let high = convert(10000., 137);
        assert_eq!(high, convert(10000., rate as usize));
        assert_eq!(high.len(), 16000);
        let power = |v: &[f32]| v[100..].iter().map(|x| x * x).sum::<f32>() / 15900.;
        assert!(power(&high) < 0.0001);
        assert!(power(&convert(3000., 29)) > 0.45);
    }
}

// Two voiced harmonics with pitch variation and a 4 Hz syllabic envelope.
fn voiced_basis(n: usize, harmonic: f64) -> (f64, f64) {
    let t = n as f64 / 16000.;
    let tau = std::f64::consts::TAU;
    let envelope = 0.35 + 0.65 * (tau * 2. * t).sin().powi(2);
    let phase = harmonic * (tau * 205. * t + 0.8 * (tau * 0.9 * t).sin());
    (envelope * phase.sin(), envelope * phase.cos())
}

// An independent 8 kHz broadband excitation with linear interpolation lets the
// speaker and microphone sample the same acoustic signal on different clocks.
fn room_excitation(seconds: usize) -> impl Fn(usize, usize) -> f32 {
    let mut rng = 42u32;
    let knots = (0..8000 * seconds + 2)
        .map(|_| {
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            (rng as i32 as f32 / i32::MAX as f32) * 12000.
        })
        .collect::<Vec<_>>();
    move |i, ratio| {
        let u = (i % ratio) as f32 / ratio as f32;
        knots[i / ratio] * (1. - u) + knots[i / ratio + 1] * u
    }
}

fn room_test(engine: &AecEngine, delay_ms: usize) {
    let signal = room_excitation(12);
    let mut single_talk_erle = 0.;
    let mut echo_energy = 0.;
    let mut residual = 0.;
    let mut output = Vec::new();
    let mut near = Vec::new();
    let mut echo_double = 0.;
    for frame in 0..1200 {
        let speaker: [i16; 240] = std::array::from_fn(|i| signal(frame * 240 + i, 3) as i16);
        let mut echo = [0.; FRAME];
        let mut local = [0.; FRAME];
        let mic: [i16; FRAME] = std::array::from_fn(|i| {
            let n = frame * FRAME + i;
            for (lag, gain) in [(0, 0.5), (43, 0.18), (102, -0.11)] {
                if let Some(idx) = n.checked_sub(delay_ms * 16 + lag) {
                    echo[i] += gain * signal(idx, 2);
                }
            }
            if frame >= 900 {
                local[i] = (4000. * voiced_basis(n, 2.).0 + 2500. * voiced_basis(n, 3.).0) as f32;
            }
            (echo[i] + local[i]) as i16
        });
        engine.push_render_24k_i16(&speaker, Some(0)).unwrap();
        let mut clean = Vec::new();
        engine.process_capture_16k_i16(&mic, &mut clean).unwrap();
        assert_eq!(clean.len(), FRAME);
        if frame == 899 {
            single_talk_erle = engine.metrics().1;
        }
        for i in 0..FRAME {
            if (700..900).contains(&frame) {
                echo_energy += (echo[i] as f64).powi(2);
                residual += (clean[i] as f64).powi(2);
            }
            if frame >= 1000 {
                output.push(clean[i] as f64);
                near.push(local[i] as f64);
                echo_double += (echo[i] as f64).powi(2);
            }
        }
    }
    let suppression = 10. * (echo_energy / residual).log10();
    assert!(suppression >= 15., "delay {delay_ms}: {suppression} dB");
    assert!(single_talk_erle > 0., "single-talk ERLE {single_talk_erle}");
    // Project onto each known voiced component while allowing filter phase rotation.
    let mut projected = 0.;
    // Estimate energy per 100 ms window: the suppressor gain varies over a syllable.
    for (window, samples) in output.chunks(1600).enumerate() {
        for harmonic in [2., 3.] {
            let (mut sin, mut cos, mut sin_energy, mut cos_energy) = (0., 0., 0., 0.);
            for (i, &v) in samples.iter().enumerate() {
                let (s, c) = voiced_basis(i + window * 1600 + 1000 * FRAME, harmonic);
                sin += v * s;
                cos += v * c;
                sin_energy += s * s;
                cos_energy += c * c;
            }
            projected += sin * sin / sin_energy + cos * cos / cos_energy;
        }
    }
    let near_energy: f64 = near.iter().map(|v| v * v).sum();
    let out_energy: f64 = output.iter().map(|v| v * v).sum();
    assert!(
        projected / near_energy > 0.25,
        "near energy ratio {}",
        projected / near_energy
    );
    let improvement =
        10. * ((projected / (out_energy - projected)) / (near_energy / echo_double)).log10();
    eprintln!(
        "delay={delay_ms} ms suppression={suppression:.1} dB ERLE={:.1} dB near={:.1}% SIR_gain={improvement:.1} dB",
        single_talk_erle,
        100. * projected / near_energy
    );
    assert!(improvement > 6., "double talk improvement {improvement} dB");
}
#[test]
fn converges_and_preserves_double_talk_at_multiple_delays() {
    for delay in [40, 60, 100, 180] {
        room_test(&AecEngine::new(), delay);
    }
}

#[test]
fn flush_discards_render_but_keeps_partial_microphone_frame() {
    let engine = AecEngine::new();
    let mut output = Vec::new();
    engine.push_render_24k_i16(&[500; 600], Some(42)).unwrap();
    let table = engine
        .0
        .lock()
        .unwrap()
        .resampler
        .as_ref()
        .unwrap()
        .filters
        .as_ptr();
    engine
        .process_capture_16k_i16(&[5; 80], &mut output)
        .unwrap();
    assert!(output.is_empty());
    engine.reset_render();
    {
        let state = engine.0.lock().unwrap();
        assert!(state.latest_delay.is_none());
        assert_eq!(state.used, 0);
        let resampler = state.resampler.as_ref().unwrap();
        assert_eq!(resampler.filters.as_ptr(), table);
        assert_eq!((resampler.phase, resampler.cursor), (0, 0));
        assert!(resampler.history.iter().all(|&s| s == 0.));
    }
    engine
        .process_capture_16k_i16(&[5; 80], &mut output)
        .unwrap();
    assert_eq!(output.len(), FRAME);
}

#[test]
fn dc_gain_and_16k_passthrough() {
    for rate in [24000, 44100, 48000] {
        let mut r = AntiAliasedResampler::new(rate);
        let mut output = Vec::new();
        for _ in 0..rate / 10 {
            output.extend(r.push(1.));
        }
        assert!(output[64..].iter().all(|x| (x - 1.).abs() < 1e-5));
    }
    let mut r = AntiAliasedResampler::new(16000);
    let samples = [-1., 0., 0.314, 1.];
    let mut output = Vec::new();
    for x in samples {
        output.extend(r.push(x));
    }
    assert_eq!(output, samples);
}

#[derive(Debug, PartialEq)]
enum Callbacks {
    StartupBurst,
    RenderUnderrun,
    PlaybackFlush,
}

fn callback_recovery(pattern: Callbacks) {
    let engine = AecEngine::new();
    let signal = room_excitation(7);
    let render = |tick: usize, delay| {
        let block: [i16; 480] = std::array::from_fn(|i| signal(tick * 480 + i, 3) as i16);
        engine.push_render_24k_i16(&block, Some(delay)).unwrap();
    };
    let prefill = if pattern == Callbacks::StartupBurst {
        4
    } else {
        0
    };
    for tick in 0..prefill {
        render(tick, ((tick + 1) * 20) as i32);
    }
    let (mut energy, mut residual) = (0., 0.);
    for tick in prefill..350 {
        if pattern == Callbacks::PlaybackFlush && tick == 240 {
            let learned = engine.metrics();
            assert!(learned.1 > 0.);
            engine.reset_render();
            assert_eq!(learned, engine.metrics());
        }
        // Two missing 20 ms references while the mic continues hearing the room.
        if !(pattern == Callbacks::RenderUnderrun && (240..242).contains(&tick)) {
            render(tick, 20);
        }
        let mic: [i16; 320] = std::array::from_fn(|i| {
            let n = tick * 320 + i;
            [(640, 0.48), (707, 0.13)]
                .into_iter()
                .map(|(lag, gain)| n.checked_sub(lag).map_or(0., |t| gain * signal(t, 2)))
                .sum::<f32>() as i16
        });
        let mut clean = Vec::new();
        engine.process_capture_16k_i16(&mic, &mut clean).unwrap();
        assert_eq!(clean.len(), mic.len());
        if tick >= 300 {
            energy += mic.iter().map(|&s| (s as f64).powi(2)).sum::<f64>();
            residual += clean.iter().map(|&s| (s as f64).powi(2)).sum::<f64>();
        }
    }
    let suppression = 10. * (energy / residual).log10();
    eprintln!("{pattern:?}: suppression={suppression:.1} dB");
    assert!(suppression >= 15., "{pattern:?}: {suppression} dB");
}

#[test]
fn startup_render_burst_does_not_delay_subsequent_references() {
    callback_recovery(Callbacks::StartupBurst);
}

#[test]
fn recovers_from_two_missing_render_callbacks() {
    callback_recovery(Callbacks::RenderUnderrun);
}

#[test]
fn playback_flush_preserves_room_filter_and_recovers() {
    callback_recovery(Callbacks::PlaybackFlush);
}

#[test]
fn none_delay_does_not_overwrite_valid_delay_and_syncs_echo_ref() {
    let echo_ref = Arc::new(EchoRefTracker::default());
    let engine = AecEngine::with_echo_ref(echo_ref.clone());
    engine.push_render_24k_i16(&[1000; 480], Some(55)).unwrap();
    assert_eq!(echo_ref.measured_delay_ms(), 55);
    assert!(echo_ref.delayed_far_rms() > 0.0);
    // Passing None must preserve the last valid delay estimate.
    engine.push_render_24k_i16(&[1000; 480], None).unwrap();
    assert_eq!(engine.0.lock().unwrap().latest_delay, Some(55));
    // set_delay_ms clamps out-of-range values into [0, 500].
    engine.set_delay_ms(999);
    assert_eq!(engine.0.lock().unwrap().latest_delay, Some(500));
    assert_eq!(echo_ref.measured_delay_ms(), 500);
    // reset_render clears latest_delay and render energy history.
    engine.reset_render();
    assert_eq!(engine.0.lock().unwrap().latest_delay, None);
    assert_eq!(echo_ref.delayed_far_rms(), 0.0);
}

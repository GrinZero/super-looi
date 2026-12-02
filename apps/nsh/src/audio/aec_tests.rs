use super::*;

#[test]
fn render_resampling_rejects_aliases_and_preserves_phase_across_chunks() {
    for rate in [24000, 44100, 48000] {
        let convert = |freq: f32, chunk: usize| {
            let samples = (0..rate)
                .map(|i| (std::f32::consts::TAU * i as f32 * freq / rate as f32).sin())
                .collect::<Vec<_>>();
            let mut engine = Resampler::new(rate);
            let mut output = Vec::new();
            for part in samples.chunks(chunk) {
                for &x in part {
                    engine.push(x, |y| output.push(y));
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
fn room_test(engine: &AecEngine, delay_ms: usize) {
    let mut rng = 42u32;
    let knots = (0..8000 * 12 + 2)
        .map(|_| {
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            (rng as i32 as f32 / i32::MAX as f32) * 12000.
        })
        .collect::<Vec<_>>();
    let signal = |i: usize, ratio: usize| {
        let u = (i % ratio) as f32 / ratio as f32;
        knots[i / ratio] * (1. - u) + knots[i / ratio + 1] * u
    };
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
        engine.push_render_24k_i16(&speaker, Some(0));
        let mut clean = Vec::new();
        engine.process_capture_16k_i16(&mic, &mut clean).unwrap();
        assert_eq!(clean.len(), FRAME);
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
    assert!(engine.metrics().1 > 0., "ERLE {:?}", engine.metrics());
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
        engine.metrics().1,
        100. * projected / near_energy
    );
    assert!(improvement > 6., "double talk improvement {improvement} dB");
}
#[test]
fn converges_preserves_double_talk_and_recovers_across_flushes() {
    let engine = AecEngine::new();
    for delay in [40, 60, 100, 180] {
        engine.reset_render();
        assert_eq!(engine.metrics(), (-1, 0.));
        room_test(&engine, delay);
    }
}

#[test]
fn flush_discards_render_but_keeps_partial_microphone_frame() {
    let engine = AecEngine::new();
    let mut output = Vec::new();
    engine.push_render_24k_i16(&[500; 600], Some(42));
    engine
        .process_capture_16k_i16(&[5; 80], &mut output)
        .unwrap();
    assert!(output.is_empty());
    engine.reset_render();
    {
        let state = engine.0.lock().unwrap();
        assert!(state.render.is_empty());
        assert_eq!(state.used, 0);
        assert!(state.resampler.is_none());
    }
    engine
        .process_capture_16k_i16(&[5; 80], &mut output)
        .unwrap();
    assert_eq!(output.len(), FRAME);
}

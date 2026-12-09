pub(super) fn ready() -> Vec<u8> {
    let mut pcm = Vec::with_capacity(2880 * 2);
    for n in 0..2880 {
        let frequency = if n < 1440 { 880.0 } else { 1320.0 };
        let phase = (n % 1440) as f64 / 1440.0;
        let envelope = (std::f64::consts::PI * phase).sin().powi(2);
        let sample = (envelope
            * 0.19
            * (2.0 * std::f64::consts::PI * frequency * n as f64 / 24000.0).sin()
            * i16::MAX as f64) as i16;
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    pcm
}
pub(super) fn wake_soft() -> Vec<u8> {
    // 95 ms gentle ascending A5 (880 Hz) -> E6 (1318.5 Hz) soft earcon for cold-cache wake ack
    const HALF: usize = 1140;
    const TOTAL: usize = HALF * 2;
    let mut pcm = Vec::with_capacity(TOTAL * 2);
    for n in 0..TOTAL {
        let frequency = if n < HALF { 880.0 } else { 1318.51 };
        let phase = (n % HALF) as f64 / HALF as f64;
        let envelope = (std::f64::consts::PI * phase).sin().powi(2);
        let sample = (envelope
            * 0.13
            * (2.0 * std::f64::consts::PI * frequency * n as f64 / 24000.0).sin()
            * i16::MAX as f64) as i16;
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    pcm
}
pub(super) fn dock(docked: bool, total_samples: usize) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(total_samples * 2);
    if docked {
        // 30 ms tactile magnetic click followed by 120 ms ascending D5 -> D6 chime
        for n in 0..720 {
            let progress = n as f64 / 720.0;
            let decay = (1.0 - progress).powi(4);
            let click = (decay
                * 0.22
                * (2.0 * std::f64::consts::PI * 220.0 * n as f64 / 24000.0).sin()
                * i16::MAX as f64) as i16;
            pcm.extend_from_slice(&click.to_le_bytes());
        }
        for i in 0..2880 {
            let frequency = if i < 1440 { 587.33 } else { 1174.66 };
            let phase = (i % 1440) as f64 / 1440.0;
            let envelope = (std::f64::consts::PI * phase).sin().powi(2);
            let fundamental = (2.0 * std::f64::consts::PI * frequency * i as f64 / 24000.0).sin();
            let overtone =
                (2.0 * std::f64::consts::PI * (frequency * 2.0) * i as f64 / 24000.0).sin();
            let sample =
                (envelope * (0.18 * fundamental + 0.05 * overtone) * i16::MAX as f64) as i16;
            pcm.extend_from_slice(&sample.to_le_bytes());
        }
    } else {
        // 110 ms gentle descending A5 -> D5 float cue
        for n in 0..2640 {
            let frequency = if n < 1320 { 880.0 } else { 587.33 };
            let phase = (n % 1320) as f64 / 1320.0;
            let envelope = (std::f64::consts::PI * phase).sin().powi(2);
            let sample = (envelope
                * 0.15
                * (2.0 * std::f64::consts::PI * frequency * n as f64 / 24000.0).sin()
                * i16::MAX as f64) as i16;
            pcm.extend_from_slice(&sample.to_le_bytes());
        }
    }
    pcm
}

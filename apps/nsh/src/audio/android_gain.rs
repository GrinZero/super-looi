fn pack_gain_command(gain_linear: f64, ramp_ms: u32, seq: u16) -> u64 {
    let clamped_gain = gain_linear.clamp(0.0, 2.0) as f32;
    let clamped_ms = ramp_ms.min(u16::MAX as u32) as u64;
    (clamped_gain.to_bits() as u64) | (clamped_ms << 32) | ((seq as u64) << 48)
}

fn unpack_gain_command(packed: u64) -> (f32, u32, u16) {
    let gain = f32::from_bits(packed as u32);
    let ramp_ms = ((packed >> 32) & 0xFFFF) as u32;
    let seq = ((packed >> 48) & 0xFFFF) as u16;
    (gain, ramp_ms, seq)
}

fn store_gain_command(slot: &AtomicU64, gain_linear: f64, ramp_ms: u32) {
    let mut current = slot.load(Ordering::Acquire);
    loop {
        let (_, _, prev_seq) = unpack_gain_command(current);
        let next = pack_gain_command(gain_linear, ramp_ms, prev_seq.wrapping_add(1));
        match slot.compare_exchange_weak(current, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

#[derive(Clone, Copy)]
struct GainRamp {
    current: f32,
    start: f32,
    target: f32,
    total_steps: u32,
    step: u32,
    seen_seq: u16,
}

impl GainRamp {
    fn new() -> Self {
        Self {
            current: 1.0,
            start: 1.0,
            target: 1.0,
            total_steps: 0,
            step: 0,
            seen_seq: 0,
        }
    }

    fn sync(&mut self, packed: u64) {
        let (target, ramp_ms, seq) = unpack_gain_command(packed);
        if seq == self.seen_seq {
            return;
        }
        self.seen_seq = seq;
        self.start = self.current;
        self.target = if target.is_finite() {
            target.clamp(0.0, 2.0)
        } else {
            1.0
        };
        self.total_steps = ((ramp_ms as u64 * pcm::PLAYBACK_RATE as u64) / 1000) as u32;
        self.step = 0;
        if self.total_steps == 0 || (self.target - self.start).abs() < 1e-6 {
            self.current = self.target;
            self.total_steps = 0;
        }
    }

    fn is_unity_steady(&self) -> bool {
        self.step >= self.total_steps && (self.current - 1.0).abs() < 1e-6
    }

    #[inline]
    fn next_gain(&mut self) -> f32 {
        if self.step < self.total_steps {
            self.step += 1;
            let t = self.step as f32 / self.total_steps as f32;
            self.current = self.start + (self.target - self.start) * t;
            if self.step >= self.total_steps {
                self.current = self.target;
            }
        }
        self.current
    }

    fn apply(&mut self, raw: &[i16], out: &mut [i16]) {
        debug_assert_eq!(raw.len(), out.len());
        if self.is_unity_steady() {
            out.copy_from_slice(raw);
            return;
        }
        for (src, dst) in raw.iter().zip(out.iter_mut()) {
            let g = self.next_gain();
            *dst = ((*src as f32) * g)
                .round()
                .clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
    }

    fn advance(&mut self, samples: usize) {
        if self.step >= self.total_steps {
            return;
        }
        let next = (self.step as u64 + samples as u64).min(self.total_steps as u64) as u32;
        self.step = next;
        if self.step >= self.total_steps {
            self.current = self.target;
        } else {
            let t = self.step as f32 / self.total_steps as f32;
            self.current = self.start + (self.target - self.start) * t;
        }
    }
}

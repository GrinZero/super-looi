//! Pure-Rust Radix-2 Cooley-Tukey FFT and direct time-domain correlation helpers.
use std::f64::consts::PI;

pub(super) const PRE_EMPHASIS_ALPHA: f64 = 0.95;

#[derive(Clone, Copy, Default)]
pub(super) struct Complex {
    pub re: f64,
    pub im: f64,
}

impl Complex {
    #[inline]
    pub fn mul(self, rhs: Self) -> Self {
        Self {
            re: self.re * rhs.re - self.im * rhs.im,
            im: self.re * rhs.im + self.im * rhs.re,
        }
    }

    #[inline]
    pub fn conj(self) -> Self {
        Self {
            re: self.re,
            im: -self.im,
        }
    }

    #[inline]
    pub fn norm_sq(self) -> f64 {
        self.re * self.re + self.im * self.im
    }
}

/// Iterative in-place Radix-2 Cooley-Tukey FFT. `buf.len()` must be a power of two.
pub(super) fn fft_in_place(buf: &mut [Complex], inverse: bool) {
    let n = buf.len();
    debug_assert!(n.is_power_of_two());
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            buf.swap(i, j);
        }
    }
    let sign = if inverse { 1.0 } else { -1.0 };
    let mut len = 2usize;
    while len <= n {
        let half = len >> 1;
        let angle = sign * 2.0 * PI / (len as f64);
        let wlen = Complex {
            re: angle.cos(),
            im: angle.sin(),
        };
        for start in (0..n).step_by(len) {
            let mut w = Complex { re: 1.0, im: 0.0 };
            for k in 0..half {
                let u = buf[start + k];
                let v = buf[start + k + half].mul(w);
                buf[start + k] = Complex {
                    re: u.re + v.re,
                    im: u.im + v.im,
                };
                buf[start + k + half] = Complex {
                    re: u.re - v.re,
                    im: u.im - v.im,
                };
                w = w.mul(wlen);
            }
        }
        len <<= 1;
    }
    if inverse {
        let inv_n = 1.0 / (n as f64);
        for item in buf.iter_mut() {
            item.re *= inv_n;
            item.im *= inv_n;
        }
    }
}

pub(super) fn to_dbfs(rms: f64) -> f64 {
    if rms <= 1e-9 {
        -120.0
    } else {
        20.0 * rms.log10()
    }
}

pub(super) fn prepare_frame(samples: &[i16], window: &[f64], out: &mut [Complex]) {
    let n = samples.len();
    let mean = samples.iter().map(|&s| f64::from(s) / 32768.0).sum::<f64>() / (n.max(1) as f64);
    let mut prev = 0.0;
    for i in 0..n {
        let x = f64::from(samples[i]) / 32768.0 - mean;
        let emph = if i == 0 {
            x
        } else {
            x - PRE_EMPHASIS_ALPHA * prev
        };
        prev = x;
        out[i] = Complex {
            re: emph * window[i],
            im: 0.0,
        };
    }
}

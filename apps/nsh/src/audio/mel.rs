//! Whisper-compatible 80-bin log-Mel spectrogram extractor over an 8-second 16 kHz window.
#![cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]

use std::f32::consts::{FRAC_1_SQRT_2, PI};

#[cfg(any(target_os = "ios", target_os = "android"))]
#[path = "ort_mobile.rs"]
pub(super) mod ort_mobile;

pub const MEL_SAMPLE_RATE: usize = 16_000;
pub const MEL_WINDOW_SECONDS: usize = 8;
pub const MEL_WINDOW_SAMPLES: usize = MEL_SAMPLE_RATE * MEL_WINDOW_SECONDS; // 128_000
pub const N_FFT: usize = 400;
pub const HOP_LENGTH: usize = 160;
pub const N_MELS: usize = 80;
pub const N_FRAMES: usize = MEL_WINDOW_SAMPLES / HOP_LENGTH; // 800
pub const N_BINS: usize = N_FFT / 2 + 1; // 201

// Radix-5 DFT constants: W_5 = exp(-i * 2*pi / 5)
const C5_1: f32 = 0.309_017;
const S5_1: f32 = -0.951_056_5;
const C5_2: f32 = -0.809_017;
const S5_2: f32 = -0.587_785_24;

// Radix-4/16 FFT constants
const COS_PI_8: f32 = 0.923_879_5;
const SIN_PI_8: f32 = 0.382_683_43;

#[derive(Clone, Copy)]
struct SparseMelBand {
    start_bin: u16,
    offset: u16,
    len: u16,
}

/// Precomputed Hann window, sparse CSR Slaney Mel filterbank, and 400-pt FFT twiddles.
pub struct WhisperMel {
    hann: [f32; N_FFT],
    mel_bands: [SparseMelBand; N_MELS],
    mel_weights: Vec<f32>,
    tw25_k1_re: [f32; 5],
    tw25_k1_im: [f32; 5],
    tw25_k2_re: [f32; 5],
    tw25_k2_im: [f32; 5],
    tw400_re: [[f32; 25]; 16],
    tw400_im: [[f32; 25]; 16],
}

impl Default for WhisperMel {
    fn default() -> Self {
        Self::new()
    }
}

impl WhisperMel {
    pub fn new() -> Self {
        let mut hann = [0.0f32; N_FFT];
        for (i, w) in hann.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (2.0 * PI * i as f32 / N_FFT as f32).cos());
        }

        let (mut tw25_k1_re, mut tw25_k1_im) = ([0.0f32; 5], [0.0f32; 5]);
        let (mut tw25_k2_re, mut tw25_k2_im) = ([0.0f32; 5], [0.0f32; 5]);
        for n0 in 0..5 {
            let a1 = -2.0 * PI * n0 as f32 / 25.0;
            tw25_k1_re[n0] = a1.cos();
            tw25_k1_im[n0] = a1.sin();
            let a2 = -2.0 * PI * (2 * n0) as f32 / 25.0;
            tw25_k2_re[n0] = a2.cos();
            tw25_k2_im[n0] = a2.sin();
        }

        let mut tw400_re = [[0.0f32; 25]; 16];
        let mut tw400_im = [[0.0f32; 25]; 16];
        for r in 0..16 {
            for k in 0..25 {
                let angle = -2.0 * PI * (r * k) as f32 / N_FFT as f32;
                tw400_re[r][k] = angle.cos();
                tw400_im[r][k] = angle.sin();
            }
        }

        let (mel_bands, mel_weights) = build_sparse_slaney_mel_filterbank();
        Self {
            hann,
            mel_bands,
            mel_weights,
            tw25_k1_re,
            tw25_k1_im,
            tw25_k2_re,
            tw25_k2_im,
            tw400_re,
            tw400_im,
        }
    }

    /// Compute `[1, 80, 800]` log-Mel features from 16 kHz mono samples (`[-1.0, 1.0]`).
    pub fn compute(&self, samples: &[f32]) -> Vec<f32> {
        let mut padded = vec![0.0f32; MEL_WINDOW_SAMPLES];
        let mut mel_spec = vec![0.0f32; N_MELS * N_FRAMES];
        self.compute_into(samples, &mut padded, &mut mel_spec);
        mel_spec
    }

    /// Compute `[1, 80, 800]` log-Mel features into caller-owned reusable buffers (`128_000` and `64_000` floats).
    pub fn compute_into(&self, samples: &[f32], padded: &mut [f32], mel_spec: &mut [f32]) {
        assert_eq!(padded.len(), MEL_WINDOW_SAMPLES);
        assert_eq!(mel_spec.len(), N_MELS * N_FRAMES);

        let offset = if samples.len() >= MEL_WINDOW_SAMPLES {
            let start = samples.len() - MEL_WINDOW_SAMPLES;
            padded.copy_from_slice(&samples[start..]);
            0
        } else {
            let off = MEL_WINDOW_SAMPLES - samples.len();
            let zero_from = if off <= N_FFT / 2 {
                0
            } else {
                off.saturating_sub(N_FFT)
            };
            padded[zero_from..off].fill(0.0);
            padded[off..].copy_from_slice(samples);
            off
        };

        let first_active = if offset <= N_FFT / 2 {
            0
        } else {
            (((offset - N_FFT / 2) / HOP_LENGTH) + 1).min(N_FRAMES)
        };

        let mut max_val = if first_active > 0 {
            -10.0f32
        } else {
            f32::NEG_INFINITY
        };

        let half = N_FFT / 2;
        let mut frame = [0.0f32; N_FFT];
        let mut power = [0.0f32; N_BINS];

        // Interior range where frame window never needs boundary reflection: t in 2..=798.
        let mut t = first_active;
        // Handle leading reflection frame(s) (t < 2) scalar.
        while t < 2 {
            self.fill_frame_scalar(padded, t, &mut frame);
            self.power_spectrum_400(&frame, &mut power);
            self.accum_mel_scalar(&power, t, mel_spec, &mut max_val);
            t += 1;
        }

        // Main 4-frame SIMD-friendly block loop over interior frames (no reflection needed).
        let mut frames4 = [[0.0f32; 4]; N_FFT];
        let mut power4 = [[0.0f32; 4]; N_BINS];
        while t + 4 < N_FRAMES {
            let c0 = t * HOP_LENGTH - half;
            let c1 = c0 + HOP_LENGTH;
            let c2 = c1 + HOP_LENGTH;
            let c3 = c2 + HOP_LENGTH;
            let (s0, s1, s2, s3) = (
                &padded[c0..c0 + N_FFT],
                &padded[c1..c1 + N_FFT],
                &padded[c2..c2 + N_FFT],
                &padded[c3..c3 + N_FFT],
            );
            for n in 0..N_FFT {
                let h = self.hann[n];
                frames4[n] = [s0[n] * h, s1[n] * h, s2[n] * h, s3[n] * h];
            }
            self.power_spectrum_400_x4(&frames4, &mut power4);
            for m in 0..N_MELS {
                let band = self.mel_bands[m];
                let start = band.start_bin as usize;
                let len = band.len as usize;
                let weights = &self.mel_weights[band.offset as usize..band.offset as usize + len];
                let bins = &power4[start..start + len];
                let mut e = [0.0f32; 4];
                for (&w, p) in weights.iter().zip(bins.iter()) {
                    e[0] += w * p[0];
                    e[1] += w * p[1];
                    e[2] += w * p[2];
                    e[3] += w * p[3];
                }
                let row = &mut mel_spec[m * N_FRAMES + t..m * N_FRAMES + t + 4];
                for lane in 0..4 {
                    let v = e[lane];
                    let log_e = if v <= 1e-10 { -10.0 } else { fast_log10(v) };
                    if log_e > max_val {
                        max_val = log_e;
                    }
                    row[lane] = log_e;
                }
            }
            t += 4;
        }

        // Remaining tail frames (including t = 799 which uses right boundary reflection).
        while t < N_FRAMES {
            self.fill_frame_scalar(padded, t, &mut frame);
            self.power_spectrum_400(&frame, &mut power);
            self.accum_mel_scalar(&power, t, mel_spec, &mut max_val);
            t += 1;
        }

        let floor = max_val - 8.0;
        let silence_norm = ((-10.0f32).max(floor) + 4.0) * 0.25;
        for m in 0..N_MELS {
            let row = &mut mel_spec[m * N_FRAMES..(m + 1) * N_FRAMES];
            if first_active > 0 {
                row[..first_active].fill(silence_norm);
            }
            for v in &mut row[first_active..] {
                *v = (v.max(floor) + 4.0) * 0.25;
            }
        }
    }

    #[inline]
    fn fill_frame_scalar(&self, padded: &[f32], t: usize, frame: &mut [f32; N_FFT]) {
        let center = t * HOP_LENGTH;
        let half = N_FFT / 2;
        if center >= half && center + half <= MEL_WINDOW_SAMPLES {
            let src = &padded[center - half..center + half];
            for ((dst, &s), &h) in frame.iter_mut().zip(src.iter()).zip(self.hann.iter()) {
                *dst = s * h;
            }
        } else {
            let center_i = center as isize;
            let half_i = half as isize;
            for n in 0..N_FFT {
                let idx = reflect_index(center_i - half_i + n as isize, MEL_WINDOW_SAMPLES);
                frame[n] = padded[idx] * self.hann[n];
            }
        }
    }

    #[inline]
    fn accum_mel_scalar(
        &self,
        power: &[f32; N_BINS],
        t: usize,
        mel_spec: &mut [f32],
        max_val: &mut f32,
    ) {
        for m in 0..N_MELS {
            let band = self.mel_bands[m];
            let start = band.start_bin as usize;
            let len = band.len as usize;
            let weights = &self.mel_weights[band.offset as usize..band.offset as usize + len];
            let bins = &power[start..start + len];
            let mut energy = 0.0f32;
            for (&w, &p) in weights.iter().zip(bins.iter()) {
                energy += w * p;
            }
            let log_e = if energy <= 1e-10 {
                -10.0
            } else {
                fast_log10(energy)
            };
            if log_e > *max_val {
                *max_val = log_e;
            }
            mel_spec[m * N_FRAMES + t] = log_e;
        }
    }

    /// 4-frame SIMD-batched 400-point real-input power spectrum (`[N_FFT][4]` -> `[N_BINS][4]`).
    fn power_spectrum_400_x4(&self, input: &[[f32; 4]; N_FFT], out_power: &mut [[f32; 4]; N_BINS]) {
        let mut stage_re = [[[0.0f32; 4]; 16]; 25];
        let mut stage_im = [[[0.0f32; 4]; 16]; 25];

        for r in 0..16 {
            let mut a0 = [[0.0f32; 4]; 5];
            let mut a1_re = [[0.0f32; 4]; 5];
            let mut a1_im = [[0.0f32; 4]; 5];
            let mut a2_re = [[0.0f32; 4]; 5];
            let mut a2_im = [[0.0f32; 4]; 5];

            for n0 in 0..5 {
                let x0 = input[16 * n0 + r];
                let x1 = input[16 * (5 + n0) + r];
                let x2 = input[16 * (10 + n0) + r];
                let x3 = input[16 * (15 + n0) + r];
                let x4 = input[16 * (20 + n0) + r];
                let t1 = v4_add(x1, x4);
                let t2 = v4_add(x2, x3);
                let d1 = v4_sub(x1, x4);
                let d2 = v4_sub(x2, x3);
                a0[n0] = v4_add(x0, v4_add(t1, t2));
                let r1 = v4_add(x0, v4_add(v4_scale(t1, C5_1), v4_scale(t2, C5_2)));
                let i1 = v4_add(v4_scale(d1, S5_1), v4_scale(d2, S5_2));
                let r2 = v4_add(x0, v4_add(v4_scale(t1, C5_2), v4_scale(t2, C5_1)));
                let i2 = v4_sub(v4_scale(d1, S5_2), v4_scale(d2, S5_1));
                if n0 == 0 {
                    a1_re[0] = r1;
                    a1_im[0] = i1;
                    a2_re[0] = r2;
                    a2_im[0] = i2;
                } else {
                    let (cr1, ci1) = v4_cmul_s(r1, i1, self.tw25_k1_re[n0], self.tw25_k1_im[n0]);
                    a1_re[n0] = cr1;
                    a1_im[n0] = ci1;
                    let (cr2, ci2) = v4_cmul_s(r2, i2, self.tw25_k2_re[n0], self.tw25_k2_im[n0]);
                    a2_re[n0] = cr2;
                    a2_im[n0] = ci2;
                }
            }

            let mut y_re = [[0.0f32; 4]; 25];
            let mut y_im = [[0.0f32; 4]; 25];
            {
                let t1 = v4_add(a0[1], a0[4]);
                let t2 = v4_add(a0[2], a0[3]);
                let d1 = v4_sub(a0[1], a0[4]);
                let d2 = v4_sub(a0[2], a0[3]);
                y_re[0] = v4_add(a0[0], v4_add(t1, t2));
                let r5 = v4_add(a0[0], v4_add(v4_scale(t1, C5_1), v4_scale(t2, C5_2)));
                let i5 = v4_add(v4_scale(d1, S5_1), v4_scale(d2, S5_2));
                y_re[5] = r5;
                y_im[5] = i5;
                y_re[20] = r5;
                y_im[20] = v4_neg(i5);
                let r10 = v4_add(a0[0], v4_add(v4_scale(t1, C5_2), v4_scale(t2, C5_1)));
                let i10 = v4_sub(v4_scale(d1, S5_2), v4_scale(d2, S5_1));
                y_re[10] = r10;
                y_im[10] = i10;
                y_re[15] = r10;
                y_im[15] = v4_neg(i10);
            }

            let (z1_re, z1_im) = dft5_complex_x4(&a1_re, &a1_im);
            for k1 in 0..5 {
                let k = 5 * k1 + 1;
                y_re[k] = z1_re[k1];
                y_im[k] = z1_im[k1];
                y_re[25 - k] = z1_re[k1];
                y_im[25 - k] = v4_neg(z1_im[k1]);
            }

            let (z2_re, z2_im) = dft5_complex_x4(&a2_re, &a2_im);
            for k1 in 0..5 {
                let k = 5 * k1 + 2;
                y_re[k] = z2_re[k1];
                y_im[k] = z2_im[k1];
                y_re[25 - k] = z2_re[k1];
                y_im[25 - k] = v4_neg(z2_im[k1]);
            }

            if r == 0 {
                for k in 0..25 {
                    stage_re[k][0] = y_re[k];
                    stage_im[k][0] = y_im[k];
                }
            } else {
                let tw_r = &self.tw400_re[r];
                let tw_i = &self.tw400_im[r];
                stage_re[0][r] = y_re[0];
                stage_im[0][r] = [0.0; 4];
                for k in 1..25 {
                    let (cr, ci) = v4_cmul_s(y_re[k], y_im[k], tw_r[k], tw_i[k]);
                    stage_re[k][r] = cr;
                    stage_im[k][r] = ci;
                }
            }
        }

        for k in 0..25 {
            fft_16_radix4_low9_x4(&mut stage_re[k], &mut stage_im[k]);
            let q_limit = if k == 0 { 9 } else { 8 };
            for q in 0..q_limit {
                let re = stage_re[k][q];
                let im = stage_im[k][q];
                out_power[25 * q + k] = [
                    re[0] * re[0] + im[0] * im[0],
                    re[1] * re[1] + im[1] * im[1],
                    re[2] * re[2] + im[2] * im[2],
                    re[3] * re[3] + im[3] * im[3],
                ];
            }
        }
    }

    /// Single-frame 400-point real-input power spectrum (used for boundary frames & unit tests).
    fn power_spectrum_400(&self, input: &[f32; N_FFT], out_power: &mut [f32; N_BINS]) {
        let mut inp4 = [[0.0f32; 4]; N_FFT];
        for n in 0..N_FFT {
            inp4[n][0] = input[n];
        }
        let mut pow4 = [[0.0f32; 4]; N_BINS];
        self.power_spectrum_400_x4(&inp4, &mut pow4);
        for k in 0..N_BINS {
            out_power[k] = pow4[k][0];
        }
    }
}

#[inline(always)]
fn v4_add(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]]
}

#[inline(always)]
fn v4_sub(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]]
}

#[inline(always)]
fn v4_neg(a: [f32; 4]) -> [f32; 4] {
    [-a[0], -a[1], -a[2], -a[3]]
}

#[inline(always)]
fn v4_scale(a: [f32; 4], s: f32) -> [f32; 4] {
    [a[0] * s, a[1] * s, a[2] * s, a[3] * s]
}

#[inline(always)]
fn v4_cmul_s(ar: [f32; 4], ai: [f32; 4], br: f32, bi: f32) -> ([f32; 4], [f32; 4]) {
    (
        [
            ar[0] * br - ai[0] * bi,
            ar[1] * br - ai[1] * bi,
            ar[2] * br - ai[2] * bi,
            ar[3] * br - ai[3] * bi,
        ],
        [
            ar[0] * bi + ai[0] * br,
            ar[1] * bi + ai[1] * br,
            ar[2] * bi + ai[2] * br,
            ar[3] * bi + ai[3] * br,
        ],
    )
}

#[inline(always)]
fn dft5_complex_x4(r: &[[f32; 4]; 5], i: &[[f32; 4]; 5]) -> ([[f32; 4]; 5], [[f32; 4]; 5]) {
    let sr1 = v4_add(r[1], r[4]);
    let sr2 = v4_add(r[2], r[3]);
    let dr1 = v4_sub(r[1], r[4]);
    let dr2 = v4_sub(r[2], r[3]);
    let si1 = v4_add(i[1], i[4]);
    let si2 = v4_add(i[2], i[3]);
    let di1 = v4_sub(i[1], i[4]);
    let di2 = v4_sub(i[2], i[3]);

    let ar1 = v4_add(r[0], v4_add(v4_scale(sr1, C5_1), v4_scale(sr2, C5_2)));
    let ai1 = v4_add(i[0], v4_add(v4_scale(si1, C5_1), v4_scale(si2, C5_2)));
    let br1 = v4_add(v4_scale(di1, S5_1), v4_scale(di2, S5_2));
    let bi1 = v4_add(v4_scale(dr1, S5_1), v4_scale(dr2, S5_2));

    let ar2 = v4_add(r[0], v4_add(v4_scale(sr1, C5_2), v4_scale(sr2, C5_1)));
    let ai2 = v4_add(i[0], v4_add(v4_scale(si1, C5_2), v4_scale(si2, C5_1)));
    let br2 = v4_sub(v4_scale(di1, S5_2), v4_scale(di2, S5_1));
    let bi2 = v4_sub(v4_scale(dr1, S5_2), v4_scale(dr2, S5_1));

    (
        [
            v4_add(r[0], v4_add(sr1, sr2)),
            v4_sub(ar1, br1),
            v4_sub(ar2, br2),
            v4_add(ar2, br2),
            v4_add(ar1, br1),
        ],
        [
            v4_add(i[0], v4_add(si1, si2)),
            v4_add(ai1, bi1),
            v4_add(ai2, bi2),
            v4_sub(ai2, bi2),
            v4_sub(ai1, bi1),
        ],
    )
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn dft4_x4(
    r0: [f32; 4],
    i0: [f32; 4],
    r1: [f32; 4],
    i1: [f32; 4],
    r2: [f32; 4],
    i2: [f32; 4],
    r3: [f32; 4],
    i3: [f32; 4],
) -> ([[f32; 4]; 4], [[f32; 4]; 4]) {
    let tr0 = v4_add(r0, r2);
    let ti0 = v4_add(i0, i2);
    let tr1 = v4_sub(r0, r2);
    let ti1 = v4_sub(i0, i2);
    let tr2 = v4_add(r1, r3);
    let ti2 = v4_add(i1, i3);
    let tr3 = v4_sub(r1, r3);
    let ti3 = v4_sub(i1, i3);
    (
        [
            v4_add(tr0, tr2),
            v4_add(tr1, ti3),
            v4_sub(tr0, tr2),
            v4_sub(tr1, ti3),
        ],
        [
            v4_add(ti0, ti2),
            v4_sub(ti1, tr3),
            v4_sub(ti0, ti2),
            v4_add(ti1, tr3),
        ],
    )
}

#[inline(always)]
fn fft_16_radix4_low9_x4(re: &mut [[f32; 4]; 16], im: &mut [[f32; 4]; 16]) {
    let (s0r, s0i) = dft4_x4(re[0], im[0], re[4], im[4], re[8], im[8], re[12], im[12]);
    let (s1r, s1i) = dft4_x4(re[1], im[1], re[5], im[5], re[9], im[9], re[13], im[13]);
    let (s2r, s2i) = dft4_x4(re[2], im[2], re[6], im[6], re[10], im[10], re[14], im[14]);
    let (s3r, s3i) = dft4_x4(re[3], im[3], re[7], im[7], re[11], im[11], re[15], im[15]);

    let (y0r, y0i) = dft4_x4(
        s0r[0], s0i[0], s1r[0], s1i[0], s2r[0], s2i[0], s3r[0], s3i[0],
    );
    re[0] = y0r[0];
    im[0] = y0i[0];
    re[4] = y0r[1];
    im[4] = y0i[1];
    re[8] = y0r[2];
    im[8] = y0i[2];

    let (t11r, t11i) = v4_cmul_s(s1r[1], s1i[1], COS_PI_8, -SIN_PI_8);
    let (t21r, t21i) = v4_cmul_s(s2r[1], s2i[1], FRAC_1_SQRT_2, -FRAC_1_SQRT_2);
    let (t31r, t31i) = v4_cmul_s(s3r[1], s3i[1], SIN_PI_8, -COS_PI_8);
    let (y1r, y1i) = dft4_x4(s0r[1], s0i[1], t11r, t11i, t21r, t21i, t31r, t31i);
    re[1] = y1r[0];
    im[1] = y1i[0];
    re[5] = y1r[1];
    im[5] = y1i[1];

    let (t12r, t12i) = v4_cmul_s(s1r[2], s1i[2], FRAC_1_SQRT_2, -FRAC_1_SQRT_2);
    let (t22r, t22i) = (s2i[2], v4_neg(s2r[2]));
    let (t32r, t32i) = v4_cmul_s(s3r[2], s3i[2], -FRAC_1_SQRT_2, -FRAC_1_SQRT_2);
    let (y2r, y2i) = dft4_x4(s0r[2], s0i[2], t12r, t12i, t22r, t22i, t32r, t32i);
    re[2] = y2r[0];
    im[2] = y2i[0];
    re[6] = y2r[1];
    im[6] = y2i[1];

    let (t13r, t13i) = v4_cmul_s(s1r[3], s1i[3], SIN_PI_8, -COS_PI_8);
    let (t23r, t23i) = v4_cmul_s(s2r[3], s2i[3], -FRAC_1_SQRT_2, -FRAC_1_SQRT_2);
    let (t33r, t33i) = v4_cmul_s(s3r[3], s3i[3], -COS_PI_8, SIN_PI_8);
    let (y3r, y3i) = dft4_x4(s0r[3], s0i[3], t13r, t13i, t23r, t23i, t33r, t33i);
    re[3] = y3r[0];
    im[3] = y3i[0];
    re[7] = y3r[1];
    im[7] = y3i[1];
}

#[inline(always)]
fn fast_log10(x: f32) -> f32 {
    const LOG10_2: f32 = std::f32::consts::LOG10_2;
    const TWO_LOG10_E: f32 = 2.0 * std::f32::consts::LOG10_E;
    const SQRT_2_BITS: u32 = 0x3fb5_04f3;
    let bits = x.to_bits();
    let exp_raw = ((bits >> 23) as i32) - 127;
    let mant_bits = (bits & 0x007f_ffff) | 0x3f80_0000;
    let adjust = (mant_bits >= SQRT_2_BITS) as i32;
    let exp = (exp_raw + adjust) as f32;
    let m = f32::from_bits(mant_bits - ((adjust as u32) << 23));
    let u = (m - 1.0) / (m + 1.0);
    let u2 = u * u;
    let poly = 1.0 + u2 * (0.333_333_34 + u2 * (0.2 + u2 * 0.142_857_15));
    exp * LOG10_2 + TWO_LOG10_E * u * poly
}

#[inline(always)]
fn reflect_index(idx: isize, len: usize) -> usize {
    let n = len as isize;
    if idx < 0 {
        (-idx) as usize
    } else if idx >= n {
        (2 * n - 2 - idx) as usize
    } else {
        idx as usize
    }
}

fn hz_to_mel_slaney(freq: f32) -> f32 {
    const F_SP: f32 = 200.0 / 3.0;
    const MIN_LOG_HZ: f32 = 1000.0;
    const MIN_LOG_MEL: f32 = MIN_LOG_HZ / F_SP;
    let logstep = (6.4f32).ln() / 27.0;
    if freq >= MIN_LOG_HZ {
        MIN_LOG_MEL + (freq / MIN_LOG_HZ).ln() / logstep
    } else {
        freq / F_SP
    }
}

fn mel_to_hz_slaney(mel: f32) -> f32 {
    const F_SP: f32 = 200.0 / 3.0;
    const MIN_LOG_HZ: f32 = 1000.0;
    const MIN_LOG_MEL: f32 = MIN_LOG_HZ / F_SP;
    let logstep = (6.4f32).ln() / 27.0;
    if mel >= MIN_LOG_MEL {
        MIN_LOG_HZ * (logstep * (mel - MIN_LOG_MEL)).exp()
    } else {
        mel * F_SP
    }
}

fn build_sparse_slaney_mel_filterbank() -> ([SparseMelBand; N_MELS], Vec<f32>) {
    let min_mel = hz_to_mel_slaney(0.0);
    let max_mel = hz_to_mel_slaney(MEL_SAMPLE_RATE as f32 / 2.0);
    let mut mel_freqs = [0.0f32; N_MELS + 2];
    for (i, f) in mel_freqs.iter_mut().enumerate() {
        let mel = min_mel + (max_mel - min_mel) * (i as f32) / ((N_MELS + 1) as f32);
        *f = mel_to_hz_slaney(mel);
    }

    let mut fft_freqs = [0.0f32; N_BINS];
    for (k, f) in fft_freqs.iter_mut().enumerate() {
        *f = (k as f32) * (MEL_SAMPLE_RATE as f32) / (N_FFT as f32);
    }

    let mut bands = [SparseMelBand {
        start_bin: 0,
        offset: 0,
        len: 0,
    }; N_MELS];
    let mut weights = Vec::with_capacity(512);

    for m in 0..N_MELS {
        let f_left = mel_freqs[m];
        let f_center = mel_freqs[m + 1];
        let f_right = mel_freqs[m + 2];
        let enorm = 2.0 / (f_right - f_left);
        let offset = weights.len() as u16;
        let mut first_nz: Option<usize> = None;
        let mut last_nz = 0usize;
        let mut row = [0.0f32; N_BINS];
        for k in 0..N_BINS {
            let f = fft_freqs[k];
            let lower = (f - f_left) / (f_center - f_left);
            let upper = (f_right - f) / (f_right - f_center);
            let w = lower.min(upper).max(0.0) * enorm;
            if w > 0.0 {
                row[k] = w;
                if first_nz.is_none() {
                    first_nz = Some(k);
                }
                last_nz = k;
            }
        }
        if let Some(start) = first_nz {
            weights.extend_from_slice(&row[start..=last_nz]);
            bands[m] = SparseMelBand {
                start_bin: start as u16,
                offset,
                len: (last_nz - start + 1) as u16,
            };
        }
    }
    (bands, weights)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whisper_mel_silence_and_sine_numerical_sanity() {
        let mel = WhisperMel::new();

        let silence = vec![0.0f32; 16_000];
        let spec_silence = mel.compute(&silence);
        assert_eq!(spec_silence.len(), N_MELS * N_FRAMES);
        assert!(spec_silence.iter().all(|&v| (v - (-1.5)).abs() < 1e-5));

        let mut sine = vec![0.0f32; 32_000];
        for (i, s) in sine.iter_mut().enumerate() {
            *s = 0.5 * (2.0 * PI * 1000.0 * i as f32 / 16_000.0).sin();
        }
        let spec_sine = mel.compute(&sine);
        assert_eq!(spec_sine.len(), N_MELS * N_FRAMES);
        assert!(
            spec_sine
                .iter()
                .all(|v| v.is_finite() && *v >= -1.5 && *v <= 1.5)
        );

        let mut best_bin = 0;
        let mut best_val = f32::NEG_INFINITY;
        for m in 0..N_MELS {
            let val = spec_sine[m * N_FRAMES + 700];
            if val > best_val {
                best_val = val;
                best_bin = m;
            }
        }
        let silent_val = spec_sine[best_bin * N_FRAMES + 100];
        assert!(
            best_val > silent_val + 0.5,
            "expected right-aligned tone peak ({best_val}) > left-padded silence ({silent_val})"
        );
        assert!(
            (18..=30).contains(&best_bin),
            "expected 1 kHz peak near mel bin 24, got {best_bin}"
        );

        let mut padded = vec![9.0f32; MEL_WINDOW_SAMPLES];
        let mut reused = vec![9.0f32; N_MELS * N_FRAMES];
        mel.compute_into(&sine, &mut padded, &mut reused);
        assert_eq!(reused, spec_sine);
        mel.compute_into(&silence, &mut padded, &mut reused);
        assert_eq!(reused, spec_silence);
    }

    #[test]
    fn fft_400_matches_naive_dft() {
        let mel = WhisperMel::new();
        let mut frame = [0.0f32; N_FFT];
        for (i, s) in frame.iter_mut().enumerate() {
            *s = ((i as f32) * 0.17).sin() + 0.4 * ((i as f32) * 0.73).cos();
        }
        let mut fast = [0.0f32; N_BINS];
        mel.power_spectrum_400(&frame, &mut fast);

        for (k, &fast_k) in fast.iter().enumerate() {
            let mut re = 0.0f64;
            let mut im = 0.0f64;
            for (n, &sample) in frame.iter().enumerate() {
                let angle = -2.0 * std::f64::consts::PI * (k * n) as f64 / N_FFT as f64;
                re += sample as f64 * angle.cos();
                im += sample as f64 * angle.sin();
            }
            let expected = (re * re + im * im) as f32;
            let diff = (fast_k - expected).abs();
            assert!(
                diff < 1e-1,
                "bin {k} mismatch: fast={fast_k}, expected={expected}, diff={diff}"
            );
        }
    }
}

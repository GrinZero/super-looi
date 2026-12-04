//! Whisper-compatible 80-bin log-Mel spectrogram extractor over an 8-second 16 kHz window.

use std::f32::consts::PI;

pub const MEL_SAMPLE_RATE: usize = 16_000;
pub const MEL_WINDOW_SECONDS: usize = 8;
pub const MEL_WINDOW_SAMPLES: usize = MEL_SAMPLE_RATE * MEL_WINDOW_SECONDS; // 128_000
pub const N_FFT: usize = 400;
pub const HOP_LENGTH: usize = 160;
pub const N_MELS: usize = 80;
pub const N_FRAMES: usize = MEL_WINDOW_SAMPLES / HOP_LENGTH; // 800
pub const N_BINS: usize = N_FFT / 2 + 1; // 201

/// Precomputed Hann window, Slaney Mel filterbank, and FFT twiddles for 80x800 Whisper Mel features.
pub struct WhisperMel {
    hann: [f32; N_FFT],
    mel_filters: Vec<f32>, // [N_MELS * N_BINS]
    twiddle_25_re: [[f32; 25]; 25],
    twiddle_25_im: [[f32; 25]; 25],
    twiddle_400_re: [[f32; 25]; 16],
    twiddle_400_im: [[f32; 25]; 16],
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

        let mut twiddle_25_re = [[0.0f32; 25]; 25];
        let mut twiddle_25_im = [[0.0f32; 25]; 25];
        for k in 0..25 {
            for n in 0..25 {
                let angle = -2.0 * PI * (k * n) as f32 / 25.0;
                twiddle_25_re[k][n] = angle.cos();
                twiddle_25_im[k][n] = angle.sin();
            }
        }

        let mut twiddle_400_re = [[0.0f32; 25]; 16];
        let mut twiddle_400_im = [[0.0f32; 25]; 16];
        for r in 0..16 {
            for k in 0..25 {
                let angle = -2.0 * PI * (r * k) as f32 / N_FFT as f32;
                twiddle_400_re[r][k] = angle.cos();
                twiddle_400_im[r][k] = angle.sin();
            }
        }

        Self {
            hann,
            mel_filters: build_slaney_mel_filterbank(),
            twiddle_25_re,
            twiddle_25_im,
            twiddle_400_re,
            twiddle_400_im,
        }
    }

    /// Compute `[1, 80, 800]` log-Mel features from 16 kHz mono samples (`[-1.0, 1.0]`).
    /// Shorter inputs are left-padded with zeros; longer inputs keep the trailing 8 seconds.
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
        if samples.len() >= MEL_WINDOW_SAMPLES {
            let start = samples.len() - MEL_WINDOW_SAMPLES;
            padded.copy_from_slice(&samples[start..]);
        } else {
            let offset = MEL_WINDOW_SAMPLES - samples.len();
            padded[..offset].fill(0.0);
            padded[offset..].copy_from_slice(samples);
        }

        let mut frame = [0.0f32; N_FFT];
        let mut power = [0.0f32; N_BINS];

        for t in 0..N_FRAMES {
            let center = (t * HOP_LENGTH) as isize;
            let half = (N_FFT / 2) as isize;
            for n in 0..N_FFT {
                let idx = reflect_index(center - half + n as isize, MEL_WINDOW_SAMPLES);
                frame[n] = padded[idx] * self.hann[n];
            }
            self.power_spectrum_400(&frame, &mut power);

            for m in 0..N_MELS {
                let row = &self.mel_filters[m * N_BINS..(m + 1) * N_BINS];
                let mut energy = 0.0f32;
                for k in 0..N_BINS {
                    energy += row[k] * power[k];
                }
                mel_spec[m * N_FRAMES + t] = energy.max(1e-10).log10();
            }
        }

        let mut max_val = f32::NEG_INFINITY;
        for &v in mel_spec.iter() {
            if v > max_val {
                max_val = v;
            }
        }
        let floor = max_val - 8.0;
        for v in mel_spec.iter_mut() {
            *v = (v.max(floor) + 4.0) / 4.0;
        }
    }

    /// 400-point real-input power spectrum via 16x25 Cooley-Tukey decomposition.
    fn power_spectrum_400(&self, input: &[f32; N_FFT], out_power: &mut [f32; N_BINS]) {
        // Step 1: 16 DFTs of length 25 (x[16 * n + r])
        let mut stage_re = [[0.0f32; 25]; 16];
        let mut stage_im = [[0.0f32; 25]; 16];

        for r in 0..16 {
            for k in 0..25 {
                let mut sum_re = 0.0f32;
                let mut sum_im = 0.0f32;
                for n in 0..25 {
                    let sample = input[16 * n + r];
                    sum_re += sample * self.twiddle_25_re[k][n];
                    sum_im += sample * self.twiddle_25_im[k][n];
                }
                // Multiply by twiddle W_400^(r * k)
                let tw_re = self.twiddle_400_re[r][k];
                let tw_im = self.twiddle_400_im[r][k];
                stage_re[r][k] = sum_re * tw_re - sum_im * tw_im;
                stage_im[r][k] = sum_re * tw_im + sum_im * tw_re;
            }
        }

        // Step 2: 25 radix-2 FFTs of length 16 across r = 0..16; output bin = 25 * q + k
        let mut buf_re = [0.0f32; 16];
        let mut buf_im = [0.0f32; 16];
        for k in 0..25 {
            for r in 0..16 {
                buf_re[r] = stage_re[r][k];
                buf_im[r] = stage_im[r][k];
            }
            fft_16(&mut buf_re, &mut buf_im);
            for q in 0..16 {
                let bin = 25 * q + k;
                if bin < N_BINS {
                    out_power[bin] = buf_re[q] * buf_re[q] + buf_im[q] * buf_im[q];
                }
            }
        }
    }
}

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

#[inline]
fn fft_16(re: &mut [f32; 16], im: &mut [f32; 16]) {
    // Bit-reversal permutation for 16 elements
    const REV: [usize; 16] = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
    let mut r_tmp = [0.0f32; 16];
    let mut i_tmp = [0.0f32; 16];
    for i in 0..16 {
        r_tmp[i] = re[REV[i]];
        i_tmp[i] = im[REV[i]];
    }
    *re = r_tmp;
    *im = i_tmp;

    let mut size = 2;
    while size <= 16 {
        let half = size / 2;
        let step = -2.0 * PI / size as f32;
        for start in (0..16).step_by(size) {
            for j in 0..half {
                let angle = step * j as f32;
                let w_re = angle.cos();
                let w_im = angle.sin();
                let u_re = re[start + j];
                let u_im = im[start + j];
                let t_re = w_re * re[start + j + half] - w_im * im[start + j + half];
                let t_im = w_re * im[start + j + half] + w_im * re[start + j + half];
                re[start + j] = u_re + t_re;
                im[start + j] = u_im + t_im;
                re[start + j + half] = u_re - t_re;
                im[start + j + half] = u_im - t_im;
            }
        }
        size *= 2;
    }
}

/// Slaney Mel scale used by WhisperFeatureExtractor / librosa (`htk=False, norm="slaney"`).
fn hz_to_mel_slaney(freq: f32) -> f32 {
    const F_SP: f32 = 200.0 / 3.0;
    const MIN_LOG_HZ: f32 = 1000.0;
    const MIN_LOG_MEL: f32 = MIN_LOG_HZ / F_SP; // 15.0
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

fn build_slaney_mel_filterbank() -> Vec<f32> {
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

    let mut weights = vec![0.0f32; N_MELS * N_BINS];
    for m in 0..N_MELS {
        let f_left = mel_freqs[m];
        let f_center = mel_freqs[m + 1];
        let f_right = mel_freqs[m + 2];
        let enorm = 2.0 / (f_right - f_left);
        for k in 0..N_BINS {
            let f = fft_freqs[k];
            let lower = (f - f_left) / (f_center - f_left);
            let upper = (f_right - f) / (f_right - f_center);
            let w = lower.min(upper).max(0.0) * enorm;
            weights[m * N_BINS + k] = w;
        }
    }
    weights
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(super) mod ort_mobile {
    use std::{
        ffi::{CStr, c_char, c_void},
        ptr,
        sync::OnceLock,
    };

    const ORT_API_VERSION: u32 = 28;
    #[repr(C)]
    struct OrtApiBase {
        get_api: unsafe extern "C" fn(u32) -> *const *const c_void,
        _v: unsafe extern "C" fn() -> *const c_char,
    }
    unsafe extern "C" {
        fn OrtGetApiBase() -> *const OrtApiBase;
    }
    pub(crate) struct OrtCtx {
        pub api: *const *const c_void,
        pub env: *mut c_void,
        pub mem: *mut c_void,
    }
    unsafe impl Send for OrtCtx {}
    unsafe impl Sync for OrtCtx {}
    static ORT: OnceLock<Result<OrtCtx, String>> = OnceLock::new();

    #[inline]
    pub(crate) unsafe fn api_fn<F>(api: *const *const c_void, idx: usize) -> F {
        unsafe { std::mem::transmute_copy(&*api.add(idx)) }
    }
    pub(crate) unsafe fn check(api: *const *const c_void, st: *mut c_void) -> Result<(), String> {
        if st.is_null() {
            return Ok(());
        }
        unsafe {
            let msg_fn: unsafe extern "C" fn(*const c_void) -> *const c_char = api_fn(api, 2);
            let rel_fn: unsafe extern "C" fn(*mut c_void) = api_fn(api, 93);
            let msg = CStr::from_ptr(msg_fn(st)).to_string_lossy().into_owned();
            rel_fn(st);
            Err(msg)
        }
    }
    pub(crate) fn ort() -> Result<&'static OrtCtx, String> {
        ORT.get_or_init(|| unsafe {
            let base = OrtGetApiBase();
            if base.is_null() {
                return Err("OrtGetApiBase returned null".into());
            }
            let api = ((*base).get_api)(ORT_API_VERSION);
            if api.is_null() {
                return Err("OrtApi v28 unavailable".into());
            }
            let create_env: unsafe extern "C" fn(
                i32,
                *const c_char,
                *mut *mut c_void,
            ) -> *mut c_void = api_fn(api, 3);
            let mut env = ptr::null_mut();
            check(api, create_env(2, c"super-looi-gate".as_ptr(), &mut env))?;
            let create_mem: unsafe extern "C" fn(i32, i32, *mut *mut c_void) -> *mut c_void =
                api_fn(api, 69);
            let mut mem = ptr::null_mut();
            if let Err(e) = check(api, create_mem(1, 0, &mut mem)) {
                let rel_env: unsafe extern "C" fn(*mut c_void) = api_fn(api, 92);
                rel_env(env);
                return Err(e);
            }
            Ok(OrtCtx { api, env, mem })
        })
        .as_ref()
        .map_err(Clone::clone)
    }
    pub(crate) fn session_from_bytes(bytes: &[u8]) -> Result<*mut c_void, String> {
        let ctx = ort()?;
        unsafe {
            let create_o: unsafe extern "C" fn(*mut *mut c_void) -> *mut c_void =
                api_fn(ctx.api, 10);
            let rel_o: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 100);
            let mut opts = ptr::null_mut();
            check(ctx.api, create_o(&mut opts))?;
            let set_opt: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void =
                api_fn(ctx.api, 23);
            let set_intra: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void =
                api_fn(ctx.api, 24);
            let set_inter: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void =
                api_fn(ctx.api, 25);
            let _ = check(ctx.api, set_opt(opts, 99));
            let _ = check(ctx.api, set_intra(opts, 1));
            let _ = check(ctx.api, set_inter(opts, 1));
            let create_s: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                usize,
                *const c_void,
                *mut *mut c_void,
            ) -> *mut c_void = api_fn(ctx.api, 8);
            let mut sess = ptr::null_mut();
            let res = check(
                ctx.api,
                create_s(ctx.env, bytes.as_ptr().cast(), bytes.len(), opts, &mut sess),
            );
            rel_o(opts);
            res?;
            Ok(sess)
        }
    }
    pub(crate) unsafe fn tensor<T>(
        ctx: &OrtCtx,
        data: &mut [T],
        shape: &[i64],
        ty: i32,
    ) -> Result<*mut c_void, String> {
        unsafe {
            let create_t: unsafe extern "C" fn(
                *const c_void,
                *mut c_void,
                usize,
                *const i64,
                usize,
                i32,
                *mut *mut c_void,
            ) -> *mut c_void = api_fn(ctx.api, 49);
            let mut val = ptr::null_mut();
            check(
                ctx.api,
                create_t(
                    ctx.mem,
                    data.as_mut_ptr().cast(),
                    std::mem::size_of_val(data),
                    shape.as_ptr(),
                    shape.len(),
                    ty,
                    &mut val,
                ),
            )?;
            Ok(val)
        }
    }
    pub(crate) unsafe fn release_value(ctx: &OrtCtx, val: *mut c_void) {
        if !val.is_null() {
            unsafe {
                let rel: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 96);
                rel(val);
            }
        }
    }
    pub(crate) unsafe fn release_session(ctx: &OrtCtx, sess: *mut c_void) {
        if !sess.is_null() {
            unsafe {
                let rel: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 95);
                rel(sess);
            }
        }
    }
    pub(crate) unsafe fn run_session(
        ctx: &OrtCtx,
        session: *mut c_void,
        in_names: &[*const c_char],
        ins: &[*mut c_void],
        out_names: &[*const c_char],
        outs: &mut [*mut c_void],
    ) -> Result<(), String> {
        unsafe {
            let run: unsafe extern "C" fn(
                *mut c_void,
                *const c_void,
                *const *const c_char,
                *const *mut c_void,
                usize,
                *const *const c_char,
                usize,
                *mut *mut c_void,
            ) -> *mut c_void = api_fn(ctx.api, 9);
            check(
                ctx.api,
                run(
                    session,
                    ptr::null(),
                    in_names.as_ptr(),
                    ins.as_ptr(),
                    ins.len(),
                    out_names.as_ptr(),
                    outs.len(),
                    outs.as_mut_ptr(),
                ),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whisper_mel_silence_and_sine_numerical_sanity() {
        let mel = WhisperMel::new();

        // 1. Pure silence: 80 x 800, every bin equals (-10.0 + 4.0) / 4.0 = -1.5
        let silence = vec![0.0f32; 16_000];
        let spec_silence = mel.compute(&silence);
        assert_eq!(spec_silence.len(), N_MELS * N_FRAMES);
        assert!(spec_silence.iter().all(|&v| (v - (-1.5)).abs() < 1e-5));

        // 2. 1 kHz sine wave over last 2 seconds: left-padded first 6s (600 frames) must stay quiet,
        //    trailing 2s (frames 600..800) must peak around the 1 kHz Mel bin (~bin 20..25) and stay finite.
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

        // Find peak Mel bin at frame 700 (inside the 1 kHz tone)
        let mut best_bin = 0;
        let mut best_val = f32::NEG_INFINITY;
        for m in 0..N_MELS {
            let val = spec_sine[m * N_FRAMES + 700];
            if val > best_val {
                best_val = val;
                best_bin = m;
            }
        }
        // Frame 100 is inside the left-padded silence region and must be quieter than active tone.
        let silent_val = spec_sine[best_bin * N_FRAMES + 100];
        assert!(
            best_val > silent_val + 0.5,
            "expected right-aligned tone peak ({best_val}) > left-padded silence ({silent_val})"
        );
        // 1 kHz on Slaney Mel (0..8 kHz -> 80 bins) sits near mel 15 / ~47 -> bin ~24.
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

        for k in 0..N_BINS {
            let mut re = 0.0f64;
            let mut im = 0.0f64;
            for n in 0..N_FFT {
                let angle = -2.0 * std::f64::consts::PI * (k * n) as f64 / N_FFT as f64;
                re += frame[n] as f64 * angle.cos();
                im += frame[n] as f64 * angle.sin();
            }
            let expected = (re * re + im * im) as f32;
            let diff = (fast[k] - expected).abs();
            assert!(
                diff < 1e-1,
                "bin {k} mismatch: fast={}, expected={expected}, diff={diff}",
                fast[k]
            );
        }
    }
}

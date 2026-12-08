//! Pluggable SoundSourceLocalizer trait and wideband 2-mic GCC-PHAT DoA estimator.
use super::fft::{Complex, fft_in_place, prepare_frame, to_dbfs};
use super::wake_ring::WakeWindowSnapshot;
use std::f64::consts::PI;

const SPEED_OF_SOUND_M_S: f64 = 343.0;
pub(super) const DEFAULT_LANDSCAPE_BASELINE_M: f64 = 0.150;
const PHAT_BETA: f64 = 0.65;
const BAND_LOW_HZ: f64 = 300.0;
const BAND_HIGH_HZ: f64 = 3000.0;
const MIN_PSEUDO_CHECK_SEC: f64 = 0.20;
const MIN_ACTIVE_FRAMES: usize = 5;
const MIN_SNR_DB: f64 = 5.0;
const MIN_PSR: f64 = 3.2;
const MIN_PEAK_TO_SIDELOBE: f64 = 1.25;
const MIN_INLIER_RATIO: f64 = 0.35;
const MAX_HALF_PLANE_DEG: f64 = 85.0;

/// Physical microphone pair geometry and landscape rotation sign.
#[derive(Clone, Debug)]
pub struct MicArrayGeometry {
    pub baseline_m: f64,
    /// +1.0 for landscape-left, -1.0 for landscape-right.
    pub orientation_sign: f64,
    pub source: String,
}

impl Default for MicArrayGeometry {
    fn default() -> Self {
        Self {
            baseline_m: DEFAULT_LANDSCAPE_BASELINE_M,
            orientation_sign: 1.0,
            source: "default_landscape".into(),
        }
    }
}

impl MicArrayGeometry {
    pub fn sanitized(&self) -> Self {
        Self {
            baseline_m: if self.baseline_m.is_finite() && self.baseline_m >= 0.03 {
                self.baseline_m
            } else {
                DEFAULT_LANDSCAPE_BASELINE_M
            },
            orientation_sign: if self.orientation_sign < 0.0 {
                -1.0
            } else {
                1.0
            },
            source: if self.source.trim().is_empty() {
                "default_landscape".into()
            } else {
                self.source.clone()
            },
        }
    }
}

/// Result of a single wake-window DoA estimation.
#[derive(Clone, Debug)]
pub struct DoaEstimate {
    /// "valid" | "rejected" | "degraded" | "unavailable"
    pub status: String,
    pub azimuth_deg: f64,
    pub confidence: f64,
    pub snr_db: f64,
    pub psr: f64,
    pub peak_to_sidelobe: f64,
    pub inlier_ratio: f64,
    pub active_frames: usize,
    pub mic_geometry_source: String,
    pub degrade_code: String,
    pub degrade_reason: String,
}

impl DoaEstimate {
    fn failure(status: &str, code: &str, reason: impl Into<String>, source: &str) -> Self {
        Self {
            status: status.into(),
            azimuth_deg: 0.0,
            confidence: 0.0,
            snr_db: 0.0,
            psr: 0.0,
            peak_to_sidelobe: 0.0,
            inlier_ratio: 0.0,
            active_frames: 0,
            mic_geometry_source: source.into(),
            degrade_code: code.into(),
            degrade_reason: reason.into(),
        }
    }
}

/// Pluggable acoustic source localization contract (V1: 2-mic GCC-PHAT; V2: multi-mic SRP-PHAT).
pub trait SoundSourceLocalizer: Send + Sync {
    fn estimate(&self, snapshot: &WakeWindowSnapshot, geometry: &MicArrayGeometry) -> DoaEstimate;
}

/// Wideband PHAT-beta=0.80 2-mic GCC-PHAT localizer with 5D confidence gating and pseudo-stereo detection.
#[derive(Default)]
pub struct GccPhat2MicLocalizer;

impl SoundSourceLocalizer for GccPhat2MicLocalizer {
    fn estimate(&self, snapshot: &WakeWindowSnapshot, geometry: &MicArrayGeometry) -> DoaEstimate {
        let geo = geometry.sanitized();
        if snapshot.self_playback_active {
            return DoaEstimate::failure(
                "rejected",
                "ERR_DOA_SELF_PLAYBACK",
                "Playback output active during wake window",
                &geo.source,
            );
        }
        if snapshot.channels < 2 {
            return DoaEstimate::failure(
                "degraded",
                "ERR_DOA_MONO_ONLY",
                "Capture stream has fewer than 2 channels",
                &geo.source,
            );
        }
        let s0 = &snapshot.speech_ch0;
        let s1 = &snapshot.speech_ch1;
        let n = s0.len().min(s1.len());
        if n == 0 {
            return DoaEstimate::failure(
                "unavailable",
                "ERR_DOA_NO_SAMPLES",
                "Wake window has no captured frames",
                &geo.source,
            );
        }

        let rate = snapshot.sample_rate.max(8_000);
        let fft_len = if rate >= 32_000 { 1024 } else { 512 };
        let hop_len = fft_len / 2;
        if n < fft_len {
            return DoaEstimate::failure(
                "rejected",
                "ERR_DOA_LOW_ACTIVE_FRAMES",
                "Wake window shorter than one FFT frame",
                &geo.source,
            );
        }

        let mut sum0_sq = 0.0;
        let mut sum1_sq = 0.0;
        let mut dot0 = 0.0;
        let mut equal_count = 0usize;
        let mut max_abs_diff = 0i32;
        for i in 0..n {
            let a = f64::from(s0[i]) / 32768.0;
            let b = f64::from(s1[i]) / 32768.0;
            sum0_sq += a * a;
            sum1_sq += b * b;
            dot0 += a * b;
            if s0[i] == s1[i] {
                equal_count += 1;
            }
            let diff = (i32::from(s0[i]) - i32::from(s1[i])).abs();
            if diff > max_abs_diff {
                max_abs_diff = diff;
            }
        }
        let rms_ch0 = (sum0_sq / (n as f64)).sqrt();
        let denom0 = (sum0_sq * sum1_sq).sqrt();
        let norm_xcorr_0 = if denom0 > 1e-12 { dot0 / denom0 } else { 0.0 };
        let exact_equal_ratio = (equal_count as f64) / (n as f64);

        let min_pseudo_frames = (f64::from(rate) * MIN_PSEUDO_CHECK_SEC) as usize;
        let pseudo_stereo = n >= min_pseudo_frames
            && (exact_equal_ratio > 0.98
                || (rms_ch0 > 1e-4 && norm_xcorr_0 > 0.999 && max_abs_diff <= 2));
        if pseudo_stereo {
            return DoaEstimate::failure(
                "degraded",
                "ERR_DOA_PSEUDO_STEREO",
                format!(
                    "Channels duplicated (exactEqual={exact_equal_ratio:.3}, xcorr0={norm_xcorr_0:.5}, maxDiff={max_abs_diff})"
                ),
                &geo.source,
            );
        }

        let tau_max_sec = geo.baseline_m / SPEED_OF_SOUND_M_S;
        let max_lag = ((tau_max_sec * 1.15 * f64::from(rate)).ceil() as isize)
            .max(4)
            .min((fft_len as isize) / 4) as usize;

        let hann: Vec<f64> = (0..fft_len)
            .map(|i| 0.5 * (1.0 - (2.0 * PI * (i as f64) / ((fft_len - 1) as f64)).cos()))
            .collect();

        let p15_rms = percentile15_frame_rms(&s0[..n], fft_len, hop_len);
        let lead_noise_rms = if snapshot.noise_ch0.len() >= fft_len {
            Some(percentile15_frame_rms(
                &snapshot.noise_ch0,
                fft_len,
                hop_len,
            ))
        } else if snapshot.noise_ch0.len() >= fft_len / 2 {
            let sum_sq: f64 = snapshot
                .noise_ch0
                .iter()
                .map(|&v| {
                    let x = f64::from(v) / 32768.0;
                    x * x
                })
                .sum();
            Some((sum_sq / (snapshot.noise_ch0.len() as f64)).sqrt())
        } else {
            None
        };
        let mut noise_rms = lead_noise_rms
            .filter(|&r| r > 1e-6 && r <= p15_rms * 2.0)
            .unwrap_or(p15_rms);
        if let Some(amb) = snapshot.ambient_noise_floor_rms
            && amb.is_finite()
            && amb > 1e-6
        {
            noise_rms = noise_rms.min(amb);
        }
        let noise_rms = noise_rms.max(1e-5);
        let active_thresh_db = to_dbfs(noise_rms) + 3.0;

        let low_bin = ((BAND_LOW_HZ * (fft_len as f64)) / f64::from(rate)).floor() as usize;
        let high_bin = (((BAND_HIGH_HZ * (fft_len as f64)) / f64::from(rate)).ceil() as usize)
            .min(fft_len / 2);

        // Use ±fft_len/4 (±5.3 ms at 48 kHz) so early tabletop reflections near ±1 ms
        // do not inflate the background variance and depress PSR on real indoor speech.
        let bg_lag = (fft_len / 4).max(max_lag).min(fft_len / 2 - 1);
        let corr_len = bg_lag * 2 + 1;
        let mut agg = vec![0.0; corr_len];
        let mut frame_peaks = Vec::new();
        let mut active_energy_sum = 0.0;
        let mut buf0 = vec![Complex::default(); fft_len];
        let mut buf1 = vec![Complex::default(); fft_len];
        let mut spec = vec![Complex::default(); fft_len];

        let mut pos = 0usize;
        while pos + fft_len <= n {
            let mut e0 = 0.0;
            for &v in &s0[pos..pos + fft_len] {
                let x = f64::from(v) / 32768.0;
                e0 += x * x;
            }
            let frame_rms = (e0 / (fft_len as f64)).sqrt();
            if to_dbfs(frame_rms) >= active_thresh_db && frame_rms > 2e-4 {
                prepare_frame(&s0[pos..pos + fft_len], &hann, &mut buf0);
                prepare_frame(&s1[pos..pos + fft_len], &hann, &mut buf1);
                fft_in_place(&mut buf0, false);
                fft_in_place(&mut buf1, false);
                spec.fill(Complex::default());
                for k in low_bin..=high_bin {
                    let g = buf0[k].mul(buf1[k].conj());
                    let denom = g.norm_sq().sqrt().powf(PHAT_BETA) + 1e-12;
                    let weighted = Complex {
                        re: g.re / denom,
                        im: g.im / denom,
                    };
                    spec[k] = weighted;
                    if k > 0 && k < fft_len / 2 {
                        spec[fft_len - k] = weighted.conj();
                    }
                }
                fft_in_place(&mut spec, true);
                let mut best_lag = 0isize;
                let mut best_val = f64::NEG_INFINITY;
                for lag in -(bg_lag as isize)..=(bg_lag as isize) {
                    let fft_idx = ((lag + (fft_len as isize)) as usize) % fft_len;
                    let val = spec[fft_idx].re;
                    let out_idx = (lag + (bg_lag as isize)) as usize;
                    agg[out_idx] += val * frame_rms;
                    if lag.unsigned_abs() <= max_lag && val > best_val {
                        best_val = val;
                        best_lag = lag;
                    }
                }
                frame_peaks.push(best_lag as f64);
                active_energy_sum += e0 / (fft_len as f64);
            }
            pos += hop_len;
        }

        let active_frames = frame_peaks.len();
        if active_frames == 0 {
            let mut est = DoaEstimate::failure(
                "rejected",
                "ERR_DOA_LOW_ACTIVE_FRAMES",
                "No active speech frames above noise floor",
                &geo.source,
            );
            est.snr_db = (to_dbfs(rms_ch0) - to_dbfs(noise_rms)).max(-60.0);
            return est;
        }

        let active_rms = (active_energy_sum / (active_frames as f64)).sqrt();
        let snr_db = 20.0 * (active_rms / noise_rms).max(1e-6).log10();

        let phys_start = bg_lag - max_lag;
        let phys_end = bg_lag + max_lag;
        let (peak_idx, peak_val) = agg[phys_start..=phys_end]
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(i, &v)| (phys_start + i, v))
            .unwrap_or((bg_lag, 0.0));
        let bg_vals: Vec<f64> = agg
            .iter()
            .enumerate()
            .filter(|(i, _)| i.abs_diff(peak_idx) > 3)
            .map(|(_, &v)| v)
            .collect();
        let mean = if bg_vals.is_empty() {
            0.0
        } else {
            bg_vals.iter().sum::<f64>() / (bg_vals.len() as f64)
        };
        let var = if bg_vals.is_empty() {
            1e-12
        } else {
            bg_vals.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>() / (bg_vals.len() as f64)
        };
        let psr = (peak_val - mean) / var.sqrt().max(1e-12);
        let sidelobe = agg[phys_start..=phys_end]
            .iter()
            .enumerate()
            .filter(|(i, _)| (phys_start + i).abs_diff(peak_idx) > 3)
            .map(|(_, &v)| v)
            .fold(1e-12_f64, f64::max);
        let peak_to_sidelobe = if sidelobe > 1e-12 {
            peak_val / sidelobe
        } else {
            10.0
        };

        let frac_offset = if peak_idx > phys_start && peak_idx < phys_end {
            let y_l = agg[peak_idx - 1];
            let y_c = agg[peak_idx];
            let y_r = agg[peak_idx + 1];
            let denom = y_l - 2.0 * y_c + y_r;
            if denom.abs() > 1e-12 {
                (0.5 * (y_l - y_r) / denom).clamp(-0.5, 0.5)
            } else {
                0.0
            }
        } else {
            0.0
        };
        let lag_samples = (peak_idx as f64) - (bg_lag as f64) + frac_offset;
        let tdoa_sec = lag_samples / f64::from(rate);
        let sin_theta = (SPEED_OF_SOUND_M_S * tdoa_sec / geo.baseline_m).clamp(-0.996, 0.996);
        let raw_deg = sin_theta
            .asin()
            .to_degrees()
            .clamp(-MAX_HALF_PLANE_DEG, MAX_HALF_PLANE_DEG);
        let azimuth_deg = raw_deg * geo.orientation_sign;
        let inliers = frame_peaks
            .iter()
            .filter(|&&p| (p - lag_samples).abs() <= 1.5)
            .count();
        let inlier_ratio = (inliers as f64) / (active_frames as f64);

        let win_ms = ((n as f64) * 1000.0 / f64::from(rate)).round() as u32;
        let used_ts = snapshot.used_word_timestamps;
        let (status, degrade_code, degrade_reason) = if active_frames < MIN_ACTIVE_FRAMES {
            (
                "rejected",
                "ERR_DOA_LOW_ACTIVE_FRAMES",
                format!(
                    "Active frames {active_frames} < {MIN_ACTIVE_FRAMES} (win={win_ms}ms, ts={used_ts})"
                ),
            )
        } else if snr_db < MIN_SNR_DB {
            (
                "rejected",
                "ERR_DOA_LOW_SNR",
                format!(
                    "SNR {snr_db:.1} dB < {MIN_SNR_DB:.1} dB (frames={active_frames}, win={win_ms}ms, ts={used_ts})"
                ),
            )
        } else if tdoa_sec.abs() > tau_max_sec * 1.1 {
            (
                "rejected",
                "ERR_DOA_LAG_OUT_OF_BOUNDS",
                format!("TDOA {:.0} us exceeds physical limit", tdoa_sec * 1e6),
            )
        } else if psr < MIN_PSR || peak_to_sidelobe < MIN_PEAK_TO_SIDELOBE {
            (
                "rejected",
                "ERR_DOA_LOW_PSR",
                format!(
                    "PSR {psr:.2} (<{MIN_PSR:.1}) or sidelobe ratio {peak_to_sidelobe:.2} (<{MIN_PEAK_TO_SIDELOBE:.2}) (frames={active_frames}, win={win_ms}ms, ts={used_ts})"
                ),
            )
        } else if inlier_ratio < MIN_INLIER_RATIO {
            (
                "rejected",
                "ERR_DOA_LOW_INLIER",
                format!(
                    "Frame consistency {inlier_ratio:.2} < {MIN_INLIER_RATIO:.2} (frames={active_frames}, win={win_ms}ms, ts={used_ts})"
                ),
            )
        } else {
            ("valid", "", String::new())
        };

        let confidence = if status == "valid" {
            let snr_score = ((snr_db - MIN_SNR_DB) / 18.0).clamp(0.0, 1.0);
            let psr_score = ((psr - MIN_PSR) / 12.0).clamp(0.0, 1.0);
            (0.35 * snr_score + 0.35 * psr_score + 0.30 * inlier_ratio).clamp(0.0, 1.0)
        } else {
            0.0
        };

        DoaEstimate {
            status: status.into(),
            azimuth_deg,
            confidence,
            snr_db,
            psr,
            peak_to_sidelobe,
            inlier_ratio,
            active_frames,
            mic_geometry_source: geo.source,
            degrade_code: degrade_code.into(),
            degrade_reason,
        }
    }
}

fn percentile15_frame_rms(samples: &[i16], fft_len: usize, hop_len: usize) -> f64 {
    let mut rms_list = Vec::new();
    let mut p = 0usize;
    while p + fft_len <= samples.len() {
        let mut e = 0.0;
        for &v in &samples[p..p + fft_len] {
            let x = f64::from(v) / 32768.0;
            e += x * x;
        }
        rms_list.push((e / (fft_len as f64)).sqrt());
        p += hop_len;
    }
    if rms_list.is_empty() {
        return 1e-5;
    }
    rms_list.sort_by(f64::total_cmp);
    rms_list[rms_list.len() / 7]
}

#[cfg(test)]
#[path = "doa_tests.rs"]
mod tests;

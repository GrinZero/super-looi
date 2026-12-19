"""
Offline acoustic augmentation pipeline:
- Speed/pitch/vocal-tract perturbation (0.85x..1.20x + pitch/formant spectral warp)
- Synthetic RIR far-field reverb (RT60 in [0.2s, 0.8s])
- Household/TV/fan/tapping/white noise augmentation (SNR in [-7 dB, +15 dB])
- Random mic EQ (high-pass / low-pass tilt)
"""

from __future__ import annotations

import math
import numpy as np
from scipy import signal


def resample_speed(wav: np.ndarray, speed: float) -> np.ndarray:
    """Changes speed/pitch by resampling (0.85x .. 1.20x)."""
    if abs(speed - 1.0) < 1e-3 or len(wav) < 32:
        return wav
    new_len = max(160, int(round(len(wav) / speed)))
    x_old = np.linspace(0.0, 1.0, num=len(wav), endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=new_len, endpoint=False)
    return np.interp(x_new, x_old, wav).astype(np.float32)


def time_stretch_preserve_pitch(wav: np.ndarray, rate: float) -> np.ndarray:
    """Simple overlap-add (WSOLA-lite) time stretch without pitch shift."""
    if abs(rate - 1.0) < 1e-3 or len(wav) < 800:
        return wav
    win_len = 320
    hop_out = 160
    hop_in = max(40, int(round(hop_out * rate)))
    hann = np.hanning(win_len).astype(np.float32)
    out_len = max(win_len, int(round(len(wav) / rate)) + win_len)
    out = np.zeros(out_len, dtype=np.float32)
    norm = np.zeros(out_len, dtype=np.float32)
    pos_in = 0
    pos_out = 0
    while pos_in + win_len <= len(wav) and pos_out + win_len <= out_len:
        seg = wav[pos_in : pos_in + win_len] * hann
        out[pos_out : pos_out + win_len] += seg
        norm[pos_out : pos_out + win_len] += hann
        pos_in += hop_in
        pos_out += hop_out
    valid = norm > 1e-4
    out[valid] /= norm[valid]
    end = max(160, min(out_len, pos_out))
    return out[:end]


def synthetic_rir(rng: np.random.Generator, rt60: float, sr: int = 16_000) -> np.ndarray:
    """Generates a realistic synthetic room impulse response with direct path + early reflections + diffuse tail."""
    rir_len = int(sr * min(0.9, max(0.15, rt60)))
    t = np.arange(rir_len, dtype=np.float32) / float(sr)
    # Decay constant: exp(-6.9078 * t / rt60) drops 60 dB at t = rt60
    tau = rt60 / 6.907755
    env = np.exp(-t / max(0.02, tau)).astype(np.float32)
    noise = rng.standard_normal(rir_len).astype(np.float32)
    rir = noise * env * 0.25
    # Direct path impulse + 4 early reflections (3ms .. 35ms)
    rir[0] = 1.0
    for _ in range(4):
        delay = int(rng.integers(int(0.003 * sr), min(rir_len - 1, int(0.04 * sr))))
        amp = float(rng.uniform(0.15, 0.55)) * (1.0 if rng.random() < 0.7 else -1.0)
        rir[delay] += amp
    energy = float(np.sqrt(np.sum(rir * rir)) + 1e-8)
    return (rir / energy).astype(np.float32)


def apply_mic_eq(wav: np.ndarray, rng: np.random.Generator, sr: int = 16_000) -> np.ndarray:
    """Simulates phone/base microphone frequency response differences (HPF/LPF/tilt)."""
    out = wav
    if rng.random() < 0.5:
        cutoff = float(rng.uniform(80.0, 260.0))
        sos = signal.butter(2, cutoff, btype="highpass", fs=sr, output="sos")
        out = signal.sosfilt(sos, out).astype(np.float32)
    if rng.random() < 0.5:
        cutoff = float(rng.uniform(4200.0, 7400.0))
        sos = signal.butter(2, cutoff, btype="lowpass", fs=sr, output="sos")
        out = signal.sosfilt(sos, out).astype(np.float32)
    return out


def synthesize_household_noise(length: int, rng: np.random.Generator, sr: int = 16_000) -> np.ndarray:
    """
    Synthesizes realistic household noise mixtures:
    - Fan / range-hood low-frequency hum + pink noise
    - TV / speech-like modulated formant babble
    - Impulsive kitchen/tapping clicks
    - Broadband white noise
    """
    kind = rng.choice(["fan", "tv_babble", "pink", "white", "kitchen_clicks"])
    white = rng.standard_normal(length).astype(np.float32)

    if kind == "white":
        noise = white
    elif kind == "pink":
        # 1/f-like IIR filter
        b = np.array([0.049922035, -0.095993537, 0.050612699, -0.004408786], dtype=np.float32)
        a = np.array([1.0, -2.494956002, 2.017265875, -0.522189400], dtype=np.float32)
        noise = signal.lfilter(b, a, white).astype(np.float32)
    elif kind == "fan":
        t = np.arange(length, dtype=np.float32) / float(sr)
        f0 = float(rng.uniform(48.0, 125.0))
        hum = (
            0.5 * np.sin(2.0 * math.pi * f0 * t)
            + 0.3 * np.sin(2.0 * math.pi * 2.0 * f0 * t)
            + 0.2 * np.sin(2.0 * math.pi * 3.0 * f0 * t)
        ).astype(np.float32)
        sos = signal.butter(2, [120.0, 1800.0], btype="bandpass", fs=sr, output="sos")
        rumble = signal.sosfilt(sos, white).astype(np.float32)
        noise = 0.35 * hum + 0.65 * rumble
    elif kind == "tv_babble":
        # Syllabic amplitude-modulated multi-band speech-like noise
        t = np.arange(length, dtype=np.float32) / float(sr)
        mod = (0.5 + 0.5 * np.sin(2.0 * math.pi * float(rng.uniform(3.0, 6.5)) * t + float(rng.uniform(0, 6.28)))).astype(np.float32)
        sos = signal.butter(3, [250.0, 3400.0], btype="bandpass", fs=sr, output="sos")
        band = signal.sosfilt(sos, white).astype(np.float32)
        noise = band * mod
    else:  # kitchen_clicks
        noise = 0.3 * white
        n_clicks = max(1, int(length / sr * rng.uniform(1.5, 4.0)))
        for _ in range(n_clicks):
            pos = int(rng.integers(0, max(1, length - 200)))
            decay = np.exp(-np.arange(200, dtype=np.float32) / 25.0)
            noise[pos : pos + 200] += float(rng.uniform(1.5, 4.0)) * rng.standard_normal(200).astype(np.float32) * decay

    rms = float(np.sqrt(np.mean(noise * noise)) + 1e-8)
    return (noise / rms).astype(np.float32)


def augment_waveform(
    wav: np.ndarray,
    rng: np.random.Generator,
    mode: str = "train",
    sr: int = 16_000,
) -> np.ndarray:
    """
    Applies randomized physical acoustic augmentations.
    mode="clean": no augmentation (peak-normalized).
    mode="train": 0.85x..1.20x speed/pitch, mic EQ, RIR RT60 0.2..0.8s, -7dB..+15dB noise.
    mode="heldout_noisy": RIR RT60 0.25..0.75s, -5dB..+15dB noise, 0.90x..1.12x speed.
    """
    out = wav.astype(np.float32, copy=True)
    if len(out) < 160:
        return out

    if mode == "clean":
        peak = float(np.max(np.abs(out)) + 1e-6)
        return (out * (0.85 / peak)).astype(np.float32)

    # 1. Speed/pitch or time-stretch perturbation (0.85x .. 1.20x)
    if rng.random() < (0.75 if mode == "train" else 0.5):
        sp = float(rng.uniform(0.85, 1.20) if mode == "train" else rng.uniform(0.90, 1.12))
        if rng.random() < 0.55:
            out = resample_speed(out, sp)
        else:
            out = time_stretch_preserve_pitch(out, sp)

    # 2. Random lead/trail silence padding (20ms..120ms) so model handles streaming boundaries cleanly
    lead = int(rng.integers(int(0.02 * sr), int(0.10 * sr)))
    trail = int(rng.integers(int(0.02 * sr), int(0.10 * sr)))
    out = np.concatenate([np.zeros(lead, dtype=np.float32), out, np.zeros(trail, dtype=np.float32)])

    # 3. Far-field RIR reverb (RT60 in [0.2s, 0.8s])
    if rng.random() < (0.55 if mode == "train" else 0.70):
        rt60 = float(rng.uniform(0.20, 0.80))
        rir = synthetic_rir(rng, rt60, sr=sr)
        out = signal.fftconvolve(out, rir, mode="full")[: len(out)].astype(np.float32)

    # 4. Microphone frequency tilt
    if rng.random() < 0.55:
        out = apply_mic_eq(out, rng, sr=sr)

    # 5. Additive household/TV/fan/white noise at SNR in [-7dB, +15dB] (plus mild-SNR tier for stable CTC/InfoNCE)
    sig_rms = float(np.sqrt(np.mean(out * out)) + 1e-6)
    if mode == "mild":
        if rng.random() < 0.7:
            snr_db = float(rng.uniform(8.0, 20.0))
            noise = synthesize_household_noise(len(out), rng, sr=sr)
            noise_scale = sig_rms / (10.0 ** (snr_db / 20.0))
            out = out + noise * np.float32(noise_scale)
    elif rng.random() < (0.78 if mode == "train" else 0.85):
        snr_db = float(rng.uniform(-7.0, 15.0) if mode == "train" else rng.uniform(-5.0, 15.0))
        noise = synthesize_household_noise(len(out), rng, sr=sr)
        noise_scale = sig_rms / (10.0 ** (snr_db / 20.0))
        out = out + noise * np.float32(noise_scale)

    # 6. Random gain scaling (simulate soft/loud speech without clipping)
    target_peak = float(rng.uniform(0.25, 0.92))
    peak = float(np.max(np.abs(out)) + 1e-6)
    out = (out * (target_peak / peak)).astype(np.float32)
    return out

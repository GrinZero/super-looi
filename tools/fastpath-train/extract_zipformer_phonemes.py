"""
Extracts REAL streaming 3M Zipformer (`chunk-16`) decoded 263-token phoneme sequences
from existing clean + augmented human-like WAVs (Doubao + Tingting + Meijia; excludes
robotic 1995 macOS Eloquence voices and Cantonese Sinji).

Outputs `data/zipformer_decoded_cache.jsonl` so `.slfp` v2 training incorporates REAL
Zipformer decoding artifacts (tone slips, s/sh/n/l confusions, drops) and zero-leakage
validation splits.
"""

from __future__ import annotations

import json
import time
import wave
from pathlib import Path

import numpy as np
import sherpa_onnx

from augment import augment_waveform
from tokens_263 import VOCAB_TO_ID

DATA_DIR = Path(__file__).resolve().parent / "data"
COMBINED_MANIFEST = DATA_DIR / "combined_manifest.jsonl"
WAV_DIR = DATA_DIR / "wav"
OUT_CACHE = DATA_DIR / "zipformer_decoded_cache.jsonl"

MODEL_DIR = (
    Path.home()
    / ".cache/super-looi/sherpa-onnx/v2.0.3/model/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20"
)

GOOD_VOICES = {"Tingting", "Meijia"}


def load_wav_f32(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    return (np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0).copy()


def decode_zipformer(rec: sherpa_onnx.OnlineRecognizer, samples: np.ndarray) -> list[int]:
    # Prepend 50ms (< 160ms chunk-16 so bilingual Zipformer starts on speech) & append 420ms tail flush
    padded = np.concatenate(
        [np.zeros(800, dtype=np.float32), samples, np.zeros(6720, dtype=np.float32)]
    )
    stream = rec.create_stream()
    stream.accept_waveform(16000, padded)
    stream.input_finished()
    while rec.is_ready(stream):
        rec.decode_stream(stream)
    res = rec.get_result_all(stream)
    return [VOCAB_TO_ID[t] for t in res.tokens if t in VOCAB_TO_ID]


def main() -> None:
    t0 = time.time()
    rec = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=str(MODEL_DIR / "tokens.txt"),
        encoder=str(MODEL_DIR / "encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx"),
        decoder=str(MODEL_DIR / "decoder-epoch-13-avg-2-chunk-16-left-64.onnx"),
        joiner=str(MODEL_DIR / "joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx"),
        num_threads=2,
        sample_rate=16000,
        feature_dim=80,
        decoding_method="greedy_search",
        provider="cpu",
    )

    raw_items = [
        json.loads(line)
        for line in COMBINED_MANIFEST.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    good = [
        it
        for it in raw_items
        if it.get("locale") == "zh_CN_doubao" or it.get("voice") in GOOD_VOICES
    ]
    print(f"Filtered human-like audio items: {len(good)} / {len(raw_items)}")

    rng = np.random.default_rng(20261224)
    records = []
    for idx, it in enumerate(good):
        wav_path = WAV_DIR / f"{it['utt_id']}.wav"
        if not wav_path.is_file():
            continue
        wav = load_wav_f32(wav_path)
        clean_toks = decode_zipformer(rec, wav)
        mild_wav = augment_waveform(wav, rng, mode="mild")
        mild_toks = decode_zipformer(rec, mild_wav)
        noisy_wav = augment_waveform(wav, rng, mode="heldout_noisy")
        noisy_toks = decode_zipformer(rec, noisy_wav)
        records.append(
            {
                "utt_id": it["utt_id"],
                "split": it["split"],
                "voice": it["voice"],
                "locale": it["locale"],
                "text": it["text"],
                "action_kind": it["action_kind"],
                "room_text": it.get("room_text", ""),
                "device_text": it.get("device_text", ""),
                "value_text": it.get("value_text", ""),
                "is_negative": bool(it["is_negative"]),
                "guard_cat_id": it["guard_cat_id"],
                "clean_tokens": clean_toks,
                "mild_tokens": mild_toks,
                "noisy_tokens": noisy_toks,
            }
        )
        if (idx + 1) % 300 == 0:
            print(f"  decoded {idx + 1}/{len(good)} in {time.time() - t0:.1f}s...")

    with OUT_CACHE.open("w", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"Wrote {len(records)} Zipformer-decoded records -> {OUT_CACHE} in {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()

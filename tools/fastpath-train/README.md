# Super-LOOI Fast-Path Offline Training Pipeline (`tools/fastpath-train`)

Offline workstation training, real Zipformer phoneme decoding, zero-leakage unseen audio benchmarking, and `.slfp` v2 INT8 weight export for Super-LOOI's 3-Layer Neuro-Symbolic Fast-Path engine (`apps/nsh/src/audio/fastpath/`).

> **Runtime Boundary**: This directory is strictly for offline workstation use and is **never** imported, executed, or bundled into `apps/` or `packages/`. The App runtime executes 100% self-contained native code: already-bundled `Silero VAD v6.2` + already-bundled `sherpa-onnx-kws-zipformer-zh-en-3M` (`chunk-16`, 0 extra APK/IPA MB) + Pure-Rust `.slfp` v2 (`~181 KB` INT8) + Pure-Rust Symbolic Matcher & Dual Guardrails.

## SLFP v2 Pipeline Modules

- `tokens_263.py`: Single-source 263-token tone-marked Mandarin + English ARPAbet G2P matching `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/tokens.txt` bit-for-bit (20,892 / 20,902 Unicode CJK Unified Ideographs).
- `generate_rust_pinyin_table.py`: Generates `apps/nsh/src/audio/fastpath/pinyin_table.rs` (~41.8 KB static `O(1)` lookup table).
- `extract_home_spec.mjs`: Extracts the anonymized 45-device semantic index from `evals/fixtures/home-45-anonymized.json`.
- `augment.py`: Speed/pitch (`0.85x..1.20x`), mic EQ, synthetic RIR reverb (`RT60 0.2..0.8s`), and household/TV/fan/white noise.
- `extract_zipformer_phonemes.py`: Decodes human-like WAVs through the exact bundled 3M Zipformer (`chunk-16`, 50ms leading pad) to capture real transducer error distributions (excluding robotic 1995 Eloquence voices and Cantonese `Sinji`).
- `corpus_v2.py`: Generates open-vocabulary 240+ device positive/negative training utterances with strictly disjoint unseen-entity + unseen-template validation and strict exclusion of the unseen Doubao benchmark texts/entities.
- `model_v2.py` & `export_slfp_v2.py`: Causal `Embedding(263->96) + LayerNorm + 3× Causal DS-Conv(d=[1,2,4]) + 2× UniGRU(96)` + 3 heads (`action[10]`, `bio[7]+early_exit[1]`, `reject[1]+guard_cat[10]`), exported as 32-byte aligned INT8 `.slfp` v2 (`~181 KB`) with IEEE CRC32.
- `train_v2.py`: Multi-task training with token-level BIO loss, asymmetric false-positive penalty, streaming early-exit supervision, and INT8 QAT (STE); writes `apps/nsh/assets/fastpath/model.slfp` and `manifest.json`.
- `build_unseen_doubao_bench.py` & `synthesize_unseen_bench.mjs`: Zero-leakage 125-utterance unseen-phrasing, unseen-speaker, and unseen-plugin-device benchmark builder (offline workstation only; reads optional API key from env, never persisted).
- `eval_e2e_v2.py`: End-to-end pure-audio evaluator (`Real WAV -> Bundled 3M Zipformer -> Unmodified Pure-Rust FastPathEngine`, `transcript_hint = None`) across Unseen Doubao Clean, Unseen Doubao RIR+Noise, and genuine real-human Mandarin recordings (`zh_0..zh_6.wav`).

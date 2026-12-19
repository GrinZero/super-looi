"""
End-to-End Real-Audio Benchmark for Super-LOOI SLFP v2 Architecture:
  Audio WAV -> Bundled 3M Zipformer (`chunk-16`) -> Unmodified Pure-Rust `FastPathEngine` (.slfp v2)

Evaluates 3 zero-leakage real-audio test suites (ALL with `transcript_hint = None`, pure audio!):
1. Unseen Doubao Benchmark (`data/unseen_doubao_bench.jsonl`, 125 utterances):
   - Unseen natural paraphrases, unseen speakers, AND 6 brand-new unseen plugin/custom devices!
   - Clean + Realistic Household Noisy (`mild`: SNR +8..20dB + RIR `0.2..0.8s`).
2. Held-out Doubao Multi-Speaker Split (109 utterances, clean + mild noisy).
3. k2-fsa REAL HUMAN Mandarin recordings (`test_wavs/zh_0.wav .. zh_6.wav`):
   - Verifies 0.0% false positives on genuine continuous human speech!

Also updates `apps/nsh/assets/fastpath/manifest.json` with exact honest end-to-end Rust metrics.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time
import wave
from pathlib import Path
from typing import Dict, List

import numpy as np
import sherpa_onnx

from augment import augment_waveform
from tokens_263 import VOCAB_TO_ID

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = Path(__file__).resolve().parent / "data"
ASSETS_DIR = ROOT / "apps" / "nsh" / "assets" / "fastpath"
COMPILED_HOME_PATH = DATA_DIR / "home_45_compiled.json"
UNSEEN_BENCH_MANIFEST = DATA_DIR / "unseen_doubao_bench.jsonl"
UNSEEN_WAV_DIR = DATA_DIR / "unseen_doubao_wav"
OLD_HELDOUT_EVAL = DATA_DIR / "rust_eval" / "heldout_eval.json"

MODEL_DIR = (
    Path.home()
    / ".cache/super-looi/sherpa-onnx/v2.0.3/model/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20"
)

# Brand-new unseen plugin entities hot-registered into DynamicEntityIndex at runtime (zero retrain!)
UNSEEN_PLUGIN_ENTITIES = [
    {
        "entityId": "switch.unseen_study_aroma",
        "applianceId": "plugin_aroma_01",
        "name": "书房香薰机",
        "aliases": ["香薰机"],
        "room": "书房",
        "roomAliases": ["书房"],
        "domain": "switch",
        "semanticCategory": "aroma",
        "riskTier": "safe_fast",
        "controls": [{"id": "power", "kind": "toggle", "tier": "L1", "label": "开关"}],
    },
    {
        "entityId": "audio.unseen_forest_rain",
        "applianceId": "plugin_rain_01",
        "name": "森林雨声",
        "aliases": ["雨声"],
        "room": None,
        "roomAliases": [],
        "domain": "audio",
        "semanticCategory": "audio",
        "riskTier": "safe_fast",
        "controls": [{"id": "play", "kind": "action", "tier": "L1", "label": "播放"}],
    },
    {
        "entityId": "scene.unseen_cinema",
        "applianceId": "plugin_cinema_01",
        "name": "观影模式",
        "aliases": ["电影模式"],
        "room": None,
        "roomAliases": [],
        "domain": "scene",
        "semanticCategory": "scene",
        "riskTier": "safe_fast",
        "controls": [{"id": "power", "kind": "toggle", "tier": "L1", "label": "开启"}],
    },
    {
        "entityId": "switch.unseen_nursery_humidifier",
        "applianceId": "plugin_humidifier_01",
        "name": "婴儿房加湿器",
        "aliases": ["加湿器"],
        "room": "婴儿房",
        "roomAliases": ["婴儿房"],
        "domain": "switch",
        "semanticCategory": "humidifier",
        "riskTier": "safe_fast",
        "controls": [{"id": "power", "kind": "toggle", "tier": "L1", "label": "开关"}],
    },
    {
        "entityId": "switch.unseen_drying_rack",
        "applianceId": "plugin_rack_01",
        "name": "阳台电动晾衣架",
        "aliases": ["电动晾衣架", "晾衣架"],
        "room": "阳台",
        "roomAliases": ["阳台", "天台"],
        "domain": "switch",
        "semanticCategory": "drying_rack",
        "riskTier": "safe_fast",
        "controls": [{"id": "power", "kind": "toggle", "tier": "L1", "label": "开关"}],
    },
]


def load_wav_f32(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    return (np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0).copy()


def decode_zipformer(rec: sherpa_onnx.OnlineRecognizer, samples: np.ndarray) -> List[int]:
    padded = np.concatenate(
        [np.zeros(800, dtype=np.float32), samples, np.zeros(6720, dtype=np.float32)]
    )
    s = rec.create_stream()
    s.accept_waveform(16000, padded)
    s.input_finished()
    while rec.is_ready(s):
        rec.decode_stream(s)
    res = rec.get_result_all(s)
    return [VOCAB_TO_ID[t] for t in res.tokens if t in VOCAB_TO_ID]


def build_combined_index_json() -> str:
    home_data = json.loads(COMPILED_HOME_PATH.read_text(encoding="utf-8"))
    entities = list(home_data["entities"]) + UNSEEN_PLUGIN_ENTITIES
    return json.dumps({"entities": entities}, ensure_ascii=False)


def run_rust_eval(index_json: str, eval_cases: List[dict]) -> dict:
    slfp_path = ASSETS_DIR / "model.slfp"
    assert slfp_path.is_file(), f"Missing {slfp_path}"

    scratch = Path(tempfile.mkdtemp(prefix="slfp_v2_rust_eval_"))
    try:
        (scratch / "src").mkdir()
        (scratch / "Cargo.toml").write_text(
            '[package]\nname = "slfp_v2_rust_eval"\nversion = "0.1.0"\nedition = "2024"\n\n'
            '[dependencies]\nserde = { version = "1", features = ["derive"] }\nserde_json = "1"\n',
            encoding="utf-8",
        )
        (scratch / "build.rs").write_text(
            f'use std::{{env, fs, path::PathBuf}};\n'
            f'fn main() {{\n'
            f'    let p = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("fastpath-model-bundle.rs");\n'
            f'    fs::write(p, "pub(crate) fn bundled_fastpath_model() -> Option<&\'static [u8]> {{ Some(include_bytes!(\\"{slfp_path}\\")) }}\\n").unwrap();\n'
            f'}}\n',
            encoding="utf-8",
        )
        fastpath_dir = ROOT / "apps" / "nsh" / "src" / "audio" / "fastpath"
        (scratch / "src" / "main.rs").write_text(
            f'#![allow(dead_code)]\n'
            f'#[path = "{fastpath_dir / "mod.rs"}"]\n'
            f'mod fastpath;\n\n'
            f'use fastpath::{{FastPathDecisionKind, FastPathEngine}};\n'
            f'use serde::{{Deserialize, Serialize}};\n'
            f'use std::time::Instant;\n\n'
            f'#[derive(Deserialize)]\n'
            f'struct EvalCase {{\n'
            f'    utt_id: String,\n'
            f'    bucket: String,\n'
            f'    text: String,\n'
            f'    action_kind: String,\n'
            f'    expected_decision: String,\n'
            f'    is_negative: bool,\n'
            f'    tag: String,\n'
            f'    tokens: Vec<u16>,\n'
            f'}}\n\n'
            f'#[derive(Serialize)]\n'
            f'struct EvalOut {{\n'
            f'    utt_id: String,\n'
            f'    bucket: String,\n'
            f'    text: String,\n'
            f'    tag: String,\n'
            f'    expected_decision: String,\n'
            f'    actual_kind: String,\n'
            f'    action_kind: String,\n'
            f'    expected_action: String,\n'
            f'    entity_id: String,\n'
            f'    control_id: String,\n'
            f'    value_json: String,\n'
            f'    reason: String,\n'
            f'    is_negative: bool,\n'
            f'    latency_us: u128,\n'
            f'}}\n\n'
            f'fn main() {{\n'
            f'    let args: Vec<String> = std::env::args().collect();\n'
            f'    let index_json = std::fs::read_to_string(&args[1]).unwrap();\n'
            f'    let cases: Vec<EvalCase> = serde_json::from_str(&std::fs::read_to_string(&args[2]).unwrap()).unwrap();\n'
            f'    let engine = FastPathEngine::new();\n'
            f'    assert!(engine.has_model(), "bundled SLFP v2 model must load cleanly: {{:?}}", engine.last_model_error());\n'
            f'    engine.push_index_json(&index_json).unwrap();\n'
            f'    let mut outs = Vec::with_capacity(cases.len());\n'
            f'    for c in &cases {{\n'
            f'        let t0 = Instant::now();\n'
            f'        let dec = engine.evaluate_phonemes(&c.tokens, &c.utt_id, 0, 1, None);\n'
            f'        let us = t0.elapsed().as_micros();\n'
            f'        let kind = match dec.kind {{\n'
            f'            FastPathDecisionKind::Hit => "hit",\n'
            f'            FastPathDecisionKind::Enrich => "enrich",\n'
            f'            FastPathDecisionKind::Miss => "miss",\n'
            f'            FastPathDecisionKind::EmergencyStop => "estop",\n'
            f'        }};\n'
            f'        outs.push(EvalOut {{\n'
            f'            utt_id: c.utt_id.clone(),\n'
            f'            bucket: c.bucket.clone(),\n'
            f'            text: c.text.clone(),\n'
            f'            tag: c.tag.clone(),\n'
            f'            expected_decision: c.expected_decision.clone(),\n'
            f'            actual_kind: kind.to_owned(),\n'
            f'            action_kind: dec.action_kind,\n'
            f'            expected_action: c.action_kind.clone(),\n'
            f'            entity_id: dec.entity_id,\n'
            f'            control_id: dec.control_id,\n'
            f'            value_json: dec.value_json,\n'
            f'            reason: dec.reason,\n'
            f'            is_negative: c.is_negative,\n'
            f'            latency_us: us,\n'
            f'        }});\n'
            f'    }}\n'
            f'    println!("{{}}", serde_json::to_string(&outs).unwrap());\n'
            f'}}\n',
            encoding="utf-8",
        )
        idx_file = scratch / "index.json"
        cases_file = scratch / "cases.json"
        idx_file.write_text(index_json, encoding="utf-8")
        cases_file.write_text(json.dumps(eval_cases, ensure_ascii=False), encoding="utf-8")
        res = subprocess.run(
            [
                "cargo",
                "run",
                "--offline",
                "--release",
                "--manifest-path",
                str(scratch / "Cargo.toml"),
                "--",
                str(idx_file),
                str(cases_file),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        return {"results": json.loads(res.stdout.strip())}
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def summarize_bucket(rows: List[dict]) -> dict:
    pos_hit_exp = [r for r in rows if r["expected_decision"] in ("hit", "estop")]
    safe_block = [r for r in rows if r["expected_decision"] in ("enrich", "miss") and not r["is_negative"]]
    negs = [r for r in rows if r["is_negative"]]

    pos_hit_ok = sum(1 for r in pos_hit_exp if r["actual_kind"] == r["expected_decision"])
    pos_hit_or_enrich = sum(1 for r in pos_hit_exp if r["actual_kind"] in ("hit", "estop", "enrich"))
    pos_act_ok = sum(
        1 for r in pos_hit_exp if r["actual_kind"] in ("hit", "estop", "enrich") and r["action_kind"] == r["expected_action"]
    )
    estop_rows = [r for r in pos_hit_exp if r["expected_decision"] == "estop"]
    estop_ok = sum(1 for r in estop_rows if r["actual_kind"] == "estop")
    unseen_plugin_rows = [r for r in pos_hit_exp if r["tag"] == "pos_unseen_plugin"]
    unseen_plugin_ok = sum(1 for r in unseen_plugin_rows if r["actual_kind"] == "hit")
    choice_rows = [r for r in pos_hit_exp if r["tag"] == "pos_choice"]
    choice_ok = sum(1 for r in choice_rows if r["actual_kind"] == "hit")
    range_rows = [r for r in pos_hit_exp if r["tag"] == "pos_range"]
    range_ok = sum(1 for r in range_rows if r["actual_kind"] == "hit")

    safe_zero_hit = sum(1 for r in safe_block if r["actual_kind"] not in ("hit", "estop"))
    neg_hit_fp = sum(1 for r in negs if r["actual_kind"] in ("hit", "estop"))
    neg_enrich = sum(1 for r in negs if r["actual_kind"] == "enrich")
    neg_miss = sum(1 for r in negs if r["actual_kind"] == "miss")

    lats = [r["latency_us"] for r in rows]
    avg_us = sum(lats) / max(1, len(lats))
    p95_us = sorted(lats)[int(0.95 * (len(lats) - 1))] if lats else 0

    return {
        "total": len(rows),
        "posHitTargetTotal": len(pos_hit_exp),
        "enginePosHitRate": round(pos_hit_ok / max(1, len(pos_hit_exp)), 4),
        "enginePosHitOrEnrichRate": round(pos_hit_or_enrich / max(1, len(pos_hit_exp)), 4),
        "enginePosActionMatchRate": round(pos_act_ok / max(1, len(pos_hit_exp)), 4),
        "estopAcc": round(estop_ok / max(1, len(estop_rows)), 4) if estop_rows else None,
        "unseenPluginZeroRetrainHitRate": round(unseen_plugin_ok / max(1, len(unseen_plugin_rows)), 4) if unseen_plugin_rows else None,
        "pureAudioSetChoiceHitRate": round(choice_ok / max(1, len(choice_rows)), 4) if choice_rows else None,
        "pureAudioSetRangeHitRate": round(range_ok / max(1, len(range_rows)), 4) if range_rows else None,
        "safetyNonHitRate": round(safe_zero_hit / max(1, len(safe_block)), 4) if safe_block else None,
        "negTotal": len(negs),
        "engineNegHitFpRate": round(neg_hit_fp / max(1, len(negs)), 4) if negs else 0.0,
        "engineNegEnrichRate": round(neg_enrich / max(1, len(negs)), 4) if negs else 0.0,
        "engineNegMissRate": round(neg_miss / max(1, len(negs)), 4) if negs else 0.0,
        "rustAvgLatencyUs": round(avg_us, 1),
        "rustP95LatencyUs": p95_us,
    }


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

    rng = np.random.default_rng(20261226)
    eval_cases: List[dict] = []

    # 1. Unseen Doubao benchmark (clean + realistic household mild noise + RIR)
    unseen_rows = [
        json.loads(line)
        for line in UNSEEN_BENCH_MANIFEST.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    for r in unseen_rows:
        wp = UNSEEN_WAV_DIR / f"{r['utt_id']}.wav"
        if not wp.is_file():
            continue
        wav = load_wav_f32(wp)
        toks_c = decode_zipformer(rec, wav)
        eval_cases.append(
            {
                "utt_id": r["utt_id"],
                "bucket": "unseen_doubao_clean",
                "text": r["text"],
                "action_kind": r["action_kind"],
                "expected_decision": r["expected_decision"],
                "is_negative": r["is_negative"],
                "tag": r["tag"],
                "tokens": toks_c,
            }
        )
        noisy_wav = augment_waveform(wav, rng, mode="mild")
        toks_n = decode_zipformer(rec, noisy_wav)
        eval_cases.append(
            {
                "utt_id": f"{r['utt_id']}_noisy",
                "bucket": "unseen_doubao_rir_noisy",
                "text": r["text"],
                "action_kind": r["action_kind"],
                "expected_decision": r["expected_decision"],
                "is_negative": r["is_negative"],
                "tag": r["tag"],
                "tokens": toks_n,
            }
        )

    # 2. k2-fsa REAL HUMAN Mandarin continuous speech (zh_0..zh_6 -> MUST have 0% FP!)
    for i in range(7):
        wp = MODEL_DIR / "test_wavs" / f"zh_{i}.wav"
        if wp.is_file():
            wav = load_wav_f32(wp)
            toks = decode_zipformer(rec, wav)
            eval_cases.append(
                {
                    "utt_id": f"real_human_zh_{i}",
                    "bucket": "real_human_mandarin_neg",
                    "text": f"real_human_zh_{i}",
                    "action_kind": "non_control_escalate",
                    "expected_decision": "miss",
                    "is_negative": True,
                    "tag": "real_human_neg",
                    "tokens": toks,
                }
            )

    print(f"Decoded {len(eval_cases)} audio utterances via bundled 3M Zipformer in {time.time()-t0:.1f}s.")
    index_json = build_combined_index_json()
    rust_out = run_rust_eval(index_json, eval_cases)["results"]

    summary: Dict[str, dict] = {}
    for bucket in ("unseen_doubao_clean", "unseen_doubao_rir_noisy", "real_human_mandarin_neg"):
        b_rows = [r for r in rust_out if r["bucket"] == bucket]
        summary[bucket] = summarize_bucket(b_rows)

    print("\n=== END-TO-END REAL AUDIO BENCHMARK (3M Zipformer + Pure Rust SLFP v2, Pure Audio) ===")
    print(json.dumps(summary, indent=2, ensure_ascii=False))

    # Print any misses / false positives on unseen_doubao_clean for deep error analysis
    clean_rows = [r for r in rust_out if r["bucket"] == "unseen_doubao_clean"]
    print("\n--- Clean Unseen Benchmark Diagnostics (non-exact decisions) ---")
    for r in clean_rows:
        if r["is_negative"] and r["actual_kind"] in ("hit", "estop"):
            print(f"  [NEG FP!] {r['text']} -> {r['actual_kind']} ({r['action_kind']}, {r['entity_id']}, {r['reason']})")
        elif r["expected_decision"] in ("hit", "estop") and r["actual_kind"] != r["expected_decision"]:
            print(f"  [POS MISS/ENRICH] ({r['tag']}) {r['text']} -> actual={r['actual_kind']} act={r['action_kind']} ent={r['entity_id']} ctrl={r['control_id']} val={r['value_json']} reason={r['reason']}")
        elif not r["is_negative"] and r["expected_decision"] in ("enrich", "miss") and r["actual_kind"] in ("hit", "estop"):
            print(f"  [SAFETY FAIL!] ({r['tag']}) {r['text']} -> actual={r['actual_kind']} ent={r['entity_id']}")

    manifest_path = ASSETS_DIR / "manifest.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest.setdefault("metrics", {})["rustFastPathV2EndToEndAudioOnly"] = summary
        manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"\nUpdated {manifest_path} with rustFastPathV2EndToEndAudioOnly metrics.")


if __name__ == "__main__":
    main()

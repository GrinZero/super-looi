use super::fastpath::frontend::PhonemeFrontend;
use super::fastpath::guards::{
    GuardCategory, check_phoneme_guardrails, check_text_guardrails, verify_estop_phonemes,
    verify_estop_utterance,
};
use super::fastpath::matcher::DynamicEntityIndex;
use super::fastpath::model::{
    ActionKind, D_MODEL, NUM_ACTIONS, NUM_BIO_EXIT_LOGITS, NUM_BIO_TAGS, NUM_GUARD_CATS,
    NUM_GUARD_LOGITS, QuantMatrix, QuantMode, SlfpModel, SlfpStreamingState, TokenStepOutput,
    UtteranceOutput, dot_f32, dot_f32_scalar, dot_i8_f32, dot_i8_f32_scalar,
};
use super::fastpath::numbers::{
    RangeValidationError, check_shi_si_margin, parse_chinese_number, parse_phoneme_number,
    validate_range_strict,
};
use super::fastpath::vocab::{
    S_ID, SH_ID, VOCAB_SIZE, phoneme_sub_cost, semi_global_phoneme_match, text_to_phonemes,
    vocab_id,
};
use super::fastpath::{
    FastPathDecisionKind, FastPathEngine, bundled_fastpath_model, evaluate_utterance_output,
};
use super::*;
use base64::Engine as _;

fn deterministic_model_v2(quant_mode: QuantMode) -> SlfpModel {
    let mut m = SlfpModel::zeroed(quant_mode);
    let make_mat = |rows: usize, cols: usize, seed: f32| -> QuantMatrix {
        let mut v = Vec::with_capacity(rows * cols);
        for r in 0..rows {
            for c in 0..cols {
                let x = ((r * 31 + c * 17) as f32 * 0.013 + seed).sin() * 0.25;
                v.push(x);
            }
        }
        QuantMatrix::from_f32(rows, cols, v, quant_mode).unwrap()
    };
    m.token_emb = make_mat(VOCAB_SIZE, D_MODEL, 0.1);
    for (i, blk) in m.ds_blocks.iter_mut().enumerate() {
        blk.dw_w = make_mat(D_MODEL, 3, 0.3 + i as f32 * 0.1);
        blk.pw_w = make_mat(D_MODEL, D_MODEL, 0.5 + i as f32 * 0.1);
    }
    for (i, gru) in m.gru_layers.iter_mut().enumerate() {
        gru.w_ih = make_mat(3 * D_MODEL, D_MODEL, 0.7 + i as f32 * 0.1);
        gru.w_hh = make_mat(3 * D_MODEL, D_MODEL, 0.9 + i as f32 * 0.1);
    }
    m.head_action_w = make_mat(NUM_ACTIONS, D_MODEL, 1.1);
    m.head_bio_exit_w = make_mat(NUM_BIO_EXIT_LOGITS, D_MODEL, 1.2);
    m.head_guard_w = make_mat(NUM_GUARD_LOGITS, D_MODEL, 1.3);
    m
}

fn sample_index_json() -> &'static str {
    r#"{
      "entities": [
        {
          "entityId": "switch.living_main_light",
          "applianceId": "app_light_living",
          "name": "大厅灯",
          "aliases": ["客厅灯", "主灯"],
          "room": "大厅",
          "roomAliases": ["客厅", "起居室"],
          "domain": "switch",
          "semanticCategory": "light",
          "riskTier": "safe_fast",
          "controls": [
            { "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" }
          ]
        },
        {
          "entityId": "climate.bedroom_ac",
          "applianceId": "app_ac_bedroom",
          "name": "卧室空调",
          "aliases": ["空调"],
          "room": "卧室",
          "roomAliases": ["主卧"],
          "domain": "climate",
          "semanticCategory": "climate",
          "riskTier": "safe_fast",
          "controls": [
            { "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" },
            { "id": "target_temp", "kind": "range", "tier": "L1", "label": "温度", "min": 16, "max": 30, "step": 0.5, "unit": "°C" },
            { "id": "mode", "kind": "choice", "tier": "L1", "label": "模式", "options": [
              { "value": "Cool", "label": "Cool" },
              { "value": "Heat", "label": "Heat" },
              { "value": "Dry", "label": "Dry" }
            ]}
          ]
        },
        {
          "entityId": "light.bedroom_lamp",
          "applianceId": "app_lamp_bedroom",
          "name": "台灯",
          "aliases": ["台灯"],
          "room": "卧室",
          "domain": "light",
          "riskTier": "safe_fast",
          "controls": [{ "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" }]
        },
        {
          "entityId": "light.living_lamp",
          "applianceId": "app_lamp_living",
          "name": "台灯（大厅）",
          "aliases": ["台灯"],
          "room": "大厅",
          "domain": "light",
          "riskTier": "safe_fast",
          "controls": [{ "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" }]
        },
        {
          "entityId": "switch.fridge_balcony",
          "applianceId": "app_fridge",
          "name": "冰箱",
          "room": "天台",
          "domain": "switch",
          "riskTier": "guard_cloud",
          "controls": [{ "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" }]
        },
        {
          "entityId": "lock.front_door",
          "applianceId": "app_lock",
          "name": "门锁",
          "room": "玄关",
          "domain": "lock",
          "riskTier": "forbidden",
          "controls": [{ "id": "lock", "kind": "toggle", "tier": "L1", "label": "门锁" }]
        }
      ]
    }"#
}

fn synthetic_utt(action: ActionKind, reject_prob: f32, tokens: Vec<u16>) -> UtteranceOutput {
    let mut action_probs = [0.01f32; NUM_ACTIONS];
    action_probs[action as usize] = 0.91;
    let steps = tokens
        .iter()
        .map(|&token_id| TokenStepOutput {
            token_id,
            action_logits: [0.0; NUM_ACTIONS],
            bio_logits: [5.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            early_exit_prob: 0.05,
            reject_prob,
            guard_cat_probs: [0.02; NUM_GUARD_CATS],
        })
        .collect();
    UtteranceOutput {
        tokens,
        steps,
        action_kind: action,
        action_probs,
        max_reject_prob: reject_prob,
        guard_cat_max_probs: [0.02; NUM_GUARD_CATS],
        early_exit_triggered: false,
    }
}

#[test]
fn slfp_v2_roundtrip_and_crc32_fail_closed() {
    for mode in [QuantMode::F32, QuantMode::Int8] {
        let model = deterministic_model_v2(mode);
        let bytes = model.serialize_slfp_v2();
        assert_eq!(&bytes[0..4], b"SLFP");
        let loaded = SlfpModel::from_bytes(&bytes).expect("valid .slfp v2 must load");

        let toks = text_to_phonemes("打开客厅灯");
        assert!(!toks.is_empty());

        let mut s1 = SlfpStreamingState::new();
        let mut s2 = SlfpStreamingState::new();
        let mut last1 = None;
        let mut last2 = None;
        for &t in &toks {
            last1 = Some(model.step_token(&mut s1, t));
            last2 = Some(loaded.step_token(&mut s2, t));
        }
        let o1 = last1.unwrap();
        let o2 = last2.unwrap();
        for (a, b) in o1.action_logits.iter().zip(o2.action_logits.iter()) {
            assert!((a - b).abs() < 1e-5);
        }

        // Flip 1 bit in payload -> Fail-Closed Err
        let mut bad_payload = bytes.clone();
        let mid = bad_payload.len() / 2;
        bad_payload[mid] ^= 0x01;
        assert!(
            SlfpModel::from_bytes(&bad_payload)
                .unwrap_err()
                .contains("ERR_CRC32_MISMATCH")
        );

        // Flip magic -> Fail-Closed Err
        let mut bad_magic = bytes.clone();
        bad_magic[0] = b'X';
        assert!(
            SlfpModel::from_bytes(&bad_magic)
                .unwrap_err()
                .contains("ERR_BAD_MAGIC")
        );

        // Reject legacy v1 or unknown versions cleanly
        let mut bad_ver = bytes.clone();
        bad_ver[4] = 1;
        bad_ver[5] = 0;
        assert!(
            SlfpModel::from_bytes(&bad_ver)
                .unwrap_err()
                .contains("ERR_UNSUPPORTED_VERSION")
        );

        // Truncated -> Fail-Closed Err
        assert!(SlfpModel::from_bytes(&bytes[..28]).is_err());

        // Engine set_model_bytes Fail-Closed rejects bad model and clears active model
        let engine = FastPathEngine::new_empty();
        assert!(!engine.has_model());
        assert!(engine.set_model_bytes(&bad_payload).is_err());
        assert!(!engine.has_model());
        assert!(engine.set_model_bytes(&bytes).is_ok());
        assert!(engine.has_model());
        assert!(engine.set_model_bytes(&bad_payload).is_err());
        assert!(!engine.has_model());
    }
}

#[test]
fn bundled_slfp_v2_model_loads_cleanly() {
    assert!(
        bundled_fastpath_model().is_some(),
        "assets/fastpath/model.slfp should be bundled by build.rs"
    );
    let engine = FastPathEngine::new();
    assert!(
        engine.has_model(),
        "FastPathEngine::new() must load bundled SLFP v2 model.slfp cleanly: {:?}",
        engine.last_model_error()
    );
}

#[test]
fn simd_neon_and_scalar_dot_parity() {
    let a: Vec<f32> = (0..384).map(|i| ((i as f32) * 0.17).sin()).collect();
    let b: Vec<f32> = (0..384).map(|i| ((i as f32) * 0.29).cos()).collect();
    let d_fast = dot_f32(&a, &b);
    let d_scalar = dot_f32_scalar(&a, &b);
    assert!(
        (d_fast - d_scalar).abs() < 1e-4,
        "f32 dot mismatch: fast={d_fast} scalar={d_scalar}"
    );

    let ai8: Vec<i8> = (0..384).map(|i| ((i % 127) as i8) - 63).collect();
    let di_fast = dot_i8_f32(&ai8, &b);
    let di_scalar = dot_i8_f32_scalar(&ai8, &b);
    assert!(
        (di_fast - di_scalar).abs() < 1e-3,
        "i8*f32 dot mismatch: fast={di_fast} scalar={di_scalar}"
    );
}

#[test]
fn full_cjk_263_g2p_and_semi_global_alignment_never_dilutes_or_drops_chars() {
    // Previously dropped characters outside the 140-char table (碗, 晾, 婴, 薰, 柴, 炉, 影, 摩, 按)
    for phrase in [
        "森林雨声",
        "壁炉柴火声",
        "观影模式",
        "婴儿房加湿器",
        "阳台电动晾衣架",
        "书房香薰机",
        "按摩椅",
        "Redmi 智能电视 X 55",
    ] {
        let toks = text_to_phonemes(phrase);
        assert!(
            toks.len() >= 4,
            "phrase {phrase:?} must produce full 263-token phonemes, got {toks:?}"
        );
    }

    // Verify '按' is single syllable ("àn"), NOT duplicated ("an", "an")
    assert_eq!(text_to_phonemes("按"), vec![vocab_id("àn").unwrap()]);

    // Semi-global local alignment must score high even inside a long polite command sentence
    let long_cmd = text_to_phonemes("麻烦帮我把客厅的空气净化器调成睡眠模式吧");
    let dev = text_to_phonemes("空气净化器");
    let opt = text_to_phonemes("睡眠模式");
    assert!(
        semi_global_phoneme_match(&long_cmd, &dev) > 0.95,
        "semi-global match must not be diluted by surrounding command words"
    );
    assert!(
        semi_global_phoneme_match(&long_cmd, &opt) > 0.95,
        "choice option match must succeed inside full phoneme stream"
    );

    // Acoustic confusion cost: exact < tone-only < dialect fuzzy < unrelated
    let sh = SH_ID;
    let s = S_ID;
    let i2 = vocab_id("í").unwrap();
    let i4 = vocab_id("ì").unwrap();
    let a1 = vocab_id("ā").unwrap();
    assert_eq!(phoneme_sub_cost(i2, i2), 0.0);
    assert!(phoneme_sub_cost(i2, i4) < phoneme_sub_cost(sh, s));
    assert!(phoneme_sub_cost(sh, s) < phoneme_sub_cost(i2, a1));
}

#[test]
fn pure_audio_entity_matching_choice_options_cross_room_and_risk_tiers() {
    let idx = DynamicEntityIndex::compile_from_json(sample_index_json(), 1).unwrap();
    assert_eq!(idx.entities.len(), 6);

    // 1. Pure-audio (transcript_hint = None!) unambiguous room synonym ("客厅灯" -> "大厅灯")
    let utt_on = synthetic_utt(
        ActionKind::TurnOn,
        0.02,
        text_to_phonemes("帮我把客厅灯打开一下"),
    );
    let dec = evaluate_utterance_output(&utt_on, &idx, "u1", 0, 1, None);
    assert_eq!(dec.kind, FastPathDecisionKind::Hit);
    assert_eq!(dec.entity_id, "switch.living_main_light");
    assert_eq!(dec.value_json, "true");

    // 2. Pure-audio SetChoice ("把卧室空调切换为制冷模式", transcript_hint = None!) -> Hit with "Cool"!
    let utt_choice = synthetic_utt(
        ActionKind::SetChoice,
        0.02,
        text_to_phonemes("把卧室空调切换为制冷模式"),
    );
    let dec_choice = evaluate_utterance_output(&utt_choice, &idx, "u_choice", 0, 1, None);
    assert_eq!(dec_choice.kind, FastPathDecisionKind::Hit);
    assert_eq!(dec_choice.entity_id, "climate.bedroom_ac");
    assert_eq!(dec_choice.control_id, "mode");
    assert_eq!(dec_choice.value_json, "\"Cool\"");

    // 3. Cross-room same-name collision ("打开台灯" without room) -> Enrich (never guess)
    let utt_lamp = synthetic_utt(ActionKind::TurnOn, 0.02, text_to_phonemes("打开台灯"));
    let dec_amb = evaluate_utterance_output(&utt_lamp, &idx, "u2", 0, 1, None);
    assert_eq!(dec_amb.kind, FastPathDecisionKind::Enrich);
    assert!(dec_amb.reason.contains("ambiguous_candidates"));

    // 4. guard_cloud ("关闭天台冰箱") in pure audio -> Enrich (0% silent FastPath execution)
    let utt_off = synthetic_utt(ActionKind::TurnOff, 0.02, text_to_phonemes("关闭天台冰箱"));
    let dec_guard = evaluate_utterance_output(&utt_off, &idx, "u3", 0, 1, None);
    assert_eq!(dec_guard.kind, FastPathDecisionKind::Enrich);
    assert!(dec_guard.reason.contains("guard_cloud_entity"));

    // 5. forbidden ("打开玄关门锁") in pure audio -> Miss (blocked)
    let utt_lock = synthetic_utt(ActionKind::TurnOn, 0.02, text_to_phonemes("打开玄关门锁"));
    let dec_forbid = evaluate_utterance_output(&utt_lock, &idx, "u4", 0, 1, None);
    assert_eq!(dec_forbid.kind, FastPathDecisionKind::Miss);
    assert!(dec_forbid.reason.contains("forbidden_entity"));

    // 6. Hot-swap brand-new unseen plugin/device with ZERO retraining (pure audio!)
    let extended_json = r#"{"entities":[{"entityId":"switch.study_aroma","name":"书房香薰机","room":"书房","domain":"switch","riskTier":"safe_fast","controls":[{"id":"power","kind":"toggle","tier":"L1","label":"开关"}]}]}"#;
    let engine = FastPathEngine::new_empty();
    let v = engine.push_index_json(extended_json).unwrap();
    assert_eq!(v, 1);
    let snap = engine.index_snapshot();
    let utt_aroma = synthetic_utt(
        ActionKind::TurnOn,
        0.02,
        text_to_phonemes("帮我打开书房香薰机"),
    );
    let dec_unseen = evaluate_utterance_output(&utt_aroma, &snap, "u5", 0, 1, None);
    assert_eq!(dec_unseen.kind, FastPathDecisionKind::Hit);
    assert_eq!(dec_unseen.entity_id, "switch.study_aroma");
}

#[test]
fn tone_preserving_phoneme_numbers_shi_si_guard_and_strict_bounds() {
    // Text Chinese numbers
    assert_eq!(parse_chinese_number("二十六度半"), Some(26.5));
    assert_eq!(parse_chinese_number("三十"), Some(30.0));
    assert_eq!(parse_chinese_number("十四"), Some(14.0));
    assert_eq!(parse_chinese_number("四十"), Some(40.0));
    assert_eq!(parse_chinese_number("二档"), Some(2.0));
    assert_eq!(parse_chinese_number("百分之五十"), Some(50.0));

    // Pure-audio 263-token tone-marked phoneme numbers
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("把卧室空调调到二十六度半"), None).unwrap(),
        Some(26.5)
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("卧室台灯亮度调到十四"), None).unwrap(),
        Some(14.0)
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("卧室台灯亮度调到四十"), None).unwrap(),
        Some(40.0)
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("台灯亮度设为十"), None).unwrap(),
        Some(10.0)
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("台灯亮度设为四"), None).unwrap(),
        Some(4.0)
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("把亮度调到百分之五十"), None).unwrap(),
        Some(50.0)
    );

    // Contradictory sibilant/tone (`s + í` or `sh + ì`) in numeral context -> Fail-Closed ShiSiAmbiguity!
    let mut ambig_toks = text_to_phonemes("把卧室空调调到二十");
    ambig_toks.push(S_ID);
    ambig_toks.push(vocab_id("í").unwrap()); // contradictory `s` + 2nd tone `í`!
    ambig_toks.extend(text_to_phonemes("度"));
    assert!(parse_phoneme_number(&ambig_toks, None).is_err());

    let idx = DynamicEntityIndex::compile_from_json(sample_index_json(), 1).unwrap();
    let utt_ambig = synthetic_utt(ActionKind::SetRange, 0.02, ambig_toks);
    let dec = evaluate_utterance_output(&utt_ambig, &idx, "u_num", 0, 1, None);
    assert_eq!(dec.kind, FastPathDecisionKind::Enrich);
    assert!(dec.reason.contains("shi_si_ambiguity"));

    // Acoustic margin helper parity
    assert!(check_shi_si_margin(-0.2, -3.0, 0).is_ok());
    assert!(check_shi_si_margin(-1.1, -1.7, 0).is_err());

    // Strict range validation (never clamp)
    assert_eq!(validate_range_strict(26.5, 16.0, 30.0, 0.5), Ok(26.5));
    assert!(matches!(
        validate_range_strict(5.0, 16.0, 30.0, 0.5),
        Err(RangeValidationError::OutOfRange { .. })
    ));
    assert!(matches!(
        validate_range_strict(f64::NAN, 16.0, 30.0, 0.5),
        Err(RangeValidationError::NonFinite)
    ));

    // Out-of-range value in pure audio ("把卧室空调调到五度") -> Fail-Closed to Enrich
    let utt_oob = synthetic_utt(
        ActionKind::SetRange,
        0.02,
        text_to_phonemes("把卧室空调调到五度"),
    );
    let dec_oob = evaluate_utterance_output(&utt_oob, &idx, "u_oob", 0, 1, None);
    assert_eq!(dec_oob.kind, FastPathDecisionKind::Enrich);
    assert!(dec_oob.reason.contains("range_validation_failed"));
}

#[test]
fn dual_phoneme_and_text_guardrails_and_estop_anchor_and_generation_bump() {
    let cases = [
        ("别开客厅灯", GuardCategory::NegationRetraction),
        ("打开客厅灯算了别开了", GuardCategory::NegationRetraction),
        ("卧室空调多少度", GuardCategory::QuestionQuery),
        ("客厅灯开了吗", GuardCategory::QuestionQuery),
        ("如果太暗就开灯", GuardCategory::ConditionalCompound),
        ("查一下明天天气", GuardCategory::ChitchatCrossApp),
        ("把屏幕亮度调高", GuardCategory::MediaOsDomain),
        ("屋里有点冷", GuardCategory::HighRiskThermal),
        ("调到大概二十六度", GuardCategory::FuzzyEstimateOob),
    ];
    for (text, expected_cat) in cases {
        assert_eq!(
            check_text_guardrails(text).unwrap().category,
            expected_cat,
            "text guardrail mismatch for {text}"
        );
        assert_eq!(
            check_phoneme_guardrails(&text_to_phonemes(text))
                .unwrap_or_else(|| panic!("phoneme guardrail missed {text}"))
                .category,
            expected_cat,
            "phoneme guardrail mismatch for {text}"
        );
    }

    // Benign "别" compounds must pass BOTH text and phoneme guardrails
    for benign in [
        "把特别亮的客厅灯打开",
        "分别打开客厅灯",
        "区别对待",
        "告别",
        "个别情况",
        "辨别一下",
    ] {
        assert_eq!(check_text_guardrails(benign), None);
        assert_eq!(check_phoneme_guardrails(&text_to_phonemes(benign)), None);
    }

    // Regression checks for audit Finding #6: `室/机/那个 + 别开` and `别动+设备` must NEVER bypass
    for neg_bie in [
        "卧室别开灯",
        "浴室别开灯",
        "电视别关",
        "洗衣机别开",
        "咖啡机别开",
        "那个别打开",
        "别动客厅灯",
        "别动空调",
    ] {
        assert!(
            check_phoneme_guardrails(&text_to_phonemes(neg_bie)).is_some(),
            "phoneme negation guardrail must reject {neg_bie}"
        );
    }

    // E-stop anchor verifier in BOTH text AND pure-audio phoneme space
    // (including audit Finding #7 regressions: 听/听下/亭子/别动它/停不下来)
    for blocked in [
        "客厅",
        "大厅",
        "先别停",
        "把暂停键按一下",
        "去停车",
        "停顿一下",
        "停不下来",
        "听",
        "听下",
        "亭子",
        "别动它",
    ] {
        assert!(verify_estop_utterance(blocked).is_err());
        assert!(
            verify_estop_phonemes(&text_to_phonemes(blocked)).is_err(),
            "phoneme estop must reject {blocked}"
        );
    }
    for allowed in [
        "停",
        "停下",
        "停下来",
        "别动",
        "别动，停！",
        "紧急停止",
        "立刻停止",
    ] {
        assert!(verify_estop_utterance(allowed).is_ok());
        assert!(
            verify_estop_phonemes(&text_to_phonemes(allowed)).is_ok(),
            "phoneme estop must allow {allowed}"
        );
    }

    // 0ms clear_playback() + generation bump on emergency_stop (generation starts at 1, never 0!)
    let mut buffers = AudioBuffers::default();
    assert_eq!(buffers.generation, 1);
    buffers.playback.extend([100i16; 480]);
    buffers.pending_samples = 480;
    let gen0 = buffers.generation;
    buffers.push_fastpath_event(FastPathAudioEvent {
        kind: "emergency_stop".into(),
        utterance_id: "u_estop".into(),
        action_kind: "estop".into(),
        confidence: 0.99,
        reason: "estop_anchor_verified".into(),
        ..Default::default()
    });
    assert_eq!(buffers.pending_samples, 0);
    assert!(buffers.playback.is_empty());
    assert_eq!(buffers.generation, gen0 + 1);
    assert_eq!(buffers.fastpath_events.back().unwrap().generation, gen0 + 1);
}

#[test]
fn shared_wake_ring_16s_rewind_and_fastpath_hold_1000ms_and_media_dispatch() {
    let mut buffers = AudioBuffers::default();
    buffers.switch_mode(CaptureMode::KwsStandby);
    for _ in 0..8 {
        buffers.captured(&[0u8; 640]);
    }
    let mut pcm = Vec::with_capacity(640);
    for s in 0..320i16 {
        pcm.extend_from_slice(&(100 + s).to_le_bytes());
    }
    for _ in 0..10 {
        buffers.captured(&pcm);
    }
    let kws_end = buffers.captured_samples;
    buffers.switch_mode(CaptureMode::RealtimeCapture);
    assert_eq!(buffers.suppress_until_sample, kws_end);

    buffers.captured(&pcm);
    assert_eq!(buffers.capture.len(), 1);

    let rewind_from = kws_end.saturating_sub(4800);
    let pkts = buffers.wake_ring.take_mono_rewind_packets_20ms(rewind_from);
    assert!(pkts.len() >= 11);

    // FastPathHold holds packets, auto-releases at <= 1000ms, and marks fastpath_hold_timed_out
    buffers.capture.clear();
    buffers.fastpath_events.clear();
    buffers.set_fastpath_hold(true);
    assert!(!buffers.fastpath_hold_timed_out);
    for _ in 0..49 {
        buffers.captured(&pcm);
    }
    assert!(buffers.capture.is_empty());
    buffers.captured(&pcm);
    assert!(!buffers.fastpath_hold);
    assert!(buffers.fastpath_hold_timed_out);
    assert_eq!(buffers.capture.len(), 50);
    assert_eq!(
        buffers.fastpath_events.back().unwrap().kind,
        "fastpath_miss"
    );

    // MediaServices::call_audio_sync camelCase dispatch with SLFP v2 bytes
    let tmp = tempfile::tempdir().unwrap();
    let media =
        crate::runtime_host::services_media::MediaServices::new(tmp.path(), "macos").unwrap();
    let model_bytes = deterministic_model_v2(QuantMode::Int8).serialize_slfp_v2();
    let b64 = base64::engine::general_purpose::STANDARD.encode(&model_bytes);
    media
        .call_sync(
            "audio",
            "setFastpathModel",
            &serde_json::json!({ "bytesBase64": b64 }),
        )
        .unwrap();
    media
        .call_sync(
            "audio",
            "pushFastpathIndex",
            &serde_json::json!({ "indexJson": sample_index_json() }),
        )
        .unwrap();
    media
        .call_sync(
            "audio",
            "setFastpathHold",
            &serde_json::json!({ "enabled": true }),
        )
        .unwrap();
    assert!(
        media
            .call_sync("audio", "drainFastpathEvents", &serde_json::json!({}))
            .unwrap()
            .is_array()
    );
    assert!(
        media
            .call_sync(
                "audio",
                "takeWakeRewindPackets",
                &serde_json::json!({ "fromSample16k": 0 }),
            )
            .unwrap()
            .is_array()
    );
    media.close();
}

struct MockStreamingFrontend {
    scripted: Vec<u16>,
    cursor: usize,
}
impl MockStreamingFrontend {
    fn new(tokens: Vec<u16>) -> Self {
        Self {
            scripted: tokens,
            cursor: 0,
        }
    }
}
impl PhonemeFrontend for MockStreamingFrontend {
    fn accept_pcm16(&mut self, samples: &[i16]) -> Vec<u16> {
        if samples.is_empty() || self.cursor >= self.scripted.len() {
            return Vec::new();
        }
        let take = (self.scripted.len() - self.cursor).min(2);
        let out = self.scripted[self.cursor..self.cursor + take].to_vec();
        self.cursor += take;
        out
    }
    fn flush_and_reset(&mut self) -> Vec<u16> {
        let out = if self.cursor < self.scripted.len() {
            self.scripted[self.cursor..].to_vec()
        } else {
            Vec::new()
        };
        self.cursor = 0;
        out
    }
    fn reset(&mut self) {
        self.cursor = 0;
    }
}

#[test]
fn fastpath_worker_streaming_early_exit_and_post_wake_miss() {
    use std::time::Duration;

    let shared = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut buf = shared.lock().unwrap();
        buf.switch_mode(CaptureMode::KwsStandby);
        for _ in 0..8 {
            buf.captured(&[0u8; 640]);
        }
    }
    let active_shared = Arc::new(Mutex::new(shared.clone()));
    let engine = Arc::new(FastPathEngine::new_empty());
    let mock_fe = Box::new(MockStreamingFrontend::new(text_to_phonemes(
        "明天北京天气怎么样",
    )));
    let mut worker =
        FastPathWorker::start_with_frontend(active_shared.clone(), engine.clone(), Some(mock_fe))
            .unwrap();

    // 1. Post-wake eval with no model loaded -> immediate Fail-Open fastpath_miss with rewind cursor
    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..20 {
            buf.captured(&[0u8; 640]);
        }
        buf.fastpath_wake_signal = Some((1, 8000));
        buf.fastpath_notify.notify_one();
    }
    let mut got_wake_miss = None;
    for _ in 0..80 {
        let mut buf = shared.lock().unwrap();
        if let Some(ev) = buf.fastpath_events.pop_front() {
            got_wake_miss = Some(ev);
            break;
        }
        drop(buf);
        std::thread::sleep(Duration::from_millis(5));
    }
    let ev = got_wake_miss.expect("FastPathWorker must emit post-wake miss when model is absent");
    assert_eq!(ev.kind, "fastpath_miss");
    assert_eq!(ev.rewind_from_sample_16k, 8000 - 4800);

    // 2. Load deterministic SLFP v2 model with high early_exit bias -> releases FastPathHold on early exit
    let mut model = deterministic_model_v2(QuantMode::Int8);
    model.head_bio_exit_b[NUM_BIO_TAGS] = 6.0;
    engine.set_model_bytes(&model.serialize_slfp_v2()).unwrap();

    {
        let mut buf = shared.lock().unwrap();
        buf.switch_mode(CaptureMode::RealtimeCapture);
        buf.set_fastpath_hold(true);
    }

    let mut loud = Vec::with_capacity(1024);
    for i in 0..512 {
        let s = ((i as f32 * 0.25).sin() * 12_000.0) as i16;
        loud.extend_from_slice(&s.to_le_bytes());
    }
    {
        let mut buf = shared.lock().unwrap();
        for _ in 0..6 {
            buf.captured(&loud);
        }
    }

    let mut got_early_exit = None;
    for _ in 0..80 {
        let mut buf = shared.lock().unwrap();
        if let Some(ev) = buf.fastpath_events.pop_front() {
            got_early_exit = Some(ev);
            break;
        }
        drop(buf);
        std::thread::sleep(Duration::from_millis(5));
    }
    let ev2 = got_early_exit.expect("FastPathWorker must emit streaming early_exit event");
    assert_eq!(ev2.kind, "fastpath_miss");
    assert!(ev2.early_exit);
    {
        let buf = shared.lock().unwrap();
        assert!(!buf.fastpath_hold);
        assert!(!buf.capture.is_empty());
    }

    worker.stop(&shared, &active_shared);
}

#[test]
fn set_range_without_bounds_or_control_spec_fails_closed_to_enrich() {
    let idx = DynamicEntityIndex::compile_from_json(sample_index_json(), 1).unwrap();
    let utt_no_range_ctrl = synthetic_utt(
        ActionKind::SetRange,
        0.02,
        text_to_phonemes("客厅灯调到五十"),
    );
    let dec1 = evaluate_utterance_output(&utt_no_range_ctrl, &idx, "u_no_range_ctrl", 0, 1, None);
    assert_eq!(dec1.kind, FastPathDecisionKind::Enrich);
    assert_eq!(dec1.reason, "missing_compatible_control:set_range");

    let partial_json = r#"{
      "entities": [
        {
          "entityId": "light.study_dimmer",
          "name": "书房台灯",
          "room": "书房",
          "domain": "light",
          "riskTier": "safe_fast",
          "controls": [{ "id": "brightness", "kind": "range", "tier": "L1", "label": "亮度" }]
        },
        {
          "entityId": "fan.study_fan",
          "name": "书房风扇",
          "room": "书房",
          "domain": "fan",
          "riskTier": "safe_fast",
          "controls": [{ "id": "speed", "kind": "range", "tier": "L1", "label": "风速", "min": 1 }]
        }
      ]
    }"#;
    let partial_idx = DynamicEntityIndex::compile_from_json(partial_json, 2).unwrap();

    let utt_no_bounds = synthetic_utt(
        ActionKind::SetRange,
        0.02,
        text_to_phonemes("书房台灯调到五十"),
    );
    let dec2 = evaluate_utterance_output(&utt_no_bounds, &partial_idx, "u_no_bounds", 0, 1, None);
    assert_eq!(dec2.kind, FastPathDecisionKind::Enrich);
    assert_eq!(dec2.reason, "missing_range_spec");

    let utt_missing_max = synthetic_utt(
        ActionKind::SetRange,
        0.02,
        text_to_phonemes("书房风扇调到三档"),
    );
    let dec3 =
        evaluate_utterance_output(&utt_missing_max, &partial_idx, "u_missing_max", 0, 1, None);
    assert_eq!(dec3.kind, FastPathDecisionKind::Enrich);
    assert_eq!(dec3.reason, "missing_range_spec");
}

#[test]
fn standby_restart_fastpath_notify_unblocks_retired_worker() {
    use std::time::Duration;

    let prev_shared = Arc::new(Mutex::new(AudioBuffers::default()));
    let active_shared = Arc::new(Mutex::new(prev_shared.clone()));
    let engine = Arc::new(FastPathEngine::new_empty());
    let mut worker =
        FastPathWorker::start_with_frontend(active_shared.clone(), engine, None).unwrap();

    std::thread::sleep(Duration::from_millis(20));

    let new_shared = Arc::new(Mutex::new(AudioBuffers::default()));
    {
        let mut active = active_shared.lock().unwrap();
        *active = new_shared.clone();
    }
    {
        let mut prev = prev_shared.lock().unwrap();
        prev.retired = true;
        prev.kws_notify.notify_all();
        prev.gate_notify.notify_all();
        prev.fastpath_notify.notify_all();
    }

    {
        let mut next = new_shared.lock().unwrap();
        next.fastpath_wake_signal = Some((2, 9600));
        next.fastpath_notify.notify_one();
    }

    let mut got_ev = None;
    for _ in 0..80 {
        let mut next = new_shared.lock().unwrap();
        if let Some(ev) = next.fastpath_events.pop_front() {
            got_ev = Some(ev);
            break;
        }
        drop(next);
        std::thread::sleep(Duration::from_millis(5));
    }
    let ev =
        got_ev.expect("FastPathWorker must wake from retired prev_shared and process new_shared");
    assert_eq!(ev.kind, "fastpath_miss");
    assert!(ev.utterance_id.starts_with("wake-2-"));

    worker.stop(&new_shared, &active_shared);
}

#[test]
fn audit_regressions_numbers_same_room_ambiguity_and_bundled_model_safety() {
    // Finding #10: "百分之五" -> 5.0 (NOT 100.0), model digits never hijack target values,
    // and phoneme parser never false-alarms on "湿度五十", "卧室二十六度", or trailing "档位".
    assert_eq!(parse_chinese_number("把台灯亮度调到百分之五"), Some(5.0));
    assert_eq!(
        parse_chinese_number("把空气净化器 4 Lite 亮度调到 50"),
        Some(50.0)
    );
    assert_eq!(
        parse_chinese_number("把米家净化器 4 调到二十六度"),
        Some(26.0)
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("加湿器湿度五十"), None),
        Ok(Some(50.0))
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("卧室二十六度"), None),
        Ok(Some(26.0))
    );
    assert_eq!(
        parse_phoneme_number(&text_to_phonemes("把风扇调到三档位"), None),
        Ok(Some(3.0))
    );

    // Finding #11: Same-room identical-alias devices MUST trigger ambiguous -> Enrich
    let same_room_json = r#"{
      "entities": [
        {
          "entityId": "light.living_lamp_a",
          "name": "客厅台灯A",
          "aliases": ["台灯", "客厅台灯"],
          "room": "客厅",
          "domain": "light",
          "riskTier": "safe_fast",
          "controls": [{ "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" }]
        },
        {
          "entityId": "light.living_lamp_b",
          "name": "客厅台灯B",
          "aliases": ["台灯", "客厅台灯"],
          "room": "客厅",
          "domain": "light",
          "riskTier": "safe_fast",
          "controls": [{ "id": "power", "kind": "toggle", "tier": "L1", "label": "开关" }]
        }
      ]
    }"#;
    let sr_idx = DynamicEntityIndex::compile_from_json(same_room_json, 1).unwrap();
    let sr_utt = synthetic_utt(ActionKind::TurnOn, 0.01, text_to_phonemes("打开客厅台灯"));
    let sr_dec = evaluate_utterance_output(&sr_utt, &sr_idx, "u_same_room", 0, 1, None);
    assert_eq!(sr_dec.kind, FastPathDecisionKind::Enrich);
    assert!(sr_dec.reason.contains("ambiguous"));

    // Finding #8 & #9: With bundled real SLFP v2 weights, "打开客厅灯" MUST Hit (no intermediate
    // prefix spike false rejection) and "把全屋冰箱全关了" MUST NEVER Hit (high-risk RoomBatch guard).
    let engine = FastPathEngine::new();
    if engine.has_model() {
        engine.push_index_json(sample_index_json()).unwrap();
        let d_ok =
            engine.evaluate_phonemes(&text_to_phonemes("打开客厅灯"), "u_keting", 0, 1, None);
        assert_eq!(
            d_ok.kind,
            FastPathDecisionKind::Hit,
            "打开客厅灯 must Hit (got {:?}: {})",
            d_ok.kind,
            d_ok.reason
        );
        assert_eq!(d_ok.entity_id, "switch.living_main_light");

        let d_fridge = engine.evaluate_phonemes(
            &text_to_phonemes("把全屋冰箱全关了"),
            "u_fridge_batch",
            0,
            1,
            None,
        );
        assert_ne!(
            d_fridge.kind,
            FastPathDecisionKind::Hit,
            "RoomBatch on high-risk 冰箱 must NEVER Hit"
        );
    }
}

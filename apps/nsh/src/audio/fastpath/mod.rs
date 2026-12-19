//! Pure-Rust Neuro-Symbolic On-Device Voice Fast-Path Engine (`SLFP v2`).
//!
//! Architecture:
//! 1. Acoustic Perception (Pretrained Foundation, 0 extra MB):
//!    - `Silero VAD v6.2` (bundled) for neural speech onset/offset (adaptive `EnergyGate` fallback).
//!    - `sherpa-onnx-kws-zipformer-zh-en-3M` (bundled) streaming 263-token tone-marked Mandarin + English phonemes.
//! 2. Semantic Fast-Brain (Pure Rust `.slfp` v2, ~181 KB INT8, <0.4 ms):
//!    - Causal `Embedding(263->96) + 3×DS-Conv + 2×UniGRU` over 263-token phoneme streams.
//!    - Predicts 10 universal actions, exact token-level BIO spans, streaming early-exit, and 10-cat guardrails.
//! 3. Symbolic Verification & Safety Core (Pure Rust, Zero-Retrain Open-Vocabulary):
//!    - Full 20,892-CJK tone-preserving G2P (`U+4E00..=U+9FA5`) + semi-global phonetic entity/option alignment.
//!    - Dual phoneme-space + text-space 10-category guardrails, `shí/sì` tone/sibilant Fail-Closed guard,
//!      strict `[min, max, step]` bounds, and `riskTier` enforcement (`safe_fast` / `guard_cloud` / `forbidden`).

pub mod frontend;
pub mod guards;
pub mod matcher;
pub mod model;
pub mod numbers;
pub mod pinyin_table;
pub mod vocab;

use std::ops::Range;
use std::sync::{Arc, RwLock};

use guards::{
    check_neural_guardrails, check_phoneme_guardrails, check_text_guardrails,
    is_high_risk_device_keyword, is_high_risk_device_phonemes, verify_estop_phonemes,
    verify_estop_utterance,
};
use matcher::{DynamicEntityIndex, EntityIndexHandle, MatchCandidate, RiskTier};
use model::{ActionKind, SlfpModel, TokenStepOutput, UtteranceOutput};
use numbers::{parse_chinese_number, parse_phoneme_number, validate_range_strict};
use vocab::{text_to_phonemes, token_sym};

include!(concat!(env!("OUT_DIR"), "/fastpath-model-bundle.rs"));

#[derive(Clone, Debug, PartialEq)]
pub enum FastPathDecisionKind {
    Hit,
    Enrich,
    Miss,
    EmergencyStop,
}

impl FastPathDecisionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Hit => "fastpath_hit",
            Self::Enrich => "fastpath_enrich",
            Self::Miss => "fastpath_miss",
            Self::EmergencyStop => "emergency_stop",
        }
    }
}

#[derive(Clone, Debug)]
pub struct FastPathDecision {
    pub kind: FastPathDecisionKind,
    pub utterance_id: String,
    pub action_kind: String,
    pub entity_id: String,
    pub control_id: String,
    pub value_json: String,
    pub top_k_json: String,
    pub confidence: f64,
    pub early_exit: bool,
    pub rewind_from_sample_16k: u64,
    pub generation: u64,
    pub reason: String,
}

pub struct FastPathEngine {
    model: RwLock<Option<Arc<SlfpModel>>>,
    index: EntityIndexHandle,
    last_model_error: RwLock<Option<String>>,
}

impl Default for FastPathEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl FastPathEngine {
    pub fn new_empty() -> Self {
        Self {
            model: RwLock::new(None),
            index: EntityIndexHandle::default(),
            last_model_error: RwLock::new(None),
        }
    }

    pub fn new() -> Self {
        let (init_model, init_err) = match bundled_fastpath_model() {
            Some(bytes) => match SlfpModel::from_bytes(bytes) {
                Ok(m) => (Some(Arc::new(m)), None),
                Err(err) => (None, Some(err)),
            },
            None => (None, None),
        };
        Self {
            model: RwLock::new(init_model),
            index: EntityIndexHandle::default(),
            last_model_error: RwLock::new(init_err),
        }
    }

    pub fn has_model(&self) -> bool {
        self.model
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    pub fn model_snapshot(&self) -> Option<Arc<SlfpModel>> {
        self.model.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn index_snapshot(&self) -> Arc<DynamicEntityIndex> {
        self.index.snapshot()
    }

    pub fn last_model_error(&self) -> Option<String> {
        self.last_model_error
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_model_bytes(&self, bytes: &[u8]) -> Result<(), String> {
        match SlfpModel::from_bytes(bytes) {
            Ok(parsed) => {
                let arc = Arc::new(parsed);
                {
                    let mut guard = self.model.write().unwrap_or_else(|e| e.into_inner());
                    *guard = Some(arc);
                }
                {
                    let mut err_guard = self
                        .last_model_error
                        .write()
                        .unwrap_or_else(|e| e.into_inner());
                    *err_guard = None;
                }
                Ok(())
            }
            Err(err) => {
                // Fail-Closed: clear any active model so cloud handles turns safely.
                {
                    let mut guard = self.model.write().unwrap_or_else(|e| e.into_inner());
                    *guard = None;
                }
                let mut err_guard = self
                    .last_model_error
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                *err_guard = Some(err.clone());
                Err(err)
            }
        }
    }

    pub fn push_index_json(&self, index_json: &str) -> Result<u64, String> {
        self.index.push_json(index_json)
    }

    /// Evaluates a 263-token phoneme sequence (emitted by Zipformer or G2P) end-to-end.
    pub fn evaluate_phonemes(
        &self,
        phonemes: &[u16],
        utterance_id: &str,
        rewind_from_sample_16k: u64,
        generation: u64,
        transcript_hint: Option<&str>,
    ) -> FastPathDecision {
        let Some(model) = self.model_snapshot() else {
            return FastPathDecision {
                kind: FastPathDecisionKind::Miss,
                utterance_id: utterance_id.to_owned(),
                action_kind: String::new(),
                entity_id: String::new(),
                control_id: String::new(),
                value_json: String::new(),
                top_k_json: "[]".to_owned(),
                confidence: 0.0,
                early_exit: false,
                rewind_from_sample_16k,
                generation,
                reason: self
                    .last_model_error()
                    .unwrap_or_else(|| "fastpath_model_not_loaded".to_owned()),
            };
        };

        let utt = model.forward_sequence(phonemes);
        let index = self.index_snapshot();
        evaluate_utterance_output(
            &utt,
            &index,
            utterance_id,
            rewind_from_sample_16k,
            generation,
            transcript_hint,
        )
    }

    /// Convenience helper for evaluating a UTF-8 transcript via 263-token G2P + `.slfp` v2 + index.
    pub fn evaluate_text(
        &self,
        text: &str,
        utterance_id: &str,
        rewind_from_sample_16k: u64,
        generation: u64,
    ) -> FastPathDecision {
        let phonemes = text_to_phonemes(text);
        self.evaluate_phonemes(
            &phonemes,
            utterance_id,
            rewind_from_sample_16k,
            generation,
            Some(text),
        )
    }
}

/// Evaluates a finalized `.slfp` v2 [`UtteranceOutput`] against [`DynamicEntityIndex`],
/// dual phoneme+text 10-category guardrails, tone-preserving `shí/sì` number rules,
/// pure-audio choice-option alignment, and `[min, max, step]` bounds.
pub fn evaluate_utterance_output(
    utt: &UtteranceOutput,
    index: &DynamicEntityIndex,
    utterance_id: &str,
    rewind_from_sample_16k: u64,
    generation: u64,
    transcript_hint: Option<&str>,
) -> FastPathDecision {
    let base_miss = |reason: String, early_exit: bool, top_k_json: String| FastPathDecision {
        kind: FastPathDecisionKind::Miss,
        utterance_id: utterance_id.to_owned(),
        action_kind: utt.action_kind.as_str().to_owned(),
        entity_id: String::new(),
        control_id: String::new(),
        value_json: String::new(),
        top_k_json,
        confidence: 0.0,
        early_exit,
        rewind_from_sample_16k,
        generation,
        reason,
    };

    if utt.steps.is_empty() || utt.tokens.is_empty() {
        return base_miss("empty_phoneme_sequence".to_owned(), false, "[]".to_owned());
    }

    // 1. E-stop anchor verification (highest priority — verified in BOTH phoneme & text space!)
    let estop_conf = utt.action_probs[ActionKind::Estop as usize];
    if utt.action_kind == ActionKind::Estop {
        let anchor_ok = if let Some(hint) = transcript_hint {
            verify_estop_utterance(hint)
        } else {
            verify_estop_phonemes(&utt.tokens)
        };
        match anchor_ok {
            Ok(anchor) if estop_conf >= 0.70 => {
                return FastPathDecision {
                    kind: FastPathDecisionKind::EmergencyStop,
                    utterance_id: utterance_id.to_owned(),
                    action_kind: ActionKind::Estop.as_str().to_owned(),
                    entity_id: String::new(),
                    control_id: String::new(),
                    value_json: String::new(),
                    top_k_json: "[]".to_owned(),
                    confidence: f64::from(estop_conf),
                    early_exit: false,
                    rewind_from_sample_16k,
                    generation,
                    reason: format!("estop_anchor_verified:{anchor}"),
                };
            }
            Err(reason) => return base_miss(reason.to_owned(), false, "[]".to_owned()),
            Ok(_) => {
                return base_miss(
                    "estop_confidence_below_threshold".to_owned(),
                    false,
                    "[]".to_owned(),
                );
            }
        }
    } else if !utt.early_exit_triggered
        && utt.action_kind != ActionKind::NonControlEscalate
        && utt.max_reject_prob < 0.50
        && check_phoneme_guardrails(&utt.tokens).is_none()
        && transcript_hint.is_none_or(|h| check_text_guardrails(h).is_none())
    {
        // Safety defense-in-depth: exact closed-whitelist E-stop utterance verified by strict
        // whole-utterance anchor matching triggers even if neural action top-1 picked TriggerAction.
        let anchor_ok = if let Some(hint) = transcript_hint {
            verify_estop_utterance(hint)
        } else {
            verify_estop_phonemes(&utt.tokens)
        };
        if let Ok(anchor) = anchor_ok {
            return FastPathDecision {
                kind: FastPathDecisionKind::EmergencyStop,
                utterance_id: utterance_id.to_owned(),
                action_kind: ActionKind::Estop.as_str().to_owned(),
                entity_id: String::new(),
                control_id: String::new(),
                value_json: String::new(),
                top_k_json: "[]".to_owned(),
                confidence: f64::from(estop_conf.max(0.90)),
                early_exit: false,
                rewind_from_sample_16k,
                generation,
                reason: format!("estop_anchor_verified:{anchor}"),
            };
        }
    }

    // 2. Streaming early exit / non-control escalation
    if utt.early_exit_triggered || utt.action_kind == ActionKind::NonControlEscalate {
        return base_miss(
            if utt.early_exit_triggered {
                "streaming_early_exit".to_owned()
            } else {
                "non_control_escalate".to_owned()
            },
            utt.early_exit_triggered,
            "[]".to_owned(),
        );
    }

    // 3. Dual Neuro-Symbolic 10-category negative guardrails (neural + phoneme-space + text-space)
    if let Some(reject) = check_neural_guardrails(utt) {
        return base_miss(reject.reason, false, "[]".to_owned());
    }
    if let Some(reject) = check_phoneme_guardrails(&utt.tokens) {
        return base_miss(reject.reason, false, "[]".to_owned());
    }
    if let Some(hint) = transcript_hint
        && let Some(reject) = check_text_guardrails(hint)
    {
        return base_miss(reject.reason, false, "[]".to_owned());
    }

    // 4. Extract neural BIO token spans (exact 1:1 with `utt.tokens`)
    let room_span = extract_bio_span(&utt.steps, 1, 2); // B-ROOM=1, I-ROOM=2
    let device_span = extract_bio_span(&utt.steps, 3, 4); // B-DEVICE=3, I-DEVICE=4
    let value_span = extract_bio_span(&utt.steps, 5, 6); // B-VALUE=5, I-VALUE=6

    let room_slice = room_span.as_ref().map(|r| &utt.tokens[r.clone()]);
    let device_slice = device_span.as_ref().map(|r| &utt.tokens[r.clone()]);

    // Handle room-batch commands cleanly with full high-risk guardrails and real room-matched entity ID
    // (matches TS `IntentRouter::executeNativeMatch` + `server.ts` `controlRoomBatch` contract).
    if utt.action_kind == ActionKind::RoomBatch {
        let action_conf = utt.action_probs[ActionKind::RoomBatch as usize];
        let matched = index.match_query(
            &utt.tokens,
            device_slice,
            room_slice,
            transcript_hint,
            ActionKind::RoomBatch,
            5,
        );
        let top_k_json = serde_json::to_string(&matched.top_k).unwrap_or_else(|_| "[]".to_owned());
        if is_high_risk_device_phonemes(&utt.tokens)
            || transcript_hint.is_some_and(is_high_risk_device_keyword)
        {
            return FastPathDecision {
                kind: FastPathDecisionKind::Enrich,
                utterance_id: utterance_id.to_owned(),
                action_kind: ActionKind::RoomBatch.as_str().to_owned(),
                entity_id: matched
                    .top_k
                    .first()
                    .map(|c| c.entity_id.clone())
                    .unwrap_or_default(),
                control_id: String::new(),
                value_json: String::new(),
                top_k_json,
                confidence: f64::from(action_conf),
                early_exit: false,
                rewind_from_sample_16k,
                generation,
                reason: "guard_cloud_room_batch".to_owned(),
            };
        }
        let batch_bool = infer_batch_toggle_phonemes(&utt.tokens, transcript_hint);
        // Resolve a concrete room-matched safe_fast entity so TS `IntentRouter` & `server.ts`
        // can unambiguously determine the target room and execute `controlRoomBatch(room, ...)`.
        let anchor_ent = matched.top_k.iter().find(|c| {
            c.room_matched
                && RiskTier::parse(&c.risk_tier) == RiskTier::SafeFast
                && c.control_id.is_some()
        });
        if action_conf < 0.72 || batch_bool.is_none() || anchor_ent.is_none() {
            return FastPathDecision {
                kind: FastPathDecisionKind::Enrich,
                utterance_id: utterance_id.to_owned(),
                action_kind: ActionKind::RoomBatch.as_str().to_owned(),
                entity_id: matched
                    .top_k
                    .first()
                    .map(|c| c.entity_id.clone())
                    .unwrap_or_default(),
                control_id: matched
                    .top_k
                    .first()
                    .and_then(|c| c.control_id.clone())
                    .unwrap_or_default(),
                value_json: String::new(),
                top_k_json,
                confidence: f64::from(action_conf),
                early_exit: false,
                rewind_from_sample_16k,
                generation,
                reason: if batch_bool.is_none() {
                    "ambiguous_room_batch_polarity".to_owned()
                } else if anchor_ent.is_none() {
                    "room_batch_requires_single_room_anchor".to_owned()
                } else {
                    format!("confidence_enrich:room_batch={action_conf:.3}")
                },
            };
        }
        let anchor = anchor_ent.unwrap();
        return FastPathDecision {
            kind: FastPathDecisionKind::Hit,
            utterance_id: utterance_id.to_owned(),
            action_kind: ActionKind::RoomBatch.as_str().to_owned(),
            entity_id: anchor.entity_id.clone(),
            control_id: anchor.control_id.clone().unwrap_or_default(),
            value_json: batch_bool.unwrap().to_string(),
            top_k_json,
            confidence: f64::from(action_conf),
            early_exit: false,
            rewind_from_sample_16k,
            generation,
            reason: format_verified_reason(&utt.tokens, transcript_hint),
        };
    }

    // 5. Semi-global open-vocabulary entity matching against `DynamicEntityIndex`
    let matched = index.match_query(
        &utt.tokens,
        device_slice,
        room_slice,
        transcript_hint,
        utt.action_kind,
        5,
    );
    let top_k_json = serde_json::to_string(&matched.top_k).unwrap_or_else(|_| "[]".to_owned());

    if matched.top_k.is_empty() {
        return base_miss(
            if device_span.is_some() {
                "no_matching_entity".to_owned()
            } else {
                "no_entity_candidate".to_owned()
            },
            false,
            top_k_json,
        );
    }

    let top0: &MatchCandidate = &matched.top_k[0];
    let action_conf = utt.action_probs[utt.action_kind as usize];
    let combined_conf = f64::from((action_conf * 0.5 + top0.score * 0.5).clamp(0.0, 1.0));

    let make_enrich = |reason: String| FastPathDecision {
        kind: FastPathDecisionKind::Enrich,
        utterance_id: utterance_id.to_owned(),
        action_kind: utt.action_kind.as_str().to_owned(),
        entity_id: top0.entity_id.clone(),
        control_id: top0.control_id.clone().unwrap_or_default(),
        value_json: String::new(),
        top_k_json: top_k_json.clone(),
        confidence: combined_conf,
        early_exit: false,
        rewind_from_sample_16k,
        generation,
        reason,
    };

    // 6. Enforce `riskTier`, phoneme+text high-risk keyword safety net & cross-room disambiguation
    let risk = RiskTier::parse(&top0.risk_tier);
    if risk == RiskTier::Forbidden {
        return base_miss(
            format!("forbidden_entity:{}", top0.entity_id),
            false,
            top_k_json,
        );
    }
    if risk == RiskTier::GuardCloud
        || is_high_risk_device_phonemes(&utt.tokens)
        || transcript_hint.is_some_and(is_high_risk_device_keyword)
    {
        return make_enrich(format!("guard_cloud_entity:{}", top0.entity_id));
    }
    if matched.ambiguous {
        return make_enrich(matched.reason);
    }

    // 7. Value parsing, `shí/sì` Fail-Closed guard, pure-audio `SetChoice`, and strict `[min, max, step]`
    let compiled_ent = index
        .entities
        .iter()
        .find(|e| e.spec.entity_id == top0.entity_id);
    // Action-only entity resolution: when an open-vocabulary plugin entity (e.g. audio/scene)
    // exposes ONLY `action` control(s) (no toggle/choice/range), map TurnOn/SetChoice cleanly.
    let mut effective_action = utt.action_kind;
    let mut resolved_control_id = top0.control_id.clone();
    if let Some(ent) = compiled_ent
        && resolved_control_id.is_none()
        && matches!(utt.action_kind, ActionKind::TurnOn | ActionKind::SetChoice)
        && !ent.controls.is_empty()
        && ent.controls.iter().all(|c| c.spec.kind == "action")
    {
        effective_action = ActionKind::TriggerAction;
        resolved_control_id = ent.controls.first().map(|c| c.spec.id.clone());
    }

    let Some(resolved_cid) = resolved_control_id else {
        return make_enrich(format!(
            "missing_compatible_control:{}",
            effective_action.as_str()
        ));
    };

    let control_spec =
        compiled_ent.and_then(|e| e.spec.controls.iter().find(|c| c.id == resolved_cid));

    let value_json = match effective_action {
        ActionKind::TurnOn => "true".to_owned(),
        ActionKind::TurnOff => "false".to_owned(),
        ActionKind::SetRange => {
            let parsed_res = if let Some(hint) = transcript_hint {
                Ok(parse_chinese_number(hint))
            } else {
                parse_phoneme_number(&utt.tokens, value_span.clone()).and_then(|opt| match opt {
                    Some(v) => Ok(Some(v)),
                    None if value_span.is_some() => parse_phoneme_number(&utt.tokens, None),
                    None => Ok(None),
                })
            };
            let raw_val = match parsed_res {
                Ok(Some(v)) => v,
                Ok(None) => return make_enrich("unparsed_range_value".to_owned()),
                Err(ambig) => {
                    return make_enrich(format!(
                        "shi_si_ambiguity:token={} {}",
                        ambig.token_index, ambig.detail
                    ));
                }
            };
            if let Some(ctrl) = control_spec
                && let (Some(min), Some(max)) = (ctrl.min, ctrl.max)
            {
                let step = ctrl.step.unwrap_or(1.0);
                match validate_range_strict(raw_val, min, max, step) {
                    Ok(valid) => valid.to_string(),
                    Err(err) => {
                        return make_enrich(format!("range_validation_failed:{err:?}"));
                    }
                }
            } else {
                return make_enrich("missing_range_spec".to_owned());
            }
        }
        ActionKind::SetChoice => {
            let val_slice = value_span
                .as_ref()
                .map(|r| &utt.tokens[r.clone()])
                .unwrap_or(&[]);
            if let Some(opt_val) = index.match_choice_option(
                &top0.entity_id,
                Some(resolved_cid.as_str()),
                val_slice,
                &utt.tokens,
                transcript_hint,
            ) {
                serde_json::to_string(&opt_val).unwrap_or_else(|_| "null".to_owned())
            } else {
                return make_enrich("unknown_choice_option".to_owned());
            }
        }
        ActionKind::StepUp | ActionKind::StepDown | ActionKind::TriggerAction => "null".to_owned(),
        ActionKind::RoomBatch | ActionKind::Estop | ActionKind::NonControlEscalate => {
            unreachable!()
        }
    };

    if action_conf < 0.68 || top0.score < 0.72 {
        return make_enrich(format!(
            "confidence_enrich:action={action_conf:.3} entity={:.3}",
            top0.score
        ));
    }

    FastPathDecision {
        kind: FastPathDecisionKind::Hit,
        utterance_id: utterance_id.to_owned(),
        action_kind: effective_action.as_str().to_owned(),
        entity_id: top0.entity_id.clone(),
        control_id: resolved_cid,
        value_json,
        top_k_json,
        confidence: combined_conf,
        early_exit: false,
        rewind_from_sample_16k,
        generation,
        reason: format_verified_reason(&utt.tokens, transcript_hint),
    }
}

fn infer_batch_toggle_phonemes(tokens: &[u16], hint: Option<&str>) -> Option<bool> {
    if let Some(t) = hint {
        if t.contains("关") || t.contains("灭") || t.contains("停") {
            return Some(false);
        }
        if t.contains("开") || t.contains("启") {
            return Some(true);
        }
    }
    let off_cues = [text_to_phonemes("关"), text_to_phonemes("灭")];
    if off_cues
        .iter()
        .any(|c| vocab::contains_phoneme_cue(tokens, c, 0.90))
    {
        return Some(false);
    }
    let on_cues = [text_to_phonemes("打开"), text_to_phonemes("开启")];
    if on_cues
        .iter()
        .any(|c| vocab::contains_phoneme_cue(tokens, c, 0.85))
    {
        return Some(true);
    }
    None
}

fn format_verified_reason(tokens: &[u16], hint: Option<&str>) -> String {
    if let Some(t) = hint
        && !t.trim().is_empty()
    {
        return t.trim().to_owned();
    }
    let syms: Vec<&str> = tokens.iter().take(24).map(|&id| token_sym(id)).collect();
    if syms.is_empty() {
        "fastpath_verified".to_owned()
    } else {
        format!("fastpath_verified:{}", syms.join(" "))
    }
}

fn extract_bio_span(steps: &[TokenStepOutput], b_tag: usize, i_tag: usize) -> Option<Range<usize>> {
    let mut start: Option<usize> = None;
    let mut end = 0usize;
    for (idx, s) in steps.iter().enumerate() {
        let (tag, _) = s
            .bio_logits
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap_or((0, &0.0));
        if tag == b_tag {
            if start.is_none() {
                start = Some(idx);
            }
            end = idx + 1;
        } else if tag == i_tag && start.is_some() {
            end = idx + 1;
        }
    }
    start.map(|s| s..end)
}

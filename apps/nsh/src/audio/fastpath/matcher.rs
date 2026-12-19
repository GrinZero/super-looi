//! Decoupled hot-compiled open-vocabulary entity/option index with full 20,892-CJK tone-preserving
//! G2P, semi-global local phonetic alignment (zero sentence-length dilution), pure-audio control &
//! choice-option resolution, cross-room disambiguation, and `riskTier` enforcement.

use serde::{Deserialize, Serialize};
use std::sync::{Arc, RwLock};

use super::model::ActionKind;
use super::vocab::{
    contains_phoneme_cue, global_phoneme_similarity, semi_global_phoneme_match, text_to_phonemes,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskTier {
    SafeFast,
    GuardCloud,
    Forbidden,
}

impl Default for RiskTier {
    fn default() -> Self {
        Self::GuardCloud
    }
}

impl RiskTier {
    pub fn parse(s: &str) -> Self {
        match s {
            "safe_fast" => Self::SafeFast,
            "forbidden" => Self::Forbidden,
            _ => Self::GuardCloud,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::SafeFast => "safe_fast",
            Self::GuardCloud => "guard_cloud",
            Self::Forbidden => "forbidden",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlOptionSpec {
    pub value: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastPathControlSpec {
    pub id: String,
    pub kind: String, // "toggle" | "range" | "choice" | "action" | "metric"
    #[serde(default = "default_tier")]
    pub tier: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub unit: Option<String>,
    #[serde(default)]
    pub options: Vec<ControlOptionSpec>,
}

fn default_tier() -> String {
    "L1".to_owned()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastPathEntitySpec {
    pub entity_id: String,
    pub appliance_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub room: Option<String>,
    #[serde(default)]
    pub room_aliases: Vec<String>,
    #[serde(default)]
    pub domain: String,
    pub semantic_category: Option<String>,
    #[serde(default = "default_risk_tier")]
    pub risk_tier: String,
    #[serde(default)]
    pub controls: Vec<FastPathControlSpec>,
}

fn default_risk_tier() -> String {
    "guard_cloud".to_owned()
}

#[derive(Clone, Debug)]
pub struct CompiledOption {
    pub value: String,
    pub label: String,
    pub phrase_texts: Vec<String>,
    pub phrase_phonemes: Vec<Vec<u16>>,
}

#[derive(Clone, Debug)]
pub struct CompiledControl {
    pub spec: FastPathControlSpec,
    pub cue_phonemes: Vec<Vec<u16>>,
    pub options: Vec<CompiledOption>,
}

#[derive(Clone, Debug)]
pub struct CompiledAlias {
    pub text: String,
    pub phonemes: Vec<u16>,
    pub has_embedded_room: bool,
}

#[derive(Clone, Debug)]
pub struct CompiledEntity {
    pub spec: FastPathEntitySpec,
    pub risk_tier: RiskTier,
    pub room_normalized: String,
    pub room_variants: Vec<String>,
    pub room_phonemes: Vec<Vec<u16>>,
    pub aliases: Vec<CompiledAlias>,
    pub controls: Vec<CompiledControl>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchCandidate {
    pub entity_id: String,
    pub appliance_id: Option<String>,
    pub name: String,
    pub room: Option<String>,
    pub domain: String,
    pub risk_tier: String,
    pub control_id: Option<String>,
    pub score: f32,
    pub room_matched: bool,
}

#[derive(Clone, Debug)]
pub struct MatchResult {
    pub top_k: Vec<MatchCandidate>,
    pub ambiguous: bool,
    pub reason: String,
}

#[derive(Clone, Debug, Default)]
pub struct DynamicEntityIndex {
    pub version: u64,
    pub raw_json: String,
    pub entities: Vec<CompiledEntity>,
}

impl DynamicEntityIndex {
    pub fn compile_from_json(index_json: &str, version: u64) -> Result<Self, String> {
        let trimmed = index_json.trim();
        if trimmed.is_empty() {
            return Ok(Self {
                version,
                raw_json: "{}".to_owned(),
                entities: Vec::new(),
            });
        }
        let val: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("fastpath.index:ERR_INVALID_JSON:{e}"))?;
        let specs: Vec<FastPathEntitySpec> = if val.is_array() {
            serde_json::from_value(val).map_err(|e| format!("fastpath.index:ERR_SCHEMA:{e}"))?
        } else if let Some(arr) = val.get("entities") {
            serde_json::from_value(arr.clone())
                .map_err(|e| format!("fastpath.index:ERR_SCHEMA:{e}"))?
        } else if let Some(arr) = val.get("appliances") {
            parse_home_appliances_fallback(arr)?
        } else {
            return Err("fastpath.index:ERR_SCHEMA:Expected array or {entities:[...]}".to_owned());
        };

        let mut compiled = Vec::with_capacity(specs.len());
        for spec in specs {
            let risk_tier = RiskTier::parse(&spec.risk_tier);
            let mut room_variants = Vec::new();
            if let Some(r) = &spec.room
                && !r.trim().is_empty()
            {
                room_variants.push(r.trim().to_owned());
                for syn in room_synonyms(r.trim()) {
                    if !room_variants.iter().any(|x| x == syn) {
                        room_variants.push((*syn).to_owned());
                    }
                }
            }
            for ra in &spec.room_aliases {
                let ra = ra.trim();
                if !ra.is_empty() && !room_variants.iter().any(|x| x == ra) {
                    room_variants.push(ra.to_owned());
                }
            }
            let room_phonemes: Vec<Vec<u16>> = room_variants
                .iter()
                .map(|r| text_to_phonemes(r))
                .filter(|p| !p.is_empty())
                .collect();

            let mut alias_texts = Vec::new();
            let push_unique = |vec: &mut Vec<String>, raw: &str| {
                let s = raw.trim();
                if !s.is_empty() && !vec.iter().any(|x| x == s) {
                    vec.push(s.to_owned());
                }
            };
            push_unique(&mut alias_texts, &spec.name);
            for al in &spec.aliases {
                push_unique(&mut alias_texts, al);
            }
            // Strip parenthetical room suffix like "台灯（大厅）" -> "台灯" & "大厅台灯"
            let base_aliases = alias_texts.clone();
            for existing in base_aliases {
                if let Some((base, _)) = existing.split_once('（') {
                    push_unique(&mut alias_texts, base);
                }
                if let Some((base, _)) = existing.split_once('(') {
                    push_unique(&mut alias_texts, base);
                }
                // Also register room-stripped core when alias starts with a room variant ("卧室暖光灯" -> "暖光灯")
                for rv in &room_variants {
                    if let Some(rest) = existing.strip_prefix(rv.as_str())
                        && rest.chars().count() >= 2
                    {
                        push_unique(&mut alias_texts, rest);
                    }
                }
            }

            let aliases: Vec<CompiledAlias> = alias_texts
                .into_iter()
                .filter_map(|text| {
                    let phonemes = text_to_phonemes(&text);
                    if phonemes.is_empty() {
                        return None;
                    }
                    let has_embedded_room =
                        room_variants.iter().any(|rv| text.contains(rv.as_str()));
                    Some(CompiledAlias {
                        text,
                        phonemes,
                        has_embedded_room,
                    })
                })
                .collect();

            let controls: Vec<CompiledControl> =
                spec.controls.iter().map(|c| compile_control(c)).collect();

            let room_normalized = spec.room.as_deref().unwrap_or("").trim().to_owned();
            compiled.push(CompiledEntity {
                spec,
                risk_tier,
                room_normalized,
                room_variants,
                room_phonemes,
                aliases,
                controls,
            });
        }

        Ok(Self {
            version,
            raw_json: index_json.to_owned(),
            entities: compiled,
        })
    }

    /// Matches a 263-token phoneme query (plus optional neural BIO spans & optional text hint)
    /// against compiled dynamic entities using **semi-global local phonetic alignment**.
    pub fn match_query(
        &self,
        full_phonemes: &[u16],
        device_span_phonemes: Option<&[u16]>,
        room_span_phonemes: Option<&[u16]>,
        query_text: Option<&str>,
        action_kind: ActionKind,
        top_k: usize,
    ) -> MatchResult {
        if self.entities.is_empty() {
            return MatchResult {
                top_k: Vec::new(),
                ambiguous: false,
                reason: "empty_entity_index".to_owned(),
            };
        }

        let q_text = query_text.unwrap_or("").trim();
        let mut scored: Vec<(f32, MatchCandidate)> = Vec::with_capacity(self.entities.len());

        // Check whether ANY known room appears in the utterance (used to penalize wrong-room hits)
        let any_room_spoken = self
            .entities
            .iter()
            .any(|e| entity_room_matches(e, full_phonemes, room_span_phonemes, q_text));

        for ent in &self.entities {
            let room_matched = entity_room_matches(ent, full_phonemes, room_span_phonemes, q_text);

            let mut best_alias_raw = 0.0f32;
            let mut best_alias_weighted = 0.0f32;
            let mut best_alias_len = 0usize;

            for al in &ent.aliases {
                let mut s = 0.0f32;
                if !full_phonemes.is_empty() {
                    let sub = semi_global_phoneme_match(full_phonemes, &al.phonemes);
                    s = s.max(sub);
                    if let Some(dev_span) = device_span_phonemes
                        && !dev_span.is_empty()
                    {
                        let span_sub = semi_global_phoneme_match(dev_span, &al.phonemes);
                        let span_glob = global_phoneme_similarity(dev_span, &al.phonemes);
                        let blended = 0.50 * sub + 0.30 * span_sub + 0.20 * span_glob;
                        s = s.max(blended);
                    }
                }
                if !q_text.is_empty() && q_text.contains(al.text.as_str()) {
                    let exact_bonus = 0.94 + 0.06 * (al.text.chars().count().min(6) as f32 / 6.0);
                    s = s.max(exact_bonus);
                }

                // Weight alias by lexical specificity WITHOUT saturating at 1.0 before ranking:
                // generic 1-char alias ("灯") or room+1-char ("卧室灯") MUST NOT outrank or falsely
                // tie with specific multi-char device names ("台灯", "暖光灯", "卧室暖光灯").
                let char_len = al.text.chars().count();
                let non_room_core_len = if al.has_embedded_room {
                    ent.room_variants
                        .iter()
                        .filter_map(|rv| al.text.strip_prefix(rv.as_str()))
                        .map(|rest| rest.trim().chars().count())
                        .min()
                        .unwrap_or(char_len)
                } else {
                    char_len
                };
                let spec_cap = if al.has_embedded_room && non_room_core_len <= 1 {
                    0.76f32
                } else {
                    match char_len {
                        0 | 1 => 0.62f32,
                        2 => 0.76f32,
                        3 => 0.80f32,
                        _ => 0.83f32,
                    }
                };
                let mut weighted = s * spec_cap;
                if al.has_embedded_room && non_room_core_len >= 2 && s >= 0.82 {
                    weighted += 0.04;
                }
                if weighted > best_alias_weighted
                    || ((weighted - best_alias_weighted).abs() < 1e-4 && char_len > best_alias_len)
                {
                    best_alias_weighted = weighted;
                    best_alias_raw = s;
                    best_alias_len = char_len;
                }
            }

            if best_alias_raw < 0.62 {
                continue;
            }

            let control_id = select_control_id(ent, action_kind, full_phonemes, q_text);
            let has_desired_ctrl = control_id.is_some();

            // Action-control capability alignment: filter/penalize incompatible entities (e.g. toggle-only
            // switches on `SetRange`, read-only `sensor.*` with zero controls, non-choice entities on `SetChoice`).
            let ctrl_adj = match action_kind {
                ActionKind::TurnOn | ActionKind::TurnOff | ActionKind::RoomBatch => {
                    if ent.controls.is_empty() {
                        -0.35
                    } else if has_desired_ctrl {
                        0.05
                    } else if ent.controls.iter().any(|c| c.spec.kind == "action") {
                        0.01
                    } else {
                        -0.12
                    }
                }
                ActionKind::SetRange => {
                    if has_desired_ctrl {
                        0.12
                    } else {
                        -0.28
                    }
                }
                ActionKind::StepUp | ActionKind::StepDown => {
                    if has_desired_ctrl {
                        0.10
                    } else {
                        -0.20
                    }
                }
                ActionKind::SetChoice => {
                    if has_desired_ctrl {
                        let opt_hit = entity_has_choice_option_hit(ent, full_phonemes, q_text);
                        if opt_hit { 0.16 } else { 0.06 }
                    } else {
                        -0.26
                    }
                }
                ActionKind::TriggerAction => {
                    if has_desired_ctrl {
                        let act_hit = entity_has_action_cue_hit(ent, full_phonemes, q_text);
                        if act_hit { 0.16 } else { 0.08 }
                    } else {
                        -0.26
                    }
                }
                ActionKind::Estop | ActionKind::NonControlEscalate => 0.0,
            };

            let room_adj = if room_matched {
                0.12
            } else if any_room_spoken && !ent.room_normalized.is_empty() {
                -0.18
            } else {
                0.0
            };

            // Keep unclamped rank_score for tie-breaking & ambiguity separation; report normalized [0, 1] confidence.
            let rank_score = best_alias_weighted + room_adj + ctrl_adj;
            let norm_score = (rank_score / 0.96).clamp(0.0, 1.0);
            if rank_score >= 0.48 {
                scored.push((
                    rank_score,
                    MatchCandidate {
                        entity_id: ent.spec.entity_id.clone(),
                        appliance_id: ent.spec.appliance_id.clone(),
                        name: ent.spec.name.clone(),
                        room: ent.spec.room.clone(),
                        domain: ent.spec.domain.clone(),
                        risk_tier: ent.risk_tier.as_str().to_owned(),
                        control_id,
                        score: norm_score,
                        room_matched,
                    },
                ));
            }
        }

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        scored.truncate(top_k.max(1));

        let mut ambiguous = false;
        let mut reason = String::new();
        if scored.len() >= 2 {
            let (r0, c0) = &scored[0];
            let (r1, c1) = &scored[1];
            // Trigger ambiguity for BOTH cross-room and same-room near-ties so two identical-alias
            // devices in the same room (e.g. two living-room lamps) never silently execute the wrong one.
            if (*r0 - *r1) < 0.075 {
                ambiguous = true;
                reason = format!(
                    "ambiguous_candidates: {} ({:.3}) vs {} ({:.3})",
                    c0.entity_id, c0.score, c1.entity_id, c1.score
                );
            }
        }

        let candidates: Vec<MatchCandidate> = scored.into_iter().map(|(_, c)| c).collect();
        MatchResult {
            top_k: candidates,
            ambiguous,
            reason,
        }
    }

    /// Matches a `SetChoice` option in pure audio (phoneme stream) or with optional text hint.
    pub fn match_choice_option(
        &self,
        entity_id: &str,
        control_id: Option<&str>,
        value_phonemes: &[u16],
        full_phonemes: &[u16],
        transcript_hint: Option<&str>,
    ) -> Option<String> {
        let ent = self
            .entities
            .iter()
            .find(|e| e.spec.entity_id == entity_id)?;
        let ctrl = control_id
            .and_then(|cid| ent.controls.iter().find(|c| c.spec.id == cid))
            .or_else(|| ent.controls.iter().find(|c| c.spec.kind == "choice"))?;
        if ctrl.options.is_empty() {
            return None;
        }

        // 1. Exact text hint match first when available
        if let Some(hint) = transcript_hint {
            for opt in &ctrl.options {
                if opt
                    .phrase_texts
                    .iter()
                    .any(|p| !p.is_empty() && hint.contains(p.as_str()))
                {
                    return Some(opt.value.clone());
                }
            }
        }

        // 2. Pure-audio semi-global phonetic alignment over `[value_span]` and full utterance
        let mut best_val: Option<String> = None;
        let mut best_score = 0.0f32;
        for opt in &ctrl.options {
            for ph in &opt.phrase_phonemes {
                if ph.is_empty() {
                    continue;
                }
                let s_val = if !value_phonemes.is_empty() {
                    semi_global_phoneme_match(value_phonemes, ph)
                } else {
                    0.0
                };
                let s_full = semi_global_phoneme_match(full_phonemes, ph);
                let s = s_val.max(s_full);
                if s > best_score {
                    best_score = s;
                    best_val = Some(opt.value.clone());
                }
            }
        }
        if best_score >= 0.72 { best_val } else { None }
    }
}

fn entity_room_matches(
    ent: &CompiledEntity,
    full_phonemes: &[u16],
    room_span_phonemes: Option<&[u16]>,
    q_text: &str,
) -> bool {
    if !q_text.is_empty()
        && ent
            .room_variants
            .iter()
            .any(|rv| !rv.is_empty() && q_text.contains(rv.as_str()))
    {
        return true;
    }
    if let Some(rspan) = room_span_phonemes
        && !rspan.is_empty()
        && ent
            .room_phonemes
            .iter()
            .any(|rp| semi_global_phoneme_match(rspan, rp) >= 0.80)
    {
        return true;
    }
    !full_phonemes.is_empty()
        && ent
            .room_phonemes
            .iter()
            .any(|rp| contains_phoneme_cue(full_phonemes, rp, 0.84))
}

fn compile_control(spec: &FastPathControlSpec) -> CompiledControl {
    let mut cue_texts = Vec::new();
    if !spec.label.trim().is_empty() {
        cue_texts.push(spec.label.trim().to_owned());
        // Split bilingual / slash labels like "开始清扫 / Start Sweep"
        for part in spec.label.split('/') {
            let p = part.trim();
            if !p.is_empty() && !cue_texts.iter().any(|x| x == p) {
                cue_texts.push(p.to_owned());
            }
        }
    }
    for al in &spec.aliases {
        let a = al.trim();
        if !a.is_empty() && !cue_texts.iter().any(|x| x == a) {
            cue_texts.push(a.to_owned());
        }
    }
    for extra in control_id_chinese_cues(&spec.id) {
        if !cue_texts.iter().any(|x| x == extra) {
            cue_texts.push((*extra).to_owned());
        }
    }
    let cue_phonemes: Vec<Vec<u16>> = cue_texts
        .iter()
        .map(|t| text_to_phonemes(t))
        .filter(|p| !p.is_empty())
        .collect();

    let options: Vec<CompiledOption> = spec
        .options
        .iter()
        .map(|opt| {
            let mut phrase_texts = Vec::new();
            let mut add = |s: &str| {
                let s = s.trim();
                if !s.is_empty() && !phrase_texts.iter().any(|x| x == s) {
                    phrase_texts.push(s.to_owned());
                }
            };
            add(&opt.label);
            add(&opt.value);
            for al in &opt.aliases {
                add(al);
            }
            for cn in option_chinese_synonyms(&opt.label) {
                add(cn);
            }
            for cn in option_chinese_synonyms(&opt.value) {
                add(cn);
            }
            // General Chinese mode abbreviations: "快速洗" -> "快洗", "自然风" -> "自然", "电脑模式" -> "电脑"
            let lbl = opt.label.trim();
            if let Some(stem) = lbl.strip_suffix("模式")
                && stem.chars().count() >= 2
            {
                add(stem);
            }
            if lbl.contains('速') {
                let contracted: String = lbl.chars().filter(|&c| c != '速').collect();
                if contracted.chars().count() >= 2 {
                    add(&contracted);
                }
            }
            if let Some(stem) = lbl.strip_suffix('风')
                && stem.chars().count() >= 2
            {
                add(stem);
            }
            let phrase_phonemes: Vec<Vec<u16>> = phrase_texts
                .iter()
                .map(|t| text_to_phonemes(t))
                .filter(|p| !p.is_empty())
                .collect();
            CompiledOption {
                value: opt.value.clone(),
                label: opt.label.clone(),
                phrase_texts,
                phrase_phonemes,
            }
        })
        .collect();

    CompiledControl {
        spec: spec.clone(),
        cue_phonemes,
        options,
    }
}

fn entity_has_choice_option_hit(ent: &CompiledEntity, full_phonemes: &[u16], q_text: &str) -> bool {
    for ctrl in &ent.controls {
        if ctrl.spec.kind != "choice" {
            continue;
        }
        for opt in &ctrl.options {
            if !q_text.is_empty()
                && opt
                    .phrase_texts
                    .iter()
                    .any(|p| !p.is_empty() && q_text.contains(p.as_str()))
            {
                return true;
            }
            if !full_phonemes.is_empty()
                && opt.phrase_phonemes.iter().any(|ph| {
                    !ph.is_empty() && semi_global_phoneme_match(full_phonemes, ph) >= 0.78
                })
            {
                return true;
            }
        }
    }
    false
}

fn entity_has_action_cue_hit(ent: &CompiledEntity, full_phonemes: &[u16], q_text: &str) -> bool {
    for ctrl in &ent.controls {
        if ctrl.spec.kind != "action" {
            continue;
        }
        if !q_text.is_empty() && !ctrl.spec.label.is_empty() && q_text.contains(&ctrl.spec.label) {
            return true;
        }
        if !full_phonemes.is_empty()
            && ctrl
                .cue_phonemes
                .iter()
                .any(|cue| !cue.is_empty() && semi_global_phoneme_match(full_phonemes, cue) >= 0.78)
        {
            return true;
        }
    }
    false
}

fn select_control_id(
    ent: &CompiledEntity,
    action_kind: ActionKind,
    full_phonemes: &[u16],
    query_text: &str,
) -> Option<String> {
    if ent.controls.is_empty() {
        return None;
    }
    let kind_matches = |k: &str| match action_kind {
        ActionKind::TurnOn | ActionKind::TurnOff | ActionKind::RoomBatch => k == "toggle",
        ActionKind::SetRange => k == "range",
        // StepUp/StepDown supports BOTH continuous ranges (brightness/temp) AND stepped levels (fan_level choice)
        ActionKind::StepUp | ActionKind::StepDown => k == "range" || k == "choice",
        ActionKind::SetChoice => k == "choice",
        ActionKind::TriggerAction => k == "action",
        ActionKind::Estop | ActionKind::NonControlEscalate => false,
    };

    // 1. Direct text cue match
    if !query_text.is_empty() {
        for ctrl in &ent.controls {
            if kind_matches(&ctrl.spec.kind)
                && ((!ctrl.spec.label.is_empty() && query_text.contains(&ctrl.spec.label))
                    || ctrl
                        .spec
                        .aliases
                        .iter()
                        .any(|a| !a.is_empty() && query_text.contains(a.as_str())))
            {
                return Some(ctrl.spec.id.clone());
            }
        }
    }

    // 2. Pure-audio phoneme cue match (also check choice option match for SetChoice)
    if !full_phonemes.is_empty() {
        let mut best_id: Option<String> = None;
        let mut best_score = 0.0f32;
        for ctrl in &ent.controls {
            if !kind_matches(&ctrl.spec.kind) {
                continue;
            }
            for cue in &ctrl.cue_phonemes {
                let s = semi_global_phoneme_match(full_phonemes, cue);
                if s > best_score {
                    best_score = s;
                    best_id = Some(ctrl.spec.id.clone());
                }
            }
            if action_kind == ActionKind::SetChoice {
                for opt in &ctrl.options {
                    for ph in &opt.phrase_phonemes {
                        let s = semi_global_phoneme_match(full_phonemes, ph);
                        if s > best_score {
                            best_score = s;
                            best_id = Some(ctrl.spec.id.clone());
                        }
                    }
                }
            }
        }
        if best_score >= 0.76
            && let Some(id) = best_id
        {
            return Some(id);
        }
    }

    // 3. Fallback to primary L1 control matching action capability (prefer `range` over `choice` for Step)
    ent.controls
        .iter()
        .find(|c| kind_matches(&c.spec.kind) && c.spec.tier == "L1" && c.spec.kind == "range")
        .or_else(|| {
            ent.controls
                .iter()
                .find(|c| kind_matches(&c.spec.kind) && c.spec.tier == "L1")
        })
        .or_else(|| ent.controls.iter().find(|c| kind_matches(&c.spec.kind)))
        .map(|c| c.spec.id.clone())
}

fn control_id_chinese_cues(id: &str) -> &'static [&'static str] {
    let lower = id.to_ascii_lowercase();
    if lower.contains("brightness") {
        &["亮度", "亮一点", "暗一点", "调亮", "调暗"]
    } else if lower.contains("color_temp") || lower.contains("colortemp") {
        &["色温", "暖光", "冷光"]
    } else if lower.contains("volume") {
        &["音量", "声音"]
    } else if lower.contains("thermostat") || lower.contains("temp") {
        &["温度", "度"]
    } else if lower.contains("fan") || lower.contains("speed") {
        &["风速", "档位", "一档"]
    } else if lower.contains("sweep") {
        &["清扫", "扫地"]
    } else if lower.contains("charge") {
        &["充电", "回充"]
    } else if lower.contains("cook") {
        &["煮饭", "做饭"]
    } else if lower.contains("food") || lower.contains("feed") {
        &["出粮", "喂食"]
    } else if lower.contains("wash") {
        &["洗碗", "清洗"]
    } else if lower.contains("play") {
        &["播放"]
    } else {
        &[]
    }
}

fn option_chinese_synonyms(raw: &str) -> &'static [&'static str] {
    match raw.trim() {
        "Cool" | "cool" => &["制冷", "制冷模式"],
        "Heat" | "heat" => &["制热", "制热模式"],
        "Dry" | "dry" => &["除湿", "除湿模式"],
        "Fan" | "fan" => &["送风", "送风模式"],
        "Auto" | "auto" => &["自动", "自动模式"],
        "Low" | "low" => &["低档", "低风"],
        "Medium" | "medium" => &["中档", "中风"],
        "High" | "high" => &["高档", "高风"],
        "Level1" | "1" => &["一档"],
        "Level2" | "2" => &["二档"],
        "Level3" | "3" => &["三档"],
        "Level4" | "4" => &["四档"],
        "Silent" | "silent" => &["静音", "静音模式"],
        "Sleep" | "sleep" => &["睡眠", "睡眠模式"],
        "Smart" | "smart" => &["智能", "智能模式"],
        "Strong" | "strong" => &["强力", "强力模式"],
        "Favorite" | "favorite" => &["最爱", "最爱模式"],
        "Standard" | "standard" => &["标准", "标准模式"],
        "Direct Wind" | "Straight Wind" => &["直吹风"],
        "Natural Wind" => &["自然风"],
        "Idle" | "idle" => &["待机"],
        "Normal" | "normal" => &["标准", "正常"],
        "Basic" | "basic" => &["标准洗"],
        "Intensive" | "intensive" => &["强力洗"],
        "Quick Wash" | "quick_wash" => &["快洗", "快洗模式"],
        "Energy Saving" => &["节能洗", "节能模式"],
        "Self Clean" => &["自清洁"],
        "Drying" => &["烘干"],
        "Disinfecting" => &["消毒"],
        "Cotton" => &["棉麻"],
        "Wool" => &["羊毛"],
        "Spin" => &["单脱水"],
        "Rinse+Spin" => &["漂洗脱水"],
        "On" => &["开启"],
        "Off" => &["关闭"],
        _ => &[],
    }
}

fn room_synonyms(room: &str) -> &'static [&'static str] {
    match room {
        "大厅" | "客厅" | "起居室" => &["大厅", "客厅", "起居室"],
        "天台" | "阳台" | "露台" => &["天台", "阳台", "露台"],
        "卧室" | "主卧" | "次卧" | "房间" => &["卧室", "主卧", "次卧", "房间"],
        "杂物间" | "储物间" => &["杂物间", "储物间"],
        "玄关" | "门口" | "过道" | "走廊" => &["玄关", "门口", "过道", "走廊"],
        _ => &[],
    }
}

fn parse_home_appliances_fallback(
    arr: &serde_json::Value,
) -> Result<Vec<FastPathEntitySpec>, String> {
    let items = arr
        .as_array()
        .ok_or_else(|| "fastpath.index:ERR_SCHEMA:appliances must be array".to_owned())?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let entity_id = item["entityId"]
            .as_str()
            .or_else(|| item["primaryEntityId"].as_str())
            .or_else(|| item["applianceId"].as_str())
            .unwrap_or("")
            .to_owned();
        if entity_id.is_empty() {
            continue;
        }
        let name = item["coreName"]
            .as_str()
            .or_else(|| item["name"].as_str())
            .unwrap_or(&entity_id)
            .to_owned();
        let aliases = item["aliases"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let room_aliases = item["roomAliases"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let controls: Vec<FastPathControlSpec> = item["controls"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|c| serde_json::from_value(c.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();
        out.push(FastPathEntitySpec {
            entity_id,
            appliance_id: item["applianceId"].as_str().map(str::to_owned),
            name,
            aliases,
            room: item["inferredRoom"]
                .as_str()
                .or_else(|| item["assignedRoom"].as_str())
                .or_else(|| item["room"].as_str())
                .map(str::to_owned),
            room_aliases,
            domain: item["domain"].as_str().unwrap_or("switch").to_owned(),
            semantic_category: item["semanticCategory"].as_str().map(str::to_owned),
            risk_tier: item["riskTier"]
                .as_str()
                .unwrap_or("guard_cloud")
                .to_owned(),
            controls,
        });
    }
    Ok(out)
}

/// Lock-free read snapshot handle with atomic off-audio-thread compilation swap.
pub struct EntityIndexHandle {
    inner: RwLock<Arc<DynamicEntityIndex>>,
}

impl Default for EntityIndexHandle {
    fn default() -> Self {
        Self {
            inner: RwLock::new(Arc::new(DynamicEntityIndex::default())),
        }
    }
}

impl EntityIndexHandle {
    pub fn snapshot(&self) -> Arc<DynamicEntityIndex> {
        self.inner.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn push_json(&self, index_json: &str) -> Result<u64, String> {
        let next_ver = self.snapshot().version.wrapping_add(1);
        let compiled = Arc::new(DynamicEntityIndex::compile_from_json(index_json, next_ver)?);
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        *guard = compiled;
        Ok(next_ver)
    }
}

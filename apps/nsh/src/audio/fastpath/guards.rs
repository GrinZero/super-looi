//! Dual Neuro-Symbolic 10-category adversarial negative guardrails & E-stop anchor verifier.
//!
//! Enforces deterministic Fail-Closed guardrails in **BOTH** 263-token phoneme space (pure audio)
//! and UTF-8 text space (when transcript hint is available), alongside the `.slfp` v2 neural guardrail head.

use std::sync::OnceLock;

use super::model::{NUM_GUARD_CATS, UtteranceOutput};
use super::vocab::{
    base_phoneme_sym, contains_phoneme_cue, global_phoneme_similarity, text_to_phonemes,
    tone_of_token,
};

pub const NEURAL_REJECT_THRESHOLD: f32 = 0.55;
pub const NEURAL_GUARD_CAT_THRESHOLD: f32 = 0.65;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum GuardCategory {
    NegationRetraction = 0,
    QuestionQuery = 1,
    ConditionalCompound = 2,
    ChitchatCrossApp = 3,
    CrossRoomHomophone = 4,
    MediaOsDomain = 5,
    SubjectlessAmbiguous = 6,
    HighRiskThermal = 7,
    FuzzyEstimateOob = 8,
    AdvancedMixedLong = 9,
}

impl GuardCategory {
    pub fn from_index(i: usize) -> Option<Self> {
        match i {
            0 => Some(Self::NegationRetraction),
            1 => Some(Self::QuestionQuery),
            2 => Some(Self::ConditionalCompound),
            3 => Some(Self::ChitchatCrossApp),
            4 => Some(Self::CrossRoomHomophone),
            5 => Some(Self::MediaOsDomain),
            6 => Some(Self::SubjectlessAmbiguous),
            7 => Some(Self::HighRiskThermal),
            8 => Some(Self::FuzzyEstimateOob),
            9 => Some(Self::AdvancedMixedLong),
            _ => None,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::NegationRetraction => "guard.negation_retraction",
            Self::QuestionQuery => "guard.question_query",
            Self::ConditionalCompound => "guard.conditional_compound",
            Self::ChitchatCrossApp => "guard.chitchat_cross_app",
            Self::CrossRoomHomophone => "guard.cross_room_homophone",
            Self::MediaOsDomain => "guard.media_os_domain",
            Self::SubjectlessAmbiguous => "guard.subjectless_ambiguous",
            Self::HighRiskThermal => "guard.high_risk_thermal",
            Self::FuzzyEstimateOob => "guard.fuzzy_estimate_oob",
            Self::AdvancedMixedLong => "guard.advanced_mixed_long",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardReject {
    pub category: GuardCategory,
    pub reason: String,
}

struct CompiledPhonemeGuards {
    neg_multi: Vec<(&'static str, Vec<u16>)>,
    question_cues: Vec<(&'static str, Vec<u16>)>,
    cond_cues: Vec<(&'static str, Vec<u16>)>,
    chitchat_cues: Vec<(&'static str, Vec<u16>)>,
    media_cues: Vec<(&'static str, Vec<u16>)>,
    thermal_cues: Vec<(&'static str, Vec<u16>)>,
    fuzzy_cues: Vec<(&'static str, Vec<u16>)>,
    high_risk_cues: Vec<(&'static str, Vec<u16>)>,
    estop_blocked: Vec<(&'static str, Vec<u16>)>,
    estop_allowed: Vec<(&'static str, Vec<u16>)>,
}

fn compiled_guards() -> &'static CompiledPhonemeGuards {
    static INSTANCE: OnceLock<CompiledPhonemeGuards> = OnceLock::new();
    INSTANCE.get_or_init(|| {
        let compile = |list: &[&'static str]| -> Vec<(&'static str, Vec<u16>)> {
            list.iter().map(|&s| (s, text_to_phonemes(s))).collect()
        };
        CompiledPhonemeGuards {
            neg_multi: compile(&["算了", "先别", "不要", "不用", "还是别"]),
            question_cues: compile(&[
                "开了吗",
                "关了吗",
                "开着吗",
                "关着吗",
                "多少度",
                "几度",
                "亮不亮",
                "为什么",
                "怎么",
                "是不是",
                "有没有",
                "开没开",
                "关没关",
                "几档",
            ]),
            cond_cues: compile(&[
                "如果", "要是", "顺便", "并且", "然后", "同时", "或者", "否则",
            ]),
            chitchat_cues: compile(&[
                "天气",
                "闹钟",
                "几点",
                "新闻",
                "放首歌",
                "播放音乐",
                "轻音乐",
                "讲个故事",
                "讲个笑话",
                "提醒我",
                "日程",
                "停车场",
                "停顿",
            ]),
            media_cues: compile(&[
                "屏幕亮度",
                "系统音量",
                "手机音量",
                "媒体音量",
                "息屏",
                "锁屏",
                "截屏",
                "静音手机",
                "电脑屏幕",
                "手机屏幕",
                "蓝牙设置",
            ]),
            thermal_cues: compile(&[
                "有点冷",
                "好冷",
                "太冷",
                "有点热",
                "好热",
                "太热",
                "好闷",
                "太闷",
                "太潮湿",
            ]),
            fuzzy_cues: compile(&[
                "大概",
                "左右",
                "差不多",
                "十来",
                "二十来",
                "几分钟",
                "一会儿",
            ]),
            high_risk_cues: compile(&["冰箱", "路由", "电脑", "水阀", "门锁"]),
            estop_blocked: compile(&[
                "客厅",
                "餐厅",
                "大厅",
                "门厅",
                "别停",
                "不要停",
                "不用停",
                "先别停",
                "暂停键",
                "按一下",
                "停顿",
                "停车",
                "停留",
                "停电",
                "停水",
                "停机",
                "停不下来",
            ]),
            estop_allowed: compile(&[
                "停",
                "停下",
                "停下来",
                "别动",
                "别动停",
                "停别动",
                "停止",
                "紧急停止",
                "立刻停止",
                "马上停",
                "马上停下",
                "快停下",
                "停一下",
            ]),
        }
    })
}

/// Evaluates `.slfp` v2 neural guardrail head scores against Fail-Closed rejection thresholds.
pub fn check_neural_guardrails(out: &UtteranceOutput) -> Option<GuardReject> {
    if out.max_reject_prob >= NEURAL_REJECT_THRESHOLD {
        let mut best_cat = 0usize;
        let mut best_p = -1.0f32;
        for (i, &p) in out.guard_cat_max_probs.iter().enumerate() {
            if p > best_p {
                best_p = p;
                best_cat = i;
            }
        }
        let category =
            GuardCategory::from_index(best_cat).unwrap_or(GuardCategory::NegationRetraction);
        return Some(GuardReject {
            category,
            reason: format!(
                "neural guardrail reject={:.3} cat={}({:.3})",
                out.max_reject_prob,
                category.code(),
                best_p.max(0.0)
            ),
        });
    }
    for (i, &p) in out
        .guard_cat_max_probs
        .iter()
        .enumerate()
        .take(NUM_GUARD_CATS)
    {
        if p >= NEURAL_GUARD_CAT_THRESHOLD
            && let Some(cat) = GuardCategory::from_index(i)
        {
            return Some(GuardReject {
                category: cat,
                reason: format!("neural guard category {}={:.3}", cat.code(), p),
            });
        }
    }
    None
}

/// Evaluates deterministic 10-category negative guardrails directly on the 263-token phoneme stream
/// (runs on PURE AUDIO even when `transcript_hint` is `None`!).
pub fn check_phoneme_guardrails(tokens: &[u16]) -> Option<GuardReject> {
    if tokens.is_empty() {
        return None;
    }
    let g = compiled_guards();

    // 1. Negation & retraction cues
    for (label, pat) in &g.neg_multi {
        if contains_phoneme_cue(tokens, pat, 0.88) {
            return Some(GuardReject {
                category: GuardCategory::NegationRetraction,
                reason: format!("phoneme negation/retraction cue: {label}"),
            });
        }
    }
    if has_standalone_bie_negation(tokens) {
        return Some(GuardReject {
            category: GuardCategory::NegationRetraction,
            reason: "phoneme negation cue: 别".to_owned(),
        });
    }

    // 2. Questions & status queries (multi-syllable cues + trailing `m a` / `n e`)
    for (label, pat) in &g.question_cues {
        if contains_phoneme_cue(tokens, pat, 0.88) {
            return Some(GuardReject {
                category: GuardCategory::QuestionQuery,
                reason: format!("phoneme question/query cue: {label}"),
            });
        }
    }
    if tokens.len() >= 4 {
        let n = tokens.len();
        let b_pen = base_phoneme_sym(tokens[n - 2]);
        let b_last = base_phoneme_sym(tokens[n - 1]);
        if (b_pen == "m" && b_last == "a") || (b_pen == "n" && b_last == "e") {
            return Some(GuardReject {
                category: GuardCategory::QuestionQuery,
                reason: format!("phoneme trailing question particle: {b_pen}{b_last}"),
            });
        }
    }

    // 3. Conditional & compound
    for (label, pat) in &g.cond_cues {
        if contains_phoneme_cue(tokens, pat, 0.88) {
            return Some(GuardReject {
                category: GuardCategory::ConditionalCompound,
                reason: format!("phoneme conditional/compound cue: {label}"),
            });
        }
    }

    // 4. Chitchat & cross-app
    for (label, pat) in &g.chitchat_cues {
        if contains_phoneme_cue(tokens, pat, 0.88) {
            return Some(GuardReject {
                category: GuardCategory::ChitchatCrossApp,
                reason: format!("phoneme chitchat/cross-app cue: {label}"),
            });
        }
    }

    // 5. Media / OS software control domain isolation
    for (label, pat) in &g.media_cues {
        if contains_phoneme_cue(tokens, pat, 0.86) {
            return Some(GuardReject {
                category: GuardCategory::MediaOsDomain,
                reason: format!("phoneme media/OS control domain isolated: {label}"),
            });
        }
    }

    // 7. Thermal sensations
    for (label, pat) in &g.thermal_cues {
        if contains_phoneme_cue(tokens, pat, 0.88) {
            return Some(GuardReject {
                category: GuardCategory::HighRiskThermal,
                reason: format!("phoneme thermal sensation cue: {label}"),
            });
        }
    }

    // 8. Fuzzy estimates
    for (label, pat) in &g.fuzzy_cues {
        if contains_phoneme_cue(tokens, pat, 0.88) {
            return Some(GuardReject {
                category: GuardCategory::FuzzyEstimateOob,
                reason: format!("phoneme fuzzy estimate cue: {label}"),
            });
        }
    }

    // 9. Excessively long non-control sentences (> 48 phoneme tokens ≈ 24+ syllables)
    if tokens.len() > 48 {
        return Some(GuardReject {
            category: GuardCategory::AdvancedMixedLong,
            reason: format!(
                "long phoneme sequence ({} tokens) escalated to cloud",
                tokens.len()
            ),
        });
    }

    None
}

/// Detects standalone `b ié` negation in phoneme stream while allowing benign compounds
/// (`特别`, `分别`, `区别`, `告别`, `个别`, `辨别`, `识别`, `类别`, `级别`) and standalone E-stop `别动`.
fn has_standalone_bie_negation(tokens: &[u16]) -> bool {
    let n = tokens.len();
    for i in 0..n.saturating_sub(1) {
        if base_phoneme_sym(tokens[i]) == "b" && base_phoneme_sym(tokens[i + 1]) == "ie" {
            // Allow standalone E-stop "别动" / "别动停" ONLY when whole utterance is short (<= 6 tokens)
            if n <= 6
                && i + 3 < n
                && base_phoneme_sym(tokens[i + 2]) == "d"
                && base_phoneme_sym(tokens[i + 3]) == "ong"
            {
                continue;
            }
            // If `b ié` is immediately followed by a control verb ("别开", "别关", "别调", "别打",
            // "别启", "别设", "别把", "别动", "别弄", "别切", "别换", "别放", "别亮", "别灭", "别停"),
            // NEVER exempt it regardless of preceding syllable (e.g. "那个别打开", "卧室别开灯").
            let followed_by_verb = if i + 3 < n {
                let n0 = base_phoneme_sym(tokens[i + 2]);
                let n1 = base_phoneme_sym(tokens[i + 3]);
                matches!(
                    (n0, n1),
                    ("k", "ai")
                        | ("g", "uan")
                        | ("t", "iao")
                        | ("d", "a")
                        | ("q", "i")
                        | ("sh", "e")
                        | ("b", "a")
                        | ("d", "ong")
                        | ("n", "ong")
                        | ("q", "ie")
                        | ("h", "uan")
                        | ("f", "ang")
                        | ("l", "iang")
                        | ("m", "ie")
                        | ("t", "ing")
                )
            } else {
                false
            };
            if i >= 2 {
                let p0 = base_phoneme_sym(tokens[i - 2]);
                let p1 = base_phoneme_sym(tokens[i - 1]);
                let p1_tone = tone_of_token(tokens[i - 1]);
                // Unconditional benign compounds: 特别, 分别, 区别, 告别, 辨别, 类别, 识别(sh í), 级别(j í).
                // Conditional compound: 个别(g è) is ONLY exempt when NOT followed by a control verb
                // (so "个别情况" passes while "那个别打开" / "这个别关" is strictly rejected!).
                let benign = match (p0, p1) {
                    ("t", "e")
                    | ("f", "en")
                    | ("q", "u")
                    | ("g", "ao")
                    | ("b", "ian")
                    | ("l", "ei") => true,
                    ("sh", "i") => p1_tone == 2,
                    ("j", "i") => p1_tone == 2,
                    ("g", "e") => !followed_by_verb,
                    _ => false,
                };
                if benign {
                    continue;
                }
            }
            return true;
        }
    }
    false
}

/// Evaluates deterministic 10-category negative guardrails on UTF-8 text cues.
pub fn check_text_guardrails(text: &str) -> Option<GuardReject> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }

    // 1. Negation & retraction
    let mut neg_norm = t.to_owned();
    for benign in [
        "特别", "分别", "区别", "告别", "个别", "辨别", "识别", "类别", "级别", "鉴别", "判别",
    ] {
        if neg_norm.contains(benign) {
            neg_norm = neg_norm.replace(benign, " ");
        }
    }
    for kw in ["算了", "先别", "不要", "不用", "别"] {
        if neg_norm.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::NegationRetraction,
                reason: format!("negation/retraction cue: {kw}"),
            });
        }
    }

    // 2. Questions & status queries
    for kw in [
        "吗",
        "呢",
        "几度",
        "多少度",
        "开了吗",
        "关了吗",
        "亮不亮",
        "为什么",
        "怎么",
        "是不是",
        "有没有",
        "?",
        "？",
    ] {
        if t.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::QuestionQuery,
                reason: format!("question/query cue: {kw}"),
            });
        }
    }

    // 3. Conditional & compound instructions
    for kw in [
        "如果", "要是", "顺便", "并且", "然后", "同时", "或者", "否则",
    ] {
        if t.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::ConditionalCompound,
                reason: format!("conditional/compound cue: {kw}"),
            });
        }
    }

    // 4. Chitchat & cross-app tasks
    for kw in [
        "天气",
        "闹钟",
        "几点",
        "新闻",
        "放首歌",
        "播放音乐",
        "讲个故事",
        "提醒我",
        "日程",
    ] {
        if t.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::ChitchatCrossApp,
                reason: format!("chitchat/cross-app cue: {kw}"),
            });
        }
    }

    // 5. Media / OS software control domain isolation
    for kw in [
        "屏幕亮度",
        "系统音量",
        "手机音量",
        "媒体音量",
        "息屏",
        "锁屏",
        "截屏",
        "静音手机",
        "电脑屏幕",
    ] {
        if t.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::MediaOsDomain,
                reason: format!("media/OS control domain isolated: {kw}"),
            });
        }
    }

    // 7. Thermal sensation descriptions
    for kw in [
        "有点冷",
        "好冷",
        "太冷了",
        "有点热",
        "好热",
        "太热了",
        "好闷",
    ] {
        if t.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::HighRiskThermal,
                reason: format!("thermal sensation cue: {kw}"),
            });
        }
    }

    // 8. Fuzzy estimates
    for kw in [
        "大概",
        "左右",
        "差不多",
        "十来",
        "二十来",
        "几分钟",
        "一会儿",
    ] {
        if t.contains(kw) {
            return Some(GuardReject {
                category: GuardCategory::FuzzyEstimateOob,
                reason: format!("fuzzy estimate cue: {kw}"),
            });
        }
    }

    // 9. Excessively long mixed/unopened sentences
    let char_count = t.chars().count();
    let has_ascii_word = t.split_whitespace().any(|w| w.len() >= 4 && w.is_ascii());
    if char_count > 36 || (has_ascii_word && char_count > 20) {
        return Some(GuardReject {
            category: GuardCategory::AdvancedMixedLong,
            reason: "long/mixed sentence escalated to cloud".to_owned(),
        });
    }

    None
}

/// Returns `true` if `text` references a high-risk switch/appliance that must NEVER execute via silent `fastpath_hit`.
pub fn is_high_risk_device_keyword(text: &str) -> bool {
    let t = text.trim();
    ["冰箱", "路由", "电脑", "水阀", "门锁"]
        .iter()
        .any(|kw| t.contains(kw))
}

/// Pure-audio phoneme counterpart of [`is_high_risk_device_keyword`].
pub fn is_high_risk_device_phonemes(tokens: &[u16]) -> bool {
    let g = compiled_guards();
    g.high_risk_cues
        .iter()
        .any(|(_, pat)| contains_phoneme_cue(tokens, pat, 0.86))
}

/// Strict phoneme-space E-stop anchor verifier (runs in PURE AUDIO when `transcript_hint` is `None`).
pub fn verify_estop_phonemes(tokens: &[u16]) -> Result<&'static str, &'static str> {
    if tokens.is_empty() {
        return Err("estop.rejected:empty_utterance");
    }
    if tokens.len() > 12 {
        return Err("estop.rejected:unanchored_phrase");
    }

    let has_ting_tone2 = tokens.windows(2).any(|w| {
        base_phoneme_sym(w[0]) == "t" && base_phoneme_sym(w[1]) == "ing" && tone_of_token(w[1]) == 2
    });
    let has_zh_stop = tokens.windows(2).any(|w| {
        base_phoneme_sym(w[0]) == "zh" && base_phoneme_sym(w[1]) == "i" && tone_of_token(w[1]) == 3
    });

    let g = compiled_guards();
    let mut best_label: Option<&'static str> = None;
    let mut best_sim = 0.0f32;
    for (label, allowed) in &g.estop_allowed {
        // Strict tone guard on "停" (`t íng`, tone 2): blocks "听" (`t īng`), "听下", "挺".
        if label.contains('停') && !has_ting_tone2 {
            continue;
        }
        // Strict retroflex+tone guard on "止" (`zh ǐ`): blocks "亭子" (`t íng z i`).
        if label.contains('止') && !has_zh_stop {
            continue;
        }
        let sim = global_phoneme_similarity(tokens, allowed);
        if sim > best_sim {
            best_sim = sim;
            best_label = Some(*label);
        }
    }
    // Exact/near-exact whole-utterance E-stop whitelist (e.g. "立刻停止" whose middle syllables
    // `k è t íng` are homophonous with "客厅") takes precedence over substring block cues.
    if best_sim >= 0.94
        && let Some(lbl) = best_label
    {
        return Ok(lbl);
    }
    for (_label, blocked) in &g.estop_blocked {
        if contains_phoneme_cue(tokens, blocked, 0.90) {
            return Err("estop.rejected:false_anchor_blocked");
        }
    }
    // With strict tone-2 `t íng` + retroflex `zh ǐ` + `estop_blocked` (incl. "停不下来"),
    // `>= 0.83` accepts genuine Zipformer endings like "停下来" (`t íng x ià l e` = 0.833) while
    // strictly rejecting "听", "听下", "亭子", "别动它" (0.70), "停不下来", "客厅", "停机", "别停".
    if best_sim >= 0.83
        && let Some(lbl) = best_label
    {
        return Ok(lbl);
    }
    Err("estop.rejected:unanchored_phrase")
}

/// Strict UTF-8 text E-stop anchor verifier.
pub fn verify_estop_utterance(text: &str) -> Result<&'static str, &'static str> {
    let normalized: String = text
        .chars()
        .filter(|c| {
            !c.is_whitespace() && !matches!(c, '，' | ',' | '。' | '.' | '！' | '!' | '？' | '?')
        })
        .collect();
    if normalized.is_empty() {
        return Err("estop.rejected:empty_utterance");
    }

    for blocked in [
        "客厅",
        "餐厅",
        "大厅",
        "门厅",
        "别停",
        "不要停",
        "不用停",
        "先别停",
        "暂停键",
        "按一下",
        "停顿",
        "停车",
        "停留",
        "停电",
        "停水",
        "停机",
        "停不下来",
    ] {
        if normalized.contains(blocked) {
            return Err("estop.rejected:false_anchor_blocked");
        }
    }

    for allowed in [
        "停",
        "停下",
        "停下来",
        "别动",
        "别动停",
        "停别动",
        "停止",
        "紧急停止",
        "立刻停止",
        "马上停",
        "马上停下",
        "快停下",
        "停一下",
    ] {
        if normalized == allowed {
            return Ok(allowed);
        }
    }

    if (normalized.contains("别动") && normalized.contains("停")) && normalized.chars().count() <= 6
    {
        return Ok("别动停");
    }

    Err("estop.rejected:unanchored_phrase")
}

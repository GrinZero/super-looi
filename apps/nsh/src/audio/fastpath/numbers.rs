//! Deterministic tone-preserving 263-token Chinese/Arabic numeral parser,
//! `shí / sì` ambiguity guard, and strict `[min, max, step]` range validator.

use std::ops::Range;

use super::vocab::{S_ID, SH_ID, base_phoneme_sym, token_sym, tone_of_token};

pub const SHI_SI_MARGIN_THRESHOLD: f32 = 1.2;

#[derive(Clone, Debug, PartialEq)]
pub struct ShiSiAmbiguity {
    pub token_index: usize,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RangeValidationError {
    NonFinite,
    InvalidBounds,
    OutOfRange { value: f64, min: f64, max: f64 },
}

/// Optional frame-level acoustic log-prob margin check (`|log P("sh") - log P("s")| >= 1.2`).
pub fn check_shi_si_margin(sh_logp: f32, s_logp: f32, index: usize) -> Result<(), ShiSiAmbiguity> {
    let margin = (sh_logp - s_logp).abs();
    if margin < SHI_SI_MARGIN_THRESHOLD {
        return Err(ShiSiAmbiguity {
            token_index: index,
            detail: format!("margin={margin:.3} < {SHI_SI_MARGIN_THRESHOLD}"),
        });
    }
    Ok(())
}

/// Parses a Chinese/Arabic number directly from a 263-token tone-marked phoneme sequence.
///
/// Key safety feature (`shí (10)` vs `sì (4)` Fail-Closed guard):
/// - `sh + í` (retroflex + 2nd tone) -> unequivocally `十` (10)
/// - `s + ì` (flat + 4th tone) -> unequivocally `四` (4)
/// - Contradictory combinations (`s + í`, `sh + ì`, or toneless `s/sh + i`) inside a numeral span
///   return `Err(ShiSiAmbiguity)` so the engine Fails-Closed to `FastPathEnrich` rather than guessing
///   `14` vs `40` or `10` vs `4`.
pub fn parse_phoneme_number(
    tokens: &[u16],
    span: Option<Range<usize>>,
) -> Result<Option<f64>, ShiSiAmbiguity> {
    if tokens.is_empty() {
        return Ok(None);
    }
    let slice = match span {
        Some(r) => {
            let s = r.start.min(tokens.len());
            let e = r.end.min(tokens.len());
            if s < e { &tokens[s..e] } else { tokens }
        }
        None => tokens,
    };

    // Locate numeric syllable runs inside `slice` (preferring tokens after exact-tone `d ào / w éi / ch éng`)
    let mut scan_start = 0usize;
    if slice.len() == tokens.len() {
        // When scanning full utterance without a tight BIO value_span, anchor after trigger verbs
        // ("调到" `d ào`, "设为" `w éi` tone 2, "调成" `ch éng` tone 2) ONLY when tokens follow
        // (avoids jumping to trailing "档位" `d àng w èi` or device-name digits like "4 Lite").
        for i in 0..slice.len().saturating_sub(2) {
            let a = base_phoneme_sym(slice[i]);
            let b = base_phoneme_sym(slice[i + 1]);
            let b_tone = tone_of_token(slice[i + 1]);
            let is_anchor = (a == "d" && b == "ao" && b_tone == 4)
                || (a == "w" && b == "ei" && b_tone == 2)
                || (a == "ch" && b == "eng" && b_tone == 2);
            if is_anchor {
                scan_start = i + 2;
            }
        }
    }

    let window = &slice[scan_start..];
    let mut cn = String::new();
    let mut i = 0usize;
    while i < window.len() {
        let cur_id = window[i];
        let cur_base = base_phoneme_sym(cur_id);
        let next_id = window.get(i + 1).copied();
        let next_base = next_id.map(base_phoneme_sym);
        let next_tone = next_id.map(tone_of_token).unwrap_or(0);

        // Skip "百分之" (`b ǎi f ēn zh ī`) prefix cleanly
        if i + 5 < window.len()
            && cur_base == "b"
            && next_base == Some("ai")
            && base_phoneme_sym(window[i + 2]) == "f"
            && base_phoneme_sym(window[i + 3]) == "en"
            && base_phoneme_sym(window[i + 4]) == "zh"
            && base_phoneme_sym(window[i + 5]) == "i"
        {
            i += 6;
            continue;
        }

        // Strict `shí (10)` vs `sì (4)` verification
        if (cur_id == SH_ID || cur_id == S_ID) && next_base == Some("i") {
            let is_sh = cur_id == SH_ID;
            if is_sh && next_tone == 2 {
                cn.push('十');
                i += 2;
                continue;
            }
            if !is_sh && next_tone == 4 {
                cn.push('四');
                i += 2;
                continue;
            }
            // Contradictory initial/tone (`s + í`, `sh + ì`, or neutral `s/sh + i`):
            // - Never flag `sh + ī` (tone 1, e.g. "湿度五十") or `sh + ǐ` (tone 3).
            // - When `cn` is empty, ignore `sh + ì` (tone 4) preceded by room/noun syllables like
            //   "卧室" (`w ò sh ì`) or "模式" (`m ó sh ì`) unless followed by a unit ("度"/"档").
            let after = window.get(i + 2..).unwrap_or(&[]);
            let followed_by_unit = after.len() >= 2
                && ((base_phoneme_sym(after[0]) == "d" && base_phoneme_sym(after[1]) == "u")
                    || (base_phoneme_sym(after[0]) == "d" && base_phoneme_sym(after[1]) == "ang"));
            let is_ambig_pattern = if !is_sh {
                // `s + í` (tone 2) or toneless `s + i` near numerals/units
                (next_tone == 2 || next_tone == 0)
                    && (!cn.is_empty() || next_looks_numeric_or_unit(after))
            } else {
                // `sh + ì` (tone 4) or toneless `sh + i`: require active numeral run OR direct unit
                // (so "卧室二十六度" `w ò sh ì èr ...` and "湿度五十" `sh ī d ù ...` never false-alarm,
                // while "十/四" contradiction inside "十四/四十/四度/十度" always Fails-Closed!).
                (next_tone == 4 || next_tone == 0) && (!cn.is_empty() || followed_by_unit)
            };
            if is_ambig_pattern {
                return Err(ShiSiAmbiguity {
                    token_index: scan_start + i,
                    detail: format!(
                        "contradictory sibilant/tone: {}+{} (tone={})",
                        token_sym(cur_id),
                        token_sym(next_id.unwrap_or(0)),
                        next_tone
                    ),
                });
            }
            i += 2;
            continue;
        }

        match (cur_base, next_base) {
            ("l", Some("ing")) if next_tone == 2 => {
                cn.push('零');
                i += 2;
            }
            ("y", Some("i")) if matches!(next_tone, 1 | 2 | 4) => {
                // Skip filler "一下" (`y ī x ià`) / "一点" (`y ī d iǎn`) and tone-3 "椅"
                let after = window.get(i + 2..).unwrap_or(&[]);
                let is_filler = after.len() >= 2
                    && ((base_phoneme_sym(after[0]) == "x" && base_phoneme_sym(after[1]) == "ia")
                        || (base_phoneme_sym(after[0]) == "d"
                            && base_phoneme_sym(after[1]) == "ian"
                            && cn.is_empty()));
                if !is_filler {
                    cn.push('一');
                }
                i += 2;
            }
            ("er", _) if tone_of_token(cur_id) == 4 => {
                cn.push('二');
                i += 1;
            }
            ("l", Some("iang")) => {
                // Distinguish "两" (tone 3) from "亮" (tone 4, brightness)
                if next_tone == 3 {
                    cn.push('两');
                }
                i += 2;
            }
            ("s", Some("an")) if next_tone == 1 => {
                cn.push('三');
                i += 2;
            }
            ("w", Some("u")) if next_tone == 3 => {
                cn.push('五');
                i += 2;
            }
            ("l", Some("iu")) if next_tone == 4 => {
                cn.push('六');
                i += 2;
            }
            ("q", Some("i")) if next_tone == 1 => {
                cn.push('七');
                i += 2;
            }
            ("b", Some("a")) if next_tone == 1 => {
                cn.push('八');
                i += 2;
            }
            ("j", Some("iu")) if next_tone == 3 => {
                cn.push('九');
                i += 2;
            }
            ("b", Some("ai")) if next_tone == 3 => {
                cn.push('百');
                i += 2;
            }
            ("q", Some("ian")) if next_tone == 1 => {
                cn.push('千');
                i += 2;
            }
            ("d", Some("ian")) if !cn.is_empty() && next_tone == 3 => {
                cn.push('点');
                i += 2;
            }
            ("b", Some("an")) if !cn.is_empty() && next_tone == 4 => {
                cn.push('半');
                i += 2;
            }
            ("f", Some("u")) if cn.is_empty() && next_tone == 4 => {
                cn.push('负');
                i += 2;
            }
            ("d", Some("u")) if !cn.is_empty() && next_tone == 4 => {
                cn.push('度');
                i += 2;
            }
            ("d", Some("ang")) if !cn.is_empty() => {
                cn.push('档');
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }

    if cn.is_empty() {
        Ok(None)
    } else {
        Ok(parse_chinese_number(&cn))
    }
}

fn next_looks_numeric_or_unit(rest: &[u16]) -> bool {
    if rest.is_empty() {
        return true; // End of value_span after sh/s + i
    }
    let b0 = base_phoneme_sym(rest[0]);
    let b1 = rest.get(1).copied().map(base_phoneme_sym);
    matches!(
        (b0, b1),
        ("d", Some("u" | "ang" | "ian"))
            | ("b", Some("an" | "a" | "ai"))
            | ("sh", Some("i"))
            | ("s", Some("i" | "an"))
            | ("y", Some("i"))
            | ("er", _)
            | ("w", Some("u"))
            | ("l", Some("iu" | "ing"))
            | ("q", Some("i"))
            | ("j", Some("iu"))
    )
}

/// Deterministic parser for Chinese and Arabic numbers in spoken smart-home phrases.
pub fn parse_chinese_number(text: &str) -> Option<f64> {
    let raw = text.trim();
    if raw.is_empty() {
        return None;
    }

    // Prefer the value tail after trigger verbs ("调到", "设为", "设成", "设定到", "调整到",
    // "开到", "调成", "改为", "改成") so model digits like "空气净化器 4 Lite" never hijack target values.
    let mut target_slice = raw;
    let mut best_anchor_end = 0usize;
    for kw in [
        "设定到",
        "调整到",
        "调到",
        "设为",
        "设成",
        "开到",
        "调成",
        "改为",
        "改成",
        "定到",
    ] {
        if let Some(pos) = raw.rfind(kw) {
            let end = pos + kw.len();
            if end > best_anchor_end && end < raw.len() {
                best_anchor_end = end;
            }
        }
    }
    if best_anchor_end > 0 {
        target_slice = &raw[best_anchor_end..];
    }

    // Strip "百分之" prefix so "百分之五" parses as 5.0 instead of capturing "百" -> 100.0!
    let cleaned = target_slice.replace("百分之", "");
    let normalized = cleaned.trim();

    if let Some(v) = extract_last_arabic_number(normalized) {
        let has_half = normalized.contains("度半") || normalized.ends_with('半');
        let adjusted = if has_half && v.fract().abs() < 1e-9 {
            if v >= 0.0 { v + 0.5 } else { v - 0.5 }
        } else {
            v
        };
        return Some(adjusted);
    }

    let chars: Vec<char> = normalized.chars().collect();
    let mut best_span: Option<(usize, usize)> = None;
    let mut i = 0usize;
    while i < chars.len() {
        if is_cn_num_start(chars[i]) {
            let start = i;
            i += 1;
            while i < chars.len() && is_cn_num_cont(chars[i]) {
                i += 1;
            }
            let end = i;
            let mut has_half = false;
            if end < chars.len() && (chars[end] == '度' || chars[end] == '档') {
                if end + 1 < chars.len() && chars[end + 1] == '半' {
                    has_half = true;
                }
            } else if end > start && chars[end - 1] == '半' {
                has_half = true;
            }
            // Use `>=` so later/equal-length spans win over earlier incidental single-char numerals
            if best_span.is_none() || (end - start) >= (best_span.unwrap().1 - best_span.unwrap().0)
            {
                best_span = Some((start, end));
            }
            if has_half && let Some(val) = parse_cn_num_slice(&chars[start..end], true) {
                return Some(val);
            }
        } else {
            i += 1;
        }
    }

    if let Some((start, end)) = best_span {
        let has_half = (end < chars.len() && chars[end] == '半')
            || (end + 1 < chars.len()
                && (chars[end] == '度' || chars[end] == '档')
                && chars[end + 1] == '半')
            || (end > start && chars[end - 1] == '半');
        return parse_cn_num_slice(&chars[start..end], has_half);
    }

    None
}

fn extract_last_arabic_number(s: &str) -> Option<f64> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    let mut last_val: Option<f64> = None;
    while i < bytes.len() {
        let b = bytes[i];
        let neg_sign = b == b'-' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit();
        if b.is_ascii_digit() || neg_sign {
            let start = i;
            if neg_sign {
                i += 1;
            }
            let mut seen_dot = false;
            while i < bytes.len() {
                if bytes[i].is_ascii_digit() {
                    i += 1;
                } else if bytes[i] == b'.'
                    && !seen_dot
                    && i + 1 < bytes.len()
                    && bytes[i + 1].is_ascii_digit()
                {
                    seen_dot = true;
                    i += 1;
                } else {
                    break;
                }
            }
            if let Ok(v) = s[start..i].parse::<f64>()
                && v.is_finite()
            {
                last_val = Some(v);
            }
            continue;
        }
        i += 1;
    }
    last_val
}

fn is_cn_num_start(c: char) -> bool {
    matches!(
        c,
        '负' | '零'
            | '〇'
            | '一'
            | '二'
            | '两'
            | '三'
            | '四'
            | '五'
            | '六'
            | '七'
            | '八'
            | '九'
            | '十'
            | '百'
            | '千'
            | '半'
    )
}

fn is_cn_num_cont(c: char) -> bool {
    is_cn_num_start(c) || c == '点'
}

fn cn_digit(c: char) -> Option<f64> {
    match c {
        '零' | '〇' => Some(0.0),
        '一' => Some(1.0),
        '二' | '两' => Some(2.0),
        '三' => Some(3.0),
        '四' => Some(4.0),
        '五' => Some(5.0),
        '六' => Some(6.0),
        '七' => Some(7.0),
        '八' => Some(8.0),
        '九' => Some(9.0),
        _ => None,
    }
}

fn parse_cn_num_slice(chars: &[char], has_half: bool) -> Option<f64> {
    if chars.is_empty() {
        return None;
    }
    let mut idx = 0usize;
    let negative = if chars[0] == '负' {
        idx += 1;
        true
    } else {
        false
    };
    let slice = &chars[idx..];
    if slice.is_empty() {
        return None;
    }
    if slice == ['半'] {
        return Some(if negative { -0.5 } else { 0.5 });
    }

    let (core, trail_half) = if slice.last() == Some(&'半') {
        (&slice[..slice.len() - 1], true)
    } else {
        (slice, has_half)
    };
    if core.is_empty() {
        return None;
    }

    let (int_part, frac_part) = if let Some(dot_pos) = core.iter().position(|&c| c == '点') {
        (&core[..dot_pos], Some(&core[dot_pos + 1..]))
    } else {
        (core, None)
    };

    let int_val = parse_cn_integer(int_part)?;
    let mut total = int_val;

    if let Some(frac) = frac_part {
        if frac.is_empty() {
            return None;
        }
        let mut mul = 0.1f64;
        for &c in frac {
            let d = cn_digit(c)?;
            total += d * mul;
            mul *= 0.1;
        }
    } else if trail_half {
        total += 0.5;
    }

    Some(if negative { -total } else { total })
}

fn parse_cn_integer(chars: &[char]) -> Option<f64> {
    if chars.is_empty() {
        return None;
    }
    if !chars.iter().any(|c| matches!(c, '十' | '百' | '千')) {
        if chars.len() == 1 {
            return cn_digit(chars[0]);
        }
        let mut acc = 0.0f64;
        for &c in chars {
            acc = acc * 10.0 + cn_digit(c)?;
        }
        return Some(acc);
    }

    let mut total = 0.0f64;
    let mut current: Option<f64> = None;
    let mut last_unit = 1.0f64;
    for &c in chars {
        if let Some(d) = cn_digit(c) {
            current = Some(d);
            last_unit = 1.0;
        } else {
            let unit = match c {
                '十' => 10.0,
                '百' => 100.0,
                '千' => 1000.0,
                _ => return None,
            };
            let factor = current.take().unwrap_or(1.0);
            total += factor * unit;
            last_unit = unit;
        }
    }
    if let Some(rem) = current {
        if last_unit >= 100.0 && chars.len() >= 2 && chars[chars.len() - 2] != '零' {
            total += rem * (last_unit / 10.0);
        } else {
            total += rem;
        }
    }
    Some(total)
}

/// Validates `value` strictly against `[min, max]` and quantizes to `step` without silent clamping.
pub fn validate_range_strict(
    value: f64,
    min: f64,
    max: f64,
    step: f64,
) -> Result<f64, RangeValidationError> {
    if !value.is_finite() {
        return Err(RangeValidationError::NonFinite);
    }
    if !min.is_finite() || !max.is_finite() || min > max {
        return Err(RangeValidationError::InvalidBounds);
    }
    if value < min || value > max {
        return Err(RangeValidationError::OutOfRange { value, min, max });
    }
    let safe_step = if step.is_finite() && step > 0.0 {
        step
    } else {
        1.0
    };
    let max_steps = ((max - min) / safe_step + 1e-9).floor();
    let steps = ((value - min) / safe_step).round().max(0.0).min(max_steps);
    let quantized = min + steps * safe_step;
    let rounded = (quantized * 1e8).round() / 1e8;
    Ok(rounded)
}

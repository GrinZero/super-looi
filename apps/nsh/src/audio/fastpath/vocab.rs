//! Single-source 263-token tone-marked Mandarin + English ARPAbet G2P & phonetic distance engine.
//!
//! Matches `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/tokens.txt` and `tools/fastpath-train/tokens_263.py`
//! bit-for-bit, covering 20,892/20,902 Unicode CJK Unified Ideographs (`U+4E00..=U+9FA5`) in `O(1)` time.

use super::pinyin_table::{
    BASE_PHONEME_ID, BASE_SYMS, CJK_END, CJK_PINYIN_PACKED, CJK_START, INITIAL_TOK_IDS,
    PHONEME_VOCAB_263, TONE_OF_TOK,
};

pub use super::pinyin_table::{S_ID, SH_ID, UNK_ID, VOCAB_SIZE};

pub fn vocab_id(sym: &str) -> Option<u16> {
    PHONEME_VOCAB_263
        .iter()
        .position(|&s| s == sym)
        .map(|i| i as u16)
}

#[inline]
pub fn token_sym(id: u16) -> &'static str {
    PHONEME_VOCAB_263
        .get(id as usize)
        .copied()
        .unwrap_or("<unk>")
}

#[inline]
pub fn base_phoneme_id(id: u16) -> u8 {
    BASE_PHONEME_ID
        .get(id as usize)
        .copied()
        .unwrap_or(BASE_PHONEME_ID[UNK_ID as usize])
}

#[inline]
pub fn base_phoneme_sym(id: u16) -> &'static str {
    BASE_SYMS
        .get(base_phoneme_id(id) as usize)
        .copied()
        .unwrap_or("<unk>")
}

#[inline]
pub fn tone_of_token(id: u16) -> u8 {
    TONE_OF_TOK.get(id as usize).copied().unwrap_or(0)
}

/// Returns `true` when two base (tone-stripped) symbols belong to a Mandarin dialect confusion pair:
/// `z/zh`, `c/ch`, `s/sh`, `n/l`, `f/h`, `r/l`, `in/ing`, `en/eng`, `an/ang`.
pub fn is_fuzzy_base_pair(sa: &str, sb: &str) -> bool {
    if sa == sb {
        return true;
    }
    matches!(
        (sa, sb),
        ("z", "zh")
            | ("zh", "z")
            | ("c", "ch")
            | ("ch", "c")
            | ("s", "sh")
            | ("sh", "s")
            | ("n", "l")
            | ("l", "n")
            | ("f", "h")
            | ("h", "f")
            | ("r", "l")
            | ("l", "r")
            | ("in", "ing")
            | ("ing", "in")
            | ("en", "eng")
            | ("eng", "en")
            | ("an", "ang")
            | ("ang", "an")
            | ("ian", "iang")
            | ("iang", "ian")
            | ("uan", "uang")
            | ("uang", "uan")
    )
}

/// Returns `true` for close acoustic stop/vowel neighbors occasionally confused by 3M Zipformer under noise.
fn is_close_acoustic_neighbor(sa: &str, sb: &str) -> bool {
    matches!(
        (sa, sb),
        ("b", "p")
            | ("p", "b")
            | ("b", "f")
            | ("f", "b")
            | ("d", "t")
            | ("t", "d")
            | ("d", "b")
            | ("b", "d")
            | ("g", "k")
            | ("k", "g")
            | ("j", "q")
            | ("q", "j")
            | ("j", "zh")
            | ("zh", "j")
            | ("q", "ch")
            | ("ch", "q")
            | ("x", "sh")
            | ("sh", "x")
            | ("t", "c")
            | ("c", "t")
            | ("e", "o")
            | ("o", "e")
            | ("uo", "o")
            | ("o", "uo")
            | ("eng", "ong")
            | ("ong", "eng")
            | ("en", "un")
            | ("un", "en")
            | ("ao", "ou")
            | ("ou", "ao")
            | ("ai", "ei")
            | ("ei", "ai")
            | ("i", "u")
            | ("u", "i")
            | ("ie", "i")
            | ("i", "ie")
            | ("ia", "ie")
            | ("ie", "ia")
            | ("uan", "an")
            | ("an", "uan")
    )
}

/// Acoustic substitution cost in `[0.0, 1.0]` between two 263-vocab phoneme IDs.
#[inline]
pub fn phoneme_sub_cost(a: u16, b: u16) -> f32 {
    if a == b {
        return 0.0;
    }
    let ba = base_phoneme_id(a);
    let bb = base_phoneme_id(b);
    if ba == bb {
        return 0.10; // Tone-only difference (very common across accents / noise)
    }
    let sa = BASE_SYMS.get(ba as usize).copied().unwrap_or("");
    let sb = BASE_SYMS.get(bb as usize).copied().unwrap_or("");
    if is_fuzzy_base_pair(sa, sb) {
        return 0.18;
    }
    if is_close_acoustic_neighbor(sa, sb) {
        return 0.45;
    }
    1.0
}

#[inline]
pub fn is_fuzzy_phoneme_equiv(a: u16, b: u16) -> bool {
    phoneme_sub_cost(a, b) <= 0.20
}

/// Converts arbitrary Chinese / ASCII / mixed smart-home & plugin text into 263-token tone-marked
/// phoneme IDs matching `sherpa-onnx-kws-zipformer-zh-en-3M` and `tokens_263.py`.
pub fn text_to_phonemes(text: &str) -> Vec<u16> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = Vec::with_capacity(n * 2);
    let mut i = 0usize;

    while i < n {
        let ch = chars[i];
        if ch.is_ascii_alphabetic() {
            let start = i;
            while i < n && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let word: String = chars[start..i]
                .iter()
                .map(|c| c.to_ascii_lowercase())
                .collect();
            push_english_word(&word, &mut out);
            continue;
        }
        if ch.is_ascii_digit() {
            push_digit_syllable(ch, &mut out);
            i += 1;
            continue;
        }
        let cp = ch as u32;
        if (CJK_START..=CJK_END).contains(&cp) {
            let prev = i.checked_sub(1).and_then(|k| chars.get(k).copied());
            let next = chars.get(i + 1).copied();
            if let Some((ini, fin)) = polyphone_override(ch, prev, next) {
                if let Some(i_sym) = ini
                    && let Some(id) = vocab_id(i_sym)
                {
                    out.push(id);
                }
                if let Some(id) = vocab_id(fin) {
                    out.push(id);
                }
            } else {
                let packed = CJK_PINYIN_PACKED[(cp - CJK_START) as usize];
                if packed != 0 {
                    let ini_idx = (packed >> 9) as usize;
                    let fin_id = packed & 0x01FF;
                    if ini_idx > 0 && ini_idx < INITIAL_TOK_IDS.len() {
                        out.push(INITIAL_TOK_IDS[ini_idx]);
                    }
                    if (fin_id as usize) < VOCAB_SIZE {
                        out.push(fin_id);
                    }
                }
            }
            i += 1;
            continue;
        }
        if ch == '〇' {
            if let Some(id) = vocab_id("l") {
                out.push(id);
            }
            if let Some(id) = vocab_id("íng") {
                out.push(id);
            }
        }
        i += 1;
    }
    out
}

fn push_digit_syllable(ch: char, out: &mut Vec<u16>) {
    let pair: (Option<&str>, &str) = match ch {
        '0' => (Some("l"), "íng"),
        '1' => (Some("y"), "ī"),
        '2' => (None, "èr"),
        '3' => (Some("s"), "ān"),
        '4' => (Some("s"), "ì"),
        '5' => (Some("w"), "ǔ"),
        '6' => (Some("l"), "iù"),
        '7' => (Some("q"), "ī"),
        '8' => (Some("b"), "ā"),
        '9' => (Some("j"), "iǔ"),
        _ => return,
    };
    if let Some(ini) = pair.0
        && let Some(id) = vocab_id(ini)
    {
        out.push(id);
    }
    if let Some(id) = vocab_id(pair.1) {
        out.push(id);
    }
}

fn push_english_word(word: &str, out: &mut Vec<u16>) {
    let syms: Option<&[&str]> = match word {
        "pro" => Some(&["P", "R", "OW1"]),
        "max" => Some(&["M", "AE1", "K", "S"]),
        "mini" => Some(&["M", "IH1", "N", "IY0"]),
        "lite" => Some(&["L", "AY1", "T"]),
        "air" => Some(&["EH1", "R"]),
        "plus" => Some(&["P", "L", "AH1", "S"]),
        "ultra" => Some(&["AH1", "L", "T", "R", "AH0"]),
        "redmi" => Some(&["R", "EH1", "D", "M", "IY0"]),
        "xiaomi" => Some(&["SH", "AW1", "M", "IY0"]),
        "mi" => Some(&["M", "IY1"]),
        "mijia" => Some(&["m", "ǐ", "j", "iā"]),
        "wifi" => Some(&["W", "AY1", "F", "AY1"]),
        "tv" => Some(&["T", "IY1", "V", "IY1"]),
        "led" => Some(&["EH1", "L", "IY1", "D", "IY1"]),
        "ac" => Some(&["EY1", "S", "IY1"]),
        "usb" => Some(&["Y", "UW1", "EH1", "S", "B", "IY1"]),
        "rgb" => Some(&["AA1", "R", "JH", "IY1", "B", "IY1"]),
        "app" => Some(&["AE1", "P"]),
        "home" => Some(&["HH", "OW1", "M"]),
        "light" => Some(&["L", "AY1", "T"]),
        "lights" => Some(&["L", "AY1", "T", "S"]),
        "smart" => Some(&["S", "M", "AA1", "R", "T"]),
        "dyson" => Some(&["D", "AY1", "S", "AH0", "N"]),
        "sony" => Some(&["S", "OW1", "N", "IY0"]),
        "apple" => Some(&["AE1", "P", "AH0", "L"]),
        "cool" => Some(&["K", "UW1", "L"]),
        "heat" => Some(&["HH", "IY1", "T"]),
        "auto" => Some(&["AO1", "T", "OW0"]),
        "sleep" => Some(&["S", "L", "IY1", "P"]),
        "fan" => Some(&["F", "AE1", "N"]),
        "dry" => Some(&["D", "R", "AY1"]),
        "high" => Some(&["HH", "AY1"]),
        "low" => Some(&["L", "OW1"]),
        "medium" => Some(&["M", "IY1", "D", "IY0", "AH0", "M"]),
        "silent" => Some(&["S", "AY1", "L", "AH0", "N", "T"]),
        "strong" => Some(&["S", "T", "R", "AO1", "NG"]),
        "standard" => Some(&["S", "T", "AE1", "N", "D", "ER0", "D"]),
        "please" => Some(&["P", "L", "IY1", "Z"]),
        "turn" => Some(&["T", "ER1", "N"]),
        "on" => Some(&["AA1", "N"]),
        "off" => Some(&["AO1", "F"]),
        "open" => Some(&["OW1", "P", "AH0", "N"]),
        "close" => Some(&["K", "L", "OW1", "Z"]),
        "stop" => Some(&["S", "T", "AA1", "P"]),
        "weather" => Some(&["W", "EH1", "DH", "ER0"]),
        "music" => Some(&["M", "Y", "UW1", "Z", "IH0", "K"]),
        "play" => Some(&["P", "L", "EY1"]),
        "check" => Some(&["CH", "EH1", "K"]),
        "settings" => Some(&["S", "EH1", "T", "IH0", "NG", "Z"]),
        _ => None,
    };
    if let Some(list) = syms {
        for s in list {
            if let Some(id) = vocab_id(s) {
                out.push(id);
            }
        }
        return;
    }
    for ch in word.chars() {
        let letters: &[&str] = match ch {
            'a' => &["EY1"],
            'b' => &["B", "IY1"],
            'c' => &["S", "IY1"],
            'd' => &["D", "IY1"],
            'e' => &["IY1"],
            'f' => &["EH1", "F"],
            'g' => &["JH", "IY1"],
            'h' => &["EY1", "CH"],
            'i' => &["AY1"],
            'j' => &["JH", "EY1"],
            'k' => &["K", "EY1"],
            'l' => &["EH1", "L"],
            'm' => &["EH1", "M"],
            'n' => &["EH1", "N"],
            'o' => &["OW1"],
            'p' => &["P", "IY1"],
            'q' => &["K", "Y", "UW1"],
            'r' => &["AA1", "R"],
            's' => &["EH1", "S"],
            't' => &["T", "IY1"],
            'u' => &["Y", "UW1"],
            'v' => &["V", "IY1"],
            'w' => &["D", "AH1", "B", "AH0", "L", "Y", "UW0"],
            'x' => &["EH1", "K", "S"],
            'y' => &["W", "AY1"],
            'z' => &["Z", "IY1"],
            _ => &["<unk>"],
        };
        for s in letters {
            if let Some(id) = vocab_id(s) {
                out.push(id);
            }
        }
    }
}

/// High-frequency context-aware polyphone rules matching `tokens_263.py::polyphone_override` 1:1.
fn polyphone_override(
    ch: char,
    prev: Option<char>,
    next: Option<char>,
) -> Option<(Option<&'static str>, &'static str)> {
    match ch {
        '调' => {
            if matches!(
                next,
                Some(
                    '高' | '低'
                        | '大'
                        | '小'
                        | '暗'
                        | '亮'
                        | '到'
                        | '节'
                        | '整'
                        | '成'
                        | '为'
                        | '一'
                )
            ) || matches!(prev, Some('空' | '微'))
            {
                Some((Some("t"), "iáo"))
            } else {
                Some((Some("d"), "iào"))
            }
        }
        '重' => {
            if matches!(next, Some('新' | '启' | '置' | '复' | '播')) {
                Some((Some("ch"), "óng"))
            } else {
                Some((Some("zh"), "òng"))
            }
        }
        '长' => {
            if matches!(next, Some('度' | '期' | '按' | '亮' | '时'))
                || matches!(prev, Some('波' | '时'))
            {
                Some((Some("ch"), "áng"))
            } else {
                Some((Some("zh"), "ǎng"))
            }
        }
        '乐' => {
            if matches!(prev, Some('音')) {
                Some((Some("y"), "uè"))
            } else {
                Some((Some("l"), "è"))
            }
        }
        '亮' => Some((Some("l"), "iàng")),
        '不' => {
            if matches!(
                next,
                Some(
                    '要' | '用'
                        | '亮'
                        | '对'
                        | '是'
                        | '会'
                        | '热'
                        | '够'
                        | '动'
                        | '看'
                        | '放'
                        | '算'
                        | '必'
                        | '去'
                        | '让'
                )
            ) {
                Some((Some("b"), "ú"))
            } else {
                Some((Some("b"), "ù"))
            }
        }
        '一' => Some((Some("y"), "ī")),
        '的' => Some((Some("d"), "e")),
        '了' => Some((Some("l"), "e")),
        '吗' => Some((Some("m"), "a")),
        '呢' => Some((Some("n"), "e")),
        '吧' => Some((Some("b"), "a")),
        '啊' => Some((None, "a")),
        '么' => Some((Some("m"), "e")),
        '差' if matches!(next, Some('不')) => Some((Some("ch"), "à")),
        '还' if matches!(next, Some('是' | '有' | '要' | '没' | '在' | '能' | '不')) => {
            Some((Some("h"), "ái"))
        }
        '干' if matches!(prev, Some('烘' | '风' | '抽' | '甩' | '脱'))
            || matches!(next, Some('燥' | '净' | '衣')) =>
        {
            Some((Some("g"), "ān"))
        }
        '扇' if matches!(prev, Some('风' | '电' | '吊' | '排')) => Some((Some("sh"), "àn")),
        '省' if matches!(next, Some('电' | '能' | '水')) => Some((Some("sh"), "ěng")),
        '间' => Some((Some("j"), "iān")),
        '屏' => Some((Some("p"), "íng")),
        '落' => Some((Some("l"), "uò")),
        '给' => Some((Some("g"), "ěi")),
        '把' => Some((Some("b"), "ǎ")),
        '别' => Some((Some("b"), "ié")),
        '没' => Some((Some("m"), "éi")),
        '和' => Some((Some("h"), "é")),
        '着' => Some((Some("zh"), "e")),
        '都' => Some((Some("d"), "ōu")),
        '觉' => {
            if matches!(prev, Some('睡')) {
                Some((Some("j"), "iào"))
            } else {
                Some((Some("j"), "ué"))
            }
        }
        '数' if matches!(next, Some('字' | '值' | '据' | '量'))
            || matches!(prev, Some('度' | '档' | '分' | '参')) =>
        {
            Some((Some("sh"), "ù"))
        }
        '好' => Some((Some("h"), "ǎo")),
        '得' => Some((Some("d"), "e")),
        '地' => Some((Some("d"), "ì")),
        '行' => Some((Some("x"), "íng")),
        _ => None,
    }
}

/// Semi-global local alignment similarity in `[0.0, 1.0]` finding the best contiguous span of `needle`
/// inside `haystack` (free start/end gaps on `haystack`, weighted acoustic substitution cost).
///
/// Unlike global edit distance, extra surrounding command words ("帮我把客厅的...打开") never dilute
/// the match score of a short entity alias ("台灯").
pub fn semi_global_phoneme_match(haystack: &[u16], needle: &[u16]) -> f32 {
    if haystack.is_empty() || needle.is_empty() {
        return 0.0;
    }
    let m = needle.len();
    let n = haystack.len();
    let gap_cost = 0.85f32;
    let mut prev = vec![0.0f32; n + 1];
    let mut curr = vec![0.0f32; n + 1];

    // Free leading gap in haystack: dp[0][j] = 0.0
    for i in 1..=m {
        curr[0] = i as f32 * gap_cost;
        let nt = needle[i - 1];
        for j in 1..=n {
            let sub = prev[j - 1] + phoneme_sub_cost(nt, haystack[j - 1]);
            let del = prev[j] + gap_cost;
            let ins = curr[j - 1] + gap_cost;
            curr[j] = sub.min(del).min(ins);
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    // Free trailing gap in haystack: min over all ending positions j in 0..=n
    let min_dist = prev.iter().copied().fold(f32::INFINITY, f32::min);
    (1.0 - min_dist / m as f32).clamp(0.0, 1.0)
}

/// Global edit-distance similarity in `[0.0, 1.0]` with acoustic confusion costs (for comparing
/// a predicted `[device_span]` against an alias directly).
pub fn global_phoneme_similarity(a: &[u16], b: &[u16]) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let m = a.len();
    let n = b.len();
    let gap = 0.90f32;
    let mut prev: Vec<f32> = (0..=n).map(|j| j as f32 * gap).collect();
    let mut curr = vec![0.0f32; n + 1];
    for i in 1..=m {
        curr[0] = i as f32 * gap;
        for j in 1..=n {
            let sub = prev[j - 1] + phoneme_sub_cost(a[i - 1], b[j - 1]);
            let del = prev[j] + gap;
            let ins = curr[j - 1] + gap;
            curr[j] = sub.min(del).min(ins);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    let dist = prev[n];
    (1.0 - dist / (m.max(n) as f32)).clamp(0.0, 1.0)
}

/// Checks whether `haystack` contains a tone-stripped (or fuzzy) contiguous match of `needle`
/// with similarity >= `threshold`.
pub fn contains_phoneme_cue(haystack: &[u16], needle: &[u16], threshold: f32) -> bool {
    if needle.is_empty() || haystack.len() + 1 < needle.len() {
        return false;
    }
    semi_global_phoneme_match(haystack, needle) >= threshold
}

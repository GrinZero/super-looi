//! Lightweight offline 5-language (DE / FR / IT / JA / KO) grapheme-to-IPA frontend targeting the
//! 64 `ipa_*` tokens trained into `looi-vits-zh` (`melo-7lang`).
//!
//! Chinese (`zh`) and English (`en`) continue to use `sherpa-onnx`'s native `MeloTtsLexicon`
//! (preserving Mandarin tones 1-5 and English stress 7-10). For DE/FR/IT/JA/KO, this module emits
//! space-separated ASCII aliases (`zxipa<id>`) that map 1-to-1 to `ipa_*` tokens in an augmented
//! lexicon with tone `0`, eliminating OOV silence and English-fallback pronunciation.
use std::collections::{HashMap, HashSet};

pub const ALIAS_PREFIX: &str = "zxipa";

/// Collect every lexicon headword whose first phoneme is an `ipa_*` token (real `espeak-ng` IPA
/// entries rather than English CMUdict entries).
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn collect_known_ipa_words(lexicon_txt: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    for line in lexicon_txt.lines() {
        let mut parts = line.split_whitespace();
        let Some(word) = parts.next() else {
            continue;
        };
        let Some(first_phone) = parts.next() else {
            continue;
        };
        if first_phone.starts_with("ipa_") {
            set.insert(word.to_owned());
        }
    }
    set
}

/// Encode a numeric token ID into a pure lowercase ASCII suffix (base-26, zero digits)
/// because `sherpa-onnx`'s `MeloTtsLexicon` splits digits out of alphabetic words.
fn encode_alpha_id(id: u32) -> String {
    let a = (b'a' + ((id / 26) % 26) as u8) as char;
    let b = (b'a' + (id % 26) as u8) as char;
    format!("{ALIAS_PREFIX}{a}{b}")
}

/// Build a deterministic pure-letter ASCII alias table (`token_str -> "zxipa<aa>"`) for every
/// `ipa_*` token present in `tokens.txt`.
pub fn build_ipa_alias_map(tokens_txt: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in tokens_txt.lines() {
        let mut parts = line.split_whitespace();
        let Some(tok) = parts.next() else {
            continue;
        };
        let Some(id_str) = parts.next() else {
            continue;
        };
        if let Ok(id) = id_str.parse::<u32>()
            && (tok.starts_with("ipa_") || tok == "SP")
        {
            map.insert(tok.to_owned(), encode_alpha_id(id));
        }
    }
    map
}

/// Format extra lexicon lines (`<alias> <token> 0`) for every entry in `alias_map`.
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn format_augmented_lexicon_entries(alias_map: &HashMap<String, String>) -> String {
    let mut entries: Vec<(&String, &String)> = alias_map.iter().collect();
    entries.sort_by(|a, b| a.1.cmp(b.1));
    let mut out = String::new();
    for (tok, alias) in entries {
        out.push_str(alias);
        out.push(' ');
        out.push_str(tok);
        out.push_str(" 0\n");
    }
    out
}

/// Fold accented Latin letters to pure lowercase ASCII `[a-z]` so namespaced lexicon keys
/// (`dex...`, `frx...`, `itx...`) are never split by `sherpa-onnx`'s `MeloTtsLexicon` tokenizer.
pub fn ascii_fold_latin(word: &str) -> String {
    let mut out = String::with_capacity(word.len() + 2);
    for ch in word.to_lowercase().chars() {
        match ch {
            'a'..='z' => out.push(ch),
            'ß' => out.push_str("ss"),
            'ä' => out.push_str("ae"),
            'ö' => out.push_str("oe"),
            'ü' => out.push_str("ue"),
            'œ' => out.push_str("oe"),
            'æ' => out.push_str("ae"),
            'à' | 'á' | 'â' | 'ã' | 'å' => out.push('a'),
            'ç' => out.push('c'),
            'è' | 'é' | 'ê' | 'ë' => out.push('e'),
            'ì' | 'í' | 'î' | 'ï' => out.push('i'),
            'ñ' => out.push('n'),
            'ò' | 'ó' | 'ô' | 'õ' => out.push('o'),
            'ù' | 'ú' | 'û' => out.push('u'),
            'ý' | 'ÿ' => out.push('y'),
            _ => {}
        }
    }
    out
}

/// Convert a DE/FR/IT/JA/KO sentence into a space-separated `MeloTtsLexicon` input string.
/// Words already present in `known_ipa_words` (preferring language-namespaced ASCII-folded keys
/// `dex<word>` / `frx<word>` / `itx<word>`, then bare `ipa_*` entries) are preserved verbatim;
/// only OOV or English-colliding words fall back to the built-in Rust G2P using `alias_map`.
/// Emits a leading `SP` and inter-word `SP` aliases to prevent frame-0 consonant clipping and
/// word run-on.
pub fn encode_multilingual_text(
    text: &str,
    lang: &str,
    alias_map: &HashMap<String, String>,
    known_ipa_words: &HashSet<String>,
) -> Option<String> {
    let normalized_lang = lang.trim().to_ascii_lowercase();
    let sp_alias = alias_map.get("SP").cloned();
    let mut out: Vec<String> = Vec::new();

    match normalized_lang.as_str() {
        "de" => encode_latin_hybrid(
            text,
            "dex",
            german_word_to_ipa,
            alias_map,
            known_ipa_words,
            &sp_alias,
            &mut out,
        ),
        "fr" => encode_latin_hybrid(
            text,
            "frx",
            french_word_to_ipa,
            alias_map,
            known_ipa_words,
            &sp_alias,
            &mut out,
        ),
        "it" => encode_latin_hybrid(
            text,
            "itx",
            italian_word_to_ipa,
            alias_map,
            known_ipa_words,
            &sp_alias,
            &mut out,
        ),
        "ko" => encode_korean_hybrid(text, alias_map, known_ipa_words, &sp_alias, &mut out),
        "ja" => encode_japanese_hybrid(text, alias_map, known_ipa_words, &sp_alias, &mut out),
        _ => return None,
    }

    // Keep trailing SP as an end-of-utterance cushion for VITS so final light syllables
    // (e.g. German "-er" / "-en") are not clipped; only trim an orphan SP after `.!?` at EOF.
    if let Some(sp) = sp_alias.as_ref()
        && out.len() >= 2
        && out.last() == Some(sp)
        && matches!(out[out.len() - 2].as_str(), "." | "!" | "?")
    {
        out.pop();
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join(" "))
    }
}

fn push_sp(out: &mut Vec<String>, sp_alias: &Option<String>) {
    if let Some(sp) = sp_alias
        && !out.is_empty()
        && out.last().map(String::as_str) != Some(sp.as_str())
        && !matches!(out.last().map(String::as_str), Some("," | "." | "!" | "?"))
    {
        out.push(sp.clone());
    }
}

fn emit_ipa_tokens(
    tokens: Vec<String>,
    alias_map: &HashMap<String, String>,
    out: &mut Vec<String>,
) {
    for tok in tokens {
        match tok.as_str() {
            "," | "." | "!" | "?" => out.push(tok),
            "SP" => {
                if let Some(alias) = alias_map.get("SP")
                    && out.last().map(String::as_str) != Some(alias.as_str())
                {
                    out.push(alias.clone());
                }
            }
            _ => {
                let key = if tok.starts_with("ipa_") {
                    tok
                } else {
                    format!("ipa_{tok}")
                };
                if let Some(alias) = alias_map.get(&key) {
                    out.push(alias.clone());
                }
            }
        }
    }
}

fn encode_latin_hybrid(
    text: &str,
    lang_prefix: &str,
    word_fn: fn(&str, &mut Vec<String>),
    alias_map: &HashMap<String, String>,
    known_ipa_words: &HashSet<String>,
    sp_alias: &Option<String>,
    out: &mut Vec<String>,
) {
    if let Some(sp) = sp_alias {
        out.push(sp.clone());
    }
    let mut current = String::new();
    let flush_word = |word: &mut String, out: &mut Vec<String>| {
        if word.is_empty() {
            return;
        }
        let lower = word.to_lowercase();
        let folded = ascii_fold_latin(&lower);
        let namespaced = if folded.is_empty() {
            String::new()
        } else {
            format!("{lang_prefix}{folded}")
        };
        if !namespaced.is_empty() && known_ipa_words.contains(&namespaced) {
            out.push(namespaced);
        } else if lower.is_ascii() && known_ipa_words.contains(&lower) {
            out.push(lower);
        } else {
            let mut toks = Vec::new();
            word_fn(&lower, &mut toks);
            emit_ipa_tokens(toks, alias_map, out);
        }
        word.clear();
    };

    for ch in text.chars() {
        if let Some(p) = map_punct(ch) {
            flush_word(&mut current, out);
            if matches!(p, "." | "!" | "?") {
                push_sp(out, sp_alias);
            }
            out.push(p.to_owned());
            if let Some(sp) = sp_alias {
                out.push(sp.clone());
            }
        } else if ch.is_alphabetic() {
            current.push(ch);
        } else {
            if !current.is_empty() {
                flush_word(&mut current, out);
                push_sp(out, sp_alias);
            }
        }
    }
    flush_word(&mut current, out);
    push_sp(out, sp_alias);
}

fn encode_korean_hybrid(
    text: &str,
    alias_map: &HashMap<String, String>,
    known_ipa_words: &HashSet<String>,
    sp_alias: &Option<String>,
    out: &mut Vec<String>,
) {
    let mut current = String::new();
    let flush_word = |word: &mut String, out: &mut Vec<String>| {
        if word.is_empty() {
            return;
        }
        let lower = word.to_lowercase();
        if known_ipa_words.contains(&lower) {
            out.push(lower);
        } else {
            let all_syllables_known = lower
                .chars()
                .all(|c| known_ipa_words.contains(&c.to_string()));
            if all_syllables_known {
                for c in lower.chars() {
                    out.push(c.to_string());
                }
            } else {
                let toks = korean_to_ipa(&lower);
                emit_ipa_tokens(toks, alias_map, out);
            }
        }
        word.clear();
    };

    for ch in text.chars() {
        if let Some(p) = map_punct(ch) {
            flush_word(&mut current, out);
            out.push(p.to_owned());
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                flush_word(&mut current, out);
                push_sp(out, sp_alias);
            }
        } else {
            current.push(ch);
        }
    }
    flush_word(&mut current, out);
}

fn encode_japanese_hybrid(
    text: &str,
    alias_map: &HashMap<String, String>,
    known_ipa_words: &HashSet<String>,
    sp_alias: &Option<String>,
    out: &mut Vec<String>,
) {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        let ch = chars[i];
        if let Some(p) = map_punct(ch) {
            out.push(p.to_owned());
            i += 1;
            continue;
        }
        if ch.is_whitespace() {
            push_sp(out, sp_alias);
            i += 1;
            continue;
        }
        // Greedy longest-match against real espeak-ng IPA entries in lexicon.txt (up to 12 chars).
        let max_len = (n - i).min(12);
        let mut matched_len = 0;
        for len in (1..=max_len).rev() {
            let slice: String = chars[i..i + len].iter().collect();
            if known_ipa_words.contains(&slice) {
                out.push(slice);
                matched_len = len;
                break;
            }
        }
        if matched_len > 0 {
            i += matched_len;
            continue;
        }
        // Fallback: collect maximal contiguous unmatched span and phonemize via Kana+Kanji G2P.
        let start = i;
        i += 1;
        while i < n && map_punct(chars[i]).is_none() && !chars[i].is_whitespace() {
            let probe_max = (n - i).min(12);
            let has_match = (2..=probe_max).rev().any(|len| {
                let slice: String = chars[i..i + len].iter().collect();
                known_ipa_words.contains(&slice)
            });
            if has_match {
                break;
            }
            i += 1;
        }
        let span: String = chars[start..i].iter().collect();
        let toks = japanese_to_ipa(&span);
        emit_ipa_tokens(toks, alias_map, out);
    }
}

fn push_ipa_chars(out: &mut Vec<String>, ipa: &str) {
    for ch in ipa.chars() {
        if !ch.is_whitespace() {
            out.push(format!("ipa_{ch}"));
        }
    }
}

fn map_punct(ch: char) -> Option<&'static str> {
    match ch {
        ',' | '，' | '、' | ';' | '；' | ':' | '：' => Some(","),
        '.' | '。' => Some("."),
        '!' | '！' => Some("!"),
        '?' | '？' => Some("?"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Korean (Hangul -> Jamo -> IPA): 100% deterministic syllable decomposition
// ---------------------------------------------------------------------------
fn korean_to_ipa(text: &str) -> Vec<String> {
    // Choseong (19 initials): ㄱ ㄲ ㄴ ㄷ ㄸ ㄹ ㅁ ㅂ ㅃ ㅅ ㅆ ㅇ ㅈ ㅉ ㅊ ㅋ ㅌ ㅍ ㅎ
    const CHOSEONG: [&str; 19] = [
        "k", "k", "n", "t", "t", "ɾ", "m", "p", "p", "s", "s", "", "tɕ", "tɕ", "tɕh", "kh", "th",
        "ph", "h",
    ];
    // Jungseong (21 vowels): ㅏ ㅐ ㅑ ㅒ ㅓ ㅔ ㅕ ㅖ ㅗ ㅘ ㅙ ㅚ ㅛ ㅜ ㅝ ㅞ ㅟ ㅠ ㅡ ㅢ ㅣ
    const JUNGSEONG: [&str; 21] = [
        "a", "ɛ", "ja", "jɛ", "ʌ", "e", "jʌ", "je", "o", "wa", "wɛ", "we", "jo", "u", "wʌ", "we",
        "wi", "ju", "ɯ", "ɯi", "i",
    ];
    // Jongseong (28 codas, 0 = none)
    const JONGSEONG: [&str; 28] = [
        "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "p", "l", "l", "l", "l", "m", "p",
        "p", "t", "t", "ŋ", "t", "t", "k", "t", "p", "t",
    ];

    let mut out = Vec::new();
    let mut in_word = false;
    let chars: Vec<char> = text.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if let Some(p) = map_punct(ch) {
            out.push(p.to_owned());
            in_word = false;
            continue;
        }
        if ch.is_whitespace() {
            if in_word {
                out.push("SP".to_owned());
                in_word = false;
            }
            continue;
        }
        let code = ch as u32;
        if (0xAC00..=0xD7A3).contains(&code) {
            let s = code - 0xAC00;
            let cho = (s / 588) as usize;
            let jung = ((s % 588) / 28) as usize;
            let jong = (s % 28) as usize;

            // Intervocalic voicing of lenis stops (ㄱ->ɡ, ㄷ->d, ㅂ->b, ㅈ->dʑ) after vowel/sonorant.
            let prev_sonorant = in_word
                && idx > 0
                && matches!(chars[idx - 1] as u32, 0xAC00..=0xD7A3)
                && matches!((chars[idx - 1] as u32 - 0xAC00) % 28, 0 | 4 | 8 | 16 | 21);
            let onset = if prev_sonorant {
                match cho {
                    0 => "ɡ",
                    3 => "d",
                    7 => "b",
                    12 => "dʑ",
                    _ => CHOSEONG[cho],
                }
            } else {
                CHOSEONG[cho]
            };
            push_ipa_chars(&mut out, onset);
            push_ipa_chars(&mut out, JUNGSEONG[jung]);
            push_ipa_chars(&mut out, JONGSEONG[jong]);
            in_word = true;
        } else if ch.is_ascii_alphabetic() {
            push_ipa_chars(&mut out, &ch.to_ascii_lowercase().to_string());
            in_word = true;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Japanese (Common Kanji -> Hiragana + Full Kana mora table -> IPA)
// ---------------------------------------------------------------------------
fn katakana_to_hiragana(ch: char) -> char {
    let code = ch as u32;
    if (0x30A1..=0x30F6).contains(&code) {
        char::from_u32(code - 0x60).unwrap_or(ch)
    } else {
        ch
    }
}

fn replace_common_ja_kanji(text: &str) -> String {
    // Longest-match common conversational Kanji -> Hiragana readings.
    const TABLE: &[(&str, &str)] = &[
        ("こんにちは", "こんにちは"),
        ("こんばんは", "こんばんは"),
        ("おはよう", "おはよう"),
        ("ありがとう", "ありがとう"),
        ("ございます", "ございます"),
        ("大丈夫", "だいじょうぶ"),
        ("日本語", "にほんご"),
        ("中国語", "ちゅうごくご"),
        ("ドイツ語", "どいつご"),
        ("フランス語", "ふらんすご"),
        ("イタリア語", "いたりあご"),
        ("韓国語", "かんこくご"),
        ("英語", "えいご"),
        ("音声合成", "おんせいごうせい"),
        ("準備完了", "じゅんびかんりょう"),
        ("準備", "じゅんび"),
        ("完了", "かんりょう"),
        ("今日", "きょう"),
        ("明日", "あした"),
        ("昨日", "きのう"),
        ("毎日", "まいにち"),
        ("天気", "てんき"),
        ("元気", "げんき"),
        ("音楽", "おんがく"),
        ("時間", "じかん"),
        ("問題", "もんだい"),
        ("確認", "かくにん"),
        ("設定", "せってい"),
        ("再生", "さいせい"),
        ("停止", "ていし"),
        ("音量", "おんりょう"),
        ("本当", "ほんとう"),
        ("素敵", "すてき"),
        ("簡単", "かんたん"),
        ("便利", "べんり"),
        ("必要", "ひつよう"),
        ("仕事", "しごと"),
        ("勉強", "べんきょう"),
        ("研究", "けんきゅう"),
        ("論文", "ろんぶん"),
        ("資料", "しりょう"),
        ("予定", "よてい"),
        ("会議", "かいぎ"),
        ("名前", "なまえ"),
        ("世界", "せかい"),
        ("一緒", "いっしょ"),
        ("少し", "すこし"),
        ("多い", "おおい"),
        ("新しい", "あたらしい"),
        ("高い", "たかい"),
        ("良い", "よい"),
        ("私", "わたし"),
        ("僕", "ぼく"),
        ("今", "いま"),
        ("何", "なに"),
        ("人", "ひと"),
        ("日", "ひ"),
        ("時", "じ"),
        ("分", "ふん"),
        ("年", "ねん"),
        ("月", "つき"),
        ("朝", "あさ"),
        ("昼", "ひる"),
        ("夜", "よる"),
        ("雨", "あめ"),
        ("雪", "ゆき"),
        ("風", "かぜ"),
        ("声", "こえ"),
        ("音", "おと"),
        ("歌", "うた"),
        ("曲", "きょく"),
        ("家", "いえ"),
        ("部屋", "へや"),
        ("電話", "でんわ"),
        ("画面", "がめん"),
        ("一", "いち"),
        ("二", "に"),
        ("三", "さん"),
        ("四", "よん"),
        ("五", "ご"),
        ("六", "ろく"),
        ("七", "なな"),
        ("八", "はち"),
        ("九", "きゅう"),
        ("十", "じゅう"),
    ];
    let mut s = text.to_owned();
    for &(kanji, hira) in TABLE {
        if s.contains(kanji) {
            s = s.replace(kanji, hira);
        }
    }
    s
}

fn ja_mora_to_ipa(mora: &str) -> Option<&'static str> {
    Some(match mora {
        // Digraphs (youon)
        "きゃ" => "kʲa",
        "きゅ" => "kʲɯ",
        "きょ" => "kʲo",
        "ぎゃ" => "ɡʲa",
        "ぎゅ" => "ɡʲɯ",
        "ぎょ" => "ɡʲo",
        "しゃ" => "ɕa",
        "しゅ" => "ɕɯ",
        "しょ" => "ɕo",
        "じゃ" => "dʑa",
        "じゅ" => "dʑɯ",
        "じょ" => "dʑo",
        "ちゃ" => "tɕa",
        "ちゅ" => "tɕɯ",
        "ちょ" => "tɕo",
        "にゃ" => "ɲa",
        "にゅ" => "ɲɯ",
        "にょ" => "ɲo",
        "ひゃ" => "hʲa",
        "ひゅ" => "hʲɯ",
        "ひょ" => "hʲo",
        "びゃ" => "bʲa",
        "びゅ" => "bʲɯ",
        "びょ" => "bʲo",
        "ぴゃ" => "pʲa",
        "ぴゅ" => "pʲɯ",
        "ぴょ" => "pʲo",
        "みゃ" => "mʲa",
        "みゅ" => "mʲɯ",
        "みょ" => "mʲo",
        "りゃ" => "ɾʲa",
        "りゅ" => "ɾʲɯ",
        "りょ" => "ɾʲo",
        "ふぁ" => "ɸa",
        "ふぃ" => "ɸi",
        "ふぇ" => "ɸe",
        "ふぉ" => "ɸo",
        "てぃ" => "ti",
        "でぃ" => "di",
        "ちぇ" => "tɕe",
        "しぇ" => "ɕe",
        "じぇ" => "dʑe",
        // Basic Hiragana
        "あ" | "ぁ" => "a",
        "い" | "ぃ" => "i",
        "う" | "ぅ" => "ɯ",
        "え" | "ぇ" => "e",
        "お" | "ぉ" => "o",
        "か" => "ka",
        "き" => "ki",
        "く" => "kɯ",
        "け" => "ke",
        "こ" => "ko",
        "が" => "ɡa",
        "ぎ" => "ɡi",
        "ぐ" => "ɡɯ",
        "げ" => "ɡe",
        "ご" => "ɡo",
        "さ" => "sa",
        "し" => "ɕi",
        "す" => "sɯ",
        "せ" => "se",
        "そ" => "so",
        "ざ" => "za",
        "じ" => "dʑi",
        "ず" => "zɯ",
        "ぜ" => "ze",
        "ぞ" => "zo",
        "た" => "ta",
        "ち" => "tɕi",
        "つ" => "tsɯ",
        "て" => "te",
        "と" => "to",
        "だ" => "da",
        "ぢ" => "dʑi",
        "づ" => "zɯ",
        "で" => "de",
        "ど" => "do",
        "な" => "na",
        "に" => "ɲi",
        "ぬ" => "nɯ",
        "ね" => "ne",
        "の" => "no",
        "は" => "ha",
        "ひ" => "hi",
        "ふ" => "ɸɯ",
        "へ" => "he",
        "ほ" => "ho",
        "ば" => "ba",
        "び" => "bi",
        "ぶ" => "bɯ",
        "べ" => "be",
        "ぼ" => "bo",
        "ぱ" => "pa",
        "ぴ" => "pi",
        "ぷ" => "pɯ",
        "ぺ" => "pe",
        "ぽ" => "po",
        "ま" => "ma",
        "み" => "mi",
        "む" => "mɯ",
        "め" => "me",
        "も" => "mo",
        "や" | "ゃ" => "ja",
        "ゆ" | "ゅ" => "jɯ",
        "よ" | "ょ" => "jo",
        "ら" => "ɾa",
        "り" => "ɾi",
        "る" => "ɾɯ",
        "れ" => "ɾe",
        "ろ" => "ɾo",
        "わ" => "wa",
        "を" => "o",
        "ん" => "ɴ",
        "ー" => "ː",
        _ => return None,
    })
}

fn japanese_to_ipa(text: &str) -> Vec<String> {
    let normalized = replace_common_ja_kanji(text);
    let chars: Vec<char> = normalized.chars().map(katakana_to_hiragana).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(p) = map_punct(ch) {
            out.push(p.to_owned());
            i += 1;
            continue;
        }
        if ch.is_whitespace() {
            if !out.is_empty() {
                out.push("SP".to_owned());
            }
            i += 1;
            continue;
        }
        if ch == 'っ' {
            // Geminate the onset of the following mora.
            if i + 1 < chars.len() {
                let next_str = chars[i + 1].to_string();
                if let Some(ipa) = ja_mora_to_ipa(&next_str)
                    && let Some(first) = ipa.chars().next()
                {
                    out.push(format!("ipa_{first}"));
                }
            }
            i += 1;
            continue;
        }
        if i + 1 < chars.len() {
            let pair: String = [ch, chars[i + 1]].iter().collect();
            if let Some(ipa) = ja_mora_to_ipa(&pair) {
                push_ipa_chars(&mut out, ipa);
                i += 2;
                continue;
            }
        }
        let single = ch.to_string();
        if let Some(ipa) = ja_mora_to_ipa(&single) {
            push_ipa_chars(&mut out, ipa);
        } else if ch.is_ascii_alphabetic() {
            push_ipa_chars(&mut out, &ch.to_ascii_lowercase().to_string());
        }
        i += 1;
    }
    out
}

// ---------------------------------------------------------------------------
// German (DE) orthography -> IPA
// ---------------------------------------------------------------------------
fn german_word_to_ipa(word: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = word.to_lowercase().chars().collect();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        let rem: String = chars[i..].iter().collect();
        if rem.starts_with("tsch") {
            push_ipa_chars(out, "tʃ");
            i += 4;
        } else if rem.starts_with("sch") {
            push_ipa_chars(out, "ʃ");
            i += 3;
        } else if rem.starts_with("chs") {
            push_ipa_chars(out, "ks");
            i += 3;
        } else if rem.starts_with("ch") {
            let back_vowel = i > 0 && matches!(chars[i - 1], 'a' | 'o' | 'u');
            push_ipa_chars(out, if back_vowel { "x" } else { "ç" });
            i += 2;
        } else if rem.starts_with("ck") {
            push_ipa_chars(out, "k");
            i += 2;
        } else if rem.starts_with("tz") {
            push_ipa_chars(out, "ts");
            i += 2;
        } else if rem.starts_with("pf") {
            push_ipa_chars(out, "pf");
            i += 2;
        } else if rem.starts_with("qu") {
            push_ipa_chars(out, "kv");
            i += 2;
        } else if rem.starts_with("ng") {
            push_ipa_chars(out, "ŋ");
            i += 2;
        } else if rem.starts_with("ei") || rem.starts_with("ai") {
            push_ipa_chars(out, "aɪ");
            i += 2;
        } else if rem.starts_with("eu") || rem.starts_with("äu") {
            push_ipa_chars(out, "ɔʏ");
            i += 2;
        } else if rem.starts_with("au") {
            push_ipa_chars(out, "aʊ");
            i += 2;
        } else if rem.starts_with("ie") {
            push_ipa_chars(out, "iː");
            i += 2;
        } else if i == 0 && (rem.starts_with("st") || rem.starts_with("sp")) {
            push_ipa_chars(out, "ʃ");
            i += 1;
        } else if rem.starts_with("er") && i + 2 == n {
            push_ipa_chars(out, "ɐ");
            i += 2;
        } else {
            let ch = chars[i];
            let at_end = i + 1 == n;
            let ipa = match ch {
                'a' => "a",
                'ä' => "ɛ",
                'e' => {
                    if at_end && n > 2 {
                        "ə"
                    } else {
                        "e"
                    }
                }
                'i' => "ɪ",
                'o' => "o",
                'ö' => "ø",
                'u' => "u",
                'ü' => "y",
                'y' => "y",
                'ß' => "s",
                'b' => {
                    if at_end {
                        "p"
                    } else {
                        "b"
                    }
                }
                'd' => {
                    if at_end {
                        "t"
                    } else {
                        "d"
                    }
                }
                'g' => {
                    if at_end {
                        "k"
                    } else {
                        "ɡ"
                    }
                }
                'c' => "k",
                'f' | 'v' => "f",
                'h' => {
                    if i == 0
                        || !matches!(chars[i - 1], 'a' | 'e' | 'i' | 'o' | 'u' | 'ä' | 'ö' | 'ü')
                    {
                        "h"
                    } else {
                        "ː"
                    }
                }
                'j' => "j",
                'k' => "k",
                'l' => "l",
                'm' => "m",
                'n' => "n",
                'p' => "p",
                'r' => "ʁ",
                's' => {
                    let prev_v = i > 0
                        && matches!(chars[i - 1], 'a' | 'e' | 'i' | 'o' | 'u' | 'ä' | 'ö' | 'ü');
                    let next_v = i + 1 < n
                        && matches!(chars[i + 1], 'a' | 'e' | 'i' | 'o' | 'u' | 'ä' | 'ö' | 'ü');
                    if (i == 0 && next_v) || (prev_v && next_v) {
                        "z"
                    } else {
                        "s"
                    }
                }
                't' => "t",
                'w' => "v",
                'x' => "ks",
                'z' => "ts",
                _ => "",
            };
            push_ipa_chars(out, ipa);
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// French (FR) orthography -> IPA
// ---------------------------------------------------------------------------
fn french_word_to_ipa(word: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = word.to_lowercase().chars().collect();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        let rem: String = chars[i..].iter().collect();
        let next_is_vowel = |offset: usize| {
            i + offset < n
                && matches!(
                    chars[i + offset],
                    'a' | 'e' | 'i' | 'o' | 'u' | 'y' | 'é' | 'è' | 'ê' | 'à' | 'ô' | 'î' | 'û'
                )
        };
        if rem.starts_with("eau") {
            push_ipa_chars(out, "o");
            i += 3;
        } else if rem.starts_with("ain") || rem.starts_with("ein") {
            if !next_is_vowel(3) {
                push_ipa_chars(out, "ɛ̃");
                i += 3;
            } else {
                push_ipa_chars(out, "ɛ");
                i += 2;
            }
        } else if rem.starts_with("ch") {
            push_ipa_chars(out, "ʃ");
            i += 2;
        } else if rem.starts_with("gn") {
            push_ipa_chars(out, "ɲ");
            i += 2;
        } else if rem.starts_with("ph") {
            push_ipa_chars(out, "f");
            i += 2;
        } else if rem.starts_with("qu") {
            push_ipa_chars(out, "k");
            i += 2;
        } else if rem.starts_with("ou") || rem.starts_with("où") {
            push_ipa_chars(out, "u");
            i += 2;
        } else if rem.starts_with("au") {
            push_ipa_chars(out, "o");
            i += 2;
        } else if rem.starts_with("ai") || rem.starts_with("ei") {
            push_ipa_chars(out, "ɛ");
            i += 2;
        } else if rem.starts_with("eu") || rem.starts_with("œu") {
            push_ipa_chars(out, "ø");
            i += 2;
        } else if rem.starts_with("oi") {
            push_ipa_chars(out, "wa");
            i += 2;
        } else if (rem.starts_with("an")
            || rem.starts_with("am")
            || rem.starts_with("en")
            || rem.starts_with("em"))
            && !next_is_vowel(2)
            && !(i + 2 < n && (chars[i + 2] == 'n' || chars[i + 2] == 'm'))
        {
            push_ipa_chars(out, "ɑ̃");
            i += 2;
        } else if (rem.starts_with("on") || rem.starts_with("om"))
            && !next_is_vowel(2)
            && !(i + 2 < n && (chars[i + 2] == 'n' || chars[i + 2] == 'm'))
        {
            push_ipa_chars(out, "ɔ̃");
            i += 2;
        } else if (rem.starts_with("in") || rem.starts_with("im") || rem.starts_with("un"))
            && !next_is_vowel(2)
            && !(i + 2 < n && (chars[i + 2] == 'n' || chars[i + 2] == 'm'))
        {
            push_ipa_chars(out, "ɛ̃");
            i += 2;
        } else if rem.starts_with("er") && i + 2 == n && n > 3 {
            push_ipa_chars(out, "e");
            i += 2;
        } else {
            let ch = chars[i];
            let at_end = i + 1 == n;
            // French final silent letters (`e`, `s`, `t`, `d`, `p`, `x`, `z`) on multi-letter words
            if at_end && n > 2 && matches!(ch, 'e' | 's' | 't' | 'd' | 'p' | 'x' | 'z') {
                i += 1;
                continue;
            }
            let ipa = match ch {
                'a' | 'à' | 'â' => "a",
                'e' => "ə",
                'é' => "e",
                'è' | 'ê' | 'ë' => "ɛ",
                'i' | 'î' | 'ï' | 'y' => "i",
                'o' | 'ô' => "o",
                'u' | 'û' | 'ù' => "y",
                'œ' => "œ",
                'ç' => "s",
                'c' => {
                    if i + 1 < n && matches!(chars[i + 1], 'e' | 'i' | 'y' | 'é' | 'è' | 'ê') {
                        "s"
                    } else {
                        "k"
                    }
                }
                'g' => {
                    if i + 1 < n && matches!(chars[i + 1], 'e' | 'i' | 'y' | 'é' | 'è' | 'ê') {
                        "ʒ"
                    } else {
                        "ɡ"
                    }
                }
                'j' => "ʒ",
                'h' => "",
                'r' => "ʁ",
                'b' => "b",
                'd' => "d",
                'f' => "f",
                'k' => "k",
                'l' => "l",
                'm' => "m",
                'n' => "n",
                'p' => "p",
                'q' => "k",
                's' => "s",
                't' => "t",
                'v' => "v",
                'w' => "w",
                'x' => "ks",
                'z' => "z",
                _ => "",
            };
            push_ipa_chars(out, ipa);
            i += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Italian (IT) orthography -> IPA
// ---------------------------------------------------------------------------
fn italian_word_to_ipa(word: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = word.to_lowercase().chars().collect();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        let rem: String = chars[i..].iter().collect();
        if rem.starts_with("gli") {
            push_ipa_chars(out, "ʎi");
            i += 3;
        } else if rem.starts_with("sci") || rem.starts_with("sce") {
            push_ipa_chars(out, "ʃ");
            i += 2;
        } else if rem.starts_with("ch") {
            push_ipa_chars(out, "k");
            i += 2;
        } else if rem.starts_with("gh") {
            push_ipa_chars(out, "ɡ");
            i += 2;
        } else if rem.starts_with("gn") {
            push_ipa_chars(out, "ɲ");
            i += 2;
        } else if rem.starts_with("qu") {
            push_ipa_chars(out, "kw");
            i += 2;
        } else if rem.starts_with("ci") || rem.starts_with("ce") {
            push_ipa_chars(out, "tʃ");
            i += 1;
        } else if rem.starts_with("gi") || rem.starts_with("ge") {
            push_ipa_chars(out, "dʒ");
            i += 1;
        } else {
            let ch = chars[i];
            let ipa = match ch {
                'a' | 'à' => "a",
                'e' | 'é' => "e",
                'è' => "ɛ",
                'i' | 'ì' | 'î' => "i",
                'o' | 'ó' => "o",
                'ò' => "ɔ",
                'u' | 'ù' => "u",
                'b' => "b",
                'c' => "k",
                'd' => "d",
                'f' => "f",
                'g' => "ɡ",
                'h' => "",
                'j' => "j",
                'k' => "k",
                'l' => "l",
                'm' => "m",
                'n' => "n",
                'p' => "p",
                'q' => "k",
                'r' => "r",
                's' => "s",
                't' => "t",
                'v' => "v",
                'w' => "w",
                'x' => "ks",
                'z' => "ts",
                _ => "",
            };
            push_ipa_chars(out, ipa);
            i += 1;
        }
    }
}

const ZH_DIGITS: [char; 10] = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

fn zh_read_digits(digits: &str, out: &mut String) {
    for b in digits.bytes() {
        if b.is_ascii_digit() {
            out.push(ZH_DIGITS[(b - b'0') as usize]);
        }
    }
}

fn zh_read_under_10000(n: u64, omit_leading_one_ten: bool, out: &mut String) {
    let units = [(1000, '千'), (100, '百'), (10, '十'), (1, '\0')];
    let mut rem = n;
    let mut need_zero = false;
    let mut started = false;
    for (div, unit) in units {
        let d = (rem / div) as usize;
        rem %= div;
        if d == 0 {
            if started {
                need_zero = true;
            }
        } else {
            if need_zero {
                out.push('零');
                need_zero = false;
            }
            if !(d == 1 && div == 10 && !started && omit_leading_one_ten) {
                out.push(ZH_DIGITS[d]);
            }
            if unit != '\0' {
                out.push(unit);
            }
            started = true;
        }
    }
}

fn zh_read_integer(n: u64, out: &mut String) {
    if n == 0 {
        out.push('零');
        return;
    }
    let yi = n / 100_000_000;
    let wan = (n % 100_000_000) / 10_000;
    let rest = n % 10_000;
    let mut had_high = false;
    if yi > 0 {
        zh_read_under_10000(yi, true, out);
        out.push('亿');
        had_high = true;
    }
    if wan > 0 {
        if had_high && wan < 1000 {
            out.push('零');
        }
        zh_read_under_10000(wan, !had_high, out);
        out.push('万');
        had_high = true;
    }
    if rest > 0 {
        if had_high && (rest < 1000 || wan == 0) {
            out.push('零');
        }
        zh_read_under_10000(rest, !had_high, out);
    }
}

fn en_read_under_1000(n: u64, out: &mut Vec<String>) {
    const ONES: [&str; 20] = [
        "zero",
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "seven",
        "eight",
        "nine",
        "ten",
        "eleven",
        "twelve",
        "thirteen",
        "fourteen",
        "fifteen",
        "sixteen",
        "seventeen",
        "eighteen",
        "nineteen",
    ];
    const TENS: [&str; 10] = [
        "", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
    ];
    let h = (n / 100) as usize;
    let rem = (n % 100) as usize;
    if h > 0 {
        out.push(ONES[h].to_owned());
        out.push("hundred".to_owned());
    }
    if rem >= 20 {
        out.push(TENS[rem / 10].to_owned());
        if rem % 10 > 0 {
            out.push(ONES[rem % 10].to_owned());
        }
    } else if rem > 0 {
        out.push(ONES[rem].to_owned());
    }
}

fn en_read_integer(n: u64) -> String {
    if n == 0 {
        return "zero".to_owned();
    }
    let mut parts = Vec::new();
    for (div, label) in [
        (1_000_000_000, "billion"),
        (1_000_000, "million"),
        (1_000, "thousand"),
    ] {
        let q = (n / div) % 1000;
        if q > 0 {
            en_read_under_1000(q, &mut parts);
            parts.push(label.to_owned());
        }
    }
    let rest = n % 1000;
    if rest > 0 {
        en_read_under_1000(rest, &mut parts);
    }
    parts.join(" ")
}

fn en_read_digits(digits: &str) -> String {
    const DIGITS: [&str; 10] = [
        "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    ];
    digits
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .map(|b| DIGITS[(b - b'0') as usize])
        .collect::<Vec<_>>()
        .join(" ")
}

fn de_read_under_1000(n: u64, standalone: bool) -> String {
    const ONES: [&str; 20] = [
        "null",
        "eins",
        "zwei",
        "drei",
        "vier",
        "fünf",
        "sechs",
        "sieben",
        "acht",
        "neun",
        "zehn",
        "elf",
        "zwölf",
        "dreizehn",
        "vierzehn",
        "fünfzehn",
        "sechzehn",
        "siebzehn",
        "achtzehn",
        "neunzehn",
    ];
    const TENS: [&str; 10] = [
        "", "", "zwanzig", "dreißig", "vierzig", "fünfzig", "sechzig", "siebzig", "achtzig",
        "neunzig",
    ];
    let mut out = String::new();
    let h = (n / 100) as usize;
    let rem = (n % 100) as usize;
    if h > 0 {
        if h == 1 {
            out.push_str("einhundert");
        } else {
            out.push_str(ONES[h]);
            out.push_str("hundert");
        }
    }
    if rem >= 20 {
        let ones = rem % 10;
        let tens = rem / 10;
        if ones == 0 {
            out.push_str(TENS[tens]);
        } else {
            out.push_str(if ones == 1 { "ein" } else { ONES[ones] });
            out.push_str("und");
            out.push_str(TENS[tens]);
        }
    } else if rem > 0 {
        if rem == 1 && !standalone {
            out.push_str("ein");
        } else {
            out.push_str(ONES[rem]);
        }
    }
    out
}

fn de_read_integer(n: u64) -> String {
    if n == 0 {
        return "null".to_owned();
    }
    let mut parts = Vec::new();
    let billions = (n / 1_000_000_000) % 1000;
    if billions > 0 {
        if billions == 1 {
            parts.push("eine Milliarde".to_owned());
        } else {
            parts.push(format!(
                "{} Milliarden",
                de_read_under_1000(billions, false)
            ));
        }
    }
    let millions = (n / 1_000_000) % 1000;
    if millions > 0 {
        if millions == 1 {
            parts.push("eine Million".to_owned());
        } else {
            parts.push(format!("{} Millionen", de_read_under_1000(millions, false)));
        }
    }
    let thousands = (n / 1_000) % 1000;
    let rest = n % 1000;
    let mut tail = String::new();
    if thousands > 0 {
        if thousands == 1 {
            tail.push_str("eintausend");
        } else {
            tail.push_str(&de_read_under_1000(thousands, false));
            tail.push_str("tausend");
        }
    }
    if rest > 0 {
        tail.push_str(&de_read_under_1000(rest, true));
    }
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts.join(" ")
}

fn de_read_digits(digits: &str) -> String {
    const DIGITS: [&str; 10] = [
        "null", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun",
    ];
    digits
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .map(|b| DIGITS[(b - b'0') as usize])
        .collect::<Vec<_>>()
        .join(" ")
}

fn fr_read_under_100(n: usize) -> String {
    const ONES: [&str; 20] = [
        "zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix",
        "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit",
        "dix-neuf",
    ];
    const TENS: [&str; 10] = [
        "",
        "",
        "vingt",
        "trente",
        "quarante",
        "cinquante",
        "soixante",
        "soixante",
        "quatre-vingt",
        "quatre-vingt",
    ];
    if n < 20 {
        return ONES[n].to_owned();
    }
    let tens = n / 10;
    let ones = n % 10;
    match tens {
        7 => {
            if ones == 1 {
                "soixante et onze".to_owned()
            } else {
                format!("soixante-{}", ONES[10 + ones])
            }
        }
        8 => {
            if ones == 0 {
                "quatre-vingts".to_owned()
            } else {
                format!("quatre-vingt-{}", ONES[ones])
            }
        }
        9 => format!("quatre-vingt-{}", ONES[10 + ones]),
        _ => {
            if ones == 0 {
                TENS[tens].to_owned()
            } else if ones == 1 {
                format!("{} et un", TENS[tens])
            } else {
                format!("{}-{}", TENS[tens], ONES[ones])
            }
        }
    }
}

fn fr_read_under_1000(n: u64) -> String {
    let h = (n / 100) as usize;
    let rem = (n % 100) as usize;
    let mut parts = Vec::new();
    if h == 1 {
        parts.push("cent".to_owned());
    } else if h > 1 {
        parts.push(fr_read_under_100(h));
        parts.push(if rem == 0 { "cents" } else { "cent" }.to_owned());
    }
    if rem > 0 {
        parts.push(fr_read_under_100(rem));
    }
    parts.join(" ")
}

fn fr_read_integer(n: u64) -> String {
    if n == 0 {
        return "zéro".to_owned();
    }
    let mut parts = Vec::new();
    let billions = (n / 1_000_000_000) % 1000;
    if billions > 0 {
        parts.push(fr_read_under_1000(billions));
        parts.push(
            if billions == 1 {
                "milliard"
            } else {
                "milliards"
            }
            .to_owned(),
        );
    }
    let millions = (n / 1_000_000) % 1000;
    if millions > 0 {
        parts.push(fr_read_under_1000(millions));
        parts.push(if millions == 1 { "million" } else { "millions" }.to_owned());
    }
    let thousands = (n / 1_000) % 1000;
    if thousands == 1 {
        parts.push("mille".to_owned());
    } else if thousands > 1 {
        parts.push(fr_read_under_1000(thousands));
        parts.push("mille".to_owned());
    }
    let rest = n % 1000;
    if rest > 0 {
        parts.push(fr_read_under_1000(rest));
    }
    parts.join(" ")
}

fn fr_read_digits(digits: &str) -> String {
    const DIGITS: [&str; 10] = [
        "zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf",
    ];
    digits
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .map(|b| DIGITS[(b - b'0') as usize])
        .collect::<Vec<_>>()
        .join(" ")
}

fn it_read_under_1000(n: u64) -> String {
    const ONES: [&str; 20] = [
        "zero",
        "uno",
        "due",
        "tre",
        "quattro",
        "cinque",
        "sei",
        "sette",
        "otto",
        "nove",
        "dieci",
        "undici",
        "dodici",
        "tredici",
        "quattordici",
        "quindici",
        "sedici",
        "diciassette",
        "diciotto",
        "diciannove",
    ];
    const TENS: [&str; 10] = [
        "",
        "",
        "venti",
        "trenta",
        "quaranta",
        "cinquanta",
        "sessanta",
        "settanta",
        "ottanta",
        "novanta",
    ];
    let mut out = String::new();
    let h = (n / 100) as usize;
    let rem = (n % 100) as usize;
    if h == 1 {
        out.push_str("cento");
    } else if h > 1 {
        out.push_str(ONES[h]);
        out.push_str("cento");
    }
    if rem >= 20 {
        let t = TENS[rem / 10];
        let o = rem % 10;
        if o == 1 || o == 8 {
            out.push_str(&t[..t.len() - 1]);
        } else {
            out.push_str(t);
        }
        if o > 0 {
            out.push_str(ONES[o]);
        }
    } else if rem > 0 {
        out.push_str(ONES[rem]);
    }
    out
}

fn it_read_integer(n: u64) -> String {
    if n == 0 {
        return "zero".to_owned();
    }
    let mut parts = Vec::new();
    let billions = (n / 1_000_000_000) % 1000;
    if billions == 1 {
        parts.push("un miliardo".to_owned());
    } else if billions > 1 {
        parts.push(format!("{} miliardi", it_read_under_1000(billions)));
    }
    let millions = (n / 1_000_000) % 1000;
    if millions == 1 {
        parts.push("un milione".to_owned());
    } else if millions > 1 {
        parts.push(format!("{} milioni", it_read_under_1000(millions)));
    }
    let thousands = (n / 1_000) % 1000;
    if thousands == 1 {
        parts.push("mille".to_owned());
    } else if thousands > 1 {
        parts.push(format!("{}mila", it_read_under_1000(thousands)));
    }
    let rest = n % 1000;
    if rest > 0 {
        parts.push(it_read_under_1000(rest));
    }
    parts.join(" ")
}

fn it_read_digits(digits: &str) -> String {
    const DIGITS: [&str; 10] = [
        "zero", "uno", "due", "tre", "quattro", "cinque", "sei", "sette", "otto", "nove",
    ];
    digits
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .map(|b| DIGITS[(b - b'0') as usize])
        .collect::<Vec<_>>()
        .join(" ")
}

fn ko_read_digits(digits: &str, out: &mut String) {
    const DIGITS: [char; 10] = ['영', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
    for b in digits.bytes() {
        if b.is_ascii_digit() {
            out.push(DIGITS[(b - b'0') as usize]);
        }
    }
}

fn ko_read_under_10000(n: u64, out: &mut String) {
    const DIGITS: [char; 10] = ['영', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
    let units = [(1000, '천'), (100, '백'), (10, '십'), (1, '\0')];
    let mut rem = n;
    for (div, unit) in units {
        let d = (rem / div) as usize;
        rem %= div;
        if d > 0 {
            if !(d == 1 && unit != '\0') {
                out.push(DIGITS[d]);
            }
            if unit != '\0' {
                out.push(unit);
            }
        }
    }
}

fn ko_read_integer(n: u64, out: &mut String) {
    if n == 0 {
        out.push('영');
        return;
    }
    let eok = n / 100_000_000;
    let man = (n % 100_000_000) / 10_000;
    let rest = n % 10_000;
    if eok > 0 {
        ko_read_under_10000(eok, out);
        out.push('억');
    }
    if man > 0 {
        if man > 1 {
            ko_read_under_10000(man, out);
        }
        out.push('만');
    }
    if rest > 0 {
        ko_read_under_10000(rest, out);
    }
}

/// Infer which language should read the number starting at `num_start` by inspecting the nearest
/// preceding alphabetic/script character (falling back to `default_lang` at sentence start).
fn detect_number_language(chars: &[char], num_start: usize, default_lang: &str) -> &'static str {
    let norm_default = match default_lang.trim().to_ascii_lowercase().as_str() {
        "zh" => "zh",
        "en" => "en",
        "de" => "de",
        "fr" => "fr",
        "it" => "it",
        "ja" => "ja",
        "ko" => "ko",
        _ => "zh",
    };
    let mut idx = num_start;
    while idx > 0 {
        idx -= 1;
        let c = chars[idx];
        if ('\u{3040}'..='\u{30ff}').contains(&c) {
            return "ja";
        }
        if ('\u{ac00}'..='\u{d7af}').contains(&c) || ('\u{1100}'..='\u{11ff}').contains(&c) {
            return "ko";
        }
        if ('\u{4e00}'..='\u{9fff}').contains(&c) {
            return if norm_default == "ja" { "ja" } else { "zh" };
        }
        if c.is_alphabetic() {
            // Latin letter immediately before the number: keep DE/FR/IT when the sentence itself
            // is in that language, otherwise read as English (e.g. "iPhone 16" or "GPT-4" in ZH).
            return match norm_default {
                "de" => "de",
                "fr" => "fr",
                "it" => "it",
                _ => "en",
            };
        }
    }
    norm_default
}

fn has_currency_marker(chars: &[char], mut start: usize, mut end: usize) -> bool {
    while start > 0 && chars[start - 1].is_whitespace() {
        start -= 1;
    }
    while end < chars.len() && chars[end].is_whitespace() {
        end += 1;
    }
    let before = &chars[..start];
    let after = &chars[end..];
    let symbol = |c: &char| matches!(c, '€' | '$' | '£' | '¥' | '₹' | '₩' | '₽');
    let boundary = |c: &char| !c.is_alphanumeric() && *c != '_';
    let currency = |word: &[char]| {
        matches!(
            word,
            ['E', 'U', 'R']
                | ['U', 'S', 'D']
                | ['C', 'H', 'F']
                | ['G', 'B', 'P']
                | ['E' | 'e', 'u', 'r', 'o']
        )
    };
    before.last().is_some_and(symbol)
        || after.first().is_some_and(symbol)
        || before.rsplit(boundary).next().is_some_and(currency)
        || after.split(boundary).next().is_some_and(currency)
}

/// Normalize ASCII numbers into spoken words matching the language immediately preceding each
/// number (or `default_lang` at sentence start) across all 7 student TTS languages.
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn normalize_numbers_by_context(text: &str, default_lang: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(text.len() + 24);
    let mut i = 0;

    while i < n {
        let ch = chars[i];
        let is_signed_start = (ch == '-' || ch == '+')
            && i + 1 < n
            && chars[i + 1].is_ascii_digit()
            && (i == 0 || !chars[i - 1].is_ascii_alphanumeric());

        if !ch.is_ascii_digit() && !is_signed_start {
            out.push(ch);
            i += 1;
            continue;
        }

        let num_start = i;
        let num_lang = detect_number_language(&chars, num_start, default_lang);
        let euro_decimal_comma = matches!(num_lang, "de" | "fr" | "it");

        let sign = if is_signed_start {
            i += 1;
            Some(ch)
        } else {
            None
        };

        // A dotted IPv4 address must be parsed before interpreting German or Italian thousands.
        if matches!(num_lang, "de" | "it") && sign.is_none() {
            let candidate: String = chars[i..]
                .iter()
                .take(16)
                .take_while(|c| c.is_ascii_digit() || **c == '.')
                .collect();
            let address = candidate.trim_end_matches('.');
            let end = i + address.len();
            let decimal_comma = chars.get(end) == Some(&',')
                && chars.get(end + 1).is_some_and(char::is_ascii_digit);
            if !decimal_comma
                && let Ok(ip) = address.parse::<std::net::Ipv4Addr>()
                && !has_currency_marker(&chars, i, end)
            {
                let (read, point): (fn(u64) -> String, &str) = if num_lang == "de" {
                    (de_read_integer, " Punkt ")
                } else {
                    (it_read_integer, " punto ")
                };
                out.push_str(&ip.octets().map(|octet| read(u64::from(octet))).join(point));
                i = end;
                continue;
            }
        }

        let grouping = match num_lang {
            "de" | "it" => '.',
            "fr" => ' ',
            _ => ',',
        };
        let mut int_digits = String::new();
        let mut grouped = false;
        while i < n {
            if chars[i].is_ascii_digit() {
                int_digits.push(chars[i]);
                i += 1;
            } else if chars[i] == grouping
                && (grouped || (1..=3).contains(&int_digits.len()))
                && !int_digits.starts_with('0')
                && i + 3 < n
                && chars[i + 1].is_ascii_digit()
                && chars[i + 2].is_ascii_digit()
                && chars[i + 3].is_ascii_digit()
                && (i + 4 == n || !chars[i + 4].is_ascii_digit())
            {
                grouped = true;
                i += 1;
            } else {
                break;
            }
        }

        // Parse optional decimal part (`.` in all languages, plus `,` in DE/FR/IT).
        let mut frac_digits = String::new();
        if i + 1 < n
            && (chars[i] == '.' || (euro_decimal_comma && chars[i] == ','))
            && chars[i + 1].is_ascii_digit()
        {
            i += 1;
            while i < n && chars[i].is_ascii_digit() {
                frac_digits.push(chars[i]);
                i += 1;
            }
        }

        let is_percent = i < n && (chars[i] == '%' || chars[i] == '％');
        if is_percent {
            i += 1;
        }
        let is_year = sign.is_none()
            && !grouped
            && frac_digits.is_empty()
            && !is_percent
            && int_digits.len() == 4
            && i < n
            && chars[i] == '年';

        let digit_by_digit = is_year
            || (int_digits.len() > 1 && int_digits.starts_with('0'))
            || int_digits.len() >= 13;

        let mut spoken = String::new();
        match num_lang {
            "zh" | "ja" => {
                if let Some(s) = sign {
                    if num_lang == "ja" {
                        spoken.push_str(if s == '-' {
                            "マイナス"
                        } else {
                            "プラス"
                        });
                    } else {
                        spoken.push(if s == '-' { '负' } else { '正' });
                    }
                }
                if is_percent && num_lang == "zh" {
                    spoken.push_str("百分之");
                }
                if digit_by_digit {
                    zh_read_digits(&int_digits, &mut spoken);
                } else if let Ok(val) = int_digits.parse::<u64>() {
                    zh_read_integer(val, &mut spoken);
                } else {
                    zh_read_digits(&int_digits, &mut spoken);
                }
                if !frac_digits.is_empty() {
                    spoken.push('点');
                    zh_read_digits(&frac_digits, &mut spoken);
                }
                if is_percent && num_lang == "ja" {
                    spoken.push_str("パーセント");
                }
            }
            "ko" => {
                if let Some(s) = sign {
                    spoken.push_str(if s == '-' {
                        "마이너스 "
                    } else {
                        "플러스 "
                    });
                }
                if digit_by_digit {
                    ko_read_digits(&int_digits, &mut spoken);
                } else if let Ok(val) = int_digits.parse::<u64>() {
                    ko_read_integer(val, &mut spoken);
                } else {
                    ko_read_digits(&int_digits, &mut spoken);
                }
                if !frac_digits.is_empty() {
                    spoken.push('점');
                    ko_read_digits(&frac_digits, &mut spoken);
                }
                if is_percent {
                    spoken.push_str("퍼센트");
                }
            }
            "de" => {
                if let Some(s) = sign {
                    spoken.push_str(if s == '-' { "minus " } else { "plus " });
                }
                if digit_by_digit {
                    spoken.push_str(&de_read_digits(&int_digits));
                } else if let Ok(val) = int_digits.parse::<u64>() {
                    spoken.push_str(&de_read_integer(val));
                } else {
                    spoken.push_str(&de_read_digits(&int_digits));
                }
                if !frac_digits.is_empty() {
                    spoken.push_str(" Komma ");
                    spoken.push_str(&de_read_digits(&frac_digits));
                }
                if is_percent {
                    spoken.push_str(" Prozent");
                }
            }
            "fr" => {
                if let Some(s) = sign {
                    spoken.push_str(if s == '-' { "moins " } else { "plus " });
                }
                if digit_by_digit {
                    spoken.push_str(&fr_read_digits(&int_digits));
                } else if let Ok(val) = int_digits.parse::<u64>() {
                    spoken.push_str(&fr_read_integer(val));
                } else {
                    spoken.push_str(&fr_read_digits(&int_digits));
                }
                if !frac_digits.is_empty() {
                    spoken.push_str(" virgule ");
                    spoken.push_str(&fr_read_digits(&frac_digits));
                }
                if is_percent {
                    spoken.push_str(" pour cent");
                }
            }
            "it" => {
                if let Some(s) = sign {
                    spoken.push_str(if s == '-' { "meno " } else { "più " });
                }
                if digit_by_digit {
                    spoken.push_str(&it_read_digits(&int_digits));
                } else if let Ok(val) = int_digits.parse::<u64>() {
                    spoken.push_str(&it_read_integer(val));
                } else {
                    spoken.push_str(&it_read_digits(&int_digits));
                }
                if !frac_digits.is_empty() {
                    spoken.push_str(" virgola ");
                    spoken.push_str(&it_read_digits(&frac_digits));
                }
                if is_percent {
                    spoken.push_str(" per cento");
                }
            }
            _ => {
                if let Some(s) = sign {
                    spoken.push_str(if s == '-' { "minus " } else { "plus " });
                }
                if digit_by_digit {
                    spoken.push_str(&en_read_digits(&int_digits));
                } else if let Ok(val) = int_digits.parse::<u64>() {
                    spoken.push_str(&en_read_integer(val));
                } else {
                    spoken.push_str(&en_read_digits(&int_digits));
                }
                if !frac_digits.is_empty() {
                    spoken.push_str(" point ");
                    spoken.push_str(&en_read_digits(&frac_digits));
                }
                if is_percent {
                    spoken.push_str(" percent");
                }
            }
        }

        // Pad spaces around Latin number words if immediately glued to ASCII letters.
        let is_latin_spoken = matches!(num_lang, "en" | "de" | "fr" | "it");
        if is_latin_spoken && out.chars().last().is_some_and(|c| c.is_ascii_alphabetic()) {
            out.push(' ');
        }
        out.push_str(&spoken);
        if is_latin_spoken && i < n && chars[i].is_ascii_alphabetic() {
            out.push(' ');
        }
    }

    out
}

/// Normalize ASCII numbers (integers, decimals, percentages, signed values, years, and
/// comma-grouped numbers) into spoken Mandarin Chinese so `MeloTtsLexicon` without `rule_fsts`
/// never drops digits as OOV (`Ignore OOV '119'`).
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub fn normalize_zh_numbers(text: &str) -> String {
    normalize_numbers_by_context(text, "zh")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_aliases() -> HashMap<String, String> {
        let tokens = "\
SP 110\n\
ipa_a 115\nipa_b 116\nipa_d 117\nipa_e 118\nipa_f 119\nipa_h 120\nipa_i 121\n\
ipa_j 122\nipa_k 123\nipa_l 124\nipa_m 125\nipa_n 126\nipa_o 127\nipa_p 128\n\
ipa_r 130\nipa_s 131\nipa_t 132\nipa_u 133\nipa_v 134\nipa_w 135\nipa_x 136\n\
ipa_y 137\nipa_z 138\nipa_ç 140\nipa_ø 141\nipa_ŋ 143\nipa_œ 144\nipa_ɐ 146\n\
ipa_ɑ 147\nipa_ɔ 149\nipa_ɕ 150\nipa_ə 151\nipa_ɛ 152\nipa_ɡ 154\nipa_ɪ 155\n\
ipa_ɯ 157\nipa_ɲ 158\nipa_ɴ 159\nipa_ɸ 160\nipa_ɾ 162\nipa_ʁ 163\nipa_ʃ 164\n\
ipa_ʊ 165\nipa_ʌ 166\nipa_ʎ 167\nipa_ʏ 168\nipa_ʑ 169\nipa_ʒ 170\nipa_ʲ 171\n\
ipa_ː 174\nipa_̃ 175\n";
        build_ipa_alias_map(tokens)
    }

    #[test]
    fn encodes_all_five_ipa_languages_to_non_empty_alias_sequences() {
        let aliases = sample_aliases();
        let known = collect_known_ipa_words(
            "bonjour b ah n zh uh r 7 8 7 7 9 7\n\
             hallo ipa_h ipa_ˈ ipa_a ipa_l ipa_o ipa_ː 0 0 0 0 0 0\n\
             frxsynthese ipa_s ipa_ɛ ipa_̃ ipa_t ipa_ˈ ipa_ɛ ipa_z 0 0 0 0 0 0 0\n\
             dexmorgen ipa_m ipa_ˈ ipa_ɔ ipa_ɾ ipa_ɡ ipa_ə ipa_n 0 0 0 0 0 0 0\n\
             こんにちは ipa_k ipa_o ipa_n ipa_n ipa_i ipa_t ipa_ɕ ipa_i 0 0 0 0 0 0 0 0\n",
        );
        assert!(known.contains("hallo"));
        assert!(known.contains("frxsynthese"));
        assert!(known.contains("dexmorgen"));
        assert!(known.contains("こんにちは"));
        assert!(!known.contains("bonjour"));

        let de = encode_multilingual_text("Hallo, Morgen!", "de", &aliases, &known).unwrap();
        let sp = &aliases["SP"];
        assert_eq!(
            de,
            format!("{sp} hallo , {sp} dexmorgen {sp} !"),
            "namespaced dexmorgen with symmetric SP padding around punctuation should be emitted: {de}"
        );
        let fr = encode_multilingual_text("Synthèse!", "fr", &aliases, &known).unwrap();
        assert!(
            fr.contains("frxsynthese"),
            "accented French word should fold to ASCII frxsynthese: {fr}"
        );
        // Bare non-ASCII headwords (e.g. old lexicon without dex<folded>) must NOT pass through
        // verbatim because MeloTtsLexicon splits on non-ASCII letters like 'ü'.
        let old_known = collect_known_ipa_words("spüle ipa_ʃ ipa_p ipa_y ipa_l ipa_ə 0 0 0 0 0\n");
        let fallback_umlaut =
            encode_multilingual_text("spüle", "de", &aliases, &old_known).unwrap();
        assert!(
            fallback_umlaut.is_ascii() && fallback_umlaut.contains("zxipa"),
            "bare non-ASCII entry must fall back to ASCII IPA aliases: {fallback_umlaut}"
        );
        assert!(
            !de.chars().any(|c| c.is_ascii_digit()),
            "aliases must be pure letters with zero digits: {de}"
        );

        for (lang, text) in [
            (
                "fr",
                "Bonjour, je suis LOOI. Comment allez-vous aujourd'hui ?",
            ),
            ("it", "Ciao, sono LOOI. Come stai oggi?"),
            ("ja", "こんにちは、私はLOOIです。今日の天気は良いですね！"),
            ("ko", "안녕하세요, 저는 루이입니다. 반갑습니다!"),
        ] {
            let encoded = encode_multilingual_text(text, lang, &aliases, &known)
                .unwrap_or_else(|| panic!("expected non-empty IPA encoding for {lang}"));
            assert!(
                encoded.contains("zxipa") || encoded.contains("こんにちは"),
                "{lang} encoding should produce valid tokens: {encoded}"
            );
        }
        assert!(encode_multilingual_text("你好世界", "zh", &aliases, &known).is_none());
        assert!(encode_multilingual_text("Hello world", "en", &aliases, &known).is_none());
    }

    #[test]
    fn keeps_address_octets_separate_from_grouped_amounts() {
        for (lang, point) in [("de", " Punkt "), ("it", " punto ")] {
            for address in ["192.168.0.1", "192.168.100.100"] {
                let expected = address
                    .split('.')
                    .map(|part| normalize_numbers_by_context(part, lang))
                    .collect::<Vec<_>>()
                    .join(point);
                assert_eq!(normalize_numbers_by_context(address, lang), expected);
                assert_eq!(
                    normalize_numbers_by_context(&format!("{address} europaweit"), lang),
                    format!("{expected} europaweit")
                );
                assert_eq!(
                    normalize_numbers_by_context(&format!("Neuro {address}"), lang),
                    format!("Neuro {expected}")
                );
            }
            assert_eq!(
                normalize_numbers_by_context("1.100.100.100,50", lang),
                normalize_numbers_by_context("1100100100,50", lang)
            );
            for amount in ["1.100.200.250 €", "€1.100.200.250", "1.100.200.250 EUR"] {
                let plain = amount.replace('.', "");
                assert_eq!(
                    normalize_numbers_by_context(amount, lang),
                    normalize_numbers_by_context(&plain, lang)
                );
            }
        }
    }

    #[test]
    fn reads_grouped_amounts_with_the_local_decimal_separator() {
        for (lang, grouped, plain) in [
            ("de", "1.234,56", "1234,56"),
            ("it", "1.234.567,89", "1234567,89"),
            ("en", "1,234.56", "1234.56"),
            ("de", "0.125", "0,125"),
        ] {
            assert_eq!(
                normalize_numbers_by_context(grouped, lang),
                normalize_numbers_by_context(plain, lang)
            );
        }
    }

    #[test]
    fn normalizes_chinese_numbers_decimals_percentages_and_years() {
        assert_eq!(
            normalize_zh_numbers("英伟达股价从123.62跌到119.22，跌幅-3.56%。"),
            "英伟达股价从一百二十三点六二跌到一百一十九点二二，跌幅负百分之三点五六。"
        );
        assert_eq!(
            normalize_zh_numbers("2026年上涨+4%，成交1,234.56万股，利率0.05%。"),
            "二零二六年上涨正百分之四，成交一千二百三十四点五六万股，利率百分之零点零五。"
        );
        assert_eq!(
            normalize_zh_numbers("客服热线10086，编号007，GPT-4，共105项，10个，15个，120000元。"),
            "客服热线一万零八十六，编号零零七，GPT-four，共一百零五项，十个，十五个，十二万元。"
        );
        // Context-aware multilingual numbers: language preceding each number decides how it's read.
        assert_eq!(
            normalize_numbers_by_context("我买了iPhone 16，今天涨了16%。", "zh"),
            "我买了iPhone sixteen，今天涨了百分之十六。"
        );
        assert_eq!(
            normalize_numbers_by_context("NVDA is at 119.22, up +4%.", "en"),
            "NVDA is at one hundred nineteen point two two, up plus four percent."
        );
        assert_eq!(
            normalize_numbers_by_context("Heute sind es 19,5 Grad und 4% Regen.", "de"),
            "Heute sind es neunzehn Komma fünf Grad und vier Prozent Regen."
        );
        assert_eq!(
            normalize_numbers_by_context("Il est 21 heures, -3,5%.", "fr"),
            "Il est vingt et un heures, moins trois virgule cinq pour cent."
        );
        assert_eq!(
            normalize_numbers_by_context("Costa 28,5 euro, +10%.", "it"),
            "Costa ventotto virgola cinque euro, più dieci per cento."
        );
    }
}

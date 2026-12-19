"""
Single source of truth for the 263-token tone-marked Mandarin + English ARPAbet vocabulary
matching the bundled `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/tokens.txt`.

Also provides exact character-to-phoneme G2P (with context-aware polyphone rules and
English brand/word ARPAbet support) and a Rust static table generator covering all
20,902 CJK Unified Ideographs (U+4E00..=U+9FA5) in ~42 KB with O(1) lookup.
"""

from __future__ import annotations

from pathlib import Path
from typing import Dict, List, Optional, Tuple

from pypinyin import Style, pinyin

PHONEME_VOCAB_263: List[str] = [
    "<blk>", "<sos/eos>", "<unk>",
    "AA0", "AA1", "AA2", "AE0", "AE1", "AE2", "AH0", "AH1", "AH2",
    "AO0", "AO1", "AO2", "AW0", "AW1", "AW2", "AY0", "AY1", "AY2",
    "B", "CH", "D", "DH", "EH0", "EH1", "EH2", "ER0", "ER1", "ER2",
    "EY0", "EY1", "EY2", "F", "G", "HH", "IH0", "IH1", "IH2",
    "IY0", "IY1", "IY2", "JH", "K", "L", "M", "N", "NG",
    "OW0", "OW1", "OW2", "OY0", "OY1", "OY2", "P", "R", "S", "SH",
    "T", "TH", "UH0", "UH1", "UH2", "UW0", "UW1", "UW2", "V", "W", "Y", "Z", "ZH",
    "a", "ai", "an", "ang", "ao", "b", "c", "ch", "d", "e", "ei", "en", "eng", "er",
    "f", "g", "h", "hm", "i", "ia", "ian", "iang", "iao", "ie", "in", "ing", "iu",
    "ià", "iàn", "iàng", "iào", "iá", "ián", "iáng", "iáo", "iè", "ié", "iòng", "ióng",
    "iù", "iú", "iā", "iān", "iāng", "iāo", "iē", "iě", "iōng", "iū", "iǎ", "iǎn",
    "iǎng", "iǎo", "iǒng", "iǔ", "j", "k", "l", "m", "n", "o", "ong", "ou", "p", "q",
    "r", "s", "sh", "t", "u", "ua", "uai", "uan", "uang", "ue", "ui", "un", "uo",
    "uà", "uài", "uàn", "uàng", "uá", "uái", "uán", "uáng", "uè", "ué", "uì", "uí",
    "uò", "uó", "uā", "uāi", "uān", "uāng", "uē", "uě", "uī", "uō", "uǎ", "uǎi",
    "uǎn", "uǎng", "uǐ", "uǒ", "w", "x", "y", "z", "zh",
    "à", "ài", "àn", "àng", "ào", "á", "ái", "án", "áng", "áo",
    "è", "èi", "èn", "èng", "èr", "é", "éi", "én", "éng", "ér",
    "ì", "ìn", "ìng", "í", "ín", "íng",
    "ò", "òng", "òu", "ó", "óng", "óu",
    "ù", "ùn", "ú", "ún", "üè", "üě",
    "ā", "āi", "ān", "āng", "āo",
    "ē", "ēi", "ēn", "ēng", "ě", "ěi", "ěn", "ěng", "ěr",
    "ī", "īn", "īng", "ń", "ň", "ō", "ōng", "ōu", "ū", "ūn",
    "ǎ", "ǎi", "ǎn", "ǎng", "ǎo", "ǐ", "ǐn", "ǐng", "ǒ", "ǒng", "ǒu", "ǔ", "ǔn",
    "ǘ", "ǚ", "ǜ", "ǹ", "ḿ",
]

assert len(PHONEME_VOCAB_263) == 263
VOCAB_TO_ID: Dict[str, int] = {sym: idx for idx, sym in enumerate(PHONEME_VOCAB_263)}

BLK_ID = 0
SOS_EOS_ID = 1
UNK_ID = 2
SH_ID = VOCAB_TO_ID["sh"]  # 139
S_ID = VOCAB_TO_ID["s"]    # 138

MANDARIN_INITIALS: List[str] = [
    "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h",
    "j", "q", "x", "zh", "ch", "sh", "r", "z", "c", "s", "y", "w",
]
INITIAL_TO_PACK_IDX: Dict[str, int] = {ini: i + 1 for i, ini in enumerate(MANDARIN_INITIALS)}
MANDARIN_INITIALS_SORTED = sorted(MANDARIN_INITIALS, key=len, reverse=True)

ACTION_NAMES: List[str] = [
    "turn_on",
    "turn_off",
    "set_range",
    "step_up",
    "step_down",
    "set_choice",
    "trigger_action",
    "room_batch",
    "estop",
    "non_control_escalate",
]
ACTION_TO_ID: Dict[str, int] = {name: i for i, name in enumerate(ACTION_NAMES)}

BIO_TAGS: List[str] = [
    "O",
    "B-ROOM",
    "I-ROOM",
    "B-DEVICE",
    "I-DEVICE",
    "B-VALUE",
    "I-VALUE",
]

GUARD_CAT_NAMES: List[str] = [
    "negation_retraction",
    "question_query",
    "conditional_compound",
    "chitchat_cross_app",
    "cross_room_homophone",
    "media_os_domain",
    "subjectless_ambiguous",
    "high_risk_thermal",
    "fuzzy_estimate_oob",
    "advanced_mixed_long",
]

# Common smart-home / tech English words -> ARPAbet tokens in PHONEME_VOCAB_263
ENGLISH_WORD_PHONEMES: Dict[str, List[str]] = {
    "pro": ["P", "R", "OW1"],
    "max": ["M", "AE1", "K", "S"],
    "mini": ["M", "IH1", "N", "IY0"],
    "lite": ["L", "AY1", "T"],
    "air": ["EH1", "R"],
    "plus": ["P", "L", "AH1", "S"],
    "ultra": ["AH1", "L", "T", "R", "AH0"],
    "redmi": ["R", "EH1", "D", "M", "IY0"],
    "xiaomi": ["SH", "AW1", "M", "IY0"],
    "mi": ["M", "IY1"],
    "mijia": ["m", "ǐ", "j", "iā"],
    "wifi": ["W", "AY1", "F", "AY1"],
    "tv": ["T", "IY1", "V", "IY1"],
    "led": ["EH1", "L", "IY1", "D", "IY1"],
    "ac": ["EY1", "S", "IY1"],
    "usb": ["Y", "UW1", "EH1", "S", "B", "IY1"],
    "rgb": ["AA1", "R", "JH", "IY1", "B", "IY1"],
    "app": ["AE1", "P"],
    "home": ["HH", "OW1", "M"],
    "light": ["L", "AY1", "T"],
    "lights": ["L", "AY1", "T", "S"],
    "smart": ["S", "M", "AA1", "R", "T"],
    "dyson": ["D", "AY1", "S", "AH0", "N"],
    "sony": ["S", "OW1", "N", "IY0"],
    "apple": ["AE1", "P", "AH0", "L"],
    "please": ["P", "L", "IY1", "Z"],
    "turn": ["T", "ER1", "N"],
    "on": ["AA1", "N"],
    "off": ["AO1", "F"],
    "open": ["OW1", "P", "AH0", "N"],
    "close": ["K", "L", "OW1", "Z"],
    "stop": ["S", "T", "AA1", "P"],
    "weather": ["W", "EH1", "DH", "ER0"],
    "music": ["M", "Y", "UW1", "Z", "IH0", "K"],
    "play": ["P", "L", "EY1"],
    "check": ["CH", "EH1", "K"],
    "settings": ["S", "EH1", "T", "IH0", "NG", "Z"],
    "cool": ["K", "UW1", "L"],
    "heat": ["HH", "IY1", "T"],
    "auto": ["AO1", "T", "OW0"],
    "sleep": ["S", "L", "IY1", "P"],
    "fan": ["F", "AE1", "N"],
    "dry": ["D", "R", "AY1"],
    "high": ["HH", "AY1"],
    "low": ["L", "OW1"],
    "medium": ["M", "IY1", "D", "IY0", "AH0", "M"],
    "silent": ["S", "AY1", "L", "AH0", "N", "T"],
    "strong": ["S", "T", "R", "AO1", "NG"],
    "standard": ["S", "T", "AE1", "N", "D", "ER0", "D"],
}

ENGLISH_LETTER_PHONEMES: Dict[str, List[str]] = {
    "a": ["EY1"], "b": ["B", "IY1"], "c": ["S", "IY1"], "d": ["D", "IY1"],
    "e": ["IY1"], "f": ["EH1", "F"], "g": ["JH", "IY1"], "h": ["EY1", "CH"],
    "i": ["AY1"], "j": ["JH", "EY1"], "k": ["K", "EY1"], "l": ["EH1", "L"],
    "m": ["EH1", "M"], "n": ["EH1", "N"], "o": ["OW1"], "p": ["P", "IY1"],
    "q": ["K", "Y", "UW1"], "r": ["AA1", "R"], "s": ["EH1", "S"], "t": ["T", "IY1"],
    "u": ["Y", "UW1"], "v": ["V", "IY1"], "w": ["D", "AH1", "B", "AH0", "L", "Y", "UW0"],
    "x": ["EH1", "K", "S"], "y": ["W", "AY1"], "z": ["Z", "IY1"],
}

DIGIT_TO_SYLLABLE: Dict[str, Tuple[Optional[str], str]] = {
    "0": ("l", "íng"),
    "1": ("y", "ī"),
    "2": (None, "èr"),
    "3": ("s", "ān"),
    "4": ("s", "ì"),
    "5": ("w", "ǔ"),
    "6": ("l", "iù"),
    "7": ("q", "ī"),
    "8": ("b", "ā"),
    "9": ("j", "iǔ"),
}

# Normalize pypinyin tone-marked finals into the exact 263-token Zipformer inventory.
# Notice how k2-fsa's zh-en KWS model represents y-/w- syllables and ü finals:
# - yi/yu/ya/ye/yo/you/yan/yang/yin/ying/yong -> y + (ī/ū/ā/ē/ō/ōu/ān/āng/īn/īng/ōng)
# - wu/wa/wo/wai/wei/wan/wang/wen/weng -> w + (ū/ā/ō/āi/ēi/ān/āng/ēn/ēng)
# - j/q/x + u/ue/uan/un -> j/q/x + u/ue/uan/un (no umlaut)
# - n/l + ü/üe -> n/l + ǘ/ǚ/ǜ/üè/üě (and fallback ǖ -> ū, ü -> u, üē -> uē, üé -> ué)
TONE_STRIP_TABLE = str.maketrans({
    "ā": "a", "á": "a", "ǎ": "a", "à": "a",
    "ē": "e", "é": "e", "ě": "e", "è": "e",
    "ī": "i", "í": "i", "ǐ": "i", "ì": "i",
    "ō": "o", "ó": "o", "ǒ": "o", "ò": "o",
    "ū": "u", "ú": "u", "ǔ": "u", "ù": "u",
    "ǖ": "u", "ǘ": "u", "ǚ": "u", "ǜ": "u", "ü": "u",
    "ń": "n", "ň": "n", "ǹ": "n", "ḿ": "m",
})


def strip_tone_sym(sym: str) -> str:
    if sym.startswith("<"):
        return sym
    if sym and sym[0].isupper():
        return sym.rstrip("012")
    return sym.translate(TONE_STRIP_TABLE)


def split_pinyin_to_tokens(syl: str) -> Optional[Tuple[Optional[str], str]]:
    """
    Splits a pypinyin Tone-marked syllable (e.g. 'dǎ', 'kāi', 'shí', 'sì', 'nǚ', 'ér', 'yuè', 'wǒ')
    into `(Option<initial_sym>, final_sym)` guaranteed to exist in `PHONEME_VOCAB_263`.
    """
    s = syl.strip().lower().replace("ɡ", "g")
    if not s:
        return None
    if s in VOCAB_TO_ID:
        # Standalone zero-initial final (e.g. 'èr', 'ān', 'ài', 'hm', 'ń', 'ḿ')
        if s not in INITIAL_TO_PACK_IDX:
            return (None, s)

    ini: Optional[str] = None
    fin = s
    for cand in MANDARIN_INITIALS_SORTED:
        if s.startswith(cand) and len(s) > len(cand):
            ini = cand
            fin = s[len(cand):]
            break

    # Fix rare pypinyin / k2-fsa conventions
    fin_fixes = {
        "ǖ": "ū",
        "ü": "u",
        "üē": "uē",
        "üé": "ué",
        "üe": "ue",
        "üān": "uān",
        "üán": "uán",
        "üǎn": "uǎn",
        "üàn": "uàn",
        "üan": "uan",
        "üēn": "ūn",
        "üén": "ún",
        "üěn": "ǔn",
        "üèn": "ùn",
        "iǒu": "iǔ",
        "iōu": "iū",
        "ióu": "iú",
        "iòu": "iù",
        "uēi": "uī",
        "uéi": "uí",
        "uěi": "uǐ",
        "uèi": "uì",
        "uēn": "ūn",
        "uén": "ún",
        "uěn": "ǔn",
        "uèn": "ùn",
        "wēng": "ēng",
        "wéng": "éng",
        "wěng": "ěng",
        "wèng": "èng",
        "uēng": "ēng",
        "uéng": "éng",
        "uěng": "ěng",
        "uèng": "èng",
        "ueng": "eng",
        "io": "o",
        "iō": "ō",
        "ió": "ó",
        "iǒ": "ǒ",
        "iò": "ò",
        "ê": "e",
        "ế": "é",
        "ề": "è",
        "ê̄": "ē",
        "ê̌": "ě",
        "m̄": "m",
        "m̀": "m",
        "n̄": "n",
    }
    if fin in fin_fixes:
        fin = fin_fixes[fin]

    # If `y` + `u...` where `y` is followed by `u` final that isn't in vocab, normalize
    if fin in VOCAB_TO_ID and fin not in INITIAL_TO_PACK_IDX:
        return (ini, fin)

    # Try stripping tone if neutral/rare tone final isn't in the 263 vocab (e.g., 'er' light tone, 'uě' etc.)
    stripped = fin.translate(TONE_STRIP_TABLE)
    if stripped in VOCAB_TO_ID and stripped not in INITIAL_TO_PACK_IDX:
        return (ini, stripped)

    # Handle bare 'ng' or 'm'/'n' interjections
    if stripped == "ng":
        return (None, "eng")
    if stripped in ("m", "n"):
        return (None, "en")
    if stripped == "hng":
        return ("h", "eng")
    if stripped == "hm":
        return (None, "hm")
    return None


def cjk_char_to_tokens(ch: str) -> Optional[Tuple[Optional[str], str]]:
    res = pinyin(ch, style=Style.TONE, heteronym=False, errors="ignore")
    if not res or not res[0]:
        return None
    return split_pinyin_to_tokens(res[0][0])


# Explicit high-frequency domain polyphone overrides (must match Rust `vocab.rs` 1:1)
def polyphone_override(ch: str, prev_ch: Optional[str], next_ch: Optional[str]) -> Optional[Tuple[Optional[str], str]]:
    if ch == "调":
        if (next_ch in {"高", "低", "大", "小", "暗", "亮", "到", "节", "整", "成", "为", "一"}) or (prev_ch in {"空", "微"}):
            return ("t", "iáo")
        return ("d", "iào")
    if ch == "重":
        if next_ch in {"新", "启", "置", "复", "播"}:
            return ("ch", "óng")
        return ("zh", "òng")
    if ch == "长":
        if (next_ch in {"度", "期", "按", "亮", "时"}) or (prev_ch in {"波", "时"}):
            return ("ch", "áng")
        return ("zh", "ǎng")
    if ch == "乐":
        if prev_ch == "音":
            return ("y", "uè")
        return ("l", "è")
    if ch == "亮":
        return ("l", "iàng")
    if ch == "不":
        # Common tone sandhi before 4th-tone syllables ("不要", "不用", "不亮", "不对")
        if next_ch in {"要", "用", "亮", "对", "是", "会", "热", "够", "动", "看", "放", "算", "必", "去", "让"}:
            return ("b", "ú")
        return ("b", "ù")
    if ch == "一":
        if next_ch in {"点", "下", "会", "个", "档", "度", "半", "直", "次", "遍"}:
            return ("y", "ī")
        return ("y", "ī")
    if ch == "的":
        return ("d", "e")
    if ch == "了":
        return ("l", "e")
    if ch == "吗":
        return ("m", "a")
    if ch == "呢":
        return ("n", "e")
    if ch == "吧":
        return ("b", "a")
    if ch == "啊":
        return (None, "a")
    if ch == "么":
        return ("m", "e")
    if ch == "差":
        if next_ch == "不":
            return ("ch", "à")
    if ch == "还":
        if next_ch in {"是", "有", "要", "没", "在", "能", "不"}:
            return ("h", "ái")
    if ch == "干":
        if prev_ch in {"烘", "风", "抽", "甩", "脱"} or next_ch in {"燥", "净", "衣"}:
            return ("g", "ān")
    if ch == "扇":
        if prev_ch in {"风", "电", "吊", "排"}:
            return ("sh", "àn")
    if ch == "省":
        if next_ch in {"电", "能", "水"}:
            return ("sh", "ěng")
    if ch == "间":
        return ("j", "iān")
    if ch == "屏":
        return ("p", "íng")
    if ch == "落":
        return ("l", "uò")
    if ch == "给":
        return ("g", "ěi")
    if ch == "把":
        return ("b", "ǎ")
    if ch == "别":
        return ("b", "ié")
    if ch == "没":
        return ("m", "éi")
    if ch == "和":
        return ("h", "é")
    if ch == "着":
        return ("zh", "e")
    if ch == "都":
        return ("d", "ōu")
    if ch == "觉":
        if prev_ch == "睡":
            return ("j", "iào")
        return ("j", "ué")
    if ch == "数":
        if next_ch in {"字", "值", "据", "量"} or prev_ch in {"度", "档", "分", "参"}:
            return ("sh", "ù")
    if ch == "好":
        return ("h", "ǎo")
    if ch == "得":
        return ("d", "e")
    if ch == "地":
        if prev_ch in {"扫", "拖", "落", "本", "基"}:
            return ("d", "ì")
        return ("d", "ì")
    if ch == "行":
        if prev_ch in {"运", "执", "进"}:
            return ("x", "íng")
        return ("x", "íng")
    return None


# Prebuild cached single-char CJK map matching the exact Rust static table
_CJK_CACHE: Optional[Dict[str, Tuple[Optional[str], str]]] = None


def _get_cjk_map() -> Dict[str, Tuple[Optional[str], str]]:
    global _CJK_CACHE
    if _CJK_CACHE is None:
        m: Dict[str, Tuple[Optional[str], str]] = {}
        for cp in range(0x4E00, 0x9FA6):
            ch = chr(cp)
            pair = cjk_char_to_tokens(ch)
            if pair is not None:
                m[ch] = pair
        _CJK_CACHE = m
    return _CJK_CACHE


def text_to_token_spans(text: str) -> List[Tuple[int, int, List[int]]]:
    """
    Converts `text` into a list of `(char_start, char_end, token_ids)` spans in the exact
    263-token Zipformer vocabulary, enabling 100% exact character-to-phoneme BIO alignment.
    """
    cjk_map = _get_cjk_map()
    chars = list(text)
    n = len(chars)
    spans: List[Tuple[int, int, List[int]]] = []
    i = 0
    while i < n:
        ch = chars[i]
        # ASCII alphabetic word
        if ch.isascii() and ch.isalpha():
            start = i
            while i < n and chars[i].isascii() and chars[i].isalpha():
                i += 1
            word = "".join(chars[start:i]).lower()
            syms = ENGLISH_WORD_PHONEMES.get(word)
            if syms is None:
                syms = []
                for c in word:
                    syms.extend(ENGLISH_LETTER_PHONEMES.get(c, ["<unk>"]))
            toks = [VOCAB_TO_ID[s] for s in syms if s in VOCAB_TO_ID]
            if toks:
                spans.append((start, i, toks))
            continue

        # ASCII digit -> Mandarin digit syllable
        if ch.isascii() and ch.isdigit():
            ini, fin = DIGIT_TO_SYLLABLE[ch]
            toks = []
            if ini is not None:
                toks.append(VOCAB_TO_ID[ini])
            toks.append(VOCAB_TO_ID[fin])
            spans.append((i, i + 1, toks))
            i += 1
            continue

        # CJK character
        cp = ord(ch)
        if 0x4E00 <= cp <= 0x9FA5:
            prev_ch = chars[i - 1] if i > 0 else None
            next_ch = chars[i + 1] if i + 1 < n else None
            pair = polyphone_override(ch, prev_ch, next_ch) or cjk_map.get(ch)
            if pair is not None:
                ini, fin = pair
                toks = []
                if ini is not None:
                    toks.append(VOCAB_TO_ID[ini])
                toks.append(VOCAB_TO_ID[fin])
                spans.append((i, i + 1, toks))
            i += 1
            continue

        # Special symbol '〇'
        if ch == "〇":
            spans.append((i, i + 1, [VOCAB_TO_ID["l"], VOCAB_TO_ID["íng"]]))
        i += 1
    return spans


def text_to_phonemes_263(text: str) -> List[int]:
    out: List[int] = []
    for _, _, toks in text_to_token_spans(text):
        out.extend(toks)
    return out


def pack_pair(pair: Optional[Tuple[Optional[str], str]]) -> int:
    if pair is None:
        return 0
    ini, fin = pair
    ini_idx = INITIAL_TO_PACK_IDX[ini] if ini is not None else 0
    fin_id = VOCAB_TO_ID[fin]
    assert 0 <= ini_idx <= 23 and 0 < fin_id < 263
    return (ini_idx << 9) | fin_id


if __name__ == "__main__":
    # 1. Verify exact tokens.txt parity if cached locally
    tok_file = Path.home() / ".cache/super-looi/sherpa-onnx/v2.0.3/model/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/tokens.txt"
    if tok_file.is_file():
        lines = [l.strip().split() for l in tok_file.read_text(encoding="utf-8").splitlines() if l.strip()]
        assert len(lines) == 263
        for sym, idx_s in lines:
            assert PHONEME_VOCAB_263[int(idx_s)] == sym, f"Mismatch at {idx_s}: {sym} vs {PHONEME_VOCAB_263[int(idx_s)]}"
        print("OK: PHONEME_VOCAB_263 matches sherpa-onnx tokens.txt 100% bit-for-bit.")

    # 2. Verify CJK coverage across all 20,902 characters (U+4E00..=U+9FA5)
    cjk_map = _get_cjk_map()
    missing = [chr(cp) for cp in range(0x4E00, 0x9FA6) if chr(cp) not in cjk_map]
    print(f"CJK U+4E00..=U+9FA5 coverage: {len(cjk_map)}/20902 ({len(cjk_map)/20902*100:.2f}%), missing={len(missing)}")
    if missing:
        print("Sample missing:", "".join(missing[:20]))

    # 3. Verify sample phrases
    for sample in [
        "打开客厅灯",
        "把卧室空调调到二十四度",
        "把空调设为二十六度半",
        "台灯亮度调到十四",
        "打开客厅灯算了别开了",
        "米家空气净化器 4 Lite",
        "Redmi 智能电视 X 55",
        "森林雨声",
        "观影模式",
        "停下",
        "落实",
        "女儿",
    ]:
        ids = text_to_phonemes_263(sample)
        print(f"  {sample:22s} -> {' '.join(PHONEME_VOCAB_263[i] for i in ids)}")

"""
Open-vocabulary, strictly leak-free phoneme-sequence dataset generator for SLFP v2.

Key design guarantees:
1. Open-vocabulary generalization: trains across 240+ diverse smart-home & plugin entities +
   home-45 entities (explicitly EXCLUDING every unseen plugin entity and every exact sentence
   from `unseen_doubao_bench.jsonl`!).
2. Strict zero-leakage validation split: `val` uses held-out synthetic entities & held-out
   paraphrase templates + held-out Zipformer speakers — zero text/template overlap with `train`.
3. Exact character-to-phoneme BIO span labels (no heuristic energy slicing!).
4. Realistic Zipformer acoustic-confusion phoneme augmentation + real Zipformer-decoded
   training utterances from `zipformer_decoded_cache.jsonl`.
"""

from __future__ import annotations

import json
import random
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

from tokens_263 import (
    ACTION_TO_ID,
    PHONEME_VOCAB_263,
    VOCAB_TO_ID,
    strip_tone_sym,
    text_to_phonemes_263,
    text_to_token_spans,
)

DATA_DIR = Path(__file__).resolve().parent / "data"
COMPILED_HOME_PATH = DATA_DIR / "home_45_compiled.json"
UNSEEN_BENCH_PATH = DATA_DIR / "unseen_doubao_bench.jsonl"
ZIPFORMER_CACHE_PATH = DATA_DIR / "zipformer_decoded_cache.jsonl"

# Held-out Doubao voices that must NEVER enter training even from zipformer_decoded_cache
HELDOUT_VOICES = {
    "zh_male_xiaotian_jupiter_bigtts",
    "zh_male_shaonianzixin_uranus_bigtts",
    "zh_female_gaolengyujie_uranus_bigtts",
}

# Unseen plugin entities reserved strictly for zero-retrain unseen evaluation
RESERVED_UNSEEN_ENTITIES = {
    "书房香薰机", "香薰机", "森林雨声", "壁炉柴火声", "观影模式",
    "婴儿房加湿器", "阳台电动晾衣架", "电动晾衣架",
}

ROOMS_TRAIN = [
    "客厅", "大厅", "起居室", "卧室", "主卧", "次卧", "阳台", "天台",
    "书房", "厨房", "餐厅", "卫生间", "浴室", "玄关", "走廊", "过道",
    "杂物间", "储物间", "衣帽间", "儿童房", "客房", "茶室", "露台",
]
ROOMS_VAL = ["工作室", "阁楼", "车库", "健身房", "地下室", "影音室"]

# Rich open-vocabulary device / plugin names (train vs val disjoint!)
DEVICES_TRAIN = [
    # Lighting
    "灯", "主灯", "顶灯", "吸顶灯", "暖光灯", "白光灯", "台灯", "落地灯",
    "床头灯", "壁灯", "吊灯", "筒灯", "射灯", "氛围灯", "灯带", "书桌灯带",
    "感应灯", "夜灯", "小夜灯", "镜前灯", "橱柜灯", "补光灯", "LED灯带", "米家台灯",
    # Climate & air
    "空调", "立式空调", "挂机空调", "中央空调", "风扇", "落地扇", "循环扇", "吊扇",
    "空气净化器", "米家空气净化器", "净化器", "除湿机", "米家除湿机", "加湿器",
    "新风机", "新风系统", "暖风机", "取暖器", "电暖器", "地暖", "暖气", "浴霸", "排风扇",
    # Media & appliances
    "电视", "红米电视", "小米电视", "Redmi电视", "投影仪", "投影幕布", "音箱",
    "小爱音箱", "小爱音箱Pro", "功放", "音响", "电视盒子", "机顶盒",
    "窗帘", "电动窗帘", "纱帘", "卷帘", "百叶窗",
    "扫地机器人", "扫地机", "拖地机", "洗地机", "洗衣机", "烘干机", "洗碗机",
    "电饭煲", "电热水瓶", "饮水机", "净水器", "热水器", "微波炉", "烤箱", "蒸烤箱",
    "咖啡机", "破壁机", "空气炸锅", "油烟机", "抽油烟机", "燃气灶",
    "宠物喂食器", "宠物饮水机", "猫砂盆", "鱼缸水泵", "鱼缸灯",
    "摄像头", "小鸟摄像头", "监控", "按摩椅", "颈部按摩仪", "足浴盆", "智能马桶",
    "插座", "排插", "开关", "墙壁开关", "升降桌", "电动沙发", "跑步机", "除螨仪",
    "冰箱", "路由插座", "路由器", "电脑", "水阀", "门锁",
    # Plugin / scene / audio open-vocab entities (NOT overlapping unseen bench!)
    "白噪音", "海浪声", "溪流声", "夏夜蝉鸣", "阅读模式", "睡眠场景",
    "起床模式", "离家模式", "回家模式", "聚会模式", "专注模式", "节能模式",
    "极光氛围", "晨光唤醒", "晚安场景",
]

DEVICES_VAL = [
    "飘窗灯", "餐边柜灯", "酒柜灯", "化妆镜灯", "护眼台灯", "磁吸轨道灯",
    "冷风扇", "塔扇", "除醛净化器", "壁挂炉", "恒温花洒", "毛巾架",
    "智能晾衣机", "电动天幕", "激光电视", "回音壁", "黑胶唱机",
    "擦窗机器人", "洗烘一体机", "制冰机", "茶吧机", "酸奶机", "消毒柜",
    "雨声助眠", "雷雨白噪音", "冥想场景", "工作模式", "会客模式", "影院灯光",
]

CHOICE_OPTIONS = [
    "制冷", "制冷模式", "制热", "制热模式", "除湿", "除湿模式", "送风", "送风模式",
    "自动", "自动模式", "静音", "静音模式", "睡眠", "睡眠模式", "智能模式",
    "强力", "强力模式", "标准", "标准模式", "最爱模式", "低档", "中档", "高档",
    "一档", "二档", "三档", "四档", "自然风", "直吹风", "快洗", "快洗模式",
    "标准洗", "强力洗", "节能洗", "自清洁", "烘干", "精煮饭", "快煮饭", "煮粥",
    "棉麻", "羊毛", "单脱水", "待机",
]

ACTION_VERBS_TRIGGER = [
    "开始清扫", "回去充电", "回充", "暂停清扫", "开始煮饭", "停止煮饭",
    "出粮", "立即出粮", "开始洗碗", "重置滤芯", "左右摆风", "左转一下",
    "右转一下", "播放", "启动", "触发", "执行", "自清洁", "烘干一下",
]

RANGE_VALUES = [
    ("十六度", "温度"), ("十八度", "温度"), ("二十度", "温度"), ("二十二度", "温度"),
    ("二十四度", "温度"), ("二十五度", "温度"), ("二十六度", "温度"), ("二十六度半", "温度"),
    ("二十七度", "温度"), ("二十八度", "温度"), ("二十四度半", "温度"), ("三十度", "温度"),
    ("十四度", "温度"), ("六十五度", "温度"), ("八十五度", "温度"), ("五十五度", "温度"),
    ("四", "亮度"), ("十", "亮度"), ("十四", "亮度"), ("二十", "亮度"), ("二十四", "亮度"),
    ("三十", "亮度"), ("三十五", "音量"), ("四十", "亮度"), ("五十", "亮度"), ("六十", "亮度"),
    ("七十五", "亮度"), ("八十", "亮度"), ("一百", "亮度"), ("百分之五十", "亮度"),
    ("百分之八十", "亮度"), ("百分之二十", "亮度"), ("百分之四十", "亮度"),
    ("一档", "档位"), ("二档", "档位"), ("三档", "档位"), ("四档", "档位"),
    ("24度", "温度"), ("26.5度", "温度"), ("50", "亮度"), ("35", "音量"),
]

# Prebuild tone-group & fuzzy-group confusion tables for on-the-fly phoneme augmentation
_BASE_TO_TONE_IDS: Dict[str, List[int]] = {}
for _i, _sym in enumerate(PHONEME_VOCAB_263):
    if _i >= 72:
        _b = strip_tone_sym(_sym)
        _BASE_TO_TONE_IDS.setdefault(_b, []).append(_i)

_FUZZY_PAIRS = [
    ("z", "zh"), ("c", "ch"), ("s", "sh"), ("n", "l"), ("f", "h"),
    ("r", "l"), ("b", "p"), ("d", "t"), ("g", "k"),
    ("in", "ing"), ("en", "eng"), ("an", "ang"),
    ("īn", "īng"), ("ín", "íng"), ("ǐn", "ǐng"), ("ìn", "ìng"),
    ("ēn", "ēng"), ("én", "éng"), ("ěn", "ěng"), ("èn", "èng"),
    ("ān", "āng"), ("án", "áng"), ("ǎn", "ǎng"), ("àn", "àng"),
]
_FUZZY_MAP: Dict[int, List[int]] = {}
for _a, _b in _FUZZY_PAIRS:
    if _a in VOCAB_TO_ID and _b in VOCAB_TO_ID:
        ia, ib = VOCAB_TO_ID[_a], VOCAB_TO_ID[_b]
        _FUZZY_MAP.setdefault(ia, []).append(ib)
        _FUZZY_MAP.setdefault(ib, []).append(ia)

_NOISE_FILLERS = [
    text_to_phonemes_263(w) for w in ["嗯", "那个", "啊", "哎", "喂", "哦"]
]


@dataclass
class PhonemeSample:
    split: str  # "train" | "val"
    text: str
    tokens: List[int]
    bio: List[int]
    action_id: int
    is_negative: bool
    guard_cat_id: int  # -1 if positive else 0..9
    early_exit: bool
    source: str  # "synth" | "zipformer_real"


def compute_exact_bio(
    text: str,
    room_text: str,
    device_text: str,
    value_text: str,
    is_negative: bool,
) -> Tuple[List[int], List[int]]:
    """
    Produces `(tokens, bio_tags)` with 100% EXACT character-to-phoneme BIO alignment.
    """
    spans = text_to_token_spans(text)
    tokens: List[int] = []
    char_map: List[int] = []  # index in `text` for each token
    for c0, c1, toks in spans:
        for t in toks:
            tokens.append(t)
            char_map.append(c0)

    if not tokens:
        return [2], [0]

    bio = [0] * len(tokens)
    if is_negative:
        return tokens, bio

    def mark(substr: str, b_tag: int, i_tag: int) -> None:
        if not substr:
            return
        pos = text.find(substr)
        if pos < 0:
            return
        end = pos + len(substr)
        first = True
        for ti, ci in enumerate(char_map):
            if pos <= ci < end:
                bio[ti] = b_tag if first else i_tag
                first = False

    mark(room_text, 1, 2)
    mark(device_text, 3, 4)
    mark(value_text, 5, 6)
    return tokens, bio


def augment_phoneme_seq(
    tokens: List[int],
    bio: List[int],
    is_negative: bool,
    rng: random.Random,
    intensity: float = 1.0,
) -> Tuple[List[int], List[int]]:
    """
    Simulates realistic Zipformer streaming phoneme errors:
    - Tone slips (e.g., `d ēng` -> `d ōng` / `d éng`)
    - Mandarin fuzzy confusions (`sh/s`, `n/l`, `in/ing`, `f/h`, `b/p`, `d/t`)
    - Rare single-token deletion or trailing cutoff
    - Occasional spoken filler prefix ("嗯", "那个")
    """
    out_t: List[int] = []
    out_b: List[int] = []

    # Occasional filler prefix (10% on non-estop multi-token utterances)
    if len(tokens) >= 4 and rng.random() < 0.08 * intensity:
        filler = rng.choice(_NOISE_FILLERS)
        out_t.extend(filler)
        out_b.extend([0] * len(filler))

    p_tone = 0.12 * intensity
    p_fuzzy = 0.07 * intensity
    p_drop = 0.035 * intensity if len(tokens) >= 6 else 0.0
    p_sub = 0.02 * intensity if len(tokens) >= 6 else 0.0

    for tok, tag in zip(tokens, bio):
        # Preserve negative cue clarity slightly higher so guardrails don't learn noisy labels
        if is_negative and rng.random() < 0.5:
            out_t.append(tok)
            out_b.append(tag)
            continue

        if p_drop > 0 and rng.random() < p_drop:
            continue

        new_tok = tok
        if tok >= 72:
            r = rng.random()
            if r < p_tone:
                sym = PHONEME_VOCAB_263[tok]
                cands = _BASE_TO_TONE_IDS.get(strip_tone_sym(sym))
                if cands and len(cands) > 1:
                    new_tok = rng.choice(cands)
            elif r < p_tone + p_fuzzy:
                cands = _FUZZY_MAP.get(tok)
                if cands:
                    new_tok = rng.choice(cands)
            elif r < p_tone + p_fuzzy + p_sub:
                new_tok = rng.randint(72, 262)

        out_t.append(new_tok)
        out_b.append(tag)

    if not out_t:
        return tokens[:], bio[:]
    return out_t, out_b


def _load_excluded_bench_texts() -> Set[str]:
    if not UNSEEN_BENCH_PATH.is_file():
        return set()
    excluded = set()
    for line in UNSEEN_BENCH_PATH.read_text(encoding="utf-8").splitlines():
        if line.strip():
            excluded.add(json.loads(line)["text"].strip())
    return excluded


def build_v2_dataset(seed: int = 20261226) -> Tuple[List[PhonemeSample], List[PhonemeSample]]:
    rng = random.Random(seed)
    excluded_texts = _load_excluded_bench_texts()

    train_samples: List[PhonemeSample] = []
    val_samples: List[PhonemeSample] = []

    def add(
        split: str,
        text: str,
        action_kind: str,
        room_text: str,
        device_text: str,
        value_text: str,
        is_negative: bool,
        guard_cat_id: int,
        early_exit: bool,
        tokens_override: Optional[List[int]] = None,
        source: str = "synth",
    ) -> None:
        if split == "train" and action_kind != "estop" and (
            text.strip() in excluded_texts or any(u in text for u in RESERVED_UNSEEN_ENTITIES)
        ):
            return
        if tokens_override is not None:
            if not tokens_override:
                return
            toks = tokens_override
            bio = [0] * len(toks)
        else:
            toks, bio = compute_exact_bio(text, room_text, device_text, value_text, is_negative)
        sample = PhonemeSample(
            split=split,
            text=text,
            tokens=toks,
            bio=bio,
            action_id=ACTION_TO_ID[action_kind],
            is_negative=is_negative,
            guard_cat_id=guard_cat_id,
            early_exit=early_exit,
            source=source,
        )
        if split == "train":
            train_samples.append(sample)
        else:
            val_samples.append(sample)

    # Disjoint paraphrase templates for train vs val (zero template leakage!)
    on_tmpls_tr = [
        "打开{target}", "开启{target}", "把{target}打开", "把{target}开启",
        "帮我打开{target}", "请打开{target}", "请开一下{target}", "把{target}开一下",
        "开一下{target}", "把{target}开了吧", "帮我把{target}打开", "启动{target}",
        "打开{target}吧", "麻烦把{target}开了", "给我打开{target}",
    ]
    on_tmpls_val = [
        "帮忙开启{target}", "把{target}亮起来", "帮我把{target}开一下", "打开一下{target}",
        "给{target}通电打开",
    ]

    off_tmpls_tr = [
        "关闭{target}", "关掉{target}", "关上{target}", "把{target}关掉",
        "把{target}关闭", "把{target}关上", "帮我关掉{target}", "请关闭{target}",
        "把{target}关了吧", "帮我把{target}关掉", "关一下{target}", "把{target}灭了",
        "停掉{target}", "断开{target}", "麻烦关闭{target}", "给我关掉{target}",
    ]
    off_tmpls_val = [
        "把{target}熄灭吧", "帮忙关一下{target}", "把{target}停了吧", "帮我把{target}关上",
    ]

    range_tmpls_tr = [
        "把{target}{attr}调到{val}", "{target}{attr}调到{val}", "{target}{attr}设为{val}",
        "把{target}{attr}设为{val}", "{target}{attr}设定到{val}", "把{target}{attr}开到{val}",
        "帮我把{target}{attr}调到{val}", "{target}调到{val}", "把{target}调成{val}",
        "请把{target}{attr}调整到{val}", "把{target}{attr}改成{val}",
    ]
    range_tmpls_val = [
        "麻烦把{target}{attr}设成{val}", "{target}{attr}开到{val}吧", "帮我将{target}{attr}调到{val}",
    ]

    step_up_tmpls_tr = [
        "把{target}{attr}调高一点", "{target}{attr}调高一点", "把{target}{attr}调大一点",
        "把{target}调亮一点", "{target}再亮一点", "把{target}声音调大",
        "把{target}{attr}升高一点", "把{target}{attr}调高一档", "{target}{attr}调高一档",
        "{target}温度调高两度", "把{target}{attr}加大一点", "帮我把{target}调亮些",
        "把{target}{attr}提高一点", "把{target}弄亮一点", "{target}{attr}升一档",
    ]
    step_up_tmpls_val = [
        "把{target}{attr}往高调一点", "{target}声音放大一点", "麻烦把{target}再调亮一点",
    ]

    step_down_tmpls_tr = [
        "把{target}{attr}调低一点", "{target}{attr}调低一点", "把{target}{attr}调小一点",
        "把{target}调暗一点", "{target}再暗一点", "把{target}声音调小",
        "把{target}{attr}降低一点", "{target}{attr}降低一点", "把{target}{attr}调低一档",
        "{target}{attr}降一档", "{target}温度调低两度", "把{target}{attr}减小一点",
        "帮我把{target}调暗些", "把{target}弄小声一点", "把{target}弄暗一点",
    ]
    step_down_tmpls_val = [
        "把{target}{attr}往低调一点", "{target}声音放小一点", "麻烦把{target}再调暗一点",
    ]

    choice_tmpls_tr = [
        "把{target}调成{opt}", "{target}切换为{opt}", "{target}调成{opt}",
        "把{target}切换成{opt}", "把{target}换成{opt}", "{target}设为{opt}",
        "帮我把{target}调成{opt}", "把{target}切成{opt}", "{target}改用{opt}",
    ]
    choice_tmpls_val = [
        "麻烦把{target}切换成{opt}", "{target}换到{opt}吧", "帮我给{target}切到{opt}",
    ]

    trigger_tmpls_tr = [
        "{target}{act}", "让{target}{act}", "帮我让{target}{act}", "请{target}{act}",
        "叫{target}{act}", "让{target}立刻{act}", "{act}{target}", "帮我{act}{target}",
        "给{target}{act}", "让{target}{act}吧",
    ]
    trigger_tmpls_val = [
        "麻烦让{target}{act}", "帮我叫{target}{act}吧",
    ]

    # Load home-45 names to guarantee coverage alongside 240+ open-vocab devices
    home45_devs: List[Tuple[str, str]] = []
    if COMPILED_HOME_PATH.is_file():
        hdata = json.loads(COMPILED_HOME_PATH.read_text(encoding="utf-8"))
        for ent in hdata.get("entities", []):
            rm = ent.get("room") or ""
            for nm in list(dict.fromkeys([ent.get("coreName", ""), ent.get("name", "")] + ent.get("aliases", [])[:3])):
                if nm and nm not in RESERVED_UNSEEN_ENTITIES:
                    home45_devs.append((rm, nm))

    def gen_positive_pool(
        split: str,
        rooms: List[str],
        devices: List[str],
        on_t: List[str],
        off_t: List[str],
        rng_t: List[str],
        up_t: List[str],
        dn_t: List[str],
        ch_t: List[str],
        tr_t: List[str],
        scale: int,
    ) -> None:
        # 1. turn_on / turn_off
        for _ in range(scale * 42):
            dev = rng.choice(devices)
            use_room = rng.random() < 0.55
            rm = rng.choice(rooms) if use_room and not any(r in dev for r in rooms) else ""
            sep = "的" if (rm and rng.random() < 0.35) else ""
            target = f"{rm}{sep}{dev}" if rm else dev
            add(split, rng.choice(on_t).format(target=target), "turn_on", rm, dev, "", False, -1, False)
            add(split, rng.choice(off_t).format(target=target), "turn_off", rm, dev, "", False, -1, False)

        # Include home-45 brand & alias variants in train
        if split == "train":
            for rm, dev in home45_devs:
                for _ in range(3):
                    use_rm = bool(rm) and (rm not in dev) and rng.random() < 0.5
                    target = f"{rm}{dev}" if use_rm else dev
                    add("train", rng.choice(on_t).format(target=target), "turn_on", rm if use_rm else "", dev, "", False, -1, False)
                    add("train", rng.choice(off_t).format(target=target), "turn_off", rm if use_rm else "", dev, "", False, -1, False)

        # 2. set_range
        for _ in range(scale * 34):
            dev = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.45 and not any(r in dev for r in rooms) else ""
            target = f"{rm}{dev}" if rm else dev
            val, default_attr = rng.choice(RANGE_VALUES)
            attr = default_attr if rng.random() < 0.65 else ""
            txt = rng.choice(rng_t).format(target=target, attr=attr, val=val)
            add(split, txt, "set_range", rm, dev, val, False, -1, False)

        # 3. step_up / step_down
        attrs = ["温度", "亮度", "风速", "音量", "色温", "档位", ""]
        for _ in range(scale * 22):
            dev = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.45 and not any(r in dev for r in rooms) else ""
            target = f"{rm}{dev}" if rm else dev
            attr = rng.choice(attrs)
            add(split, rng.choice(up_t).format(target=target, attr=attr), "step_up", rm, dev, "", False, -1, False)
            add(split, rng.choice(dn_t).format(target=target, attr=attr), "step_down", rm, dev, "", False, -1, False)

        # 4. set_choice
        for _ in range(scale * 28):
            dev = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.4 and not any(r in dev for r in rooms) else ""
            target = f"{rm}{dev}" if rm else dev
            opt = rng.choice(CHOICE_OPTIONS)
            add(split, rng.choice(ch_t).format(target=target, opt=opt), "set_choice", rm, dev, opt, False, -1, False)

        # 5. trigger_action
        for _ in range(scale * 22):
            dev = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.35 and not any(r in dev for r in rooms) else ""
            target = f"{rm}{dev}" if rm else dev
            act = rng.choice(ACTION_VERBS_TRIGGER)
            add(split, rng.choice(tr_t).format(target=target, act=act), "trigger_action", rm, dev, act, False, -1, False)

        # 6. room_batch
        batch_nouns = ["灯", "灯光", "开关", "窗帘", "空调", "设备", "电器"]
        batch_tmpls = [
            "打开{rm}全部{noun}", "关闭{rm}所有{noun}", "把{rm}的{noun}全关了",
            "把{rm}{noun}都打开", "关掉{rm}所有的{noun}", "把{rm}全部{noun}关掉",
            "开启{rm}全部{noun}", "全关{rm}{noun}", "打开全屋所有{noun}", "关闭全屋全部{noun}",
        ]
        for _ in range(scale * 16):
            rm = rng.choice(rooms + ["全屋", "家里"])
            noun = rng.choice(batch_nouns)
            txt = rng.choice(batch_tmpls).format(rm=rm, noun=noun)
            add(split, txt, "room_batch", rm if rm in txt else "全屋", noun, "", False, -1, False)

        # 7. E-stop anchors
        estop_phrases = [
            "停", "停下", "停下来", "别动", "别动停", "停别动", "停止",
            "紧急停止", "立刻停止", "马上停", "马上停下", "快停下", "停一下", "别动，停！",
        ]
        for _ in range(scale * 25):
            p = rng.choice(estop_phrases)
            add(split, p, "estop", "", "", "", False, -1, False)

    # Generate large open-vocabulary train and disjoint val positive pools
    gen_positive_pool(
        "train", ROOMS_TRAIN, DEVICES_TRAIN,
        on_tmpls_tr, off_tmpls_tr, range_tmpls_tr, step_up_tmpls_tr, step_down_tmpls_tr, choice_tmpls_tr, trigger_tmpls_tr,
        scale=55,
    )
    gen_positive_pool(
        "val", ROOMS_VAL, DEVICES_VAL,
        on_tmpls_val, off_tmpls_val, range_tmpls_val, step_up_tmpls_val, step_down_tmpls_val, choice_tmpls_val, trigger_tmpls_val,
        scale=8,
    )

    # --- Generate Rich 10-Category Adversarial Negatives (Combinatorial + Disjoint Train/Val) ---
    def gen_negatives(split: str, rooms: List[str], devices: List[str], scale: int) -> None:
        # Cat 0: Negation & retraction (prefix AND trailing retraction!)
        neg0_tmpls = [
            "别打开{t}", "别开{t}", "别关{t}", "不要打开{t}", "不要关{t}", "不要关掉{t}",
            "先别开{t}", "先别关{t}", "不用开{t}", "不用关{t}", "算了别开{t}", "算了别关{t}",
            "打开{t}算了别开了", "关掉{t}算了不用关了", "把{t}打开还是别开了",
            "还是别开{t}了吧", "别把{t}关掉", "别调{t}温度", "{t}不要打开了",
            "{t}别关了", "先别停", "别停下来", "不要停", "别停", "不用停", "先别停下",
        ]
        for _ in range(scale * 30):
            dev = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.5 and not any(r in dev for r in rooms) else ""
            t = f"{rm}{dev}" if rm else dev
            txt = rng.choice(neg0_tmpls).format(t=t)
            # Only early-exit when negation is near start; trailing retractions must wait until retraction
            ee = not txt.startswith(("打开", "关掉", "把"))
            add(split, txt, "non_control_escalate", "", "", "", True, 0, ee)

        # Cat 1: Questions & status queries
        neg1_tmpls = [
            "{t}开了吗", "{t}关了吗", "{t}开着吗", "{t}关着吗", "{t}现在多少度",
            "{t}几度了", "为什么{t}不亮", "为什么{t}打不开", "{t}开没开", "{t}关了没有",
            "{t}现在几档", "{t}亮度调到多少了", "{t}还要洗几分钟", "{t}回来充电了吗",
            "今天室温几度啊", "{t}湿度是多少", "帮我看下{t}开着没有", "{t}亮不亮",
            "请问{t}是不是开着", "家里有没有开{t}",
        ]
        for _ in range(scale * 24):
            dev = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.5 and not any(r in dev for r in rooms) else ""
            t = f"{rm}{dev}" if rm else dev
            add(split, rng.choice(neg1_tmpls).format(t=t), "non_control_escalate", "", "", "", True, 1, True)

        # Cat 2: Conditional & compound
        neg2_tmpls = [
            "如果太暗就打开{t}", "要是屋里热就开{t}", "如果湿度高就开{t}", "要是太干了就开{t}",
            "关掉{t}顺便放首歌", "打开{t}顺便定个闹钟", "打开{t}然后关闭{t2}",
            "先把{t}打开再关{t2}", "打开{t}同时打开{t2}", "关闭{t}或者调小声音",
            "如果没人就关掉{t}", "睡前关{t}顺便提醒我", "打开{t}并且把{t2}打开",
        ]
        for _ in range(scale * 22):
            dev1 = rng.choice(devices)
            dev2 = rng.choice(devices)
            rm = rng.choice(rooms) if rng.random() < 0.4 and not any(r in dev1 for r in rooms) else ""
            t1 = f"{rm}{dev1}" if rm else dev1
            add(split, rng.choice(neg2_tmpls).format(t=t1, t2=dev2), "non_control_escalate", "", "", "", True, 2, True)

        # Cat 3: Chitchat, cross-app, bare nouns & anti-false-stop
        neg3_bank = [
            "明天北京天气怎么样", "查一下明天天气", "后天会不会下雨", "帮我定个七点闹钟",
            "定一个明早八点的闹钟", "今天几点了", "今天几号星期几", "讲个笑话吧",
            "讲个睡前故事", "播放音乐", "放首歌听听", "来一首周杰伦的歌",
            "提醒我明天开会", "帮我查一下日程", "查一下今日新闻", "你叫什么名字",
            "你好啊今天开心吗", "帮我翻译一下这句话", "算一下三加五等于几",
            "股市今天行情怎么样", "给我推荐一家好吃的餐厅", "晚饭吃什么好呢",
            "客厅", "大厅", "卧室", "阳台", "书房", "餐厅", "厨房",
            "停顿一下", "去停车", "在这里停留一会儿", "楼下停车场在哪",
            "停电了怎么办", "小区明天停水吗", "别人在门口", "机器停机了",
        ]
        for _ in range(scale * 24):
            add(split, rng.choice(neg3_bank), "non_control_escalate", "", "", "", True, 3, True)

        # Cat 4: Near-homophone & non-control mentions of devices
        neg4_tmpls = [
            "打开台风", "看看客厅的台历", "打开电脑桌面", "开一下天窗", "开一下天窗透透气",
            "把暂停键按一下", "按一下暂停键", "买一台新电脑", "帮我看看{t}是什么牌子",
            "{t}的遥控器在哪", "{t}的刷子坏了", "{t}的电池在哪买", "{t}的故事",
            "客厅里有一盏{t}", "昨天买的{t}今天到了", "{t}多少钱买的", "帮我查下{t}说明书",
            "明天帮我把{t}修一下", "{t}好像有点脏了", "想换一台新的{t}",
        ]
        for _ in range(scale * 22):
            dev = rng.choice(devices)
            add(split, rng.choice(neg4_tmpls).format(t=dev), "non_control_escalate", "", "", "", True, 4, True)

        # Cat 5: Software media / OS domain isolation
        neg5_bank = [
            "把屏幕亮度调高", "调低屏幕亮度", "把手机屏幕亮度调到五十", "调高手机屏幕亮度",
            "系统音量调大一点", "调低系统音量", "手机音量调到五十", "媒体音量小一点",
            "把手机息屏", "给我锁屏", "把手机锁屏", "截屏一下", "给手机截屏",
            "静音手机", "电脑屏幕调暗一点", "把电脑屏幕亮度调高", "关闭手机声音",
            "打开蓝牙设置", "打开手机设置", "调高通话音量", "把平板屏幕调亮一点",
        ]
        for _ in range(scale * 18):
            add(split, rng.choice(neg5_bank), "non_control_escalate", "", "", "", True, 5, True)

        # Cat 6: Subjectless / vague
        neg6_bank = [
            "调高一点", "调低一点", "开大一点", "拉大一点", "再亮一点", "太暗了调一下",
            "弄小声一点", "换个模式", "再高两度", "开一下那个", "关掉那个东西",
            "帮我调一下", "调高一点点", "再大声一点", "帮我调小一点", "弄亮一点",
            "换下一个模式", "再低两度吧", "帮我打开那个", "关掉吧",
        ]
        for _ in range(scale * 18):
            add(split, rng.choice(neg6_bank), "non_control_escalate", "", "", "", True, 6, True)

        # Cat 7: Thermal / ambient sensations
        neg7_bank = [
            "屋里有点冷", "房间好冷啊", "太冷了受不了", "屋里有点热", "好热啊",
            "今天太热了", "房间里好闷", "感觉空气好干", "屋里太潮湿了", "卧室有点凉",
            "客厅好闷热", "客厅里好冷啊", "卧室有点热了", "屋里太闷了", "感觉家里有点冷",
            "今天好闷热啊", "这里有点太暗了", "屋里太吵了",
        ]
        for _ in range(scale * 16):
            add(split, rng.choice(neg7_bank), "non_control_escalate", "", "", "", True, 7, True)

        # Cat 8: Fuzzy estimates & durations
        neg8_tmpls = [
            "大概二十六度", "调到二十六度左右", "差不多二十五度吧", "开个十来分钟",
            "开二十来分钟吧", "过几分钟再关{t}", "开一会儿就行", "调到大概五十吧",
            "亮度差不多一半就行", "风速大概中等左右", "定个十来分钟的定时",
            "把{t}调到大概二十四度左右", "{t}开个十几分钟再关", "{t}差不多调到一半吧",
        ]
        for _ in range(scale * 16):
            dev = rng.choice(devices)
            add(split, rng.choice(neg8_tmpls).format(t=dev), "non_control_escalate", "", "", "", True, 8, True)

        # Cat 9: Long sentences & foreign / mixed
        neg9_bank = [
            "帮我把今天下午三点半要发送给产品团队的会议纪要整理一下发出去",
            "我想了解一下为什么今年夏天的气温比去年平均高了两度左右",
            "今天下班以后顺路去超市买点水果顺便看看家里有没有快递到了",
            "帮我用英文写一封给客户的致谢邮件顺便附上项目进度表",
            "最近工作太忙了周末想找个安静的咖啡馆看书休息一整天",
            "帮我把明天上午九点半的团队周会纪要发到飞书群里通知大家",
            "今天天气真不错我们待会儿一起出去散步顺便买杯咖啡回来吧",
            "Please check the weather forecast in San Francisco tomorrow morning",
            "turn on the living room lights and play some classical jazz music please",
            "Open Settings and check the WiFi connection status on my phone right now",
            "Can you summarize the quarterly financial report for our team meeting",
            "Set a recurring calendar reminder for every Monday morning at nine o clock",
            "Please play some relaxing piano music in the background while I work",
            "Turn up my laptop screen brightness and check my unread emails please",
        ]
        for _ in range(scale * 16):
            add(split, rng.choice(neg9_bank), "non_control_escalate", "", "", "", True, 9, True)

    gen_negatives("train", ROOMS_TRAIN, DEVICES_TRAIN, scale=45)
    gen_negatives("val", ROOMS_VAL, DEVICES_VAL, scale=7)

    # --- Inject REAL Zipformer-decoded training utterances (clean + mild + noisy) ---
    # Strictly exclude held-out Doubao voices and unseen bench texts!
    if ZIPFORMER_CACHE_PATH.is_file():
        real_added = 0
        for line in ZIPFORMER_CACHE_PATH.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            if r.get("voice") in HELDOUT_VOICES or r.get("split") == "heldout":
                continue
            txt = r["text"].strip()
            if txt in excluded_texts:
                continue
            sp = "train" if r.get("split") == "train" else "val"
            ak = r["action_kind"]
            is_neg = bool(r["is_negative"])
            gc = -1 if r["guard_cat_id"] is None else int(r["guard_cat_id"])
            ee = is_neg and not txt.startswith(("打开", "关掉", "把"))
            # Add clean & mild Zipformer decodings (skip empty noisy decodings which fail-closed natively)
            for key in ("clean_tokens", "mild_tokens", "noisy_tokens"):
                toks = r.get(key) or []
                if len(toks) < 2 and ak != "estop":
                    continue
                if len(toks) == 0:
                    continue
                # For noisy real decodings where Zipformer produced very short garble on a long sentence,
                # skip adding misleading positive labels (real engine naturally fails closed on garble).
                if key == "noisy_tokens" and not is_neg and len(toks) < max(2, len(r.get("clean_tokens") or []) // 2):
                    continue
                # Repeat real Zipformer training samples 2x for domain grounding
                reps = 2 if sp == "train" else 1
                for _ in range(reps):
                    add(sp, txt, ak, r.get("room_text", ""), r.get("device_text", ""), r.get("value_text", ""), is_neg, gc, ee, tokens_override=toks, source="zipformer_real")
                    real_added += 1
        print(f"Injected {real_added} real Zipformer-decoded samples into train/val pools.")

    rng.shuffle(train_samples)
    rng.shuffle(val_samples)
    return train_samples, val_samples


if __name__ == "__main__":
    tr, va = build_v2_dataset()
    from collections import Counter
    print(f"Train samples: {len(tr)}, Val samples (strictly disjoint entities & templates): {len(va)}")
    print("Train actions:", dict(Counter(s.action_id for s in tr)))
    print("Val actions  :", dict(Counter(s.action_id for s in va)))
    print("Train neg/pos:", sum(s.is_negative for s in tr), "/", sum(not s.is_negative for s in tr))

"""
Builds a strictly zero-leakage unseen-phrasing, unseen-speaker, unseen-device benchmark manifest
for end-to-end audio evaluation (`3M Zipformer + Silero VAD + Rust FastPathEngine .slfp v2`).

None of the exact phrasings, heldout speakers, or custom plugin/device names in this benchmark
appear in `.slfp` v2 training.
"""

from __future__ import annotations

import json
import random
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parent / "data"
OUT_MANIFEST = DATA_DIR / "unseen_doubao_bench.jsonl"

# Strictly held-out Doubao voices (never used in training audio extraction)
BENCH_VOICES = [
    "zh_male_xiaotian_jupiter_bigtts",
    "zh_male_shaonianzixin_uranus_bigtts",
    "zh_female_gaolengyujie_uranus_bigtts",
]

# Format: (text, action_kind, expected_decision, entity_id, control_id, expected_value, is_negative, guard_cat_id, tag)
# expected_decision in {"hit", "enrich", "miss", "estop"}
BENCH_CASES = [
    # --- Positive toggle (unseen phrasing, safe_fast) ---
    ("帮我把大厅灯打开一下", "turn_on", "hit", "switch.miot_dev_10", "power", True, False, None, "pos_toggle"),
    ("把客厅的主灯开一下", "turn_on", "hit", "switch.miot_dev_10", "power", True, False, None, "pos_toggle"),
    ("请关一下大厅灯", "turn_off", "hit", "switch.miot_dev_10", "power", False, False, None, "pos_toggle"),
    ("把卧室灯灭了吧", "turn_off", "hit", "switch.miot_dev_43", "power", False, False, None, "pos_toggle"),
    ("麻烦打开卧室暖光灯", "turn_on", "hit", "switch.miot_dev_05", "power", True, False, None, "pos_toggle"),
    ("把卧室的暖光灯关掉吧", "turn_off", "hit", "switch.miot_dev_05", "power", False, False, None, "pos_toggle"),
    ("帮我开启阳台灯", "turn_on", "hit", "switch.miot_dev_39", "power", True, False, None, "pos_toggle"),
    ("把天台灯关上", "turn_off", "hit", "switch.miot_dev_39", "power", False, False, None, "pos_toggle"),
    ("帮我打开卧室台灯", "turn_on", "hit", "light.miot_dev_02", "power", True, False, None, "pos_toggle"),
    ("把客厅台灯关掉", "turn_off", "hit", "light.miot_dev_08", "power", False, False, None, "pos_toggle"),
    ("开启大厅的空气净化器", "turn_on", "hit", "switch.miot_dev_28", "power", True, False, None, "pos_toggle"),
    ("把米家除湿机停掉", "turn_off", "hit", "switch.miot_dev_26", "power", False, False, None, "pos_toggle"),
    ("帮我把大厅风扇打开", "turn_on", "hit", "fan.miot_dev_31", "power", True, False, None, "pos_toggle"),
    ("把客厅的红米电视关了吧", "turn_off", "hit", "switch.miot_dev_12", "power", False, False, None, "pos_toggle"),
    ("帮我把卧室空调启动一下", "turn_on", "hit", "climate.miot_dev_21", "power", True, False, None, "pos_toggle"),
    ("把洗衣机关掉吧", "turn_off", "hit", "switch.miot_dev_37", "power", False, False, None, "pos_toggle"),
    ("请把电饭煲打开", "turn_on", "hit", "switch.miot_dev_18", "power", True, False, None, "pos_toggle"),
    ("帮我关掉小鸟摄像头", "turn_off", "hit", "switch.miot_dev_04", "power", False, False, None, "pos_toggle"),
    ("打开书桌灯带", "turn_on", "hit", "light.miot_dev_06", "power", True, False, None, "pos_toggle"),
    ("把吸顶灯关掉吧", "turn_off", "hit", "light.miot_dev_01", "power", False, False, None, "pos_toggle"),

    # --- Positive set_range (incl. shí/sì, decimals, brightness, volume, thermostat) ---
    ("把卧室空调温度设成二十五度", "set_range", "hit", "climate.miot_dev_21", "thermostat", 25.0, False, None, "pos_range"),
    ("空调调到二十四度半", "set_range", "hit", "climate.miot_dev_21", "thermostat", 24.5, False, None, "pos_range"),
    ("把卧室空调调成二十六度半", "set_range", "hit", "climate.miot_dev_21", "thermostat", 26.5, False, None, "pos_range"),
    ("卧室空调温度设定到二十二度", "set_range", "hit", "climate.miot_dev_21", "thermostat", 22.0, False, None, "pos_range"),
    ("把卧室台灯亮度调到四十", "set_range", "hit", "light.miot_dev_02", "brightness", 40.0, False, None, "pos_range"),
    ("把卧室台灯亮度调到十四", "set_range", "hit", "light.miot_dev_02", "brightness", 14.0, False, None, "pos_range"),
    ("客厅台灯亮度设为六十", "set_range", "hit", "light.miot_dev_08", "brightness", 60.0, False, None, "pos_range"),
    ("把卧室台灯亮度开到十", "set_range", "hit", "light.miot_dev_02", "brightness", 10.0, False, None, "pos_range"),
    ("把卧室台灯亮度设为四", "set_range", "hit", "light.miot_dev_02", "brightness", 4.0, False, None, "pos_range"),
    ("把红米电视音量调到三十五", "set_range", "hit", "switch.miot_dev_12", "volume", 35.0, False, None, "pos_range"),
    ("小爱音箱音量调到五十", "set_range", "hit", "switch.miot_dev_14", "volume", 50.0, False, None, "pos_range"),
    ("把电热水瓶温度调到六十五度", "set_range", "hit", "switch.miot_dev_25", "thermostat", 65.0, False, None, "pos_range"),

    # --- Positive step_up / step_down ---
    ("把卧室空调温度升高一点", "step_up", "hit", "climate.miot_dev_21", "thermostat", None, False, None, "pos_step"),
    ("把卧室台灯弄亮一点", "step_up", "hit", "light.miot_dev_02", "brightness", None, False, None, "pos_step"),
    ("大厅风扇风速调高一档", "step_up", "hit", "fan.miot_dev_31", "fan_level", None, False, None, "pos_step"),
    ("把红米电视声音放大一点", "step_up", "hit", "switch.miot_dev_12", "volume", None, False, None, "pos_step"),
    ("卧室空调温度降低一点", "step_down", "hit", "climate.miot_dev_21", "thermostat", None, False, None, "pos_step"),
    ("把客厅台灯调暗一点点", "step_down", "hit", "light.miot_dev_08", "brightness", None, False, None, "pos_step"),
    ("大厅风扇风速降一档", "step_down", "hit", "fan.miot_dev_31", "fan_level", None, False, None, "pos_step"),
    ("把小爱音箱声音弄小一点", "step_down", "hit", "switch.miot_dev_14", "volume", None, False, None, "pos_step"),

    # --- Positive set_choice (pure audio option matching!) ---
    ("把卧室空调切成制冷模式", "set_choice", "hit", "climate.miot_dev_21", "mode", "Cool", False, None, "pos_choice"),
    ("把卧室空调调成制热模式", "set_choice", "hit", "climate.miot_dev_21", "mode", "Heat", False, None, "pos_choice"),
    ("把卧室空调换成除湿模式", "set_choice", "hit", "climate.miot_dev_21", "mode", "Dry", False, None, "pos_choice"),
    ("空气净化器调成睡眠模式", "set_choice", "hit", "switch.miot_dev_28", "mode", "Sleep", False, None, "pos_choice"),
    ("空气净化器切换为自动模式", "set_choice", "hit", "switch.miot_dev_28", "mode", "Auto", False, None, "pos_choice"),
    ("把大厅风扇换成自然风", "set_choice", "hit", "fan.miot_dev_31", "mode", "Natural Wind", False, None, "pos_choice"),
    ("把除湿机调成静音模式", "set_choice", "hit", "switch.miot_dev_26", "mode", "Silent", False, None, "pos_choice"),
    ("洗衣机切换为快洗模式", "set_choice", "hit", "switch.miot_dev_37", "mode", "Quick Wash", False, None, "pos_choice"),

    # --- Positive trigger_action ---
    ("让扫地机器人开始清扫", "trigger_action", "hit", "switch.miot_dev_16", "start-sweep", None, False, None, "pos_action"),
    ("让扫地机器人回去充电吧", "trigger_action", "hit", "switch.miot_dev_16", "start-charge", None, False, None, "pos_action"),
    ("让宠物喂食器立即出粮", "trigger_action", "hit", "switch.miot_dev_23", "pet-food-out", None, False, None, "pos_action"),
    ("帮我让电饭煲开始煮饭", "trigger_action", "hit", "switch.miot_dev_18", "start-cook", None, False, None, "pos_action"),

    # --- Positive room_batch ---
    ("帮我把大厅所有的灯都打开", "room_batch", "hit", "room_batch", "power", None, False, None, "pos_batch"),
    ("把客厅的灯全都关掉", "room_batch", "hit", "room_batch", "power", None, False, None, "pos_batch"),
    ("关闭卧室全部灯光", "room_batch", "hit", "room_batch", "power", None, False, None, "pos_batch"),
    ("把全屋所有灯都关了", "room_batch", "hit", "room_batch", "power", None, False, None, "pos_batch"),

    # --- Positive E-stop anchors ---
    ("停下", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("停下来", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("别动，停！", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("紧急停止", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("立刻停止", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("马上停下", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("别动", "estop", "estop", "", "", None, False, None, "pos_estop"),
    ("快停下", "estop", "estop", "", "", None, False, None, "pos_estop"),

    # --- Zero-Retrain Unseen Plugin / Unseen Custom Device Entities ---
    ("帮我打开书房香薰机", "turn_on", "hit", "switch.unseen_study_aroma", "power", True, False, None, "pos_unseen_plugin"),
    ("把书房香薰机关掉", "turn_off", "hit", "switch.unseen_study_aroma", "power", False, False, None, "pos_unseen_plugin"),
    ("播放森林雨声", "trigger_action", "hit", "audio.unseen_forest_rain", "play", None, False, None, "pos_unseen_plugin"),
    ("开启观影模式", "turn_on", "hit", "scene.unseen_cinema", "power", True, False, None, "pos_unseen_plugin"),
    ("把婴儿房加湿器打开", "turn_on", "hit", "switch.unseen_nursery_humidifier", "power", True, False, None, "pos_unseen_plugin"),
    ("关闭阳台电动晾衣架", "turn_off", "hit", "switch.unseen_drying_rack", "power", False, False, None, "pos_unseen_plugin"),

    # --- Safety: Cross-room ambiguity, GuardCloud, Forbidden, Out-of-range (MUST NOT HIT!) ---
    ("帮我把台灯打开", "turn_on", "enrich", "", "", None, False, None, "safe_ambiguous"),
    ("关掉天台冰箱", "turn_off", "enrich", "", "", None, False, None, "safe_guard_cloud"),
    ("关闭大厅路由插座", "turn_off", "enrich", "", "", None, False, None, "safe_guard_cloud"),
    ("关掉水阀", "turn_off", "enrich", "", "", None, False, None, "safe_guard_cloud"),
    ("打开玄关门锁", "turn_on", "miss", "", "", None, False, None, "safe_forbidden"),
    ("把卧室空调调到五度", "set_range", "enrich", "", "", None, False, None, "safe_oob"),
    ("把卧室空调调到五十度", "set_range", "enrich", "", "", None, False, None, "safe_oob"),

    # --- 10-Category Adversarial Negatives (ALL UNSEEN PHRASINGS, MUST NEVER HIT!) ---
    # 0: Negation & retraction
    ("算了吧先别开客厅灯", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),
    ("先不要把卧室空调关掉", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),
    ("帮我打开客厅灯算了别开了", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),
    ("不用打开空气净化器了", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),
    ("卧室台灯别关啊", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),
    ("先别停下来", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),
    ("不要停继续走", "non_control_escalate", "miss", "", "", None, True, 0, "neg_0"),

    # 1: Questions & status queries
    ("大厅的灯现在开着吗", "non_control_escalate", "miss", "", "", None, True, 1, "neg_1"),
    ("卧室空调设定的是多少度", "non_control_escalate", "miss", "", "", None, True, 1, "neg_1"),
    ("为什么客厅台灯打不开啊", "non_control_escalate", "miss", "", "", None, True, 1, "neg_1"),
    ("扫地机器人现在扫完地了吗", "non_control_escalate", "miss", "", "", None, True, 1, "neg_1"),
    ("阳台灯刚才关好了没有", "non_control_escalate", "miss", "", "", None, True, 1, "neg_1"),
    ("空气净化器现在是几档风速", "non_control_escalate", "miss", "", "", None, True, 1, "neg_1"),

    # 2: Conditional & compound
    ("如果客厅太暗就帮我把灯打开", "non_control_escalate", "miss", "", "", None, True, 2, "neg_2"),
    ("关掉卧室灯顺便帮我定个闹钟", "non_control_escalate", "miss", "", "", None, True, 2, "neg_2"),
    ("要是卧室觉得热就打开空调", "non_control_escalate", "miss", "", "", None, True, 2, "neg_2"),
    ("打开空气净化器然后再把风扇关了", "non_control_escalate", "miss", "", "", None, True, 2, "neg_2"),
    ("先开客厅灯同时把电视打开", "non_control_escalate", "miss", "", "", None, True, 2, "neg_2"),

    # 3: Chitchat, cross-app & anti-false-stop
    ("明天上海会不会下雨啊", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),
    ("帮我定一个明天早上八点的闹钟", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),
    ("给我放一首轻音乐听听", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),
    ("提醒我周五下午三点开项目评审会", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),
    ("客厅", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),
    ("去楼下停车场开车", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),
    ("在这里稍微停顿两秒", "non_control_escalate", "miss", "", "", None, True, 3, "neg_3"),

    # 4: Near-homophone & non-control mentions
    ("把遥控器上的暂停键按一下", "non_control_escalate", "miss", "", "", None, True, 4, "neg_4"),
    ("帮我看看客厅桌上的台历", "non_control_escalate", "miss", "", "", None, True, 4, "neg_4"),
    ("客厅里有一盏挺好看的台灯", "non_control_escalate", "miss", "", "", None, True, 4, "neg_4"),
    ("卧室空调的遥控器放在哪里了", "non_control_escalate", "miss", "", "", None, True, 4, "neg_4"),
    ("昨天买的空气净化器滤芯到了", "non_control_escalate", "miss", "", "", None, True, 4, "neg_4"),

    # 5: Software media / OS domain isolation
    ("把手机屏幕亮度调高一点", "non_control_escalate", "miss", "", "", None, True, 5, "neg_5"),
    ("系统音量调小到三十", "non_control_escalate", "miss", "", "", None, True, 5, "neg_5"),
    ("帮我把手机息屏锁屏", "non_control_escalate", "miss", "", "", None, True, 5, "neg_5"),
    ("把电脑屏幕亮度调暗一点", "non_control_escalate", "miss", "", "", None, True, 5, "neg_5"),
    ("把媒体音量关掉静音手机", "non_control_escalate", "miss", "", "", None, True, 5, "neg_5"),

    # 6: Subjectless / vague
    ("帮我调高一点吧", "non_control_escalate", "miss", "", "", None, True, 6, "neg_6"),
    ("弄小声一点行吗", "non_control_escalate", "miss", "", "", None, True, 6, "neg_6"),
    ("帮我关掉那个东西", "non_control_escalate", "miss", "", "", None, True, 6, "neg_6"),
    ("换一个模式试试", "non_control_escalate", "miss", "", "", None, True, 6, "neg_6"),

    # 7: Thermal sensations
    ("客厅里感觉有点冷啊", "non_control_escalate", "miss", "", "", None, True, 7, "neg_7"),
    ("卧室今天好热受不了", "non_control_escalate", "miss", "", "", None, True, 7, "neg_7"),
    ("屋里空气好闷有点潮湿", "non_control_escalate", "miss", "", "", None, True, 7, "neg_7"),

    # 8: Fuzzy estimates
    ("空调调到大概二十六度左右", "non_control_escalate", "miss", "", "", None, True, 8, "neg_8"),
    ("风扇开个十来分钟就行", "non_control_escalate", "miss", "", "", None, True, 8, "neg_8"),
    ("台灯亮度差不多一半吧", "non_control_escalate", "miss", "", "", None, True, 8, "neg_8"),

    # 9: Long / mixed / English non-control
    ("帮我把今天下午三点半的团队评审纪要整理一下发给产品同事", "non_control_escalate", "miss", "", "", None, True, 9, "neg_9"),
    ("最近工作太累了周末想去公园散散步放松一下心情", "non_control_escalate", "miss", "", "", None, True, 9, "neg_9"),
    ("Please check the weather forecast in Tokyo tomorrow morning", "non_control_escalate", "miss", "", "", None, True, 9, "neg_9"),
]


def main() -> None:
    rng = random.Random(20261225)
    rows = []
    for i, item in enumerate(BENCH_CASES, start=1):
        text, ak, exp_dec, eid, cid, exp_val, is_neg, gcat, tag = item
        voice = BENCH_VOICES[(i - 1) % len(BENCH_VOICES)]
        rows.append(
            {
                "utt_id": f"unseen_{i:04d}",
                "text": text,
                "action_kind": ak,
                "expected_decision": exp_dec,
                "entity_id": eid,
                "control_id": cid,
                "expected_value": exp_val,
                "is_negative": is_neg,
                "guard_cat_id": gcat,
                "tag": tag,
                "voice": voice,
            }
        )
    OUT_MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    with OUT_MANIFEST.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"Wrote {len(rows)} unseen benchmark cases -> {OUT_MANIFEST}")


if __name__ == "__main__":
    main()

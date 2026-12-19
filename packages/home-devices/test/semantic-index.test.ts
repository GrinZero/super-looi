import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildHomeDashboardModel,
  classifyControlRisk,
  compileHomeSemanticIndex,
  isSafeForRoomBatchPower,
  normalizePhoneticSyllable,
  resolveHomeSemanticQuery,
  toFuzzyPhonemeKey,
  toPinyinSyllables,
  type RawHomeEntityRecord,
} from "../src/index.js";

function makeSwitchRecord(params: {
  id: string;
  name: string;
  room: string;
  model?: string;
  domain?: string;
  state?: string;
  deviceId?: string;
  features?: string[];
}): RawHomeEntityRecord {
  const domain = params.domain ?? "switch";
  return {
    entity_id: `${domain}.${params.id}`,
    domain,
    friendly_name: `${params.name} · 开关`,
    original_name: "Switch Status",
    device_id: params.deviceId ?? `dev_${params.id}`,
    device_name: params.name,
    device_model: params.model ?? "lumi.plug.mmeu01",
    room: params.room,
    source: "direct_miot",
    is_whitelisted: true,
    supported_features: params.features ?? ["read", "turn_on", "turn_off"],
    snapshot: {
      entity_id: `${domain}.${params.id}`,
      state: params.state ?? "on",
      attributes: {},
      last_updated: "",
    },
  };
}

describe("pinyin-lexicon", () => {
  it("normalizes Mandarin fuzzy initials and finals and falls back gracefully on unknown characters", () => {
    assert.equal(normalizePhoneticSyllable("zhāng"), "zan");
    assert.equal(normalizePhoneticSyllable("zāng"), "zan");
    assert.equal(normalizePhoneticSyllable("cháng"), "can");
    assert.equal(normalizePhoneticSyllable("shì"), "si");
    assert.equal(normalizePhoneticSyllable("lóng"), "nong");
    assert.equal(normalizePhoneticSyllable("nóng"), "nong");
    assert.equal(normalizePhoneticSyllable("fēng"), "fen");
    assert.equal(normalizePhoneticSyllable("héng"), "fen");
    assert.equal(normalizePhoneticSyllable("dēng"), "den");

    assert.equal(toFuzzyPhonemeKey("卧室灯"), toFuzzyPhonemeKey("卧式登"));
    assert.equal(toFuzzyPhonemeKey("客厅电视"), toFuzzyPhonemeKey("客听电四"));
    assert.equal(toFuzzyPhonemeKey("暖光灯"), toFuzzyPhonemeKey("南光登"));

    const unknownSyllables = toPinyinSyllables("灯𠮷A1");
    assert.equal(unknownSyllables[0], "deng");
    assert.equal(unknownSyllables[1], "u20bb7");
    assert.equal(unknownSyllables[2], "a1");
  });
});

describe("semantic-index & risk classification", () => {
  function buildNoisy45StyleRecords(): RawHomeEntityRecord[] {
    return [
      // Domain mismatches in switch domain (lighting plugs & high-risk plugs)
      makeSwitchRecord({ id: "warm_light", name: "暖光灯", room: "源心锁的家 卧室", state: "off" }),
      makeSwitchRecord({ id: "hall_light", name: "大厅灯", room: "源心锁的家 大厅", state: "on" }),
      makeSwitchRecord({ id: "balcony_light", name: "阳台灯", room: "源心锁的家 天台", state: "off" }),
      makeSwitchRecord({ id: "bedroom_light_in_storage", name: "卧室灯", room: "源心锁的家 杂物间", state: "off" }),
      makeSwitchRecord({ id: "hall_valve", name: "水阀", room: "源心锁的家 大厅", state: "on" }),
      makeSwitchRecord({ id: "roof_fridge", name: "冰箱", room: "源心锁的家 天台", state: "on" }),
      makeSwitchRecord({ id: "storage_fridge", name: "冰箱", room: "源心锁的家 杂物间", state: "on" }),
      makeSwitchRecord({ id: "router_plug", name: "路由插座", room: "源心锁的家 大厅", model: "Xiaomi_source", state: "on" }),
      makeSwitchRecord({ id: "pc_plug", name: "电脑", room: "源心锁的家 大厅", state: "on" }),

      // Embedded room mismatches & multi-gang switch
      makeSwitchRecord({ id: "roof_switch_in_hall", name: "天台开关", room: "源心锁的家 大厅", state: "off" }),
      {
        entity_id: "switch.master_sw_left",
        domain: "switch",
        friendly_name: "主卧开关 左键",
        original_name: "左键开关",
        device_id: "dev_master_sw",
        device_name: "主卧开关",
        device_model: "lumi.switch.b3lacn02",
        room: "源心锁的家 杂物间",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.master_sw_left", state: "on", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "switch.master_sw_right",
        domain: "switch",
        friendly_name: "主卧开关 右键",
        original_name: "右键开关",
        device_id: "dev_master_sw",
        device_name: "主卧开关",
        device_model: "lumi.switch.b3lacn02",
        room: "源心锁的家 杂物间",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.master_sw_right", state: "off", attributes: {}, last_updated: "" },
      },

      // Cross-room same-name desk lamps
      {
        entity_id: "light.bedroom_desk_lamp",
        domain: "light",
        friendly_name: "台灯",
        device_id: "dev_lamp_bedroom",
        device_name: "台灯",
        device_model: "philips.light.lite",
        room: "源心锁的家 卧室",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off", "brightness"],
        snapshot: { entity_id: "light.bedroom_desk_lamp", state: "on", attributes: { brightness: 128 }, last_updated: "" },
      },
      {
        entity_id: "light.hall_desk_lamp",
        domain: "light",
        friendly_name: "台灯（大厅）",
        device_id: "dev_lamp_hall",
        device_name: "台灯（大厅）",
        device_model: "yeelink.light.lamp4",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off", "brightness"],
        snapshot: { entity_id: "light.hall_desk_lamp", state: "off", attributes: { brightness: 200 }, last_updated: "" },
      },

      // Long brand/model names
      {
        entity_id: "media_player.redmi_tv_x55",
        domain: "media_player",
        friendly_name: "客厅的Redmi 智能电视 X 55英寸 2025款",
        device_id: "dev_redmi_tv",
        device_name: "客厅的Redmi 智能电视 X 55英寸 2025款",
        device_model: "xiaomi.tv.x55",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "media_player.redmi_tv_x55", state: "off", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "fan.airp_4_lite",
        domain: "fan",
        friendly_name: "米家空气净化器 4 Lite",
        device_id: "dev_airp",
        device_name: "米家空气净化器 4 Lite",
        device_model: "zhimi.airp.rma3",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "fan.airp_4_lite", state: "on", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "number.kettle_5l_warm",
        domain: "number",
        friendly_name: "米家智能电热水瓶 5L · 保温温度",
        original_name: "kettle keep-warm-temperature",
        device_id: "dev_kettle",
        device_name: "米家智能电热水瓶 5L",
        device_model: "xiaomi.kettle.mek01",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["read", "set_value"],
        snapshot: { entity_id: "number.kettle_5l_warm", state: "55", attributes: { min: 40, max: 90, step: 1 }, last_updated: "" },
      },
      {
        entity_id: "button.kettle_5l_heat",
        domain: "button",
        friendly_name: "米家智能电热水瓶 5L · 开始加热",
        original_name: "kettle start-heat",
        device_id: "dev_kettle",
        device_name: "米家智能电热水瓶 5L",
        device_model: "xiaomi.kettle.mek01",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["press"],
        snapshot: { entity_id: "button.kettle_5l_heat", state: "idle", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "switch.dehum_22l",
        domain: "switch",
        friendly_name: "米家智能除湿机 22L",
        device_id: "dev_dehum",
        device_name: "米家智能除湿机 22L",
        device_model: "nwt.derh.312en",
        room: "源心锁的家 天台",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.dehum_22l", state: "off", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "switch.pet_waterer",
        domain: "switch",
        friendly_name: "米家无线智能宠物饮水机",
        device_id: "dev_waterer",
        device_name: "米家无线智能宠物饮水机",
        device_model: "mmgg.pet_waterer.s1",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.pet_waterer", state: "on", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "button.feeder2_out",
        domain: "button",
        friendly_name: "米家智能宠物喂食器2 · Pet Food Out",
        original_name: "pet-feeder pet-food-out",
        device_id: "dev_feeder",
        device_name: "米家智能宠物喂食器2",
        device_model: "xiaomi.feeder.pi2001",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["press"],
        snapshot: { entity_id: "button.feeder2_out", state: "idle", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "button.microwave_start",
        domain: "button",
        friendly_name: "米家智能微烤一体机 · 开始烹饪",
        original_name: "microwave start-cook",
        device_id: "dev_microwave",
        device_name: "米家智能微烤一体机",
        device_model: "chunmi.microwave.n20l01",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["press"],
        snapshot: { entity_id: "button.microwave_start", state: "idle", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "switch.neck_massager",
        domain: "switch",
        friendly_name: "米家智能颈部按摩仪",
        device_id: "dev_massager",
        device_name: "米家智能颈部按摩仪",
        device_model: "xiaomi.massager.n1",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.neck_massager", state: "off", attributes: {}, last_updated: "" },
      },

      // Climate, Camera, Blanket, Lock, and Fridge Thermometer Sensor
      {
        entity_id: "climate.hall_ac",
        domain: "climate",
        friendly_name: "空调",
        device_id: "dev_hall_ac",
        device_name: "空调",
        device_model: "xiaomi.aircondition.mc5",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off", "set_temperature", "set_hvac_mode"],
        snapshot: {
          entity_id: "climate.hall_ac",
          state: "cool",
          attributes: {
            current_temperature: 27,
            temperature: 26,
            min_temp: 16,
            max_temp: 31,
            target_temp_step: 0.5,
            hvac_modes: ["cool", "heat", "dry", "auto", "off"],
          },
          last_updated: "",
        },
      },
      {
        entity_id: "switch.hall_camera",
        domain: "switch",
        friendly_name: "监控",
        original_name: "camera-control on",
        device_id: "dev_hall_cam",
        device_name: "监控",
        device_model: "chuangmi.camera.039a01",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.hall_camera", state: "on", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "switch.bedroom_blanket",
        domain: "switch",
        friendly_name: "电热毯",
        device_id: "dev_blanket",
        device_name: "电热毯",
        device_model: "kadeer.blanket.1",
        room: "源心锁的家 卧室",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["turn_on", "turn_off"],
        snapshot: { entity_id: "switch.bedroom_blanket", state: "off", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "sensor.front_lock",
        domain: "sensor",
        friendly_name: "门锁",
        device_id: "dev_lock",
        device_name: "门锁",
        device_model: "loock.lock.t1pro",
        room: "源心锁的家 大厅",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["read"],
        snapshot: { entity_id: "sensor.front_lock", state: "locked", attributes: {}, last_updated: "" },
      },
      {
        entity_id: "sensor.fridge_temp",
        domain: "sensor",
        friendly_name: "冰箱温度计",
        device_id: "dev_fridge_sensor",
        device_name: "冰箱温度计",
        device_model: "miaomiaoce.sensor_ht.t2",
        room: "源心锁的家 天台",
        source: "direct_miot",
        is_whitelisted: true,
        supported_features: ["read"],
        snapshot: { entity_id: "sensor.fridge_temp", state: "4.2", attributes: { unit_of_measurement: "°C" }, last_updated: "" },
      },
    ];
  }

  it("strips brand/model noise, normalizes categories, infers embedded rooms, and sets L1/L2/L3 & risk tiers", () => {
    const model = buildHomeDashboardModel(buildNoisy45StyleRecords());
    const index = compileHomeSemanticIndex(model.allAppliances);

    // 1. Brand/model stripping & aliases
    const tv = index.byApplianceId.get("direct_miot:dev_redmi_tv")!;
    assert.equal(tv.semanticCategory, "tv");
    assert.equal(tv.inferredRoom, "客厅");
    assert.ok(tv.aliases.includes("电视"));
    assert.ok(tv.aliases.includes("红米电视"));
    assert.ok(tv.aliases.includes("Redmi电视"));

    const purifier = index.byApplianceId.get("direct_miot:dev_airp")!;
    assert.ok(purifier.aliases.includes("空气净化器"));
    assert.ok(purifier.aliases.includes("净化器"));

    const kettle = index.byApplianceId.get("direct_miot:dev_kettle")!;
    assert.ok(kettle.aliases.includes("电热水瓶"));
    assert.ok(kettle.aliases.includes("烧水壶"));
    const kettleHeatCtrl = kettle.controls.find((c) => c.kind === "action")!;
    assert.equal(kettleHeatCtrl.riskTier, "guard_cloud");
    assert.equal(kettleHeatCtrl.tier, "L1");

    const microwave = index.byApplianceId.get("direct_miot:dev_microwave")!;
    assert.ok(microwave.aliases.includes("微波炉"));
    assert.equal(microwave.controls.find((c) => c.kind === "action")?.riskTier, "guard_cloud");

    // 2. Domain mismatch normalization (switch -> light)
    for (const devId of ["dev_warm_light", "dev_hall_light", "dev_balcony_light", "dev_bedroom_light_in_storage"]) {
      const entry = index.byApplianceId.get(`direct_miot:${devId}`)!;
      assert.equal(entry.semanticCategory, "light", `expected ${entry.name} to normalize as light`);
    }

    // 3. Embedded room mismatch & synonym indexing
    const bedroomLight = index.byApplianceId.get("direct_miot:dev_bedroom_light_in_storage")!;
    assert.equal(bedroomLight.assignedRoom, "杂物间");
    assert.equal(bedroomLight.inferredRoom, "卧室");
    assert.ok(bedroomLight.roomAliases.includes("主卧"));
    assert.ok(bedroomLight.roomAliases.includes("储物间"));

    // 4. Risk tiers
    assert.equal(index.byApplianceId.get("direct_miot:dev_lock")!.riskTier, "forbidden");
    assert.equal(index.byApplianceId.get("direct_miot:dev_roof_fridge")!.riskTier, "guard_cloud");
    assert.equal(index.byApplianceId.get("direct_miot:dev_router_plug")!.riskTier, "guard_cloud");
    assert.equal(index.byApplianceId.get("direct_miot:dev_pc_plug")!.riskTier, "guard_cloud");
    assert.equal(index.byApplianceId.get("direct_miot:dev_hall_valve")!.riskTier, "guard_cloud");
    assert.equal(index.byApplianceId.get("direct_miot:dev_hall_cam")!.riskTier, "guard_cloud");
    assert.equal(index.byApplianceId.get("direct_miot:dev_blanket")!.riskTier, "guard_cloud");

    // Pure fridge thermometer is NOT misclassified as high-risk fridge switch
    const fridgeSensor = index.byApplianceId.get("direct_miot:dev_fridge_sensor")!;
    assert.equal(fridgeSensor.semanticCategory, "sensor");
    assert.equal(fridgeSensor.riskTier, "safe_fast");
    assert.equal(fridgeSensor.controls[0]?.tier, "L3");
  });

  it("resolves room synonyms, embedded room mismatches, pinyin typos, cross-room ambiguity, and strict range failures", () => {
    const model = buildHomeDashboardModel(buildNoisy45StyleRecords());
    const index = compileHomeSemanticIndex(model.allAppliances);

    // Room synonym: 客厅 -> 大厅 (tv & hall light)
    const tvRes = resolveHomeSemanticQuery(index, "打开客厅电视");
    assert.equal(tvRes.status, "resolved");
    assert.equal(tvRes.appliance?.applianceId, "direct_miot:dev_redmi_tv");
    assert.equal(tvRes.command?.service, "turn_on");
    assert.equal(tvRes.riskTier, "safe_fast");

    // Embedded room mismatch: 卧室灯 stored in 杂物间 resolves cleanly for 卧室/主卧 queries
    const bedLightRes = resolveHomeSemanticQuery(index, "打开卧室灯");
    assert.equal(bedLightRes.status, "resolved");
    assert.equal(bedLightRes.appliance?.applianceId, "direct_miot:dev_bedroom_light_in_storage");

    // Room synonym: 露台 -> 天台 (阳台灯 / 天台开关)
    const balconyRes = resolveHomeSemanticQuery(index, "打开露台开关");
    assert.equal(balconyRes.status, "resolved");
    assert.equal(balconyRes.appliance?.applianceId, "direct_miot:dev_roof_switch_in_hall");

    // Pinyin fuzzy match (卧式登 -> 卧室灯, 南光登 -> 暖光灯)
    const fuzzyBedroom = resolveHomeSemanticQuery(index, "打开卧式登");
    assert.equal(fuzzyBedroom.status, "resolved");
    assert.equal(fuzzyBedroom.appliance?.applianceId, "direct_miot:dev_bedroom_light_in_storage");

    const fuzzyWarm = resolveHomeSemanticQuery(index, "打开南光登");
    assert.equal(fuzzyWarm.status, "resolved");
    assert.equal(fuzzyWarm.appliance?.applianceId, "direct_miot:dev_warm_light");

    // Cross-room ambiguity: 台灯 in 卧室 vs 台灯（大厅） in 大厅
    const ambigLamp = resolveHomeSemanticQuery(index, "打开台灯");
    assert.equal(ambigLamp.status, "ambiguous");
    assert.equal(ambigLamp.candidates.length, 2);

    const resolvedHallLamp = resolveHomeSemanticQuery(index, "打开客厅台灯");
    assert.equal(resolvedHallLamp.status, "resolved");
    assert.equal(resolvedHallLamp.appliance?.applianceId, "direct_miot:dev_lamp_hall");

    // Cross-room ambiguity on high-risk 冰箱 + room disambiguation preserving guard_cloud
    const ambigFridge = resolveHomeSemanticQuery(index, "关闭冰箱");
    assert.equal(ambigFridge.status, "ambiguous");
    assert.equal(ambigFridge.candidates.length, 2);

    const balconyFridge = resolveHomeSemanticQuery(index, "关闭阳台冰箱");
    assert.equal(balconyFridge.status, "resolved");
    assert.equal(balconyFridge.appliance?.applianceId, "direct_miot:dev_roof_fridge");
    assert.equal(balconyFridge.riskTier, "guard_cloud");

    // Blanket turn-on is guarded, blanket turn-off is safe_fast
    const blanketOn = resolveHomeSemanticQuery(index, "打开电热毯");
    assert.equal(blanketOn.status, "resolved");
    assert.equal(blanketOn.riskTier, "guard_cloud");

    const blanketOff = resolveHomeSemanticQuery(index, "关闭电热毯");
    assert.equal(blanketOff.status, "resolved");
    assert.equal(blanketOff.riskTier, "safe_fast");

    // Camera turn-off is guarded, turn-on is safe_fast
    const camOff = resolveHomeSemanticQuery(index, "关闭监控");
    assert.equal(camOff.status, "resolved");
    assert.equal(camOff.riskTier, "guard_cloud");

    const camOn = resolveHomeSemanticQuery(index, "打开监控");
    assert.equal(camOn.status, "resolved");
    assert.equal(camOn.riskTier, "safe_fast");

    // "断掉" / "断开" / "停掉" strips cleanly and preserves guard_cloud on router plug
    const routerCutOff = resolveHomeSemanticQuery(index, "断掉路由插座");
    assert.equal(routerCutOff.status, "resolved");
    assert.equal(routerCutOff.appliance?.applianceId, "direct_miot:dev_router_plug");
    assert.equal(routerCutOff.riskTier, "guard_cloud");
    assert.equal(routerCutOff.command?.service, "turn_off");

    // Substrings containing "led" (controlled/enabled) must NOT match L2
    const primaryEnabledIndex = compileHomeSemanticIndex([
      {
        ...model.allAppliances.find((a) => a.deviceId === "dev_hall_light")!,
        capabilities: {
          ...model.allAppliances.find((a) => a.deviceId === "dev_hall_light")!.capabilities,
          controls: [
            {
              kind: "toggle",
              id: "switch.hall_light_enabled:power",
              label: "电源开关",
              entityId: "switch.hall_light_enabled",
              domain: "switch",
              isOn: true,
              controllable: true,
              role: "primary_power",
            },
          ],
        },
      },
    ]);
    assert.equal(primaryEnabledIndex.entries[0]?.controls[0]?.tier, "L1");

    // Strict out-of-range Fail-Closed on AC
    const acOut = resolveHomeSemanticQuery(index, "把大厅空调调到35度");
    assert.equal(acOut.status, "out_of_range");
    assert.equal(acOut.error?.code, "ERR_VALUE_OUT_OF_RANGE");
    assert.equal(acOut.error?.stage, "home.command_conversion");

    const acValid = resolveHomeSemanticQuery(index, "把客厅空调调到25度");
    assert.equal(acValid.status, "resolved");
    assert.equal(acValid.command?.service, "set_temperature");
    assert.deepEqual(acValid.command?.service_data, { temperature: 25 });
  });

  it("excludes high-risk switches/plugs from roomPowerEntities in buildHomeDashboardModel", () => {
    const model = buildHomeDashboardModel(buildNoisy45StyleRecords());
    const hall = model.rooms.find((r) => r.name === "大厅")!;
    const roof = model.rooms.find((r) => r.name === "天台")!;
    const storage = model.rooms.find((r) => r.name === "杂物间")!;

    assert.ok(hall.roomPowerEntities.turnOffIds.includes("switch.hall_light"));
    assert.ok(hall.roomPowerEntities.turnOnIds.includes("switch.roof_switch_in_hall"));
    assert.ok(hall.roomPowerEntities.turnOnIds.includes("light.hall_desk_lamp"));

    // High-risk plugs in 大厅 must NEVER be in roomPowerEntities
    assert.equal(hall.roomPowerEntities.turnOffIds.includes("switch.hall_valve"), false);
    assert.equal(hall.roomPowerEntities.turnOffIds.includes("switch.router_plug"), false);
    assert.equal(hall.roomPowerEntities.turnOffIds.includes("switch.pc_plug"), false);

    // 冰箱 in 天台 and 杂物间 must NEVER be in roomPowerEntities
    assert.equal(roof.roomPowerEntities.turnOffIds.includes("switch.roof_fridge"), false);
    assert.ok(roof.roomPowerEntities.turnOnIds.includes("switch.balcony_light"));
    assert.equal(storage.roomPowerEntities.turnOffIds.includes("switch.storage_fridge"), false);
    assert.ok(storage.roomPowerEntities.turnOnIds.includes("switch.bedroom_light_in_storage"));

    // Direct helper sanity checks
    const fridgeApp = model.allAppliances.find((a) => a.deviceId === "dev_roof_fridge")!;
    const hallLightApp = model.allAppliances.find((a) => a.deviceId === "dev_hall_light")!;
    assert.equal(isSafeForRoomBatchPower(fridgeApp), false);
    assert.equal(isSafeForRoomBatchPower(hallLightApp), true);
    assert.equal(classifyControlRisk(fridgeApp).riskTier, "guard_cloud");
  });
});

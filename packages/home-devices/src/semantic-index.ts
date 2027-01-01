import type { HomeControlCommand } from "@super-looi/contracts";
import {
  HomeControlValidationError,
  primitiveToHomeCommand,
  type ValueValidationMode,
} from "./control-converter.js";
import { toFuzzyPhonemeKey, toFuzzyPhonemeKeys, toPinyinKey } from "./pinyin-lexicon.js";
import type { ApplianceControlPrimitive, HomeAppliance } from "./types.js";

export type SemanticTier = "L1" | "L2" | "L3";
export type RiskTier = "safe_fast" | "guard_cloud" | "forbidden";

export const FORBIDDEN_HIGH_RISK_DOMAINS = new Set([
  "lock",
  "alarm_control_panel",
  "gas",
  "water_heater",
  "garage_door",
  "valve",
  "siren",
]);

export interface IndexedControlEntry {
  readonly applianceId: string;
  readonly controlId: string;
  readonly entityId: string;
  readonly domain: string;
  readonly kind: ApplianceControlPrimitive["kind"];
  readonly label: string;
  readonly tier: SemanticTier;
  readonly riskTier: RiskTier;
  readonly riskReasons: readonly string[];
  readonly primitive: ApplianceControlPrimitive;
}

export interface IndexedApplianceEntry {
  readonly applianceId: string;
  readonly name: string;
  readonly coreName: string;
  readonly assignedRoom: string;
  readonly inferredRoom?: string;
  readonly roomAliases: readonly string[];
  readonly aliases: readonly string[];
  readonly phonemeKeys: readonly string[];
  readonly semanticCategory: string;
  readonly riskTier: RiskTier;
  readonly riskReasons: readonly string[];
  readonly online: boolean;
  readonly controls: readonly IndexedControlEntry[];
}

export interface HomeSemanticIndex {
  readonly version: 1;
  readonly builtAt: number;
  readonly entries: readonly IndexedApplianceEntry[];
  readonly byApplianceId: ReadonlyMap<string, IndexedApplianceEntry>;
  readonly byEntityId: ReadonlyMap<string, IndexedApplianceEntry>;
  readonly byRoomAlias: ReadonlyMap<string, readonly IndexedApplianceEntry[]>;
  readonly roomGroups: readonly string[];
}

export interface HomeSemanticCandidate {
  readonly entry: IndexedApplianceEntry;
  readonly score: number;
  readonly matchedAlias?: string;
  readonly matchedRoom?: string;
}

export type HomeSemanticResolveStatus =
  | "resolved"
  | "ambiguous"
  | "none"
  | "out_of_range"
  | "readonly_metric"
  | "uncontrollable"
  | "unknown_option"
  | "invalid_target_value";

export interface HomeSemanticQueryOptions {
  readonly roomHint?: string;
  readonly controlId?: string;
  readonly targetValue?: unknown;
  readonly validationMode?: ValueValidationMode;
  readonly maxCandidates?: number;
  readonly onlineOnly?: boolean;
}

export interface HomeSemanticResolution {
  readonly status: HomeSemanticResolveStatus;
  readonly query: string;
  readonly appliance?: IndexedApplianceEntry;
  readonly control?: IndexedControlEntry;
  readonly candidates: readonly HomeSemanticCandidate[];
  readonly command?: HomeControlCommand;
  readonly actualTargetValue?: boolean | number | string | null;
  readonly riskTier?: RiskTier;
  readonly riskReasons?: readonly string[];
  readonly error?: HomeControlValidationError;
  readonly clarificationPrompt?: string;
}

const ROOM_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ["大厅", "客厅", "起居室"],
  ["天台", "阳台", "露台"],
  ["卧室", "主卧", "次卧", "房间"],
  ["杂物间", "储物间"],
  ["玄关", "门口", "过道", "走廊"],
  ["书房", "工作室"],
  ["厨房", "餐厅"],
  ["卫生间", "浴室", "洗手间", "厕所"],
];

const ROOM_ALIAS_LOOKUP = new Map<string, readonly string[]>();
for (const group of ROOM_SYNONYM_GROUPS) {
  for (const room of group) {
    ROOM_ALIAS_LOOKUP.set(room, group);
  }
}

const KNOWN_ROOM_TOKENS = [...ROOM_ALIAS_LOOKUP.keys()].sort((a, b) => b.length - a.length);

const ROOM_EXTRACTION_PREFIX_RE = new RegExp(
  `^(${KNOWN_ROOM_TOKENS.join("|")})(?:的|\\s)*(?=\\S)`,
);
const ROOM_EXTRACTION_SUFFIX_RE = new RegExp(
  `[（(](${KNOWN_ROOM_TOKENS.join("|")})[）)]$`,
);
const ROOM_EXTRACTION_ANY_RE = new RegExp(`(${KNOWN_ROOM_TOKENS.join("|")})`);

const BRAND_NOISE_PATTERNS: readonly RegExp[] = [
  /小米|米家|飞利浦|红米|redmi|xiaomi|mijia|yeelink|chuangmi|dmaker|zhimi|chunmi|dreame|roborock|aqara|lumi/gi,
  /智能|无线|一体机|全能|独嵌两用|直流变频|标准版|青春版|旗舰版|增强版/g,
  /\b(?:pro|lite|max|ultra|plus|mini|se|2k|4k)\b/gi,
  /\b20\d{2}款\b/gi,
  /\d+\s*(?:L|升|英寸|寸|套)\b/gi,
  /\b[A-Z]\d+(?:[A-Z0-9-]*)?\b/gi,
  /\b[A-Z]\b/g,
  /（[^）]*）|\([^)]*\)/g,
];

const PRIMARY_L1_ACTION_RE =
  /start[-_\s]*(?:sweep|charge|wash|cook|heat)|stop[-_\s]*(?:sweeping|wash|cook|heat)|cancel[-_\s]*cook|pet[-_\s]*food[-_\s]*out|pause/i;
const SECONDARY_L2_HINT_RE =
  /child[-_\s]*lock|physical[-_\s]*controls[-_\s]*locked|indicator|\bled\b|alarm|beep|mute|watermark|wdr|glimmer|motion[-_\s]*(?:detection|tracking)|cruise|night[-_\s]*shot|image[-_\s]*rollover|recording[-_\s]*mode|sensitivity|rinse|rinsh|spin|drying|soak|keep[-_\s]*warm|dechlorination|rapid[-_\s]*cooling|over[-_\s]*boiling|calibrate|reset[-_\s]*(?:filter|life)|turn[-_\s]*(?:left|right)|identify|locate|eco|anion|sleep|straight[-_\s]*blowing|swing|delay[-_\s]*off|countdown|screen|童锁|指示灯|提示音|蜂鸣|静音|水印|宽动态|微光|移动侦测|追踪|巡航|夜视|画面翻转|录制模式|灵敏度|漂洗|脱水|烘干|浸泡|保温|除氯|速冷|煮沸|校准|重置滤芯|左转|右转|定位|节能|负离子|睡眠|防直吹|摆风|摇头|倒计时|息屏|勿扰|地毯|除菌|高水位/i;

export function getRoomSynonyms(roomName: string): readonly string[] {
  const trimmed = roomName.trim();
  if (!trimmed) return [];
  const exactGroup = ROOM_ALIAS_LOOKUP.get(trimmed);
  if (exactGroup) return exactGroup;
  for (const token of KNOWN_ROOM_TOKENS) {
    if (trimmed.includes(token)) {
      const group = ROOM_ALIAS_LOOKUP.get(token);
      if (group) {
        return [...new Set([trimmed, ...group])];
      }
    }
  }
  return [trimmed];
}

export function extractInferredRoom(applianceName: string, assignedRoom: string): string | undefined {
  const trimmed = applianceName.trim();
  if (!trimmed) return undefined;

  const suffixMatch = ROOM_EXTRACTION_SUFFIX_RE.exec(trimmed);
  if (suffixMatch?.[1]) {
    return suffixMatch[1];
  }

  const prefixMatch = ROOM_EXTRACTION_PREFIX_RE.exec(trimmed);
  if (prefixMatch?.[1]) {
    return prefixMatch[1];
  }

  const anyMatch = ROOM_EXTRACTION_ANY_RE.exec(trimmed);
  if (anyMatch?.[1] && anyMatch[1] !== assignedRoom) {
    return anyMatch[1];
  }

  return undefined;
}

export function normalizeSemanticCategory(appliance: HomeAppliance): string {
  const text = `${appliance.name} ${appliance.displayName ?? ""} ${appliance.model ?? ""}`.toLowerCase();

  if (appliance.icon === "sensor") {
    return "sensor";
  }
  if (appliance.icon === "lock" || /\.lock\.|^lock\.|门锁/.test(`${text} ${appliance.entityIds.join(" ")}`)) {
    return "lock";
  }
  if (/水阀|阀门|\bvalve\b/.test(text) || appliance.entityIds.some((id) => id.startsWith("valve."))) {
    return "valve";
  }
  if (/冰箱|冷柜|fridge|refrigerator/.test(text)) {
    return "fridge";
  }
  if (appliance.icon === "router" || /路由|路由器|路由插座|xiaomi_source|router/.test(text)) {
    return "router";
  }
  if (/电脑|主机|\bpc\b|workstation/.test(text) && !/模式/.test(text)) {
    return "computer";
  }
  if (appliance.icon === "light" || appliance.icon === "desk_lamp" || /灯|lamp|light/.test(text)) {
    return "light";
  }
  if (appliance.icon === "switch_gang") return "switch";
  if (appliance.icon === "plug") return "plug";
  if (appliance.icon === "camera") return "camera";
  if (appliance.icon === "bell") return "bell";
  if (appliance.icon === "ac") return "climate";
  if (appliance.icon === "fan") return "fan";
  if (appliance.icon === "purifier") return "purifier";
  if (appliance.icon === "dehumidifier") return "dehumidifier";
  if (appliance.icon === "kettle") return "kettle";
  if (appliance.icon === "blanket") return "blanket";
  if (appliance.icon === "cooker") return "cooker";
  if (appliance.icon === "microwave") return "microwave";
  if (appliance.icon === "washer") return "washer";
  if (appliance.icon === "dishwasher") return "dishwasher";
  if (appliance.icon === "vacuum") return "vacuum";
  if (appliance.icon === "tv") return "tv";
  if (appliance.icon === "speaker") return "speaker";
  if (appliance.icon === "feeder") return "feeder";
  if (appliance.icon === "waterer") return "waterer";
  if (/按摩/.test(text)) return "massager";

  return appliance.archetype;
}

export function classifySemanticTier(primitive: ApplianceControlPrimitive): SemanticTier {
  if (primitive.kind === "metric") return "L3";

  const hintText = `${primitive.id} ${primitive.entityId} ${primitive.label}`;
  if (SECONDARY_L2_HINT_RE.test(hintText)) {
    return "L2";
  }

  if (primitive.kind === "toggle") {
    if (primitive.role === "primary_power" || primitive.role === "channel") {
      return "L1";
    }
    return "L2";
  }

  if (primitive.kind === "range") {
    if (
      primitive.id === "brightness" ||
      primitive.id === "color_temp" ||
      primitive.id === "thermostat" ||
      primitive.parameterKey === "brightness_pct" ||
      primitive.parameterKey === "color_temp_kelvin" ||
      primitive.parameterKey === "temperature" ||
      /target[-_\s]*temperature|目标温度|保温温度/i.test(hintText)
    ) {
      return "L1";
    }
    return "L2";
  }

  if (primitive.kind === "choice") {
    if (
      primitive.id === "mode" ||
      primitive.id === "fan_level" ||
      primitive.parameterKey === "hvac_mode" ||
      primitive.parameterKey === "fan_mode" ||
      primitive.parameterKey === "preset_mode" ||
      primitive.parameterKey === "percentage" ||
      /工作模式|灯光场景|风速档位|mode|fan_level/i.test(hintText)
    ) {
      return "L1";
    }
    return "L2";
  }

  // kind === "action"
  if (
    PRIMARY_L1_ACTION_RE.test(hintText) ||
    /^(?:开始|暂停|停止|清扫|回充|回充\/出仓|启动|取消\/保温|立即出粮|开始加热)$/.test(
      primitive.label.trim(),
    )
  ) {
    return "L1";
  }
  return "L2";
}

export function classifyControlRisk(
  appliance: HomeAppliance,
  primitive?: ApplianceControlPrimitive,
  targetValue?: unknown,
): { readonly riskTier: RiskTier; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  const nameAndModel = `${appliance.name} ${appliance.displayName ?? ""} ${appliance.model ?? ""}`;
  const entityText = appliance.entityIds.join(" ");

  if (primitive && primitive.kind !== "metric" && FORBIDDEN_HIGH_RISK_DOMAINS.has(primitive.domain)) {
    reasons.push(`forbidden_domain:${primitive.domain}`);
  } else if (!primitive) {
    for (const eid of appliance.entityIds) {
      const dom = eid.split(".")[0] ?? "";
      if (FORBIDDEN_HIGH_RISK_DOMAINS.has(dom)) {
        reasons.push(`forbidden_domain:${dom}`);
        break;
      }
    }
  }

  if (
    appliance.icon === "lock" ||
    /loock\.lock|\.lock\.|^lock\.|门锁/i.test(`${nameAndModel} ${entityText}`)
  ) {
    reasons.push("forbidden_lock_device");
  }

  if (reasons.length > 0) {
    return { riskTier: "forbidden", reasons };
  }

  const isPureSensor = appliance.icon === "sensor";
  if (!isPureSensor) {
    if (/冰箱|冷柜|fridge|refrigerator/i.test(nameAndModel)) {
      reasons.push("high_risk_fridge");
    }
    if (
      appliance.icon === "router" ||
      /路由|路由器|路由插座|xiaomi_source|\brouter\b/i.test(nameAndModel)
    ) {
      reasons.push("high_risk_router");
    }
    if (/电脑|主机|\bpc\b|workstation/i.test(nameAndModel) && !/模式/.test(nameAndModel)) {
      reasons.push("high_risk_computer");
    }
    if (/水阀|阀门|\bvalve\b/i.test(nameAndModel)) {
      reasons.push("high_risk_water_valve");
    }
  }

  if (appliance.icon === "camera" || /监控|摄像头|摄像机/i.test(nameAndModel)) {
    const isCameraPowerControl =
      !primitive ||
      (primitive.kind === "toggle" && primitive.role === "primary_power" && targetValue !== true) ||
      (primitive.kind === "action" && /关闭|stop|off|restart|重启/i.test(`${primitive.id} ${primitive.label}`));
    if (isCameraPowerControl) {
      reasons.push("camera_power_off_guarded");
    }
  }

  if (appliance.icon === "blanket" || /电热毯|水暖毯|blanket/i.test(nameAndModel)) {
    const isBlanketTurnOn =
      !primitive ||
      (primitive.kind === "toggle" && primitive.role === "primary_power" && targetValue !== false);
    if (isBlanketTurnOn) {
      reasons.push("heating_blanket_turn_on_guarded");
    }
  }

  if (
    appliance.icon === "cooker" ||
    appliance.icon === "microwave" ||
    appliance.icon === "kettle" ||
    /电饭煲|微烤|微波炉|烤箱|电热水瓶|烧水壶/i.test(nameAndModel)
  ) {
    const isHeatingStartControl =
      primitive !== undefined &&
      ((primitive.kind === "action" &&
        /开始|启动|煮|热|沸|start|cook|heat/i.test(`${primitive.id} ${primitive.label}`)) ||
        (primitive.kind === "toggle" && primitive.role === "primary_power" && targetValue !== false));
    if (isHeatingStartControl) {
      reasons.push("heating_start_guarded");
    }
  }

  if (reasons.length > 0) {
    return { riskTier: "guard_cloud", reasons };
  }

  return { riskTier: "safe_fast", reasons: [] };
}

export function isSafeForRoomBatchPower(appliance: HomeAppliance): boolean {
  if (appliance.archetype !== "lighting_power") {
    return false;
  }
  const { riskTier } = classifyControlRisk(appliance);
  return riskTier === "safe_fast";
}

function stripBrandAndNoise(rawName: string, assignedRoom: string, inferredRoom?: string): string {
  let out = rawName.trim();
  if (!out) return "";

  const roomsToStrip = new Set<string>([
    ...getRoomSynonyms(assignedRoom),
    ...(inferredRoom ? getRoomSynonyms(inferredRoom) : []),
  ]);

  for (const r of roomsToStrip) {
    const escaped = r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const strippedPrefix = out.replace(new RegExp(`^${escaped}的?\\s*`), "").trim();
    if (strippedPrefix.length >= 2) {
      out = strippedPrefix;
    }
    const strippedSuffix = out.replace(new RegExp(`\\s*[（(]${escaped}[）)]$`), "").trim();
    if (strippedSuffix.length >= 2) {
      out = strippedSuffix;
    }
  }

  for (const pattern of BRAND_NOISE_PATTERNS) {
    out = out.replace(pattern, " ");
  }

  out = out
    .replace(/\s+/g, " ")
    .replace(/([a-zA-Z])\s+(?=[a-zA-Z])/g, "$1 ")
    .trim();

  // Strip trailing model digits like "喂食器 2" or "喂食器2"
  const withoutTrailingDigit = out.replace(/\s*\d+$/, "").trim();
  if (withoutTrailingDigit.length >= 2) {
    out = withoutTrailingDigit;
  }

  // Collapse whitespace around Chinese characters
  out = out.replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, "$1$2").trim();
  return out || rawName.trim();
}

function buildApplianceAliases(
  appliance: HomeAppliance,
  coreName: string,
  semanticCategory: string,
  inferredRoom?: string,
): string[] {
  const aliases = new Set<string>();
  const add = (val?: string) => {
    const cleaned = val?.trim();
    if (cleaned && cleaned.length >= 1) {
      aliases.add(cleaned);
    }
  };

  add(appliance.name);
  add(appliance.displayName);
  add(coreName);

  const compactCore = coreName.replace(/\s+/g, "");
  add(compactCore);

  if (inferredRoom && !coreName.startsWith(inferredRoom)) {
    add(`${inferredRoom}${compactCore}`);
  }
  if (!coreName.startsWith(appliance.room)) {
    add(`${appliance.room}${compactCore}`);
  }

  // Category & colloquial aliases
  if (/空气净化器/.test(compactCore)) {
    add("空气净化器");
    add("净化器");
  }
  if (/电热水瓶/.test(compactCore)) {
    add("电热水瓶");
    add("热水瓶");
    add("烧水壶");
    add("水壶");
  }
  if (/微烤/.test(compactCore)) {
    add("微烤一体机");
    add("微烤");
    add("微波炉");
    add("烤箱");
  }
  if (/电视/.test(compactCore)) {
    add("电视");
    add("智能电视");
    add("电视机");
    if (/redmi/i.test(appliance.name)) {
      add("红米电视");
      add("Redmi电视");
    }
  }
  if (/扫拖机器人|扫地机器人/.test(compactCore)) {
    add("扫拖机器人");
    add("扫地机器人");
    add("扫地机");
  }
  if (/循环扇/.test(compactCore)) {
    add("循环扇");
    add("风扇");
    add("电风扇");
  }
  if (/宠物喂食器/.test(compactCore)) {
    add("宠物喂食器");
    add("喂食器");
  }
  if (/宠物饮水机/.test(compactCore)) {
    add("宠物饮水机");
    add("饮水机");
  }
  if (/颈部按摩仪/.test(compactCore)) {
    add("颈部按摩仪");
    add("按摩仪");
  }
  if (/人体存在传感器|人在传感器/.test(compactCore)) {
    add("人体传感器");
    add("人在传感器");
    add("存在传感器");
    add("传感器");
  }
  if (/监控|摄像头|摄像机/.test(compactCore) || semanticCategory === "camera") {
    add("监控");
    add("摄像头");
    add("摄像机");
  }
  if (/路由插座/.test(compactCore)) {
    add("路由插座");
    add("路由器插座");
    add("路由");
  }
  if (semanticCategory === "light") {
    add("灯");
    if (appliance.icon === "desk_lamp" || /(?:^|[^阳])台灯/.test(compactCore)) add("台灯");
    if (/吸顶灯/.test(compactCore)) add("吸顶灯");
    if (/暖光灯/.test(compactCore)) add("暖光灯");
  }
  if (semanticCategory === "climate") {
    add("空调");
  }
  if (semanticCategory === "fridge") {
    add("冰箱");
  }
  if (semanticCategory === "lock") {
    add("门锁");
  }
  if (semanticCategory === "valve") {
    add("水阀");
  }

  return [...aliases];
}

export function compileHomeSemanticIndex(
  appliances: readonly HomeAppliance[],
  options?: { readonly nowMs?: number },
): HomeSemanticIndex {
  const entries: IndexedApplianceEntry[] = [];
  const byApplianceId = new Map<string, IndexedApplianceEntry>();
  const byEntityId = new Map<string, IndexedApplianceEntry>();
  const roomAliasBuckets = new Map<string, IndexedApplianceEntry[]>();
  const roomSet = new Set<string>();

  for (const app of appliances) {
    const assignedRoom = app.room.trim() || "未分区";
    roomSet.add(assignedRoom);
    const inferredRoom = extractInferredRoom(app.name, assignedRoom);
    const roomAliasesSet = new Set<string>([
      ...getRoomSynonyms(assignedRoom),
      ...(inferredRoom ? getRoomSynonyms(inferredRoom) : []),
    ]);
    const roomAliases = [...roomAliasesSet];

    const semanticCategory = normalizeSemanticCategory(app);
    const coreName = stripBrandAndNoise(app.name, assignedRoom, inferredRoom);
    const aliases = buildApplianceAliases(app, coreName, semanticCategory, inferredRoom);

    const phonemeSet = new Set<string>();
    for (const alias of aliases) {
      for (const pk of toFuzzyPhonemeKeys(alias)) {
        phonemeSet.add(pk);
      }
    }

    const applianceRisk = classifyControlRisk(app);
    const controls: IndexedControlEntry[] = (app.capabilities.controls ?? []).map((prim) => {
      const ctrlRisk = classifyControlRisk(app, prim);
      return {
        applianceId: app.id,
        controlId: prim.id,
        entityId: prim.kind !== "metric" ? prim.entityId : (app.entityIds[0] ?? app.id),
        domain: prim.kind !== "metric" ? prim.domain : "sensor",
        kind: prim.kind,
        label: prim.label,
        tier: classifySemanticTier(prim),
        riskTier: ctrlRisk.riskTier,
        riskReasons: ctrlRisk.reasons,
        primitive: prim,
      };
    });

    const entry: IndexedApplianceEntry = {
      applianceId: app.id,
      name: app.name,
      coreName,
      assignedRoom,
      ...(inferredRoom ? { inferredRoom } : {}),
      roomAliases,
      aliases,
      phonemeKeys: [...phonemeSet],
      semanticCategory,
      riskTier: applianceRisk.riskTier,
      riskReasons: applianceRisk.reasons,
      online: app.online,
      controls,
    };

    entries.push(entry);
    byApplianceId.set(entry.applianceId, entry);
    for (const eid of app.entityIds) {
      if (!byEntityId.has(eid)) {
        byEntityId.set(eid, entry);
      }
    }
    for (const ra of roomAliases) {
      const bucket = roomAliasBuckets.get(ra) ?? [];
      bucket.push(entry);
      roomAliasBuckets.set(ra, bucket);
    }
  }

  return {
    version: 1,
    builtAt: options?.nowMs ?? Date.now(),
    entries,
    byApplianceId,
    byEntityId,
    byRoomAlias: roomAliasBuckets,
    roomGroups: [...roomSet],
  };
}

function levenshteinBounded(a: string, b: string, maxDist = 1): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    let rowMin = dp[0]!;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
      if (dp[j]! < rowMin) rowMin = dp[j]!;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[b.length]!;
}

function extractQueryRoomTokens(query: string, roomHint?: string): string[] {
  const found = new Set<string>();
  if (roomHint?.trim()) {
    found.add(roomHint.trim());
  }
  for (const token of KNOWN_ROOM_TOKENS) {
    if (query.includes(token)) {
      found.add(token);
    }
  }
  return [...found];
}

function stripActionAndPolitePhrases(query: string): string {
  return query
    .replace(/^(?:请|麻烦|帮我|帮忙|把|将|给)\s*/g, "")
    .replace(
      /^(?:打开|开启|关闭|关掉|关上|断掉|断开|停掉|启动|开始|停止|暂停|取消|调高|调低|调暗|调亮|调整|设置|设定|切换|查看|看看)\s*/g,
      "",
    )
    .replace(/(?:打开|开启|关闭|关掉|关上|断掉|断开|停掉|调到|设为|设定为|设定到|设置为|调成|变成)\s*.*$/, "")
    .replace(/(?:一下|吧|啊|呢|了|的)+$/g, "")
    .trim();
}

function stripRoomTokensFromText(text: string, roomTokens: readonly string[]): string {
  let out = text.trim();
  for (const rt of roomTokens) {
    const escaped = rt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${escaped}的?`, "g"), "").trim();
  }
  return out;
}

function inferToggleTargetFromQuery(query: string): boolean | undefined {
  if (/关闭|关掉|关上|断掉|断开|停掉|熄灭|灭掉|turn\s*off/i.test(query)) return false;
  if (/打开|开启|开一下|启动|亮起|turn\s*on/i.test(query)) return true;
  return undefined;
}

function inferNumericTargetFromQuery(query: string): number | undefined {
  const m = /(?:调到|调成|设为|设定到|设置为|设定为|开到|调整到)\s*(-?\d+(?:\.\d+)?)/.exec(query);
  if (!m?.[1]) return undefined;
  const num = Number(m[1]);
  return Number.isFinite(num) ? num : undefined;
}

function selectControlForEntry(
  entry: IndexedApplianceEntry,
  query: string,
  controlId?: string,
): IndexedControlEntry | undefined {
  if (controlId) {
    const exact =
      entry.controls.find((c) => c.controlId === controlId) ??
      entry.controls.find((c) => c.entityId === controlId);
    if (exact) return exact;
  }

  if (/亮度|亮一点|暗一点|调暗|调亮|brightness/i.test(query)) {
    const bri = entry.controls.find((c) => c.controlId === "brightness");
    if (bri) return bri;
  }
  if (/色温|暖光|冷光|白光|color_temp/i.test(query)) {
    const ct = entry.controls.find((c) => c.controlId === "color_temp");
    if (ct) return ct;
  }
  if (/温度|摄氏度|几度|\d+\s*度|thermostat/i.test(query)) {
    const therm = entry.controls.find(
      (c) => c.controlId === "thermostat" || (c.kind === "range" && /温度/.test(c.label)),
    );
    if (therm) return therm;
  }
  if (/风速|档位|风力|fan_level/i.test(query)) {
    const fl = entry.controls.find((c) => c.controlId === "fan_level");
    if (fl) return fl;
  }
  if (/模式|mode/i.test(query)) {
    const md = entry.controls.find((c) => c.controlId === "mode");
    if (md) return md;
  }
  if (/摆风|摇头|swing/i.test(query)) {
    const sw = entry.controls.find(
      (c) => c.kind === "toggle" && c.primitive.kind === "toggle" && c.primitive.role === "swing",
    );
    if (sw) return sw;
  }
  if (/童锁/i.test(query)) {
    const lockCtrl = entry.controls.find((c) => /童锁/.test(c.label));
    if (lockCtrl) return lockCtrl;
  }

  for (const ctrl of entry.controls) {
    if (
      ctrl.kind === "toggle" &&
      ctrl.primitive.kind === "toggle" &&
      ctrl.primitive.role === "channel"
    ) {
      const chLabel = ctrl.label.replace(/^[左中右]·/, "");
      if (query.includes(ctrl.label) || (chLabel.length >= 2 && query.includes(chLabel))) {
        return ctrl;
      }
      if (/左键|左边/.test(query) && ctrl.label.startsWith('左')) return ctrl;
      if (/中键|中间/.test(query) && ctrl.label.startsWith('中')) return ctrl;
      if (/右键|右边/.test(query) && ctrl.label.startsWith('右')) return ctrl;
    }
  }

  // Action matching
  for (const ctrl of entry.controls) {
    if (ctrl.kind === "action" && query.includes(ctrl.label)) {
      return ctrl;
    }
  }
  if (/清扫|扫地/i.test(query)) {
    const sweep = entry.controls.find((c) => c.kind === "action" && /清扫/.test(c.label));
    if (sweep) return sweep;
  }
  if (/回充|充电/i.test(query)) {
    const charge = entry.controls.find((c) => c.kind === "action" && /回充/.test(c.label));
    if (charge) return charge;
  }
  if (/出粮|喂食/i.test(query)) {
    const feed = entry.controls.find((c) => c.kind === "action" && /出粮/.test(c.label));
    if (feed) return feed;
  }
  if (/煮饭|开始加热|开始烹饪/i.test(query)) {
    const startAct = entry.controls.find(
      (c) => c.kind === "action" && /开始/.test(c.label),
    );
    if (startAct) return startAct;
  }
  if (/暂停/i.test(query)) {
    const pauseAct = entry.controls.find((c) => c.kind === "action" && /暂停/.test(c.label));
    if (pauseAct) return pauseAct;
  }
  if (/停止/i.test(query)) {
    const stopAct = entry.controls.find((c) => c.kind === "action" && /停止|取消/.test(c.label));
    if (stopAct) return stopAct;
  }

  // Default to primary_power toggle, then first channel toggle, then first L1 control, then first control
  return (
    entry.controls.find(
      (c) => c.kind === "toggle" && c.primitive.kind === "toggle" && c.primitive.role === "primary_power",
    ) ??
    entry.controls.find(
      (c) => c.kind === "toggle" && c.primitive.kind === "toggle" && c.primitive.role === "channel",
    ) ??
    entry.controls.find((c) => c.tier === "L1") ??
    entry.controls[0]
  );
}

export function resolveHomeSemanticQuery(
  index: HomeSemanticIndex,
  query: string,
  options?: HomeSemanticQueryOptions,
): HomeSemanticResolution {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return { status: "none", query: trimmedQuery, candidates: [] };
  }

  const roomTokens = extractQueryRoomTokens(trimmedQuery, options?.roomHint);
  const strippedPhrase = stripActionAndPolitePhrases(trimmedQuery);
  const deviceOnlyPhrase = stripRoomTokensFromText(strippedPhrase, roomTokens);
  const effectivePhrase = deviceOnlyPhrase || strippedPhrase || trimmedQuery;
  const effectiveLower = effectivePhrase.toLowerCase();
  const strippedLower = strippedPhrase.toLowerCase();
  const queryPhoneme = toFuzzyPhonemeKey(effectivePhrase);
  const queryExactPinyin = toPinyinKey(effectivePhrase);
  const strippedPhoneme = toFuzzyPhonemeKey(strippedPhrase);

  const scored: HomeSemanticCandidate[] = [];

  for (const entry of index.entries) {
    if (options?.onlineOnly && !entry.online) continue;

    let bestDeviceScore = 0;
    let matchedAlias: string | undefined;

    for (const alias of entry.aliases) {
      const aliasLower = alias.toLowerCase();
      const aliasNoRoom = stripRoomTokensFromText(alias, roomTokens).toLowerCase();
      let s = 0;

      if (aliasLower === strippedLower || aliasLower === effectiveLower) {
        s = alias === "灯" ? 72 : 100;
      } else if (aliasNoRoom && aliasNoRoom === effectiveLower) {
        s = aliasNoRoom === "灯" ? 72 : 96;
      } else if (
        effectiveLower.length >= 2 &&
        (aliasLower.includes(effectiveLower) || effectiveLower.includes(aliasLower))
      ) {
        s = aliasLower === "灯" ? 55 : 80 - Math.min(20, Math.abs(aliasLower.length - effectiveLower.length));
      } else if (
        strippedLower.length >= 2 &&
        (aliasLower.includes(strippedLower) || strippedLower.includes(aliasLower))
      ) {
        s = aliasLower === "灯" ? 55 : 75 - Math.min(20, Math.abs(aliasLower.length - strippedLower.length));
      }

      if (s > bestDeviceScore) {
        bestDeviceScore = s;
        matchedAlias = alias;
      }
    }

    // Pinyin / fuzzy phoneme matching
    if (bestDeviceScore < 85 && queryPhoneme.length >= 3) {
      for (const pk of entry.phonemeKeys) {
        if (pk === queryPhoneme || pk === queryExactPinyin || pk === strippedPhoneme) {
          const s = pk === toFuzzyPhonemeKey("灯") ? 65 : 88;
          if (s > bestDeviceScore) {
            bestDeviceScore = s;
            matchedAlias = entry.coreName;
          }
        } else if (
          pk.length >= 4 &&
          queryPhoneme.length >= 4 &&
          levenshteinBounded(pk, queryPhoneme, 1) <= 1
        ) {
          const s = 76;
          if (s > bestDeviceScore) {
            bestDeviceScore = s;
            matchedAlias = entry.coreName;
          }
        } else if (
          pk.length >= 4 &&
          queryPhoneme.length >= 4 &&
          (pk.includes(queryPhoneme) || queryPhoneme.includes(pk))
        ) {
          const s = 68;
          if (s > bestDeviceScore) {
            bestDeviceScore = s;
            matchedAlias = entry.coreName;
          }
        }
      }
    }

    if (bestDeviceScore === 0) continue;

    // Room scoring
    let roomBonus = 0;
    let matchedRoom: string | undefined;

    if (roomTokens.length > 0) {
      let matchedInferred = false;
      let matchedAssigned = false;

      for (const rt of roomTokens) {
        const rtSyns = getRoomSynonyms(rt);
        if (entry.inferredRoom) {
          if (entry.inferredRoom === rt) {
            roomBonus = Math.max(roomBonus, 36);
            matchedInferred = true;
            matchedRoom = entry.inferredRoom;
          } else if (getRoomSynonyms(entry.inferredRoom).some((s) => rtSyns.includes(s))) {
            roomBonus = Math.max(roomBonus, 30);
            matchedInferred = true;
            matchedRoom = entry.inferredRoom;
          }
        }
        if (entry.assignedRoom === rt) {
          const b = entry.inferredRoom && entry.inferredRoom !== entry.assignedRoom ? 10 : 28;
          if (b > roomBonus) {
            roomBonus = b;
            matchedRoom = entry.assignedRoom;
          }
          matchedAssigned = true;
        } else if (getRoomSynonyms(entry.assignedRoom).some((s) => rtSyns.includes(s))) {
          const b = entry.inferredRoom && entry.inferredRoom !== entry.assignedRoom ? 8 : 22;
          if (b > roomBonus) {
            roomBonus = b;
            matchedRoom = entry.assignedRoom;
          }
          matchedAssigned = true;
        }
      }

      if (!matchedInferred && !matchedAssigned) {
        roomBonus = -50;
      }
    }

    const totalScore = bestDeviceScore + roomBonus;
    if (totalScore >= 40) {
      scored.push({
        entry,
        score: totalScore,
        matchedAlias,
        matchedRoom,
      });
    }
  }

  if (scored.length === 0) {
    return { status: "none", query: trimmedQuery, candidates: [] };
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.online !== b.entry.online) return a.entry.online ? -1 : 1;
    return a.entry.applianceId.localeCompare(b.entry.applianceId);
  });

  const maxCandidates = options?.maxCandidates ?? 5;
  const topCandidates = scored.slice(0, maxCandidates);
  const top = topCandidates[0]!;
  const second = topCandidates[1];

  // Cross-room / same-name ambiguity check
  if (second && top.score - second.score <= 3 && top.entry.applianceId !== second.entry.applianceId) {
    const tied = topCandidates.filter((c) => top.score - c.score <= 3);
    const desc = tied
      .map((c) => `${c.entry.inferredRoom ?? c.entry.assignedRoom}的${c.entry.name}`)
      .join("、");
    return {
      status: "ambiguous",
      query: trimmedQuery,
      candidates: tied,
      clarificationPrompt: `找到多个匹配设备（${desc}），请说明具体房间或设备名称。`,
    };
  }

  const control = selectControlForEntry(top.entry, trimmedQuery, options?.controlId);
  const resolvedTarget =
    options?.targetValue !== undefined
      ? options.targetValue
      : control?.kind === "toggle"
        ? inferToggleTargetFromQuery(trimmedQuery)
        : control?.kind === "range"
          ? inferNumericTargetFromQuery(trimmedQuery)
          : undefined;

  if (!control) {
    return {
      status: "resolved",
      query: trimmedQuery,
      appliance: top.entry,
      candidates: topCandidates,
      riskTier: top.entry.riskTier,
      riskReasons: top.entry.riskReasons,
    };
  }

  let ctrlRisk: { readonly riskTier: RiskTier; readonly reasons: readonly string[] } = {
    riskTier: control.riskTier,
    reasons: control.riskReasons,
  };
  if (ctrlRisk.riskTier === "guard_cloud" && resolvedTarget !== undefined) {
    const remainingReasons = ctrlRisk.reasons.filter((reason) => {
      if (reason === "camera_power_off_guarded" && resolvedTarget === true) {
        return false;
      }
      if (
        (reason === "heating_blanket_turn_on_guarded" || reason === "heating_start_guarded") &&
        resolvedTarget === false
      ) {
        return false;
      }
      return true;
    });
    ctrlRisk = {
      riskTier: remainingReasons.length > 0 ? "guard_cloud" : "safe_fast",
      reasons: remainingReasons,
    };
  }

  if (resolvedTarget !== undefined || control.kind === "action" || control.kind === "metric") {
    try {
      const converted = primitiveToHomeCommand(control.primitive, resolvedTarget, {
        mode: options?.validationMode ?? "strict",
      });
      return {
        status: "resolved",
        query: trimmedQuery,
        appliance: top.entry,
        control,
        candidates: topCandidates,
        command: converted.command,
        actualTargetValue: converted.actualTargetValue,
        riskTier: ctrlRisk.riskTier,
        riskReasons: ctrlRisk.reasons,
      };
    } catch (err) {
      if (err instanceof HomeControlValidationError) {
        const statusMap: Record<HomeControlValidationError["code"], HomeSemanticResolveStatus> = {
          ERR_READONLY_METRIC: "readonly_metric",
          ERR_UNCONTROLLABLE: "uncontrollable",
          ERR_VALUE_OUT_OF_RANGE: "out_of_range",
          ERR_UNKNOWN_OPTION: "unknown_option",
          ERR_INVALID_TARGET_VALUE: "invalid_target_value",
        };
        return {
          status: statusMap[err.code],
          query: trimmedQuery,
          appliance: top.entry,
          control,
          candidates: topCandidates,
          riskTier: ctrlRisk.riskTier,
          riskReasons: ctrlRisk.reasons,
          error: err,
        };
      }
      throw err;
    }
  }

  return {
    status: "resolved",
    query: trimmedQuery,
    appliance: top.entry,
    control,
    candidates: topCandidates,
    riskTier: ctrlRisk.riskTier,
    riskReasons: ctrlRisk.reasons,
  };
}

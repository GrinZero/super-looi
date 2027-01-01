import {
  getRoomSynonyms,
  quantizeRangeValue,
  toFuzzyPhonemeKeys,
  toPinyinKey,
  type HomeSemanticIndex,
} from "@super-looi/home-devices";
import type { RegisteredFastPathDomainPack } from "../plugins/ai-bus.js";
import type { FastPathDomainPackHandle } from "../plugins/contracts.js";
import type {
  FastPathControlSpec,
  FastPathDomainPack,
  FastPathEntitySpec,
  FastPathExecutionResult,
  FastPathIntentRule,
  PluginTurnContextBlock,
} from "../plugins/shared-types.js";

export const DEFAULT_INTENT_ROUTER_BUDGET_MS = 25;

export interface IntentRouterRouteInput {
  readonly utterance: string;
  readonly channel?: "voice" | "task";
  readonly generation?: number;
  readonly budgetMs?: number;
  readonly signal?: AbortSignal;
  readonly roomHint?: string;
  readonly topK?: number;
  readonly preCheck?: (signal: AbortSignal) => Promise<void> | void;
}

export interface NativeFastPathMatch {
  readonly utterance: string;
  readonly actionKind?: string;
  readonly entityId: string;
  readonly controlId?: string;
  readonly value?: boolean | number | string | null;
  readonly valueJson?: string;
  readonly intentId?: string;
  readonly confidence?: number;
  readonly generation: number;
  readonly signal?: AbortSignal;
  readonly budgetMs?: number;
  readonly preCheck?: (signal: AbortSignal) => Promise<void> | void;
}

export interface NativeEnrichCandidateInput {
  readonly entityId: string;
  readonly applianceId?: string;
  readonly name?: string;
  readonly room?: string;
  readonly controlId?: string;
  readonly score?: number;
  readonly riskTier?: "safe_fast" | "guard_cloud" | "forbidden";
  readonly packId?: string;
  readonly pluginId?: string;
}

export interface EnrichCandidateSummary {
  readonly packId: string;
  readonly pluginId?: string;
  readonly entityId: string;
  readonly applianceId: string;
  readonly name: string;
  readonly room: string;
  readonly controlId?: string;
  readonly range?: { readonly min: number; readonly max: number; readonly step: number; readonly unit?: string };
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly riskTier: "safe_fast" | "guard_cloud" | "forbidden";
  readonly score: number;
}

export type IntentRouterDecision =
  | {
      readonly mode: "handled";
      readonly packId: string;
      readonly pluginId?: string;
      readonly domain: string;
      readonly intentId: string;
      readonly entityId: string;
      readonly applianceId?: string;
      readonly controlId?: string;
      readonly value?: boolean | number | string | null;
      readonly attemptedWrite: boolean;
      readonly handled: boolean;
      readonly spokenReply?: string;
      readonly receipt?: unknown;
      readonly stage?: string;
      readonly code?: string;
      readonly reason?: string;
      readonly latencyMs: number;
    }
  | {
      readonly mode: "enrich";
      readonly contextBlocks: PluginTurnContextBlock[];
      readonly candidates: readonly EnrichCandidateSummary[];
      readonly stage: string;
      readonly code: string;
      readonly reason: string;
      readonly latencyMs: number;
    }
  | {
      readonly mode: "pass";
      readonly stage: string;
      readonly code: string;
      readonly reason: string;
      readonly latencyMs: number;
    };

export interface FastPathNativeIndexControl {
  readonly id: string;
  readonly kind: FastPathControlSpec["kind"];
  readonly tier: FastPathControlSpec["tier"];
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

export interface FastPathNativeIndexEntity {
  readonly packId: string;
  readonly pluginId?: string;
  readonly entityId: string;
  readonly applianceId?: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly room?: string;
  readonly roomAliases: readonly string[];
  readonly domain: string;
  readonly semanticCategory: string;
  readonly riskTier: "safe_fast" | "guard_cloud" | "forbidden";
  readonly phonemeKeys: readonly string[];
  readonly controls: readonly FastPathNativeIndexControl[];
}

export interface FastPathNativeIndexDocument {
  readonly version: 1;
  readonly generatedAtMs: number;
  readonly packs: readonly {
    readonly packId: string;
    readonly pluginId?: string;
    readonly domain: string;
    readonly version: string;
    readonly intents?: readonly FastPathIntentRule[];
  }[];
  readonly entities: readonly FastPathNativeIndexEntity[];
}

interface InternalPackEntry {
  readonly source: "core" | "plugin";
  readonly pluginId?: string;
  readonly pack: FastPathDomainPack;
  revision: number;
}

interface ResolvedTargetRecord {
  readonly packEntry: InternalPackEntry;
  readonly entity: FastPathEntitySpec;
}

interface ScoredEntityCandidate {
  readonly packEntry: InternalPackEntry;
  readonly entity: FastPathEntitySpec;
  readonly score: number;
  readonly matchedRoom?: string;
}

const KNOWN_ROOMS = [
  "客厅",
  "大厅",
  "起居室",
  "天台",
  "阳台",
  "露台",
  "主卧",
  "次卧",
  "卧室",
  "房间",
  "杂物间",
  "储物间",
  "玄关",
  "门口",
  "过道",
  "走廊",
  "书房",
  "工作室",
  "厨房",
  "餐厅",
  "卫生间",
  "浴室",
  "洗手间",
  "厕所",
];

const NEGATION_REGRET_RE =
  /(?:不要|不用|莫|勿|(?<![特分区分告个辨离极])别)(?:打开|开启|关闭|关掉|关上|调|开|关|启动|把|给|帮|动|打|启|设|亮|响|转)|(?:不要|不用|(?<![特分区分告个辨离极])别).{0,6}了|算了|还是别|先别/;
const QUESTION_QUERY_RE =
  /了吗|开着吗|关着吗|关了吗|多少度|几度|怎么样|为什么|怎么不|是不是|有没有|能不能|可以吗|[？?]$/;
const COMPOUND_CONDITIONAL_RE = /如果|假如|要是|顺便|并且|然后|再把|同时|还有/;
const MEDIA_SOFTWARE_RE = /屏幕亮度|系统音量|手机亮度|手机音量|媒体音量|通话音量|息屏/;
const FUZZY_ESTIMATE_RE = /大概|大约|左右|差不多|十来|几分钟|稍微|一点点/;
const SUBJECTIVE_SENSATION_RE =
  /(?:屋里|房间|这里|外面)?(?:有点|太|好)(?:冷|热|暗|亮|闷|吵)(?:了)?$/;
const CHITCHAT_CROSS_APP_RE = /查天气|天气怎么样|定闹钟|设闹钟|讲个故事|几点了|今天几号/;

const CHINESE_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseInteger(token: string): number | undefined {
  const s = token.trim();
  if (!s) return undefined;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === "十") return 10;
  if (s === "一百" || s === "百") return 100;

  let total = 0;
  let rest = s;
  const hundredIdx = rest.indexOf("百");
  if (hundredIdx >= 0) {
    const hPrefix = rest.slice(0, hundredIdx);
    const hVal = hPrefix ? CHINESE_DIGITS[hPrefix] : 1;
    if (hVal === undefined) return undefined;
    total += hVal * 100;
    rest = rest.slice(hundredIdx + 1);
    if (rest.startsWith("零")) rest = rest.slice(1);
    if (!rest) return total;
  }

  const tenIdx = rest.indexOf("十");
  if (tenIdx >= 0) {
    const tPrefix = rest.slice(0, tenIdx);
    const tVal = tPrefix ? CHINESE_DIGITS[tPrefix] : 1;
    if (tVal === undefined) return undefined;
    total += tVal * 10;
    rest = rest.slice(tenIdx + 1);
    if (!rest) return total;
  }

  if (rest.length === 1 && CHINESE_DIGITS[rest] !== undefined) {
    return total + CHINESE_DIGITS[rest]!;
  }

  // Spoken digit-by-digit e.g. "二零"
  if (hundredIdx < 0 && tenIdx < 0 && [...rest].every((ch) => CHINESE_DIGITS[ch] !== undefined)) {
    let acc = 0;
    for (const ch of rest) {
      acc = acc * 10 + CHINESE_DIGITS[ch]!;
    }
    return acc;
  }

  return undefined;
}

export function parseNumericUtteranceValue(utterance: string): number | undefined {
  const arabic =
    /(?:调到|调成|设为|设定到|设定为|设置为|开到|调整到|改为|到|为)\s*(-?\d+(?:\.\d+)?)/.exec(
      utterance,
    ) ?? /(-?\d+(?:\.\d+)?)\s*(?:度|℃|%|％|档|级|k|K)?/.exec(utterance);
  if (arabic?.[1]) {
    const n = Number(arabic[1]);
    if (Number.isFinite(n)) return n;
  }

  const halfDeg = /([零〇一二两三四五六七八九十百]+)\s*(?:度|点)\s*半/.exec(utterance);
  if (halfDeg?.[1]) {
    const base = parseChineseInteger(halfDeg[1]);
    if (base !== undefined) return base + 0.5;
  }

  const decimalCn = /([零〇一二两三四五六七八九十百]+)点([零〇一二三四五六七八九]+)/.exec(
    utterance,
  );
  if (decimalCn?.[1] && decimalCn[2]) {
    const intPart = parseChineseInteger(decimalCn[1]);
    let fracStr = "";
    for (const ch of decimalCn[2]) {
      const d = CHINESE_DIGITS[ch];
      if (d === undefined) {
        fracStr = "";
        break;
      }
      fracStr += String(d);
    }
    if (intPart !== undefined && fracStr) {
      return Number(`${intPart}.${fracStr}`);
    }
  }

  const cnMatch =
    /(?:调到|调成|设为|设定到|设定为|设置为|开到|调整到|改为)\s*([零〇一二两三四五六七八九十百]+)(?:\s*(?:度|℃|%|％|档|级))?/.exec(
      utterance,
    ) ?? /([零〇一二两三四五六七八九十百]+)\s*(?:度|℃|%|％)/.exec(utterance);
  if (cnMatch?.[1]) {
    return parseChineseInteger(cnMatch[1]);
  }
  return undefined;
}

function inferToggleBoolean(utterance: string): boolean | undefined {
  if (/关闭|关掉|关上|断掉|断开|停掉|熄灭|灭掉|turn\s*off/i.test(utterance)) return false;
  if (/打开|开启|开一下|启动|亮起|turn\s*on/i.test(utterance)) return true;
  return undefined;
}

function normalizeChoiceToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s·\-_/()（）]+/g, "");
}

function extractFailureInfo(
  error: unknown,
  defaultStage: string,
  defaultCode: string,
): { readonly stage: string; readonly code: string; readonly reason: string } {
  if (error && typeof error === "object") {
    const rec = error as {
      stage?: unknown;
      code?: unknown;
      reason?: unknown;
      reason_code?: unknown;
      message?: unknown;
      diagnostics?: Record<string, unknown>;
      failure?: { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown };
      error?: { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown };
      status?: unknown;
    };
    const nested =
      rec.diagnostics && typeof rec.diagnostics === "object"
        ? rec.diagnostics
        : rec.failure && typeof rec.failure === "object"
          ? rec.failure
          : rec.error && typeof rec.error === "object"
            ? rec.error
            : undefined;
    const stage =
      typeof rec.stage === "string" && rec.stage
        ? rec.stage
        : typeof nested?.stage === "string" && nested.stage
          ? nested.stage
          : defaultStage;
    const code =
      typeof rec.code === "string" || typeof rec.code === "number"
        ? String(rec.code)
        : typeof rec.reason_code === "string" && rec.reason_code
          ? rec.reason_code
          : typeof nested?.code === "string" || typeof nested?.code === "number"
            ? String(nested.code)
            : typeof rec.status === "string" && rec.status
              ? `ERR_RECEIPT_${rec.status.toUpperCase()}`
              : defaultCode;
    const reason =
      typeof rec.reason === "string" && rec.reason
        ? rec.reason
        : typeof nested?.reason === "string" && nested.reason
          ? nested.reason
          : typeof nested?.message === "string" && nested.message
            ? nested.message
            : typeof rec.message === "string" && rec.message
              ? rec.message
              : typeof rec.reason_code === "string" && rec.reason_code
                ? rec.reason_code
                : String(error);
    return { stage, code, reason };
  }
  return {
    stage: defaultStage,
    code: defaultCode,
    reason: error instanceof Error ? error.message : String(error),
  };
}

function checkNegativeGuard(
  utterance: string,
  hasExplicitRuleMatch: boolean,
): { readonly kind: "hard_pass" | "enrich_only"; readonly reason: string } | null {
  const trimmed = utterance.trim();
  if (!trimmed) {
    return { kind: "hard_pass", reason: "empty_utterance" };
  }
  if (MEDIA_SOFTWARE_RE.test(trimmed)) {
    return { kind: "hard_pass", reason: "software_media_domain_isolated" };
  }
  if (NEGATION_REGRET_RE.test(trimmed)) {
    return { kind: "hard_pass", reason: "negation_or_regret_guard" };
  }
  if (QUESTION_QUERY_RE.test(trimmed)) {
    return { kind: "enrich_only", reason: "question_or_status_query_guard" };
  }
  if (COMPOUND_CONDITIONAL_RE.test(trimmed)) {
    return { kind: "enrich_only", reason: "compound_or_conditional_guard" };
  }
  if (FUZZY_ESTIMATE_RE.test(trimmed)) {
    return { kind: "enrich_only", reason: "fuzzy_estimate_guard" };
  }
  if (SUBJECTIVE_SENSATION_RE.test(trimmed)) {
    return { kind: "enrich_only", reason: "subjective_sensation_guard" };
  }
  if (!hasExplicitRuleMatch && CHITCHAT_CROSS_APP_RE.test(trimmed)) {
    return { kind: "hard_pass", reason: "chitchat_cross_app_guard" };
  }
  return null;
}

function stripUtteranceFiller(utterance: string): string {
  return utterance
    .trim()
    .replace(/^(?:请|麻烦|帮我|帮忙|把|将|给)\s*/g, "")
    .replace(
      /^(?:打开|开启|关闭|关掉|关上|断掉|断开|停掉|启动|开始|停止|暂停|取消|调高|调低|调暗|调亮|调整|设置|设定|切换|查看|看看)\s*/g,
      "",
    )
    .replace(/(?:打开|开启|关闭|关掉|关上|断掉|断开|停掉|调到|设为|设定为|设定到|设置为|调成|变成)\s*.*$/, "")
    .replace(/(?:一下|吧|啊|呢|了|的)+$/g, "")
    .trim();
}

function extractUtteranceRooms(utterance: string, roomHint?: string): string[] {
  const found = new Set<string>();
  if (roomHint?.trim()) found.add(roomHint.trim());
  for (const room of KNOWN_ROOMS) {
    if (utterance.includes(room)) found.add(room);
  }
  return [...found];
}

function stripRoomsFromText(text: string, rooms: readonly string[]): string {
  let out = text;
  for (const room of rooms) {
    const escaped = room.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${escaped}的?`, "g"), "").trim();
  }
  return out;
}

function collectEntityAliases(entity: FastPathEntitySpec): string[] {
  const out = new Set<string>();
  const add = (val?: string) => {
    const trimmed = val?.trim();
    if (trimmed) out.add(trimmed);
  };
  add(entity.name);
  for (const alias of entity.aliases ?? []) add(alias);
  return [...out];
}

function collectRoomAliases(entity: FastPathEntitySpec): string[] {
  const out = new Set<string>();
  if (entity.room?.trim()) {
    for (const s of getRoomSynonyms(entity.room)) out.add(s);
  }
  for (const ra of entity.roomAliases ?? []) {
    if (ra.trim()) out.add(ra.trim());
  }
  return [...out];
}

function selectControlForEntity(
  entity: FastPathEntitySpec,
  utterance: string,
  preferredControlId?: string,
  actionKind?: string,
): FastPathControlSpec | undefined {
  const controls = entity.controls ?? [];
  if (controls.length === 0) return undefined;

  if (preferredControlId) {
    const exact =
      controls.find((c) => c.id === preferredControlId) ??
      controls.find((c) => c.id.endsWith(`:${preferredControlId}`));
    if (exact) return exact;
  }

  for (const ctrl of controls) {
    if (utterance.includes(ctrl.label)) return ctrl;
    if (ctrl.aliases?.some((a) => a.trim() && utterance.includes(a.trim()))) return ctrl;
  }

  if (/亮度|亮一点|暗一点|调暗|调亮|brightness/i.test(utterance)) {
    const bri = controls.find((c) => c.id === "brightness");
    if (bri) return bri;
  }
  if (/色温|暖光|冷光|白光|color_temp/i.test(utterance)) {
    const ct = controls.find((c) => c.id === "color_temp");
    if (ct) return ct;
  }
  if (
    /温度|摄氏度|几度|[零〇一二两三四五六七八九十百\d]+\s*(?:度|℃)|thermostat/i.test(utterance) ||
    actionKind === "set_range"
  ) {
    const rangeCtrl =
      controls.find((c) => c.kind === "range" && (c.id === "thermostat" || /温度/.test(c.label))) ??
      controls.find((c) => c.kind === "range");
    if (rangeCtrl) return rangeCtrl;
  }
  if (/模式|档位|风速|mode|fan_level/i.test(utterance) || actionKind === "set_choice") {
    const choiceCtrl = controls.find((c) => c.kind === "choice");
    if (choiceCtrl) return choiceCtrl;
  }
  if (actionKind === "trigger_action") {
    const actCtrl = controls.find((c) => c.kind === "action");
    if (actCtrl) return actCtrl;
  }
  if (parseNumericUtteranceValue(utterance) !== undefined) {
    const rangeCtrl = controls.find((c) => c.kind === "range");
    if (rangeCtrl) return rangeCtrl;
  }

  return (
    controls.find((c) => c.kind === "toggle" && c.tier === "L1") ??
    controls.find((c) => c.tier === "L1") ??
    controls[0]
  );
}

function validateControlTarget(
  control: FastPathControlSpec | undefined,
  utterance: string,
  explicitValue?: boolean | number | string | null,
):
  | { readonly ok: true; readonly value: boolean | number | string | null }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  if (!control) {
    if (explicitValue !== undefined) {
      return { ok: true, value: explicitValue };
    }
    const inferredBool = inferToggleBoolean(utterance);
    if (inferredBool !== undefined) {
      return { ok: true, value: inferredBool };
    }
    return {
      ok: false,
      code: "ERR_INVALID_TARGET_VALUE",
      reason: "Unable to determine target value without control metadata",
    };
  }

  if (control.kind === "metric") {
    return {
      ok: false,
      code: "ERR_READONLY_METRIC",
      reason: `Read-only metric "${control.label}" (${control.id}) cannot be written`,
    };
  }

  if (control.kind === "action") {
    return { ok: true, value: explicitValue ?? null };
  }

  if (control.kind === "toggle") {
    const candidate =
      typeof explicitValue === "boolean"
        ? explicitValue
        : explicitValue === "true" || explicitValue === "on"
          ? true
          : explicitValue === "false" || explicitValue === "off"
            ? false
            : inferToggleBoolean(utterance);
    if (typeof candidate !== "boolean") {
      return {
        ok: false,
        code: "ERR_INVALID_TARGET_VALUE",
        reason: `Toggle control "${control.label}" requires an explicit boolean target`,
      };
    }
    return { ok: true, value: candidate };
  }

  if (control.kind === "range") {
    const numeric =
      typeof explicitValue === "number"
        ? explicitValue
        : typeof explicitValue === "string" && explicitValue.trim()
          ? Number(explicitValue)
          : parseNumericUtteranceValue(utterance);
    if (typeof numeric !== "number" || !Number.isFinite(numeric)) {
      return {
        ok: false,
        code: "ERR_INVALID_TARGET_VALUE",
        reason: `Range control "${control.label}" requires a finite numeric target`,
      };
    }
    const min = control.min ?? -Infinity;
    const max = control.max ?? Infinity;
    const step = control.step ?? 1;
    if (numeric < min || numeric > max) {
      return {
        ok: false,
        code: "ERR_VALUE_OUT_OF_RANGE",
        reason: `Target ${numeric}${control.unit ?? ""} for "${control.label}" is out of range [${min}, ${max}]`,
      };
    }
    const quantized = quantizeRangeValue(numeric, min, max, step);
    return { ok: true, value: quantized };
  }

  // kind === "choice"
  const options = control.options ?? [];
  const rawOption =
    explicitValue !== undefined && explicitValue !== null ? String(explicitValue).trim() : "";
  if (rawOption) {
    const lower = rawOption.toLowerCase();
    const norm = normalizeChoiceToken(rawOption);
    const matched =
      options.find((o) => o.value === rawOption) ??
      options.find((o) => o.value.toLowerCase() === lower) ??
      options.find((o) => o.label === rawOption) ??
      options.find((o) => o.label.toLowerCase() === lower) ??
      options.find((o) => normalizeChoiceToken(o.label) === norm) ??
      options.find((o) => normalizeChoiceToken(o.value) === norm) ??
      options.find((o) => o.aliases?.some((a) => normalizeChoiceToken(a) === norm));
    if (!matched) {
      return {
        ok: false,
        code: "ERR_UNKNOWN_OPTION",
        reason: `Unsupported option "${rawOption}" for "${control.label}"`,
      };
    }
    return { ok: true, value: matched.value };
  }

  // Match option label/alias mentioned in utterance
  for (const opt of options) {
    if (
      utterance.includes(opt.label) ||
      opt.aliases?.some((a) => a.trim() && utterance.includes(a.trim()))
    ) {
      return { ok: true, value: opt.value };
    }
  }
  return {
    ok: false,
    code: "ERR_UNKNOWN_OPTION",
    reason: `No valid option matched for "${control.label}"`,
  };
}

function toEnrichSummary(
  packEntry: InternalPackEntry,
  entity: FastPathEntitySpec,
  score: number,
  control?: FastPathControlSpec,
): EnrichCandidateSummary {
  const chosenControl =
    control ??
    entity.controls?.find((c) => c.tier === "L1") ??
    entity.controls?.[0];
  return {
    packId: packEntry.pack.packId,
    ...(packEntry.pluginId ? { pluginId: packEntry.pluginId } : {}),
    entityId: entity.entityId,
    applianceId: entity.applianceId ?? entity.entityId,
    name: entity.name,
    room: entity.room ?? "未分区",
    ...(chosenControl ? { controlId: chosenControl.id } : {}),
    ...(chosenControl?.kind === "range"
      ? {
          range: {
            min: chosenControl.min ?? 0,
            max: chosenControl.max ?? 100,
            step: chosenControl.step ?? 1,
            ...(chosenControl.unit ? { unit: chosenControl.unit } : {}),
          },
        }
      : {}),
    ...(chosenControl?.kind === "choice" && chosenControl.options
      ? {
          options: chosenControl.options.map((o) => ({ value: o.value, label: o.label })),
        }
      : {}),
    riskTier: entity.riskTier,
    score,
  };
}

function formatEnrichContextBlocks(
  candidates: readonly EnrichCandidateSummary[],
  reason: string,
): PluginTurnContextBlock[] {
  if (candidates.length === 0) return [];
  return candidates.map((cand, index) => {
    const details: string[] = [
      `applianceId=${cand.applianceId}`,
      `entityId=${cand.entityId}`,
      `name=${cand.name}`,
      `room=${cand.room}`,
      `riskTier=${cand.riskTier}`,
    ];
    if (cand.controlId) details.push(`controlId=${cand.controlId}`);
    if (cand.range) {
      details.push(
        `range=[${cand.range.min}..${cand.range.max} step=${cand.range.step}${cand.range.unit ?? ""}]`,
      );
    }
    if (cand.options && cand.options.length > 0) {
      details.push(`options=[${cand.options.map((o) => `${o.value}:${o.label}`).join(",")}]`);
    }
    return {
      pluginId: cand.pluginId ?? cand.packId ?? "intent-router",
      priority: 1500 - index,
      text: `[FastPath Enrich #${index + 1} (${reason})] ${details.join(" | ")}`,
    };
  });
}

function projectHomeSemanticIndexEntities(
  homeIndex: HomeSemanticIndex,
): FastPathEntitySpec[] {
  return homeIndex.entries.map((entry) => ({
    entityId: entry.controls[0]?.entityId ?? entry.applianceId,
    applianceId: entry.applianceId,
    name: entry.name,
    aliases: entry.aliases,
    room: entry.inferredRoom ?? entry.assignedRoom,
    roomAliases: entry.roomAliases,
    domain: entry.controls[0]?.domain ?? entry.semanticCategory,
    semanticCategory: entry.semanticCategory,
    riskTier: entry.riskTier,
    controls: entry.controls.map((c) => {
      const p = c.primitive;
      return {
        id: c.controlId,
        kind: c.kind,
        tier: c.tier,
        label: c.label,
        ...(p.kind === "range"
          ? { min: p.min, max: p.max, step: p.step, ...(p.unit ? { unit: p.unit } : {}) }
          : {}),
        ...(p.kind === "choice"
          ? { options: p.options.map((o) => ({ value: o.value, label: o.label })) }
          : {}),
      };
    }),
  }));
}

async function runWithPreWriteBudget<T>(
  work: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw Object.assign(new Error("Signal aborted before Fast-Path routing"), {
      stage: "intent_router.aborted",
      code: "ERR_FASTPATH_ABORTED",
    });
  }
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw Object.assign(new Error(`Fast-Path pre-write budget exhausted (${budgetMs}ms)`), {
      stage: "intent_router.timeout",
      code: "ERR_FASTPATH_TIMEOUT",
    });
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener("abort", onAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const workPromise = Promise.resolve().then(() => work(controller.signal));
  workPromise.catch(() => {});

  try {
    return await Promise.race([
      workPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            Object.assign(
              new Error(`Fast-Path pre-write routing exceeded ${budgetMs}ms budget`),
              {
                stage: "intent_router.timeout",
                code: "ERR_FASTPATH_TIMEOUT",
              },
            ),
          );
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

export class IntentRouter {
  private readonly corePacks = new Map<string, InternalPackEntry>();
  private pluginPacks: InternalPackEntry[] = [];
  private homeSemanticIndex: HomeSemanticIndex | undefined;
  private readonly indexListeners = new Set<() => void>();
  private readonly defaultBudgetMs: number;

  constructor(options?: {
    readonly defaultBudgetMs?: number;
    readonly homeSemanticIndex?: HomeSemanticIndex;
  }) {
    this.defaultBudgetMs = options?.defaultBudgetMs ?? DEFAULT_INTENT_ROUTER_BUDGET_MS;
    this.homeSemanticIndex = options?.homeSemanticIndex;
  }

  onIndexChanged(listener: () => void): () => void {
    this.indexListeners.add(listener);
    return () => {
      this.indexListeners.delete(listener);
    };
  }

  private emitIndexChanged(): void {
    for (const listener of Array.from(this.indexListeners)) {
      try {
        listener();
      } catch {
        // Keep router index notifications fail-safe.
      }
    }
  }

  setHomeSemanticIndex(index: HomeSemanticIndex | undefined): void {
    this.homeSemanticIndex = index;
    this.emitIndexChanged();
  }

  registerCorePack(pack: FastPathDomainPack): FastPathDomainPackHandle {
    let overrideEntities: readonly FastPathEntitySpec[] | undefined;
    let disposed = false;

    const effectivePack: FastPathDomainPack = {
      packId: pack.packId,
      version: pack.version,
      domain: pack.domain,
      entities: () => (overrideEntities ? [...overrideEntities] : pack.entities()),
      ...(pack.intents ? { intents: pack.intents } : {}),
      ...(pack.executeFastPath ? { executeFastPath: (match) => pack.executeFastPath!(match) } : {}),
    };

    const entry: InternalPackEntry = {
      source: "core",
      pack: effectivePack,
      revision: 1,
    };
    this.corePacks.set(pack.packId, entry);
    this.emitIndexChanged();

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (this.corePacks.get(pack.packId) === entry) {
        this.corePacks.delete(pack.packId);
        this.emitIndexChanged();
      }
    };

    return Object.assign(dispose, {
      invalidateEntities: () => {
        if (disposed) return;
        overrideEntities = undefined;
        entry.revision += 1;
        this.emitIndexChanged();
      },
      updateEntities: (entities: readonly FastPathEntitySpec[]) => {
        if (disposed) return;
        overrideEntities = [...entities];
        entry.revision += 1;
        this.emitIndexChanged();
      },
    });
  }

  syncPluginPacks(packs: readonly RegisteredFastPathDomainPack[]): void {
    this.pluginPacks = packs.map((entry) => ({
      source: "plugin",
      pluginId: entry.pluginId,
      pack: entry.pack,
      revision: entry.revision,
    }));
    this.emitIndexChanged();
  }

  private allPacks(): InternalPackEntry[] {
    const packs = [...this.corePacks.values(), ...this.pluginPacks];
    if (this.homeSemanticIndex && !this.corePacks.has("home")) {
      const homeIndex = this.homeSemanticIndex;
      packs.push({
        source: "core",
        pack: {
          packId: "home",
          version: "1.0.0",
          domain: "home",
          entities: () => projectHomeSemanticIndexEntities(homeIndex),
        },
        revision: 1,
      });
    }
    return packs;
  }

  listPacks(): ReadonlyArray<{
    readonly source: "core" | "plugin";
    readonly pluginId?: string;
    readonly packId: string;
    readonly domain: string;
    readonly version: string;
    readonly revision: number;
  }> {
    return this.allPacks().map((entry) => ({
      source: entry.source,
      ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
      packId: entry.pack.packId,
      domain: entry.pack.domain,
      version: entry.pack.version,
      revision: entry.revision,
    }));
  }

  compileFastPathNativeIndexJson(homeIndexOverride?: HomeSemanticIndex): string {
    const packs = this.allPacks();
    const indexEntities: FastPathNativeIndexEntity[] = [];
    const seenKeys = new Set<string>();
    const serializedPacks: Array<{
      readonly packId: string;
      readonly pluginId?: string;
      readonly domain: string;
      readonly version: string;
      readonly intents?: readonly FastPathIntentRule[];
    }> = [];

    const appendEntity = (entry: InternalPackEntry, entity: FastPathEntitySpec) => {
      const dedupKey = `${entry.pack.packId}::${entity.entityId}`;
      if (seenKeys.has(dedupKey)) return;
      seenKeys.add(dedupKey);

      const aliases = collectEntityAliases(entity);
      const roomAliases = collectRoomAliases(entity);
      const phonemeSet = new Set<string>();
      for (const alias of aliases) {
        for (const pk of toFuzzyPhonemeKeys(alias)) {
          phonemeSet.add(pk);
        }
      }

      indexEntities.push({
        packId: entry.pack.packId,
        ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
        entityId: entity.entityId,
        ...(entity.applianceId ? { applianceId: entity.applianceId } : {}),
        name: entity.name,
        aliases,
        ...(entity.room ? { room: entity.room } : {}),
        roomAliases,
        domain: entity.domain,
        semanticCategory: entity.semanticCategory ?? entity.domain,
        riskTier: entity.riskTier,
        phonemeKeys: [...phonemeSet],
        controls: (entity.controls ?? []).map((c) => ({
          id: c.id,
          kind: c.kind,
          tier: c.tier,
          label: c.label,
          ...(c.aliases ? { aliases: c.aliases } : {}),
          ...(c.min !== undefined ? { min: c.min } : {}),
          ...(c.max !== undefined ? { max: c.max } : {}),
          ...(c.step !== undefined ? { step: c.step } : {}),
          ...(c.unit ? { unit: c.unit } : {}),
          ...(c.options
            ? { options: c.options.map((o) => ({ value: o.value, label: o.label })) }
            : {}),
        })),
      });
    };

    for (const entry of packs) {
      serializedPacks.push({
        packId: entry.pack.packId,
        ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
        domain: entry.pack.domain,
        version: entry.pack.version,
        ...(entry.pack.intents ? { intents: entry.pack.intents } : {}),
      });
      try {
        const entities = entry.pack.entities();
        for (const entity of entities) {
          appendEntity(entry, entity);
        }
      } catch {
        // Isolate broken plugin pack enumeration so other packs still compile.
      }
    }

    const effectiveHomeIndex = homeIndexOverride ?? this.homeSemanticIndex;
    if (effectiveHomeIndex) {
      const hasHomePack = serializedPacks.some((p) => p.packId === "home");
      if (!hasHomePack) {
        serializedPacks.push({
          packId: "home",
          domain: "home",
          version: "1.0.0",
        });
      }
      const syntheticHomeEntry: InternalPackEntry = {
        source: "core",
        pack: {
          packId: "home",
          version: "1.0.0",
          domain: "home",
          entities: () => [],
        },
        revision: 1,
      };
      for (const entity of projectHomeSemanticIndexEntities(effectiveHomeIndex)) {
        appendEntity(syntheticHomeEntry, entity);
      }
    }

    const doc: FastPathNativeIndexDocument = {
      version: 1,
      generatedAtMs: Date.now(),
      packs: serializedPacks,
      entities: indexEntities,
    };
    return JSON.stringify(doc);
  }

  private findTargetRecord(entityId: string): ResolvedTargetRecord | undefined {
    for (const entry of this.allPacks()) {
      const entities = entry.pack.entities();
      const hit =
        entities.find((e) => e.entityId === entityId) ??
        entities.find((e) => e.applianceId === entityId);
      if (hit) {
        return { packEntry: entry, entity: hit };
      }
    }
    return undefined;
  }

  private scoreEntities(utterance: string, roomHint?: string): ScoredEntityCandidate[] {
    const rooms = extractUtteranceRooms(utterance, roomHint);
    const stripped = stripUtteranceFiller(utterance);
    const devicePhrase = stripRoomsFromText(stripped, rooms) || stripped || utterance.trim();
    const deviceLower = devicePhrase.toLowerCase();
    const strippedLower = stripped.toLowerCase();
    const queryPhoneme = toFuzzyPhonemeKeys(devicePhrase)[0] ?? "";
    const queryExact = toPinyinKey(devicePhrase);

    const scored: ScoredEntityCandidate[] = [];
    for (const entry of this.allPacks()) {
      const entities = entry.pack.entities();
      for (const entity of entities) {
        const aliases = collectEntityAliases(entity);
        let bestScore = 0;

        for (const alias of aliases) {
          const aliasLower = alias.toLowerCase();
          const aliasNoRoom = stripRoomsFromText(alias, rooms).toLowerCase();
          let score = 0;
          if (aliasLower === strippedLower || aliasLower === deviceLower) {
            score = alias === "灯" ? 72 : 100;
          } else if (aliasNoRoom && aliasNoRoom === deviceLower) {
            score = aliasNoRoom === "灯" ? 72 : 96;
          } else if (
            deviceLower.length >= 2 &&
            (aliasLower.includes(deviceLower) || deviceLower.includes(aliasLower))
          ) {
            score =
              aliasLower === "灯"
                ? 55
                : 82 - Math.min(20, Math.abs(aliasLower.length - deviceLower.length));
          } else if (
            strippedLower.length >= 2 &&
            (aliasLower.includes(strippedLower) || strippedLower.includes(aliasLower))
          ) {
            score =
              aliasLower === "灯"
                ? 55
                : 76 - Math.min(20, Math.abs(aliasLower.length - strippedLower.length));
          }
          if (score > bestScore) bestScore = score;
        }

        if (bestScore < 85 && queryPhoneme.length >= 3) {
          for (const alias of aliases) {
            const pks = toFuzzyPhonemeKeys(alias);
            for (const pk of pks) {
              if (pk === queryPhoneme || (queryExact && pk === queryExact)) {
                bestScore = Math.max(bestScore, alias === "灯" ? 65 : 88);
              } else if (
                pk.length >= 4 &&
                queryPhoneme.length >= 4 &&
                (pk.includes(queryPhoneme) || queryPhoneme.includes(pk))
              ) {
                bestScore = Math.max(bestScore, 68);
              }
            }
          }
        }

        if (bestScore === 0) continue;

        let roomBonus = 0;
        let matchedRoom: string | undefined;
        if (rooms.length > 0) {
          const roomAliases = collectRoomAliases(entity);
          let matched = false;
          for (const r of rooms) {
            const rSyns = getRoomSynonyms(r);
            if (entity.room === r) {
              roomBonus = Math.max(roomBonus, 32);
              matchedRoom = entity.room;
              matched = true;
            } else if (roomAliases.some((ra) => rSyns.includes(ra) || ra === r)) {
              roomBonus = Math.max(roomBonus, 24);
              matchedRoom = entity.room ?? r;
              matched = true;
            }
          }
          if (!matched) roomBonus = -50;
        }

        const total = bestScore + roomBonus;
        if (total >= 40) {
          scored.push({ packEntry: entry, entity, score: total, matchedRoom });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score || a.entity.entityId.localeCompare(b.entity.entityId));
    return scored;
  }

  private matchIntentRule(
    utterance: string,
  ): {
    readonly packEntry: InternalPackEntry;
    readonly rule: FastPathIntentRule;
    readonly entity?: FastPathEntitySpec;
  } | undefined {
    const trimmed = utterance.trim();
    const lower = trimmed.toLowerCase();
    for (const entry of this.allPacks()) {
      const rules = entry.pack.intents ?? [];
      for (const rule of rules) {
        if (rule.negativePhrases?.some((neg) => neg && lower.includes(neg.toLowerCase()))) {
          continue;
        }
        const matched = rule.phrases.some((phrase) => {
          const p = phrase.trim().toLowerCase();
          return p.length > 0 && (lower === p || lower.includes(p));
        });
        if (!matched) continue;
        const entities = entry.pack.entities();
        const targetEntity =
          entities.find((e) =>
            collectEntityAliases(e).some((alias) => lower.includes(alias.toLowerCase())),
          ) ?? (entities.length === 1 ? entities[0] : undefined);
        return { packEntry: entry, rule, entity: targetEntity };
      }
    }
    return undefined;
  }

  private async dispatchExecuteFastPath(
    packEntry: InternalPackEntry,
    entity: FastPathEntitySpec,
    match: {
      readonly intentId: string;
      readonly controlId?: string;
      readonly value?: boolean | number | string | null;
      readonly utterance: string;
      readonly generation: number;
      readonly signal: AbortSignal;
    },
    startedAt: number,
  ): Promise<IntentRouterDecision> {
    const executor = packEntry.pack.executeFastPath;
    if (!executor) {
      const cand = toEnrichSummary(packEntry, entity, 100);
      return {
        mode: "enrich",
        contextBlocks: formatEnrichContextBlocks([cand], "no_fastpath_executor"),
        candidates: [cand],
        stage: "intent_router.enrich",
        code: "ERR_FASTPATH_NO_EXECUTOR",
        reason: `Pack "${packEntry.pack.packId}" has no executeFastPath handler`,
        latencyMs: performance.now() - startedAt,
      };
    }

    try {
      const result: FastPathExecutionResult = await executor({
        intentId: match.intentId,
        entityId: entity.entityId,
        ...(match.controlId ? { controlId: match.controlId } : {}),
        ...(match.value !== undefined ? { value: match.value } : {}),
        utterance: match.utterance,
        generation: match.generation,
        signal: match.signal,
      });

      const latencyMs = performance.now() - startedAt;

      // Post-Write No-Retry invariant: once a device write was attempted, NEVER Fail-Open to pass.
      if (result.attemptedWrite) {
        const receiptFailure =
          !result.handled && result.receipt
            ? extractFailureInfo(
                result.receipt,
                result.stage ?? "intent_router.post_write",
                result.code ?? "ERR_FASTPATH_WRITE_FAILED",
              )
            : undefined;
        return {
          mode: "handled",
          packId: packEntry.pack.packId,
          ...(packEntry.pluginId ? { pluginId: packEntry.pluginId } : {}),
          domain: packEntry.pack.domain,
          intentId: match.intentId,
          entityId: entity.entityId,
          ...(entity.applianceId ? { applianceId: entity.applianceId } : {}),
          ...(match.controlId ? { controlId: match.controlId } : {}),
          ...(match.value !== undefined ? { value: match.value } : {}),
          attemptedWrite: true,
          handled: result.handled,
          ...(result.spokenReply !== undefined ? { spokenReply: result.spokenReply } : {}),
          ...(result.receipt !== undefined ? { receipt: result.receipt } : {}),
          stage: result.stage ?? receiptFailure?.stage ?? "intent_router.execute",
          ...(result.code ?? receiptFailure?.code
            ? { code: result.code ?? receiptFailure?.code }
            : {}),
          ...(result.reason ?? receiptFailure?.reason
            ? { reason: result.reason ?? receiptFailure?.reason }
            : {}),
          latencyMs,
        };
      }

      if (result.handled) {
        return {
          mode: "handled",
          packId: packEntry.pack.packId,
          ...(packEntry.pluginId ? { pluginId: packEntry.pluginId } : {}),
          domain: packEntry.pack.domain,
          intentId: match.intentId,
          entityId: entity.entityId,
          ...(entity.applianceId ? { applianceId: entity.applianceId } : {}),
          ...(match.controlId ? { controlId: match.controlId } : {}),
          ...(match.value !== undefined ? { value: match.value } : {}),
          attemptedWrite: false,
          handled: true,
          ...(result.spokenReply !== undefined ? { spokenReply: result.spokenReply } : {}),
          ...(result.receipt !== undefined ? { receipt: result.receipt } : {}),
          ...(result.stage ? { stage: result.stage } : {}),
          ...(result.code ? { code: result.code } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
          latencyMs,
        };
      }

      // Pre-write decline (attemptedWrite === false, handled === false) -> Fail-Open to pass.
      return {
        mode: "pass",
        stage: result.stage ?? "intent_router.pre_write_declined",
        code: result.code ?? "ERR_FASTPATH_NOT_HANDLED",
        reason: result.reason ?? "Fast-Path declined execution prior to write",
        latencyMs,
      };
    } catch (error) {
      const latencyMs = performance.now() - startedAt;
      const failure = extractFailureInfo(
        error,
        "intent_router.execute_fastpath",
        "ERR_FASTPATH_EXECUTION_FAILED",
      );
      if (
        error &&
        typeof error === "object" &&
        (error as { attemptedWrite?: unknown }).attemptedWrite === true
      ) {
        const rec = error as { receipt?: unknown; spokenReply?: string };
        return {
          mode: "handled",
          packId: packEntry.pack.packId,
          ...(packEntry.pluginId ? { pluginId: packEntry.pluginId } : {}),
          domain: packEntry.pack.domain,
          intentId: match.intentId,
          entityId: entity.entityId,
          ...(entity.applianceId ? { applianceId: entity.applianceId } : {}),
          ...(match.controlId ? { controlId: match.controlId } : {}),
          ...(match.value !== undefined ? { value: match.value } : {}),
          attemptedWrite: true,
          handled: false,
          ...(rec.spokenReply !== undefined ? { spokenReply: rec.spokenReply } : {}),
          ...(rec.receipt !== undefined ? { receipt: rec.receipt } : {}),
          stage: failure.stage,
          code: failure.code,
          reason: failure.reason,
          latencyMs,
        };
      }
      return {
        mode: "pass",
        stage: failure.stage,
        code: failure.code,
        reason: failure.reason,
        latencyMs,
      };
    }
  }

  async routeTurn(input: IntentRouterRouteInput): Promise<IntentRouterDecision> {
    const startedAt = performance.now();
    const budgetMs = input.budgetMs ?? this.defaultBudgetMs;
    const topK = Math.max(1, input.topK ?? 5);
    const generation = input.generation ?? 0;

    type PreWriteOutcome =
      | {
          readonly kind: "execute";
          readonly packEntry: InternalPackEntry;
          readonly entity: FastPathEntitySpec;
          readonly intentId: string;
          readonly controlId?: string;
          readonly value?: boolean | number | string | null;
        }
      | { readonly kind: "decision"; readonly decision: IntentRouterDecision };

    let outcome: PreWriteOutcome;
    try {
      outcome = await runWithPreWriteBudget<PreWriteOutcome>(
        async (budgetSignal) => {
          if (input.preCheck) {
            await input.preCheck(budgetSignal);
          }

          const ruleMatch = this.matchIntentRule(input.utterance);
          const negGuard = checkNegativeGuard(input.utterance, Boolean(ruleMatch));
          if (negGuard?.kind === "hard_pass") {
            return {
              kind: "decision",
              decision: {
                mode: "pass",
                stage: "intent_router.negative_guard",
                code: "ERR_FASTPATH_NEGATIVE_GUARD",
                reason: negGuard.reason,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const scored = this.scoreEntities(input.utterance, input.roomHint);
          const topCandidates = scored.slice(0, topK);

          if (negGuard?.kind === "enrich_only") {
            if (topCandidates.length === 0) {
              return {
                kind: "decision",
                decision: {
                  mode: "pass",
                  stage: "intent_router.negative_guard",
                  code: "ERR_FASTPATH_NEGATIVE_GUARD",
                  reason: negGuard.reason,
                  latencyMs: performance.now() - startedAt,
                },
              };
            }
            const summaries = topCandidates.map((c) => toEnrichSummary(c.packEntry, c.entity, c.score));
            return {
              kind: "decision",
              decision: {
                mode: "enrich",
                contextBlocks: formatEnrichContextBlocks(summaries, negGuard.reason),
                candidates: summaries,
                stage: "intent_router.negative_guard",
                code: "ERR_FASTPATH_NEGATIVE_GUARD",
                reason: negGuard.reason,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          if (ruleMatch?.entity) {
            const { packEntry, rule, entity } = ruleMatch;
            if (entity.riskTier !== "safe_fast") {
              const summary = toEnrichSummary(packEntry, entity, 100);
              return {
                kind: "decision",
                decision: {
                  mode: "enrich",
                  contextBlocks: formatEnrichContextBlocks([summary], `risk_${entity.riskTier}`),
                  candidates: [summary],
                  stage: "intent_router.risk_guard",
                  code:
                    entity.riskTier === "forbidden"
                      ? "ERR_FASTPATH_FORBIDDEN"
                      : "ERR_FASTPATH_GUARD_CLOUD",
                  reason: `Target "${entity.name}" is marked "${entity.riskTier}"`,
                  latencyMs: performance.now() - startedAt,
                },
              };
            }

            const control = selectControlForEntity(
              entity,
              input.utterance,
              rule.controlId,
              rule.actionKind,
            );
            const validation = validateControlTarget(
              control,
              input.utterance,
              rule.targetValue,
            );
            if (!validation.ok) {
              const summary = toEnrichSummary(packEntry, entity, 100, control);
              return {
                kind: "decision",
                decision: {
                  mode: "enrich",
                  contextBlocks: formatEnrichContextBlocks([summary], validation.code),
                  candidates: [summary],
                  stage: "intent_router.validation",
                  code: validation.code,
                  reason: validation.reason,
                  latencyMs: performance.now() - startedAt,
                },
              };
            }

            return {
              kind: "execute",
              packEntry,
              entity,
              intentId: rule.intentId,
              controlId: control?.id ?? rule.controlId,
              value: validation.value,
            };
          }

          if (topCandidates.length === 0) {
            return {
              kind: "decision",
              decision: {
                mode: "pass",
                stage: "intent_router.match",
                code: "ERR_FASTPATH_NO_MATCH",
                reason: "No matching Fast-Path entity or intent rule found",
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const top = topCandidates[0]!;
          const second = topCandidates[1];
          if (
            second &&
            top.score - second.score <= 3 &&
            top.entity.entityId !== second.entity.entityId
          ) {
            const tied = topCandidates.filter((c) => top.score - c.score <= 3);
            const summaries = tied.map((c) => toEnrichSummary(c.packEntry, c.entity, c.score));
            return {
              kind: "decision",
              decision: {
                mode: "enrich",
                contextBlocks: formatEnrichContextBlocks(summaries, "ambiguous_target"),
                candidates: summaries,
                stage: "intent_router.disambiguation",
                code: "ERR_FASTPATH_AMBIGUOUS",
                reason: `Ambiguous target across ${summaries.length} candidates`,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const control = selectControlForEntity(top.entity, input.utterance);
          if (top.entity.riskTier !== "safe_fast") {
            const summaries = topCandidates.map((c) =>
              toEnrichSummary(c.packEntry, c.entity, c.score, c === top ? control : undefined),
            );
            return {
              kind: "decision",
              decision: {
                mode: "enrich",
                contextBlocks: formatEnrichContextBlocks(summaries, `risk_${top.entity.riskTier}`),
                candidates: summaries,
                stage: "intent_router.risk_guard",
                code:
                  top.entity.riskTier === "forbidden"
                    ? "ERR_FASTPATH_FORBIDDEN"
                    : "ERR_FASTPATH_GUARD_CLOUD",
                reason: `Target "${top.entity.name}" is marked "${top.entity.riskTier}"`,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const validation = validateControlTarget(control, input.utterance);
          if (!validation.ok) {
            const summaries = topCandidates.map((c) =>
              toEnrichSummary(c.packEntry, c.entity, c.score, c === top ? control : undefined),
            );
            return {
              kind: "decision",
              decision: {
                mode: "enrich",
                contextBlocks: formatEnrichContextBlocks(summaries, validation.code),
                candidates: summaries,
                stage: "intent_router.validation",
                code: validation.code,
                reason: validation.reason,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          return {
            kind: "execute",
            packEntry: top.packEntry,
            entity: top.entity,
            intentId: control?.id ?? top.packEntry.pack.domain,
            controlId: control?.id,
            value: validation.value,
          };
        },
        budgetMs,
        input.signal,
      );
    } catch (error) {
      const failure = extractFailureInfo(
        error,
        "intent_router.pre_write",
        "ERR_FASTPATH_PREWRITE_FAILED",
      );
      return {
        mode: "pass",
        stage: failure.stage,
        code: failure.code,
        reason: failure.reason,
        latencyMs: performance.now() - startedAt,
      };
    }

    if (outcome.kind === "decision") {
      return outcome.decision;
    }

    if (performance.now() - startedAt > budgetMs) {
      return {
        mode: "pass",
        stage: "intent_router.timeout",
        code: "ERR_FASTPATH_TIMEOUT",
        reason: `Pre-write routing exceeded ${budgetMs}ms budget`,
        latencyMs: performance.now() - startedAt,
      };
    }

    const controller = new AbortController();
    const abortSignal = input.signal ?? controller.signal;
    return this.dispatchExecuteFastPath(
      outcome.packEntry,
      outcome.entity,
      {
        intentId: outcome.intentId,
        controlId: outcome.controlId,
        value: outcome.value,
        utterance: input.utterance,
        generation,
        signal: abortSignal,
      },
      startedAt,
    );
  }

  async executeNativeMatch(match: NativeFastPathMatch): Promise<IntentRouterDecision> {
    const startedAt = performance.now();
    const budgetMs = match.budgetMs ?? this.defaultBudgetMs;

    type NativePreWrite =
      | {
          readonly kind: "execute";
          readonly packEntry: InternalPackEntry;
          readonly entity: FastPathEntitySpec;
          readonly intentId: string;
          readonly controlId?: string;
          readonly value: boolean | number | string | null;
        }
      | { readonly kind: "decision"; readonly decision: IntentRouterDecision };

    let preWrite: NativePreWrite;
    try {
      preWrite = await runWithPreWriteBudget<NativePreWrite>(
        async (budgetSignal) => {
          if (match.preCheck) {
            await match.preCheck(budgetSignal);
          }

          if (!match.entityId || !match.entityId.trim()) {
            return {
              kind: "decision",
              decision: {
                mode: "pass",
                stage: "intent_router.payload",
                code: "ERR_FASTPATH_INVALID_PAYLOAD",
                reason: "Native FastPathHit is missing entityId",
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          let parsedValue = match.value;
          if (parsedValue === undefined && match.valueJson !== undefined && match.valueJson.trim()) {
            try {
              parsedValue = JSON.parse(match.valueJson) as boolean | number | string | null;
            } catch (error) {
              return {
                kind: "decision",
                decision: {
                  mode: "pass",
                  stage: "intent_router.payload",
                  code: "ERR_FASTPATH_INVALID_PAYLOAD",
                  reason: `Malformed native valueJson: ${error instanceof Error ? error.message : String(error)}`,
                  latencyMs: performance.now() - startedAt,
                },
              };
            }
          }

          const negGuard = checkNegativeGuard(match.utterance, false);
          if (negGuard) {
            const target = this.findTargetRecord(match.entityId);
            if (negGuard.kind === "enrich_only" && target) {
              const summary = toEnrichSummary(target.packEntry, target.entity, match.confidence ?? 0.8);
              return {
                kind: "decision",
                decision: {
                  mode: "enrich",
                  contextBlocks: formatEnrichContextBlocks([summary], negGuard.reason),
                  candidates: [summary],
                  stage: "intent_router.negative_guard",
                  code: "ERR_FASTPATH_NEGATIVE_GUARD",
                  reason: negGuard.reason,
                  latencyMs: performance.now() - startedAt,
                },
              };
            }
            return {
              kind: "decision",
              decision: {
                mode: "pass",
                stage: "intent_router.negative_guard",
                code: "ERR_FASTPATH_NEGATIVE_GUARD",
                reason: negGuard.reason,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const target = this.findTargetRecord(match.entityId);
          if (!target) {
            return {
              kind: "decision",
              decision: {
                mode: "pass",
                stage: "intent_router.lookup",
                code: "ERR_FASTPATH_ENTITY_NOT_FOUND",
                reason: `No registered FastPathDomainPack owns entity "${match.entityId}"`,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const { packEntry, entity } = target;
          const control = selectControlForEntity(
            entity,
            match.utterance,
            match.controlId,
            match.actionKind,
          );

          if (entity.riskTier !== "safe_fast") {
            const summary = toEnrichSummary(packEntry, entity, match.confidence ?? 0.9, control);
            return {
              kind: "decision",
              decision: {
                mode: "enrich",
                contextBlocks: formatEnrichContextBlocks([summary], `risk_${entity.riskTier}`),
                candidates: [summary],
                stage: "intent_router.risk_guard",
                code:
                  entity.riskTier === "forbidden"
                    ? "ERR_FASTPATH_FORBIDDEN"
                    : "ERR_FASTPATH_GUARD_CLOUD",
                reason: `Entity "${entity.name}" (${entity.entityId}) has riskTier="${entity.riskTier}"`,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          const isRelativeStep =
            (match.actionKind === "step_up" || match.actionKind === "step_down") &&
            (parsedValue === undefined || parsedValue === null) &&
            control !== undefined &&
            (control.kind === "range" ||
              (control.kind === "choice" && (control.options?.length ?? 0) >= 2));

          const validation = isRelativeStep
            ? ({ ok: true, value: null } as const)
            : validateControlTarget(control, match.utterance, parsedValue);
          if (!validation.ok) {
            const summary = toEnrichSummary(packEntry, entity, match.confidence ?? 0.8, control);
            return {
              kind: "decision",
              decision: {
                mode: "enrich",
                contextBlocks: formatEnrichContextBlocks([summary], validation.code),
                candidates: [summary],
                stage: "intent_router.validation",
                code: validation.code,
                reason: validation.reason,
                latencyMs: performance.now() - startedAt,
              },
            };
          }

          return {
            kind: "execute",
            packEntry,
            entity,
            intentId: match.intentId ?? match.actionKind ?? control?.id ?? packEntry.pack.domain,
            controlId: control?.id ?? match.controlId,
            value: validation.value,
          };
        },
        budgetMs,
        match.signal,
      );
    } catch (error) {
      const failure = extractFailureInfo(
        error,
        "intent_router.pre_write",
        "ERR_FASTPATH_PREWRITE_FAILED",
      );
      return {
        mode: "pass",
        stage: failure.stage,
        code: failure.code,
        reason: failure.reason,
        latencyMs: performance.now() - startedAt,
      };
    }

    if (preWrite.kind === "decision") {
      return preWrite.decision;
    }

    if (performance.now() - startedAt > budgetMs) {
      return {
        mode: "pass",
        stage: "intent_router.timeout",
        code: "ERR_FASTPATH_TIMEOUT",
        reason: `Pre-write native match exceeded ${budgetMs}ms budget`,
        latencyMs: performance.now() - startedAt,
      };
    }

    const fallbackController = new AbortController();
    return this.dispatchExecuteFastPath(
      preWrite.packEntry,
      preWrite.entity,
      {
        intentId: preWrite.intentId,
        controlId: preWrite.controlId,
        value: preWrite.value,
        utterance: match.utterance,
        generation: match.generation,
        signal: match.signal ?? fallbackController.signal,
      },
      startedAt,
    );
  }

  buildNativeEnrichBlocks(
    topK: string | readonly NativeEnrichCandidateInput[],
    options?: { readonly reason?: string; readonly maxItems?: number },
  ): PluginTurnContextBlock[] {
    let rawItems: readonly NativeEnrichCandidateInput[];
    if (typeof topK === "string") {
      if (!topK.trim()) return [];
      try {
        const parsed: unknown = JSON.parse(topK);
        if (!Array.isArray(parsed)) return [];
        rawItems = parsed.filter(
          (item): item is NativeEnrichCandidateInput =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as { entityId?: unknown }).entityId === "string",
        );
      } catch {
        return [];
      }
    } else if (Array.isArray(topK)) {
      rawItems = topK;
    } else {
      return [];
    }

    const limit = Math.max(1, options?.maxItems ?? 5);
    const summaries: EnrichCandidateSummary[] = [];

    for (const item of rawItems.slice(0, limit)) {
      try {
        const target = this.findTargetRecord(item.entityId);
        if (target) {
          const control = item.controlId
            ? target.entity.controls?.find((c) => c.id === item.controlId)
            : undefined;
          summaries.push(
            toEnrichSummary(target.packEntry, target.entity, item.score ?? 0.5, control),
          );
          continue;
        }
        summaries.push({
          packId: item.packId ?? "fastpath",
          ...(item.pluginId ? { pluginId: item.pluginId } : {}),
          entityId: item.entityId,
          applianceId: item.applianceId ?? item.entityId,
          name: item.name ?? item.entityId,
          room: item.room ?? "未分区",
          ...(item.controlId ? { controlId: item.controlId } : {}),
          riskTier: item.riskTier ?? "guard_cloud",
          score: item.score ?? 0.5,
        });
      } catch {
        // Isolate malformed items; Fail-Open.
      }
    }

    return formatEnrichContextBlocks(summaries, options?.reason ?? "native_fastpath_enrich");
  }
}

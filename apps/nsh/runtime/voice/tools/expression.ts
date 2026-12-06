import {
  AUTONOMOUS_VOICE_EXPRESSIONS,
  FACE_EXPRESSION_IDS,
  isAutonomousVoiceExpression,
  isFaceExpression,
  type CanonicalFaceExpression,
} from "@super-looi/runtime/face";

export type VoiceExpressionIntent = "explicit" | "autonomous";

export interface VoiceExpressionRequest {
  readonly expression: CanonicalFaceExpression;
  readonly intent: VoiceExpressionIntent;
  readonly durationMs: number;
}

export interface VoiceExpressionResult {
  readonly applied: boolean;
  readonly expression: CanonicalFaceExpression;
  readonly intent: VoiceExpressionIntent;
  readonly durationMs: number;
  readonly reason?: string;
}

export type VoiceExpressionHandler = (
  request: VoiceExpressionRequest,
) => VoiceExpressionResult | Promise<VoiceExpressionResult>;

export interface VoiceExpressionResolver {
  /** Optional fast structured classifier (e.g. JEV DecisionModels `choice`). */
  resolveWithDecision?: (input: {
    readonly mood: string;
    readonly criteria: Record<string, string>;
    readonly signal?: AbortSignal;
  }) => Promise<string | undefined>;
  /** Mandatory small/main LLM fallback for natural-language expression resolution. */
  resolveWithSmallLlm?: (input: {
    readonly systemPrompt: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }) => Promise<string>;
}

export interface VoiceExpressionToolHost {
  readonly apply: VoiceExpressionHandler;
  readonly resolver?: VoiceExpressionResolver;
}

const EXPLICIT_DEFAULT_MS = 4_000;
const EXPLICIT_MIN_MS = 1_000;
const EXPLICIT_MAX_MS = 15_000;
const AUTONOMOUS_DEFAULT_MS = 2_500;
const AUTONOMOUS_MIN_MS = 1_000;
const AUTONOMOUS_MAX_MS = 6_000;
const MAX_MOOD_CHARS = 120;

const NULLISH_PLACEHOLDER_RE = /^(?:none|null|undefined)$/i;

/** Compact semantic catalog for all 72 canonical Super-LOOI expressions used by internal JEV/LLM resolution. */
export const FACE_EXPRESSION_DESCRIPTIONS: Record<CanonicalFaceExpression, string> = {
  neutral: "平静默认",
  listening: "专注倾听",
  thinking: "思考中",
  speaking: "说话中",
  curious: "好奇歪头",
  sleeping: "闭眼睡觉",
  alarmed: "警觉受惊",
  wake_spark: "唤醒亮眼",
  aha_eureka: "恍然大悟灵光一闪",
  confused: "困惑不解",
  interrupted: "被打断微愣",
  wave_bye: "挥手道别晚安",
  happy_squint: "开心眯眼笑",
  laughing: "开怀大笑",
  wink: "眨眼俏皮",
  love_eyes: "爱心眼喜欢崇拜",
  shy_blush: "害羞脸红",
  starry_eyed: "星星眼期待惊喜",
  smug_proud: "得意骄傲小傲娇",
  kitty_playful: "猫猫卖萌调皮",
  touched_warm: "感动温暖",
  kissy: "飞吻亲亲",
  excited_bounce: "兴奋雀跃",
  zen_content: "满足惬意佛系",
  pouty: "委屈嘟嘴",
  sad_droop: "难过低落",
  teary_cry: "眼泪汪汪委屈哭",
  grumpy_puff: "鼓腮气呼呼",
  angry_glare: "生气瞪眼",
  speechless: "无语石化",
  side_eye: "斜眼吐槽",
  shocked: "震惊大吃一惊",
  dizzy_spiral: "晕头转向眩晕",
  nervous_sweat: "紧张流汗尴尬",
  mischievous: "坏笑搞怪鬼脸",
  relieved_sigh: "松一口气安心",
  sleepy_drowsy: "犯困迷糊",
  yawning: "打哈欠",
  deep_snore: "呼呼大睡",
  coffee_sip: "悠闲喝咖啡",
  munching: "开心吃东西",
  sipping_straw: "喝奶茶饮料",
  music_vibe: "听歌摇摆律动",
  focus_glasses: "戴眼镜认真工作",
  reading_scan: "仔细阅读浏览",
  pomodoro_timer: "番茄钟专注计时",
  celebrate_party: "撒花庆祝派对",
  bored_sigh: "无聊发呆叹气",
  coding_terminal: "写代码敲终端",
  searching_radar: "雷达搜索查找",
  approval_ask: "请求确认授权",
  task_verified: "任务完成打勾",
  task_warning: "任务警告提醒",
  memory_recall: "回忆检索记忆",
  memory_saved: "记下来了",
  sync_pulse: "同步传输中",
  privacy_shield: "隐私保护盾",
  rate_limited: "限流等待",
  offline_lost: "离线断网",
  night_watch: "夜间值守",
  dock_snap: "吸附底座",
  undock_float: "离开底座",
  drive_forward: "向前行驶",
  turn_peek: "转头张望",
  head_up_sky: "抬头看天",
  head_down_floor: "低头看地",
  charging_pulse: "充电中",
  low_battery: "低电量",
  fill_light_glow: "补光灯点亮",
  home_command: "控制智能家居",
  weather_sunny: "晴天阳光",
  weather_rain_chill: "雨天微凉",
};

function isNullishPlaceholder(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" || NULLISH_PLACEHOLDER_RE.test(trimmed);
  }
  return false;
}

function parseExplicitFlag(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "explicit") return true;
    if (normalized === "false" || normalized === "autonomous" || isNullishPlaceholder(raw)) return false;
  }
  return false;
}

function parseDurationMs(raw: unknown, intent: VoiceExpressionIntent): number {
  const fallback = intent === "explicit" ? EXPLICIT_DEFAULT_MS : AUTONOMOUS_DEFAULT_MS;
  const min = intent === "explicit" ? EXPLICIT_MIN_MS : AUTONOMOUS_MIN_MS;
  const max = intent === "explicit" ? EXPLICIT_MAX_MS : AUTONOMOUS_MAX_MS;
  if (isNullishPlaceholder(raw)) return fallback;
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isFinite(num)) {
    throw Object.assign(new Error("duration_ms must be a positive integer"), {
      code: "INVALID_ARGUMENT",
      stage: "tool.set_looi_expression.arguments",
    });
  }
  return Math.max(min, Math.min(max, Math.round(num)));
}

function buildCriteriaMap(candidates: readonly CanonicalFaceExpression[]): Record<string, string> {
  const criteria: Record<string, string> = {};
  for (const id of candidates) {
    criteria[id] = FACE_EXPRESSION_DESCRIPTIONS[id];
  }
  return criteria;
}

const EXPLICIT_ALLOWED_SET = new Set<string>(FACE_EXPRESSION_IDS);
const AUTONOMOUS_ALLOWED_SET = new Set<string>(AUTONOMOUS_VOICE_EXPRESSIONS);
const EXPLICIT_CRITERIA = buildCriteriaMap(FACE_EXPRESSION_IDS);
const AUTONOMOUS_CRITERIA = buildCriteriaMap(AUTONOMOUS_VOICE_EXPRESSIONS);
const EXPLICIT_CATALOG_TEXT = FACE_EXPRESSION_IDS.map(
  (id) => `${id}: ${FACE_EXPRESSION_DESCRIPTIONS[id]}`,
).join("\n");
const AUTONOMOUS_CATALOG_TEXT = AUTONOMOUS_VOICE_EXPRESSIONS.map(
  (id) => `${id}: ${FACE_EXPRESSION_DESCRIPTIONS[id]}`,
).join("\n");

const SET_LOOI_EXPRESSION_SCHEMA = {
  type: "function" as const,
  name: "set_looi_expression",
  description:
    "用简短自然语言让 LOOI 屏幕展示情绪或神态（如“恍然大悟”“得意地眨眨眼”“犯困打哈欠”）。普通对话省略 explicit；仅用户明确点名要看某个表情或表演时传 explicit=true。不要把表情描述念出声。",
  parameters: {
    type: "object" as const,
    properties: {
      mood: {
        type: "string",
        description: "简短情绪/神态自然语言描述（<=120字）。",
      },
      explicit: {
        type: "boolean",
        description: "仅用户明确要求做某个表情/表演时传 true；日常对话自主表达省略或传 false。",
      },
      duration_ms: {
        type: "integer",
        minimum: 1000,
        maximum: 15000,
        description: "可选持续时长（毫秒）：自主表达 1000–6000，明确表演 1000–15000；未指定时省略。",
      },
    },
    required: ["mood"],
    additionalProperties: false as const,
  },
};

function extractCanonicalIdFromText(
  raw: string,
  allowed: ReadonlySet<string>,
): CanonicalFaceExpression | undefined {
  const trimmed = raw.trim();
  if (allowed.has(trimmed)) return trimmed as CanonicalFaceExpression;
  const tokens = trimmed.match(/[a-z][a-z0-9_]{1,40}/g) ?? [];
  for (const token of tokens) {
    if (allowed.has(token)) return token as CanonicalFaceExpression;
  }
  return undefined;
}

/**
 * Resolves a natural-language mood/expression description into one canonical Super-LOOI
 * expression ID, preferring JEV decision classification when available and falling back
 * to the mandatory small/main LLM layer.
 */
export async function resolveVoiceExpressionMood(input: {
  readonly mood: string;
  readonly intent: VoiceExpressionIntent;
  readonly resolver?: VoiceExpressionResolver;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly expression?: CanonicalFaceExpression;
  readonly rejectedReason?: string;
}> {
  const mood = input.mood.replace(/\s+/g, " ").trim();
  const isExplicit = input.intent === "explicit";
  const allowedSet = isExplicit ? EXPLICIT_ALLOWED_SET : AUTONOMOUS_ALLOWED_SET;

  // Fast path: caller passed an exact canonical expression ID directly.
  if (isFaceExpression(mood) && EXPLICIT_ALLOWED_SET.has(mood)) {
    const canonical = mood as CanonicalFaceExpression;
    if (!isExplicit && !isAutonomousVoiceExpression(canonical)) {
      return { rejectedReason: "expression_requires_explicit_intent" };
    }
    return { expression: canonical };
  }

  const criteria = isExplicit ? EXPLICIT_CRITERIA : AUTONOMOUS_CRITERIA;

  // 1. Try fast JEV / decision classifier if configured.
  if (input.resolver?.resolveWithDecision) {
    const choice = await input.resolver.resolveWithDecision({
      mood,
      criteria,
      signal: input.signal,
    });
    if (choice) {
      const matched = extractCanonicalIdFromText(choice, allowedSet);
      if (matched) return { expression: matched };
    }
  }

  // 2. Resolve via mandatory small/main LLM tier.
  if (input.resolver?.resolveWithSmallLlm) {
    const catalogLines = isExplicit ? EXPLICIT_CATALOG_TEXT : AUTONOMOUS_CATALOG_TEXT;
    const raw = await input.resolver.resolveWithSmallLlm({
      systemPrompt:
        "你是桌面机器人表情选择器。根据自然语言描述，从候选列表中选出最贴切的一个表情 ID。只输出该表情 ID 原文，不要输出任何解释或标点。",
      prompt: `描述：${mood}\n\n候选表情列表：\n${catalogLines}`,
      maxTokens: 24,
      signal: input.signal,
    });
    const matched = extractCanonicalIdFromText(raw, allowedSet);
    if (matched) return { expression: matched };
    throw Object.assign(new Error(`Unable to map expression description "${mood}" to a valid expression ID`), {
      stage: "tool.set_looi_expression.resolve",
      code: "ERR_EXPRESSION_UNMAPPED",
    });
  }

  throw Object.assign(
    new Error("Expression resolver (JEV decision model or LLM) is not configured"),
    {
      stage: "tool.set_looi_expression.resolve",
      code: "ERR_EXPRESSION_RESOLVER_UNAVAILABLE",
    },
  );
}

/**
 * Natural-language voice expression tool: keeps the realtime voice tool schema tiny
 * (no 72-item enum bloat) and resolves descriptions internally via JEV or small/main LLM.
 */
export function createSetLooiExpression(host: VoiceExpressionToolHost) {
  return {
    schema: SET_LOOI_EXPRESSION_SCHEMA,
    async execute(
      args: Record<string, unknown>,
      _callId = "",
      signal?: AbortSignal,
    ): Promise<VoiceExpressionResult> {
      const mood = typeof args.mood === "string" ? args.mood.replace(/\s+/g, " ").trim() : "";
      if (!mood || mood.length > MAX_MOOD_CHARS || NULLISH_PLACEHOLDER_RE.test(mood)) {
        throw Object.assign(new Error(`mood 不能为空且不超过 ${MAX_MOOD_CHARS} 字`), {
          code: "INVALID_ARGUMENT",
          stage: "tool.set_looi_expression.arguments",
        });
      }
      const intent: VoiceExpressionIntent = parseExplicitFlag(args.explicit)
        ? "explicit"
        : "autonomous";
      const durationMs = parseDurationMs(args.duration_ms, intent);

      const resolved = await resolveVoiceExpressionMood({
        mood,
        intent,
        resolver: host.resolver,
        signal,
      });
      if (!resolved.expression) {
        return {
          applied: false,
          expression: (isFaceExpression(mood) ? mood : "neutral") as CanonicalFaceExpression,
          intent,
          durationMs,
          reason: resolved.rejectedReason ?? "expression_rejected",
        };
      }
      return await host.apply({
        expression: resolved.expression,
        intent,
        durationMs,
      });
    },
  };
}

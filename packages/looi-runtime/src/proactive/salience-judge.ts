import { toOralPlainText } from "./hard-gate.js";
import type {
  ProactiveAction,
  ProactiveDecisionResult,
  ProactiveEvent,
  ProactiveFailure,
  ProactiveHostState,
  ProactiveJudgePort,
} from "./types.js";

const MAX_RECENT_HISTORY_ITEMS = 6;
const RECENT_HISTORY_WINDOW_MS = 10 * 60_000;
const DECISION_CONFIDENCE_THRESHOLD = 0.65;
const MAX_ORAL_SUMMARY_CHARS = 72;

export interface SalienceJudgeOutput {
  readonly action: Exclude<ProactiveAction, "os_notification">;
  readonly spokenText?: string;
  readonly followUpExpected: boolean;
  readonly expressionHint?: string;
  readonly reason: string;
  readonly usedFallback?: boolean;
  readonly judgeError?: ProactiveFailure;
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1]?.trim() ?? trimmed;
}

function extractFailure(stage: string, error: unknown): ProactiveFailure {
  if (error && typeof error === "object") {
    const obj = error as {
      stage?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      reason?: unknown;
      message?: unknown;
    };
    const resolvedStage = typeof obj.stage === "string" && obj.stage ? obj.stage : stage;
    const resolvedCode =
      typeof obj.code === "string" || typeof obj.code === "number"
        ? obj.code
        : typeof obj.status === "number"
          ? obj.status
          : typeof obj.statusCode === "number"
            ? obj.statusCode
            : undefined;
    const resolvedReason =
      typeof obj.reason === "string" && obj.reason
        ? obj.reason
        : typeof obj.message === "string" && obj.message
          ? obj.message
          : String(error);
    return {
      stage: resolvedStage,
      ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
      reason: resolvedReason,
    };
  }
  return { stage, code: "ERR_PROACTIVE_JUDGE", reason: String(error) };
}

function formatRecentAnnouncements(
  recent: readonly ProactiveDecisionResult[],
  nowMs: number,
): string[] {
  return recent
    .filter((item) => {
      if (!item.spoken || !item.spokenText) return false;
      const ts = Date.parse(item.decidedAt);
      return Number.isFinite(ts) && nowMs - ts <= RECENT_HISTORY_WINDOW_MS;
    })
    .slice(0, MAX_RECENT_HISTORY_ITEMS)
    .map((item) => `[${item.source}] ${item.spokenText}`);
}

function buildLlmSystemPrompt(event: ProactiveEvent, host: ProactiveHostState): string {
  const langRule =
    host.language === "en-US"
      ? "Write spokenText in natural concise English (<= 24 words, no Markdown, URLs, or code symbols)."
      : "spokenText 必须是一句适合直接朗读的自然简体中文口语（不超过 55 字，禁止 Markdown、URL、字段名或代码符号）。";

  const lines = [
    "你是桌面具身机器人 LOOI 的全局主动播报注意力裁判。",
    "目标：精准权衡打断收益（VoI）与打扰成本（CoI），只播报真正有信息增量或需要用户采取行动的事件，过滤寒暄、无变化巡检、重复通知和低价值噪音。",
    "如果消息本身是发信人明确要求 LOOI 开口朗读或说话，直接返回 speak_now 并保留台词原意。",
    "",
    "仅输出一行合法 JSON，严格遵守字段：",
    '{"action":"speak_now"|"speak_coalesced"|"visual_only"|"silent_record","spokenText":string,"followUpExpected":boolean,"expression":string,"reason":string}',
    "",
    "各档含义：",
    "- speak_now：紧急事项、重要 @ 提问、审批阻塞、关键任务完成或失败、明确要求朗读；立刻开口播报。",
    "- speak_coalesced：值得口头告知但不十万火急的外部推送（如一般私聊、PR 进展），允许与 2.5 秒内同类事件合并播报。",
    "- visual_only：有轻微参考价值但无需打断用户（静默状态提示、低优进度），仅屏幕轻提示+表情。",
    "- silent_record：寒暄、群闲聊、重复内容（最近已播过同类信息）、状态无变化巡检；仅写入对话记忆备查。",
    "",
    "约束：",
    `- ${langRule}`,
    "- 当 action 为 visual_only 或 silent_record 时，spokenText 设为 \"\"。",
    "- followUpExpected：仅在播报后用户大概率需要立刻口头回应（如确认审批、回复重要消息、处理阻塞）时设为 true。",
    "- expression 可选 task_verified / task_warning / curious / neutral。",
    "- reason 用简短中文说明判定依据（不超过 50 字）。",
  ];

  if (event.customJudgePrompt?.trim()) {
    lines.push("", "来源专属规则（高优先级）：", event.customJudgePrompt.trim());
  }
  if (host.userPreferenceContext?.trim()) {
    lines.push("", "用户个人记忆与打扰偏好：", host.userPreferenceContext.trim().slice(0, 600));
  }
  return lines.join("\n");
}

function buildLlmUserPrompt(
  event: ProactiveEvent,
  host: ProactiveHostState,
  recentSpoken: readonly string[],
): string {
  const parts = [
    `来源: ${event.source}`,
    `类别: ${event.category}`,
    `契约级别: ${event.contract}`,
    `紧急度提示: ${event.urgencyHint ?? "normal"}`,
    `当前语音状态: ${host.voicePhase}`,
    `标题: ${event.title}`,
    `摘要内容: ${event.rawSummary.slice(0, 600)}`,
  ];
  if (event.spokenCandidate?.trim()) {
    parts.push(`候选播报稿: ${event.spokenCandidate.trim().slice(0, 200)}`);
  }
  if (recentSpoken.length > 0) {
    parts.push("", "最近 10 分钟已播报记录（若语义重复请选 silent_record）：", ...recentSpoken);
  }
  return parts.join("\n");
}

function deterministicFallback(
  event: ProactiveEvent,
  judgeError?: ProactiveFailure,
): SalienceJudgeOutput {
  const spoken = toOralPlainText(
    event.spokenCandidate || event.rawSummary || event.title,
    MAX_ORAL_SUMMARY_CHARS,
  );
  if (
    event.urgencyHint === "critical" ||
    event.urgencyHint === "high" ||
    event.category === "reminder" ||
    event.category === "approval_needed"
  ) {
    return {
      action: "speak_now",
      spokenText: spoken,
      followUpExpected: Boolean(event.followUpExpected || event.category === "approval_needed"),
      expressionHint: event.expressionHint,
      reason: judgeError
        ? `裁判降级放行高优先级事件（${judgeError.stage}）`
        : "高优先级事件默认语音播报",
      usedFallback: true,
      ...(judgeError ? { judgeError } : {}),
    };
  }
  if (event.urgencyHint === "low") {
    return {
      action: "silent_record",
      followUpExpected: false,
      reason: judgeError
        ? `裁判不可用，低优先级事件静默记录（${judgeError.stage}）`
        : "低优先级事件静默记录",
      usedFallback: true,
      ...(judgeError ? { judgeError } : {}),
    };
  }
  return {
    action: "visual_only",
    followUpExpected: false,
    expressionHint: event.expressionHint,
    reason: judgeError
      ? `裁判不可用，普通外部事件降级为视觉提示（${judgeError.stage}）`
      : "普通外部事件降级为视觉提示",
    usedFallback: true,
    ...(judgeError ? { judgeError } : {}),
  };
}

/**
 * Layer 1 hybrid semantic salience judge:
 * 1) Fast DecisionModel (`decide`) short-circuit when no custom prompt needs full synthesis;
 * 2) Small sidecar LLM (`completeSmallLlm`) for nuanced evaluation & natural oral rewriting;
 * 3) Deterministic fallback preserving real failure stage/code/reason.
 */
export async function evaluateSalience(input: {
  readonly event: ProactiveEvent;
  readonly host: ProactiveHostState;
  readonly recentHistory: readonly ProactiveDecisionResult[];
  readonly judge?: ProactiveJudgePort;
  readonly nowMs: number;
  readonly redactSecrets?: (text: string) => string;
}): Promise<SalienceJudgeOutput> {
  const { event, host, judge, nowMs } = input;
  const redact = input.redactSecrets ?? ((t: string) => t);
  const recentSpoken = formatRecentAnnouncements(input.recentHistory, nowMs);
  let lastError: ProactiveFailure | undefined;

  // Tier 1: Ultra-low-latency DecisionModel classification when no custom prompt overrides semantics.
  if (judge?.decide && !event.customJudgePrompt?.trim()) {
    try {
      const decisionRes = await judge.decide({
        state: {
          source: event.source,
          category: event.category,
          urgencyHint: event.urgencyHint ?? "normal",
          voicePhase: host.voicePhase,
          title: event.title,
          summary: event.rawSummary.slice(0, 500),
          recentSpoken,
          userPreferences: host.userPreferenceContext?.slice(0, 400) ?? "",
        },
        questions: {
          action: {
            type: "choice",
            instructions:
              "Decide whether desktop robot LOOI should proactively interrupt the user aloud for this background event.",
            criteria: {
              speak_now: "Urgent, actionable ask, critical alert, or high-value finished result",
              speak_coalesced: "Worth saying aloud but can be bundled within 2.5s with similar events",
              visual_only: "Mildly informative status update that should not interrupt with voice",
              silent_record: "Noise, chitchat, unchanged heartbeat, or semantic duplicate of recentSpoken",
            },
          },
          followUpExpected: {
            type: "noul",
            instructions: "Will the user likely reply or take immediate spoken action right after hearing this?",
            criteria: {
              true: "Needs confirmation, reply, decision, or immediate follow-up",
              false: "One-way informational update",
            },
          },
        },
        traceContext: event.traceContext,
      });

      const actionAns = decisionRes.answers?.action;
      const followAns = decisionRes.answers?.followUpExpected;
      const choice = actionAns?.type === "choice" ? actionAns.choice : undefined;
      const confidence = actionAns?.type === "choice" ? (actionAns.confidence ?? 0) : 0;
      const followUp =
        followAns?.type === "noul"
          ? (followAns.noul ?? 0) >= 0.55
          : Boolean(event.followUpExpected);

      if (
        (choice === "silent_record" || choice === "visual_only") &&
        confidence >= DECISION_CONFIDENCE_THRESHOLD
      ) {
        return {
          action: choice,
          followUpExpected: false,
          expressionHint: event.expressionHint,
          reason: `决策模型判定为 ${choice}（置信度 ${Math.round(confidence * 100)}%）`,
        };
      }

      if (
        (choice === "speak_now" || choice === "speak_coalesced") &&
        confidence >= DECISION_CONFIDENCE_THRESHOLD &&
        event.spokenCandidate &&
        event.spokenCandidate.trim().length <= MAX_ORAL_SUMMARY_CHARS
      ) {
        return {
          action: choice,
          spokenText: toOralPlainText(event.spokenCandidate, MAX_ORAL_SUMMARY_CHARS),
          followUpExpected: event.followUpExpected ?? followUp,
          expressionHint: event.expressionHint,
          reason: `决策模型判定为 ${choice}（置信度 ${Math.round(confidence * 100)}%）`,
        };
      }
    } catch (error) {
      lastError = extractFailure("proactive.judge.decision_model", error);
      lastError = { ...lastError, reason: redact(lastError.reason) };
    }
  }

  // Tier 2: Small sidecar LLM full judgment + natural oral summary synthesis.
  if (judge?.completeSmallLlm) {
    try {
      const completion = await judge.completeSmallLlm({
        systemPrompt: buildLlmSystemPrompt(event, host),
        prompt: buildLlmUserPrompt(event, host, recentSpoken),
        maxTokens: 240,
        traceName: "proactive.salience_judge.llm",
        traceContext: event.traceContext,
      });
      const parsed = JSON.parse(stripCodeFences(completion.text)) as Record<string, unknown>;
      const rawAction = parsed.action;
      const validAction: Exclude<ProactiveAction, "os_notification"> | undefined =
        rawAction === "speak_now" ||
        rawAction === "speak_coalesced" ||
        rawAction === "visual_only" ||
        rawAction === "silent_record"
          ? rawAction
          : undefined;
      if (!validAction) {
        throw Object.assign(new Error(`Invalid salience action: ${String(rawAction)}`), {
          stage: "proactive.judge.parse",
          code: "ERR_INVALID_SALIENT_ACTION",
        });
      }
      const spokenText =
        validAction === "speak_now" || validAction === "speak_coalesced"
          ? toOralPlainText(
              (typeof parsed.spokenText === "string" && parsed.spokenText.trim()) ||
                event.spokenCandidate ||
                event.rawSummary ||
                event.title,
              MAX_ORAL_SUMMARY_CHARS,
            )
          : undefined;
      const followUpExpected =
        typeof parsed.followUpExpected === "boolean"
          ? parsed.followUpExpected
          : Boolean(event.followUpExpected);
      const expressionHint =
        typeof parsed.expression === "string" && parsed.expression.trim()
          ? parsed.expression.trim()
          : event.expressionHint;
      const reason =
        typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim().slice(0, 120)
          : `小模型判定为 ${validAction}`;
      return {
        action: validAction,
        ...(spokenText ? { spokenText } : {}),
        followUpExpected,
        ...(expressionHint ? { expressionHint } : {}),
        reason,
      };
    } catch (error) {
      lastError = extractFailure("proactive.judge.small_llm", error);
      lastError = { ...lastError, reason: redact(lastError.reason) };
    }
  }

  return deterministicFallback(event, lastError);
}

/** Synthesizes one natural oral sentence when multiple burst events coalesce together. */
export async function synthesizeCoalescedSpeech(input: {
  readonly items: ReadonlyArray<{ readonly event: ProactiveEvent; readonly spokenText: string }>;
  readonly language: "zh-CN" | "en-US";
  readonly judge?: ProactiveJudgePort;
}): Promise<string> {
  if (input.items.length === 1) return input.items[0]!.spokenText;
  const fallbackJoined =
    input.language === "en-US"
      ? `You have ${input.items.length} updates: ${input.items.map((i) => i.spokenText).join("; ")}`
      : `刚收到 ${input.items.length} 条重要更新：${input.items.map((i) => i.spokenText).join("；")}`;
  const deterministic = toOralPlainText(fallbackJoined, 110);

  if (!input.judge?.completeSmallLlm) return deterministic;
  try {
    const promptLines = input.items.map(
      (item, idx) => `${idx + 1}. [${item.event.source}] ${item.spokenText}`,
    );
    const res = await input.judge.completeSmallLlm({
      systemPrompt:
        input.language === "en-US"
          ? "Merge the following updates into one natural spoken sentence (<= 30 words, plain text, no Markdown)."
          : "把下面几条刚收到的重要事件合并成一句自然简洁的简体中文口语播报（不超过 65 字，不要编号和 Markdown）。",
      prompt: promptLines.join("\n"),
      maxTokens: 120,
      traceName: "proactive.coalesce.llm",
      traceContext: input.items[0]?.event.traceContext,
    });
    const cleaned = toOralPlainText(res.text, 110);
    return cleaned || deterministic;
  } catch {
    return deterministic;
  }
}

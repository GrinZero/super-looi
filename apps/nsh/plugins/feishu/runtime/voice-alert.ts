import type { PluginAiCapability, PluginTraceContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type { FeishuVoiceAlertConfig, FeishuVoiceAlertDecision } from "../contracts.js";
import type { ParsedInboundFeishuMessage } from "./message-codec.js";

export const DEFAULT_FEISHU_VOICE_ALERT_PROMPT = [
  "用户明确请 LOOI 开口说话或朗读时，按要求播报。对于其他来信，按以下规则决定是否主动提醒：",
  "需要提醒（shouldNotify=true）：",
  "1. 紧急事项、线上故障/报警、重要任务结果或需要用户尽快确认的请求；",
  "2. 对方明确 @我 提问、催办、安排或变更会议/日程；",
  "3. 重要联系人发来的私聊提问或关键进度同步。",
  "保持静默（shouldNotify=false）：",
  "1. 群内闲聊、表情刷屏、寒暄（如收到/谢谢/好的/哈哈）；",
  "2. 营销广告、无关群公告或常规自动化播报；",
  "3. 信息量极低且无明确行动要求的消息。",
].join("\n");

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1]?.trim() ?? trimmed;
}

function buildJudgeSystemPrompt(customPrompt: string): string {
  const effectiveRule = customPrompt.trim() || DEFAULT_FEISHU_VOICE_ALERT_PROMPT;
  return [
    "你是桌面机器人 LOOI 的飞书消息语音提醒评估器。",
    "先判断发信人是否正在明确要求 LOOI 开口说话或朗读。若是，直接设 shouldNotify=true，即使指定的内容只是寒暄。给出台词时，spokenText 只填台词原文；只指定表达意图时，按要求的语言生成一句可直接说出口的话。",
    '例如，用户发「立即开口说你好」，输出 {"shouldNotify":true,"spokenText":"你好","reason":"用户明确要求朗读"}。',
    "其他来信（包括仅引用他人的指令）按下方用户判断规则评估是否需要主动提醒。只输出一行合法 JSON。",
    "",
    "输出 JSON 格式（严格遵守字段名与类型）：",
    '{"shouldNotify": boolean, "spokenText": string, "reason": string}',
    "",
    "约束：",
    "- 主动提醒时，spokenText 填一句适合直接朗读的简体中文口语摘要（不超过 80 字，不能包含 Markdown、URL 或代码符号）；",
    "- 当 shouldNotify 为 false 时，spokenText 设为 \"\"；",
    "- reason 用简短中文说明判定依据（不超过 60 字）。",
    "",
    "用户判断规则：",
    effectiveRule,
  ].join("\n");
}

function truncatePreview(text: string, maxLen = 500): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}…`;
}

export async function evaluateFeishuVoiceAlert(options: {
  ai: PluginAiCapability;
  config: FeishuVoiceAlertConfig;
  message: ParsedInboundFeishuMessage;
  now?: () => number;
  traceContext?: PluginTraceContext;
}): Promise<FeishuVoiceAlertDecision> {
  const nowMs = (options.now ?? (() => Date.now()))();
  const decidedAt = new Date(nowMs).toISOString();
  const senderLabel = options.message.senderId;

  if (!options.config.enabled) {
    return {
      messageId: options.message.messageId,
      chatId: options.message.chatId,
      senderLabel,
      decidedAt,
      shouldNotify: false,
      reason: "语音提醒已关闭",
      skippedReason: "disabled",
    };
  }

  if (!options.ai.proposeAnnouncement && options.ai.isQuietHoursNow()) {
    return {
      messageId: options.message.messageId,
      chatId: options.message.chatId,
      senderLabel,
      decidedAt,
      shouldNotify: false,
      reason: "当前处于全局免打扰时段，已跳过语音提醒",
      skippedReason: "quiet_hours",
    };
  }

  const prompt = [
    `会话类型: ${options.message.chatType}`,
    `会话 ID: ${options.message.chatId}`,
    `发送者 ID: ${options.message.senderId}`,
    `消息类型: ${options.message.messageType}`,
    `是否 @机器人: ${options.message.mentionedBot ? "是" : "否"}`,
    `消息内容: ${truncatePreview(options.message.text)}`,
  ].join("\n");

  if (options.ai.proposeAnnouncement) {
    try {
      const outcome = await options.ai.proposeAnnouncement({
        id: `feishu_msg_${options.message.messageId}`,
        category: "incoming_message",
        contract: "external_push",
        dedupeKey: `feishu:msg:${options.message.messageId}`,
        threadKey: `feishu:${options.message.chatId}`,
        title: `飞书${options.message.chatType === "p2p" ? "私聊" : "群聊"}消息`,
        rawSummary: prompt,
        contextReceipt: `[Feishu ${options.message.chatType} ${options.message.chatId}] ${senderLabel}: ${truncatePreview(options.message.text, 240)}`,
        urgencyHint: options.message.mentionedBot ? "high" : "normal",
        customJudgePrompt: options.config.prompt.trim() || DEFAULT_FEISHU_VOICE_ALERT_PROMPT,
        verbatim: true,
        ...(options.traceContext ? { traceContext: options.traceContext } : {}),
      });
      if (outcome.spoken) {
        return {
          messageId: options.message.messageId,
          chatId: options.message.chatId,
          senderLabel,
          decidedAt,
          shouldNotify: true,
          ...(outcome.spokenText ? { spokenText: outcome.spokenText } : {}),
          reason: outcome.reason,
        };
      }
      const errorDetail = outcome.error
        ? `[stage=${outcome.error.stage}${outcome.error.code !== undefined ? ` code=${outcome.error.code}` : ""}] ${outcome.error.reason}`
        : undefined;
      const skippedReason: FeishuVoiceAlertDecision["skippedReason"] =
        outcome.suppressedReason === "quiet_hours_suppressed"
          ? "quiet_hours"
          : outcome.error
            ? "llm_error"
            : outcome.action === "speak_now" || outcome.action === "speak_coalesced"
              ? "speak_interrupted"
              : undefined;
      return {
        messageId: options.message.messageId,
        chatId: options.message.chatId,
        senderLabel,
        decidedAt,
        shouldNotify: false,
        reason: errorDetail ?? outcome.reason,
        ...(skippedReason ? { skippedReason } : {}),
      };
    } catch (error) {
      const failure = extractPluginFailure(
        error,
        "feishu.voice_alert.proactive",
        "ERR_FEISHU_VOICE_ALERT_PROACTIVE",
      );
      return {
        messageId: options.message.messageId,
        chatId: options.message.chatId,
        senderLabel,
        decidedAt,
        shouldNotify: false,
        reason: `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`,
        skippedReason: "llm_error",
      };
    }
  }

  let rawText: string;
  try {
    const completion = await options.ai.complete({
      systemPrompt: buildJudgeSystemPrompt(options.config.prompt),
      prompt,
      maxTokens: 256,
      traceName: "plugin.feishu.voice_alert.llm",
      traceContext: options.traceContext,
    });
    rawText = completion.text;
  } catch (error) {
    const failure = extractPluginFailure(
      error,
      "feishu.voice_alert.llm",
      "ERR_FEISHU_VOICE_ALERT_LLM",
    );
    return {
      messageId: options.message.messageId,
      chatId: options.message.chatId,
      senderLabel,
      decidedAt,
      shouldNotify: false,
      reason: `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`,
      skippedReason: "llm_error",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFences(rawText));
  } catch {
    return {
      messageId: options.message.messageId,
      chatId: options.message.chatId,
      senderLabel,
      decidedAt,
      shouldNotify: false,
      reason: `判定结果非合法 JSON：${truncatePreview(rawText, 120)}`,
      skippedReason: "parse_error",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      messageId: options.message.messageId,
      chatId: options.message.chatId,
      senderLabel,
      decidedAt,
      shouldNotify: false,
      reason: "判定结果 JSON 结构无效",
      skippedReason: "parse_error",
    };
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.shouldNotify !== "boolean") {
    return {
      messageId: options.message.messageId,
      chatId: options.message.chatId,
      senderLabel,
      decidedAt,
      shouldNotify: false,
      reason: "判定结果缺少 boolean 类型的 shouldNotify",
      skippedReason: "parse_error",
    };
  }

  const shouldNotify = record.shouldNotify;
  const spokenText =
    typeof record.spokenText === "string" ? record.spokenText.trim().slice(0, 120) : "";
  const reason =
    typeof record.reason === "string" && record.reason.trim()
      ? record.reason.trim().slice(0, 120)
      : shouldNotify
        ? "符合语音提醒条件"
        : "未达到语音提醒条件";

  if (shouldNotify && spokenText) {
    const speakResult = await options.ai.speak({
      spokenText,
      contextNote: "飞书消息语音提醒",
      delivery: "when_idle",
      capturePolicy: "muted_broadcast",
      verbatim: true,
      respectQuietHours: true,
      closeToStandbyOnComplete: true,
    });
    if (!speakResult.completed) {
      return {
        messageId: options.message.messageId,
        chatId: options.message.chatId,
        senderLabel,
        decidedAt,
        shouldNotify: false,
        reason: `${reason}（未播报：${speakResult.interruptedReason ?? "interrupted"}）`,
        skippedReason:
          speakResult.interruptedReason === "quiet_hours_suppressed"
            ? "quiet_hours"
            : "speak_interrupted",
      };
    }
  }

  return {
    messageId: options.message.messageId,
    chatId: options.message.chatId,
    senderLabel,
    decidedAt,
    shouldNotify,
    ...(shouldNotify && spokenText ? { spokenText } : {}),
    reason,
  };
}

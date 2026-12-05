import type { NativeObservation } from "../generated/looi-runtime.js";
import { t, type MessageKey } from "../i18n";
import { readVoiceToolCall } from "../runtime/voice-tool-history";

export const traceInput = (node: NativeObservation) => node.attributes["langfuse.observation.input"];
export const traceOutput = (node: NativeObservation) => node.name === "realtime.tool_call"
  ? readVoiceToolCall(node).output : node.attributes["langfuse.observation.output"];

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function traceText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(part => {
    if (part?.type === "text") return String(part.text);
    if (part?.role && part.content !== undefined) return `${part.role}\n${traceText(part.content)}`;
    return JSON.stringify(part, null, 2);
  }).join("\n\n");
  return JSON.stringify(value, null, 2);
}

export function contextMessages(value: unknown): Array<{ role: string; content: unknown }> {
  const messages = Array.isArray(value) ? value : record(value).history ?? record(value).messages;
  return Array.isArray(messages) ? messages.map(message => ({ role: String(message.role), content: message.content })) : [];
}

/** Pi returns a content block plus details.value; voice returns the decoded value directly. */
function toolOutcome(node: NativeObservation) {
  const output = record(traceOutput(node));
  return record(record(output.details).value ?? output);
}

function receiptDiagnostic(receipt: Record<string, unknown>) {
  const diagnostics = record(receipt.diagnostics);
  const error = record(diagnostics.error);
  return [diagnostics.stage, error.code ?? receipt.reason_code, error.message ?? error.reason]
    .filter(part => part !== undefined && part !== null && part !== "").join(" · ");
}

export function traceError(node: NativeObservation): string | undefined {
  const receipt = node.type === "tool" ? record(toolOutcome(node).receipt) : {};
  if (receipt.status === "failed" || receipt.status === "rejected") {
    const diagnostic = receiptDiagnostic(receipt);
    if (diagnostic) return diagnostic;
  }
  if (node.name === "realtime.tool_call") {
    const failure = readVoiceToolCall(node).error;
    if (failure) return failure;
  }
  const attributes = node.attributes;
  const output = record(traceOutput(node));
  const details = record(output.details);
  const error = details.failure ?? details.error ?? output.error;
  const fields = record(error);
  const reason = attributes["langfuse.observation.status_message"] ?? fields.reason ?? fields.message
    ?? (typeof error === "string" ? error : undefined);
  const code = attributes["langfuse.observation.metadata.errorCode"] ?? attributes["langfuse.observation.metadata.failureCode"] ?? fields.code
    ?? (attributes["langfuse.observation.level"] === "ERROR" ? attributes["langfuse.observation.metadata.statusCode"] : undefined);
  const stage = attributes["langfuse.observation.metadata.failureStage"] ?? fields.stage;
  return [stage, code, reason].filter(item => item !== undefined && item !== "").join(" · ") || undefined;
}

export function traceState(node: NativeObservation): MessageKey {
  const a = node.attributes;
  if (a["langfuse.observation.metadata.interrupted"] === true) return "traceInterrupted";
  if (a["langfuse.observation.metadata.state"] === "cancelled" || a["langfuse.observation.metadata.cancelled"] === true) return "stopped";
  if (a["langfuse.observation.level"] === "ERROR") return "traceFailed";
  if (node.type === "tool") {
    const voice = node.name === "realtime.tool_call" ? readVoiceToolCall(node) : undefined;
    const outcome = toolOutcome(node);
    const status = voice?.status ?? record(outcome.receipt).status ?? outcome.status;
    if (voice?.failed || status === "rejected" || status === "failed") return "traceFailed";
    if (voice?.interrupted) return "traceInterrupted";
    if (status === "verified") return "traceVerified";
    if (status === "needs_selection") return "taskNeedsSelection";
    if (["accepted", "sent", "unknown", "observed", "unverified"].includes(String(status))) return "resultUnverified";
  }
  if (traceError(node)) return "traceFailed";
  return node.endedAt === undefined ? "traceActive" : "traceEnded";
}

const directTitles: Record<string, string> = {
  "linux_shell.install": "Linux 容器安装",
  "linux_shell.boot": "Linux 容器启动",
  "linux_shell.exec": "Linux 命令执行",
  "linux_shell.cleanup": "Linux 容器清理",
  "cascaded.asr": "语音识别 (ASR)",
  "asr.local.model_load": "本地 SenseVoice 加载",
  "asr.local.decode": "本地 SenseVoice 解码",
  "cascaded.tts": "语音合成 (TTS)",
  "voice.model_download": "语音模型下载",
  "voice.model_download.fetch": "模型文件拉取",
  "voice.model_download.verify": "模型 SHA-256 校验",
  "cloud.connect": "Codex Cloud 连接",
  "cloud.prewarm": "Codex Cloud 预热",
  "cloud.admission": "Codex Cloud 入队",
  "cloud.history.turns": "Codex Cloud 回合历史",
  "cloud.history.items": "Codex Cloud 消息条目",
  "schedule.precheck": "定时规则预检",
  "plugin.mail.cli": "邮件 CLI 查询",
  "plugin.gitlab.event": "GitLab 入站事件",
  "plugin.gitlab.dispatch": "GitLab 后台派发",
  "plugin.feishu.event": "飞书入站事件",
  "plugin.feishu.bot_turn": "飞书机器人对话",
  "plugin.feishu.voice_alert": "飞书语音提醒",
  "plugin.feishu.voice_alert.llm": "飞书语音提醒判定",
};

const titles: Record<string, MessageKey> = {
  "voice.session": "traceVoiceSession", "realtime.handshake": "traceConnection",
  "realtime.user_turn": "traceUserSpeech", "cascaded.user_turn": "traceUserSpeech",
  "realtime.response": "traceVoiceResponse", "realtime.context": "traceVoiceContext",
  "realtime.tool_call": "traceDelegation", "realtime.cancel": "stopping", "realtime.error": "traceError",
  "agent.run": "traceTask", "agent.context": "traceHistory",
  "llm.chat": "traceGeneration", "cascaded.llm": "traceGeneration",
  "agent.approval": "traceApproval", "agent.question": "traceQuestion",
  "voice.notice": "traceNotice", "voice.delivery": "traceDelivery",
};

export function traceTitle(node: NativeObservation) {
  const turn = node.attributes["langfuse.observation.metadata.turn"];
  if ((node.name === "realtime.user_turn" || node.name === "cascaded.user_turn") && typeof turn === "number") {
    return t("traceVoiceTurn", { n: turn });
  }
  if (node.name === "realtime.tool_call" && record(traceInput(node)).name) return String(record(traceInput(node)).name);
  if (titles[node.name]) return t(titles[node.name]);
  if (directTitles[node.name]) return directTitles[node.name];
  if (node.name.startsWith("plugin.") && node.name.endsWith(".ai_decide")) return "插件 AI 决策";
  if (node.name.startsWith("plugin.") && node.name.endsWith(".ai_complete")) return "插件 AI 补全";
  if (node.name.startsWith("plugin.") && node.name.endsWith(".background_task")) return "插件后台任务";
  return node.name.replace(/^agent\.tool\./, "");
}

export function traceRole(node: NativeObservation) {
  if (node.type === "generation") return "model";
  if (node.type === "tool") return "tool";
  if (node.name.endsWith(".context")) return "context";
  if (node.name === "realtime.user_turn" || node.name === "cascaded.user_turn" || node.name === "agent.question" || node.name === "agent.approval") {
    return "user";
  }
  return "system";
}

function compact(value: unknown): string {
  if (value === undefined || value === "") return "";
  const line = traceText(value).replace(/\s+/g, " ").trim();
  return line.length > 136 ? line.slice(0, 135) + "…" : line;
}

function resultPreview(output: unknown): string {
  if (Array.isArray(output)) return output.map(part => {
    if (part?.type === "toolCall") return String(part.name);
    if (part?.type === "thinking") return "";
    return compact(part?.text ?? part?.content ?? part);
  }).filter(Boolean).join(" · ").slice(0, 136);
  const data = record(output);
  if (Array.isArray(data.content)) return resultPreview(data.content);
  return compact(data.answer ?? data.stdout ?? data.message ?? output);
}

export function traceSummary(node: NativeObservation) {
  const voice = node.name === "realtime.tool_call" ? readVoiceToolCall(node) : undefined;
  const input = voice ? voice.input : traceInput(node);
  const output = traceOutput(node);
  const args = record(input);
  const data = record(output);
  const target = record(args.target);
  const outcome = node.type === "tool" ? toolOutcome(node) : {};
  const receipt = record(outcome.receipt);
  let request = "";
  let result = "";
  if (node.type === "tool") {
    const action = record(data.action);
    if (node.name === "agent.tool.web_search") {
      request = compact(Array.isArray(action.queries) ? action.queries.join(" · ") : action.url ?? action.type);
      result = data.status === "completed" ? t("completed") : compact(data.status);
    } else {
      const operation = [target.room, target.name ?? target.ref ?? args.entity_id, args.service ?? args.action,
        args.brightness === undefined ? undefined : `${t("brightness")} ${args.brightness}`,
        args.color_temp_kelvin === undefined ? undefined : `${args.color_temp_kelvin} K`].filter(Boolean).join(" · ");
      request = operation || compact(args.command ?? args.file_path ?? args.path ?? args.query ?? input);
      const reads = receipt.readbacks;
      const observed = Array.isArray(reads) && reads.length ? record(reads[reads.length - 1]).value : receipt.readback;
      const value = record(observed);
      const brightness = record(value.attributes).brightness ?? value.brightness;
      if (observed !== undefined) {
        const description = brightness === undefined ? compact(value.state ?? observed) : `${t("brightness")} ${brightness}`;
        result = t("traceReadback", { value: description });
      } else {
        result = compact(receipt.status ?? outcome.summary) || resultPreview(output);
      }
      if (receipt.status === "unverified") result = [result, receiptDiagnostic(receipt)].filter(Boolean).join(" · ");
      if (outcome.simulation === true) request = [t("simulationMode"), request].filter(Boolean).join(" · ");
    }
  } else if (node.type === "generation") {
    const provider = compact(node.attributes["langfuse.observation.metadata.provider"]);
    const model = compact(node.attributes["langfuse.observation.model.name"]);
    request = provider && model ? `${provider} / ${model}` : model || provider;
    result = resultPreview(output);
  } else if (node.name === "agent.context") {
    request = compact(args.userPrompt);
    result = data.historyMessages === undefined ? "" : t("traceHistoryCount", { count: Number(data.historyMessages) });
  } else {
    request = compact(input);
    result = resultPreview(output);
  }
  return { request, result: traceError(node) ?? result };
}

export function firstOutputTime(node: NativeObservation): number | undefined {
  const time = node.attributes["langfuse.observation.completion_start_time"];
  return typeof time === "number" && time >= node.startedAt && (node.endedAt === undefined || time <= node.endedAt) ? time : undefined;
}

export interface TraceRow {
  node: NativeObservation;
  depth: number;
  children: number;
  requestNumber?: number;
}

/** Sibling starts determine display order; only recorded parent IDs determine ownership. */
export function traceScope(observations: NativeObservation[], rootId: string | undefined, session: boolean) {
  const byId = new Map(observations.map(node => [node.spanId, node]));
  const children = new Map<string, NativeObservation[]>();
  for (const node of [...observations].sort((a, b) => a.startedAt - b.startedAt)) {
    const parent = node.parentSpanId && byId.has(node.parentSpanId) ? node.parentSpanId : "";
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(node);
  }
  const root = rootId ? byId.get(rootId) : undefined;
  const path: NativeObservation[] = [];
  let ancestor = root?.parentSpanId;
  while (ancestor && byId.has(ancestor)) {
    const node = byId.get(ancestor)!;
    path.unshift(node);
    ancestor = node.parentSpanId;
  }
  const rows: TraceRow[] = [];
  function visit(nodes: NativeObservation[], depth: number) {
    let requestNumber = 0;
    for (const node of nodes) {
      const nested = children.get(node.spanId) ?? [];
      rows.push({
        node,
        depth,
        children: nested.length,
        requestNumber: node.name === "llm.chat" || node.name === "cascaded.llm" ? ++requestNumber : undefined,
      });
      visit(nested, depth + 1);
    }
  }
  visit(!session && root ? [root] : children.get("") ?? [], 0);
  const hasSession = root !== undefined && (path.length > 0 || (children.get("")?.length ?? 0) > 1);
  return { rows, path, hasSession };
}

export type TimeWindow = { start: number; end: number };
export function traceDomain(rows: TraceRow[]): TimeWindow {
  if (!rows.length) return { start: 0, end: 0 };
  let start = rows[0].node.startedAt, end = start;
  for (const { node } of rows) {
    start = Math.min(start, node.startedAt);
    end = Math.max(end, node.endedAt ?? node.startedAt);
  }
  return { start, end };
}

export function filterTrace(rows: TraceRow[], collapsed: Set<string>, query: string, window?: TimeWindow) {
  const needle = query.trim().toLowerCase();
  const result: TraceRow[] = [];
  let hiddenBelow = Infinity;
  for (const row of rows) {
    if (!needle && !window && row.depth > hiddenBelow) continue;
    hiddenBelow = collapsed.has(row.node.spanId) ? row.depth : Infinity;
    const n = row.node;
    if (window && (n.startedAt > window.end || (n.endedAt ?? n.startedAt) < window.start)) continue;
    if (needle) {
      const summary = traceSummary(n);
      const labels = [traceTitle(n), n.name, n.spanId, t(traceState(n)), summary.request, summary.result];
      if (!labels.some(value => value.toLowerCase().includes(needle)) && !JSON.stringify(n.attributes).toLowerCase().includes(needle)) continue;
    }
    result.push(row);
  }
  return result;
}

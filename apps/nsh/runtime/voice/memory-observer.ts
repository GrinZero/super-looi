import type { VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import {
  applyPersonalMemoryMutations,
  readNumberedMemoryLines,
  type PersonalMemoryMutationResult,
  type PersonalMemoryReplacement,
} from "../agent/memory.js";

const DEFAULT_DEBOUNCE_MS = 6_000;
const DEFAULT_MIN_NEW_MESSAGES = 2;
const MAX_EXTRACT_BATCH_MESSAGES = 16;
const MAX_MUTATIONS_PER_PASS = 5;
const MAX_FACT_CHARS = 240;
const MAX_SEEN_FINGERPRINTS = 256;

const TRIVIAL_UTTERANCE_RE =
  /^(?:嗯+|哦+|好(?:的|呀|吧)?|行|可以|谢谢|没事|不用了|知道了|拜拜|再见|哈哈+|ok|okay|yes|no|yeah|yep|nope|thanks|thank you|got it|sure|bye)[。！!,.，?？]*$/i;

const SIDECAR_MEMORY_SYSTEM_PROMPT = `你是个人长期记忆旁路提取器。你会收到带编号（[1]、[2]...）的当前个人记忆列表，以及一段新增语音对话。

严格规则：
1. 只提取对未来对话和办事有长期价值的个人事实：稳定偏好、作息/饮食/过敏与禁忌、重要人际称呼与关系、居住/工作与设备使用习惯、长期项目目标、或用户对旧记忆的纠正与遗忘要求。
2. 严禁提取一次性查询（天气、时间、单次开关灯）、闲聊客套、临时情绪，或与现有编号条目重复的内容。
3. 合并与更新优先于重复追加：若用户补充、细化或推翻了某条现有记忆（例如 [1] 说“住在上海”，现在说“搬去杭州了”；或 [2] 说“喜欢喝拿铁”，现在说“早上爱喝冰拿铁”），使用 replace 指定精确编号 index 合并改写为一条清晰事实，不要再在 add 中重复新增。
4. 精确遗忘：只有当用户明确要求忘掉某条记忆或某条记忆已完全失效且无需替换时，才在 remove 中填入对应精确编号 index；绝不凭猜测删除无关编号。
5. 每条 fact 写成一句简短、客观、无日期前缀的事实（最多 60 字）。
6. 只输出一个合法 JSON 对象，格式固定为：{"add":[],"replace":[],"remove":[]}，其中 replace 元素为 {"index":1,"fact":"新事实"}，remove 元素为正整数编号。如果没有任何值得更新的记忆，输出 {"add":[],"replace":[],"remove":[]}。不要输出任何解释或额外文本。`;

export interface SidecarLlmRequest {
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export interface VoiceMemoryObserverOptions {
  readonly stateDirectory: string;
  readonly completeSmallLlm: (request: SidecarLlmRequest) => Promise<string>;
  readonly onMemoryUpdated?: (result: PersonalMemoryMutationResult) => void;
  readonly onError?: (error: { readonly stage: string; readonly code?: string; readonly reason: string }) => void;
  readonly debounceMs?: number;
  readonly minNewMessages?: number;
  readonly now?: () => Date;
}

export interface ParsedMemoryExtraction {
  readonly add: string[];
  readonly replace: PersonalMemoryReplacement[];
  readonly remove: number[];
}

interface FingerprintedMessage {
  readonly fp: string;
  readonly msg: VoiceConversationMessage;
}

function messageFingerprint(msg: VoiceConversationMessage): string {
  const normalized = msg.content.replace(/\s+/g, " ").trim();
  return normalized ? `${msg.role}:${normalized}` : "";
}

function hasSubstantiveUserTurn(messages: readonly VoiceConversationMessage[]): boolean {
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const text = msg.content.replace(/\s+/g, " ").trim();
    if (text.length < 3) continue;
    if (TRIVIAL_UTTERANCE_RE.test(text)) continue;
    return true;
  }
  return false;
}

function extractJsonObjectText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw Object.assign(new Error("Sidecar memory response did not contain a JSON object"), {
      stage: "voice.memory.sidecar.parse",
      code: "ERR_MEMORY_SIDECAR_PARSE",
    });
  }
  return candidate.slice(start, end + 1);
}

function sanitizeAddList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const results: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/\s+/g, " ").trim();
    if (cleaned.length < 2 || cleaned.length > MAX_FACT_CHARS) continue;
    if (!results.includes(cleaned)) results.push(cleaned);
    if (results.length >= MAX_MUTATIONS_PER_PASS) break;
  }
  return results;
}

function sanitizeReplaceList(value: unknown): PersonalMemoryReplacement[] {
  if (!Array.isArray(value)) return [];
  const results: PersonalMemoryReplacement[] = [];
  const seenIndices = new Set<number>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const idx =
      typeof record.index === "number"
        ? record.index
        : typeof record.index === "string" && /^\d+$/.test(record.index.trim())
          ? Number.parseInt(record.index.trim(), 10)
          : Number.NaN;
    const fact = typeof record.fact === "string" ? record.fact.replace(/\s+/g, " ").trim() : "";
    if (!Number.isInteger(idx) || idx < 1 || seenIndices.has(idx)) continue;
    if (fact.length < 2 || fact.length > MAX_FACT_CHARS) continue;
    seenIndices.add(idx);
    results.push({ index: idx, fact });
    if (results.length >= MAX_MUTATIONS_PER_PASS) break;
  }
  return results;
}

function sanitizeRemoveList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const results: number[] = [];
  for (const item of value) {
    const idx =
      typeof item === "number"
        ? item
        : typeof item === "string" && /^\d+$/.test(item.trim())
          ? Number.parseInt(item.trim(), 10)
          : Number.NaN;
    if (!Number.isInteger(idx) || idx < 1 || results.includes(idx)) continue;
    results.push(idx);
    if (results.length >= MAX_MUTATIONS_PER_PASS) break;
  }
  return results;
}

export function parseMemoryExtractionOutput(raw: string): ParsedMemoryExtraction {
  const jsonText = extractJsonObjectText(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw Object.assign(
      new Error(`Invalid JSON from sidecar memory extractor: ${error instanceof Error ? error.message : String(error)}`),
      { stage: "voice.memory.sidecar.parse", code: "ERR_MEMORY_SIDECAR_PARSE" },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Sidecar memory payload must be a JSON object"), {
      stage: "voice.memory.sidecar.parse",
      code: "ERR_MEMORY_SIDECAR_PARSE",
    });
  }
  const obj = parsed as Record<string, unknown>;
  return {
    add: sanitizeAddList(obj.add),
    replace: sanitizeReplaceList(obj.replace),
    remove: sanitizeRemoveList(obj.remove),
  };
}

/**
 * Passive sidecar memory extractor for voice conversations.
 * Uses numbered line snapshots (`[1]`, `[2]`, ...) with exact `{ add, replace, remove }`
 * mutations to prevent fuzzy-substring mis-deletions and duplicate fragment bloat,
 * and tracks seen/in-flight message fingerprints to stay immune to sliding-window trims.
 */
export class VoiceMemoryObserver {
  private conversationId = "";
  private latestMessages: VoiceConversationMessage[] = [];
  private readonly seenFingerprints = new Set<string>();
  private readonly inFlightFingerprints = new Set<string>();
  private readonly archivedBatches: FingerprintedMessage[][] = [];
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private activeRun?: Promise<void>;
  private activeAbort?: AbortController;
  private rerunRequested = false;
  private closed = false;

  constructor(private readonly options: VoiceMemoryObserverOptions) {}

  observe(conversationId: string, messages: readonly VoiceConversationMessage[]): void {
    if (this.closed) return;
    if (conversationId !== this.conversationId) {
      if (this.conversationId) {
        const tail = this.collectUnprocessed(this.latestMessages).slice(-MAX_EXTRACT_BATCH_MESSAGES);
        if (hasSubstantiveUserTurn(tail.map((item) => item.msg))) {
          for (const item of tail) this.inFlightFingerprints.add(item.fp);
          this.archivedBatches.push(tail);
          void this.triggerExtraction();
        }
      }
      this.conversationId = conversationId;
      this.latestMessages = [];
      this.seenFingerprints.clear();
      this.clearDebounce();
    }
    this.latestMessages = [...messages];

    const unprocessed = this.collectUnprocessed(this.latestMessages);
    const minBatch = Math.max(1, this.options.minNewMessages ?? DEFAULT_MIN_NEW_MESSAGES);
    if (unprocessed.length < minBatch) return;
    if (!hasSubstantiveUserTurn(unprocessed.map((item) => item.msg))) return;

    this.clearDebounce();
    const delay = Math.max(0, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.triggerExtraction();
    }, delay);
    (this.debounceTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }

  /** Immediately drains any unprocessed conversation turns (e.g. on session end). */
  async flush(): Promise<void> {
    if (this.closed) return;
    this.clearDebounce();
    const hasPending =
      this.archivedBatches.length > 0 ||
      this.collectUnprocessed(this.latestMessages).length > 0;
    if (!hasPending) {
      await this.activeRun;
      return;
    }
    await this.triggerExtraction();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDebounce();
    this.archivedBatches.length = 0;
    this.inFlightFingerprints.clear();
    this.rerunRequested = false;
    this.activeAbort?.abort();
    this.activeAbort = undefined;
  }

  private collectUnprocessed(messages: readonly VoiceConversationMessage[]): FingerprintedMessage[] {
    const batch: FingerprintedMessage[] = [];
    const localSeen = new Set<string>();
    for (const msg of messages) {
      const fp = messageFingerprint(msg);
      if (!fp) continue;
      if (
        this.seenFingerprints.has(fp) ||
        this.inFlightFingerprints.has(fp) ||
        localSeen.has(fp)
      ) {
        continue;
      }
      localSeen.add(fp);
      batch.push({ fp, msg });
    }
    return batch;
  }

  private markSeen(items: readonly FingerprintedMessage[], recordInCurrentConv: boolean): void {
    for (const item of items) {
      this.inFlightFingerprints.delete(item.fp);
      if (recordInCurrentConv) {
        this.seenFingerprints.add(item.fp);
      }
    }
    while (this.seenFingerprints.size > MAX_SEEN_FINGERPRINTS) {
      const oldest = this.seenFingerprints.values().next().value;
      if (oldest === undefined) break;
      this.seenFingerprints.delete(oldest);
    }
  }

  private clearDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }

  private triggerExtraction(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.activeRun) {
      this.rerunRequested = true;
      return this.activeRun;
    }
    const run = this.drainLoop().finally(() => {
      if (this.activeRun === run) {
        this.activeRun = undefined;
      }
    });
    this.activeRun = run;
    return run;
  }

  private async drainLoop(): Promise<void> {
    while (!this.closed) {
      this.rerunRequested = false;
      let batch: FingerprintedMessage[];
      let originConvId: string | undefined;

      if (this.archivedBatches.length > 0) {
        batch = this.archivedBatches.shift()!;
      } else {
        const unprocessed = this.collectUnprocessed(this.latestMessages);
        if (unprocessed.length === 0) return;
        batch = unprocessed.slice(-MAX_EXTRACT_BATCH_MESSAGES);
        originConvId = this.conversationId;
        for (const item of batch) this.inFlightFingerprints.add(item.fp);
      }

      if (!hasSubstantiveUserTurn(batch.map((item) => item.msg))) {
        this.markSeen(batch, originConvId === this.conversationId);
        if (!this.rerunRequested && this.archivedBatches.length === 0) return;
        continue;
      }

      const numberedLines = readNumberedMemoryLines(this.options.stateDirectory);
      const existingBlock =
        numberedLines.length > 0
          ? numberedLines.map((item) => `[${item.index}] ${item.line}`).join("\n")
          : "（空）";
      const transcriptLines = batch
        .map(
          ({ msg }) =>
            `${msg.role === "user" ? "用户" : "LOOI"}：${msg.content.replace(/\s+/g, " ").trim()}`,
        )
        .join("\n");
      const userPrompt = [
        "当前个人记忆（带编号）：",
        existingBlock,
        "",
        "新增语音对话：",
        transcriptLines,
      ].join("\n");

      const controller = new AbortController();
      this.activeAbort = controller;
      try {
        const raw = await this.options.completeSmallLlm({
          systemPrompt: SIDECAR_MEMORY_SYSTEM_PROMPT,
          prompt: userPrompt,
          maxTokens: 256,
          signal: controller.signal,
        });
        if (this.closed || controller.signal.aborted) {
          this.markSeen(batch, false);
          return;
        }
        const extracted = parseMemoryExtractionOutput(raw);
        this.markSeen(batch, originConvId === this.conversationId);
        if (
          extracted.add.length > 0 ||
          extracted.replace.length > 0 ||
          extracted.remove.length > 0
        ) {
          const mutation = applyPersonalMemoryMutations(
            this.options.stateDirectory,
            extracted,
            { now: this.options.now },
          );
          if (mutation.changed) {
            this.options.onMemoryUpdated?.(mutation);
          }
        }
      } catch (error) {
        this.markSeen(batch, originConvId === this.conversationId);
        if (this.closed || controller.signal.aborted) return;
        const info = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
        const stage = typeof info.stage === "string" ? info.stage : "voice.memory.sidecar";
        const code =
          typeof info.code === "string" || typeof info.code === "number"
            ? String(info.code)
            : undefined;
        const reason = error instanceof Error ? error.message : String(error);
        this.options.onError?.({ stage, ...(code ? { code } : {}), reason });
      } finally {
        if (this.activeAbort === controller) {
          this.activeAbort = undefined;
        }
      }

      if (
        !this.rerunRequested &&
        this.archivedBatches.length === 0 &&
        this.collectUnprocessed(this.latestMessages).length === 0
      ) {
        return;
      }
    }
  }
}

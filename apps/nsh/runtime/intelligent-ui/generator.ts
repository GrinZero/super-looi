import type { LlmModelStreamConfig } from "../agent/types.js";
import type { TierModelBinding } from "@super-looi/runtime/agent";
import type { UiFailure } from "./protocol.js";
import { INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT } from "./prompts.js";
import type { BoundedSourceLog } from "./source-log.js";

export const IUI_GENERATOR_MAX_TOKENS = 4096;
export const IUI_GENERATOR_IDLE_TIMEOUT_MS = 10_000;
export const IUI_GENERATOR_TOTAL_TIMEOUT_MS = 30_000;

/**
 * Strips leading `<think>...</think>` blocks and surrounding Markdown code fences
 * (e.g. ```jsx ... ```) so restricted-JSX compilation never breaks on model wrappers.
 * Passes clean JSX through untouched.
 */
export function sanitizeUiSourceText(raw: string): string {
  if (!raw) return "";
  let s = raw;
  // Strip one or more leading <think>...</think> blocks.
  while (true) {
    const trimmedStart = s.trimStart();
    if (!trimmedStart.startsWith("<think>")) break;
    const closeIdx = trimmedStart.indexOf("</think>");
    if (closeIdx < 0) return "";
    s = trimmedStart.slice(closeIdx + "</think>".length);
  }
  const lead = s.trimStart();
  if (lead.startsWith("```")) {
    const nl = lead.indexOf("\n");
    if (nl < 0) return "";
    s = lead.slice(nl + 1);
    const tailTrim = s.trimEnd();
    if (tailTrim.endsWith("```")) {
      const cut = tailTrim.lastIndexOf("```");
      s = tailTrim.slice(0, cut).replace(/\r?\n$/, "");
    }
  }
  return s;
}

/**
 * Matches the longest trailing suffix of a fenced body that could still be part of
 * a removable closing fence `(?:\r?\n)?```[\s]*$` at EOF:
 * - complete closing fence followed by any trailing whitespace (CRLF, multiple LFs, spaces)
 * - partial closing fence (1..2 backticks, optionally preceded by `\r?\n`)
 * - trailing `\r\n`, `\r`, or `\n` that might immediately precede a closing fence
 */
const FENCE_HOLD_SUFFIX_RE = /(?:\r?\n)?```[\s]*$|(?:\r?\n)?`{1,2}$|\r\n$|\r$|\n$/;

/**
 * Stateful streaming wrapper around `sanitizeUiSourceText`:
 * - Zero buffering once clean non-wrapper output is confirmed.
 * - Buffers only while deciding/skipping a leading `<think>...</think>` or opening ```` ```lang\n ```` fence.
 * - Inside a fenced block, holds back only the suffix matching `FENCE_HOLD_SUFFIX_RE` so arbitrary
 *   CRLF / multi-LF / chunk-split closing fences stay byte-identical to `sanitizeUiSourceText`.
 */
export function createUiSourceStreamSanitizer(): {
  push(delta: string): string;
  flush(): string;
} {
  let state: "leading" | "in_think" | "in_fence_header" | "body" = "leading";
  let fenced = false;
  let pending = "";
  let tailHold = "";

  const emitBody = (chunk: string): string => {
    if (!chunk) return "";
    if (!fenced) return chunk;
    const combined = tailHold + chunk;
    const match = FENCE_HOLD_SUFFIX_RE.exec(combined);
    if (!match) {
      tailHold = "";
      return combined;
    }
    const emitLen = match.index;
    tailHold = combined.slice(emitLen);
    return combined.slice(0, emitLen);
  };

  return {
    push(delta: string): string {
      if (!delta) return "";
      if (state === "body") {
        return emitBody(delta);
      }
      pending += delta;
      let out = "";
      while (pending.length > 0) {
        if (state === "leading") {
          const trimmed = pending.trimStart();
          if (!trimmed) {
            // Pure leading whitespace: keep buffered until first non-space char arrives.
            break;
          }
          if (trimmed.startsWith("<think>")) {
            pending = trimmed.slice("<think>".length);
            state = "in_think";
            continue;
          }
          if ("<think>".startsWith(trimmed)) {
            break;
          }
          if (trimmed.startsWith("```")) {
            fenced = true;
            pending = trimmed.slice(3);
            state = "in_fence_header";
            continue;
          }
          if ("```".startsWith(trimmed)) {
            break;
          }
          // Confirmed clean output: flush original buffered text verbatim.
          state = "body";
          out += emitBody(pending);
          pending = "";
          break;
        }
        if (state === "in_think") {
          const closeIdx = pending.indexOf("</think>");
          if (closeIdx < 0) {
            // Keep only the tail that could be a partial `</think>` prefix.
            if (pending.length > 8) {
              pending = pending.slice(-8);
            }
            break;
          }
          pending = pending.slice(closeIdx + "</think>".length);
          state = "leading";
          continue;
        }
        if (state === "in_fence_header") {
          const nl = pending.indexOf("\n");
          if (nl < 0) break;
          pending = pending.slice(nl + 1);
          state = "body";
          out += emitBody(pending);
          pending = "";
          break;
        }
      }
      return out;
    },
    flush(): string {
      if (state === "leading" && pending) {
        const rest = pending;
        pending = "";
        state = "body";
        return rest;
      }
      if (state === "in_think" || state === "in_fence_header") {
        pending = "";
        return "";
      }
      if (!fenced || !tailHold) {
        const rest = tailHold;
        tailHold = "";
        return rest;
      }
      const rawTail = tailHold;
      tailHold = "";
      const trimmedEnd = rawTail.trimEnd();
      if (trimmedEnd.endsWith("```")) {
        const cut = trimmedEnd.lastIndexOf("```");
        return trimmedEnd.slice(0, cut).replace(/\r?\n$/, "");
      }
      return rawTail;
    },
  };
}

export interface IuiGeneratorUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export interface IuiGeneratorResult {
  readonly ok: boolean;
  readonly buffered: boolean;
  readonly bytes: number;
  readonly providerId?: string;
  readonly model?: string;
  readonly usage?: IuiGeneratorUsage;
  readonly error?: UiFailure;
}

export interface IuiModelResolverPort {
  resolveTierPlan(
    tier: "main",
    override?: TierModelBinding,
  ): { candidates: Array<{ providerId: string; modelId: string }> };
  buildModelStreamConfig(candidate: {
    providerId: string;
    modelId: string;
  }): LlmModelStreamConfig;
}

export interface IuiStreamEvent {
  readonly type: string;
  readonly delta?: string;
  readonly message?: {
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
    readonly usage?: {
      readonly input?: number;
      readonly output?: number;
      readonly totalTokens?: number;
    };
    readonly stopReason?: string;
  };
  readonly error?: unknown;
}

export type IuiStreamRunner = (req: {
  readonly systemPrompt: string;
  readonly userContent: string;
  readonly maxTokens: number;
  readonly signal: AbortSignal;
  readonly override?: TierModelBinding;
}) => Promise<{
  readonly providerId: string;
  readonly model: string;
  readonly modelMaxTokens?: number;
  readonly events: AsyncIterable<IuiStreamEvent>;
  readonly result?: () => Promise<IuiStreamEvent["message"] | undefined>;
}>;

function extractTextFromMessage(msg: IuiStreamEvent["message"]): {
  text: string;
  hasToolCall: boolean;
} {
  if (!msg || !Array.isArray(msg.content)) {
    return { text: "", hasToolCall: false };
  }
  let text = "";
  let hasToolCall = false;
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block.type === "toolCall" || block.type === "tool_use" || block.type === "function_call") {
      hasToolCall = true;
    }
  }
  return { text, hasToolCall };
}

function asFailure(
  stage: string,
  code: string | number,
  err: unknown,
  redact?: (s: string) => string,
): UiFailure {
  const safe = (s: string) => (redact ? redact(s) : s);
  if (err && typeof err === "object" && "stage" in err && "code" in err && "reason" in err) {
    const f = err as UiFailure;
    return {
      ...f,
      reason: safe(String(f.reason)),
    };
  }
  const extractText = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.message;
    if (value && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      for (const key of ["reason", "message", "errorMessage", "error"]) {
        const inner = rec[key];
        if (typeof inner === "string" && inner.trim()) return inner;
        if (inner && typeof inner === "object" && inner !== value) {
          const nested = extractText(inner);
          if (nested) return nested;
        }
      }
      try {
        return JSON.stringify(value);
      } catch {
        return "UI generation error";
      }
    }
    return String(value ?? "");
  };
  const msg = extractText(err) || "UI generation error";
  const rawCode =
    err && typeof err === "object" && "code" in err && (typeof (err as any).code === "string" || typeof (err as any).code === "number")
      ? (err as any).code
      : code;
  return { stage, code: rawCode, reason: safe(msg) };
}

export function createDefaultStreamRunner(models: IuiModelResolverPort): IuiStreamRunner {
  return async (req) => {
    let plan: { candidates: Array<{ providerId: string; modelId: string }> };
    try {
      plan = models.resolveTierPlan("main", req.override);
    } catch (err) {
      throw {
        stage: "ui.model.resolve",
        code: "E_UI_MODEL_UNAVAILABLE",
        reason: err instanceof Error ? err.message : String(err),
      } satisfies UiFailure;
    }
    const candidate = plan.candidates[0];
    if (!candidate) {
      throw {
        stage: "ui.model.resolve",
        code: "E_UI_MODEL_UNAVAILABLE",
        reason: "no main text model configured for Intelligent UI generation",
      } satisfies UiFailure;
    }
    let config: LlmModelStreamConfig;
    try {
      config = models.buildModelStreamConfig(candidate);
    } catch (err) {
      throw {
        stage: "ui.model.resolve",
        code: "E_UI_MODEL_UNAVAILABLE",
        reason: err instanceof Error ? err.message : String(err),
      } satisfies UiFailure;
    }
    const { modelsRegistry, providerId, model: modelId } = config;
    const modelObj = modelsRegistry.getModel(providerId, modelId);
    if (!modelObj) {
      throw {
        stage: "ui.model.resolve",
        code: "E_UI_MODEL_UNAVAILABLE",
        reason: `model "${providerId}/${modelId}" not registered`,
      } satisfies UiFailure;
    }
    let auth: Awaited<ReturnType<typeof modelsRegistry.getAuth>> | undefined;
    try {
      auth = await modelsRegistry.getAuth(modelObj, { signal: req.signal });
    } catch (err) {
      throw {
        stage: "ui.auth",
        code: "E_AUTH",
        reason: err instanceof Error ? err.message : String(err),
      } satisfies UiFailure;
    }
    if (!auth && !config.apiKey) {
      throw {
        stage: "ui.auth",
        code: "E_AUTH",
        reason: `missing credentials for "${providerId}/${modelId}"`,
      } satisfies UiFailure;
    }
    const modelMaxTokens =
      typeof (modelObj as { maxTokens?: unknown }).maxTokens === "number"
        ? ((modelObj as { maxTokens: number }).maxTokens)
        : undefined;
    const effectiveMaxTokens =
      modelMaxTokens && modelMaxTokens > 0
        ? Math.min(modelMaxTokens, req.maxTokens)
        : req.maxTokens;
    const authRecord = auth as { apiKey?: string; baseUrl?: string } | undefined;
    const supportsReasoning = Boolean((modelObj as { reasoning?: unknown }).reasoning);
    const eventStream = modelsRegistry.streamSimple(
      modelObj,
      {
        systemPrompt: req.systemPrompt,
        messages: [
          {
            role: "user",
            content: req.userContent,
            timestamp: Date.now(),
          },
        ],
      },
      {
        signal: req.signal,
        maxTokens: effectiveMaxTokens,
        ...(supportsReasoning ? { reasoning: "low" as const } : {}),
        ...(config.apiKey ? { apiKey: config.apiKey } : authRecord?.apiKey ? { apiKey: authRecord.apiKey } : {}),
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      } as any,
    );
    return {
      providerId,
      model: modelId,
      modelMaxTokens,
      events: eventStream as unknown as AsyncIterable<IuiStreamEvent>,
      result: () =>
        typeof eventStream.result === "function"
          ? (eventStream.result() as Promise<IuiStreamEvent["message"] | undefined>)
          : Promise.resolve(undefined),
    };
  };
}

/**
 * Runs a single standalone, tool-free text model stream into a `BoundedSourceLog`.
 * Never touches `task.steps`, Langfuse, conversation history, SQLite, clipboard, or voice pipelines.
 */
export async function runStandaloneUiGeneration(options: {
  readonly streamRunner: IuiStreamRunner;
  readonly log: BoundedSourceLog;
  readonly userContent: string;
  readonly signal: AbortSignal;
  readonly override?: TierModelBinding;
  readonly onDelta: (bytes: number) => void;
  readonly redact?: (text: string) => string;
  readonly idleTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly maxTokens?: number;
}): Promise<IuiGeneratorResult> {
  const idleMs = options.idleTimeoutMs ?? IUI_GENERATOR_IDLE_TIMEOUT_MS;
  const totalMs = options.totalTimeoutMs ?? IUI_GENERATOR_TOTAL_TIMEOUT_MS;
  const maxTokens = options.maxTokens ?? IUI_GENERATOR_MAX_TOKENS;

  const localAbort = new AbortController();
  let timedOutReason: "idle" | "total" | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOutReason = "idle";
      localAbort.abort();
    }, idleMs);
  };
  const onParentAbort = () => localAbort.abort();
  if (options.signal.aborted) {
    return {
      ok: false,
      buffered: false,
      bytes: options.log.bytes,
      error: { stage: "ui.stream", code: "E_CANCELLED", reason: "generation aborted" },
    };
  }
  options.signal.addEventListener("abort", onParentAbort, { once: true });
  totalTimer = setTimeout(() => {
    timedOutReason = "total";
    localAbort.abort();
  }, totalMs);
  armIdle();

  let providerId: string | undefined;
  let model: string | undefined;
  let sawTextDelta = false;
  let finalMessage: IuiStreamEvent["message"] | undefined;
  let streamError: unknown;
  let usage: IuiGeneratorUsage | undefined;
  const sanitizer = createUiSourceStreamSanitizer();

  try {
    const started = await options.streamRunner({
      systemPrompt: INTELLIGENT_UI_GENERATOR_SYSTEM_PROMPT,
      userContent: options.userContent,
      maxTokens,
      signal: localAbort.signal,
      override: options.override,
    });
    providerId = started.providerId;
    model = started.model;

    const iterator = started.events[Symbol.asyncIterator]();
    let rejectAbort: ((err: unknown) => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
      if (localAbort.signal.aborted) reject(new Error("aborted"));
      else localAbort.signal.addEventListener("abort", () => rejectAbort?.(new Error("aborted")), { once: true });
    });
    abortPromise.catch(() => {});

    while (true) {
      const nextP = iterator.next();
      nextP.catch(() => {});
      const step = await Promise.race([nextP, abortPromise]);
      if (step.done) break;
      armIdle();
      const ev = step.value;
      if (!ev || typeof ev !== "object") continue;

      if (
        ev.type === "thinking_start" ||
        ev.type === "thinking_delta" ||
        ev.type === "thinking_end"
      ) {
        continue;
      }
      if (
        ev.type === "toolcall_start" ||
        ev.type === "toolcall_delta" ||
        ev.type === "toolcall_end"
      ) {
        return {
          ok: false,
          buffered: false,
          bytes: options.log.bytes,
          providerId,
          model,
          error: {
            stage: "ui.stream",
            code: "E_PROTOCOL_ERROR",
            reason: "UI generator emitted disallowed tool call output",
          },
        };
      }
      if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta.length > 0) {
        sawTextDelta = true;
        const cleanDelta = sanitizer.push(ev.delta);
        if (cleanDelta.length > 0) {
          const appended = options.log.append(cleanDelta);
          if (!appended.ok) {
            return { ok: false, buffered: false, bytes: options.log.bytes, providerId, model, error: appended.error };
          }
          if (appended.added > 0) {
            options.onDelta(appended.bytes);
          }
        }
      } else if (ev.type === "done") {
        finalMessage = ev.message;
      } else if (ev.type === "error") {
        streamError = ev.error;
      }
    }

    if (streamError !== undefined) {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        error: asFailure("ui.stream", "E_STREAM_ERROR", streamError, options.redact),
      };
    }

    if (!finalMessage && started.result) {
      armIdle();
      finalMessage = await Promise.race([started.result(), abortPromise]);
    }
    if (!finalMessage) {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: {
          stage: "ui.stream",
          code: "E_INCOMPLETE_STREAM",
          reason: "UI generator stream ended without a terminal message",
        },
      };
    }

    if (finalMessage?.usage) {
      usage = {
        ...(typeof finalMessage.usage.input === "number" ? { inputTokens: finalMessage.usage.input } : {}),
        ...(typeof finalMessage.usage.output === "number" ? { outputTokens: finalMessage.usage.output } : {}),
        ...(typeof finalMessage.usage.totalTokens === "number" ? { totalTokens: finalMessage.usage.totalTokens } : {}),
      };
    }

    if (finalMessage?.stopReason === "aborted") {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: { stage: "ui.stream", code: "E_CANCELLED", reason: "provider aborted stream" },
      };
    }
    if (finalMessage?.stopReason === "length") {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: { stage: "ui.stream", code: "E_LIMIT_EXCEEDED", reason: "UI program hit token length limit" },
      };
    }
    if (finalMessage?.stopReason === "error") {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: { stage: "ui.stream", code: "E_STREAM_ERROR", reason: "provider reported stream error" },
      };
    }

    const extracted = extractTextFromMessage(finalMessage);
    if (extracted.hasToolCall) {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: {
          stage: "ui.stream",
          code: "E_PROTOCOL_ERROR",
          reason: "UI generator returned disallowed tool call block",
        },
      };
    }

    const cleanedFinalText = sanitizeUiSourceText(extracted.text);
    const buffered = !sawTextDelta && cleanedFinalText.length > 0;
    if (sawTextDelta && extracted.text.length === 0) {
      return {
        ok: false,
        buffered: false,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: {
          stage: "ui.stream",
          code: "E_STREAM_DIVERGED",
          reason: "final response text was empty after streamed text_delta chunks",
        },
      };
    }
    // Always verify cleaned terminal text against the streamed prefix (even when cleanedFinalText is empty),
    // and only commit any remaining deferred suffix via `check.suffix` so partial closing fences in the final
    // delta never cause false `E_STREAM_DIVERGED` or silently mask a diverged empty terminal payload.
    const check = options.log.matchesStreamedPrefix(cleanedFinalText);
    if (!check.ok) {
      return {
        ok: false,
        buffered,
        bytes: options.log.bytes,
        providerId,
        model,
        usage,
        error: {
          stage: "ui.stream",
          code: "E_STREAM_DIVERGED",
          reason: "final response text diverged from streamed text_delta prefix",
        },
      };
    }
    if (check.suffix.length > 0) {
      const appended = options.log.append(check.suffix);
      if (!appended.ok) {
        return { ok: false, buffered, bytes: options.log.bytes, providerId, model, usage, error: appended.error };
      }
      if (appended.added > 0) {
        options.onDelta(appended.bytes);
      }
    }

    const fin = options.log.finish();
    if (!fin.ok) {
      return { ok: false, buffered, bytes: options.log.bytes, providerId, model, usage, error: fin.error };
    }
    if (fin.bytes === 0) {
      return {
        ok: false,
        buffered,
        bytes: 0,
        providerId,
        model,
        usage,
        error: {
          stage: "ui.stream",
          code: "E_EMPTY_PANEL",
          reason: "UI generator produced empty output",
        },
      };
    }

    return { ok: true, buffered, bytes: fin.bytes, providerId, model, usage };
  } catch (err) {
    if (timedOutReason === "idle") {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        error: {
          stage: "ui.stream",
          code: "ETIMEDOUT",
          reason: `UI generator stream produced no events for ${idleMs}ms`,
        },
      };
    }
    if (timedOutReason === "total") {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        error: {
          stage: "ui.stream",
          code: "ETIMEDOUT",
          reason: `UI generator stream exceeded total timeout ${totalMs}ms`,
        },
      };
    }
    if (options.signal.aborted) {
      return {
        ok: false,
        buffered: !sawTextDelta,
        bytes: options.log.bytes,
        providerId,
        model,
        error: { stage: "ui.stream", code: "E_CANCELLED", reason: "generation cancelled" },
      };
    }
    return {
      ok: false,
      buffered: !sawTextDelta,
      bytes: options.log.bytes,
      providerId,
      model,
      error: asFailure("ui.stream", "E_STREAM_ERROR", err, options.redact),
    };
  } finally {
    clearTimers();
    options.signal.removeEventListener("abort", onParentAbort);
  }
}

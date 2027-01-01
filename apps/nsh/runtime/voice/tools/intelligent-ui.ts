import type { TraceContext } from "@super-looi/runtime/telemetry";
import {
  IUI_FACTS_MAX_CHARS,
  IUI_GOAL_MAX_CHARS,
  type IuiOrigin,
  type IuiPresentReceipt,
} from "../../intelligent-ui/protocol.js";

export interface IntelligentUiVoiceToolPort {
  isFaceActive(): boolean;
  present(
    origin: Extract<IuiOrigin, { kind: "voice" }>,
    callId: string,
    input: unknown,
    signal?: AbortSignal,
    options?: { readonly traceContext?: TraceContext },
  ): Promise<IuiPresentReceipt>;
  dismiss(
    origin: Extract<IuiOrigin, { kind: "voice" }>,
    reason?: string,
  ): { ok: true; dismissed: boolean };
  cancelByConnection(connectionId: string, reason?: string): void;
}

export interface IntelligentUiVoiceBinding {
  readonly port: IntelligentUiVoiceToolPort;
  readonly conversationId: string;
  readonly connectionId: string;
  readonly locale: () => "zh-CN" | "en-US";
  readonly providerId?: () => string;
  readonly turnId?: (callId?: string) => string;
  readonly traceContext?: (callId?: string) => TraceContext | undefined;
  readonly ingressSeq?: (callId?: string) => number | undefined;
  readonly turnFacts?: (callId?: string) => string | readonly string[] | undefined;
  readonly claimTurn?: (turnKey: string) => boolean;
  readonly getTurnOutcome?: (
    turnKey: string,
  ) => { readonly kind: "present" | "dismiss"; readonly promise: Promise<unknown> } | undefined;
  readonly setTurnOutcome?: (
    turnKey: string,
    outcome: { readonly kind: "present" | "dismiss"; readonly promise: Promise<unknown> },
  ) => void;
}

export type DeterministicPanelCommand =
  | { readonly kind: "close" }
  | { readonly kind: "open"; readonly goal: string };

const CLOSE_PANEL_RE =
  /^(?:请|帮我|麻烦)?(?:收起|关闭|关掉|关了|退出|隐藏)(?:交互|这个|当前)?(?:面板|界面|卡片)[。！!,.，\s]*$|^(?:回到|返回)(?:脸屏|表情屏|主屏)[。！!,.，\s]*$|^(?:close|dismiss|hide)\s+(?:the\s+)?(?:interactive\s+)?panel[.!,\s]*$|^back\s+to\s+face[.!,\s]*$/i;

const OPEN_PANEL_PATTERNS = [
  /^(?:请|帮我|麻烦)?打开交互面板[:：，,\s]*(.+)$/,
  /^(?:请|帮我|麻烦)?在屏幕上(?:做|画|展示|显示|生成)一个(?:交互面板)?[:：，,\s]*(.+)$/,
  /^(?:请|帮我|麻烦)?给我一个交互面板[:：，,\s]*(.+)$/,
  /^(?:please\s+)?show\s+an?\s+interactive\s+panel\s+(?:for|about|to)\s+(.+)$/i,
  /^(?:please\s+)?open\s+an?\s+interactive\s+panel\s+(?:for|about|to)\s+(.+)$/i,
  /^(?:please\s+)?create\s+an?\s+interactive\s+panel\s+(?:for|about|to)\s+(.+)$/i,
];

/**
 * Matches deterministic voice panel commands that must run ONLY after final
 * transcription + guard verification (never on partial/speculative ASR).
 */
export function matchDeterministicPanelCommand(utterance: string): DeterministicPanelCommand | null {
  const trimmed = utterance.trim();
  if (!trimmed) return null;
  if (CLOSE_PANEL_RE.test(trimmed)) {
    return { kind: "close" };
  }
  for (const re of OPEN_PANEL_PATTERNS) {
    const match = re.exec(trimmed);
    const goal = match?.[1]?.trim().replace(/[。！!,.，\s]+$/, "") ?? "";
    if (goal) {
      return { kind: "open", goal: goal.slice(0, IUI_GOAL_MAX_CHARS) };
    }
  }
  return null;
}

const FACT_EXTRA_KEYS = new Set(["items", "options", "details", "data", "context", "entries", "lines"]);
const MAX_FACT_FLATTEN_DEPTH = 6;
const MAX_FACT_FLATTEN_ITEMS = 64;
const MAX_FACT_FLATTEN_LINES = 64;

interface FactFlattenState {
  visited: number;
  lines: number;
  readonly active: WeakSet<object>;
}

function formatBoundedEntryValue(value: unknown, depth: number, state: FactFlattenState): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value !== "object") return "";
  if (depth >= MAX_FACT_FLATTEN_DEPTH || state.active.has(value)) return "";
  state.active.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (const item of value) {
        if (state.visited >= MAX_FACT_FLATTEN_ITEMS) break;
        state.visited += 1;
        const part = formatBoundedEntryValue(item, depth + 1, state);
        if (part) items.push(part);
      }
      return items.join(", ");
    }
    const entries: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (state.visited >= MAX_FACT_FLATTEN_ITEMS) break;
      state.visited += 1;
      const part = formatBoundedEntryValue(v, depth + 1, state);
      if (part) entries.push(`${k}=${part}`);
    }
    return entries.join(", ");
  } finally {
    state.active.delete(value);
  }
}

function flattenFactValue(
  value: unknown,
  prefix = "",
  depth = 0,
  state: FactFlattenState = { visited: 0, lines: 0, active: new WeakSet<object>() },
): string[] {
  if (value === null || value === undefined) return [];
  if (depth > MAX_FACT_FLATTEN_DEPTH || state.lines >= MAX_FACT_FLATTEN_LINES || state.visited >= MAX_FACT_FLATTEN_ITEMS) {
    return [];
  }
  state.visited += 1;
  if (typeof value === "string") {
    const out: string[] = [];
    for (const rawLine of value.replace(/\\n/g, "\n").split(/\r?\n/)) {
      if (state.lines >= MAX_FACT_FLATTEN_LINES) break;
      const line = rawLine.trim();
      if (!line) continue;
      state.lines += 1;
      out.push(prefix ? `${prefix}: ${line}` : line);
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    state.lines += 1;
    return [prefix ? `${prefix}: ${String(value)}` : String(value)];
  }
  if (typeof value !== "object") return [];
  if (state.active.has(value)) return [];
  state.active.add(value);
  try {
    if (Array.isArray(value)) {
      const out: string[] = [];
      for (const item of value) {
        if (state.lines >= MAX_FACT_FLATTEN_LINES || state.visited >= MAX_FACT_FLATTEN_ITEMS) break;
        if (item && typeof item === "object" && !Array.isArray(item)) {
          if (state.active.has(item)) continue;
          state.active.add(item);
          try {
            const parts: string[] = [];
            for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
              if (state.visited >= MAX_FACT_FLATTEN_ITEMS) break;
              state.visited += 1;
              const formatted = formatBoundedEntryValue(v, depth + 1, state);
              if (formatted) parts.push(`${k}: ${formatted}`);
            }
            if (parts.length > 0 && state.lines < MAX_FACT_FLATTEN_LINES) {
              state.lines += 1;
              out.push(prefix ? `${prefix}: ${parts.join(" | ")}` : parts.join(" | "));
            }
          } finally {
            state.active.delete(item);
          }
        } else {
          out.push(...flattenFactValue(item, prefix, depth + 1, state));
        }
      }
      return out;
    }
    const out: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (state.lines >= MAX_FACT_FLATTEN_LINES || state.visited >= MAX_FACT_FLATTEN_ITEMS) break;
      const nextPrefix = prefix ? `${prefix}.${k}` : k;
      out.push(...flattenFactValue(v, nextPrefix, depth + 1, state));
    }
    return out;
  } finally {
    state.active.delete(value);
  }
}

function truncateScalars(text: string, maxScalars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxScalars ? text : chars.slice(0, maxScalars).join("");
}

function joinBoundedFactLines(lines: readonly string[], maxScalars: number): string {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // Exact case-sensitive deduplication after whitespace normalization so case-sensitive URLs and IDs are preserved.
    const key = line.replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(line);
  }
  let out = "";
  for (const line of deduped) {
    const candidate = out ? `${out}\n${line}` : line;
    if (Array.from(candidate).length <= maxScalars) {
      out = candidate;
    } else if (!out) {
      out = truncateScalars(line, maxScalars);
      break;
    } else {
      break;
    }
  }
  return out;
}

/**
 * Normalizes voice tool arguments for `present_intelligent_ui` while maximizing fact fidelity:
 * - Flattens array/object `facts` and preserves structured extra fields (e.g. `items`/`options`/`details`)
 *   into newline-delimited fact lines rather than rejecting with `E_INVALID_FIELD`/`E_UNKNOWN_FIELD`.
 * - Preserves full text of overlong `goal` into `facts` before bounding `goal` to `IUI_GOAL_MAX_CHARS`.
 * - Merges any missing context lines from `fallbackFacts` without duplicating existing facts.
 */
export function normalizeVoicePresentArgs(
  rawArgs: Record<string, unknown>,
  fallbackFacts?: string | readonly string[],
): { readonly goal: string; readonly facts: string } {
  const rawGoal = typeof rawArgs.goal === "string" ? rawArgs.goal.trim() : "";
  const factLines: string[] = [];

  if (Array.from(rawGoal).length > IUI_GOAL_MAX_CHARS) {
    factLines.push(rawGoal);
  }
  const boundedGoal = truncateScalars(rawGoal, IUI_GOAL_MAX_CHARS).trim();

  if (rawArgs.facts !== undefined) {
    factLines.push(...flattenFactValue(rawArgs.facts));
  }
  for (const [k, v] of Object.entries(rawArgs)) {
    if (k === "goal" || k === "facts") continue;
    if (FACT_EXTRA_KEYS.has(k) || typeof v === "string" || typeof v === "number" || Array.isArray(v)) {
      factLines.push(...flattenFactValue(v, FACT_EXTRA_KEYS.has(k) ? "" : k));
    }
  }
  if (fallbackFacts !== undefined) {
    factLines.push(...flattenFactValue(fallbackFacts));
  }

  return {
    goal: boundedGoal,
    facts: joinBoundedFactLines(factLines, IUI_FACTS_MAX_CHARS),
  };
}

export function createVoiceIntelligentUiTools(binding: IntelligentUiVoiceBinding) {
  const makeOrigin = (callId: string): Extract<IuiOrigin, { kind: "voice" }> => {
    const seq = binding.ingressSeq?.(callId);
    return {
      kind: "voice",
      conversationId: binding.conversationId,
      connectionId: binding.connectionId,
      turnId: binding.turnId?.(callId) || callId || "voice_turn",
      providerId: binding.providerId?.() || "voice",
      ...(seq !== undefined ? { ingressSeq: seq } : {}),
    };
  };
  const fallbackTurnOutcomes = new Map<
    string,
    { readonly kind: "present" | "dismiss"; readonly promise: Promise<unknown> }
  >();
  const getOutcome = (key: string) =>
    binding.getTurnOutcome ? binding.getTurnOutcome(key) : fallbackTurnOutcomes.get(key);
  const setOutcome = (
    key: string,
    entry: { readonly kind: "present" | "dismiss"; readonly promise: Promise<unknown> },
  ) => {
    if (binding.setTurnOutcome) {
      binding.setTurnOutcome(key, entry);
      return;
    }
    fallbackTurnOutcomes.set(key, entry);
    while (fallbackTurnOutcomes.size > 64) {
      const oldest = fallbackTurnOutcomes.keys().next().value;
      if (oldest !== undefined) fallbackTurnOutcomes.delete(oldest);
    }
  };

  return [
    {
      schema: {
        name: "present_intelligent_ui",
        description:
          "Show a short interactive or QR-code handoff panel on the LOOI home screen when choosing options, tuning parameters, comparing items, or scanning an https:// link on another device is clearer than speaking. Copy ALL factual details (exact numbers, times, names, ranges, current states, options, and full https:// URLs) verbatim into facts. Returns immediately while the panel streams.",
        parameters: {
          type: "object" as const,
          properties: {
            goal: {
              type: "string",
              description: `Short goal for the panel (1..${IUI_GOAL_MAX_CHARS} chars).`,
            },
            facts: {
              type: "string",
              description: `Verbatim factual lines the panel needs (one fact per line, max ${IUI_FACTS_MAX_CHARS} chars). Preserve every number, time, range, option, status, and https:// URL without summarizing or omitting. Never include code or JSX.`,
            },
          },
          required: ["goal", "facts"],
          additionalProperties: false as const,
        },
      },
      execute: async (args: Record<string, unknown>, callId: string, signal?: AbortSignal) => {
        const origin = makeOrigin(callId);
        const turnKey = `${origin.connectionId}:${origin.turnId}`;
        const existing = getOutcome(turnKey);
        if (existing) {
          if (existing.kind === "dismiss") {
            return {
              status: "failed",
              error: {
                stage: "ui.admit",
                code: "E_TURN_DISMISSED",
                reason: "panel was already dismissed in this turn",
              },
            };
          }
          return await existing.promise;
        }
        if (binding.claimTurn && !binding.claimTurn(turnKey)) {
          return {
            status: "failed",
            error: {
              stage: "ui.admit",
              code: "E_DUPLICATE_TURN_COMMAND",
              reason: "a panel command was already handled for this turn",
            },
          };
        }
        const traceContext = binding.traceContext?.(callId);
        const normalizedArgs = normalizeVoicePresentArgs(args, binding.turnFacts?.(callId));
        const promise = binding.port.present(
          origin,
          callId || `${origin.turnId}:present`,
          normalizedArgs,
          signal,
          traceContext ? { traceContext } : undefined,
        );
        setOutcome(turnKey, { kind: "present", promise });
        return await promise;
      },
    },
    {
      schema: {
        name: "dismiss_intelligent_ui",
        description: "Dismiss the active interactive panel belonging to the current voice connection.",
        parameters: {
          type: "object" as const,
          properties: {
            reason: {
              type: "string",
              description: "Optional short reason for closing the panel.",
            },
          },
          required: [],
          additionalProperties: false as const,
        },
      },
      execute: async (args: Record<string, unknown>, callId: string) => {
        const origin = makeOrigin(callId);
        const turnKey = `${origin.connectionId}:${origin.turnId}`;
        const existing = getOutcome(turnKey);
        if (existing?.kind === "dismiss") {
          return await existing.promise;
        }
        const reason =
          typeof args.reason === "string" && args.reason.trim()
            ? args.reason.trim()
            : "voice_dismiss";
        const promise = Promise.resolve(binding.port.dismiss(origin, reason));
        setOutcome(turnKey, { kind: "dismiss", promise });
        return await promise;
      },
    },
  ];
}

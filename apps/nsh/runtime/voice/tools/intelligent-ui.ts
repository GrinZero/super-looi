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
          "Show a short interactive or QR-code handoff panel on the LOOI home screen when choosing options or scanning an https:// link on another device is clearer than speaking. Returns immediately while the panel streams.",
        parameters: {
          type: "object" as const,
          properties: {
            goal: {
              type: "string",
              description: `Short goal for the panel (1..${IUI_GOAL_MAX_CHARS} chars).`,
            },
            facts: {
              type: "string",
              description: `Plain factual lines the panel needs (max ${IUI_FACTS_MAX_CHARS} chars). Never include code or JSX.`,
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
        const promise = binding.port.present(
          origin,
          callId || `${origin.turnId}:present`,
          args,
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

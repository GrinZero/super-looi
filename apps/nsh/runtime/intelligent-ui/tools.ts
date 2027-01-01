import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import type { TierModelBinding } from "@super-looi/runtime/agent";
import type { TraceContext } from "@super-looi/runtime/telemetry";
import {
  IUI_FACTS_MAX_CHARS,
  IUI_GOAL_MAX_CHARS,
  validatePresentInput,
  type IuiOrigin,
  type IuiPresentReceipt,
} from "./protocol.js";

export const PRESENT_INTELLIGENT_UI_TOOL = "present_intelligent_ui";
export const DISMISS_INTELLIGENT_UI_TOOL = "dismiss_intelligent_ui";

export const PRESENT_INTELLIGENT_UI_PARAMETERS = obj(
  {
    goal: str({
      minLength: 1,
      maxLength: IUI_GOAL_MAX_CHARS,
      description: "Concise goal for the interactive home-screen panel.",
    }),
    facts: str({
      maxLength: IUI_FACTS_MAX_CHARS,
      description: "Known facts from the current turn, one per line. Use empty string if none.",
    }),
  },
  { open: false },
);

export const DISMISS_INTELLIGENT_UI_PARAMETERS = obj(
  {},
  { open: false },
);

export interface IntelligentUiTextToolPort {
  present(
    origin: IuiOrigin,
    callId: string,
    input: { goal: string; facts: string },
    signal?: AbortSignal,
    options?: {
      readonly override?: TierModelBinding;
      readonly allow?: Array<"facts.summary">;
      readonly traceContext?: TraceContext;
    },
  ): Promise<IuiPresentReceipt>;
  dismissForOrigin(origin: IuiOrigin, reason: string): { ok: true; dismissed: boolean };
}

function formatReceipt(receipt: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
    details: receipt,
  };
}

/**
 * Builds the root-only Pi `present_intelligent_ui` tool for foreground text tasks.
 * Never added to `combinedAdditionalTools`, subtasks, isolated tasks, schedules, or the UI generator itself.
 */
export function createPresentIntelligentUiPiTool(
  port: IntelligentUiTextToolPort,
  origin: IuiOrigin,
  options?: { readonly override?: TierModelBinding; readonly traceContext?: TraceContext },
): AgentTool<typeof PRESENT_INTELLIGENT_UI_PARAMETERS> {
  return {
    name: PRESENT_INTELLIGENT_UI_TOOL,
    label: "Present Intelligent UI",
    description:
      "Show a temporary interactive or QR-code handoff panel on the landscape home screen for tuning parameters, comparing options, quick calculations, or scanning an https:// URL on another device for authorization/login/console access. Returns immediately with status=preparing; briefly tell the user what you are preparing.",
    parameters: PRESENT_INTELLIGENT_UI_PARAMETERS,
    async execute(toolCallId, params, signal) {
      const validated = validatePresentInput(params);
      if (!validated.ok) {
        return formatReceipt({ status: "failed", error: validated.error });
      }
      const receipt = await port.present(origin, toolCallId, validated.value, signal, options);
      return formatReceipt(receipt);
    },
  };
}

/** Builds the root-only Pi `dismiss_intelligent_ui` tool. */
export function createDismissIntelligentUiPiTool(
  port: IntelligentUiTextToolPort,
  origin: IuiOrigin,
): AgentTool<typeof DISMISS_INTELLIGENT_UI_PARAMETERS> {
  return {
    name: DISMISS_INTELLIGENT_UI_TOOL,
    label: "Dismiss Intelligent UI",
    description: "Dismiss the currently open Intelligent UI panel for this session.",
    parameters: DISMISS_INTELLIGENT_UI_PARAMETERS,
    async execute() {
      const receipt = port.dismissForOrigin(origin, "tool_dismiss");
      return formatReceipt(receipt);
    },
  };
}

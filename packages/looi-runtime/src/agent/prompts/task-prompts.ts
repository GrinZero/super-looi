import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import {
  acknowledgementLanguage,
  conversationLanguageInstructions,
  type ConversationLanguage,
} from "./conversation-language.js";

export const DEFAULT_TASK_ASSISTANT_SYSTEM_PROMPT =
  "You are Super LOOI's personal AI companion and task assistant. Before concluding that a capability, plugin, repository, or file is unavailable, inspect the injected runtime plugin status summary, read relevant SKILL.md instructions in <available_skills> using read, search deferred tools via tool_search, and run safe read-only checks. Report real tool or failure details (stage, code, reason) transparently without fabricating output, do not start unmanaged background jobs, and match response depth to what the user needs.";

export const VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE = [
  "Multi-step completion discipline: execute every step requested by the user before concluding.",
  "Verify empty filtered queries: if a read-only query with narrow filters returns no results, broaden the query conditions once to verify before concluding nothing exists.",
  "Preserve user time expressions: when creating tasks or to-dos with a user-specified relative time expression, retain the original wording for clarity.",
  "Truthful stop boundary: only stop without executing a requested action when a tool explicitly returns an error or status=waiting_user_approval; report the exact stage/code/reason or approval requirement instead of claiming completion.",
].join("\n");

export interface AgentTurnPromptInput {
  prompt: string;
  mode?: "voice" | "text";
  defaultLanguage?: ConversationLanguage;
  restoredMessages?: AgentMessage[];
  baseSystemPrompt?: string;
  webSearchEnabled?: boolean;
}

export interface AgentTurnPrompts {
  systemPrompt: string;
  userPrompt: string;
  acknowledgement?: ConversationLanguage;
}

/**
 * Computes the dynamic per-turn system instructions (hosted search notice, language continuity,
 * and voice brevity constraint) without flattening or duplicating the base system prompt sections.
 */
export function buildAgentTurnSystemAddendum(
  input: Omit<AgentTurnPromptInput, "baseSystemPrompt">,
): { addendum: string; acknowledgement?: ConversationLanguage } {
  const defaultLanguage = input.defaultLanguage ?? "zh-CN";
  const previousAssistant = [...(input.restoredMessages ?? [])]
    .reverse()
    .find((message) => message.role === "assistant");
  const acknowledgement = acknowledgementLanguage(
    input.prompt,
    previousAssistant?.role === "assistant"
      ? contentText(previousAssistant.content)
      : "",
    defaultLanguage,
  );
  const parts = [
    ...(input.webSearchEnabled
      ? [
          "OpenAI's built-in web_search tool is available. Use it for explicit web searches and questions needing current information. Cite the sources in your answer.",
        ]
      : []),
    conversationLanguageInstructions(defaultLanguage),
    ...(acknowledgement
      ? [
          `For this acknowledgement, reply only in ${acknowledgement === "en-US" ? "English" : "Simplified Chinese"}. This maintains the preceding conversation language.`,
        ]
      : []),
    ...(input.mode === "voice"
      ? [
          VOICE_DELEGATED_TASK_EXECUTION_GUIDANCE,
          "Keep the final answer brief and natural for speech.",
        ]
      : []),
  ];
  return {
    addendum: parts.join("\n").trim(),
    acknowledgement,
  };
}

/**
 * Assembles the system prompt and user turn prompt for an Agent task run,
 * enforcing language continuity on short acknowledgements and brevity in voice mode.
 */
export function buildAgentTurnPrompts(
  input: AgentTurnPromptInput,
): AgentTurnPrompts {
  const defaultLanguage = input.defaultLanguage ?? "zh-CN";
  const { addendum, acknowledgement } = buildAgentTurnSystemAddendum(input);
  const baseSystem =
    input.baseSystemPrompt ?? DEFAULT_TASK_ASSISTANT_SYSTEM_PROMPT;
  const systemPrompt = addendum ? `${baseSystem}\n${addendum}` : baseSystem;

  const modePrefix =
    input.mode === "voice"
      ? "Keep the final answer brief and natural for speech, following the conversation reply language.\n"
      : "";
  const rawUserPrompt = `${modePrefix}${input.prompt}`;
  const userPrompt = acknowledgement
    ? `${rawUserPrompt}\n\nReply in ${acknowledgement === "en-US" ? "English" : "Simplified Chinese"}, continuing the conversation’s language.`
    : rawUserPrompt;

  return {
    systemPrompt,
    userPrompt,
    acknowledgement,
  };
}

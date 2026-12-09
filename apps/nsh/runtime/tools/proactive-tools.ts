import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type {
  ProactiveCategory,
  ProactiveDecisionResult,
  ProactiveEvent,
  ProactiveUrgency,
} from "@super-looi/runtime/proactive";
import type { TraceContext } from "@super-looi/runtime/telemetry";

const proposeAnnouncementParams = obj({
  title: str({ description: "Short topic title for the announcement." }),
  summary: str({ description: "Key factual finding or update to report." }),
  spokenText: opt(
    str({
      description:
        "Optional concise natural spoken sentence (<= 55 Chinese chars or <= 24 English words, no Markdown/URLs).",
    }),
  ),
  category: opt(
    oneOf(
      ["reminder", "task_result", "incoming_message", "alert", "approval_needed", "status_update"],
      { description: "Category of the event." },
    ),
  ),
  urgency: opt(
    oneOf(["critical", "high", "normal", "low"], {
      description: "Urgency hint. Reserve 'critical' strictly for emergencies or active outages.",
    }),
  ),
  followUpExpected: opt(
    bool({
      description:
        "Set true if the user is likely to reply or confirm immediately by voice after hearing this.",
    }),
  ),
  dedupeKey: opt(str({ description: "Optional stable key to prevent repeated spoken reminders." })),
});

export interface ProactiveToolsHost {
  readonly submit: (event: ProactiveEvent) => Promise<ProactiveDecisionResult>;
  readonly taskId: string;
  readonly sessionId?: string;
  readonly traceContext?: TraceContext;
}

/**
 * Exposes `propose_announcement` to background Agent tasks so they can proactively
 * notify the foreground user through the unified `ProactiveAnnouncer` attention gate.
 */
export function createProactiveTools(host: ProactiveToolsHost): AgentTool<any>[] {
  const tool: AgentTool<typeof proposeAnnouncementParams> = {
    name: "propose_announcement",
    label: "Propose Foreground Announcement",
    description:
      "Propose a proactive foreground voice/visual announcement to the user via the host attention arbiter. " +
      "Use for important background findings, completed delegated work, or urgent alerts; " +
      "quiet hours, exclusive stages, and salience rules are automatically enforced.",
    parameters: proposeAnnouncementParams,
    executionMode: "sequential",
    execute: async (_callId, input) => {
      const result = await host.submit({
        id: `agent_announce_${randomUUID()}`,
        source: "agent_task",
        category: (input.category ?? "task_result") as ProactiveCategory,
        contract: "rule_watch",
        title: input.title.trim(),
        rawSummary: input.summary.trim(),
        ...(input.spokenText?.trim() ? { spokenCandidate: input.spokenText.trim() } : {}),
        ...(input.urgency ? { urgencyHint: input.urgency as ProactiveUrgency } : {}),
        ...(typeof input.followUpExpected === "boolean"
          ? { followUpExpected: input.followUpExpected }
          : {}),
        ...(input.dedupeKey?.trim() ? { dedupeKey: input.dedupeKey.trim() } : {}),
        taskId: host.taskId,
        ...(host.sessionId ? { sessionId: host.sessionId } : {}),
        ...(host.traceContext ? { traceContext: host.traceContext } : {}),
      });
      const payload = {
        action: result.action,
        spoken: result.spoken,
        channel: result.channel,
        reason: result.reason,
        ...(result.suppressedReason ? { suppressedReason: result.suppressedReason } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  };
  return [tool];
}

import type { HostParams, PluginEvents } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import { extractBridgeError, type MacTaskNotification, type MacTaskStatus } from "./generated/protocol.js";

type AgentEvent = PluginEvents["agent.status.changed"];

function notificationStatus(event: AgentEvent): MacTaskStatus | undefined {
  // Child activity can change the combined state after the main turn has ended.
  const state = event.mainAgent?.state ?? event.state;
  if (state === "blocked" || state === "waiting") return "needs_input";
  if (state !== "done") return undefined;
  const outcome = event.mainAgent?.outcome;
  if (outcome === "failure") return "failed";
  if (outcome === "success") return "completed";
  return undefined;
}

async function lookupAgent(orca: OrcaWorkerApi, event: AgentEvent) {
  if (!event.terminalId && !event.sessionId) return;
  // Host API 1.10 introduced workspace selection. Older hosts only list the focused workspace.
  const params = orca.api.minor >= 10 && event.workspaceListId
    ? { workspaceId: event.workspaceListId }
    : undefined;
  try {
    const { agents } = await orca.host.call("agents.list", params as HostParams<"agents.list">);
    return agents.find((item) => event.sessionId && item.sessionId
      ? item.sessionId === event.sessionId
      : item.terminalId === event.terminalId);
  } catch (error) {
    const err = extractBridgeError(error, "orca.agents.list", "ERR_AGENTS_LIST");
    orca.log(`task title lookup failed: [${err.stage} ${err.code}] ${err.reason}`);
  }
}

export class TaskNotifications {
  private readonly turns = new Map<string, {
    key: string;
    agent?: ReturnType<typeof lookupAgent>;
  }>();

  clear(): void {
    this.turns.clear();
  }

  async fromAgent(orca: OrcaWorkerApi, event: AgentEvent): Promise<MacTaskNotification | undefined> {
    const status = notificationStatus(event);
    const taskId = event.sessionId || event.terminalId || event.paneKey;
    const state = event.mainAgent?.state ?? event.state;
    const key = `${status ?? state}:${event.mainAgent?.stateStartedAt ?? ""}`;
    const previous = this.turns.get(event.paneKey);
    if (previous?.key === key) return;

    // Orca clears task.title on completion. Capture the lookup before the next turn
    // can replace the pane's entry, even if the host hasn't answered yet.
    const lookup = state === "working" || (status === "needs_input" && !previous?.agent)
      ? lookupAgent(orca, event)
      : previous?.agent;
    this.turns.set(event.paneKey, { key, agent: state === "done" ? undefined : lookup });
    if (this.turns.size > 256) this.turns.delete(this.turns.keys().next().value!);
    if (!status) return;

    const agent = await (lookup ?? lookupAgent(orca, event));
    const label = event.title?.trim() || agent?.title?.trim();
    const taskTitle = lookup ? agent?.task?.title.trim() : undefined;
    const title = taskTitle || label || agent?.agent || "Orca";
    const summary = label && label !== title ? label.replace(/\s+/g, " ") : "";
    return {
      taskId,
      title: title.replace(/\s+/g, " ").slice(0, 160),
      status,
      summary: summary.slice(0, 1024),
      timestamp: event.receivedAt,
    };
  }
}

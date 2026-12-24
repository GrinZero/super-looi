import type { PluginEvents } from "orca/host";
import type { OrcaWorkerApi } from "orca/worker";
import type { MacTaskNotification, MacTaskStatus } from "./generated/protocol.js";

type AgentEvent = PluginEvents["agent.status.changed"];

function notificationStatus(event: AgentEvent): MacTaskStatus | undefined {
  // Child activity can change the combined state after the main turn has ended.
  const state = event.mainAgent?.state ?? event.state;
  if (state === "blocked" || state === "waiting") return "needs_input";
  if (state !== "done") return undefined;
  const outcome = event.mainAgent?.outcome;
  if (outcome === "failure") return "failed";
  if (!outcome || outcome === "success") return "completed";
  return undefined;
}

export class TaskNotifications {
  private readonly lastTurn = new Map<string, string>();

  async fromAgent(orca: OrcaWorkerApi, event: AgentEvent): Promise<MacTaskNotification | undefined> {
    const status = notificationStatus(event);
    const taskId = event.sessionId || event.terminalId || event.paneKey;
    if (!status) {
      this.lastTurn.delete(taskId);
      return;
    }
    const turn = `${status}:${event.mainAgent?.stateStartedAt ?? ""}`;
    if (this.lastTurn.get(taskId) === turn) return;
    this.lastTurn.set(taskId, turn);
    if (this.lastTurn.size > 256) this.lastTurn.delete(this.lastTurn.keys().next().value!);

    // The event carries a pane label. Only agents.list has the dispatched task title.
    const workspaceId = event.workspaceListId ?? event.workspaceId;
    const list = event.terminalId || event.sessionId
      ? await orca.host.call("agents.list", workspaceId ? { workspaceId } : undefined).catch(() => null)
      : null;
    if (this.lastTurn.get(taskId) !== turn) return;
    const agent = list?.agents.find((item) => event.sessionId
      ? item.sessionId === event.sessionId
      : item.terminalId === event.terminalId);
    const label = event.title?.trim() || agent?.title?.trim();
    const title = agent?.task?.title.trim() || label || agent?.agent || "Orca";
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

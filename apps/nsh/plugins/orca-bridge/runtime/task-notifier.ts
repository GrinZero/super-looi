import { randomUUID } from "node:crypto";
import { extractBridgeError, type MacTaskNotification } from "@super-looi/orca-bridge-protocol";
import type { FaceLease, PluginContext } from "../../../runtime/plugins/contracts.js";
import { countTaskStatuses, type OrcaBridgePluginState } from "../contracts.js";

const MERGE_MS = 1200;
const MIN_INTERVAL_MS = 6000;
const BANNER_MS = 4500;
const expressions = { completed: "happy_squint", failed: "confused", needs_input: "approval_ask" } as const;

function spokenResult(tasks: readonly MacTaskNotification[]): string {
  if (tasks.length === 1) {
    const task = tasks[0];
    const title = Array.from(task.title.replace(/\s+/g, " ").trim()).slice(0, 24).join("");
    const result = {
      completed: "完成了",
      failed: "执行失败了，需要你看一下",
      needs_input: "需要你确认一下",
    };
    return `Orca 里的「${title}」${result[task.status]}。`;
  }
  const counts = countTaskStatuses(tasks);
  const parts = [
    counts.completed && `${counts.completed} 项已完成`,
    counts.failed && `${counts.failed} 项失败`,
    counts.needs_input && `${counts.needs_input} 项等你确认`,
  ];
  return `Orca 有 ${tasks.length} 个任务更新，${parts.filter(Boolean).join("，")}。`;
}

export class TaskNotifier {
  private foreground = true;
  private readonly pending = new Map<string, MacTaskNotification>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private hideTimer?: ReturnType<typeof setTimeout>;
  private nextAllowedAt = 0;
  private face?: FaceLease;
  private speech?: { controller: AbortController; tasks: readonly MacTaskNotification[] };

  constructor(private readonly ctx: PluginContext<OrcaBridgePluginState>) {
    ctx.scope.onDispose(() => this.clear());
  }

  receive(task: MacTaskNotification): void {
    const { notifications, connectionState } = this.ctx.getState();
    if (!this.foreground || connectionState !== "connected" || notifications.mode === "off") return;
    const previous = this.pending.get(task.taskId);
    if (previous && previous.timestamp > task.timestamp) return;
    if (!notifications[task.status]) {
      this.pending.delete(task.taskId);
      return;
    }
    this.pending.set(task.taskId, task);
    this.schedule();
  }

  private schedule(): void {
    if (this.flushTimer || !this.pending.size) return;
    // A fixed window lets sustained bursts drain without postponing the first notice.
    this.flushTimer = setTimeout(() => this.flush(), Math.max(MERGE_MS, this.nextAllowedAt - Date.now()));
  }

  private flush(): void {
    this.flushTimer = undefined;
    const { notifications } = this.ctx.getState();
    // In voice-only mode keep merging while the last notice waits for an idle turn.
    if (this.speech && notifications.mode === "voice") return;
    const tasks = [...this.pending.values()].filter((task) => notifications[task.status]);
    this.pending.clear();
    if (!tasks.length || !this.foreground || !this.ctx.scope.active || notifications.mode === "off") return;
    this.nextAllowedAt = Date.now() + MIN_INTERVAL_MS;
    if (notifications.mode !== "voice") {
      const taskBanner = { tasks, expiresAt: Date.now() + BANNER_MS };
      this.ctx.setState((prev) => ({ ...prev, taskBanner }));
      this.hideTimer = setTimeout(() => this.hide(), BANNER_MS);
      const counts = countTaskStatuses(tasks);
      const status = counts.failed ? "failed" : counts.needs_input ? "needs_input" : "completed";
      this.face ??= this.ctx.face?.acquireLease("background_ambient", this.ctx.scope);
      this.face?.setExpression(expressions[status]);
    }
    if (notifications.mode !== "screen" && !this.speech) void this.speak(tasks);
  }

  private async speak(tasks: readonly MacTaskNotification[]): Promise<void> {
    const ai = this.ctx.ai;
    if (!ai?.proposeAnnouncement || ai.isQuietHoursNow()) return;
    const controller = new AbortController();
    this.speech = { controller, tasks };
    try {
      const text = spokenResult(tasks);
      const receipt = await ai.proposeAnnouncement({
        id: `orca_task_${randomUUID()}`,
        category: "task_result",
        contract: "user_explicit",
        title: "Orca",
        rawSummary: text,
        spokenCandidate: text,
        followUpExpected: false,
        voiceOnly: true,
        verbatim: true,
        signal: controller.signal,
      });
      if (!controller.signal.aborted && receipt.error) {
        this.ctx.setLastError(receipt.error);
      } else if (!controller.signal.aborted && !receipt.spoken && receipt.action === "speak_now") {
        this.ctx.setLastError({ stage: "orca_bridge.notify.speak", reason: receipt.suppressedReason ?? receipt.reason });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.ctx.setLastError(extractBridgeError(error, "orca_bridge.notify.speak", "ERR_TASK_SPEECH"));
      }
    } finally {
      if (this.speech?.controller === controller) {
        this.speech = undefined;
        this.schedule();
      }
    }
  }

  private hide(): void {
    clearTimeout(this.hideTimer);
    this.face?.setExpression(null);
    if (this.ctx.scope.active && this.ctx.getState().taskBanner) {
      this.ctx.setState((prev) => ({ ...prev, taskBanner: undefined }));
    }
  }

  settingsChanged(): void {
    const { notifications, taskBanner } = this.ctx.getState();
    if (notifications.mode === "off") return this.clear();
    if (notifications.mode === "voice" || taskBanner?.tasks.some((task) => !notifications[task.status])) {
      this.hide();
    }
    for (const [id, task] of this.pending) {
      if (!notifications[task.status]) this.pending.delete(id);
    }
    if (notifications.mode === "screen" || this.speech?.tasks.some((task) => !notifications[task.status])) {
      this.speech?.controller.abort();
      this.speech = undefined;
    }
    this.schedule();
  }

  setForeground(active: boolean): void {
    this.foreground = active;
    if (!active) this.clear();
  }

  clear(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.pending.clear();
    this.nextAllowedAt = 0;
    this.speech?.controller.abort();
    this.speech = undefined;
    this.hide();
  }
}

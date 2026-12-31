import { randomUUID } from "node:crypto";
import { extractBridgeError, type MacTaskNotification } from "@super-looi/orca-bridge-protocol";
import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import {
  countTaskStatuses,
  primaryTaskStatus,
  type OrcaBridgePluginState,
  type TaskBanner,
  type TaskBannerDecision,
  type TaskDecisionAction,
  type TaskDecisionError,
} from "../contracts.js";

const MERGE_MS = 1200;
const MIN_INTERVAL_MS = 4500;
const STANDARD_BANNER_MS = 7500;
const ATTENTION_BANNER_MS = 14000;
const POST_SPEECH_HOLD_MS = 4000;
const SILENT_LOG_CONFIDENCE_THRESHOLD = 0.72;
const MAX_RECENT_ALERTS = 8;

interface RecentAlertSummary {
  readonly tasks: readonly string[];
  readonly status: string;
  readonly action: TaskDecisionAction;
  readonly at: number;
}

export function buildSpokenTaskSummary(tasks: readonly MacTaskNotification[]): string {
  if (tasks.length === 1) {
    const task = tasks[0]!;
    const title = Array.from(task.title.replace(/\s+/g, " ").trim()).slice(0, 28).join("");
    const result = {
      completed: "已经完成了",
      failed: "执行失败了，需要你看一下",
      needs_input: "正在等你确认",
    };
    return `Orca 里的「${title}」${result[task.status]}。`;
  }
  const counts = countTaskStatuses(tasks);
  const parts = [
    counts.needs_input && `${counts.needs_input} 项等你确认`,
    counts.failed && `${counts.failed} 项失败`,
    counts.completed && `${counts.completed} 项已完成`,
  ].filter(Boolean);
  return `Orca 有 ${tasks.length} 条任务更新，${parts.join("，")}。`;
}

function bannerDurationFor(tasks: readonly MacTaskNotification[]): number {
  const status = primaryTaskStatus(tasks);
  return status === "completed" ? STANDARD_BANNER_MS : ATTENTION_BANNER_MS;
}

function isUnconfiguredDecisionError(error: TaskDecisionError): boolean {
  return (
    error.code === "ERR_DECISION_UNCONFIGURED" ||
    error.code === "ERR_DECISION_BRIDGE_UNAVAILABLE" ||
    error.stage === "decision.configuration"
  );
}

function formatDecisionError(error: TaskDecisionError): string {
  return `[stage=${error.stage}${error.code === undefined ? "" : ` code=${error.code}`}] ${error.reason}`;
}

/**
 * Coordinates Orca desktop task notifications without ever altering LOOI's face expression.
 * Uses the host Decision API (`ctx.ai.decide`) in smart mode to judge voice interruption value,
 * falls back transparently to `ProactiveAnnouncer` when Decision API is unconfigured or errors,
 * and supports manual on-demand speech, speech interruption, and instant banner dismissal.
 */
export class TaskNotifier {
  private foreground = true;
  private readonly pending = new Map<string, MacTaskNotification>();
  private readonly recentAlerts: RecentAlertSummary[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private hideTimer?: ReturnType<typeof setTimeout>;
  private nextAllowedAt = 0;
  private generation = 0;
  private pendingEvaluating?: {
    readonly bannerId: string;
    readonly tasks: readonly MacTaskNotification[];
    readonly createdAt: number;
    readonly spokenText: string;
  };
  private speech?: {
    readonly bannerId: string;
    readonly controller: AbortController;
  };

  constructor(private readonly ctx: PluginContext<OrcaBridgePluginState>) {
    ctx.scope.onDispose(() => this.clear());
  }

  receive(task: MacTaskNotification): void {
    const { notifications, connectionState } = this.ctx.getState();
    if (!this.foreground || connectionState !== "connected" || notifications.mode === "off") return;
    const previous = this.pending.get(task.taskId);
    if (previous && previous.timestamp > task.timestamp) return;
    this.pending.set(task.taskId, task);
    this.schedule();
  }

  dismiss(): void {
    this.generation += 1;
    this.abortSpeech();
    this.hide();
  }

  speakCurrent(): void {
    const banner = this.ctx.getState().taskBanner;
    if (!banner || !banner.tasks.length || !this.foreground || !this.ctx.scope.active) return;
    if (this.speech?.bannerId === banner.id) return;
    // Cancel any in-flight Decision API evaluation so it cannot double-deliver speech later.
    this.generation += 1;
    this.pendingEvaluating = undefined;
    this.abortSpeech();
    clearTimeout(this.hideTimer);
    this.hideTimer = undefined;

    const spokenText = banner.spokenText || buildSpokenTaskSummary(banner.tasks);
    const decision: TaskBannerDecision = banner.decision ?? {
      source: "manual_speak",
      action: "speak_now",
      followUpExpected: primaryTaskStatus(banner.tasks) !== "completed",
      reason: "手动触发语音播报",
      decidedAt: Date.now(),
    };
    this.patchBanner(banner.id, (prev) => ({
      ...prev,
      speechPhase: "speaking",
      spokenText,
      speechError: undefined,
      decision,
    }));
    void this.deliverSpeech({
      bannerId: banner.id,
      tasks: banner.tasks,
      spokenText,
      contract: "user_explicit",
      followUpExpected: decision.followUpExpected,
      decision,
    });
  }

  stopSpeech(): void {
    const active = this.speech;
    if (!active) return;
    this.abortSpeech();
    const banner = this.ctx.getState().taskBanner;
    if (banner && banner.id === active.bannerId) {
      this.patchBanner(banner.id, (prev) => ({
        ...prev,
        speechPhase: "idle",
      }));
      this.armHideTimer(banner.id, Math.max(POST_SPEECH_HOLD_MS, banner.expiresAt - Date.now()));
    }
  }

  settingsChanged(): void {
    const { notifications } = this.ctx.getState();
    if (notifications.mode === "off") {
      this.clear();
      return;
    }
    if (notifications.mode === "silent") {
      this.generation += 1;
      this.abortSpeech();
      const inFlight = this.pendingEvaluating;
      this.pendingEvaluating = undefined;
      const banner = this.ctx.getState().taskBanner;
      if (banner && (banner.speechPhase === "evaluating" || banner.speechPhase === "speaking")) {
        this.patchBanner(banner.id, (prev) => ({
          ...prev,
          speechPhase: "idle",
        }));
        this.armHideTimer(banner.id, bannerDurationFor(banner.tasks));
      } else if (!banner && inFlight && this.foreground && this.ctx.scope.active) {
        const now = Date.now();
        const durationMs = bannerDurationFor(inFlight.tasks);
        this.publishBanner({
          id: inFlight.bannerId,
          tasks: inFlight.tasks,
          createdAt: inFlight.createdAt,
          expiresAt: now + durationMs,
          speechPhase: "idle",
          spokenText: inFlight.spokenText,
          decision: {
            source: "user_silent",
            action: "visual_only",
            followUpExpected: false,
            reason: "当前为仅轻提示模式，可随时轻点按钮语音播报",
            decidedAt: now,
          },
        });
        this.armHideTimer(inFlight.bannerId, durationMs);
      }
    }
    this.schedule();
  }

  setForeground(active: boolean): void {
    this.foreground = active;
    if (!active) this.clear();
  }

  clear(): void {
    this.generation += 1;
    this.pendingEvaluating = undefined;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.pending.clear();
    this.nextAllowedAt = 0;
    this.abortSpeech();
    this.hide();
  }

  private schedule(): void {
    if (this.flushTimer || !this.pending.size) return;
    this.flushTimer = setTimeout(
      () => void this.flush(),
      Math.max(MERGE_MS, this.nextAllowedAt - Date.now()),
    );
  }

  private async flush(): Promise<void> {
    this.flushTimer = undefined;
    const { notifications } = this.ctx.getState();
    const tasks = [...this.pending.values()];
    this.pending.clear();
    if (!tasks.length || !this.foreground || !this.ctx.scope.active || notifications.mode === "off") {
      return;
    }

    this.nextAllowedAt = Date.now() + MIN_INTERVAL_MS;
    const gen = ++this.generation;
    this.abortSpeech();
    clearTimeout(this.hideTimer);
    this.hideTimer = undefined;

    const now = Date.now();
    const bannerId = `orca_banner_${randomUUID()}`;
    const spokenText = buildSpokenTaskSummary(tasks);
    const durationMs = bannerDurationFor(tasks);

    if (notifications.mode === "silent") {
      const decision: TaskBannerDecision = {
        source: "user_silent",
        action: "visual_only",
        followUpExpected: false,
        reason: "当前为仅轻提示模式，可随时轻点按钮语音播报",
        decidedAt: now,
      };
      this.publishBanner({
        id: bannerId,
        tasks,
        createdAt: now,
        expiresAt: now + durationMs,
        speechPhase: "idle",
        spokenText,
        decision,
      });
      this.recordRecent(tasks, "visual_only", now);
      this.armHideTimer(bannerId, durationMs);
      return;
    }

    const ai = this.ctx.ai;
    if (ai?.isQuietHoursNow?.()) {
      const decision: TaskBannerDecision = {
        source: "quiet_hours",
        action: "visual_only",
        followUpExpected: false,
        reason: "当前处于全局勿扰时段，已静默展示屏幕提示",
        decidedAt: now,
      };
      this.publishBanner({
        id: bannerId,
        tasks,
        createdAt: now,
        expiresAt: now + durationMs,
        speechPhase: "skipped",
        spokenText,
        decision,
      });
      this.recordRecent(tasks, "visual_only", now);
      this.armHideTimer(bannerId, durationMs);
      return;
    }

    // Show the compact banner immediately in evaluating state for high-priority tasks,
    // or wait for Decision API first for normal completions so silent_log never flickers.
    const urgent = primaryTaskStatus(tasks) !== "completed";
    this.pendingEvaluating = { bannerId, tasks, createdAt: now, spokenText };
    if (urgent) {
      this.publishBanner({
        id: bannerId,
        tasks,
        createdAt: now,
        expiresAt: now + durationMs,
        speechPhase: "evaluating",
        spokenText,
      });
    }

    const evalOutcome = await this.evaluateWithDecisionApi(tasks, gen);
    if (gen !== this.generation || !this.foreground || !this.ctx.scope.active) return;
    this.pendingEvaluating = undefined;
    if (this.ctx.getState().notifications.mode !== "smart") return;

    if (evalOutcome.kind === "decided") {
      const { decision } = evalOutcome;
      this.recordRecent(tasks, decision.action, decision.decidedAt);

      if (decision.action === "silent_log" && !urgent) {
        return;
      }

      const effectiveAction: TaskDecisionAction =
        decision.action === "silent_log" ? "visual_only" : decision.action;
      const effectiveDecision: TaskBannerDecision =
        effectiveAction === decision.action
          ? decision
          : { ...decision, action: effectiveAction };

      const willSpeak = effectiveAction === "speak_now" && Boolean(ai?.proposeAnnouncement);
      const decidedNow = Date.now();
      const banner: TaskBanner = {
        id: bannerId,
        tasks,
        createdAt: now,
        expiresAt: decidedNow + durationMs,
        speechPhase: willSpeak ? "speaking" : "skipped",
        spokenText,
        decision: effectiveDecision,
      };
      this.publishBanner(banner);

      if (willSpeak) {
        void this.deliverSpeech({
          bannerId,
          tasks,
          spokenText,
          contract: "user_delegated",
          followUpExpected: effectiveDecision.followUpExpected,
          decision: effectiveDecision,
        });
      } else {
        this.armHideTimer(bannerId, durationMs);
      }
      return;
    }

    // Decision API unavailable, unconfigured, or failed -> delegate salience & speech to ProactiveAnnouncer
    const fallbackError = evalOutcome.error;
    if (fallbackError && !isUnconfiguredDecisionError(fallbackError)) {
      this.ctx.setLastError(fallbackError);
    }

    if (ai?.proposeAnnouncement) {
      const fallbackNow = Date.now();
      this.publishBanner({
        id: bannerId,
        tasks,
        createdAt: now,
        expiresAt: fallbackNow + durationMs,
        // Urgent fallback events fast-track into speech; expose speaking state so the user can stop them immediately.
        speechPhase: urgent ? "speaking" : "evaluating",
        spokenText,
        decision: {
          source: "proactive_fallback",
          action: urgent ? "speak_now" : "visual_only",
          followUpExpected: urgent,
          reason: fallbackError
            ? isUnconfiguredDecisionError(fallbackError)
              ? "未配置决策模型，交由宿主主动提醒通道研判"
              : "决策模型调用失败，交由宿主主动提醒通道兜底"
            : "交由宿主主动提醒通道研判",
          decidedAt: fallbackNow,
          ...(fallbackError ? { error: fallbackError } : {}),
        },
      });
      void this.deliverSpeech({
        bannerId,
        tasks,
        spokenText,
        contract: "external_push",
        followUpExpected: urgent,
        upstreamDecisionError: fallbackError,
      });
      return;
    }

    const fallbackNow = Date.now();
    this.publishBanner({
      id: bannerId,
      tasks,
      createdAt: now,
      expiresAt: fallbackNow + durationMs,
      speechPhase: "skipped",
      spokenText,
      decision: {
        source: "proactive_fallback",
        action: "visual_only",
        followUpExpected: false,
        reason: fallbackError
          ? `未启用语音通道（${fallbackError.code ?? fallbackError.stage}）`
          : "当前宿主未启用语音播报通道",
        decidedAt: fallbackNow,
        ...(fallbackError ? { error: fallbackError } : {}),
      },
    });
    this.armHideTimer(bannerId, durationMs);
  }

  private async evaluateWithDecisionApi(
    tasks: readonly MacTaskNotification[],
    gen: number,
  ): Promise<
    | { readonly kind: "decided"; readonly decision: TaskBannerDecision }
    | { readonly kind: "fallback"; readonly error?: TaskDecisionError }
  > {
    const decide = this.ctx.ai?.decide;
    if (!decide) {
      return {
        kind: "fallback",
        error: {
          stage: "decision.configuration",
          code: "ERR_DECISION_BRIDGE_UNAVAILABLE",
          reason: "Host decision capability is unavailable",
        },
      };
    }

    const startedAt = Date.now();
    const counts = countTaskStatuses(tasks);
    const status = primaryTaskStatus(tasks);
    const traceContext = this.ctx.telemetry?.currentTraceContext?.();

    try {
      const result = await decide({
        state: {
          source: "orca_desktop",
          primaryStatus: status,
          counts,
          tasks: tasks.map((task) => ({
            taskId: task.taskId,
            status: task.status,
            title: task.title,
            summary: task.summary,
          })),
          recentAlerts: this.recentAlerts.slice(0, 5),
        },
        questions: {
          delivery: {
            type: "choice",
            instructions:
              "Decide how desktop companion LOOI should notify the user about these Orca desktop agent updates.",
            criteria: {
              speak_now:
                "User input or approval is needed (needs_input), a task failed, or a significant milestone completed that warrants a brief voice alert.",
              visual_only:
                "Routine progress or low-urgency completion that should appear quietly on screen without speaking aloud.",
              silent_log:
                "Duplicate or negligible background chatter that should not interrupt the user at all.",
            },
          },
          followUp: {
            type: "noul",
            instructions:
              "Will the user likely reply or ask LOOI to inspect or act on Orca right after hearing this?",
            criteria: {
              true: "Needs confirmation, debugging, or immediate follow-up action.",
              false: "One-way status update.",
            },
          },
        },
        ...(traceContext ? { traceContext } : {}),
      });

      if (gen !== this.generation) {
        return { kind: "fallback" };
      }

      const deliveryAns = result.answers?.delivery;
      const followAns = result.answers?.followUp;
      const rawChoice = deliveryAns?.type === "choice" ? deliveryAns.choice : undefined;
      const confidence = deliveryAns?.type === "choice" ? deliveryAns.confidence : undefined;
      const followUpExpected =
        followAns?.type === "noul"
          ? followAns.noul >= 0.55
          : status !== "completed";

      let action: TaskDecisionAction =
        rawChoice === "speak_now" || rawChoice === "visual_only" || rawChoice === "silent_log"
          ? rawChoice
          : status === "completed"
            ? "visual_only"
            : "speak_now";

      if (
        action === "silent_log" &&
        (status !== "completed" || (confidence ?? 0) < SILENT_LOG_CONFIDENCE_THRESHOLD)
      ) {
        action = "visual_only";
      }

      const decidedAt = Date.now();
      const reason =
        action === "speak_now"
          ? status === "needs_input"
            ? "等待你确认，判定主动语音提醒"
            : status === "failed"
              ? "任务执行异常，判定主动语音提醒"
              : "重要任务已完成，判定轻声语音提醒"
          : action === "silent_log"
            ? "低优先级重复动态，已静默收纳"
            : "常规进展，安静展示在屏幕即可";

      return {
        kind: "decided",
        decision: {
          source: "decision_api",
          action,
          model: result.model,
          ...(confidence !== undefined ? { confidence } : {}),
          followUpExpected,
          reason,
          decidedAt,
          latencyMs: Math.max(0, decidedAt - startedAt),
        },
      };
    } catch (error) {
      const failure = extractBridgeError(error, "orca_bridge.notify.decision", "ERR_DECISION_MODEL");
      return {
        kind: "fallback",
        error: {
          stage: failure.stage,
          ...(failure.code !== undefined ? { code: failure.code } : {}),
          reason: failure.reason,
        },
      };
    }
  }

  private async deliverSpeech(input: {
    readonly bannerId: string;
    readonly tasks: readonly MacTaskNotification[];
    readonly spokenText: string;
    readonly contract: "user_explicit" | "user_delegated" | "external_push";
    readonly followUpExpected: boolean;
    readonly decision?: TaskBannerDecision;
    readonly upstreamDecisionError?: TaskDecisionError;
  }): Promise<void> {
    const ai = this.ctx.ai;
    if (!ai?.proposeAnnouncement) {
      this.patchBanner(input.bannerId, (prev) => ({
        ...prev,
        speechPhase: "skipped",
      }));
      this.armHideTimer(input.bannerId, bannerDurationFor(input.tasks));
      return;
    }

    this.abortSpeech();
    const controller = new AbortController();
    this.speech = { bannerId: input.bannerId, controller };
    const status = primaryTaskStatus(input.tasks);
    const traceContext = this.ctx.telemetry?.currentTraceContext?.();

    try {
      const receipt = await ai.proposeAnnouncement({
        id: `orca_task_${randomUUID()}`,
        category: status === "needs_input" ? "approval_needed" : "task_result",
        contract: input.contract,
        dedupeKey:
          input.contract === "external_push"
            ? `orca:${input.tasks.map((t) => `${t.taskId}:${t.status}:${t.timestamp}`).join(",")}`
            : undefined,
        threadKey: "orca:tasks",
        title: "Orca",
        rawSummary: input.tasks
          .map((t) => `[${t.status}] ${t.title}${t.summary ? ` (${t.summary})` : ""}`)
          .join("; "),
        spokenCandidate: input.spokenText,
        urgencyHint: status === "completed" ? "normal" : "high",
        followUpExpected: input.followUpExpected,
        voiceOnly: true,
        verbatim: true,
        signal: controller.signal,
        ...(traceContext ? { traceContext } : {}),
      });

      if (controller.signal.aborted) return;

      const resolvedDecision: TaskBannerDecision | undefined =
        input.decision ??
        {
          source: "proactive_fallback",
          action:
            receipt.action === "speak_now" || receipt.action === "speak_coalesced"
              ? "speak_now"
              : "visual_only",
          followUpExpected: receipt.followUpExpected,
          reason: receipt.reason || "宿主主动提醒通道已处理",
          decidedAt: Date.now(),
          ...(input.upstreamDecisionError ? { error: input.upstreamDecisionError } : {}),
        };

      if (receipt.spoken) {
        this.patchBanner(input.bannerId, (prev) => ({
          ...prev,
          speechPhase: "spoken",
          spokenText: receipt.spokenText || input.spokenText,
          speechError: undefined,
          decision: resolvedDecision,
          expiresAt: Date.now() + POST_SPEECH_HOLD_MS,
        }));
        this.recordRecent(input.tasks, "speak_now", Date.now());
        this.armHideTimer(input.bannerId, POST_SPEECH_HOLD_MS);
        return;
      }

      if (receipt.error) {
        const err: TaskDecisionError = {
          stage: receipt.error.stage,
          ...(receipt.error.code !== undefined ? { code: receipt.error.code } : {}),
          reason: receipt.error.reason,
        };
        this.ctx.setLastError(err);
        this.patchBanner(input.bannerId, (prev) => ({
          ...prev,
          speechPhase: "failed",
          speechError: formatDecisionError(err),
          decision: resolvedDecision,
        }));
      } else if (receipt.action === "speak_now" || receipt.action === "speak_coalesced") {
        const reason = receipt.suppressedReason ?? receipt.reason;
        this.ctx.setLastError({ stage: "orca_bridge.notify.speak", reason });
        this.patchBanner(input.bannerId, (prev) => ({
          ...prev,
          speechPhase: "failed",
          speechError: reason,
          decision: resolvedDecision,
        }));
      } else {
        this.patchBanner(input.bannerId, (prev) => ({
          ...prev,
          speechPhase: "skipped",
          decision: resolvedDecision,
        }));
      }
      this.armHideTimer(input.bannerId, bannerDurationFor(input.tasks));
    } catch (error) {
      if (!controller.signal.aborted) {
        const failure = extractBridgeError(error, "orca_bridge.notify.speak", "ERR_TASK_SPEECH");
        this.ctx.setLastError(failure);
        this.patchBanner(input.bannerId, (prev) => ({
          ...prev,
          speechPhase: "failed",
          speechError: formatDecisionError(failure),
        }));
        this.armHideTimer(input.bannerId, bannerDurationFor(input.tasks));
      }
    } finally {
      if (this.speech?.controller === controller) {
        this.speech = undefined;
        this.schedule();
      }
    }
  }

  private publishBanner(banner: TaskBanner): void {
    if (!this.ctx.scope.active) return;
    this.ctx.setState((prev) => ({ ...prev, taskBanner: banner }));
  }

  private patchBanner(bannerId: string, updater: (prev: TaskBanner) => TaskBanner): void {
    if (!this.ctx.scope.active) return;
    const current = this.ctx.getState().taskBanner;
    if (!current || current.id !== bannerId) return;
    this.ctx.setState((prev) =>
      prev.taskBanner?.id === bannerId
        ? { ...prev, taskBanner: updater(prev.taskBanner) }
        : prev,
    );
  }

  private armHideTimer(bannerId: string, delayMs: number): void {
    clearTimeout(this.hideTimer);
    const bounded = Math.max(1200, delayMs);
    this.hideTimer = setTimeout(() => {
      if (this.ctx.getState().taskBanner?.id === bannerId) {
        this.hide();
      }
    }, bounded);
  }

  private recordRecent(tasks: readonly MacTaskNotification[], action: TaskDecisionAction, at: number): void {
    this.recentAlerts.unshift({
      tasks: tasks.map((t) => `${t.status}:${t.title}`).slice(0, 4),
      status: primaryTaskStatus(tasks),
      action,
      at,
    });
    if (this.recentAlerts.length > MAX_RECENT_ALERTS) {
      this.recentAlerts.length = MAX_RECENT_ALERTS;
    }
  }

  private abortSpeech(): void {
    if (!this.speech) return;
    this.speech.controller.abort();
    this.speech = undefined;
  }

  private hide(): void {
    clearTimeout(this.hideTimer);
    this.hideTimer = undefined;
    if (this.ctx.scope.active && this.ctx.getState().taskBanner) {
      this.ctx.setState((prev) => ({ ...prev, taskBanner: undefined }));
    }
  }
}

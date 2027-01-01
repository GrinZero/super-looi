import {
  replyTextLanguage,
  type ConversationLanguage,
} from "@super-looi/runtime/agent/language";
import type { TraceContext } from "@super-looi/runtime/telemetry";
import type {
  VoiceProactiveNotice,
  VoiceTaskBridge,
  VoiceTaskStatusSnapshot,
  VoiceTaskSubmissionResult,
} from "./types.js";

const MAX_SPOKEN_SUMMARY_CHARS = 180;
const MAX_SPOKEN_ERROR_CHARS = 100;
const MAX_CONTEXT_RECEIPT_CHARS = 800;
const MAX_RETAINED_HISTORY = 12;

export const DEFAULT_VOICE_MAX_CONCURRENT_TASKS = 3;
export const DEFAULT_VOICE_MAX_QUEUED_TASKS = 4;

export interface VoiceTaskStepInput {
  step?: number;
  phase?: string;
  summary: string;
  taskId?: string;
  interaction?: {
    id: string;
    kind: "approval" | "question";
    details: Record<string, unknown>;
  };
}

export interface VoiceTaskRunHooks {
  onStep: (event: VoiceTaskStepInput) => void;
}

/**
 * Normalizes and forwards runtime agent step/interaction events into `VoiceTaskCoordinator`
 * progress hooks so live `runtimeTaskId`, `latestSummary`, mid-flight `steer`/`follow_up`,
 * and approval/question notices stay bound end-to-end.
 */
export function forwardVoiceTaskStep(
  hooks: VoiceTaskRunHooks | undefined,
  event: {
    readonly step?: number;
    readonly phase?: string;
    readonly summary?: string;
    readonly taskId?: string;
    readonly interaction?: {
      readonly id: string;
      readonly kind: "approval" | "question";
      readonly details?: Record<string, unknown>;
    };
  },
): boolean {
  if (!hooks?.onStep) return false;
  hooks.onStep({
    ...(event.step !== undefined ? { step: event.step } : {}),
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
    summary: typeof event.summary === "string" ? event.summary : "",
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.interaction
      ? {
          interaction: {
            id: event.interaction.id,
            kind: event.interaction.kind,
            details:
              event.interaction.details && typeof event.interaction.details === "object"
                ? event.interaction.details
                : {},
          },
        }
      : {}),
  });
  return true;
}

export interface VoiceTaskCoordinatorOptions {
  defaultLanguage?: () => ConversationLanguage;
  /** Optional check for foreground non-voice tasks already occupying the runtime. */
  isExternalBusy?: () => boolean;
  /**
   * Maximum number of voice-delegated background tasks executing in parallel.
   * Defaults to `DEFAULT_VOICE_MAX_CONCURRENT_TASKS` (3), matching `AgentRuntime`'s voice lane limit.
   */
  maxConcurrentTasks?: number;
  /**
   * Maximum number of overflow tasks accepted into a FIFO queue once all parallel
   * execution slots are full. Defaults to `DEFAULT_VOICE_MAX_QUEUED_TASKS` (4).
   */
  maxQueuedTasks?: number;
  runTask: (
    prompt: string,
    hooks: VoiceTaskRunHooks,
    traceContext?: TraceContext,
  ) => Promise<{ answer: string; taskId?: string }>;
  cancelRunningTask: (taskId?: string, reason?: string) => Promise<boolean>;
  sendRunningTaskMessage?: (
    taskId: string,
    message: string,
    behavior: "steer" | "followUp",
  ) => Promise<"queued" | "handled">;
  onNotice?: (notice: VoiceProactiveNotice) => void;
  onContextNote?: (note: string) => void;
  onTasksChanged?: () => void;
}

interface ManagedTaskRecord {
  localId: string;
  traceContext?: TraceContext;
  runtimeTaskId?: string;
  prompt: string;
  state: "running" | "queued" | "waiting_user" | "completed" | "failed" | "cancelled";
  latestSummary: string;
  announcedInteractions: Set<string>;
  cancelPromise?: Promise<boolean>;
  pendingStartCancelled?: boolean;
  runEntered?: boolean;
  cancelRequested?: boolean;
  cancelReason?: string;
  hostCancelDispatched?: boolean;
  pendingMessages?: Array<{ message: string; behavior: "steer" | "followUp" }>;
  pendingFlushPromise?: Promise<void>;
  pendingMessageFailures?: Array<{
    readonly message: string;
    readonly behavior: "steer" | "followUp";
    readonly reason: string;
  }>;
  answer?: string;
  error?: string;
}

function formatTaskFailureReason(error: unknown): string {
  const baseMessage = error instanceof Error ? error.message : String(error);
  if (!error || typeof error !== "object") return baseMessage || "failed";
  const info = error as Record<string, unknown>;
  const stage = typeof info.stage === "string" && info.stage.trim() ? info.stage.trim() : "";
  const code =
    (typeof info.code === "string" && info.code.trim()) ||
    (typeof info.code === "number" ? String(info.code) : "") ||
    (typeof info.statusCode === "number" ? String(info.statusCode) : "");
  const parts: string[] = [];
  if (stage && !baseMessage.includes(stage)) parts.push(`stage=${stage}`);
  if (code && !baseMessage.includes(code)) parts.push(`code=${code}`);
  if (parts.length === 0) return baseMessage || "failed";
  return baseMessage ? `[${parts.join(" ")}] ${baseMessage}` : `[${parts.join(" ")}]`;
}

export function toSpokenPlainText(raw: string, maxChars = MAX_SPOKEN_SUMMARY_CHARS): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, " ")
    .replace(/\|/g, "，")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/(?<=[A-Za-z0-9])_+(?=[A-Za-z0-9])/g, " ")
    .replace(/[*_~]+/g, "")
    .replace(/[，,]{2,}/g, "，")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars);
  const boundary = Math.max(
    slice.lastIndexOf("。"),
    slice.lastIndexOf("！"),
    slice.lastIndexOf("？"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("; "),
    slice.lastIndexOf("；"),
    slice.lastIndexOf("，"),
  );
  return (boundary >= Math.floor(maxChars * 0.45) ? slice.slice(0, boundary + 1) : slice).trim();
}

function formatContextReceipt(record: ManagedTaskRecord, taskId: string): string {
  const detail = (record.answer ?? record.error ?? record.latestSummary)
    .trim()
    .slice(0, MAX_CONTEXT_RECEIPT_CHARS);
  const failedUpdates = record.pendingMessageFailures?.length
    ? `\nUndelivered Updates (${record.pendingMessageFailures.length}): ${record.pendingMessageFailures
        .map((f) => `"${f.message.slice(0, 60)}" [${f.behavior}] failed: ${f.reason}`)
        .join("; ")}`
    : "";
  return `[Background Task Receipt (${taskId}, ${record.state})]\nRequest: ${record.prompt.slice(0, 200)}\nOutcome: ${detail}${failedUpdates}`;
}

/**
 * Coordinates voice-originated Agent tasks independently of individual voice
 * WebSocket lifetimes. Supports true parallel background workers (`maxConcurrentTasks`)
 * with bounded overflow queueing (`maxQueuedTasks`), per-task steering and cancellation,
 * and `WHEN_IDLE` spoken result delivery.
 */
export class VoiceTaskCoordinator implements VoiceTaskBridge {
  private sequence = 0;
  private readonly activeTasks = new Map<string, ManagedTaskRecord>();
  /**
   * Tracks host execution slots still occupied on `AgentRuntime`'s voice lane.
   * A task cancelled after `runEntered` is removed from `activeTasks` immediately
   * (so user-facing state reflects cancellation), but its slot stays held here until
   * `run()`'s `finally` block confirms the underlying host task has unwound.
   */
  private readonly runningHostSlots = new Set<string>();
  private latestTask?: ManagedTaskRecord;
  private readonly queuedTasks: ManagedTaskRecord[] = [];
  private readonly taskHistory: ManagedTaskRecord[] = [];

  constructor(private readonly options: VoiceTaskCoordinatorOptions) {}

  private get maxConcurrent(): number {
    return Math.max(1, this.options.maxConcurrentTasks ?? DEFAULT_VOICE_MAX_CONCURRENT_TASKS);
  }

  private get maxQueued(): number {
    return Math.max(0, this.options.maxQueuedTasks ?? DEFAULT_VOICE_MAX_QUEUED_TASKS);
  }

  get hasActiveTask(): boolean {
    if (this.queuedTasks.length > 0) return true;
    for (const record of this.activeTasks.values()) {
      if (record.state === "running" || record.state === "waiting_user") {
        return true;
      }
    }
    return false;
  }

  private latestActiveTask(): ManagedTaskRecord | undefined {
    let latest: ManagedTaskRecord | undefined;
    for (const record of this.activeTasks.values()) {
      if (record.state === "running" || record.state === "waiting_user") {
        latest = record;
      }
    }
    return latest;
  }

  async submit(
    prompt: string,
    traceContext?: TraceContext,
  ): Promise<VoiceTaskSubmissionResult> {
    const trimmed = prompt.trim();
    if (!trimmed) {
      return { status: "failed", error: "任务描述不能为空。" };
    }
    if (this.options.isExternalBusy?.()) {
      return {
        status: "busy",
        taskId: "foreground_task",
        latestSummary: "当前已有前台任务正在执行",
      };
    }

    if (this.runningHostSlots.size >= this.maxConcurrent) {
      if (this.queuedTasks.length < this.maxQueued) {
        const queuedRecord: ManagedTaskRecord = {
          localId: `vtask_${++this.sequence}`,
          traceContext,
          prompt: trimmed,
          state: "queued",
          latestSummary: "queued",
          announcedInteractions: new Set<string>(),
        };
        this.queuedTasks.push(queuedRecord);
        this.recordHistory(queuedRecord);
        return {
          status: "queued",
          taskId: queuedRecord.localId,
          position: this.queuedTasks.length,
          latestSummary: queuedRecord.latestSummary,
        };
      }
      const busyLeader = this.latestActiveTask();
      return {
        status: "busy",
        taskId: busyLeader ? this.publicId(busyLeader) : "background_pool_full",
        latestSummary: busyLeader?.latestSummary ?? "后台任务槽位已满",
      };
    }

    const record: ManagedTaskRecord = {
      localId: `vtask_${++this.sequence}`,
      traceContext,
      prompt: trimmed,
      state: "running",
      latestSummary: "starting",
      announcedInteractions: new Set<string>(),
    };
    this.startRecord(record);
    return {
      status: "running_in_background",
      taskId: record.localId,
      latestSummary: record.latestSummary,
    };
  }

  private startRecord(record: ManagedTaskRecord): void {
    record.state = "running";
    record.latestSummary = "starting";
    record.runEntered = false;
    record.pendingStartCancelled = false;
    this.activeTasks.set(record.localId, record);
    this.runningHostSlots.add(record.localId);
    this.latestTask = record;
    this.recordHistory(record);
    // Defer two microtask ticks so `await submit()` returns the receipt before
    // `runTask` starts and an immediate `cancel()` can still abort locally.
    queueMicrotask(() => {
      if (record.pendingStartCancelled || !this.activeTasks.has(record.localId) || this.isCancelled(record)) {
        this.runningHostSlots.delete(record.localId);
        return;
      }
      queueMicrotask(() => {
        if (record.pendingStartCancelled || !this.activeTasks.has(record.localId) || this.isCancelled(record)) {
          this.runningHostSlots.delete(record.localId);
          return;
        }
        void this.run(record, record.traceContext);
      });
    });
  }

  /** Call when an external foreground task finishes so stranded queued voice tasks can start. */
  notifyExternalIdle(): void {
    this.promoteNextQueued();
  }

  private promoteNextQueued(): void {
    while (this.runningHostSlots.size < this.maxConcurrent && this.queuedTasks.length > 0) {
      if (this.options.isExternalBusy?.()) return;
      const next = this.queuedTasks.shift();
      if (!next || next.state === "cancelled") continue;
      this.startRecord(next);
    }
  }

  private recordHistory(record: ManagedTaskRecord): void {
    const existing = this.taskHistory.indexOf(record);
    if (existing >= 0) this.taskHistory.splice(existing, 1);
    this.taskHistory.unshift(record);
    while (this.taskHistory.length > MAX_RETAINED_HISTORY) {
      this.taskHistory.pop();
    }
  }

  private isCancelled(record: ManagedTaskRecord): boolean {
    return record.state === "cancelled";
  }

  private flushPendingMessages(record: ManagedTaskRecord): void {
    const sendFn = this.options.sendRunningTaskMessage;
    if (!sendFn || !record.runtimeTaskId || !record.pendingMessages?.length || record.pendingFlushPromise) {
      return;
    }
    const flush = (async () => {
      while (
        record.pendingMessages &&
        record.pendingMessages.length > 0 &&
        record.runtimeTaskId &&
        this.activeTasks.get(record.localId) === record &&
        !this.isCancelled(record)
      ) {
        const next = record.pendingMessages.shift()!;
        try {
          await sendFn(record.runtimeTaskId, next.message, next.behavior);
        } catch (error) {
          // Record each rejected queued update transparently and continue attempting remaining queued updates.
          const reason = formatTaskFailureReason(error);
          record.pendingMessageFailures ??= [];
          record.pendingMessageFailures.push({
            message: next.message,
            behavior: next.behavior,
            reason,
          });
          record.latestSummary = `update_failed: ${reason.slice(0, 80)}`;
        }
      }
    })().finally(() => {
      if (record.pendingFlushPromise === flush) {
        record.pendingFlushPromise = undefined;
      }
      if (
        record.pendingMessages?.length &&
        record.runtimeTaskId &&
        this.activeTasks.get(record.localId) === record &&
        !this.isCancelled(record)
      ) {
        this.flushPendingMessages(record);
      }
    });
    record.pendingFlushPromise = flush;
  }

  private async run(record: ManagedTaskRecord, traceContext?: TraceContext): Promise<void> {
    if (!this.activeTasks.has(record.localId) || this.isCancelled(record)) {
      this.runningHostSlots.delete(record.localId);
      this.promoteNextQueued();
      return;
    }
    record.runEntered = true;
    try {
      const outcome = await this.options.runTask(
        record.prompt,
        {
          onStep: (event) => {
            if (event.taskId) {
              record.runtimeTaskId = event.taskId;
              if (record.cancelRequested && !record.hostCancelDispatched) {
                record.hostCancelDispatched = true;
                void this.options
                  .cancelRunningTask(event.taskId, record.cancelReason)
                  .catch(() => {});
              } else if (!this.isCancelled(record) && record.pendingMessages?.length) {
                this.flushPendingMessages(record);
              }
            }
            if (this.isCancelled(record)) return;
            if (event.summary.trim()) record.latestSummary = event.summary.trim();
            if (event.interaction) {
              record.state = "waiting_user";
              if (!record.announcedInteractions.has(event.interaction.id)) {
                record.announcedInteractions.add(event.interaction.id);
                this.emitInteractionNotice(record, event.interaction.id, event.interaction.kind);
              }
            } else if (record.state === "waiting_user") {
              record.state = "running";
            }
          },
        },
        traceContext,
      );
      if (outcome.taskId) record.runtimeTaskId = outcome.taskId;
      if (record.pendingFlushPromise) await record.pendingFlushPromise;
      if (record.pendingMessages?.length) {
        record.pendingMessageFailures ??= [];
        for (const undelivered of record.pendingMessages.splice(0)) {
          record.pendingMessageFailures.push({
            message: undelivered.message,
            behavior: undelivered.behavior,
            reason: "任务在绑定运行会话前已结束，补充要求未能送达。",
          });
        }
      }
      if (record.cancelPromise) await record.cancelPromise;
      if (this.isCancelled(record)) return;
      record.state = "completed";
      record.answer = outcome.answer;
      record.latestSummary = record.pendingMessageFailures?.length
        ? `completed_with_${record.pendingMessageFailures.length}_update_failures`
        : "completed";
      const taskId = this.publicId(record);
      const receipt = formatContextReceipt(record, taskId);
      this.options.onContextNote?.(receipt);
      this.emitCompletionNotice(record, taskId, receipt);
    } catch (error) {
      if (record.cancelPromise) await record.cancelPromise;
      if (this.isCancelled(record)) return;
      const errCode =
        error && typeof error === "object"
          ? ((error as { code?: unknown; failure?: { code?: unknown } }).failure?.code ??
            (error as { code?: unknown }).code)
          : undefined;
      if (errCode === "ERR_AGENT_CANCELLED") {
        record.state = "cancelled";
        record.latestSummary = "cancelled";
        return;
      }
      const message = formatTaskFailureReason(error);
      record.state = "failed";
      record.error = message;
      record.latestSummary = message;
      const taskId = this.publicId(record);
      const receipt = formatContextReceipt(record, taskId);
      this.options.onContextNote?.(receipt);
      this.emitFailureNotice(record, taskId, receipt);
    } finally {
      record.pendingMessages = undefined;
      if (this.activeTasks.get(record.localId) === record) {
        this.activeTasks.delete(record.localId);
      }
      // Only release the host execution slot once the underlying `runTask` Promise settles
      // so queued tasks never collide with `AgentRuntime`'s `laneLimits.voice` capacity.
      this.runningHostSlots.delete(record.localId);
      this.promoteNextQueued();
      this.options.onTasksChanged?.();
    }
  }

  private toSnapshot(record: ManagedTaskRecord): VoiceTaskStatusSnapshot {
    const queueIndex = record.state === "queued" ? this.queuedTasks.indexOf(record) : -1;
    return {
      taskId: this.publicId(record),
      prompt: record.prompt,
      state: record.state,
      latestSummary: record.latestSummary,
      ...(queueIndex >= 0 ? { queuePosition: queueIndex + 1 } : {}),
      ...(record.answer !== undefined ? { answer: record.answer } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.pendingMessageFailures?.length
        ? { pendingMessageFailures: [...record.pendingMessageFailures] }
        : {}),
    };
  }

  inspect(taskId?: string): VoiceTaskStatusSnapshot | null {
    const candidate = this.matchTask(taskId);
    if (!candidate) return null;
    return this.toSnapshot(candidate);
  }

  recentTasks(): VoiceTaskStatusSnapshot[] {
    const ordered: ManagedTaskRecord[] = [];
    const seen = new Set<ManagedTaskRecord>();
    const push = (record: ManagedTaskRecord | undefined) => {
      if (record && !seen.has(record)) {
        seen.add(record);
        ordered.push(record);
      }
    };
    for (const active of this.activeTasks.values()) push(active);
    for (const queued of this.queuedTasks) push(queued);
    for (const item of this.taskHistory) push(item);
    return ordered.map((record) => this.toSnapshot(record));
  }

  async sendMessage(
    message: string,
    behavior: "steer" | "followUp",
    taskId?: string,
  ): Promise<{ status: "queued" | "handled"; taskId: string }> {
    const record = this.matchTask(taskId);
    if (!record) {
      throw new Error("当前任务没有正在执行的 Pi 会话。");
    }
    if (record.state === "queued" || (record.state === "running" && !record.runEntered)) {
      record.prompt = `${record.prompt}\n补充要求：${message}`;
      record.latestSummary = `updated: ${message.slice(0, 60)}`;
      return { status: "handled", taskId: this.publicId(record) };
    }
    if (
      !this.activeTasks.has(record.localId) ||
      (record.state !== "running" && record.state !== "waiting_user")
    ) {
      throw new Error("当前任务没有正在执行的 Pi 会话。");
    }
    if (!this.options.sendRunningTaskMessage) {
      throw new Error("当前宿主未接入 Pi 消息队列。");
    }
    if (!record.runtimeTaskId) {
      // Startup window: `runTask` has been invoked on the host, but the first progress step
      // carrying `runtimeTaskId` has not arrived yet. Buffer FIFO and flush once bound.
      record.pendingMessages ??= [];
      record.pendingMessages.push({ message, behavior });
      record.latestSummary = `updated: ${message.slice(0, 60)}`;
      return { status: "queued", taskId: this.publicId(record) };
    }
    if (record.pendingFlushPromise) {
      await record.pendingFlushPromise;
      if (
        !this.activeTasks.has(record.localId) ||
        this.isCancelled(record) ||
        !record.runtimeTaskId
      ) {
        throw new Error("当前任务没有正在执行的 Pi 会话。");
      }
    }
    const status = await this.options.sendRunningTaskMessage(record.runtimeTaskId, message, behavior);
    return { status, taskId: this.publicId(record) };
  }

  private async cancelActiveRecord(record: ManagedTaskRecord, reason?: string): Promise<boolean> {
    if (!record.runEntered) {
      // Task is still waiting on pendingStartTimer; cancel locally without touching host or sibling tasks.
      this.applyConfirmedCancel(record);
      return true;
    }
    if (!record.runtimeTaskId) {
      record.cancelRequested = true;
      record.cancelReason = reason;
      if (this.maxConcurrent > 1) {
        // Never escalate an unknown runtimeTaskId to a global foreground kill when parallel tasks are enabled.
        this.applyConfirmedCancel(record);
        return true;
      }
    }
    if (!record.cancelPromise) {
      record.hostCancelDispatched = true;
      record.cancelPromise = this.options
        .cancelRunningTask(record.runtimeTaskId, reason)
        .catch(() => false)
        .then((confirmed) => {
          record.cancelPromise = undefined;
          if (confirmed) {
            this.applyConfirmedCancel(record);
          }
          return confirmed;
        });
    }
    return await record.cancelPromise;
  }

  async cancel(taskId?: string, reason?: string): Promise<{ cancelled: boolean; taskId?: string }> {
    const target = taskId?.trim();
    if (target) {
      const queuedIdx = this.queuedTasks.findIndex(
        (entry) => entry.localId === target || entry.runtimeTaskId === target,
      );
      if (queuedIdx >= 0) {
        const [removed] = this.queuedTasks.splice(queuedIdx, 1);
        if (removed) {
          removed.state = "cancelled";
          removed.latestSummary = "cancelled";
          return { cancelled: true, taskId: this.publicId(removed) };
        }
      }
      for (const active of this.activeTasks.values()) {
        if (
          (active.localId === target || active.runtimeTaskId === target) &&
          (active.state === "running" || active.state === "waiting_user")
        ) {
          const confirmed = await this.cancelActiveRecord(active, reason);
          return { cancelled: confirmed, taskId: this.publicId(active) };
        }
      }
      const fallbackActive = this.latestActiveTask();
      return {
        cancelled: false,
        ...(fallbackActive ? { taskId: this.publicId(fallbackActive) } : {}),
      };
    }

    const active = this.latestActiveTask();
    if (!active) {
      if (this.queuedTasks.length > 0) {
        const removed = this.queuedTasks.shift()!;
        removed.state = "cancelled";
        removed.latestSummary = "cancelled";
        return { cancelled: true, taskId: this.publicId(removed) };
      }
      return { cancelled: false };
    }
    const confirmed = await this.cancelActiveRecord(active, reason);
    return { cancelled: confirmed, taskId: this.publicId(active) };
  }

  /** Cancels both queued tasks and all actively running parallel tasks (used on explicit global stop). */
  async cancelAll(reason?: string): Promise<{ cancelled: boolean; taskId?: string }> {
    let cancelledAny = false;
    for (const queued of this.queuedTasks.splice(0)) {
      queued.state = "cancelled";
      queued.latestSummary = "cancelled";
      cancelledAny = true;
    }
    const running = [...this.activeTasks.values()].filter(
      (entry) => entry.state === "running" || entry.state === "waiting_user",
    );
    const results = await Promise.all(
      running.map((entry) => this.cancelActiveRecord(entry, reason)),
    );
    const activeCancelled = results.some(Boolean);
    const lastId = running.length > 0 ? this.publicId(running[running.length - 1]!) : undefined;
    return {
      cancelled: activeCancelled || cancelledAny,
      ...(lastId ? { taskId: lastId } : {}),
    };
  }

  /** Force-aborts in-memory tracking on store/app teardown (`cleanup()`). */
  markExternallyCancelled(): void {
    for (const queued of this.queuedTasks.splice(0)) {
      queued.pendingMessages = undefined;
      queued.state = "cancelled";
      queued.latestSummary = "cancelled";
    }
    for (const active of this.activeTasks.values()) {
      active.pendingStartCancelled = true;
      active.pendingMessages = undefined;
      active.state = "cancelled";
      active.latestSummary = "cancelled";
    }
    this.activeTasks.clear();
    this.runningHostSlots.clear();
  }

  private applyConfirmedCancel(record: ManagedTaskRecord): void {
    record.pendingStartCancelled = true;
    record.pendingMessages = undefined;
    record.state = "cancelled";
    record.latestSummary = "cancelled";
    if (this.activeTasks.get(record.localId) === record) {
      this.activeTasks.delete(record.localId);
    }
    if (!record.runEntered) {
      // Never started on the host: free the slot immediately and promote any queued work.
      // If `runEntered` is true, keep the host slot reserved until `run()`'s `finally`
      // observes the underlying host task actually unwind.
      this.runningHostSlots.delete(record.localId);
      this.promoteNextQueued();
    }
    this.options.onTasksChanged?.();
  }

  private matchTask(taskId?: string): ManagedTaskRecord | undefined {
    const target = taskId?.trim();
    if (!target) return this.latestActiveTask() ?? this.queuedTasks[0] ?? this.latestTask;
    for (const entry of [...this.activeTasks.values(), ...this.queuedTasks, ...this.taskHistory]) {
      if (entry && (entry.localId === target || entry.runtimeTaskId === target)) {
        return entry;
      }
    }
    return undefined;
  }

  private publicId(record: ManagedTaskRecord): string {
    return record.runtimeTaskId || record.localId;
  }

  private resolveLanguage(sampleText: string): ConversationLanguage {
    const fallback = this.options.defaultLanguage?.() ?? "zh-CN";
    return replyTextLanguage(sampleText, fallback);
  }

  private emitInteractionNotice(
    record: ManagedTaskRecord,
    interactionId: string,
    kind: "approval" | "question",
  ): void {
    const language = this.resolveLanguage(record.prompt);
    const spokenText =
      language === "en-US"
        ? kind === "approval"
          ? "I need your permission on screen before I can continue."
          : "I have a quick question on screen for you."
        : kind === "approval"
          ? "需要你在屏幕上确认一下，确认后我继续。"
          : "有个问题需要你看一下屏幕。";
    const taskId = this.publicId(record);
    this.options.onNotice?.({
      id: `${taskId}:interaction:${interactionId}`,
      traceContext: record.traceContext,
      taskId: record.runtimeTaskId,
      spokenText,
      contextNote: formatContextReceipt(record, taskId),
    });
  }

  private emitCompletionNotice(
    record: ManagedTaskRecord,
    taskId: string,
    receipt: string,
  ): void {
    const rawAnswer = record.answer ?? "";
    const language = this.resolveLanguage(rawAnswer || record.prompt);
    const plain = toSpokenPlainText(rawAnswer);
    const baseText = plain || (language === "en-US" ? "That's done." : "刚才的事情处理好了。");
    const failedUpdates = record.pendingMessageFailures;
    let spokenText = baseText;
    if (failedUpdates && failedUpdates.length > 0) {
      const firstReason = toSpokenPlainText(failedUpdates[0]!.reason, 60);
      const suffix =
        language === "en-US"
          ? ` However, ${failedUpdates.length} queued update(s) failed to deliver (${firstReason}).`
          : ` 不过有 ${failedUpdates.length} 条排队补充要求未能送达（原因：${firstReason}）。`;
      spokenText = `${baseText}${suffix}`;
    }
    this.options.onNotice?.({
      id: `${taskId}:completed`,
      traceContext: record.traceContext,
      taskId: record.runtimeTaskId,
      spokenText,
      contextNote: receipt,
    });
  }

  private emitFailureNotice(
    record: ManagedTaskRecord,
    taskId: string,
    receipt: string,
  ): void {
    const language = this.resolveLanguage(record.prompt);
    const reason = toSpokenPlainText(record.error ?? "", MAX_SPOKEN_ERROR_CHARS);
    const spokenText =
      language === "en-US"
        ? reason
          ? `I couldn't finish that: ${reason}`
          : "I couldn't finish that. You can ask me what happened."
        : reason
          ? `刚才的事情没能做完，原因是 ${reason}`
          : "刚才的事情没能做完，你可以问我具体情况。";
    this.options.onNotice?.({
      id: `${taskId}:failed`,
      traceContext: record.traceContext,
      taskId: record.runtimeTaskId,
      spokenText,
      contextNote: receipt,
    });
  }
}

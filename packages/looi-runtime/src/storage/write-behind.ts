import type { AgentTask } from "../agent/executor.js";
import type { TraceObservation } from "../telemetry/langfuse.js";

export interface WriteBehindBatchCallbacks {
  readonly validateTask?: (task: AgentTask) => void;
  readonly flushTasks: (tasks: readonly AgentTask[]) => void;
  readonly flushObservations: (observations: readonly TraceObservation[]) => void;
  readonly inTransaction: <T>(fn: () => T) => T;
}

export interface WriteBehindOptions {
  readonly delayMs?: number;
  readonly maxBuffered?: number;
}

/**
 * Coalesces high-frequency same-state task progress updates and telemetry observations
 * into a single SQLite transaction every `delayMs` (default 100ms), while flushing
 * synchronously on any lifecycle state transition, interaction boundary, read, or close.
 */
export class SqliteWriteBehindBuffer {
  private readonly delayMs: number;
  private readonly maxBuffered: number;
  private readonly pendingTasks = new Map<string, AgentTask>();
  private readonly lastPersistedTaskState = new Map<string, string>();
  private readonly lastPersistedHasInteraction = new Map<string, boolean>();
  private readonly pendingObservations = new Map<string, TraceObservation>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushCount = 0;

  constructor(
    private readonly callbacks: WriteBehindBatchCallbacks,
    options: WriteBehindOptions = {},
  ) {
    this.delayMs = Math.max(0, options.delayMs ?? 100);
    this.maxBuffered = Math.max(1, options.maxBuffered ?? 64);
  }

  seedTaskStates(tasks: readonly AgentTask[]): void {
    for (const task of tasks) {
      this.lastPersistedTaskState.set(task.id, task.state);
      this.lastPersistedHasInteraction.set(task.id, Boolean(task.interaction));
    }
  }

  enqueueTask(task: AgentTask): void {
    // Reject unserializable / oversized poison records synchronously before buffering
    // so they can never wedge subsequent reads or close().
    this.callbacks.validateTask?.(task);
    const prevState = this.lastPersistedTaskState.get(task.id);
    const prevInteraction = this.lastPersistedHasInteraction.get(task.id);
    const hasInteraction = Boolean(task.interaction);
    const isStateTransition =
      prevState === undefined ||
      prevState !== task.state ||
      prevInteraction !== hasInteraction;

    this.pendingTasks.set(task.id, task);

    if (
      isStateTransition ||
      this.delayMs === 0 ||
      this.bufferedCount() >= this.maxBuffered
    ) {
      this.flush();
      return;
    }
    this.scheduleFlush();
  }

  enqueueObservation(observation: TraceObservation): void {
    this.pendingObservations.set(observation.spanId, observation);
    if (this.delayMs === 0 || this.bufferedCount() >= this.maxBuffered) {
      this.flush();
      return;
    }
    this.scheduleFlush();
  }

  bufferedCount(): number {
    return this.pendingTasks.size + this.pendingObservations.size;
  }

  stats(): { readonly flushCount: number; readonly bufferedCount: number } {
    return { flushCount: this.flushCount, bufferedCount: this.bufferedCount() };
  }

  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pendingTasks.size === 0 && this.pendingObservations.size === 0) {
      return;
    }
    const tasks = [...this.pendingTasks.values()];
    const observations = [...this.pendingObservations.values()];
    this.pendingTasks.clear();
    this.pendingObservations.clear();

    try {
      this.callbacks.inTransaction(() => {
        if (tasks.length > 0) this.callbacks.flushTasks(tasks);
        if (observations.length > 0) this.callbacks.flushObservations(observations);
      });
      this.flushCount += 1;
      for (const task of tasks) {
        this.lastPersistedTaskState.set(task.id, task.state);
        this.lastPersistedHasInteraction.set(task.id, Boolean(task.interaction));
      }
    } catch (error) {
      // Re-queue unflushed items (preserving any newer writes) before propagating.
      for (const task of tasks) {
        if (!this.pendingTasks.has(task.id)) this.pendingTasks.set(task.id, task);
      }
      for (const obs of observations) {
        if (!this.pendingObservations.has(obs.spanId)) {
          this.pendingObservations.set(obs.spanId, obs);
        }
      }
      throw error;
    }
  }

  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleFlush(overrideDelayMs?: number): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        this.flush();
      } catch {
        // Transient lock contention: reschedule retry if items remain buffered;
        // synchronous readers and close() will surface fatal errors directly.
        if (this.bufferedCount() > 0) {
          this.scheduleFlush(Math.min(1000, Math.max(this.delayMs * 2, 200)));
        }
      }
    }, overrideDelayMs ?? this.delayMs);
    if (typeof this.timer === "object" && this.timer !== null && "unref" in this.timer) {
      (this.timer as { unref?: () => void }).unref?.();
    }
  }
}

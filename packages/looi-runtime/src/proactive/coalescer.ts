import type { ProactiveDecisionResult, ProactiveEvent, ProactiveFailure } from "./types.js";

export interface CoalescedEntry {
  readonly event: ProactiveEvent;
  readonly spokenText: string;
  readonly followUpExpected: boolean;
  readonly expressionHint?: string;
  readonly reason: string;
  readonly startedAtMs: number;
  readonly judgeError?: ProactiveFailure;
  readonly resolve: (result: ProactiveDecisionResult) => void;
}

export interface CoalescerOptions {
  readonly windowMs?: number;
  readonly maxBatchSize?: number;
  readonly onFlush: (groupKey: string, batch: CoalescedEntry[]) => Promise<void>;
}

const DEFAULT_COALESCE_WINDOW_MS = 2_500;
const DEFAULT_MAX_BATCH_SIZE = 5;

/**
 * Buffers bursty `speak_coalesced` announcements over a short window so multiple
 * rapid arrivals from the same thread/source merge into a single cohesive broadcast.
 */
export class ProactiveCoalescer {
  private readonly windowMs: number;
  private readonly maxBatchSize: number;
  private readonly groups = new Map<
    string,
    { entries: CoalescedEntry[]; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly inFlight = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly options: CoalescerOptions) {
    this.windowMs = Math.max(0, options.windowMs ?? DEFAULT_COALESCE_WINDOW_MS);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
  }

  enqueue(groupKey: string, entry: Omit<CoalescedEntry, "resolve">): Promise<ProactiveDecisionResult> {
    if (this.closed) {
      return Promise.resolve({
        eventId: entry.event.id,
        source: entry.event.source,
        category: entry.event.category,
        action: "silent_record",
        gateStage: "coalescer",
        spoken: false,
        channel: "none",
        followUpExpected: false,
        reason: "Coalescer closed",
        suppressedReason: "announcer_closed",
        decidedAt: new Date().toISOString(),
        latencyMs: 0,
      });
    }

    return new Promise<ProactiveDecisionResult>((resolve) => {
      const fullEntry: CoalescedEntry = { ...entry, resolve };
      let group = this.groups.get(groupKey);
      if (!group) {
        group = { entries: [] };
        this.groups.set(groupKey, group);
      }
      group.entries.push(fullEntry);

      if (this.windowMs === 0 || group.entries.length >= this.maxBatchSize) {
        this.triggerFlush(groupKey);
        return;
      }

      if (!group.timer) {
        group.timer = setTimeout(() => {
          this.triggerFlush(groupKey);
        }, this.windowMs);
        (group.timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
      }
    });
  }

  private triggerFlush(groupKey: string): void {
    const group = this.groups.get(groupKey);
    if (!group) return;
    if (group.timer) clearTimeout(group.timer);
    this.groups.delete(groupKey);
    if (group.entries.length === 0) return;
    const p = this.options.onFlush(groupKey, group.entries).finally(() => {
      this.inFlight.delete(p);
    });
    this.inFlight.add(p);
  }

  async flushAll(): Promise<void> {
    for (const key of Array.from(this.groups.keys())) {
      this.triggerFlush(key);
    }
    if (this.inFlight.size > 0) {
      await Promise.all(this.inFlight);
    }
  }

  close(): void {
    this.closed = true;
    for (const [, group] of this.groups) {
      if (group.timer) clearTimeout(group.timer);
      for (const entry of group.entries) {
        entry.resolve({
          eventId: entry.event.id,
          source: entry.event.source,
          category: entry.event.category,
          action: "silent_record",
          gateStage: "coalescer",
          spoken: false,
          channel: "none",
          followUpExpected: false,
          reason: "ProactiveAnnouncer closed before coalesced batch flushed",
          suppressedReason: "announcer_closed",
          decidedAt: new Date().toISOString(),
          latencyMs: 0,
        });
      }
    }
    this.groups.clear();
  }
}

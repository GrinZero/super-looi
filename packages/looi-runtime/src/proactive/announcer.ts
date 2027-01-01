import type { LangfuseTracer } from "../telemetry/langfuse.js";
import { ProactiveCoalescer, type CoalescedEntry } from "./coalescer.js";
import {
  buildContextReceipt,
  dispatchTerminalDelivery,
  endProactiveSpan,
  extractProactiveFailure,
} from "./delivery.js";
import {
  createHardGateState,
  evaluateHardGate,
  recordSpokenDelivery,
  toOralPlainText,
  type HardGateConfig,
} from "./hard-gate.js";
import { evaluateSalience, synthesizeCoalescedSpeech } from "./salience-judge.js";
import type {
  ProactiveAuditStore,
  ProactiveDecisionResult,
  ProactiveDeliveryPort,
  ProactiveEvent,
  ProactiveFailure,
  ProactiveHostState,
  ProactiveJudgePort,
} from "./types.js";

const MAX_IN_MEMORY_HISTORY = 100;
const SKIP_CONTEXT_REASONS = new Set([
  "empty_content",
  "expired",
  "duplicate_event_id",
  "dedupe_cooldown",
]);

export interface ProactiveAnnouncerOptions {
  readonly getHostState: () => ProactiveHostState;
  readonly delivery: ProactiveDeliveryPort;
  readonly judge?: ProactiveJudgePort;
  readonly auditStore?: ProactiveAuditStore;
  readonly tracer?: LangfuseTracer;
  readonly hardGateConfig?: HardGateConfig;
  readonly coalesceWindowMs?: number;
  readonly maxCoalesceBatchSize?: number;
  readonly redactSecrets?: (text: string) => string;
  readonly now?: () => number;
}

/**
 * Cohesive deep module owning full-platform proactive broadcast arbitration:
 * Layer 0 deterministic hard gates -> Layer 1 hybrid semantic salience judge ->
 * Layer 2 burst coalescing -> serialized embodied delivery & audit logging.
 */
export class ProactiveAnnouncer {
  private readonly now: () => number;
  private readonly redact: (text: string) => string;
  private readonly gateState = createHardGateState();
  private readonly history: ProactiveDecisionResult[] = [];
  private readonly listeners = new Set<(record: ProactiveDecisionResult) => void>();
  private readonly coalescer: ProactiveCoalescer;
  private deliveryChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: ProactiveAnnouncerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.redact = options.redactSecrets ?? ((t) => t);
    if (options.auditStore) {
      try {
        this.history.push(...options.auditStore.listRecent(MAX_IN_MEMORY_HISTORY));
      } catch {
        // Ignore startup audit load failures; live writes surface independently.
      }
    }
    this.coalescer = new ProactiveCoalescer({
      windowMs: options.coalesceWindowMs,
      maxBatchSize: options.maxCoalesceBatchSize,
      onFlush: (groupKey, batch) => this.flushCoalescedBatch(groupKey, batch),
    });
  }

  subscribe(listener: (record: ProactiveDecisionResult) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  recentHistory(limit = 30): ProactiveDecisionResult[] {
    return this.history.slice(0, Math.max(0, limit));
  }

  async flushPendingCoalesced(): Promise<void> {
    await this.coalescer.flushAll();
    await this.deliveryChain;
  }

  close(): void {
    this.closed = true;
    this.coalescer.close();
    this.listeners.clear();
  }

  /** Single entry point for all background event sources. */
  async submit(event: ProactiveEvent): Promise<ProactiveDecisionResult> {
    const startedAtMs = this.now();
    if (this.closed) {
      return this.finalizeRecord({
        eventId: event.id,
        source: event.source,
        category: event.category,
        action: "silent_record",
        gateStage: "hard_gate",
        spoken: false,
        channel: "none",
        followUpExpected: false,
        reason: "ProactiveAnnouncer is closed",
        suppressedReason: "announcer_closed",
        decidedAt: new Date(startedAtMs).toISOString(),
        latencyMs: 0,
      });
    }

    const span = this.options.tracer?.start(
      "proactive.announce",
      "span",
      event.traceContext ?? { traceId: "", traceName: "proactive.announce" },
      {
        "langfuse.observation.input": {
          eventId: event.id,
          source: event.source,
          category: event.category,
          contract: event.contract,
          urgencyHint: event.urgencyHint ?? "normal",
          title: event.title,
        },
      },
      startedAtMs,
    );

    const host = this.options.getHostState();
    const hardVerdict = evaluateHardGate(
      event,
      host,
      this.gateState,
      startedAtMs,
      this.options.hardGateConfig,
    );

    if (hardVerdict.outcome === "terminal") {
      if (!SKIP_CONTEXT_REASONS.has(hardVerdict.suppressedReason)) {
        this.recordContextSafely(event, host.foregroundActive);
      }
      const result = this.finalizeRecord(
        await dispatchTerminalDelivery({
          delivery: this.options.delivery,
          event,
          action: hardVerdict.action,
          reason: hardVerdict.reason,
          suppressedReason: hardVerdict.suppressedReason,
          startedAtMs,
          nowMs: this.now(),
          gateStage: "hard_gate",
          osSilent: Boolean(hardVerdict.osSilent),
          redact: this.redact,
        }),
        hardVerdict.suppressedReason !== "duplicate_event_id",
      );
      endProactiveSpan(span, result, this.now());
      return result;
    }

    let action: "speak_now" | "speak_coalesced" = "speak_now";
    let spokenText = toOralPlainText(
      this.redact(event.spokenCandidate || event.rawSummary || event.title),
    );
    let followUpExpected = Boolean(
      event.followUpExpected ?? (event.category === "approval_needed"),
    );
    let expressionHint = event.expressionHint;
    let reason = hardVerdict.reason;
    let judgeError: ProactiveFailure | undefined;

    if (hardVerdict.outcome === "needs_judge") {
      const judged = await evaluateSalience({
        event,
        host,
        recentHistory: this.history,
        judge: this.options.judge,
        nowMs: this.now(),
        redactSecrets: this.redact,
      });
      judgeError = judged.judgeError;
      if (judged.action === "silent_record" || judged.action === "visual_only") {
        this.recordContextSafely(event, host.foregroundActive);
        const result = this.finalizeRecord(
          await dispatchTerminalDelivery({
            delivery: this.options.delivery,
            event,
            action: judged.action,
            reason: judged.reason,
            suppressedReason:
              judged.action === "silent_record" ? "salience_filtered" : "salience_visual_only",
            startedAtMs,
            nowMs: this.now(),
            gateStage: "salience_judge",
            osSilent: false,
            redact: this.redact,
            upstreamError: judgeError,
          }),
        );
        endProactiveSpan(span, result, this.now());
        return result;
      }
      action = judged.action;
      spokenText = judged.spokenText ? this.redact(judged.spokenText) : spokenText;
      followUpExpected = judged.followUpExpected;
      expressionHint = judged.expressionHint ?? expressionHint;
      reason = judged.reason;
    }

    if (!spokenText.trim()) {
      this.recordContextSafely(event, host.foregroundActive);
      const result = this.finalizeRecord(
        await dispatchTerminalDelivery({
          delivery: this.options.delivery,
          event,
          action: "silent_record",
          reason: "Oral summary resolved to empty text",
          suppressedReason: "empty_speech",
          startedAtMs,
          nowMs: this.now(),
          gateStage: "salience_judge",
          osSilent: false,
          redact: this.redact,
          upstreamError: judgeError,
        }),
      );
      endProactiveSpan(span, result, this.now());
      return result;
    }

    const entry = {
      event,
      spokenText,
      followUpExpected,
      expressionHint,
      reason,
      startedAtMs,
      ...(judgeError ? { judgeError } : {}),
    };
    const result =
      action === "speak_coalesced"
        ? await this.coalescer.enqueue(event.threadKey || event.source, entry)
        : await this.enqueueSpeechDelivery([entry]);
    endProactiveSpan(span, result, this.now());
    return result;
  }

  private recordContextSafely(event: ProactiveEvent, syncActiveSession: boolean): void {
    const receipt = buildContextReceipt(event, this.redact);
    if (!receipt) return;
    try {
      this.options.delivery.recordContext(receipt, syncActiveSession);
    } catch {
      // Context recording must never crash announcement arbitration.
    }
  }

  private async flushCoalescedBatch(_groupKey: string, batch: CoalescedEntry[]): Promise<void> {
    if (batch.length === 0) return;
    try {
      const host = this.options.getHostState();
      const mergedText = await synthesizeCoalescedSpeech({
        items: batch.map((item) => ({ event: item.event, spokenText: item.spokenText })),
        language: host.language,
        judge: this.options.judge,
      });
      const combined = await this.enqueueSpeechDelivery(batch, mergedText);
      for (const entry of batch) {
        entry.resolve(
          entry.event.id === combined.eventId
            ? combined
            : {
                ...combined,
                eventId: entry.event.id,
                source: entry.event.source,
                category: entry.event.category,
              },
        );
      }
    } catch (error) {
      const nowMs = this.now();
      const failure = extractProactiveFailure("proactive.coalesce", error, this.redact);
      const mergedIds = batch.length > 1 ? batch.map((e) => e.event.id) : undefined;
      for (const entry of batch) {
        entry.resolve(
          this.finalizeRecord({
            eventId: entry.event.id,
            source: entry.event.source,
            category: entry.event.category,
            action: batch.length > 1 ? "speak_coalesced" : "speak_now",
            gateStage: "coalescer",
            spoken: false,
            channel: "none",
            followUpExpected: false,
            reason: `Coalesced flush failed: ${failure.reason}`,
            suppressedReason: "coalesce_error",
            ...(mergedIds ? { mergedEventIds: mergedIds } : {}),
            decidedAt: new Date(nowMs).toISOString(),
            latencyMs: Math.max(0, nowMs - entry.startedAtMs),
            error: failure,
          }),
        );
      }
    }
  }

  private enqueueSpeechDelivery(
    entries: ReadonlyArray<Omit<CoalescedEntry, "resolve">>,
    overrideSpokenText?: string,
  ): Promise<ProactiveDecisionResult> {
    const DELIVERY_WATCHDOG_MS = 90_000;
    return new Promise<ProactiveDecisionResult>((resolve) => {
      this.deliveryChain = this.deliveryChain
        .then(async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const work = this.performSpeechDelivery(entries, overrideSpokenText);
          work.catch(() => {});
          try {
            const result = await Promise.race([
              work,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  reject(
                    Object.assign(
                      new Error(`Proactive speech delivery timed out after ${DELIVERY_WATCHDOG_MS}ms`),
                      { stage: "proactive.delivery", code: "ETIMEDOUT" },
                    ),
                  );
                }, DELIVERY_WATCHDOG_MS);
              }),
            ]);
            resolve(result);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        })
        .catch((error) => {
          const primary = entries[0]!;
          const nowMs = this.now();
          const failure = extractProactiveFailure("proactive.delivery", error, this.redact);
          resolve(
            this.finalizeRecord({
              eventId: primary.event.id,
              source: primary.event.source,
              category: primary.event.category,
              action: entries.length > 1 ? "speak_coalesced" : "speak_now",
              gateStage: "delivery",
              spoken: false,
              channel: "none",
              followUpExpected: false,
              reason: `Delivery failed: ${failure.reason}`,
              suppressedReason: "delivery_error",
              ...(entries.length > 1 ? { mergedEventIds: entries.map((e) => e.event.id) } : {}),
              decidedAt: new Date(nowMs).toISOString(),
              latencyMs: Math.max(0, nowMs - primary.startedAtMs),
              error: failure,
            }),
          );
        });
    });
  }

  private async performSpeechDelivery(
    entries: ReadonlyArray<Omit<CoalescedEntry, "resolve">>,
    overrideSpokenText?: string,
  ): Promise<ProactiveDecisionResult> {
    const primary = entries[0]!;
    const mergedEventIds = entries.length > 1 ? entries.map((e) => e.event.id) : undefined;
    const action = entries.length > 1 ? "speak_coalesced" : "speak_now";
    const upstreamJudgeError = entries.find((e) => e.judgeError)?.judgeError;

    if (this.closed) {
      const nowMs = this.now();
      return this.finalizeRecord({
        eventId: primary.event.id,
        source: primary.event.source,
        category: primary.event.category,
        action: "silent_record",
        gateStage: "delivery",
        spoken: false,
        channel: "none",
        followUpExpected: false,
        reason: "ProactiveAnnouncer closed before delivery started",
        suppressedReason: "announcer_closed",
        ...(mergedEventIds ? { mergedEventIds } : {}),
        decidedAt: new Date(nowMs).toISOString(),
        latencyMs: Math.max(0, nowMs - primary.startedAtMs),
        ...(upstreamJudgeError ? { error: upstreamJudgeError } : {}),
      });
    }

    const host = this.options.getHostState();
    const isCritical = entries.some((e) => e.event.urgencyHint === "critical");
    const spokenText = (overrideSpokenText || primary.spokenText).trim();
    const followUpExpected = entries.some((e) => e.followUpExpected);
    const followUpWindowMs = entries.reduce<number | undefined>(
      (max, e) =>
        e.event.followUpWindowMs !== undefined
          ? Math.max(max ?? 0, e.event.followUpWindowMs)
          : max,
      undefined,
    );

    const downgrade = async (
      termAction: "os_notification" | "visual_only",
      reason: string,
      suppressedReason: string,
      osSilent: boolean,
    ) => {
      for (const e of entries) this.recordContextSafely(e.event, host.foregroundActive);
      return this.finalizeRecord(
        await dispatchTerminalDelivery({
          delivery: this.options.delivery,
          event: primary.event,
          action: termAction,
          reason,
          suppressedReason,
          startedAtMs: primary.startedAtMs,
          nowMs: this.now(),
          gateStage: "hard_gate",
          osSilent,
          redact: this.redact,
          bodyOverride: spokenText,
          mergedEventIds,
          upstreamError: upstreamJudgeError,
        }),
      );
    };

    if (!host.foregroundActive) {
      return downgrade("os_notification", "App moved to background before speech started", "app_background", host.isQuietHoursNow && !isCritical);
    }
    if (host.isQuietHoursNow && !isCritical) {
      return downgrade("visual_only", "Quiet hours started before speech began", "quiet_hours_suppressed", false);
    }
    if (
      host.exclusiveStagePluginId &&
      !isCritical &&
      entries.every((e) => e.event.source !== `plugin:${host.exclusiveStagePluginId}`)
    ) {
      return downgrade(
        "visual_only",
        `Exclusive stage "${host.exclusiveStagePluginId}" started before speech began`,
        "exclusive_stage_active",
        false,
      );
    }

    const contextNote = entries
      .map((e) => buildContextReceipt(e.event, this.redact))
      .filter(Boolean)
      .join("\n");

    if (!primary.event.voiceOnly) {
      try {
        this.options.delivery.showVisual({
          title: primary.event.title,
          body: spokenText,
          expressionHint: primary.expressionHint,
          isWarning: isCritical || primary.event.category === "alert",
        });
      } catch {
        // Visual feedback must never block spoken delivery.
      }
    }

    const outcome = await this.options.delivery.speak({
      voiceOnly: primary.event.voiceOnly,
      signal: primary.event.signal,
      id: mergedEventIds ? `proactive_batch_${primary.event.id}` : `proactive_${primary.event.id}`,
      spokenText,
      contextNote,
      delivery: isCritical ? "interrupt" : "when_idle",
      verbatim: primary.event.verbatim !== false,
      followUpExpected,
      ...(followUpWindowMs !== undefined ? { followUpWindowMs } : {}),
      respectQuietHours: !isCritical,
      expressionHint: primary.expressionHint,
      taskId: primary.event.taskId,
      traceContext: primary.event.traceContext,
    });

    const settledMs = this.now();
    if (outcome.completed) {
      for (const entry of entries) {
        recordSpokenDelivery(this.gateState, entry.event, settledMs, this.options.hardGateConfig);
      }
    }
    const finalError = outcome.error ?? upstreamJudgeError;

    return this.finalizeRecord({
      eventId: primary.event.id,
      source: primary.event.source,
      category: primary.event.category,
      action,
      gateStage: entries.length > 1 ? "coalescer" : "delivery",
      spoken: outcome.completed,
      channel: outcome.channel,
      spokenText,
      followUpExpected,
      reason: outcome.completed
        ? primary.reason
        : `${primary.reason}（未完整播报：${outcome.interruptedReason ?? outcome.error?.reason ?? "interrupted"}）`,
      ...(!outcome.completed
        ? { suppressedReason: outcome.interruptedReason ?? "speak_interrupted" }
        : {}),
      ...(mergedEventIds ? { mergedEventIds } : {}),
      decidedAt: new Date(settledMs).toISOString(),
      latencyMs: Math.max(0, settledMs - primary.startedAtMs),
      ...(finalError ? { error: finalError } : {}),
      ...(outcome.deliveryEvidence ? { deliveryEvidence: outcome.deliveryEvidence } : {}),
    });
  }

  private finalizeRecord(
    record: ProactiveDecisionResult,
    persistAudit = true,
  ): ProactiveDecisionResult {
    this.history.unshift(record);
    if (this.history.length > MAX_IN_MEMORY_HISTORY) this.history.length = MAX_IN_MEMORY_HISTORY;
    if (persistAudit) {
      try {
        this.options.auditStore?.save(record);
      } catch {
        // Audit persistence failures must not break broadcast delivery.
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Isolate subscriber errors.
      }
    }
    return record;
  }
}

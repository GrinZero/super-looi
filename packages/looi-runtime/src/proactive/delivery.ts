import type { LangfuseTracer } from "../telemetry/langfuse.js";
import type {
  ProactiveDecisionResult,
  ProactiveDeliveryPort,
  ProactiveEvent,
  ProactiveFailure,
} from "./types.js";

export function buildContextReceipt(
  event: ProactiveEvent,
  redact: (text: string) => string,
): string {
  const base =
    event.contextReceipt?.trim() ||
    `[${event.source}:${event.category}] ${event.title}: ${event.rawSummary}`.trim();
  return redact(base).slice(0, 600);
}

export function extractProactiveFailure(
  stage: string,
  error: unknown,
  redact: (text: string) => string,
): ProactiveFailure {
  if (error && typeof error === "object") {
    const info = error as { stage?: unknown; code?: unknown; reason?: unknown; message?: unknown };
    return {
      stage: typeof info.stage === "string" && info.stage ? info.stage : stage,
      ...(typeof info.code === "string" || typeof info.code === "number" ? { code: info.code } : {}),
      reason: redact(
        (typeof info.reason === "string" && info.reason) ||
          (typeof info.message === "string" && info.message) ||
          String(error),
      ),
    };
  }
  return { stage, code: "ERR_PROACTIVE_DELIVERY", reason: redact(String(error)) };
}

export async function dispatchTerminalDelivery(input: {
  readonly delivery: ProactiveDeliveryPort;
  readonly event: ProactiveEvent;
  readonly action: "silent_record" | "visual_only" | "os_notification";
  readonly reason: string;
  readonly suppressedReason: string;
  readonly startedAtMs: number;
  readonly nowMs: number;
  readonly gateStage: "hard_gate" | "salience_judge";
  readonly osSilent: boolean;
  readonly redact: (text: string) => string;
  readonly bodyOverride?: string;
  readonly mergedEventIds?: readonly string[];
  readonly upstreamError?: ProactiveFailure;
}): Promise<ProactiveDecisionResult> {
  const { delivery, event, redact } = input;
  const action = event.voiceOnly ? "silent_record" : input.action;
  let deliveryError: ProactiveFailure | undefined = input.upstreamError;
  let channel: ProactiveDecisionResult["channel"] = "none";
  const body =
    input.bodyOverride ?? redact(event.spokenCandidate || event.rawSummary || event.title);

  if (action === "visual_only") {
    channel = "visual_only";
    try {
      delivery.showVisual({
        title: event.title,
        body,
        expressionHint: event.expressionHint,
        isWarning: event.category === "alert" || event.urgencyHint === "critical",
      });
    } catch (error) {
      deliveryError = extractProactiveFailure("proactive.visual", error, redact);
    }
  } else if (action === "os_notification" && delivery.postOsNotification) {
    const OS_NOTIFICATION_TIMEOUT_MS = 15_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const notifyPromise = delivery.postOsNotification({
        id: event.id,
        title: event.title,
        body,
        silent: input.osSilent,
        ruleId: event.ruleId,
        runId: event.runId,
        sessionId: event.sessionId,
      });
      notifyPromise.catch(() => {});
      const notified = await Promise.race([
        notifyPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              Object.assign(
                new Error(`OS notification timed out after ${OS_NOTIFICATION_TIMEOUT_MS}ms`),
                { stage: "proactive.os_notification", code: "ETIMEDOUT" },
              ),
            );
          }, OS_NOTIFICATION_TIMEOUT_MS);
        }),
      ]);
      if (notified === false) {
        deliveryError = {
          stage: "proactive.os_notification",
          code: "ERR_OS_NOTIFICATION_UNAVAILABLE",
          reason: "Native notification bridge returned false",
        };
      } else {
        channel = "os_notification";
      }
    } catch (error) {
      deliveryError = extractProactiveFailure("proactive.os_notification", error, redact);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    eventId: event.id,
    source: event.source,
    category: event.category,
    action,
    gateStage: input.gateStage,
    spoken: false,
    channel,
    followUpExpected: false,
    reason: input.reason,
    suppressedReason: input.suppressedReason,
    ...(input.mergedEventIds ? { mergedEventIds: input.mergedEventIds } : {}),
    decidedAt: new Date(input.nowMs).toISOString(),
    latencyMs: Math.max(0, input.nowMs - input.startedAtMs),
    ...(deliveryError ? { error: deliveryError } : {}),
  };
}

export function endProactiveSpan(
  span: ReturnType<LangfuseTracer["start"]> | undefined,
  result: ProactiveDecisionResult,
  nowMs: number,
): void {
  if (!span) return;
  span.end(
    {
      "proactive.event_id": result.eventId,
      "proactive.channel": result.channel,
      "proactive.spoken": result.spoken,
      ...(result.deliveryEvidence?.noticeId
        ? { "voice.notice_id": result.deliveryEvidence.noticeId }
        : {}),
      ...(result.deliveryEvidence?.silentCompletion !== undefined
        ? { "proactive.silent_completion": result.deliveryEvidence.silentCompletion }
        : {}),
      ...(result.deliveryEvidence
        ? { "proactive.delivery_evidence": result.deliveryEvidence }
        : {}),
      "langfuse.observation.output": {
        action: result.action,
        spoken: result.spoken,
        channel: result.channel,
        followUpExpected: result.followUpExpected,
        reason: result.reason,
        ...(result.suppressedReason ? { suppressedReason: result.suppressedReason } : {}),
        ...(result.deliveryEvidence ? { deliveryEvidence: result.deliveryEvidence } : {}),
      },
      ...(result.error
        ? {
            "langfuse.observation.level": "ERROR",
            "langfuse.observation.status_message": result.error.reason,
            "langfuse.observation.metadata.failureStage": result.error.stage,
            ...(result.error.code !== undefined
              ? { "langfuse.observation.metadata.errorCode": result.error.code }
              : {}),
          }
        : {}),
    },
    nowMs,
  );
}

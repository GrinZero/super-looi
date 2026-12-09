import { randomUUID } from "node:crypto";
import type { LanHttpRequest, LanHttpResponse, PluginContext, PluginTraceContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type {
  GitHubPluginState,
  GitHubTriggerLogEntry,
  GitHubTriggerRule,
} from "../contracts.js";
import { GITHUB_PLUGIN_ID } from "../manifest.js";
import { buildTriggerPrompt, detectLoopOrSelfEvent, matchTriggerRule } from "./matcher.js";
import { jsonHttpResponse, normalizeWebhookPath } from "./state-helpers.js";
import type { GitHubTriggerStore } from "./trigger-store.js";
import {
  normalizeGitHubWebhook,
  verifyGitHubWebhookSignature,
  type NormalizedGitHubEvent,
  type ParsedGitHubWebhook,
} from "./webhook.js";

export interface WebhookHandlerDeps {
  ctx: PluginContext<GitHubPluginState>;
  triggerStore: GitHubTriggerStore;
  readWebhookSecret: () => string;
  now: () => number;
  isStopped: () => boolean;
  activeAbortControllers: Set<AbortController>;
  pendingDispatches: Set<Promise<void>>;
  onPendingDelta: (delta: number) => void;
  appendLog: (entry: GitHubTriggerLogEntry) => void;
  updateLog: (triggerId: string, patch: Partial<GitHubTriggerLogEntry>) => void;
}

export function handleGitHubWebhookRequest(
  deps: WebhookHandlerDeps,
  req: LanHttpRequest,
): LanHttpResponse {
  const reqPath = normalizeWebhookPath(req.path);
  const configuredPath = normalizeWebhookPath(deps.ctx.getState().webhookPath);

  if (req.method === "GET" && (reqPath === "/health" || reqPath === configuredPath)) {
    const st = deps.ctx.getState();
    return jsonHttpResponse(200, {
      ok: true,
      plugin: GITHUB_PLUGIN_ID,
      listening: true,
      cliStatus: st.cliStatus,
      installedSkills: st.installedSkills,
    });
  }

  if (reqPath !== configuredPath) {
    return jsonHttpResponse(404, {
      ok: false,
      stage: "github.webhook.route",
      code: "ERR_GITHUB_WEBHOOK_NOT_FOUND",
      reason: `Unknown path ${req.path}`,
    });
  }

  if (req.method !== "POST") {
    return jsonHttpResponse(405, {
      ok: false,
      stage: "github.webhook.method",
      code: "ERR_GITHUB_METHOD_NOT_ALLOWED",
      reason: "GitHub webhook endpoint only accepts POST and GET",
    });
  }

  if (deps.isStopped() || !deps.ctx.scope.active) {
    return jsonHttpResponse(503, {
      ok: false,
      stage: "github.webhook.stopped",
      code: "ERR_GITHUB_STOPPED",
      reason: "GitHub connector plugin is stopping",
    });
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    headers[k.toLowerCase()] = v;
  }

  const receivedAt = new Date(deps.now()).toISOString();
  if (!verifyGitHubWebhookSignature(headers["x-hub-signature-256"], deps.readWebhookSecret(), req.bodyText)) {
    deps.appendLog({
      id: `trg_${randomUUID()}`,
      deliveryId: headers["x-github-delivery"]?.trim() || `unauth_${deps.now()}`,
      receivedAt,
      eventKind: "unknown",
      rawEventHeader: headers["x-github-event"] || "unknown",
      repository: "-",
      objectLabel: "Webhook",
      title: "Unauthorized webhook rejected",
      actorLogin: "-",
      outcome: "rejected_auth",
      reason: "Invalid or missing X-Hub-Signature-256",
    });
    return jsonHttpResponse(401, {
      ok: false,
      stage: "github.webhook.auth",
      code: "ERR_GITHUB_WEBHOOK_SIGNATURE",
      reason: "Invalid or missing X-Hub-Signature-256 header",
    });
  }

  let parsed: ParsedGitHubWebhook;
  try {
    parsed = normalizeGitHubWebhook(headers, req.bodyText);
  } catch (error) {
    const failure = extractPluginFailure(error, "github.webhook.parse", "ERR_GITHUB_WEBHOOK_INVALID");
    return jsonHttpResponse(400, {
      ok: false,
      stage: failure.stage,
      code: failure.code ?? "ERR_GITHUB_WEBHOOK_INVALID",
      reason: failure.reason,
    });
  }

  if (parsed.kind === "ping") {
    return jsonHttpResponse(200, {
      ok: true,
      status: "pong",
      deliveryId: parsed.deliveryId,
      zen: parsed.zen,
      ...(parsed.repository ? { repository: parsed.repository } : {}),
    });
  }

  const event = parsed;
  const baseEntry = {
    deliveryId: event.deliveryId,
    receivedAt,
    eventKind: event.eventKind,
    rawEventHeader: event.rawEventHeader,
    repository: event.repository,
    objectLabel: event.objectLabel,
    title: event.title,
    actorLogin: event.actorLogin,
    ...(event.url ? { url: event.url } : {}),
  };

  if (deps.triggerStore.isDuplicateOrMarkDelivery(event.deliveryId, deps.now())) {
    deps.appendLog({
      id: `trg_${randomUUID()}`,
      ...baseEntry,
      outcome: "deduplicated",
      reason: "Duplicate GitHub delivery ignored",
    });
    return jsonHttpResponse(200, {
      ok: true,
      status: "deduplicated",
      deliveryId: event.deliveryId,
    });
  }

  const state = deps.ctx.getState();
  const loopReason = detectLoopOrSelfEvent(event, {
    ignoreSelfActor: state.ignoreSelfActor,
    authenticatedUser: state.user,
  });
  if (loopReason) {
    deps.appendLog({
      id: `trg_${randomUUID()}`,
      ...baseEntry,
      outcome: "ignored_self",
      reason: loopReason,
    });
    return jsonHttpResponse(200, {
      ok: true,
      status: "ignored_self",
      reason: loopReason,
    });
  }

  const matchedRule = matchTriggerRule(event, state.rules, state.user?.login);
  if (!matchedRule) {
    deps.appendLog({
      id: `trg_${randomUUID()}`,
      ...baseEntry,
      outcome: "filtered_out",
      reason: "No enabled trigger rule matched event",
    });
    return jsonHttpResponse(200, {
      ok: true,
      status: "filtered_out",
      reason: "No enabled trigger rule matched event",
    });
  }

  const triggerId = `trg_${randomUUID()}`;
  deps.appendLog({
    id: triggerId,
    ...baseEntry,
    ruleId: matchedRule.id,
    ruleName: matchedRule.name,
    sessionId: event.sessionId,
    outcome: "queued",
  });

  deps.onPendingDelta(1);
  const eventSpan = deps.ctx.telemetry.startSpan("plugin.github.event", {
    type: "event",
    input: {
      deliveryId: event.deliveryId,
      eventKind: event.eventKind,
      repository: event.repository,
      ruleId: matchedRule.id,
      ruleName: matchedRule.name,
    },
    metadata: { triggerId, sessionId: event.sessionId },
  });
  eventSpan.end({ output: { status: "queued", triggerId } });
  const taskPromise = dispatchTriggeredTask(deps, triggerId, event, matchedRule, eventSpan.context);
  deps.pendingDispatches.add(taskPromise);
  void taskPromise.finally(() => {
    deps.pendingDispatches.delete(taskPromise);
  });

  return jsonHttpResponse(202, {
    ok: true,
    status: "queued",
    triggerId,
    sessionId: event.sessionId,
    ruleId: matchedRule.id,
  });
}

async function dispatchTriggeredTask(
  deps: WebhookHandlerDeps,
  triggerId: string,
  event: NormalizedGitHubEvent,
  rule: GitHubTriggerRule,
  parentTraceContext?: PluginTraceContext,
): Promise<void> {
  const controller = new AbortController();
  deps.activeAbortControllers.add(controller);

  try {
    if (deps.isStopped() || !deps.ctx.scope.active || !deps.ctx.ai) {
      return;
    }

    await deps.ctx.telemetry.withSpan(
      "plugin.github.dispatch",
      {
        type: "span",
        parent: parentTraceContext,
        metadata: { triggerId, ruleId: rule.id, repository: event.repository },
      },
      async (span) => {
        deps.updateLog(triggerId, { outcome: "running" });
        const prompt = buildTriggerPrompt(event, rule, deps.ctx.getState().instanceUrl);
        const result = await deps.ctx.ai!.runBackgroundTask(prompt, {
          sessionId: event.sessionId,
          signal: controller.signal,
          traceContext: span.context,
        });

        if (controller.signal.aborted || deps.isStopped() || !deps.ctx.scope.active) {
          span.end({ metadata: { cancelled: true } });
          return;
        }

        const finishedAt = new Date(deps.now()).toISOString();
        const answerPreview = result.answer.trim().slice(0, 280);
        deps.updateLog(triggerId, {
          outcome: "succeeded",
          taskId: result.taskId,
          ...(answerPreview ? { answerPreview } : {}),
          ...(result.blockedApprovals?.length ? { blockedApprovals: [...result.blockedApprovals] } : {}),
          finishedAt,
        });
        span.end({ output: { taskId: result.taskId, sessionId: result.sessionId } });

        if (rule.voiceNotify && !deps.isStopped() && deps.ctx.scope.active) {
          const spokenText = `GitHub ${event.repository} ${event.objectLabel}: ${rule.name}`;
          if (deps.ctx.ai!.proposeAnnouncement) {
            void deps.ctx.ai!
              .proposeAnnouncement({
                id: `github_${triggerId}`,
                category: "task_result",
                contract: "external_push",
                dedupeKey: `github:${event.repository}:${event.objectLabel}:${rule.id}`,
                threadKey: `github:${event.repository}`,
                title: `GitHub ${event.repository} ${event.objectLabel}`,
                rawSummary: answerPreview || spokenText,
                spokenCandidate: spokenText,
                contextReceipt: `[GitHub ${event.repository} ${event.objectLabel}] ${rule.name}: ${answerPreview || "completed"}`,
                urgencyHint: "normal",
                ...(result.taskId ? { taskId: result.taskId } : {}),
                ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                traceContext: span.context,
              })
              .then((outcome) => {
                if (!outcome.error || deps.isStopped() || !deps.ctx.scope.active) return;
                deps.ctx.setLastError({
                  stage: outcome.error.stage,
                  ...(outcome.error.code !== undefined ? { code: outcome.error.code } : {}),
                  reason: outcome.error.reason,
                });
              })
              .catch((speakErr) => {
                if (deps.isStopped() || !deps.ctx.scope.active) return;
                const failure = extractPluginFailure(
                  speakErr,
                  "github.trigger.voice_notify",
                  "ERR_GITHUB_VOICE_NOTIFY",
                );
                deps.ctx.setLastError(failure);
              });
          } else if (!deps.ctx.ai!.isQuietHoursNow()) {
            void deps.ctx.ai!
              .speak({
                spokenText,
                contextNote: `GitHub trigger ${triggerId}`,
                delivery: "when_idle",
                capturePolicy: "muted_broadcast",
                verbatim: true,
                respectQuietHours: true,
                closeToStandbyOnComplete: true,
              })
              .catch((speakErr) => {
                if (deps.isStopped() || !deps.ctx.scope.active) return;
                const failure = extractPluginFailure(
                  speakErr,
                  "github.trigger.voice_notify",
                  "ERR_GITHUB_VOICE_NOTIFY",
                );
                deps.ctx.setLastError(failure);
              });
          }
        }
      },
    );
  } catch (error) {
    if (controller.signal.aborted || deps.isStopped() || !deps.ctx.scope.active) {
      return;
    }
    const failure = extractPluginFailure(error, "github.trigger.dispatch", "ERR_GITHUB_TASK_FAILED");
    deps.ctx.setLastError(failure);
    deps.updateLog(triggerId, {
      outcome: "failed",
      error: failure,
      reason: failure.reason,
      finishedAt: new Date(deps.now()).toISOString(),
    });
  } finally {
    deps.activeAbortControllers.delete(controller);
    if (!deps.isStopped() && deps.ctx.scope.active) {
      deps.onPendingDelta(-1);
    }
  }
}

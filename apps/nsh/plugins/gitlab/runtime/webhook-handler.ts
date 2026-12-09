import { randomUUID } from "node:crypto";
import type { LanHttpRequest, LanHttpResponse, PluginContext, PluginTraceContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure, PluginKernelError } from "../../../runtime/plugins/errors.js";
import type {
  GitLabPluginState,
  GitLabTriggerLogEntry,
  GitLabTriggerRule,
} from "../contracts.js";
import { GITLAB_PLUGIN_ID } from "../manifest.js";
import { buildTriggerPrompt, detectLoopOrSelfEvent, matchTriggerRule } from "./matcher.js";
import { jsonHttpResponse, normalizeWebhookPath } from "./state-helpers.js";
import type { GitLabTriggerStore } from "./trigger-store.js";
import { normalizeGitLabWebhook, verifyGitLabWebhookToken, type NormalizedGitLabEvent } from "./webhook.js";

export interface WebhookHandlerDeps {
  ctx: PluginContext<GitLabPluginState>;
  triggerStore: GitLabTriggerStore;
  readWebhookSecret: () => string;
  now: () => number;
  isStopped: () => boolean;
  activeAbortControllers: Set<AbortController>;
  pendingDispatches: Set<Promise<void>>;
  onPendingDelta: (delta: number) => void;
  appendLog: (entry: GitLabTriggerLogEntry) => void;
  updateLog: (triggerId: string, patch: Partial<GitLabTriggerLogEntry>) => void;
}

export function handleGitLabWebhookRequest(
  deps: WebhookHandlerDeps,
  req: LanHttpRequest,
): LanHttpResponse {
  const reqPath = normalizeWebhookPath(req.path);
  const configuredPath = normalizeWebhookPath(deps.ctx.getState().webhookPath);

  if (req.method === "GET" && (reqPath === "/health" || reqPath === configuredPath)) {
    const st = deps.ctx.getState();
    return jsonHttpResponse(200, {
      ok: true,
      plugin: GITLAB_PLUGIN_ID,
      listening: true,
      cliStatus: st.cliStatus,
      installedSkills: st.installedSkills,
    });
  }

  if (reqPath !== configuredPath) {
    return jsonHttpResponse(404, {
      ok: false,
      stage: "gitlab.webhook.route",
      code: "ERR_GITLAB_WEBHOOK_NOT_FOUND",
      reason: `Unknown path ${req.path}`,
    });
  }

  if (req.method !== "POST") {
    return jsonHttpResponse(405, {
      ok: false,
      stage: "gitlab.webhook.method",
      code: "ERR_GITLAB_METHOD_NOT_ALLOWED",
      reason: "GitLab webhook endpoint only accepts POST and GET",
    });
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    headers[k.toLowerCase()] = v;
  }

  const receivedAt = new Date(deps.now()).toISOString();
  if (!verifyGitLabWebhookToken(headers["x-gitlab-token"], deps.readWebhookSecret())) {
    deps.appendLog({
      id: `trg_${randomUUID()}`,
      deliveryId: headers["x-gitlab-event-uuid"]?.trim() || `unauth_${deps.now()}`,
      receivedAt,
      eventKind: "unknown",
      rawEventHeader: headers["x-gitlab-event"] || "unknown",
      projectPath: "-",
      objectLabel: "Webhook",
      title: "Unauthorized webhook rejected",
      actorUsername: "-",
      outcome: "rejected_auth",
      reason: "Invalid or missing X-Gitlab-Token",
    });
    return jsonHttpResponse(401, {
      ok: false,
      stage: "gitlab.webhook.auth",
      code: "ERR_GITLAB_WEBHOOK_TOKEN",
      reason: "Invalid or missing X-Gitlab-Token header",
    });
  }

  let event: NormalizedGitLabEvent;
  try {
    event = normalizeGitLabWebhook(headers, req.bodyText);
  } catch (error) {
    const failure = extractPluginFailure(error, "gitlab.webhook.parse", "ERR_GITLAB_WEBHOOK_INVALID");
    return jsonHttpResponse(400, {
      ok: false,
      stage: failure.stage,
      code: failure.code ?? "ERR_GITLAB_WEBHOOK_INVALID",
      reason: failure.reason,
    });
  }

  const baseEntry = {
    deliveryId: event.deliveryId,
    receivedAt,
    eventKind: event.eventKind,
    rawEventHeader: event.rawEventHeader,
    projectPath: event.projectPath,
    objectLabel: event.objectLabel,
    title: event.title,
    actorUsername: event.actorUsername,
    ...(event.url ? { url: event.url } : {}),
  };

  if (deps.triggerStore.markDeliveryIfNew(event.deliveryId, deps.now())) {
    deps.appendLog({
      id: `trg_${randomUUID()}`,
      ...baseEntry,
      outcome: "deduplicated",
      reason: "Duplicate GitLab delivery ignored",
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

  const matchedRule = matchTriggerRule(event, state.rules, state.user?.username);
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
  const eventSpan = deps.ctx.telemetry.startSpan("plugin.gitlab.event", {
    type: "event",
    input: {
      deliveryId: event.deliveryId,
      eventKind: event.eventKind,
      projectPath: event.projectPath,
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
  event: NormalizedGitLabEvent,
  rule: GitLabTriggerRule,
  parentTraceContext?: PluginTraceContext,
): Promise<void> {
  const controller = new AbortController();
  deps.activeAbortControllers.add(controller);

  try {
    if (deps.isStopped() || !deps.ctx.scope.active || !deps.ctx.ai) {
      return;
    }

    await deps.ctx.telemetry.withSpan(
      "plugin.gitlab.dispatch",
      {
        type: "span",
        parent: parentTraceContext,
        metadata: { triggerId, ruleId: rule.id, projectPath: event.projectPath },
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
          const spokenText = `GitLab ${event.projectPath} ${event.objectLabel}: ${rule.name}`;
          if (deps.ctx.ai!.proposeAnnouncement) {
            void deps.ctx.ai!
              .proposeAnnouncement({
                id: `gitlab_${triggerId}`,
                category: "task_result",
                contract: "external_push",
                dedupeKey: `gitlab:${event.projectPath}:${event.objectLabel}:${rule.id}`,
                threadKey: `gitlab:${event.projectPath}`,
                title: `GitLab ${event.projectPath} ${event.objectLabel}`,
                rawSummary: answerPreview || spokenText,
                spokenCandidate: spokenText,
                contextReceipt: `[GitLab ${event.projectPath} ${event.objectLabel}] ${rule.name}: ${answerPreview || "completed"}`,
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
                  "gitlab.trigger.voice_notify",
                  "ERR_GITLAB_VOICE_NOTIFY",
                );
                deps.ctx.setLastError(failure);
              });
          } else if (!deps.ctx.ai!.isQuietHoursNow()) {
            void deps.ctx.ai!
              .speak({
                spokenText,
                contextNote: `GitLab trigger ${triggerId}`,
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
                  "gitlab.trigger.voice_notify",
                  "ERR_GITLAB_VOICE_NOTIFY",
                );
                deps.ctx.setLastError(failure);
              });
          }
        }
      },
    );
  } catch (error) {
    // Do not overwrite stop/disabled cleanup with failure logs when aborted by plugin shutdown.
    if (controller.signal.aborted || deps.isStopped() || !deps.ctx.scope.active) {
      return;
    }
    const failure = extractPluginFailure(error, "gitlab.trigger.dispatch", "ERR_GITLAB_TASK_FAILED");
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

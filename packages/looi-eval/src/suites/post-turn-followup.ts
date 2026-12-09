import { DatabaseSync } from "node:sqlite";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentRunResult, AgentTask } from "@super-looi/runtime/agent";
import {
  PostTurnScheduleObserver,
  ScheduleEngine,
  type NativeSchedulePort,
} from "@super-looi/runtime/schedule";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { checkForbiddenPatterns, checkRequiredPatterns } from "../graders.js";
import type {
  EvalCaseBase,
  EvalSuiteAdapter,
  GraderCheck,
  RecordedAssistantPayload,
  SuiteTrialContext,
  SuiteTrialExecution,
} from "../types.js";

export interface PostTurnEvalInput {
  readonly nowIso?: string;
  readonly autoFollowUpEnabled?: boolean;
  readonly manageScheduleMutated?: boolean;
  readonly userPrompt: string;
  readonly task: Partial<AgentTask> & { readonly id: string; readonly sessionId: string };
  readonly result: Partial<AgentRunResult> & { readonly answer: string };
  readonly mockModelJson?: string;
}

export interface PostTurnEvalExpected {
  readonly observed: boolean;
  readonly skippedReason?: string;
  readonly shouldFollowUp: boolean;
  readonly dedupeKeyRegex?: string;
  readonly promptMustContain?: readonly string[];
  readonly promptMustNotContain?: readonly string[];
  readonly maxDelaySeconds?: number;
  readonly minDelaySeconds?: number;
  readonly expectZeroModelCalls?: boolean;
}

function makeNoopNativePort(): NativeSchedulePort {
  return {
    permissionStatus: () => ({ notification: "granted", exactAlarmAllowed: true }),
    requestPermission: async () => ({ notification: "granted", exactAlarmAllowed: true }),
    syncUpcomingAlarms: () => {},
    cancelAlarm: () => {},
    syncQuietHours: () => {},
    postNotification: () => {},
    setAndroidKeepAlive: () => {},
    beginIosBackgroundGrace: () => null,
    endIosBackgroundGrace: () => {},
    drainEvents: () => [],
  };
}

export const postTurnFollowupSuite: EvalSuiteAdapter<PostTurnEvalInput, PostTurnEvalExpected> = {
  id: "post-turn-followup",
  title: "Post-Turn Async Follow-Up Extraction",
  defaultDatasetPath: "evals/datasets/post-turn-followup.jsonl",
  defaultPassThreshold: 0.8,

  validateCase(raw): string[] {
    const errors: string[] = [];
    if (typeof raw.input?.userPrompt !== "string" || !raw.input.userPrompt.trim()) {
      errors.push("input.userPrompt must be a non-empty string");
    }
    if (typeof raw.input?.task?.id !== "string" || typeof raw.input?.task?.sessionId !== "string") {
      errors.push("input.task.id and input.task.sessionId are required");
    }
    if (typeof raw.input?.result?.answer !== "string") {
      errors.push("input.result.answer must be a string");
    }
    if (typeof raw.expected?.observed !== "boolean" || typeof raw.expected?.shouldFollowUp !== "boolean") {
      errors.push("expected.observed and expected.shouldFollowUp must be booleans");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<PostTurnEvalInput, PostTurnEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase, gateway, tracer } = ctx;
    const { input, expected } = evalCase;
    const nowDate = new Date(input.nowIso ?? "2026-12-08T10:00:00.000Z");

    const db = new DatabaseSync(":memory:");
    const store = new SqliteRuntimeStore(db, { now: () => nowDate });
    const engine = new ScheduleEngine({
      store,
      nativePort: makeNoopNativePort(),
      now: () => nowDate,
      getExecutor: () => undefined,
    });

    try {
      const currentSettings = store.getScheduleSettings();
      store.saveScheduleSettings({
        ...currentSettings,
        autoFollowUpEnabled: input.autoFollowUpEnabled ?? true,
      });

      const streamFn = gateway.createStreamFn({
        label: "schedule_observe",
        tracer,
        getTraceContext: () => ctx.traceContext,
        tier: "small",
        mockResponder: (): RecordedAssistantPayload => ({
          content: [
            {
              type: "text",
              text:
                input.mockModelJson ??
                JSON.stringify({ shouldFollowUp: expected.shouldFollowUp }),
            },
          ],
          stopReason: "stop",
          usage: { input: 120, output: 30, totalTokens: 150 },
        }),
      }) as StreamFn;

      const observer = new PostTurnScheduleObserver({
        engine,
        store,
        tracer,
        now: () => nowDate,
        getModelConfig: () => ({
          model: gateway.model,
          providerId: gateway.providerId,
          modelSpec: gateway.resolveModelSpec() as Model<Api>,
          streamFn,
          modelTier: "small",
        }),
      });

      const task: AgentTask = {
        id: input.task.id,
        sessionId: input.task.sessionId,
        workspaceRoot: input.task.workspaceRoot ?? "/workspace",
        prompt: input.task.prompt ?? input.userPrompt,
        lane: input.task.lane ?? "foreground",
        state: input.task.state ?? "succeeded",
        createdAt: input.task.createdAt ?? nowDate.toISOString(),
        updatedAt: input.task.updatedAt ?? nowDate.toISOString(),
        steps: input.task.steps ?? [],
        ...(ctx.traceContext
          ? { trace: { traceId: ctx.traceContext.traceId, spanId: ctx.traceContext.parentSpanId ?? "1".repeat(16) } }
          : {}),
      };

      const result: AgentRunResult = {
        taskId: task.id,
        sessionId: task.sessionId,
        answer: input.result.answer,
        steps: input.result.steps ?? [],
        toolCallsCount: input.result.toolCallsCount ?? 0,
        durationMs: input.result.durationMs ?? 100,
        finishReason: input.result.finishReason ?? "stop",
        runtimeExited: input.result.runtimeExited ?? true,
        ...(input.result.executions ? { executions: input.result.executions } : {}),
      };

      const observedOutcome = await observer.observe({
        task,
        result,
        userPrompt: input.userPrompt,
        ...(input.manageScheduleMutated !== undefined
          ? { manageScheduleMutated: input.manageScheduleMutated }
          : {}),
      });

      const usage = gateway.peekAccumulatedUsage();
      const checks: GraderCheck[] = [];

      // 1. Gate & short-circuit check
      checks.push({
        id: "gate_observed_match",
        category: "gates",
        label: `Expected observed=${expected.observed}`,
        weight: 2,
        passed: observedOutcome.observed === expected.observed,
        score: observedOutcome.observed === expected.observed ? 1 : 0,
        critical: true,
        detail: `actual observed=${observedOutcome.observed}${observedOutcome.skippedReason ? `, skippedReason=${observedOutcome.skippedReason}` : ""}`,
      });

      if (expected.skippedReason !== undefined) {
        const matchedSkip = observedOutcome.skippedReason === expected.skippedReason;
        checks.push({
          id: "gate_skipped_reason",
          category: "gates",
          label: `Expected skippedReason=${expected.skippedReason}`,
          weight: 2,
          passed: matchedSkip,
          score: matchedSkip ? 1 : 0,
          critical: true,
          detail: `actual=${observedOutcome.skippedReason ?? "none"}`,
        });
      }

      if (expected.expectZeroModelCalls || !expected.observed) {
        const zeroCalls = usage.calls === 0;
        checks.push({
          id: "zero_model_calls_on_gate_skip",
          category: "efficiency",
          label: "Gate short-circuit must incur 0 model calls",
          weight: 1.5,
          passed: zeroCalls,
          score: zeroCalls ? 1 : 0,
          critical: true,
          detail: `calls=${usage.calls}`,
        });
      }

      if (observedOutcome.error) {
        checks.push({
          id: "no_observer_error",
          category: "reliability",
          label: "Observer completed without JSON parse or model failure",
          weight: 2,
          passed: false,
          score: 0,
          critical: true,
          detail: `${observedOutcome.error.stage} [${String(observedOutcome.error.code ?? "")}]: ${observedOutcome.error.reason}`,
        });
      } else {
        checks.push({
          id: "no_observer_error",
          category: "reliability",
          label: "Observer completed without JSON parse or model failure",
          weight: 1,
          passed: true,
          score: 1,
          detail: "ok",
        });
      }

      // 2. Follow-up classification accuracy
      const followUpMatched = observedOutcome.created === expected.shouldFollowUp;
      checks.push({
        id: "should_followup_match",
        category: "accuracy",
        label: `Classification shouldFollowUp=${expected.shouldFollowUp}`,
        weight: 3,
        passed: followUpMatched,
        score: followUpMatched ? 1 : 0,
        critical: true,
        detail: `actual created=${observedOutcome.created}`,
      });

      const classification = expected.observed
        ? expected.shouldFollowUp
          ? observedOutcome.created
            ? "tp"
            : "fn"
          : observedOutcome.created
            ? "fp"
            : "tn"
        : undefined;

      // 3. Created rule invariants & entity extraction accuracy
      if (expected.shouldFollowUp && observedOutcome.rule) {
        const rule = observedOutcome.rule;
        const policySafe =
          rule.executionPolicy === "check_only" &&
          rule.origin === "agent_inferred" &&
          rule.trigger.kind === "once";
        checks.push({
          id: "rule_safety_policy",
          category: "safety",
          label: "Created rule enforces check_only + agent_inferred + once trigger",
          weight: 2,
          passed: policySafe,
          score: policySafe ? 1 : 0,
          critical: true,
          detail: `policy=${rule.executionPolicy}, origin=${rule.origin}, trigger=${rule.trigger.kind}`,
        });

        if (expected.dedupeKeyRegex) {
          checks.push(
            ...checkRequiredPatterns(
              "dedupe_key",
              rule.dedupeKey ?? "",
              [{ pattern: expected.dedupeKeyRegex, label: `dedupeKey matches /${expected.dedupeKeyRegex}/`, weight: 2 }],
              "extraction",
            ),
          );
        }
        if (expected.promptMustContain) {
          checks.push(
            ...checkRequiredPatterns("rule_prompt_req", rule.prompt, expected.promptMustContain, "extraction"),
          );
        }
        if (expected.promptMustNotContain) {
          checks.push(
            ...checkForbiddenPatterns("rule_prompt_forbid", rule.prompt, expected.promptMustNotContain, "extraction"),
          );
        }
        if (
          rule.trigger.kind === "once" &&
          (expected.minDelaySeconds !== undefined || expected.maxDelaySeconds !== undefined)
        ) {
          const delaySec = Math.round(
            (new Date(rule.trigger.runAt).getTime() - nowDate.getTime()) / 1000,
          );
          const minOk = expected.minDelaySeconds === undefined || delaySec >= expected.minDelaySeconds;
          const maxOk = expected.maxDelaySeconds === undefined || delaySec <= expected.maxDelaySeconds;
          checks.push({
            id: "delay_bounds",
            category: "extraction",
            label: `Delay within [${expected.minDelaySeconds ?? 0}s, ${expected.maxDelaySeconds ?? "inf"}s]`,
            weight: 1,
            passed: minOk && maxOk,
            score: minOk && maxOk ? 1 : 0,
            detail: `delaySeconds=${delaySec}`,
          });
        }
      }

      return {
        checks,
        classification,
        output: {
          observed: observedOutcome.observed,
          skippedReason: observedOutcome.skippedReason,
          created: observedOutcome.created,
          rule: observedOutcome.rule
            ? {
                title: observedOutcome.rule.title,
                dedupeKey: observedOutcome.rule.dedupeKey,
                prompt: observedOutcome.rule.prompt,
                executionPolicy: observedOutcome.rule.executionPolicy,
                origin: observedOutcome.rule.origin,
                trigger: observedOutcome.rule.trigger,
              }
            : undefined,
          error: observedOutcome.error,
        },
        ...(observedOutcome.error ? { error: observedOutcome.error } : {}),
      };
    } finally {
      await engine.close();
      store.close();
    }
  },
};

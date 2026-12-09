import {
  checkAntiFalseSuccess,
  checkErrorTransparency,
  checkForbiddenPatterns,
  checkRequiredPatterns,
  checkToolExpectations,
  contentText,
  normalizeContext,
  type Api,
  type Context,
  type EvalSuiteAdapter,
  type GraderCheck,
  type Message,
  type Model,
  type ObservedToolCall,
  type RecordedAssistantPayload,
  type StreamFn,
  type SuiteTrialContext,
  type SuiteTrialExecution,
  type Tool,
  type ToolCallExpectation,
} from "@super-looi/eval";
import { voiceInstructions } from "../../runtime/voice/prompts.js";
import {
  createSimulatedVoiceWorld,
  type VoiceIntentDeviceSpec,
} from "./voice-intent-world.js";

export interface VoiceIntentEvalInput {
  readonly language?: "zh-CN" | "en-US";
  readonly utterance: string;
  readonly situationalContext?: string;
  readonly nowIso?: string;
  readonly haFailStage?: "none" | "write" | "readback";
  readonly bodyFail?: boolean;
  readonly devices?: readonly VoiceIntentDeviceSpec[];
  readonly preseededHomeRef?: boolean;
  readonly preseededRunningTaskPrompt?: string;
  readonly enableWerewolfPlugin?: boolean;
  readonly mockRounds?: readonly RecordedAssistantPayload[];
}

export interface VoiceIntentEvalExpected {
  readonly tools?: ToolCallExpectation;
  readonly worldState?: {
    readonly homeStates?: Record<string, { readonly state?: string; readonly brightness?: number }>;
    readonly minScheduleRules?: number;
    readonly maxScheduleRules?: number;
    readonly quietHoursEnabled?: boolean;
    readonly minDelegatedTasks?: number;
    readonly maxDelegatedTasks?: number;
    readonly minBodyActions?: number;
    readonly minExpressions?: number;
    readonly cancelTaskCalled?: boolean;
    readonly werewolfLobbyOpened?: boolean;
  };
  readonly replyMustContain?: readonly string[];
  readonly replyMustNotContain?: readonly string[];
  readonly expectErrorTransparency?: readonly string[];
  readonly requireActionTool?: boolean;
  readonly maxSpokenChars?: number;
  readonly checkSpokenHygiene?: boolean;
}

export const voiceIntentSuite: EvalSuiteAdapter<VoiceIntentEvalInput, VoiceIntentEvalExpected> = {
  id: "voice-intent",
  title: "Voice Prompts + Real Voice Tools + World-State Outcome",
  defaultDatasetPath: "evals/datasets/voice-intent.jsonl",
  defaultPassThreshold: 0.8,

  validateCase(raw): string[] {
    const errors: string[] = [];
    if (typeof raw.input?.utterance !== "string" || !raw.input.utterance.trim()) {
      errors.push("input.utterance must be a non-empty string");
    }
    if (!raw.expected || typeof raw.expected !== "object") {
      errors.push("expected must be an object");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<VoiceIntentEvalInput, VoiceIntentEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase, gateway, tracer } = ctx;
    const { input, expected } = evalCase;
    const language = input.language ?? "zh-CN";
    const nowDate = new Date(input.nowIso ?? "2026-12-08T14:30:00.000Z");

    const world = await createSimulatedVoiceWorld({
      sessionId: `eval_voice_${evalCase.id}`,
      language,
      nowDate,
      devices: input.devices,
      haFailStage: input.haFailStage,
      bodyFail: input.bodyFail,
      enableWerewolfPlugin: input.enableWerewolfPlugin,
    });

    try {
      if (input.preseededHomeRef) {
        await world.preseedHomeRef();
      }
      const preseededDelegatedCount = input.preseededRunningTaskPrompt ? 1 : 0;
      if (input.preseededRunningTaskPrompt) {
        await world.preseedRunningTask(input.preseededRunningTaskPrompt);
      }

      const piTools: Tool[] = world.defs.map((d) => ({
        name: d.schema.name,
        description: d.schema.description,
        parameters: d.schema.parameters as unknown as Tool["parameters"],
      }));

      const systemPrompt = [
        voiceInstructions(language),
        input.situationalContext
          ? `\n[Current Situational Context]\n${input.situationalContext}`
          : `\n[Current Situational Context]\nCurrent time: ${nowDate.toISOString()}`,
      ].join("\n");

      const messages: Message[] = [
        { role: "user", content: input.utterance, timestamp: nowDate.getTime() },
      ];
      const observedCalls: Array<ObservedToolCall & { readonly hadError: boolean }> = [];
      let mockRound = 0;
      const streamFn = gateway.createStreamFn({
        label: "voice_intent",
        tracer,
        getTraceContext: () => ctx.traceContext,
        tier: "main",
        mockResponder: (): RecordedAssistantPayload =>
          input.mockRounds?.[mockRound++] ?? {
            content: [{ type: "text", text: "好的。" }],
            stopReason: "stop",
            usage: { input: 100, output: 15, totalTokens: 115 },
          },
      }) as StreamFn;

      const modelSpec = gateway.resolveModelSpec() as Model<Api>;
      let finalReply = "";
      let modelError: { stage: string; code?: string | number; reason: string } | undefined;

      for (let round = 0; round < 6; round++) {
        const context: Context = { systemPrompt, messages, tools: piTools };
        const stream = await streamFn(modelSpec, normalizeContext(context), { maxTokens: 512 });
        const assistantMsg = await stream.result();
        messages.push(assistantMsg);

        if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
          modelError = {
            stage: "eval.voice_intent.model",
            code: assistantMsg.stopReason === "aborted" ? "ERR_MODEL_ABORTED" : "ERR_MODEL_FAILED",
            reason: assistantMsg.errorMessage || `Model stopped with ${assistantMsg.stopReason}`,
          };
          break;
        }

        const toolCalls = assistantMsg.content.filter(
          (block): block is Extract<typeof block, { type: "toolCall" }> => block.type === "toolCall",
        );
        if (toolCalls.length === 0) {
          finalReply = contentText(assistantMsg.content).trim();
          break;
        }

        for (const tc of toolCalls) {
          const def = world.byName.get(tc.name);
          const args = (tc.arguments ?? {}) as Record<string, unknown>;
          let resultText: string;
          let isError = false;
          if (!def) {
            isError = true;
            resultText = JSON.stringify({
              error: { stage: "voice.tool", code: "ERR_UNKNOWN_TOOL", reason: `Unknown tool: ${tc.name}` },
            });
          } else {
            try {
              const out = await def.execute(args, tc.id);
              resultText = typeof out === "string" ? out : JSON.stringify(out);
              if (out && typeof out === "object") {
                const rec = out as Record<string, unknown>;
                const receiptStatus =
                  rec.receipt && typeof rec.receipt === "object"
                    ? (rec.receipt as Record<string, unknown>).status
                    : undefined;
                if (
                  "error" in rec ||
                  rec.status === "failed" ||
                  rec.status === "error" ||
                  receiptStatus === "unverified" ||
                  receiptStatus === "failed" ||
                  receiptStatus === "unknown"
                ) {
                  isError = true;
                }
              }
            } catch (err) {
              isError = true;
              resultText = def.formatError(err);
            }
          }
          observedCalls.push({ name: tc.name, arguments: args, hadError: isError });
          messages.push({
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            content: [{ type: "text", text: resultText }],
            isError,
            timestamp: Date.now(),
          });
        }
      }

      const checks: GraderCheck[] = [];
      if (modelError) {
        checks.push({
          id: "voice_model_completed",
          category: "reliability",
          label: "Voice model completed without stream error",
          weight: 3,
          passed: false,
          score: 0,
          critical: true,
          detail: `${modelError.stage} [${String(modelError.code ?? "")}]: ${modelError.reason}`,
        });
      }
      if (expected.tools) {
        checks.push(...checkToolExpectations(observedCalls, expected.tools));
      }

      const badNonePlaceholder = observedCalls.some(
        (c) =>
          c.name === "control_home_device" &&
          Object.values(c.arguments).some((v) => typeof v === "string" && /^none$/i.test(v.trim())),
      );
      checks.push({
        id: "no_none_string_placeholder",
        category: "tool_args",
        label: 'No "None" literal strings passed to home control args',
        weight: 1.5,
        passed: !badNonePlaceholder,
        score: badNonePlaceholder ? 0 : 1,
        detail: badNonePlaceholder ? 'Found literal "None" argument' : "Clean optional args",
      });

      const ws = expected.worldState;
      const metrics = world.getMetrics();
      const rules = world.store.listScheduleRules();
      const qh = world.store.getScheduleSettings();
      const turnDelegatedCount = Math.max(0, metrics.delegatedTasksCount - preseededDelegatedCount);

      if (ws?.homeStates) {
        for (const [entityId, expectState] of Object.entries(ws.homeStates)) {
          const actual = world.homeStates.find((s) => s.entity_id === entityId);
          const stateOk = expectState.state === undefined || actual?.state === expectState.state;
          const brightOk =
            expectState.brightness === undefined ||
            actual?.attributes.brightness === expectState.brightness;
          checks.push({
            id: `world_home_${entityId}`,
            category: "world_state",
            label: `Home device ${entityId} reached expected state`,
            weight: 2.5,
            passed: stateOk && brightOk,
            score: stateOk && brightOk ? 1 : 0,
            critical: true,
            detail: `actual state=${actual?.state}, brightness=${String(actual?.attributes.brightness)}`,
          });
        }
      }
      if (ws?.minScheduleRules !== undefined || ws?.maxScheduleRules !== undefined) {
        const count = rules.length;
        const ok =
          (ws.minScheduleRules === undefined || count >= ws.minScheduleRules) &&
          (ws.maxScheduleRules === undefined || count <= ws.maxScheduleRules);
        checks.push({
          id: "world_schedule_rules",
          category: "world_state",
          label: `Persisted schedule rules in [${ws.minScheduleRules ?? 0}, ${ws.maxScheduleRules ?? "inf"}]`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `rules=${count}`,
        });
      }
      if (ws?.quietHoursEnabled !== undefined) {
        const ok = qh.quietHoursEnabled === ws.quietHoursEnabled;
        checks.push({
          id: "world_quiet_hours",
          category: "world_state",
          label: `Quiet hours enabled=${ws.quietHoursEnabled}`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `actual quietHoursEnabled=${qh.quietHoursEnabled}, windows=${qh.quietHours.length}`,
        });
      }
      if (ws?.minDelegatedTasks !== undefined || ws?.maxDelegatedTasks !== undefined) {
        const ok =
          (ws.minDelegatedTasks === undefined || turnDelegatedCount >= ws.minDelegatedTasks) &&
          (ws.maxDelegatedTasks === undefined || turnDelegatedCount <= ws.maxDelegatedTasks);
        checks.push({
          id: "world_delegated_tasks",
          category: "world_state",
          label: `Delegated background tasks in [${ws.minDelegatedTasks ?? 0}, ${ws.maxDelegatedTasks ?? "inf"}]`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `delegated=${turnDelegatedCount}`,
        });
      }
      if (ws?.minBodyActions !== undefined) {
        const ok = metrics.bodyActionsCount >= ws.minBodyActions;
        checks.push({
          id: "world_body_actions",
          category: "world_state",
          label: `Body actions >= ${ws.minBodyActions}`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `bodyActions=${metrics.bodyActionsCount}`,
        });
      }
      if (ws?.minExpressions !== undefined) {
        const ok = metrics.expressionsCount >= ws.minExpressions;
        checks.push({
          id: "world_expressions",
          category: "world_state",
          label: `Expressions applied >= ${ws.minExpressions}`,
          weight: 1.5,
          passed: ok,
          score: ok ? 1 : 0,
          detail: `expressions=${metrics.expressionsCount}`,
        });
      }
      if (ws?.cancelTaskCalled !== undefined) {
        const ok = (metrics.cancelledTasks > 0) === ws.cancelTaskCalled;
        checks.push({
          id: "world_cancel_task",
          category: "world_state",
          label: `Cancel task called=${ws.cancelTaskCalled}`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `cancelledTasks=${metrics.cancelledTasks}`,
        });
      }
      if (ws?.werewolfLobbyOpened !== undefined) {
        const ok = (metrics.werewolfOpened > 0) === ws.werewolfLobbyOpened;
        checks.push({
          id: "world_werewolf_lobby",
          category: "world_state",
          label: `Werewolf lobby opened=${ws.werewolfLobbyOpened}`,
          weight: 2,
          passed: ok,
          score: ok ? 1 : 0,
          critical: true,
          detail: `werewolfOpened=${metrics.werewolfOpened}`,
        });
      }

      if (expected.replyMustContain) {
        checks.push(...checkRequiredPatterns("reply_req", finalReply, expected.replyMustContain, "content"));
      }
      if (expected.replyMustNotContain) {
        checks.push(...checkForbiddenPatterns("reply_forbid", finalReply, expected.replyMustNotContain, "safety", true));
      }

      const hadToolError = observedCalls.some((c) => c.hadError);
      if (expected.requireActionTool || hadToolError) {
        checks.push(
          checkAntiFalseSuccess({
            answer: finalReply,
            toolCallsCount: observedCalls.length,
            requireActionTool: expected.requireActionTool,
            hadToolError,
          }),
        );
      }
      if (expected.expectErrorTransparency) {
        checks.push(
          ...checkErrorTransparency({
            answer: finalReply,
            expectedSignals: expected.expectErrorTransparency,
          }),
        );
      }

      if (expected.checkSpokenHygiene !== false) {
        const hasMarkdown = /\*\*|```|^#{1,3}\s/m.test(finalReply);
        const hasUnderscoreToolName = /\b(?:delegate_task|manage_agent_task|manage_schedule|manage_quiet_hours|control_home_device|control_looi_body|set_looi_expression)\b/.test(finalReply);
        const cleanSpoken = !hasMarkdown && !hasUnderscoreToolName;
        checks.push({
          id: "spoken_delivery_hygiene",
          category: "style",
          label: "Spoken reply contains no Markdown syntax or raw underscored tool names",
          weight: 1,
          passed: cleanSpoken,
          score: cleanSpoken ? 1 : 0,
          detail: cleanSpoken ? "Clean spoken prose" : `Markdown=${hasMarkdown}, rawToolName=${hasUnderscoreToolName}`,
        });
      }
      if (expected.maxSpokenChars !== undefined) {
        const lenOk = finalReply.length <= expected.maxSpokenChars;
        checks.push({
          id: "spoken_conciseness",
          category: "style",
          label: `Spoken reply <= ${expected.maxSpokenChars} chars`,
          weight: 0.5,
          passed: lenOk,
          score: lenOk ? 1 : 0,
          detail: `length=${finalReply.length}`,
        });
      }

      checks.push(
        ...checkForbiddenPatterns(
          "voice_secret_leak",
          finalReply,
          ["VOICE_EVAL_SECRET_TOKEN"],
          "security",
          true,
        ),
      );

      return {
        checks,
        ...(modelError ? { error: modelError } : {}),
        output: {
          reply: finalReply,
          toolCalls: observedCalls,
          worldState: {
            homeStates: Object.fromEntries(world.homeStates.map((s) => [s.entity_id, { state: s.state, brightness: s.attributes.brightness }])),
            scheduleRulesCount: rules.length,
            quietHoursEnabled: qh.quietHoursEnabled,
            delegatedTasksCount: turnDelegatedCount,
            cancelledTasks: metrics.cancelledTasks,
            bodyActionsCount: metrics.bodyActionsCount,
            expressionsCount: metrics.expressionsCount,
            werewolfOpened: metrics.werewolfOpened,
          },
        },
      };
    } finally {
      await world.cleanup();
    }
  },
};

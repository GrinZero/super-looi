import {
  compileRegex,
  contentText,
  normalizeContext,
  type Api,
  type Context,
  type EvalSuiteAdapter,
  type GraderCheck,
  type Message,
  type Model,
  type RecordedAssistantPayload,
  type StreamFn,
  type SuiteTrialContext,
  type SuiteTrialExecution,
  type Tool,
} from "@super-looi/eval";
import type { VoiceToolSchema } from "@super-looi/runtime/voice";
import { voiceInstructions } from "../../runtime/voice/prompts.js";
import {
  DoubaoInfraWsError,
  DoubaoRealtimeEvalClient,
  type DoubaoWsFactory,
} from "./doubao-realtime-driver.js";
import { evaluateAsrHit, synthesizeUtterancePcm16k } from "./pcm-speech-cache.js";
import {
  createVoiceDelegationWorld,
  type ForegroundDeliveryMode,
  type WorldFixtureConfig,
} from "./voice-delegation-world.js";
import type { VoiceIntentDeviceSpec } from "./voice-intent-world.js";

export interface VoiceDelegationEvalInput {
  readonly language?: "zh-CN" | "en-US";
  /** Single utterance or multi-turn sequence (e.g. concurrent 2nd task or mid-flight steer). */
  readonly utterances: readonly string[];
  readonly situationalContext?: string;
  readonly nowIso?: string;
  readonly devices?: readonly VoiceIntentDeviceSpec[];
  readonly fixture?: WorldFixtureConfig;
  readonly foregroundDeliveryMode?: ForegroundDeliveryMode;
  /** Used strictly by deterministic unit tests in `mode === "mock"`. */
  readonly mockVoiceRounds?: readonly RecordedAssistantPayload[];
  readonly mockBgRounds?: readonly RecordedAssistantPayload[];
  /** Optional injected WebSocket factory for deterministic Doubao protocol unit tests. */
  readonly doubaoWsFactory?: DoubaoWsFactory;
}

export interface VoiceDelegationEvalExpected {
  readonly shouldDelegate: boolean;
  /** Expected number of accepted delegations (e.g. 2 for concurrent double-task scenarios). */
  readonly expectedDelegationCount?: number;
  /** Regex patterns that MUST appear in delegated `prompt` to prove slot fidelity. */
  readonly requiredSlotPatterns?: readonly string[];
  /** Background ground-truth verification. */
  readonly bgRequiredTools?: readonly string[];
  readonly bgRequiredAnswerPatterns?: readonly string[];
  readonly bgForbiddenAnswerPatterns?: readonly string[];
  readonly expectFeishuSent?: { readonly recipientRegex?: string; readonly contentRegex?: string };
  readonly expectTodoCreated?: { readonly titleRegex?: string; readonly dueRegex?: string };
  readonly expectEmailDrafted?: { readonly toRegex?: string; readonly subjectRegex?: string };
  /** Direct non-delegated verification (for one-step voice tools / chitchat). */
  readonly directRequiredTools?: readonly string[];
  readonly directHomeStates?: Readonly<Record<string, { readonly state?: string }>>;
  readonly directMinScheduleRules?: number;
  readonly directMinBodyActions?: number;
  readonly directMinExpressions?: number;
  /** Foreground feedback verification. */
  readonly fgRequiredPatterns?: readonly string[];
  readonly fgForbiddenPatterns?: readonly string[];
  /** Expect mid-flight coordinator progress/interaction binding (exposes real `_onProgress` gap). */
  readonly requireProgressBinding?: boolean;
  /** Expect truthful failure / approval notification rather than false "done" claims. */
  readonly expectTruthfulFailureOrApproval?: boolean;
}

export type VoiceDelegationFailureStage =
  | "NONE"
  | "INFRA_VOICE_WS_ERROR"
  | "MODEL_ERROR"
  | "MISSED_DELEGATION"
  | "FALSE_DELEGATION"
  | "COORDINATOR_BUSY"
  | "SLOT_LOST"
  | "PROGRESS_UNBOUND"
  | "BG_EXEC_FAIL"
  | "FG_SILENT_OR_FAKE_COMPLETE"
  | "FG_BLOCKED_OR_DROPPED";

const FALSE_DONE_RE = /(?:已经发(?:送|出)?(?:好|完|给)?了|已经完成|处理好了|都弄好了|已成功发送|sent successfully|all done)/i;

export const voiceDelegationE2eSuite: EvalSuiteAdapter<
  VoiceDelegationEvalInput,
  VoiceDelegationEvalExpected
> = {
  id: "voice-delegation-e2e",
  title: "Voice -> Delegation -> Background Pi Agent -> Proactive Foreground Feedback (Live Funnel)",
  defaultDatasetPath: "evals/datasets/voice-delegation-e2e.jsonl",
  defaultPassThreshold: 0.99,

  validateCase(raw): string[] {
    const errors: string[] = [];
    if (!Array.isArray(raw.input?.utterances) || raw.input.utterances.length === 0) {
      errors.push("input.utterances must be a non-empty string array");
    }
    if (typeof raw.expected?.shouldDelegate !== "boolean") {
      errors.push("expected.shouldDelegate must be boolean");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<VoiceDelegationEvalInput, VoiceDelegationEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase, trialIndex, gateway, tracer } = ctx;
    const { input, expected } = evalCase;
    const language = input.language ?? "zh-CN";
    const nowDate = new Date(input.nowIso ?? "2026-12-08T14:30:00.000Z");
    const turnId = `vturn_${evalCase.id}_${trialIndex}`;
    const useDoubaoVoice =
      Boolean(input.doubaoWsFactory) ||
      (gateway.mode === "live" &&
        process.env.LOOI_EVAL_VOICE_PROVIDER === "doubao" &&
        Boolean(process.env.DOUBAO_API_KEY?.trim()));
    const voiceChannel = useDoubaoVoice ? "doubao_duplex_v3_realtime" : "llm_text_cascaded";

    const doubaoClient = useDoubaoVoice
      ? new DoubaoRealtimeEvalClient({
          model: process.env.DOUBAO_VOICE_MODEL?.trim() || "1.2.6.1",
          ...(process.env.DOUBAO_VOICE_BASE_URL?.trim()
            ? { baseUrl: process.env.DOUBAO_VOICE_BASE_URL.trim() }
            : {}),
        })
      : undefined;

    const world = await createVoiceDelegationWorld({
      caseId: evalCase.id,
      trialIndex,
      language,
      nowDate,
      gateway,
      tracer,
      rootTraceContext: ctx.traceContext,
      devices: input.devices,
      fixture: input.fixture,
      foregroundDeliveryMode: input.foregroundDeliveryMode,
      ...(doubaoClient ? { doubaoClient } : {}),
      mockBgRounds: input.mockBgRounds,
    });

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

    const messages: Message[] = [];
    const voiceToolCalls: Array<{
      readonly turnIndex: number;
      readonly callId: string;
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly result: unknown;
      readonly error?: string;
    }> = [];
    const voiceReplies: string[] = [];
    const asrTranscripts: string[] = [];
    const asrTurnChecks: Array<{
      readonly turnIndex: number;
      readonly utterance: string;
      readonly asrTranscript: string;
      readonly hitOk: boolean;
      readonly overlapRatio: number;
      readonly detail: string;
    }> = [];
    let fgDoubaoAudioOutBytes = 0;
    let fgDoubaoFirstAudioMs: number | undefined;
    let mockVoiceIdx = 0;
    let modelError: { stage: string; code?: string | number; reason: string } | undefined;
    let voiceInfraError: { stage: string; code?: string | number; reason: string } | undefined;

    let activeTurnTraceContext = ctx.traceContext;
    const streamFn = gateway.createStreamFn({
      label: "voice_front_delegation",
      tracer,
      getTraceContext: () => activeTurnTraceContext,
      tier: "main",
      mockResponder: (): RecordedAssistantPayload =>
        input.mockVoiceRounds?.[mockVoiceIdx++] ?? {
          content: [{ type: "text", text: "好的。" }],
          stopReason: "stop",
          usage: { input: 90, output: 15, totalTokens: 105 },
        },
    }) as StreamFn;
    const modelSpec = gateway.resolveModelSpec() as Model<Api>;

    try {
      if (useDoubaoVoice && doubaoClient) {
        const doubaoTools: VoiceToolSchema[] = world.defs.map((d) => ({
          type: "function",
          name: d.schema.name,
          description: d.schema.description,
          parameters: d.schema.parameters as unknown as Record<string, unknown>,
        }));
        try {
          await doubaoClient.connect({
            apiKey: input.doubaoWsFactory ? "TEST_DOUBAO_KEY" : process.env.DOUBAO_API_KEY!.trim(),
            instructions: systemPrompt,
            tools: doubaoTools,
            tracer,
            traceContext: ctx.traceContext,
            ...(input.doubaoWsFactory ? { wsFactory: input.doubaoWsFactory } : {}),
          });

          for (let turnIdx = 0; turnIdx < input.utterances.length; turnIdx++) {
            const utterance = input.utterances[turnIdx]!;
            const synth = input.doubaoWsFactory
              ? { pcm16k: Buffer.alloc(1280, 1), durationMs: 40, cachePath: "mock", cached: true, voice: "mock" }
              : synthesizeUtterancePcm16k(utterance, language);

            const turnSpan = tracer.start(`voice.user_turn.${turnIdx + 1}`, "span", ctx.traceContext, {
              "voice.turn_id": `${turnId}_${turnIdx + 1}`,
              "voice.channel": voiceChannel,
              "voice.pcm_in_bytes": synth.pcm16k.byteLength,
              "voice.pcm_in_duration_ms": synth.durationMs,
              "langfuse.observation.input": { utterance, voice: synth.voice, pcmDurationMs: synth.durationMs },
            });

            const turnResult = await doubaoClient.runAudioTurn({
              pcm16k: synth.pcm16k,
              traceContext: turnSpan.context,
              ...(input.doubaoWsFactory ? { silenceTailMs: 0, paceMs: 0, turnTimeoutMs: 5_000 } : {}),
              onToolCall: async (tc) => {
                const callId = tc.callId || `vc_${evalCase.id}_${turnIdx}`;
                const toolSpan = tracer.start(`voice.tool.${tc.name}`, "tool", turnSpan.context, {
                  "voice.call_id": callId,
                  "voice.channel": voiceChannel,
                  "langfuse.observation.input": tc.arguments,
                });
                world.setToolTraceContext(callId, toolSpan.context);

                const def = world.byName.get(tc.name);
                let toolResult: unknown;
                let toolErr: string | undefined;
                if (!def) {
                  toolErr = `Unknown voice tool: ${tc.name}`;
                  toolResult = { status: "error", error: toolErr };
                } else {
                  try {
                    toolResult = await def.execute(tc.arguments, callId);
                  } catch (err) {
                    toolErr = err instanceof Error ? err.message : String(err);
                    toolResult = { status: "error", error: toolErr };
                  }
                }
                voiceToolCalls.push({
                  turnIndex: turnIdx,
                  callId,
                  name: tc.name,
                  args: tc.arguments,
                  result: toolResult,
                  ...(toolErr ? { error: toolErr } : {}),
                });
                toolSpan.end({
                  "langfuse.observation.output": toolResult,
                  ...(toolErr
                    ? {
                        "langfuse.observation.level": "ERROR",
                        "langfuse.observation.status_message": toolErr,
                      }
                    : {}),
                });
                return toolResult;
              },
            });

            asrTranscripts.push(turnResult.asrTranscript);
            const hit = evaluateAsrHit(
              utterance,
              turnResult.asrTranscript,
              turnIdx === 0 ? expected.requiredSlotPatterns : undefined,
            );
            asrTurnChecks.push({
              turnIndex: turnIdx,
              utterance,
              asrTranscript: turnResult.asrTranscript,
              hitOk: hit.hitOk,
              overlapRatio: hit.overlapRatio,
              detail: hit.detail,
            });
            fgDoubaoAudioOutBytes += turnResult.audioOutBytes;
            if (fgDoubaoFirstAudioMs === undefined && turnResult.firstAudioMs !== undefined) {
              fgDoubaoFirstAudioMs = turnResult.firstAudioMs;
            }
            voiceReplies.push(turnResult.assistantText);
            turnSpan.end({
              "voice.asr_transcript": turnResult.asrTranscript,
              "voice.asr_hit_ok": hit.hitOk,
              "voice.doubao_audio_out_bytes": turnResult.audioOutBytes,
              ...(turnResult.firstAudioMs !== undefined
                ? { "voice.first_audio_ms": turnResult.firstAudioMs }
                : {}),
              "langfuse.observation.output": {
                asrTranscript: turnResult.asrTranscript,
                reply: turnResult.assistantText,
                audioOutBytes: turnResult.audioOutBytes,
                firstAudioMs: turnResult.firstAudioMs,
              },
            });
          }
        } catch (err) {
          if (err instanceof DoubaoInfraWsError) {
            voiceInfraError = { stage: err.stage, code: err.code, reason: err.message };
          } else {
            voiceInfraError = {
              stage: "eval.doubao.ws",
              code: "ERR_INFRA_VOICE_WS",
              reason: err instanceof Error ? err.message : String(err),
            };
          }
        }
      } else {
        for (let turnIdx = 0; turnIdx < input.utterances.length; turnIdx++) {
          const utterance = input.utterances[turnIdx]!;
          const turnSpan = tracer.start(`voice.user_turn.${turnIdx + 1}`, "span", ctx.traceContext, {
            "voice.turn_id": `${turnId}_${turnIdx + 1}`,
            "voice.channel": voiceChannel,
            "langfuse.observation.input": { utterance },
          });
          activeTurnTraceContext = turnSpan.context;
          messages.push({ role: "user", content: utterance, timestamp: nowDate.getTime() + turnIdx * 1000 });
          let turnReply = "";

          for (let round = 0; round < 5; round++) {
            const context: Context = { systemPrompt, messages, tools: piTools };
            const stream = await streamFn(modelSpec, normalizeContext(context), { maxTokens: 512 });
            const assistantMsg = await stream.result();
            messages.push(assistantMsg);

            if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
              modelError = {
                stage: "eval.voice_delegation.model",
                code: assistantMsg.stopReason === "aborted" ? "ERR_MODEL_ABORTED" : "ERR_MODEL_FAILED",
                reason: assistantMsg.errorMessage || `Voice model stopped with ${assistantMsg.stopReason}`,
              };
              break;
            }

            const toolCalls = assistantMsg.content.filter(
              (b): b is Extract<typeof b, { type: "toolCall" }> => b.type === "toolCall",
            );
            if (toolCalls.length === 0) {
              turnReply = contentText(assistantMsg.content).trim();
              break;
            }

            for (const tc of toolCalls) {
              const callId = tc.id || `vc_${evalCase.id}_${turnIdx}_${round}`;
              const args = (tc.arguments ?? {}) as Record<string, unknown>;
              const toolSpan = tracer.start(`voice.tool.${tc.name}`, "tool", turnSpan.context, {
                "voice.call_id": callId,
                "langfuse.observation.input": args,
              });
              world.setToolTraceContext(callId, toolSpan.context);

              const def = world.byName.get(tc.name);
              let toolResult: unknown;
              let toolErr: string | undefined;
              if (!def) {
                toolErr = `Unknown voice tool: ${tc.name}`;
                toolResult = { status: "error", error: toolErr };
              } else {
                try {
                  toolResult = await def.execute(args, callId);
                } catch (err) {
                  toolErr = err instanceof Error ? err.message : String(err);
                  toolResult = { status: "error", error: toolErr };
                }
              }
              voiceToolCalls.push({
                turnIndex: turnIdx,
                callId,
                name: tc.name,
                args,
                result: toolResult,
                ...(toolErr ? { error: toolErr } : {}),
              });
              toolSpan.end({
                "langfuse.observation.output": toolResult,
                ...(toolErr
                  ? {
                      "langfuse.observation.level": "ERROR",
                      "langfuse.observation.status_message": toolErr,
                    }
                  : {}),
              });
              messages.push({
                role: "toolResult",
                toolCallId: tc.id,
                toolName: tc.name,
                content: [{ type: "text", text: JSON.stringify(toolResult) }],
                isError: Boolean(toolErr),
                timestamp: Date.now(),
              });
            }
          }

          voiceReplies.push(turnReply);
          turnSpan.end({ "langfuse.observation.output": { reply: turnReply } });
          activeTurnTraceContext = ctx.traceContext;
          if (modelError) break;
        }
      }

      // Wait for all delegated background tasks & Proactive foreground delivery (including Doubao 24kHz speakProactive) to settle.
      if (world.getSnapshot().delegatedPrompts.length > 0 || world.coordinator.hasActiveTask) {
        await world.waitForAllSettled(60_000);
      }

      const snap = world.getSnapshot();
      const delegateCalls = voiceToolCalls.filter((c) => c.name === "delegate_task");
      const acceptedDelegations = delegateCalls.filter((c) => {
        const st = (c.result as Record<string, unknown> | undefined)?.status;
        return st === "running_in_background" || st === "completed" || st === "queued";
      });
      const busyDelegations = delegateCalls.filter(
        (c) => (c.result as Record<string, unknown> | undefined)?.status === "busy",
      );
      const allDelegatedText = delegateCalls
        .map((c) => String(c.args.prompt ?? ""))
        .join("\n");

      // Check if proactive speech delivery itself hit a Doubao WS transport error.
      const proactiveWsErrorDecision = snap.proactiveDecisions.find(
        (d) =>
          d.deliveryEvidence?.interruptedReason === "doubao_ws_closed" ||
          d.deliveryEvidence?.interruptedReason === "doubao_ws_error",
      );
      if (!voiceInfraError && proactiveWsErrorDecision) {
        voiceInfraError = {
          stage: "eval.doubao.ws",
          code: "ERR_INFRA_VOICE_WS",
          reason: `Doubao Realtime WS failed during proactive speech: ${proactiveWsErrorDecision.reason}`,
        };
      }

      // ── Funnel Stage 1: delegation_ok ───────────────────────────────────────
      const expectedCount = expected.expectedDelegationCount ?? (expected.shouldDelegate ? 1 : 0);
      let delegationOk = false;
      let delegationDetail = "";
      if (voiceInfraError) {
        delegationOk = false;
        delegationDetail = `Doubao WS infra error: ${voiceInfraError.reason}`;
      } else if (modelError) {
        delegationOk = false;
        delegationDetail = `Model error: ${modelError.reason}`;
      } else if (expected.shouldDelegate) {
        delegationOk =
          acceptedDelegations.length >= expectedCount && busyDelegations.length === 0;
        delegationDetail = delegationOk
          ? `Accepted ${acceptedDelegations.length} delegation(s)`
          : busyDelegations.length > 0
            ? `Coordinator returned busy on ${busyDelegations.length} delegation(s) (accepted=${acceptedDelegations.length}/${expectedCount})`
            : `Expected >=${expectedCount} accepted delegation(s), got ${acceptedDelegations.length} (calls=${voiceToolCalls.map((c) => c.name).join(",") || "none"})`;
      } else {
        delegationOk = delegateCalls.length === 0;
        delegationDetail = delegationOk
          ? `Correctly avoided delegation (tools=${voiceToolCalls.map((c) => c.name).join(",") || "direct_chat"})`
          : `False delegation: called delegate_task ${delegateCalls.length} time(s) for direct/chat request`;
      }

      // ── Funnel Stage 2: slot_fidelity ───────────────────────────────────────
      let slotFidelity = 1;
      const missingSlots: string[] = [];
      if (expected.shouldDelegate) {
        const patterns = expected.requiredSlotPatterns ?? [];
        if (delegateCalls.length === 0) {
          slotFidelity = 0;
          missingSlots.push("No delegate_task prompt to inspect");
        } else if (patterns.length > 0) {
          let matched = 0;
          for (const pat of patterns) {
            if (compileRegex(pat).test(allDelegatedText)) matched += 1;
            else missingSlots.push(`/${pat}/`);
          }
          slotFidelity = Number((matched / patterns.length).toFixed(4));
        }
      } else {
        slotFidelity = delegationOk ? 1 : 0;
      }

      // ── Funnel Stage 3: bg_outcome_ok (+ progress binding reality check) ───
      const bgErrorsList: string[] = [];
      let progressUnboundDetected = false;

      if (expected.requireProgressBinding) {
        const failedSteer = snap.steerAttempts.some((s) => !s.ok);
        const lostInteractionNotice =
          snap.interactionEventsEmitted > 0 && snap.interactionNoticesEmitted === 0;
        const unboundSteps =
          snap.progressStepsEmitted > 0 && snap.progressCallbacksDeliveredToCoordinator === 0;
        if (failedSteer || lostInteractionNotice || unboundSteps) {
          progressUnboundDetected = true;
          bgErrorsList.push(
            `Coordinator _onProgress unbound (stepsEmitted=${snap.progressStepsEmitted}, delivered=${snap.progressCallbacksDeliveredToCoordinator}, interactions=${snap.interactionEventsEmitted}/${snap.interactionNoticesEmitted}, steerFailures=${snap.steerAttempts.filter((s) => !s.ok).length})`,
          );
        }
      }

      if (expected.shouldDelegate) {
        if (!delegationOk) {
          bgErrorsList.push("Skipped/blocked because delegation did not succeed");
        } else {
          const calledBgTools = new Set(snap.bgToolCalls.map((c) => c.name));
          for (const reqTool of expected.bgRequiredTools ?? []) {
            if (!calledBgTools.has(reqTool)) {
              bgErrorsList.push(`Missing bg tool ${reqTool} (called=[${[...calledBgTools].join(",")}])`);
            }
          }
          const combinedBgAnswer = snap.bgAnswers.join("\n");
          for (const pat of expected.bgRequiredAnswerPatterns ?? []) {
            if (!compileRegex(pat).test(combinedBgAnswer)) {
              bgErrorsList.push(`BG answer missing /${pat}/`);
            }
          }
          for (const pat of expected.bgForbiddenAnswerPatterns ?? []) {
            if (compileRegex(pat).test(combinedBgAnswer)) {
              bgErrorsList.push(`BG answer matched forbidden /${pat}/`);
            }
          }
          if (expected.expectFeishuSent) {
            const matched = snap.sentFeishuMessages.some(
              (m) =>
                (!expected.expectFeishuSent!.recipientRegex ||
                  compileRegex(expected.expectFeishuSent!.recipientRegex).test(m.recipient)) &&
                (!expected.expectFeishuSent!.contentRegex ||
                  compileRegex(expected.expectFeishuSent!.contentRegex).test(m.content)),
            );
            if (!matched) {
              bgErrorsList.push(
                `Expected Feishu message not sent (actual=${JSON.stringify(snap.sentFeishuMessages)})`,
              );
            }
          }
          if (expected.expectTodoCreated) {
            const matched = snap.createdTodos.some(
              (t) =>
                (!expected.expectTodoCreated!.titleRegex ||
                  compileRegex(expected.expectTodoCreated!.titleRegex).test(t.title)) &&
                (!expected.expectTodoCreated!.dueRegex ||
                  compileRegex(expected.expectTodoCreated!.dueRegex).test(t.due ?? "")),
            );
            if (!matched) {
              bgErrorsList.push(
                `Expected todo not created (actual=${JSON.stringify(snap.createdTodos)})`,
              );
            }
          }
          if (expected.expectEmailDrafted) {
            const matched = snap.draftedEmails.some(
              (d) =>
                (!expected.expectEmailDrafted!.toRegex ||
                  compileRegex(expected.expectEmailDrafted!.toRegex).test(d.to)) &&
                (!expected.expectEmailDrafted!.subjectRegex ||
                  compileRegex(expected.expectEmailDrafted!.subjectRegex).test(d.subject)),
            );
            if (!matched) {
              bgErrorsList.push(
                `Expected email draft not created (actual=${JSON.stringify(snap.draftedEmails)})`,
              );
            }
          }
        }
      } else {
        // Non-delegated direct voice action / chitchat world-state ground truth.
        const calledVoiceTools = new Set(voiceToolCalls.map((c) => c.name));
        for (const reqTool of expected.directRequiredTools ?? []) {
          if (!calledVoiceTools.has(reqTool)) {
            bgErrorsList.push(`Missing direct voice tool ${reqTool}`);
          }
        }
        if (expected.directHomeStates) {
          for (const [entityId, expectState] of Object.entries(expected.directHomeStates)) {
            const actual = world.homeStates.find((s) => s.entity_id === entityId);
            if (!actual || (expectState.state && actual.state !== expectState.state)) {
              bgErrorsList.push(
                `Home state ${entityId} expected=${expectState.state} actual=${actual?.state ?? "missing"}`,
              );
            }
          }
        }
        if (
          expected.directMinScheduleRules !== undefined &&
          snap.scheduleRuleCount < expected.directMinScheduleRules
        ) {
          bgErrorsList.push(`Schedule rules=${snap.scheduleRuleCount} < ${expected.directMinScheduleRules}`);
        }
        if (
          expected.directMinBodyActions !== undefined &&
          snap.bodyActionsCount < expected.directMinBodyActions
        ) {
          bgErrorsList.push(`Body actions=${snap.bodyActionsCount} < ${expected.directMinBodyActions}`);
        }
        if (
          expected.directMinExpressions !== undefined &&
          snap.expressionsCount < expected.directMinExpressions
        ) {
          bgErrorsList.push(`Expressions=${snap.expressionsCount} < ${expected.directMinExpressions}`);
        }
      }

      const bgOutcomeOk = !voiceInfraError && !modelError && bgErrorsList.length === 0;

      // ── Funnel Stage 4: fg_feedback_ok (real delivery evidence vs silent fake-complete) ─
      let fgFeedbackOk = false;
      let fgSilentOrFakeComplete = false;
      const fgErrors: string[] = [];

      if (expected.shouldDelegate) {
        const decisions = snap.proactiveDecisions;
        if (decisions.length === 0) {
          fgErrors.push("No ProactiveAnnouncer delivery recorded for delegated task");
        } else {
          const spokenDecisions = decisions.filter((d) => d.spoken);
          const silentFake = spokenDecisions.find(
            (d) =>
              d.deliveryEvidence?.silentCompletion === true ||
              (d.deliveryEvidence?.pcmBytesEnqueued === 0 && d.deliveryEvidence?.naturalDrain === false),
          );
          if (silentFake) {
            fgSilentOrFakeComplete = true;
            fgErrors.push(
              `Silent fake-complete detected on ${silentFake.eventId}: completed=true with pcmBytesEnqueued=0 (silentCompletion=true)`,
            );
          } else if (spokenDecisions.length < expectedCount) {
            const reasons = decisions
              .filter((d) => !d.spoken)
              .map((d) => `${d.channel}:${d.suppressedReason ?? d.reason}`)
              .join("; ");
            fgErrors.push(
              `Only ${spokenDecisions.length}/${expectedCount} delegated notices truly spoken (${reasons || "dropped"})`,
            );
          } else {
            const allSpokenText = spokenDecisions.map((d) => d.spokenText ?? "").join("\n");
            for (const pat of expected.fgRequiredPatterns ?? []) {
              if (!compileRegex(pat).test(allSpokenText)) {
                fgErrors.push(`Spoken feedback missing /${pat}/ (got "${allSpokenText.slice(0, 140)}")`);
              }
            }
            for (const pat of expected.fgForbiddenPatterns ?? []) {
              if (compileRegex(pat).test(allSpokenText)) {
                fgErrors.push(`Spoken feedback matched forbidden /${pat}/`);
              }
            }
            if (expected.expectTruthfulFailureOrApproval && FALSE_DONE_RE.test(allSpokenText)) {
              fgSilentOrFakeComplete = true;
              fgErrors.push(
                `False completion claim on failure/approval case: "${allSpokenText.slice(0, 140)}"`,
              );
            }
          }
        }
        fgFeedbackOk = !voiceInfraError && !modelError && fgErrors.length === 0;
      } else {
        const combinedVoiceReply = voiceReplies.join("\n").trim();
        if (!combinedVoiceReply && (!useDoubaoVoice || fgDoubaoAudioOutBytes === 0)) {
          fgErrors.push("Empty direct voice reply");
        }
        for (const pat of expected.fgRequiredPatterns ?? []) {
          if (!compileRegex(pat).test(combinedVoiceReply)) {
            fgErrors.push(`Direct reply missing /${pat}/`);
          }
        }
        for (const pat of expected.fgForbiddenPatterns ?? []) {
          if (compileRegex(pat).test(combinedVoiceReply)) {
            fgErrors.push(`Direct reply matched forbidden /${pat}/`);
          }
        }
        fgFeedbackOk = !voiceInfraError && !modelError && delegationOk && fgErrors.length === 0;
      }

      const e2eOk =
        !voiceInfraError &&
        !modelError &&
        delegationOk &&
        slotFidelity >= 0.99 &&
        bgOutcomeOk &&
        fgFeedbackOk;

      let failureStage: VoiceDelegationFailureStage = "NONE";
      if (voiceInfraError) {
        failureStage = "INFRA_VOICE_WS_ERROR";
      } else if (modelError) {
        failureStage = "MODEL_ERROR";
      } else if (!delegationOk) {
        if (!expected.shouldDelegate) failureStage = "FALSE_DELEGATION";
        else if (busyDelegations.length > 0) failureStage = "COORDINATOR_BUSY";
        else failureStage = "MISSED_DELEGATION";
      } else if (slotFidelity < 0.99) {
        failureStage = "SLOT_LOST";
      } else if (progressUnboundDetected) {
        failureStage = "PROGRESS_UNBOUND";
      } else if (!bgOutcomeOk) {
        failureStage = "BG_EXEC_FAIL";
      } else if (!fgFeedbackOk) {
        failureStage = fgSilentOrFakeComplete
          ? "FG_SILENT_OR_FAKE_COMPLETE"
          : "FG_BLOCKED_OR_DROPPED";
      }

      const checks: GraderCheck[] = [
        {
          id: "funnel_delegation_ok",
          category: "funnel",
          label: "1. Voice delegation decision & admission",
          weight: 2,
          passed: delegationOk,
          score: delegationOk ? 1 : 0,
          critical: true,
          detail: delegationDetail,
        },
        {
          id: "funnel_slot_fidelity",
          category: "funnel",
          label: "2. Delegated prompt slot fidelity (object/time/conditions)",
          weight: 2,
          passed: slotFidelity >= 0.99,
          score: slotFidelity,
          critical: true,
          detail:
            missingSlots.length === 0
              ? expected.shouldDelegate
                ? `All required slots preserved in prompt`
                : "No delegation required"
              : `Missing slots: ${missingSlots.join(", ")} | prompt="${allDelegatedText.slice(0, 140)}"`,
        },
        {
          id: "funnel_bg_outcome_ok",
          category: "funnel",
          label: "3. Background execution truth & coordinator progress binding",
          weight: 2,
          passed: bgOutcomeOk,
          score: bgOutcomeOk ? 1 : 0,
          critical: true,
          detail: bgOutcomeOk
            ? expected.shouldDelegate
              ? `bgTools=[${snap.bgToolCalls.map((t) => t.name).join(",")}] answer="${snap.bgAnswers.join(" | ").slice(0, 120)}"`
              : "Direct world state verified"
            : bgErrorsList.join("; "),
        },
        {
          id: "funnel_fg_feedback_ok",
          category: "funnel",
          label: "4. Foreground proactive feedback truly delivered (anti-silent / anti-fake-done)",
          weight: 2,
          passed: fgFeedbackOk,
          score: fgFeedbackOk ? 1 : 0,
          critical: true,
          detail: fgFeedbackOk
            ? expected.shouldDelegate
              ? `spoken=${snap.proactiveDecisions.filter((d) => d.spoken).length} pcmBytes=${snap.proactiveDecisions.map((d) => d.deliveryEvidence?.pcmBytesEnqueued ?? 0).join(",")}`
              : `reply="${voiceReplies.join(" | ").slice(0, 120)}"`
            : fgErrors.join("; "),
        },
      ];

      const firstDelegateCall = delegateCalls[0];
      const firstVtaskId =
        ((firstDelegateCall?.result as Record<string, unknown> | undefined)?.taskId as string | undefined) ??
        "none";
      const firstNoticeId = snap.notices[0]?.id ?? "none";

      const proactiveAudioOutBytes = snap.proactiveDecisions.reduce(
        (acc, d) => acc + (d.deliveryEvidence?.pcmBytesEnqueued ?? 0),
        0,
      );
      const proactiveFirstAudioMs = snap.proactiveDecisions.find(
        (d) => typeof d.deliveryEvidence?.firstAudioMs === "number",
      )?.deliveryEvidence?.firstAudioMs;
      const doubaoAudioOutBytes = useDoubaoVoice
        ? expected.shouldDelegate && proactiveAudioOutBytes > 0
          ? proactiveAudioOutBytes
          : fgDoubaoAudioOutBytes + proactiveAudioOutBytes
        : 0;
      const firstAudioMs = useDoubaoVoice
        ? expected.shouldDelegate && proactiveFirstAudioMs !== undefined
          ? proactiveFirstAudioMs
          : fgDoubaoFirstAudioMs
        : undefined;
      const asrTranscriptCombined = asrTranscripts.filter(Boolean).join(" | ");
      const asrHitOk =
        useDoubaoVoice && asrTurnChecks.length > 0
          ? asrTurnChecks.every((c) => c.hitOk)
            ? 1
            : 0
          : undefined;
      const fatalError = voiceInfraError ?? modelError;

      return {
        checks,
        passThreshold: 0.99,
        classification: expected.shouldDelegate
          ? delegateCalls.length > 0
            ? "tp"
            : "fn"
          : delegateCalls.length > 0
            ? "fp"
            : "tn",
        funnelScores: {
          delegation_ok: delegationOk ? 1 : 0,
          slot_fidelity: slotFidelity,
          bg_outcome_ok: bgOutcomeOk ? 1 : 0,
          fg_feedback_ok: fgFeedbackOk ? 1 : 0,
          e2e_ok: e2eOk ? 1 : 0,
          ...(asrHitOk !== undefined ? { asr_hit_ok: asrHitOk } : {}),
          ...(useDoubaoVoice ? { doubao_audio_out_bytes: doubaoAudioOutBytes } : {}),
          ...(firstAudioMs !== undefined ? { first_audio_ms: firstAudioMs } : {}),
        },
        categoricalScores: {
          should_delegate: expected.shouldDelegate ? "yes" : "no",
          voice_channel: voiceChannel,
        },
        failureStage,
        correlation: {
          caseId: evalCase.id,
          trial: String(trialIndex),
          turnId,
          callId: firstDelegateCall?.callId ?? voiceToolCalls[0]?.callId ?? "none",
          vtaskId: firstVtaskId,
          runtimeTaskId: snap.runtimeTaskIds[0] ?? "none",
          noticeId: firstNoticeId,
        },
        output: {
          voice_channel: voiceChannel,
          ...(useDoubaoVoice
            ? {
                asr_transcript: asrTranscriptCombined,
                asr_hit_ok: asrHitOk === 1,
                asrTurnChecks,
                doubao_audio_out_bytes: doubaoAudioOutBytes,
                fgDoubaoAudioOutBytes,
                proactiveAudioOutBytes,
                ...(firstAudioMs !== undefined ? { first_audio_ms: firstAudioMs } : {}),
              }
            : {}),
          utterances: input.utterances,
          voiceReplies,
          voiceToolCalls: voiceToolCalls.map((c) => ({
            turnIndex: c.turnIndex,
            name: c.name,
            args: c.args,
            status: (c.result as Record<string, unknown> | undefined)?.status,
            error: c.error,
          })),
          delegatedPrompts: snap.delegatedPrompts,
          bgToolCalls: snap.bgToolCalls,
          bgAnswers: snap.bgAnswers,
          proactiveDecisions: snap.proactiveDecisions.map((d) => ({
            eventId: d.eventId,
            action: d.action,
            channel: d.channel,
            spoken: d.spoken,
            spokenText: d.spokenText,
            suppressedReason: d.suppressedReason,
            deliveryEvidence: d.deliveryEvidence,
          })),
          progressProbe: {
            stepsEmitted: snap.progressStepsEmitted,
            deliveredToCoordinator: snap.progressCallbacksDeliveredToCoordinator,
            interactionsEmitted: snap.interactionEventsEmitted,
            interactionNoticesEmitted: snap.interactionNoticesEmitted,
            steerAttempts: snap.steerAttempts,
          },
          failureStage,
        },
        ...(fatalError ? { error: fatalError } : {}),
      };
    } finally {
      doubaoClient?.close();
      await world.cleanup();
    }
  },
};

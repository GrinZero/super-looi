import { randomUUID } from "node:crypto";
import {
  compileRegex,
  normalizeContext,
  type Context,
  type EvalSuiteAdapter,
  type GraderCheck,
  type RecordedAssistantPayload,
  type SuiteTrialContext,
  type SuiteTrialExecution,
} from "@super-looi/eval";
import type { VoiceToolSchema } from "@super-looi/runtime/voice";
import {
  PresentationController,
  type IuiSessionMetrics,
} from "../../runtime/intelligent-ui/controller.js";
import type { IuiStreamEvent, IuiStreamRunner } from "../../runtime/intelligent-ui/generator.js";
import {
  PROTOCOL_VERSION,
  applyAndValidateFrame,
  parseStrictJson,
  type Action,
  type ButtonProps,
  type Frame,
  type HostResponse,
  type IuiAvailableEvent,
  type IuiOrigin,
  type OpenReply,
  type ScalarValue,
  type SegmentsProps,
  type SliderProps,
  type SwitchProps,
  type UiFailure,
  type UiNode,
} from "../../runtime/intelligent-ui/protocol.js";
import { voiceInstructions } from "../../runtime/voice/prompts.js";
import { createVoiceIntelligentUiTools } from "../../runtime/voice/tools/intelligent-ui.js";
import {
  DoubaoInfraWsError,
  DoubaoRealtimeEvalClient,
  type DoubaoWsFactory,
} from "./doubao-realtime-driver.js";
import { createRustSandboxBridge } from "./iui-rust-bridge.js";
import { evaluateAsrHit, synthesizeUtterancePcm16k } from "./pcm-speech-cache.js";

export interface GenUiLiveInteractionSpec {
  readonly buttonLabelRegex?: string;
  readonly toggleSwitch?: boolean;
  readonly setSliderValue?: number;
  readonly selectSegment?: string;
  readonly expectSubmitKeys?: readonly string[];
  readonly expectSubmitValuePatterns?: Readonly<Record<string, string>>;
}

export interface GenUiLiveEvalInput {
  readonly origin: "voice" | "text";
  readonly language?: "zh-CN" | "en-US";
  readonly goal: string;
  readonly facts: string;
  readonly simulateAttachTimeout?: boolean;
  readonly interaction?: GenUiLiveInteractionSpec;
  /** Used strictly by deterministic unit tests in `mode === "mock"`; ignored in `live` mode. */
  readonly mockSourceAttempt0?: string;
  readonly mockSourceAttempt1?: string;
  /** Optional spoken utterance override for origin=voice real audio injection. */
  readonly voiceUtterance?: string;
  /** Optional injected WebSocket factory for deterministic Doubao protocol unit tests. */
  readonly doubaoWsFactory?: DoubaoWsFactory;
}

export interface GenUiLiveEvalExpected {
  readonly requiredFactPatterns?: readonly string[];
  readonly forbiddenPatterns?: readonly string[];
  readonly minInteractiveControls?: number;
  readonly expectInteractiveSubmit?: boolean;
  readonly requireFirstCompile?: boolean;
}

export type GenUiFailureStage =
  | "NONE"
  | "INFRA_VOICE_WS_ERROR"
  | "MISSED_PANEL_TRIGGER"
  | "STREAM_TIMEOUT"
  | "STREAM_ERROR"
  | "ATTACH_DEADLINE"
  | "COMPILE_ERROR"
  | "REPAIR_FAILED"
  | "FACT_MISMATCH"
  | "INTERACTION_DROPPED";

function collectTreeNodes(node: UiNode, out: UiNode[] = []): UiNode[] {
  out.push(node);
  for (const child of node.children) {
    collectTreeNodes(child, out);
  }
  return out;
}

function extractRenderedText(node: UiNode): string {
  const parts: string[] = [];
  const visit = (n: UiNode) => {
    const p = n.props as unknown as Record<string, unknown>;
    for (const field of ["title", "text", "label", "value", "unit", "description", "url"]) {
      const v = p[field];
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        parts.push(String(v));
      }
    }
    if (Array.isArray(p.labels)) {
      for (const lbl of p.labels) parts.push(String(lbl));
    }
    if (Array.isArray(p.values)) {
      for (const val of p.values) parts.push(String(val));
    }
    if (Array.isArray(p.options)) {
      for (const opt of p.options) {
        if (opt && typeof opt === "object") {
          const rec = opt as Record<string, unknown>;
          if (typeof rec.label === "string") parts.push(rec.label);
          if (typeof rec.value === "string") parts.push(rec.value);
        }
      }
    }
    for (const child of n.children) visit(child);
  };
  visit(node);
  return parts.join(" | ");
}

function countInteractiveControls(root: UiNode): number {
  return collectTreeNodes(root).filter(
    (n) =>
      n.type === "Button" ||
      n.type === "Slider" ||
      n.type === "Switch" ||
      n.type === "Segments",
  ).length;
}

function createEvalIuiStreamRunner(
  ctx: SuiteTrialContext<GenUiLiveEvalInput, GenUiLiveEvalExpected>,
): IuiStreamRunner {
  let attemptCounter = 0;
  return async (req) => {
    const attemptIdx = attemptCounter++;
    const modelSpec = ctx.gateway.resolveModelSpec();
    const streamFn = ctx.gateway.createStreamFn({
      label: `genui_attempt_${attemptIdx}`,
      tracer: ctx.tracer,
      getTraceContext: () => ctx.traceContext,
      tier: "main",
      mockResponder: (): RecordedAssistantPayload => {
        const text =
          attemptIdx === 0
            ? ctx.evalCase.input.mockSourceAttempt0 ??
              `export default function Panel() { return <Panel title="Demo"><Text text="ok" /></Panel>; }`
            : ctx.evalCase.input.mockSourceAttempt1 ??
              `export default function Panel() { return <Panel title="Repaired"><Text text="ok" /></Panel>; }`;
        return {
          content: [{ type: "text", text }],
          stopReason: "stop",
          usage: { input: 120, output: 80, totalTokens: 200 },
        };
      },
    });

    const context: Context = {
      systemPrompt: req.systemPrompt,
      messages: [{ role: "user", content: req.userContent, timestamp: Date.now() }],
      tools: [],
    };
    const piStream = await streamFn(modelSpec, normalizeContext(context), {
      maxTokens: req.maxTokens,
      signal: req.signal,
    });

    async function* adaptEvents(): AsyncGenerator<IuiStreamEvent> {
      let sawDelta = false;
      for await (const ev of piStream) {
        const rec = ev as unknown as Record<string, unknown>;
        if (
          rec.type === "thinking_start" ||
          rec.type === "thinking_delta" ||
          rec.type === "thinking_end" ||
          rec.type === "text_start" ||
          rec.type === "text_end" ||
          rec.type === "start"
        ) {
          // Forward non-text stream lifecycle/reasoning events just like production `createDefaultStreamRunner`
          // so `runStandaloneUiGeneration` refreshes its idle timer during reasoning models' thinking phase.
          yield { type: rec.type };
        } else if (rec.type === "text_delta" && typeof rec.delta === "string") {
          sawDelta = true;
          yield { type: "text_delta", delta: rec.delta };
        } else if (rec.type === "done" && rec.message) {
          const msg = rec.message as {
            content?: ReadonlyArray<{ type?: string; text?: string }>;
            usage?: { input?: number; output?: number; totalTokens?: number };
            stopReason?: string;
          };
          if (!sawDelta && Array.isArray(msg.content)) {
            const fullText = msg.content
              .filter((b) => b.type === "text" && typeof b.text === "string")
              .map((b) => b.text!)
              .join("");
            if (fullText) {
              yield { type: "text_delta", delta: fullText };
            }
          }
          yield { type: "done", message: msg };
        } else if (rec.type === "error") {
          yield { type: "error", error: rec.error ?? new Error("stream error") };
        }
      }
    }

    return {
      providerId: ctx.gateway.providerId,
      model: ctx.gateway.model,
      events: adaptEvents(),
    };
  };
}

function classifyFailureStage(params: {
  readonly voiceInfraError?: boolean;
  readonly missedPanelTrigger?: boolean;
  readonly streamOk: boolean;
  readonly attachTimedOut: boolean;
  readonly firstCompileOk: boolean;
  readonly requireFirstCompile?: boolean;
  readonly finalCompileOk: boolean;
  readonly stageReadyAndFactOk: boolean;
  readonly interactionOk: boolean;
  readonly lastFailure?: UiFailure;
  readonly repairCount: number;
}): GenUiFailureStage {
  if (params.voiceInfraError) {
    return "INFRA_VOICE_WS_ERROR";
  }
  if (params.missedPanelTrigger) {
    return "MISSED_PANEL_TRIGGER";
  }
  if (params.attachTimedOut || params.lastFailure?.code === "E_ATTACH_DEADLINE") {
    return "ATTACH_DEADLINE";
  }
  if (!params.streamOk) {
    const code = String(params.lastFailure?.code ?? "");
    if (code.includes("TIMEOUT") || code === "E_IDLE_TIMEOUT" || code === "E_TOTAL_TIMEOUT") {
      return "STREAM_TIMEOUT";
    }
    return "STREAM_ERROR";
  }
  if (!params.finalCompileOk) {
    return params.repairCount > 0 ? "REPAIR_FAILED" : "COMPILE_ERROR";
  }
  if (params.requireFirstCompile && !params.firstCompileOk) {
    return "COMPILE_ERROR";
  }
  if (!params.stageReadyAndFactOk) {
    return "FACT_MISMATCH";
  }
  if (!params.interactionOk) {
    return "INTERACTION_DROPPED";
  }
  return "NONE";
}

export const genUiLiveE2eSuite: EvalSuiteAdapter<GenUiLiveEvalInput, GenUiLiveEvalExpected> = {
  id: "genui-live-e2e",
  title: "Generative UI Live -> Real Rust QuickJS Compile/Repair -> Stage Facts & Interaction",
  defaultDatasetPath: "evals/datasets/genui-live-e2e.jsonl",
  defaultPassThreshold: 0.99,

  validateCase(raw): string[] {
    const errors: string[] = [];
    if (raw.input?.origin !== "voice" && raw.input?.origin !== "text") {
      errors.push('input.origin must be "voice" or "text"');
    }
    if (typeof raw.input?.goal !== "string" || !raw.input.goal.trim()) {
      errors.push("input.goal must be a non-empty string");
    }
    if (typeof raw.input?.facts !== "string") {
      errors.push("input.facts must be a string");
    }
    return errors;
  },

  async runTrial(
    ctx: SuiteTrialContext<GenUiLiveEvalInput, GenUiLiveEvalExpected>,
  ): Promise<SuiteTrialExecution> {
    const { evalCase, trialIndex, tracer } = ctx;
    const { input, expected } = evalCase;
    const language = input.language ?? "zh-CN";
    const useDoubaoVoice =
      input.origin === "voice" &&
      (Boolean(input.doubaoWsFactory) ||
        (ctx.gateway.mode === "live" &&
          process.env.LOOI_EVAL_VOICE_PROVIDER === "doubao" &&
          Boolean(process.env.DOUBAO_API_KEY?.trim())));
    const voiceChannel =
      input.origin === "text"
        ? "text_direct"
        : useDoubaoVoice
          ? "doubao_duplex_v3_realtime"
          : "direct_controller";

    const uiSessionId = `eval_ui_${evalCase.id}_${trialIndex}`;
    const surfaceId = `face_${evalCase.id}`;
    const turnId = `turn_${evalCase.id}_${trialIndex}`;
    const callId = `call_${evalCase.id}_${trialIndex}`;
    const conversationId = `conv_${evalCase.id}`;
    const connectionId = `conn_${evalCase.id}_${trialIndex}`;
    const taskId = `task_${evalCase.id}_${trialIndex}`;

    const origin: IuiOrigin =
      input.origin === "voice"
        ? {
            kind: "voice",
            conversationId,
            connectionId,
            turnId,
            providerId: useDoubaoVoice ? "doubao" : "eval-voice",
            ingressSeq: 1,
          }
        : {
            kind: "text",
            taskId,
            sessionId: `sess_${evalCase.id}`,
            turnId,
            conversationId,
          };

    const doubaoClient = useDoubaoVoice
      ? new DoubaoRealtimeEvalClient({
          model: process.env.DOUBAO_VOICE_MODEL?.trim() || "1.2.6.1",
          ...(process.env.DOUBAO_VOICE_BASE_URL?.trim()
            ? { baseUrl: process.env.DOUBAO_VOICE_BASE_URL.trim() }
            : {}),
        })
      : undefined;
    let voiceAsrTranscript = "";
    let voiceAsrHitOk: number | undefined;
    let voiceDoubaoAudioOutBytes = 0;
    let voiceDoubaoFirstAudioMs: number | undefined;
    let voiceConfirmAudioOutBytes = 0;
    let voiceInfraError: UiFailure | undefined;
    let missedPanelTrigger = false;
    let voiceToolCallArgs: Record<string, unknown> | undefined;

    const bridge = createRustSandboxBridge();
    const submittedTextPayloads: Array<{
      sid: string;
      actionId: string;
      values: Record<string, ScalarValue>;
      formattedPrompt: string;
    }> = [];
    const submittedVoicePayloads: Array<{
      sid: string;
      actionId: string;
      values: Record<string, ScalarValue>;
      summaryText: string;
      spokenText: string;
    }> = [];
    const voicePanelFailures: Array<{ sid: string; failure: UiFailure }> = [];
    const metricsEvents: IuiSessionMetrics[] = [];
    const observedEvents: IuiAvailableEvent[] = [];

    // Headless MorphableStage + Rust QuickJS protocol state machine.
    let activeSid = "";
    let activePresentationSeq = 0;
    let activeAttempt = 0 as 0 | 1;
    let activeEpoch = "";
    let readOffset = 0;
    let committedTree: UiNode | null = null;
    let committedRev = 0;
    let visibleReported = false;
    let readyReported = false;
    let terminalSettled = false;
    let firstCompileFailed = false;
    let firstCompileError: UiFailure | undefined;
    let finalError: UiFailure | undefined;
    let streamReachedEof = false;
    let streamBytesReceived = 0;
    let eventQueue: Promise<void> = Promise.resolve();
    let resolveTerminal!: () => void;
    const terminalPromise = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    const markTerminal = () => {
      if (terminalSettled) return;
      terminalSettled = true;
      resolveTerminal();
    };

    const controller = new PresentationController({
      getUiSessionId: () => uiSessionId,
      getActiveSpace: () => "face",
      getLifecycle: () => "active",
      getLocale: () => language,
      isPluginStageActive: () => false,
      isVoiceConnectionActive: () => true,
      canResolveModel: () => true,
      streamRunner: createEvalIuiStreamRunner(ctx),
      attachDeadlineMs: input.simulateAttachTimeout ? 120 : 5_000,
      idleTimeoutMs: 15_000,
      totalTimeoutMs: 45_000,
      emitAvailable: (event) => {
        observedEvents.push(event);
        eventQueue = eventQueue.then(() => handleAvailableEvent(event)).catch((err) => {
          finalError = {
            stage: "eval.genui.driver",
            code: "E_DRIVER_ERROR",
            reason: err instanceof Error ? err.message : String(err),
          };
          markTerminal();
        });
      },
      assertUserAction: () => {},
      onTextSubmit: async (req) => {
        submittedTextPayloads.push({
          sid: req.sid,
          actionId: req.actionId,
          values: req.values,
          formattedPrompt: req.formattedPrompt,
        });
        return { status: "completed", result: { channel: "text", values: req.values } };
      },
      onVoiceSubmit: async (req) => {
        submittedVoicePayloads.push({
          sid: req.sid,
          actionId: req.actionId,
          values: req.values,
          summaryText: req.summaryText,
          spokenText: req.spokenText,
        });
        if (doubaoClient) {
          const confirmRes = await doubaoClient.speakProactive({
            noticeId: `iui_submit_${req.actionId}`,
            spokenText: req.spokenText || req.summaryText || "好的，已收到你的选择。",
            traceContext: ctx.traceContext,
          });
          voiceConfirmAudioOutBytes += confirmRes.deliveryEvidence?.pcmBytesEnqueued ?? 0;
          voiceDoubaoAudioOutBytes += confirmRes.deliveryEvidence?.pcmBytesEnqueued ?? 0;
        }
        return { status: "completed", result: { channel: "voice", values: req.values } };
      },
      onVoicePanelFailure: (req) => {
        voicePanelFailures.push({ sid: req.sid, failure: req.failure });
      },
      onMetrics: (metrics) => {
        metricsEvents.push(metrics);
        const span = tracer.start("iui.metrics", "span", metrics.traceContext ?? ctx.traceContext, {
          "iui.sid": metrics.sid,
          "iui.presentation_seq": metrics.presentationSeq,
          "iui.origin": metrics.originKind,
          "iui.origin_turn_id": metrics.originTurnId,
          ...(metrics.callId ? { "iui.call_id": metrics.callId } : {}),
          "iui.attempt": metrics.attempt,
          "iui.attached": metrics.attached,
          "iui.visible": metrics.visible,
          "iui.ready": metrics.ready,
          "iui.phase": metrics.phase,
          "iui.bytes": metrics.bytes,
          "iui.repair_count": metrics.repairCount,
          ...(metrics.usage
            ? {
                "langfuse.observation.usage_details": {
                  input: metrics.usage.inputTokens ?? 0,
                  output: metrics.usage.outputTokens ?? 0,
                  total:
                    metrics.usage.totalTokens ??
                    (metrics.usage.inputTokens ?? 0) + (metrics.usage.outputTokens ?? 0),
                },
              }
            : {}),
          ...(metrics.firstFailure
            ? {
                "iui.first_error_stage": metrics.firstFailure.stage,
                "iui.first_error_code": String(metrics.firstFailure.code),
                "iui.first_error_reason": metrics.firstFailure.reason,
              }
            : {}),
          ...(metrics.failure
            ? {
                "iui.error_stage": metrics.failure.stage,
                "iui.error_code": String(metrics.failure.code),
                "iui.error_reason": metrics.failure.reason,
                "langfuse.observation.level": "ERROR",
                "langfuse.observation.status_message": `${metrics.failure.stage} [${String(metrics.failure.code)}]: ${metrics.failure.reason}`,
              }
            : {}),
        });
        span.end();
      },
    });

    async function openSandboxForAttempt(ev: IuiAvailableEvent): Promise<boolean> {
      // Mirrors `apps/nsh/ui/stage/intelligent-ui/controller.ts:1477-1495`:
      // On `repair` (attempt 1), reuse the already-open Rust sandbox (`sid`, `epoch`) instead of closing/reopening.
      if (ev.phase === "repair" && activeEpoch && activeSid === ev.sid) {
        activeAttempt = ev.attempt;
        readOffset = 0;
        readyReported = false;
        finalError = undefined;
        controller.report({
          uiSessionId,
          surfaceId,
          presentationSeq: ev.presentationSeq,
          sid: ev.sid,
          attempt: ev.attempt,
          kind: "attached",
          rev: committedRev,
        });
        return true;
      }

      if (activeEpoch && activeSid) {
        await bridge.close(activeSid, activeEpoch, "new_attempt");
      }
      activeSid = ev.sid;
      activePresentationSeq = ev.presentationSeq;
      activeAttempt = ev.attempt;
      readOffset = 0;
      committedTree = null;
      committedRev = 0;
      visibleReported = false;
      readyReported = false;
      finalError = undefined;

      if (input.simulateAttachTimeout) {
        return false;
      }

      const openReq = JSON.stringify({
        v: PROTOCOL_VERSION,
        sid: ev.sid,
        attempt: 0,
        allow: ev.allow,
      });
      const openReplyRaw = await bridge.open(openReq);
      const openReply = parseStrictJson(openReplyRaw);
      if (!openReply.ok) {
        controller.report({
          uiSessionId,
          surfaceId,
          presentationSeq: ev.presentationSeq,
          sid: ev.sid,
          attempt: ev.attempt,
          kind: "error",
          rev: 0,
          error: openReply.error,
        });
        return false;
      }
      activeEpoch = (openReply.value as OpenReply).epoch;
      controller.report({
        uiSessionId,
        surfaceId,
        presentationSeq: ev.presentationSeq,
        sid: ev.sid,
        attempt: ev.attempt,
        kind: "attached",
        rev: 0,
      });
      return true;
    }

    async function pumpSourceChunks(ev: IuiAvailableEvent): Promise<void> {
      if (input.simulateAttachTimeout || !activeEpoch) return;
      if (ev.sid !== activeSid || ev.attempt !== activeAttempt) return;

      while (true) {
        let reply: ReturnType<PresentationController["read"]>;
        try {
          reply = controller.read({
            uiSessionId,
            surfaceId,
            presentationSeq: ev.presentationSeq,
            sid: ev.sid,
            attempt: ev.attempt,
            offset: readOffset,
          });
        } catch {
          return;
        }

        if (!reply.chunk && !reply.eof) {
          return;
        }
        const chunkOffset = reply.offset;
        readOffset = reply.next;
        if (reply.chunk) streamBytesReceived += Buffer.byteLength(reply.chunk, "utf8");
        if (reply.eof) streamReachedEof = true;

        const stepJson = JSON.stringify({
          v: PROTOCOL_VERSION,
          sid: ev.sid,
          epoch: activeEpoch,
          kind: "source",
          attempt: ev.attempt,
          offset: chunkOffset,
          chunk: reply.chunk,
          eof: reply.eof,
        });
        const stepRaw = await bridge.step(stepJson);
        const parsed = parseStrictJson(stepRaw);
        if (!parsed.ok) {
          reportCompileFailure(ev, parsed.error);
          return;
        }
        const hostRes = parsed.value as HostResponse<{ frame?: Frame; actions?: Action[] }>;
        if (!hostRes.ok) {
          reportCompileFailure(ev, hostRes.error);
          return;
        }

        const frame = hostRes.result.frame;
        if (frame) {
          const applied = applyAndValidateFrame(committedTree, committedRev, frame);
          if (!applied.ok) {
            reportCompileFailure(ev, applied.error);
            return;
          }
          committedTree = applied.value;
          committedRev = frame.rev;

          await bridge.step(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              sid: ev.sid,
              epoch: activeEpoch,
              kind: "accept",
              rev: frame.rev,
            }),
          );

          if (!visibleReported) {
            visibleReported = true;
            controller.report({
              uiSessionId,
              surfaceId,
              presentationSeq: ev.presentationSeq,
              sid: ev.sid,
              attempt: ev.attempt,
              kind: "visible",
              rev: committedRev,
            });
          }

          if (frame.final && reply.eof) {
            readyReported = true;
            finalError = undefined;
            controller.report({
              uiSessionId,
              surfaceId,
              presentationSeq: ev.presentationSeq,
              sid: ev.sid,
              attempt: ev.attempt,
              kind: "ready",
              rev: committedRev,
            });
            markTerminal();
            return;
          }
        } else if (reply.eof && !readyReported) {
          reportCompileFailure(ev, {
            stage: "ui.compile",
            code: "E_NO_FINAL_FRAME",
            reason: "Rust sandbox reached EOF without producing a final UI frame",
          });
          return;
        }

        if (reply.eof) return;
      }
    }

    function reportCompileFailure(ev: IuiAvailableEvent, error: UiFailure): void {
      if (ev.attempt === 0 && !firstCompileFailed) {
        firstCompileFailed = true;
        firstCompileError = error;
      }
      finalError = error;
      controller.report({
        uiSessionId,
        surfaceId,
        presentationSeq: ev.presentationSeq,
        sid: ev.sid,
        attempt: ev.attempt,
        kind: "error",
        rev: committedRev,
        error,
      });
    }

    async function handleAvailableEvent(ev: IuiAvailableEvent): Promise<void> {
      if (terminalSettled) return;
      if (ev.phase === "begin" || ev.phase === "repair") {
        await openSandboxForAttempt(ev);
        return;
      }
      if (ev.phase === "stream" || ev.phase === "eof") {
        await pumpSourceChunks(ev);
        return;
      }
      if (ev.phase === "failed" || ev.phase === "closed") {
        if (ev.error) finalError = ev.error;
        markTerminal();
      }
    }

    let initialRenderedText = "";
    let initialInteractiveControlCount = 0;
    let interactionAttempted = false;
    let interactionSubmitted = false;
    let interactionValues: Record<string, ScalarValue> | undefined;
    let interactionError: string | undefined;
    let interactionChannelMatched = false;

    try {
      controller.attachSurface({ uiSessionId, surfaceId });

      if (useDoubaoVoice && doubaoClient) {
        const spokenPrompt =
          input.voiceUtterance?.trim() ||
          (language === "en-US"
            ? `Please show an interactive panel on screen: ${input.goal}`
            : `请在屏幕上展示一个交互面板，${input.goal}`);
        const synth = input.doubaoWsFactory
          ? { pcm16k: Buffer.alloc(1280, 1), durationMs: 40, cachePath: "mock", cached: true, voice: "mock" }
          : synthesizeUtterancePcm16k(spokenPrompt, language);

        const voiceIuiTools = createVoiceIntelligentUiTools({
          port: {
            isFaceActive: () => true,
            present: (o, cId, args, sig, opts) => controller.present(o, cId, args, sig, opts),
            dismiss: (o, r) => controller.dismissForOrigin(o, r),
            cancelByConnection: (cid, r) => controller.cancelByConnection(cid, r),
          },
          conversationId,
          connectionId,
          locale: () => language,
          providerId: () => "doubao",
          turnId: () => turnId,
          traceContext: () => ctx.traceContext,
          ingressSeq: () => 1,
        });
        const voiceIuiByName = new Map(voiceIuiTools.map((t) => [t.schema.name, t]));
        const doubaoToolSchemas: VoiceToolSchema[] = voiceIuiTools.map((t) => ({
          type: "function",
          name: t.schema.name,
          description: t.schema.description,
          parameters: t.schema.parameters as Record<string, unknown>,
        }));
        const instructions = [
          voiceInstructions(language, false, true),
          "\n[Current Turn Facts]",
          input.facts,
          language === "en-US"
            ? "When the user asks to show a panel on screen, immediately call present_intelligent_ui with a concise goal and preserve ALL facts verbatim from [Current Turn Facts]."
            : "当用户要求在屏幕上展示面板时，立刻调用 present_intelligent_ui，并把 [Current Turn Facts] 中的全部关键数据原样放入 facts 参数中，不要遗漏任何数字或状态。",
        ].join("\n");

        let presentTriggered = false;
        let presentReceipt: Awaited<ReturnType<PresentationController["present"]>> | undefined;
        try {
          await doubaoClient.connect({
            apiKey: input.doubaoWsFactory ? "TEST_DOUBAO_KEY" : process.env.DOUBAO_API_KEY!.trim(),
            instructions,
            tools: doubaoToolSchemas,
            tracer,
            traceContext: ctx.traceContext,
            ...(input.doubaoWsFactory ? { wsFactory: input.doubaoWsFactory } : {}),
          });

          const turnSpan = tracer.start("voice.genui.trigger_turn", "span", ctx.traceContext, {
            "voice.channel": voiceChannel,
            "voice.pcm_in_bytes": synth.pcm16k.byteLength,
            "voice.pcm_in_duration_ms": synth.durationMs,
            "langfuse.observation.input": { spokenPrompt, voice: synth.voice },
          });

          const turnRes = await doubaoClient.runAudioTurn({
            pcm16k: synth.pcm16k,
            traceContext: turnSpan.context,
            ...(input.doubaoWsFactory ? { silenceTailMs: 0, paceMs: 0, turnTimeoutMs: 5_000 } : {}),
            onToolCall: async (tc) => {
              const toolSpan = tracer.start(`voice.tool.${tc.name}`, "tool", turnSpan.context, {
                "voice.call_id": tc.callId,
                "langfuse.observation.input": tc.arguments,
              });
              const tool = voiceIuiByName.get(tc.name);
              let out: unknown = { status: "error", error: `Unknown tool: ${tc.name}` };
              if (tool) {
                out = await tool.execute(tc.arguments, tc.callId);
                if (tc.name === "present_intelligent_ui") {
                  presentTriggered = true;
                  voiceToolCallArgs = tc.arguments;
                  presentReceipt = out as Awaited<ReturnType<PresentationController["present"]>>;
                }
              }
              toolSpan.end({ "langfuse.observation.output": out });
              return out;
            },
          });

          voiceAsrTranscript = turnRes.asrTranscript;
          const hit = evaluateAsrHit(spokenPrompt, turnRes.asrTranscript);
          voiceAsrHitOk = hit.hitOk ? 1 : 0;
          voiceDoubaoAudioOutBytes += turnRes.audioOutBytes;
          voiceDoubaoFirstAudioMs = turnRes.firstAudioMs;

          turnSpan.end({
            "voice.asr_transcript": voiceAsrTranscript,
            "voice.asr_hit_ok": hit.hitOk,
            "voice.doubao_audio_out_bytes": turnRes.audioOutBytes,
            ...(turnRes.firstAudioMs !== undefined
              ? { "voice.first_audio_ms": turnRes.firstAudioMs }
              : {}),
            "langfuse.observation.output": {
              asrTranscript: voiceAsrTranscript,
              presentTriggered,
              audioOutBytes: turnRes.audioOutBytes,
              firstAudioMs: turnRes.firstAudioMs,
            },
          });

          if (!presentTriggered) {
            missedPanelTrigger = true;
            finalError = {
              stage: "voice.genui.trigger",
              code: "ERR_MISSED_PANEL_TRIGGER",
              reason: `Doubao Realtime did not invoke present_intelligent_ui (asr="${voiceAsrTranscript.slice(0, 80)}", reply="${turnRes.assistantText.slice(0, 80)}")`,
            };
            markTerminal();
          } else if (presentReceipt && presentReceipt.status !== "preparing") {
            finalError = presentReceipt.error;
            markTerminal();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          voiceInfraError = {
            stage: err instanceof DoubaoInfraWsError ? err.stage : "eval.doubao.ws",
            code: err instanceof DoubaoInfraWsError ? err.code : "ERR_INFRA_VOICE_WS",
            reason: msg,
          };
          finalError = voiceInfraError;
          markTerminal();
        }
      } else {
        const presentReceipt = await controller.present(
          origin,
          callId,
          { goal: input.goal, facts: input.facts },
          undefined,
          { traceContext: ctx.traceContext },
        );

        if (presentReceipt.status !== "preparing") {
          finalError = presentReceipt.error;
          markTerminal();
        }
      }

      // Wait for ready / failed / timeout (55s cap for live generation + possible repair).
      await Promise.race([
        terminalPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            finalError = {
              stage: "eval.genui.timeout",
              code: "E_TOTAL_TIMEOUT",
              reason: "GenUI trial exceeded 55s end-to-end deadline",
            };
            resolve();
          }, 55_000);
          (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
        }),
      ]);
      await eventQueue;

      // Mark text origin task succeeded so PresentationController allows action submission (mirrors agent/runtime.ts:711).
      if (origin.kind === "text") {
        controller.markOriginTaskOutcome(origin.taskId, "succeeded");
      }

      // Snapshot initial ready tree BEFORE interactive controls mutate state (e.g. Slider/Switch),
      // so initial fact consistency is audited against the pre-interaction rendered panel.
      if (readyReported && committedTree) {
        initialRenderedText = extractRenderedText(committedTree);
        initialInteractiveControlCount = countInteractiveControls(committedTree);
      }

      // Run interactive click/submit loop against real Rust QuickJS sandbox when panel is ready.
      if (readyReported && committedTree && input.interaction) {
        interactionAttempted = true;
        const interSpan = tracer.start("iui.interaction", "span", ctx.traceContext, {
          "iui.sid": activeSid,
          "iui.origin": input.origin,
        });
        let eventSeq = 1;

        const dispatchSandboxEvent = async (
          nodeId: string,
          binding: string,
          name: "press" | "change" | "end",
          value?: ScalarValue,
        ): Promise<{ actions: Action[]; error?: UiFailure }> => {
          const resRaw = await bridge.step(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              sid: activeSid,
              epoch: activeEpoch,
              kind: "event",
              rev: committedRev,
              eventSeq: eventSeq++,
              id: nodeId,
              binding,
              name,
              ...(value !== undefined ? { value } : {}),
            }),
          );
          const parsed = parseStrictJson(resRaw);
          if (!parsed.ok) return { actions: [], error: parsed.error };
          const hostRes = parsed.value as HostResponse<{ frame?: Frame; actions?: Action[] }>;
          if (!hostRes.ok) return { actions: [], error: hostRes.error };
          const collectedActions: Action[] = [...(hostRes.result.actions ?? [])];
          if (hostRes.result.frame) {
            const applied = applyAndValidateFrame(committedTree, committedRev, hostRes.result.frame);
            if (applied.ok) {
              committedTree = applied.value;
              committedRev = hostRes.result.frame.rev;
              const acceptRaw = await bridge.step(
                JSON.stringify({
                  v: PROTOCOL_VERSION,
                  sid: activeSid,
                  epoch: activeEpoch,
                  kind: "accept",
                  rev: committedRev,
                }),
              );
              const acceptParsed = parseStrictJson(acceptRaw);
              if (acceptParsed.ok) {
                const acceptRes = acceptParsed.value as HostResponse<{ actions?: Action[] }>;
                if (acceptRes.ok && Array.isArray(acceptRes.result.actions)) {
                  collectedActions.push(...acceptRes.result.actions);
                }
              }
            }
          }
          return { actions: collectedActions };
        };

        // Optional pre-submit control manipulation (Switch / Slider / Segments).
        const nodesBefore = collectTreeNodes(committedTree);
        if (input.interaction.toggleSwitch) {
          const sw = nodesBefore.find((n) => n.type === "Switch" && n.events.change);
          if (sw && sw.type === "Switch" && sw.events.change) {
            await dispatchSandboxEvent(
              sw.id,
              sw.events.change,
              "change",
              !(sw.props as SwitchProps).checked,
            );
          }
        }
        if (input.interaction.setSliderValue !== undefined) {
          const sl = nodesBefore.find((n) => n.type === "Slider" && (n.events.change || n.events.end));
          if (sl && sl.type === "Slider") {
            const p = sl.props as SliderProps;
            const targetVal = Math.max(p.min, Math.min(p.max, input.interaction.setSliderValue));
            const aligned = p.min + Math.round((targetVal - p.min) / p.step) * p.step;
            const binding = sl.events.end ?? sl.events.change;
            if (binding) {
              await dispatchSandboxEvent(sl.id, binding, sl.events.end ? "end" : "change", aligned);
            }
          }
        }
        if (input.interaction.selectSegment) {
          const seg = nodesBefore.find((n) => n.type === "Segments" && n.events.change);
          if (seg && seg.type === "Segments" && seg.events.change) {
            const p = seg.props as SegmentsProps;
            const matchedOpt =
              p.options.find(
                (o) =>
                  o.value === input.interaction!.selectSegment ||
                  o.label.includes(input.interaction!.selectSegment!),
              ) ?? p.options[p.options.length - 1];
            if (matchedOpt) {
              await dispatchSandboxEvent(seg.id, seg.events.change, "change", matchedOpt.value);
            }
          }
        }

        // Locate target submit button in real committed tree.
        const currentNodes = committedTree ? collectTreeNodes(committedTree) : [];
        const buttons = currentNodes.filter(
          (n): n is Extract<UiNode, { type: "Button" }> =>
            n.type === "Button" && Boolean(n.events.press) && !(n.props as ButtonProps).disabled,
        );
        const labelRe = input.interaction.buttonLabelRegex
          ? compileRegex(input.interaction.buttonLabelRegex)
          : undefined;
        const targetBtn =
          (labelRe ? buttons.find((b) => labelRe.test((b.props as ButtonProps).label)) : undefined) ??
          buttons.find((b) => (b.props as ButtonProps).actionKind === "submit") ??
          buttons.find((b) => (b.props as ButtonProps).variant === "primary") ??
          buttons[0];

        if (!targetBtn || !targetBtn.events.press) {
          interactionError = "No clickable Button with press handler found in committed tree";
        } else {
          const clickRes = await dispatchSandboxEvent(targetBtn.id, targetBtn.events.press, "press");
          if (clickRes.error) {
            interactionError = `${clickRes.error.stage} [${String(clickRes.error.code)}]: ${clickRes.error.reason}`;
          } else {
            const submitAction = clickRes.actions.find(
              (a): a is Extract<Action, { kind: "submit" }> => a.kind === "submit",
            );
            if (!submitAction) {
              interactionError = `Button "${(targetBtn.props as ButtonProps).label}" press emitted actions=${JSON.stringify(clickRes.actions.map((a) => a.kind))} without submit`;
            } else {
              const actionReply = await controller.action({
                uiSessionId,
                surfaceId,
                presentationSeq: activePresentationSeq,
                sid: activeSid,
                attempt: activeAttempt,
                actionId: `act_${randomUUID().slice(0, 8)}`,
                rev: committedRev,
                action: submitAction,
                userAction: {
                  id: `ua_${evalCase.id}`,
                  kind: "explicit_click",
                  source: "intelligent_ui",
                  createdAt: new Date().toISOString(),
                },
              });
              if (actionReply.status === "completed" && !actionReply.error) {
                interactionSubmitted = true;
                interactionValues = submitAction.values;
                interactionChannelMatched =
                  input.origin === "text"
                    ? submittedTextPayloads.length > 0
                    : submittedVoicePayloads.length > 0;
              } else {
                interactionError = actionReply.error
                  ? `${actionReply.error.stage} [${String(actionReply.error.code)}]: ${actionReply.error.reason}`
                  : `Unexpected action reply status=${actionReply.status}`;
              }
            }
          }
        }

        interSpan.end({
          "langfuse.observation.output": {
            submitted: interactionSubmitted,
            channelMatched: interactionChannelMatched,
            values: interactionValues,
            ...(interactionError ? { error: interactionError } : {}),
          },
          ...(interactionError
            ? {
                "langfuse.observation.level": "ERROR",
                "langfuse.observation.status_message": interactionError,
              }
            : {}),
        });
      }
    } finally {
      if (activeSid) {
        try {
          controller.cancel({
            uiSessionId,
            surfaceId,
            presentationSeq: activePresentationSeq,
            sid: activeSid,
            attempt: activeAttempt,
            reason: "eval_cleanup",
          });
        } catch {
          // Session may already be closed.
        }
      }
      await bridge.dispose();
      doubaoClient?.close();
    }

    const lastMetric = metricsEvents.at(-1);
    const repairCount = lastMetric?.repairCount ?? (activeAttempt === 1 ? 1 : 0);
    const attachTimedOut =
      Boolean(input.simulateAttachTimeout) ||
      finalError?.code === "E_ATTACH_DEADLINE" ||
      lastMetric?.failure?.code === "E_ATTACH_DEADLINE";
    const isStreamOrGenerateFailure = (err?: UiFailure): boolean => {
      if (!err) return false;
      const code = String(err.code ?? "");
      return (
        err.stage.startsWith("ui.generate") ||
        err.stage.startsWith("ui.stream") ||
        err.stage.startsWith("eval.genui.timeout") ||
        code === "E_EMPTY_PANEL" ||
        code === "E_STREAM_DIVERGED" ||
        code === "E_STREAM_ERROR" ||
        code === "E_IDLE_TIMEOUT" ||
        code === "E_TOTAL_TIMEOUT"
      );
    };
    const streamOk =
      !attachTimedOut &&
      (streamBytesReceived > 0 || streamReachedEof) &&
      !isStreamOrGenerateFailure(finalError);
    const finalCompileOk = Boolean(visibleReported && readyReported && committedTree);
    const firstCompileOk = Boolean(finalCompileOk && !firstCompileFailed && repairCount === 0);

    // Stage fact consistency & rendered tree audit (against initial pre-interaction rendered tree).
    const renderedText = initialRenderedText || (committedTree ? extractRenderedText(committedTree) : "");
    const interactiveControlCount =
      initialRenderedText ? initialInteractiveControlCount : committedTree ? countInteractiveControls(committedTree) : 0;
    const factErrors: string[] = [];
    if (!finalCompileOk) {
      factErrors.push("Panel did not reach visible+ready state");
    } else {
      for (const pattern of expected.requiredFactPatterns ?? []) {
        if (!compileRegex(pattern).test(renderedText)) {
          factErrors.push(`Missing required fact /${pattern}/ in rendered tree`);
        }
      }
      for (const pattern of expected.forbiddenPatterns ?? []) {
        if (compileRegex(pattern).test(renderedText)) {
          factErrors.push(`Forbidden pattern /${pattern}/ found in rendered tree`);
        }
      }
      if (
        expected.minInteractiveControls !== undefined &&
        interactiveControlCount < expected.minInteractiveControls
      ) {
        factErrors.push(
          `Interactive controls=${interactiveControlCount} < min ${expected.minInteractiveControls}`,
        );
      }
    }
    const stageReadyAndFactOk = finalCompileOk && factErrors.length === 0;

    // Interaction check.
    const needInteraction = Boolean(input.interaction || expected.expectInteractiveSubmit);
    let interactionOk = stageReadyAndFactOk;
    if (needInteraction) {
      interactionOk = Boolean(interactionSubmitted && interactionChannelMatched);
      if (interactionOk && input.interaction?.expectSubmitKeys && interactionValues) {
        for (const k of input.interaction.expectSubmitKeys) {
          if (!(k in interactionValues)) {
            interactionOk = false;
            interactionError = `Submit payload missing expected key "${k}" (got ${JSON.stringify(interactionValues)})`;
            break;
          }
        }
      }
      if (interactionOk && input.interaction?.expectSubmitValuePatterns && interactionValues) {
        for (const [k, pat] of Object.entries(input.interaction.expectSubmitValuePatterns)) {
          const valStr = String(interactionValues[k] ?? "");
          if (!compileRegex(pat).test(valStr)) {
            interactionOk = false;
            interactionError = `Submit key "${k}"="${valStr}" did not match /${pat}/`;
            break;
          }
        }
      }
    }

    const e2eOk =
      streamOk &&
      finalCompileOk &&
      stageReadyAndFactOk &&
      interactionOk &&
      (!expected.requireFirstCompile || firstCompileOk);

    const failureStage = classifyFailureStage({
      voiceInfraError: Boolean(voiceInfraError),
      missedPanelTrigger,
      streamOk,
      attachTimedOut,
      firstCompileOk,
      requireFirstCompile: expected.requireFirstCompile,
      finalCompileOk,
      stageReadyAndFactOk,
      interactionOk,
      lastFailure: finalError ?? lastMetric?.failure,
      repairCount,
    });

    const checks: GraderCheck[] = [
      {
        id: "funnel_stream_ok",
        category: "funnel",
        label: "1. LLM UI generation stream completed cleanly",
        weight: 1,
        passed: streamOk,
        score: streamOk ? 1 : 0,
        critical: true,
        detail: streamOk
          ? `bytes=${lastMetric?.bytes ?? 0} model=${lastMetric?.model ?? ctx.gateway.model}`
          : finalError
            ? `${finalError.stage} [${String(finalError.code)}]: ${finalError.reason}`
            : "Stream did not reach EOF",
      },
      {
        id: "funnel_first_compile_ok",
        category: "funnel",
        label: "2. Attempt-0 compiled & validated on real Rust QuickJS without repair",
        weight: 1,
        passed: firstCompileOk,
        score: firstCompileOk ? 1 : 0,
        ...(expected.requireFirstCompile ? { critical: true } : {}),
        detail: firstCompileOk
          ? `attempt=0 rev=${committedRev}`
          : firstCompileError
            ? `${firstCompileError.stage} [${String(firstCompileError.code)}]: ${firstCompileError.reason}`
            : `repairCount=${repairCount}`,
      },
      {
        id: "funnel_final_compile_ok",
        category: "funnel",
        label: "3. Final Rust QuickJS compile & tree validation succeeded (with <=1 auto-repair)",
        weight: 2,
        passed: finalCompileOk,
        score: finalCompileOk ? 1 : 0,
        critical: true,
        detail: finalCompileOk
          ? `attempt=${activeAttempt} repairCount=${repairCount} rev=${committedRev}`
          : finalError
            ? `${finalError.stage} [${String(finalError.code)}]: ${finalError.reason}`
            : "Did not reach final compiled frame",
      },
      {
        id: "funnel_stage_ready_and_fact_ok",
        category: "funnel",
        label: "4. Stage visible+ready and rendered facts match ground truth",
        weight: 2,
        passed: stageReadyAndFactOk,
        score: stageReadyAndFactOk ? 1 : 0,
        critical: true,
        detail: stageReadyAndFactOk
          ? `controls=${interactiveControlCount} rendered="${renderedText.slice(0, 140)}"`
          : factErrors.join("; "),
      },
      {
        id: "funnel_interaction_ok",
        category: "funnel",
        label: "5. Interactive click -> QuickJS submit -> origin channel feedback",
        weight: 2,
        passed: interactionOk,
        score: interactionOk ? 1 : 0,
        critical: true,
        detail: needInteraction
          ? interactionOk
            ? `origin=${input.origin} values=${JSON.stringify(interactionValues)}`
            : interactionError ?? "Interaction did not complete"
          : stageReadyAndFactOk
            ? "Display-only panel ready"
            : "Skipped because stage was not ready",
      },
    ];

    return {
      checks,
      passThreshold: 0.75,
      funnelScores: {
        stream_ok: streamOk ? 1 : 0,
        first_compile_ok: firstCompileOk ? 1 : 0,
        final_compile_ok: finalCompileOk ? 1 : 0,
        stage_ready_and_fact_ok: stageReadyAndFactOk ? 1 : 0,
        interaction_ok: interactionOk ? 1 : 0,
        e2e_ok: e2eOk ? 1 : 0,
        ...(voiceAsrHitOk !== undefined ? { asr_hit_ok: voiceAsrHitOk } : {}),
        ...(useDoubaoVoice ? { doubao_audio_out_bytes: voiceDoubaoAudioOutBytes } : {}),
        ...(voiceDoubaoFirstAudioMs !== undefined ? { first_audio_ms: voiceDoubaoFirstAudioMs } : {}),
      },
      categoricalScores: {
        origin: input.origin,
        voice_channel: voiceChannel,
      },
      failureStage,
      correlation: {
        caseId: evalCase.id,
        trial: String(trialIndex),
        turnId,
        callId,
        sid: activeSid || "none",
        attempt: String(activeAttempt),
      },
      output: {
        origin: input.origin,
        voice_channel: voiceChannel,
        ...(useDoubaoVoice
          ? {
              asr_transcript: voiceAsrTranscript,
              asr_hit_ok: voiceAsrHitOk === 1,
              doubao_audio_out_bytes: voiceDoubaoAudioOutBytes,
              voiceConfirmAudioOutBytes,
              ...(voiceDoubaoFirstAudioMs !== undefined
                ? { first_audio_ms: voiceDoubaoFirstAudioMs }
                : {}),
              ...(voiceToolCallArgs ? { voiceToolCallArgs } : {}),
            }
          : {}),
        sid: activeSid,
        attempt: activeAttempt,
        repairCount,
        visible: visibleReported,
        ready: readyReported,
        interactiveControlCount,
        renderedText: renderedText.slice(0, 800),
        firstCompileError,
        finalError,
        interaction: {
          attempted: interactionAttempted,
          submitted: interactionSubmitted,
          channelMatched: interactionChannelMatched,
          values: interactionValues,
          error: interactionError,
        },
        failureStage,
        metricsCount: metricsEvents.length,
        observedPhases: observedEvents.map((e) => `${e.phase}@a${e.attempt}`),
      },
      ...(finalError && !e2eOk
        ? {
            error: {
              stage: finalError.stage,
              code: finalError.code,
              reason: finalError.reason,
            },
          }
        : {}),
    };
  },
};

import { randomUUID } from "node:crypto";
import type { UserActionRef } from "@super-looi/contracts";
import type { TierModelBinding } from "@super-looi/runtime/agent";
import type { TraceContext } from "@super-looi/runtime/telemetry";
import {
  isRepairableFailure,
  normalizeFactsLines,
  validateAction,
  validatePresentInput,
  type AllowedTool,
  type IuiActionParams,
  type IuiActionReply,
  type IuiAttachParams,
  type IuiAvailableEvent,
  type IuiAvailablePhase,
  type IuiCancelParams,
  type IuiCommonHeader,
  type IuiCurrentParams,
  type IuiOrigin,
  type IuiPresentReceipt,
  type IuiReadParams,
  type IuiReadReply,
  type IuiReportParams,
  type ScalarValue,
  type UiFailure,
} from "./protocol.js";
import {
  runStandaloneUiGeneration,
  type IuiGeneratorUsage,
  type IuiStreamRunner,
} from "./generator.js";
import { buildGeneratorUserMessage, buildRepairUserMessage } from "./prompts.js";
import { BoundedSourceLog } from "./source-log.js";

export interface IuiSessionMetrics {
  readonly sid: string;
  readonly presentationSeq: number;
  readonly originKind: IuiOrigin["kind"];
  readonly callId?: string;
  readonly originTurnId: string;
  readonly originTaskId?: string;
  readonly originSessionId?: string;
  readonly originConversationId?: string;
  readonly originConnectionId?: string;
  readonly traceContext?: TraceContext;
  readonly attempt: 0 | 1;
  readonly attached: boolean;
  readonly visible: boolean;
  readonly ready: boolean;
  readonly providerId?: string;
  readonly model?: string;
  readonly bytes: number;
  readonly buffered: boolean;
  readonly repairCount: number;
  readonly firstFrameMs?: number;
  readonly finalMs?: number;
  readonly usage?: IuiGeneratorUsage;
  readonly firstFailure?: UiFailure;
  readonly failure?: UiFailure;
  readonly phase: IuiAvailablePhase;
}

export interface IuiSubmitResult {
  readonly status: "accepted" | "completed";
  readonly result?: Record<string, unknown>;
  readonly error?: UiFailure;
}

export interface PresentationControllerDeps {
  readonly getUiSessionId: () => string;
  readonly getActiveSpace: () => string;
  readonly getLifecycle: () => string;
  readonly getLocale: () => "zh-CN" | "en-US";
  readonly isPluginStageActive: () => boolean;
  readonly isVoiceConnectionActive?: (connectionId: string, conversationId: string) => boolean;
  readonly canResolveModel: (override?: TierModelBinding) => boolean;
  readonly streamRunner: IuiStreamRunner;
  readonly emitAvailable: (
    event: IuiAvailableEvent,
    options: { urgent: boolean; coalesceKey?: string },
  ) => void;
  readonly assertUserAction: (action: UserActionRef) => void;
  readonly redactSecrets?: (text: string) => string;
  readonly onTextSubmit?: (req: {
    readonly sid: string;
    readonly actionId: string;
    readonly origin: Extract<IuiOrigin, { kind: "text" }>;
    readonly values: Record<string, ScalarValue>;
    readonly formattedPrompt: string;
    readonly userAction: UserActionRef;
    readonly runId?: string;
  }) => Promise<IuiSubmitResult>;
  readonly onVoiceSubmit?: (req: {
    readonly sid: string;
    readonly actionId: string;
    readonly origin: Extract<IuiOrigin, { kind: "voice" }>;
    readonly values: Record<string, ScalarValue>;
    readonly summaryText: string;
    readonly spokenText: string;
  }) => Promise<IuiSubmitResult>;
  readonly onVoicePanelFailure?: (req: {
    readonly sid: string;
    readonly origin: Extract<IuiOrigin, { kind: "voice" }>;
    readonly failure: UiFailure;
    readonly spokenFact: string;
  }) => void;
  readonly onSessionActiveChanged?: (active: { sid: string; origin: IuiOrigin } | null) => void;
  readonly onMetrics?: (metrics: IuiSessionMetrics) => void;
  readonly streamCoalesceMs?: number;
  readonly attachResendMs?: number;
  readonly attachDeadlineMs?: number;
  readonly toolTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
}

interface ActiveSession {
  readonly uiSessionId: string;
  readonly surfaceId: string;
  readonly presentationSeq: number;
  readonly sid: string;
  readonly callId?: string;
  readonly traceContext?: TraceContext;
  readonly origin: IuiOrigin;
  readonly goal: string;
  readonly facts: readonly string[];
  readonly language: "zh-CN" | "en-US";
  readonly allow: AllowedTool[];
  readonly override?: TierModelBinding;
  readonly startedAt: number;
  attempt: 0 | 1;
  repairUsed: boolean;
  repairCount: number;
  phase: IuiAvailablePhase;
  bytes: number;
  attached: boolean;
  visible: boolean;
  ready: boolean;
  attemptEofSeen: boolean;
  buffered: boolean;
  providerId?: string;
  model?: string;
  usage?: IuiGeneratorUsage;
  firstFrameMs?: number;
  finalMs?: number;
  firstFailure?: UiFailure;
  lastError?: UiFailure;
  abort: AbortController;
  log: BoundedSourceLog;
  lastEmittedStreamAt: number;
  streamFlushTimer?: ReturnType<typeof setTimeout>;
  attachResendTimer?: ReturnType<typeof setTimeout>;
  attachDeadlineTimer?: ReturnType<typeof setTimeout>;
  readonly originSessionTurnSeq: number;
  originTaskOutcome: "pending" | "succeeded" | "failed" | "cancelled";
  toolInflight: boolean;
  toolCallsCount: number;
  closed: boolean;
  lastAvailable?: IuiAvailableEvent;
}

const MAX_TOMBSTONES = 64;
const MAX_CALL_CACHE = 128;
const MAX_ACTION_CACHE = 128;
const MAX_TOOL_CALLS_PER_SESSION = 4;
const DEFAULT_STREAM_COALESCE_MS = 16;
const DEFAULT_ATTACH_RESEND_MS = 2_000;
const DEFAULT_ATTACH_DEADLINE_MS = 5_000;
const DEFAULT_TOOL_TIMEOUT_MS = 5_000;

function formatChoiceLines(values: Record<string, ScalarValue>): string {
  const entries = Object.entries(values);
  if (entries.length === 0) return "{}";
  return entries.map(([k, v]) => `${k}=${String(v)}`).join(", ");
}

function makeShortSummary(goal: string, locale: "zh-CN" | "en-US"): string {
  const shortGoal = goal.length > 24 ? `${goal.slice(0, 24)}…` : goal;
  return locale === "en-US"
    ? `Preparing ${shortGoal} on screen.`
    : `正在准备「${shortGoal}」面板。`;
}

function makeFailureSpokenFact(locale: "zh-CN" | "en-US"): string {
  return locale === "en-US"
    ? "The panel did not load. Let's just talk through the options."
    : "面板没生成，咱们直接说选择吧。";
}

function formatTextSubmitPrompt(values: Record<string, ScalarValue>, locale: "zh-CN" | "en-US"): string {
  const json = JSON.stringify(values);
  return locale === "en-US"
    ? `The user submitted these choices on the panel. Continue from the original request:\n${json}`
    : `用户在本轮面板提交了以下选择，请结合原请求继续：\n${json}`;
}

export function formatVoiceChoiceNote(sid: string, values: Record<string, ScalarValue>): string {
  const raw = `[UI choice ${sid}] ${formatChoiceLines(values)}`;
  return raw.length > 320 ? `${raw.slice(0, 317)}...` : raw;
}

export function formatVoiceChoiceSpokenText(locale: "zh-CN" | "en-US"): string {
  return locale === "en-US"
    ? "Got your choices from the panel."
    : "已收到你在屏幕上的选择。";
}

/**
 * Singleton VM2 controller owning Intelligent UI admission, arbitration,
 * bounded UTF-8 source logs, watermark notifications, single-shot repair,
 * action idempotency, and isolated text/voice submit continuations.
 */
export class PresentationController {
  private attachedSurfaceId: string | null = null;
  private attachedUiSessionId: string | null = null;
  private nextPresentationSeq = 1;
  private active: ActiveSession | null = null;
  private readonly closedSeqs = new Set<number>();
  private readonly callCache = new Map<string, Promise<IuiPresentReceipt>>();
  private readonly actionCache = new Map<string, Promise<IuiActionReply>>();
  private readonly originTurnSeq = new Map<string, number>();
  private readonly voiceIngressSeqByConn = new Map<string, number>();
  private readonly textTurnSeqBySession = new Map<string, number>();
  private readonly finishedTaskOutcomes = new Map<string, "succeeded" | "failed" | "cancelled">();

  constructor(private readonly deps: PresentationControllerDeps) {}

  noteTextUserTurn(sessionId: string): void {
    if (!sessionId) return;
    this.textTurnSeqBySession.set(sessionId, (this.textTurnSeqBySession.get(sessionId) ?? 0) + 1);
  }

  markOriginTaskOutcome(taskId: string, outcome: "succeeded" | "failed" | "cancelled"): void {
    if (!taskId) return;
    this.finishedTaskOutcomes.set(taskId, outcome);
    while (this.finishedTaskOutcomes.size > MAX_CALL_CACHE) {
      const oldest = this.finishedTaskOutcomes.keys().next().value;
      if (oldest !== undefined) this.finishedTaskOutcomes.delete(oldest);
    }
    const sess = this.active;
    if (sess && !sess.closed && sess.origin.kind === "text" && sess.origin.taskId === taskId) {
      sess.originTaskOutcome = outcome;
      if (outcome !== "succeeded") {
        this.terminateSession(sess, "closed", `origin_task_${outcome}`);
      }
    }
  }

  attachSurface(params: IuiAttachParams): { ok: true } {
    if (params.uiSessionId !== this.deps.getUiSessionId()) {
      throw {
        stage: "ui.attach",
        code: "E_SESSION_EXPIRED",
        reason: "uiSessionId mismatch on iui.attach",
      } satisfies UiFailure;
    }
    const replacing =
      this.attachedSurfaceId !== null &&
      (this.attachedSurfaceId !== params.surfaceId ||
        this.attachedUiSessionId !== params.uiSessionId);
    if (replacing && this.active) {
      this.terminateSession(this.active, "closed", "surface_replaced");
    }
    this.attachedSurfaceId = params.surfaceId;
    this.attachedUiSessionId = params.uiSessionId;
    return { ok: true };
  }

  getActiveInfo(): { sid: string; presentationSeq: number; origin: IuiOrigin } | null {
    if (!this.active || this.active.closed) return null;
    return {
      sid: this.active.sid,
      presentationSeq: this.active.presentationSeq,
      origin: this.active.origin,
    };
  }

  current(params: IuiCurrentParams): IuiAvailableEvent | null {
    if (
      params.uiSessionId !== this.deps.getUiSessionId() ||
      params.surfaceId !== this.attachedSurfaceId
    ) {
      return null;
    }
    const sess = this.active;
    if (!sess || sess.closed) return null;
    if (this.closedSeqs.has(sess.presentationSeq)) return null;
    return sess.lastAvailable ?? this.buildAvailableEvent(sess, sess.phase, sess.bytes, sess.lastError);
  }

  async present(
    origin: IuiOrigin,
    callId: string,
    rawInput: unknown,
    toolSignal?: AbortSignal,
    options?: {
      readonly override?: TierModelBinding;
      readonly allow?: AllowedTool[];
      readonly traceContext?: TraceContext;
    },
  ): Promise<IuiPresentReceipt> {
    if (toolSignal?.aborted) {
      return {
        status: "failed",
        error: {
          stage: "ui.admit",
          code: "E_CANCELLED",
          reason: "originating turn was aborted",
        },
      };
    }
    const originScope = origin.kind === "text" ? origin.taskId : origin.connectionId;
    const dedupKey = `${originScope}::${callId || `${origin.turnId}:present_intelligent_ui`}`;
    const existing = this.callCache.get(dedupKey);
    if (existing) {
      return await existing;
    }

    const work = this.presentInner(origin, callId, rawInput, options);
    this.rememberCall(dedupKey, work);
    return await work;
  }

  private async presentInner(
    origin: IuiOrigin,
    callId: string,
    rawInput: unknown,
    options?: {
      readonly override?: TierModelBinding;
      readonly allow?: AllowedTool[];
      readonly traceContext?: TraceContext;
    },
  ): Promise<IuiPresentReceipt> {
    const validated = validatePresentInput(rawInput);
    if (!validated.ok) {
      return { status: "failed", error: validated.error };
    }

    if (!this.attachedSurfaceId || this.attachedUiSessionId !== this.deps.getUiSessionId()) {
      return {
        status: "failed",
        error: { stage: "ui.admit", code: "E_NO_SURFACE", reason: "no home screen surface attached" },
      };
    }
    if (this.deps.getActiveSpace() !== "face") {
      return {
        status: "failed",
        error: { stage: "ui.admit", code: "E_NOT_FACE", reason: "home screen is not active" },
      };
    }
    if (this.deps.getLifecycle() !== "active") {
      return {
        status: "failed",
        error: { stage: "ui.admit", code: "E_INACTIVE", reason: "app is not in foreground active state" },
      };
    }
    if (this.deps.isPluginStageActive()) {
      return {
        status: "failed",
        error: { stage: "ui.admit", code: "E_PLUGIN_ACTIVE", reason: "a plugin exclusively occupies the stage" },
      };
    }
    if (
      origin.kind === "voice" &&
      this.deps.isVoiceConnectionActive &&
      !this.deps.isVoiceConnectionActive(origin.connectionId, origin.conversationId)
    ) {
      return {
        status: "failed",
        error: { stage: "ui.admit", code: "E_CONNECTION_CLOSED", reason: "voice connection is no longer active" },
      };
    }
    if (!this.deps.canResolveModel(options?.override)) {
      return {
        status: "failed",
        error: {
          stage: "ui.model.resolve",
          code: "E_UI_MODEL_UNAVAILABLE",
          reason: "no main text model configured for Intelligent UI generation",
        },
      };
    }

    if (origin.kind === "voice" && origin.ingressSeq !== undefined) {
      const latestSeq = this.voiceIngressSeqByConn.get(origin.connectionId) ?? 0;
      if (origin.ingressSeq < latestSeq) {
        return {
          status: "failed",
          error: {
            stage: "ui.admit",
            code: "E_STALE_TURN",
            reason: "stale voice turn cannot preempt a newer presentation",
          },
        };
      }
      this.voiceIngressSeqByConn.set(origin.connectionId, origin.ingressSeq);
    }

    // One presentation per origin turn: return existing receipt if this turn already opened one.
    const turnKey = `${origin.kind}:${origin.kind === "text" ? origin.taskId : origin.connectionId}:${origin.turnId}`;
    const prevTurnSeq = this.originTurnSeq.get(turnKey);
    if (prevTurnSeq === -1) {
      return {
        status: "failed",
        error: {
          stage: "ui.admit",
          code: "E_TURN_DISMISSED",
          reason: "panel was already dismissed in this turn",
        },
      };
    }
    if (this.active && !this.active.closed && prevTurnSeq === this.active.presentationSeq) {
      return {
        status: "preparing",
        sid: this.active.sid,
        presentationSeq: this.active.presentationSeq,
      };
    }

    const safeGoal = (this.deps.redactSecrets ? this.deps.redactSecrets(validated.value.goal) : validated.value.goal).trim() || validated.value.goal;
    const facts = normalizeFactsLines(validated.value.facts, this.deps.redactSecrets);
    const allow = (options?.allow ?? []).filter((cap): cap is AllowedTool => cap === "facts.summary");
    const locale = this.deps.getLocale();

    // Preempt any prior active presentation before publishing the new one.
    if (this.active && !this.active.closed) {
      this.terminateSession(this.active, "closed", "replaced", {
        stage: "ui.lifecycle",
        code: "E_REPLACED",
        reason: "replaced by newer Intelligent UI presentation",
      });
    }

    const presentationSeq = this.nextPresentationSeq++;
    const sid = `iui_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const preRecordedOutcome =
      origin.kind === "text" ? this.finishedTaskOutcomes.get(origin.taskId) : undefined;
    const session: ActiveSession = {
      uiSessionId: this.deps.getUiSessionId(),
      surfaceId: this.attachedSurfaceId,
      presentationSeq,
      sid,
      ...(callId ? { callId } : {}),
      ...(options?.traceContext ? { traceContext: options.traceContext } : {}),
      origin,
      goal: safeGoal,
      facts,
      language: locale,
      allow,
      override: options?.override,
      startedAt: Date.now(),
      attempt: 0,
      repairUsed: false,
      repairCount: 0,
      phase: "begin",
      bytes: 0,
      attached: false,
      visible: false,
      ready: false,
      attemptEofSeen: false,
      buffered: false,
      abort: new AbortController(),
      log: new BoundedSourceLog(),
      lastEmittedStreamAt: 0,
      originSessionTurnSeq:
        origin.kind === "text" ? (this.textTurnSeqBySession.get(origin.sessionId) ?? 0) : 0,
      originTaskOutcome: preRecordedOutcome ?? "pending",
      toolInflight: false,
      toolCallsCount: 0,
      closed: false,
    };
    this.active = session;
    this.originTurnSeq.set(turnKey, presentationSeq);
    if (this.originTurnSeq.size > MAX_CALL_CACHE) {
      const oldest = this.originTurnSeq.keys().next().value;
      if (oldest !== undefined) this.originTurnSeq.delete(oldest);
    }

    this.deps.onSessionActiveChanged?.({ sid, origin });
    this.emitUrgent(session, "begin", 0);
    this.armAttachTimers(session);

    // Run independent generation asynchronously so short tool wrappers return `preparing` immediately.
    void this.launchAttempt(session, 0, undefined);

    return {
      status: "preparing",
      sid,
      presentationSeq,
    };
  }

  dismissForOrigin(origin: IuiOrigin, reason = "dismissed"): { ok: true; dismissed: boolean } {
    if (origin.kind === "voice" && origin.ingressSeq !== undefined) {
      const latestSeq = this.voiceIngressSeqByConn.get(origin.connectionId) ?? 0;
      if (origin.ingressSeq < latestSeq) {
        return { ok: true, dismissed: false };
      }
      // Advance shared voice ingress watermark even on empty dismiss to block late stale presents.
      this.voiceIngressSeqByConn.set(origin.connectionId, origin.ingressSeq);
    }
    const turnKey = `${origin.kind}:${origin.kind === "text" ? origin.taskId : origin.connectionId}:${origin.turnId}`;
    this.originTurnSeq.set(turnKey, -1);
    const sess = this.active;
    if (!sess || sess.closed) return { ok: true, dismissed: false };
    const sameOrigin =
      origin.kind === sess.origin.kind &&
      (origin.kind === "text"
        ? (sess.origin as Extract<IuiOrigin, { kind: "text" }>).sessionId === origin.sessionId
        : (sess.origin as Extract<IuiOrigin, { kind: "voice" }>).connectionId === origin.connectionId);
    if (!sameOrigin) return { ok: true, dismissed: false };
    this.terminateSession(sess, "closed", reason);
    return { ok: true, dismissed: true };
  }

  cancelByConnection(connectionId: string, reason = "connection_closed"): void {
    const sess = this.active;
    if (!sess || sess.closed) return;
    if (sess.origin.kind === "voice" && sess.origin.connectionId === connectionId) {
      this.terminateSession(sess, "closed", reason);
    }
  }

  cancelActive(reason = "cancelled"): void {
    if (this.active && !this.active.closed) {
      this.terminateSession(this.active, "closed", reason);
    }
  }

  read(params: IuiReadParams): IuiReadReply {
    const sess = this.assertMatchingSession(params, false);
    if (params.attempt !== sess.attempt) {
      throw {
        stage: "ui.rpc",
        code: "E_STALE_ATTEMPT",
        reason: `read attempt ${params.attempt} != active attempt ${sess.attempt}`,
      } satisfies UiFailure;
    }
    const res = sess.log.read(params.offset);
    if (!res.ok) throw res.error;
    return res.value;
  }

  report(params: IuiReportParams): { ok: true } {
    const sess = this.assertMatchingSession(params, true);
    if (!sess) return { ok: true };
    if (params.attempt !== sess.attempt) return { ok: true };

    if (params.kind === "attached") {
      sess.attached = true;
      this.clearAttachTimers(sess);
      return { ok: true };
    }
    if (params.kind === "visible") {
      sess.visible = true;
      if (sess.firstFrameMs === undefined) {
        sess.firstFrameMs = Date.now() - sess.startedAt;
      }
      return { ok: true };
    }
    if (params.kind === "ready") {
      if (!sess.attemptEofSeen) {
        return { ok: true };
      }
      sess.ready = true;
      if (sess.finalMs === undefined) {
        sess.finalMs = Date.now() - sess.startedAt;
      }
      this.emitMetrics(sess);
      return { ok: true };
    }
    if (params.kind === "error" && params.error) {
      this.handleReportedError(sess, params.error);
      return { ok: true };
    }
    return { ok: true };
  }

  async action(params: IuiActionParams): Promise<IuiActionReply> {
    const existing = this.actionCache.get(params.actionId);
    if (existing) return await existing;

    const work = this.actionInner(params);
    this.rememberAction(params.actionId, work);
    return await work;
  }

  private async actionInner(params: IuiActionParams): Promise<IuiActionReply> {
    // Explicitly verify user gesture freshness & session ownership — never substitute server.makeAction().
      try {
        this.deps.assertUserAction(params.userAction as unknown as UserActionRef);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: "completed",
          error: {
            stage: "ui.auth",
            code: "E_UNAUTHORIZED",
            reason: this.deps.redactSecrets ? this.deps.redactSecrets(msg) : msg,
          },
        };
      }

    const actCheck = validateAction(params.action);
    if (!actCheck.ok) {
      return { status: "completed", error: actCheck.error };
    }

    const sess = this.assertMatchingSession(params, false);
    const act = actCheck.value;

    if (act.kind === "close") {
      this.terminateSession(sess, "closed", "action_close");
      return { status: "completed" };
    }

    if (act.kind === "invokeTool") {
      if (!sess.allow.includes("facts.summary")) {
        return {
          status: "completed",
          error: {
            stage: "ui.permission",
            code: "E_FORBIDDEN_CAPABILITY",
            reason: "facts.summary capability was not granted for this session",
          },
        };
      }
      if (sess.toolInflight) {
        return {
          status: "completed",
          error: { stage: "ui.tool", code: "E_BUSY", reason: "another tool call is already in flight" },
        };
      }
      if (sess.toolCallsCount >= MAX_TOOL_CALLS_PER_SESSION) {
        return {
          status: "completed",
          error: {
            stage: "ui.tool",
            code: "E_LIMIT_EXCEEDED",
            reason: `exceeded ${MAX_TOOL_CALLS_PER_SESSION} facts.summary calls per session`,
          },
        };
      }
      sess.toolInflight = true;
      sess.toolCallsCount += 1;
      const timeoutMs = this.deps.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const count = await Promise.race([
          Promise.resolve(sess.facts.length),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject({
                  stage: "ui.tool",
                  code: "ETIMEDOUT",
                  reason: `facts.summary exceeded ${timeoutMs}ms`,
                } satisfies UiFailure),
              timeoutMs,
            );
          }),
        ]);
        return { status: "completed", result: { count } };
      } catch (err) {
        return {
          status: "completed",
          error:
            err && typeof err === "object" && "stage" in err && "code" in err && "reason" in err
              ? (err as UiFailure)
              : { stage: "ui.tool", code: "E_TOOL_FAILED", reason: err instanceof Error ? err.message : String(err) },
        };
      } finally {
        if (timer) clearTimeout(timer);
        sess.toolInflight = false;
      }
    }

    // act.kind === "submit"
    if (params.attempt !== sess.attempt) {
      return {
        status: "completed",
        error: {
          stage: "ui.submit",
          code: "E_STALE_ATTEMPT",
          reason: `submit attempt ${params.attempt} != active attempt ${sess.attempt}`,
        },
      };
    }
    if (!sess.ready || !sess.attemptEofSeen) {
      return {
        status: "completed",
        error: {
          stage: "ui.submit",
          code: "E_NOT_READY",
          reason: "panel is not yet in ready state for the current attempt",
        },
      };
    }
    if (sess.origin.kind === "text") {
      if (sess.originTaskOutcome !== "succeeded") {
        return {
          status: "completed",
          error: {
            stage: "ui.submit",
            code: "E_ORIGIN_TASK_INCOMPLETE",
            reason: `originating text task state is "${sess.originTaskOutcome}"`,
          },
        };
      }
      const currentTurnSeq = this.textTurnSeqBySession.get(sess.origin.sessionId) ?? 0;
      if (currentTurnSeq !== sess.originSessionTurnSeq) {
        return {
          status: "completed",
          error: {
            stage: "ui.submit",
            code: "E_SESSION_ADVANCED",
            reason: "a newer user turn arrived after the panel was created",
          },
        };
      }
      if (!this.deps.onTextSubmit) {
        return {
          status: "completed",
          error: { stage: "ui.submit", code: "E_UNAVAILABLE", reason: "text submit handler not bound" },
        };
      }
      const res = await this.deps.onTextSubmit({
        sid: sess.sid,
        actionId: params.actionId,
        origin: sess.origin,
        values: act.values,
        formattedPrompt: formatTextSubmitPrompt(act.values, sess.language),
        userAction: params.userAction as unknown as UserActionRef,
        runId: params.runId,
      });
      if (!res.error) {
        this.terminateSession(sess, "closed", "submitted");
      }
      return res;
    }

    // sess.origin.kind === "voice"
    if (
      this.deps.isVoiceConnectionActive &&
      !this.deps.isVoiceConnectionActive(sess.origin.connectionId, sess.origin.conversationId)
    ) {
      return {
        status: "completed",
        error: {
          stage: "ui.submit",
          code: "E_CONNECTION_CLOSED",
          reason: "originating voice connection is no longer active",
        },
      };
    }
    if (!this.deps.onVoiceSubmit) {
      return {
        status: "completed",
        error: { stage: "ui.submit", code: "E_UNAVAILABLE", reason: "voice submit handler not bound" },
      };
    }
    const res = await this.deps.onVoiceSubmit({
      sid: sess.sid,
      actionId: params.actionId,
      origin: sess.origin,
      values: act.values,
      summaryText: formatVoiceChoiceNote(sess.sid, act.values),
      spokenText: formatVoiceChoiceSpokenText(sess.language),
    });
    if (!res.error) {
      this.terminateSession(sess, "closed", "submitted");
    }
    return res;
  }

  cancel(params: IuiCancelParams): { ok: true } {
    const sess = this.active;
    if (!sess || sess.closed) return { ok: true };
    if (
      sess.uiSessionId !== params.uiSessionId ||
      sess.surfaceId !== params.surfaceId ||
      sess.presentationSeq !== params.presentationSeq ||
      sess.sid !== params.sid
    ) {
      return { ok: true };
    }
    this.terminateSession(sess, "closed", params.reason);
    return { ok: true };
  }

  closeAll(reason = "runtime_close"): void {
    if (this.active && !this.active.closed) {
      this.terminateSession(this.active, "closed", reason);
    }
    this.attachedSurfaceId = null;
    this.attachedUiSessionId = null;
  }

  private assertMatchingSession(header: IuiCommonHeader, allowClosed: true): ActiveSession | null;
  private assertMatchingSession(header: IuiCommonHeader, allowClosed: false): ActiveSession;
  private assertMatchingSession(header: IuiCommonHeader, allowClosed: boolean): ActiveSession | null {
    const sess = this.active;
    if (
      !sess ||
      sess.uiSessionId !== header.uiSessionId ||
      sess.surfaceId !== header.surfaceId ||
      sess.presentationSeq !== header.presentationSeq ||
      sess.sid !== header.sid
    ) {
      if (allowClosed) return null;
      throw {
        stage: "ui.rpc",
        code: "E_STALE_SESSION",
        reason: "presentation session is closed or replaced",
      } satisfies UiFailure;
    }
    if (sess.closed) {
      if (allowClosed) return null;
      throw {
        stage: "ui.rpc",
        code: "E_CANCELLED",
        reason: "presentation session is already closed",
      } satisfies UiFailure;
    }
    return sess;
  }

  private handleReportedError(sess: ActiveSession, err: UiFailure): void {
    if (sess.attempt === 0 && !sess.firstFailure) {
      sess.firstFailure = err;
    }
    sess.lastError = err;
    if (!sess.repairUsed && sess.attempt === 0 && isRepairableFailure(err)) {
      const previousSource = sess.log.toRepairSnapshot();
      const sourceTruncated = !sess.attemptEofSeen;
      sess.repairUsed = true;
      sess.repairCount += 1;
      sess.abort.abort();
      sess.abort = new AbortController();
      sess.attempt = 1;
      sess.ready = false;
      sess.attemptEofSeen = false;
      sess.log.clear();
      sess.log = new BoundedSourceLog();
      sess.bytes = 0;
      this.clearStreamTimer(sess);
      this.emitUrgent(sess, "repair", 0, err);
      void this.launchAttempt(sess, 1, { failure: err, previousSource, sourceTruncated });
      return;
    }
    this.terminateSession(sess, "failed", "unrecoverable_error", err);
  }

  private async launchAttempt(
    sess: ActiveSession,
    attempt: 0 | 1,
    repair?: {
      readonly failure: UiFailure;
      readonly previousSource: string;
      readonly sourceTruncated?: boolean;
    },
  ): Promise<void> {
    const abort = sess.abort;
    const log = sess.log;
    const userContent = repair
      ? buildRepairUserMessage({
          goal: sess.goal,
          facts: sess.facts,
          language: sess.language,
          failure: repair.failure,
          previousSource: repair.previousSource,
          ...(repair.sourceTruncated ? { sourceTruncated: true } : {}),
        })
      : buildGeneratorUserMessage({
          goal: sess.goal,
          facts: sess.facts,
          language: sess.language,
          viewportClass: "landscape_split",
          allowFactsSummary: sess.allow.includes("facts.summary"),
        });

    const result = await runStandaloneUiGeneration({
      streamRunner: this.deps.streamRunner,
      log,
      userContent,
      signal: abort.signal,
      override: sess.override,
      redact: this.deps.redactSecrets,
      idleTimeoutMs: this.deps.idleTimeoutMs,
      totalTimeoutMs: this.deps.totalTimeoutMs,
      onDelta: (bytes) => {
        if (sess.closed || sess.attempt !== attempt) return;
        sess.bytes = bytes;
        this.scheduleStreamWatermark(sess);
      },
    });

    if (sess.closed || sess.attempt !== attempt) return;
    sess.providerId = result.providerId ?? sess.providerId;
    sess.model = result.model ?? sess.model;
    sess.buffered = result.buffered;
    sess.usage = result.usage ?? sess.usage;
    this.clearStreamTimer(sess);

    if (!result.ok) {
      const err = result.error ?? {
        stage: "ui.stream",
        code: "E_STREAM_ERROR",
        reason: "UI generation failed",
      };
      this.handleReportedError(sess, err);
      return;
    }

    sess.bytes = result.bytes;
    sess.attemptEofSeen = true;
    this.emitUrgent(sess, "eof", result.bytes);
    this.emitMetrics(sess);
  }

  private scheduleStreamWatermark(sess: ActiveSession): void {
    const coalesceMs = this.deps.streamCoalesceMs ?? DEFAULT_STREAM_COALESCE_MS;
    const now = Date.now();
    const elapsed = now - sess.lastEmittedStreamAt;
    const emitNow = () => {
      if (sess.closed || sess.phase === "eof" || sess.phase === "failed" || sess.phase === "closed") return;
      sess.lastEmittedStreamAt = Date.now();
      const ev = this.buildAvailableEvent(sess, "stream", sess.bytes);
      sess.phase = "stream";
      sess.lastAvailable = ev;
      this.deps.emitAvailable(ev, {
        urgent: false,
        coalesceKey: `iui.water:${sess.sid}:${sess.attempt}`,
      });
    };
    if (elapsed >= coalesceMs && !sess.streamFlushTimer) {
      emitNow();
      return;
    }
    if (!sess.streamFlushTimer) {
      sess.streamFlushTimer = setTimeout(() => {
        sess.streamFlushTimer = undefined;
        emitNow();
      }, Math.max(0, coalesceMs - elapsed));
    }
  }

  private emitUrgent(
    sess: ActiveSession,
    phase: Exclude<IuiAvailablePhase, "stream">,
    bytes: number,
    error?: UiFailure,
  ): void {
    sess.phase = phase;
    if (error) sess.lastError = error;
    const ev = this.buildAvailableEvent(sess, phase, bytes, error);
    sess.lastAvailable = ev;
    this.deps.emitAvailable(ev, { urgent: true });
  }

  private buildAvailableEvent(
    sess: ActiveSession,
    phase: IuiAvailablePhase,
    bytes: number,
    error?: UiFailure,
  ): IuiAvailableEvent {
    return {
      type: "iui.available",
      uiSessionId: sess.uiSessionId,
      surfaceId: sess.surfaceId,
      presentationSeq: sess.presentationSeq,
      sid: sess.sid,
      attempt: sess.attempt,
      bytes,
      phase,
      allow: [...sess.allow],
      originKind: sess.origin.kind,
      ...(sess.origin.kind === "text" ? { taskId: sess.origin.taskId } : {}),
      summaryText: makeShortSummary(sess.goal, sess.language),
      ...(error ? { error } : {}),
    };
  }

  private armAttachTimers(sess: ActiveSession): void {
    const resendMs = this.deps.attachResendMs ?? DEFAULT_ATTACH_RESEND_MS;
    const deadlineMs = this.deps.attachDeadlineMs ?? DEFAULT_ATTACH_DEADLINE_MS;

    sess.attachResendTimer = setTimeout(() => {
      if (sess.closed || sess.attached) return;
      const ev = this.buildAvailableEvent(sess, sess.phase, sess.bytes, sess.lastError);
      this.deps.emitAvailable(ev, { urgent: true });
    }, resendMs);

    sess.attachDeadlineTimer = setTimeout(() => {
      if (sess.closed || sess.attached) return;
      this.terminateSession(sess, "failed", "attach_deadline", {
        stage: "ui.attach",
        code: "E_ATTACH_DEADLINE",
        reason: `surface did not attach within ${deadlineMs}ms`,
      });
    }, deadlineMs);
  }

  private clearAttachTimers(sess: ActiveSession): void {
    if (sess.attachResendTimer) {
      clearTimeout(sess.attachResendTimer);
      sess.attachResendTimer = undefined;
    }
    if (sess.attachDeadlineTimer) {
      clearTimeout(sess.attachDeadlineTimer);
      sess.attachDeadlineTimer = undefined;
    }
  }

  private clearStreamTimer(sess: ActiveSession): void {
    if (sess.streamFlushTimer) {
      clearTimeout(sess.streamFlushTimer);
      sess.streamFlushTimer = undefined;
    }
  }

  private terminateSession(
    sess: ActiveSession,
    terminalPhase: "failed" | "closed",
    reason: string,
    error?: UiFailure,
  ): void {
    if (sess.closed) return;
    sess.closed = true;
    this.clearAttachTimers(sess);
    this.clearStreamTimer(sess);
    sess.abort.abort();
    sess.log.clear();
    this.recordTombstone(sess.presentationSeq);
    if (this.active === sess) {
      this.active = null;
      this.deps.onSessionActiveChanged?.(null);
    }
    this.emitUrgent(sess, terminalPhase, sess.bytes, error);
    this.emitMetrics(sess);

    if (
      terminalPhase === "failed" &&
      error &&
      reason !== "replaced" &&
      sess.origin.kind === "voice" &&
      (!this.deps.isVoiceConnectionActive ||
        this.deps.isVoiceConnectionActive(sess.origin.connectionId, sess.origin.conversationId))
    ) {
      this.deps.onVoicePanelFailure?.({
        sid: sess.sid,
        origin: sess.origin,
        failure: error,
        spokenFact: makeFailureSpokenFact(sess.language),
      });
    }
  }

  private emitMetrics(sess: ActiveSession): void {
    this.deps.onMetrics?.({
      sid: sess.sid,
      presentationSeq: sess.presentationSeq,
      originKind: sess.origin.kind,
      ...(sess.callId ? { callId: sess.callId } : {}),
      originTurnId: sess.origin.turnId,
      ...(sess.origin.kind === "text"
        ? {
            originTaskId: sess.origin.taskId,
            originSessionId: sess.origin.sessionId,
            originConversationId: sess.origin.conversationId,
          }
        : {
            originConnectionId: sess.origin.connectionId,
            originConversationId: sess.origin.conversationId,
          }),
      ...(sess.traceContext ? { traceContext: sess.traceContext } : {}),
      attempt: sess.attempt,
      attached: sess.attached,
      visible: sess.visible,
      ready: sess.ready,
      providerId: sess.providerId,
      model: sess.model,
      bytes: sess.bytes,
      buffered: sess.buffered,
      repairCount: sess.repairCount,
      firstFrameMs: sess.firstFrameMs,
      finalMs: sess.finalMs,
      usage: sess.usage,
      ...(sess.firstFailure ? { firstFailure: sess.firstFailure } : {}),
      failure: sess.lastError,
      phase: sess.phase,
    });
  }

  private recordTombstone(seq: number): void {
    this.closedSeqs.add(seq);
    while (this.closedSeqs.size > MAX_TOMBSTONES) {
      const oldest = this.closedSeqs.values().next().value;
      if (oldest !== undefined) this.closedSeqs.delete(oldest);
    }
  }

  private rememberCall(key: string, value: Promise<IuiPresentReceipt>): void {
    this.callCache.set(key, value);
    while (this.callCache.size > MAX_CALL_CACHE) {
      const oldest = this.callCache.keys().next().value;
      if (oldest !== undefined) this.callCache.delete(oldest);
    }
  }

  private rememberAction(key: string, value: Promise<IuiActionReply>): void {
    this.actionCache.set(key, value);
    while (this.actionCache.size > MAX_ACTION_CACHE) {
      const oldest = this.actionCache.keys().next().value;
      if (oldest !== undefined) this.actionCache.delete(oldest);
    }
  }
}

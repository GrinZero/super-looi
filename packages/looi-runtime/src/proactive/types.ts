import type { TraceContext } from "../telemetry/langfuse.js";

export interface ProactiveFailure {
  readonly stage: string;
  readonly code?: string | number;
  readonly reason: string;
}

export type ProactiveSource =
  | "schedule"
  | "voice_task"
  | "interaction"
  | "work_item"
  | "agent_task"
  | `plugin:${string}`;

export type ProactiveCategory =
  | "reminder"
  | "task_result"
  | "incoming_message"
  | "alert"
  | "approval_needed"
  | "status_update";

/**
 * Defines how strongly the user contracted for this event to be spoken.
 * - `user_explicit`: user explicitly asked for a timed reminder or verbatim speech (guaranteed fast-track).
 * - `user_delegated`: user delegated a task via voice/foreground and awaits completion/approval (fast-track).
 * - `rule_watch`: background monitor/cron/precheck rule (evaluated by salience judge).
 * - `external_push`: inbound Feishu/GitHub/GitLab/Mail push (evaluated by salience judge).
 * - `agent_inferred`: autonomous follow-up rule inferred by the agent (evaluated by salience judge).
 */
export type ProactiveContract =
  | "user_explicit"
  | "user_delegated"
  | "rule_watch"
  | "external_push"
  | "agent_inferred";

export type ProactiveUrgency = "critical" | "high" | "normal" | "low" | "silent";

export type ProactiveAction =
  | "speak_now"
  | "speak_coalesced"
  | "visual_only"
  | "os_notification"
  | "silent_record";

export type ProactiveDeliveryChannel =
  | "active_session"
  | "standby_tts"
  | "standby_realtime"
  | "standby_muted_broadcast"
  | "visual_only"
  | "os_notification"
  | "none";

export interface ProactiveEvent {
  /** Skip host visuals and OS notifications when the caller manages display. */
  readonly voiceOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly id: string;
  readonly source: ProactiveSource;
  readonly category: ProactiveCategory;
  readonly contract: ProactiveContract;
  readonly title: string;
  readonly rawSummary: string;
  readonly spokenCandidate?: string;
  readonly contextReceipt?: string;
  readonly dedupeKey?: string;
  readonly threadKey?: string;
  readonly urgencyHint?: ProactiveUrgency;
  readonly expiresAtMs?: number;
  readonly followUpExpected?: boolean;
  readonly followUpWindowMs?: number;
  readonly expressionHint?: string;
  readonly customJudgePrompt?: string;
  readonly verbatim?: boolean;
  readonly taskId?: string;
  readonly ruleId?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly metadata?: Record<string, unknown>;
  readonly traceContext?: TraceContext;
}

export interface ProactiveHostState {
  readonly foregroundActive: boolean;
  readonly isQuietHoursNow: boolean;
  readonly exclusiveStagePluginId: string | null;
  readonly voicePhase:
    | "idle"
    | "standby"
    | "permission"
    | "connecting"
    | "listening"
    | "speaking"
    | "error";
  readonly voicePurpose?: "conversation" | "preview";
  readonly language: "zh-CN" | "en-US";
  readonly userPreferenceContext?: string;
}

export interface ProactiveSpeechEvidence {
  readonly noticeId?: string;
  readonly pcmBytesEnqueued?: number;
  readonly audioChunks?: number;
  readonly firstAudioMs?: number;
  readonly drainedMs?: number;
  readonly naturalDrain?: boolean;
  readonly silentCompletion?: boolean;
  readonly interruptedReason?: string;
  readonly blockedReason?: string;
}

export interface ProactiveDecisionResult {
  readonly eventId: string;
  readonly source: ProactiveSource;
  readonly category: ProactiveCategory;
  readonly action: ProactiveAction;
  readonly gateStage: "hard_gate" | "salience_judge" | "coalescer" | "delivery";
  readonly spoken: boolean;
  readonly channel: ProactiveDeliveryChannel;
  readonly spokenText?: string;
  readonly followUpExpected: boolean;
  readonly reason: string;
  readonly suppressedReason?: string;
  readonly mergedEventIds?: readonly string[];
  readonly decidedAt: string;
  readonly latencyMs: number;
  readonly error?: ProactiveFailure;
  readonly deliveryEvidence?: ProactiveSpeechEvidence;
}

export interface ProactiveSpeakRequest {
  readonly voiceOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly id: string;
  readonly spokenText: string;
  readonly contextNote: string;
  readonly delivery: "when_idle" | "interrupt";
  readonly verbatim: boolean;
  readonly followUpExpected: boolean;
  readonly followUpWindowMs?: number;
  readonly respectQuietHours: boolean;
  readonly expressionHint?: string;
  readonly taskId?: string;
  readonly traceContext?: TraceContext;
}

export interface ProactiveSpeakOutcome {
  readonly completed: boolean;
  readonly channel: Exclude<ProactiveDeliveryChannel, "visual_only" | "os_notification">;
  readonly interruptedReason?: string;
  readonly error?: ProactiveFailure;
  readonly deliveryEvidence?: ProactiveSpeechEvidence;
}

export interface ProactiveDeliveryPort {
  speak(request: ProactiveSpeakRequest): Promise<ProactiveSpeakOutcome>;
  recordContext(note: string, syncActiveSession?: boolean): void;
  showVisual(input: {
    readonly title: string;
    readonly body: string;
    readonly expressionHint?: string;
    readonly isWarning?: boolean;
  }): void;
  postOsNotification?(input: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly silent: boolean;
    readonly ruleId?: string;
    readonly runId?: string;
    readonly sessionId?: string;
  }): Promise<boolean | void>;
}

export interface ProactiveJudgeDecisionRequest {
  readonly state: Record<string, unknown>;
  readonly questions: Record<
    string,
    | {
        readonly type: "choice";
        readonly instructions: string;
        readonly criteria: Record<string, string | null>;
      }
    | {
        readonly type: "noul";
        readonly instructions: string;
        readonly criteria?: { readonly true?: string; readonly false?: string };
      }
  >;
  readonly traceContext?: TraceContext;
}

export interface ProactiveJudgeDecisionAnswer {
  readonly type: "choice" | "noul" | "score";
  readonly choice?: string;
  readonly confidence?: number;
  readonly noul?: number;
}

export interface ProactiveJudgePort {
  decide?(request: ProactiveJudgeDecisionRequest): Promise<{
    readonly model: string;
    readonly answers: Record<string, ProactiveJudgeDecisionAnswer>;
  }>;
  completeSmallLlm?(request: {
    readonly systemPrompt: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly traceName?: string;
    readonly traceContext?: TraceContext;
  }): Promise<{ readonly text: string }>;
}

export interface ProactiveAuditStore {
  save(record: ProactiveDecisionResult): void;
  listRecent(limit?: number): ProactiveDecisionResult[];
}

import {
  ProactiveAnnouncer,
  type ProactiveAuditStore,
  type ProactiveDecisionResult,
  type ProactiveEvent,
  type ProactiveHostState,
  type ProactiveJudgePort,
  type ProactiveSpeakOutcome,
  type ProactiveSpeakRequest,
} from "@super-looi/runtime/proactive";
import type { LangfuseTracer } from "@super-looi/runtime/telemetry";
import type { DecisionModels } from "./decision.js";
import { readPersonalMemoryExcerpt } from "./voice.js";

export interface ProactiveForegroundBridge {
  readonly isForegroundActive: () => boolean;
  readonly voicePhase: () => ProactiveHostState["voicePhase"];
  readonly voicePurpose?: () => ProactiveHostState["voicePurpose"];
  readonly exclusiveStagePluginId: () => string | null;
  readonly announceProactive: (request: ProactiveSpeakRequest) => Promise<ProactiveSpeakOutcome>;
  readonly recordContext: (note: string, syncActiveSession?: boolean) => void;
  readonly showVisual: (input: {
    readonly title: string;
    readonly body: string;
    readonly expressionHint?: string;
    readonly isWarning?: boolean;
  }) => void;
}

export interface ProactiveRuntimeOptions {
  readonly auditStore: ProactiveAuditStore;
  readonly decision: DecisionModels;
  readonly tracer: LangfuseTracer;
  readonly memoryStateDirectory: string;
  readonly isQuietHoursNow: () => boolean;
  readonly defaultLanguage: () => "zh-CN" | "en-US";
  readonly completeSmallLlm: (request: {
    readonly systemPrompt: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly traceName?: string;
    readonly traceContext?: ProactiveEvent["traceContext"];
  }) => Promise<{ readonly text: string }>;
  readonly postOsNotification?: (input: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly silent: boolean;
    readonly ruleId?: string;
    readonly runId?: string;
    readonly sessionId?: string;
  }) => Promise<boolean | void>;
  readonly redactSecrets: (text: string) => string;
  readonly isClosed: () => boolean;
}

/**
 * Mobile host facade over `ProactiveAnnouncer`: binds live foreground voice/stage state,
 * personal memory preferences, DecisionModels + SmallLLM salience judging, and OS fallback.
 */
export class ProactiveRuntime {
  private readonly announcer: ProactiveAnnouncer;
  private bridge?: ProactiveForegroundBridge;
  private closed = false;

  constructor(private readonly options: ProactiveRuntimeOptions) {
    const judge: ProactiveJudgePort = {
      decide: async (request) => {
        const snap = options.decision.snapshot();
        const active = snap.profiles.find((p) => p.id === snap.active);
        if (!active?.hasKey) {
          throw Object.assign(new Error("Decision model is not configured"), {
            stage: "decision.configuration",
            code: "ERR_DECISION_UNCONFIGURED",
          });
        }
        return options.decision.decide({
          state: request.state,
          questions: request.questions,
          traceContext: request.traceContext,
        });
      },
      completeSmallLlm: (request) => options.completeSmallLlm(request),
    };

    this.announcer = new ProactiveAnnouncer({
      auditStore: options.auditStore,
      tracer: options.tracer,
      judge,
      redactSecrets: options.redactSecrets,
      getHostState: (): ProactiveHostState => {
        let userPreferenceContext = "";
        try {
          userPreferenceContext = readPersonalMemoryExcerpt(options.memoryStateDirectory);
        } catch {
          userPreferenceContext = "";
        }
        return {
          foregroundActive: this.bridge?.isForegroundActive() ?? false,
          isQuietHoursNow: options.isQuietHoursNow(),
          exclusiveStagePluginId: this.bridge?.exclusiveStagePluginId() ?? null,
          voicePhase: this.bridge?.voicePhase() ?? "idle",
          ...(this.bridge?.voicePurpose ? { voicePurpose: this.bridge.voicePurpose() } : {}),
          language: options.defaultLanguage(),
          ...(userPreferenceContext ? { userPreferenceContext } : {}),
        };
      },
      delivery: {
        speak: async (request) => {
          if (!this.bridge) {
            return {
              completed: false,
              channel: "none",
              interruptedReason: "foreground_bridge_unavailable",
            };
          }
          return this.bridge.announceProactive(request);
        },
        recordContext: (note, syncActiveSession) => {
          this.bridge?.recordContext(note, syncActiveSession);
        },
        showVisual: (input) => {
          this.bridge?.showVisual(input);
        },
        ...(options.postOsNotification
          ? { postOsNotification: options.postOsNotification }
          : {}),
      },
    });
  }

  attachForegroundBridge(bridge: ProactiveForegroundBridge | null): void {
    this.bridge = bridge ?? undefined;
  }

  submit(event: ProactiveEvent): Promise<ProactiveDecisionResult> {
    if (this.closed || this.options.isClosed()) {
      return Promise.resolve({
        eventId: event.id,
        source: event.source,
        category: event.category,
        action: "silent_record",
        gateStage: "hard_gate",
        spoken: false,
        channel: "none",
        followUpExpected: false,
        reason: "Runtime is closed",
        suppressedReason: "runtime_closed",
        decidedAt: new Date().toISOString(),
        latencyMs: 0,
      });
    }
    return this.announcer.submit(event);
  }

  recentHistory(limit = 30): ProactiveDecisionResult[] {
    return this.announcer.recentHistory(limit);
  }

  subscribe(listener: (record: ProactiveDecisionResult) => void): () => void {
    return this.announcer.subscribe(listener);
  }

  flushPendingCoalesced(): Promise<void> {
    return this.announcer.flushPendingCoalesced();
  }

  close(): void {
    this.closed = true;
    this.bridge = undefined;
    this.announcer.close();
  }
}

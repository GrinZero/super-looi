import type { Vault } from "../vault.js";
import type {
  AiTurnDraft,
  PluginVoiceTool,
  ToolCallBailResult,
  UserTurnBailResult,
} from "../plugins/contracts.js";
import type { RealtimeProtocolAdapter } from "./protocol.js";
import type {
  LangfuseTracer,
  TraceContext,
  VoiceConversationMessage,
  VoiceSessionFailure,
} from "@super-looi/runtime/telemetry";

export type { VoiceConversationMessage };

export interface VoiceConversationSnapshot {
  readonly conversationId: string;
  readonly messages: readonly VoiceConversationMessage[];
}

export type CascadedAudioEventKind =
  | "speech_start"
  | "utterance_wav"
  | "streaming_partial"
  | "mic_level"
  | "gate_degraded"
  | "system_tts_progress"
  | "system_tts_done";

export interface CascadedAudioEvent {
  kind: CascadedAudioEventKind | string;
  pcm: Uint8Array;
  durationMs: number;
  rms: number;
  text: string;
  isEndpoint: boolean;
  stage: string;
  reason: string;
  utteranceId: string;
  charOffset: number;
  charLength: number;
  cancelled: boolean;
}

export interface CascadedTickSnapshot {
  state: string;
  error: string;
  errorCode?: string;
  queuedPlaybackMs: number;
  events: CascadedAudioEvent[];
}

export type FastPathAudioEventKind =
  | "fastpath_hit"
  | "fastpath_enrich"
  | "fastpath_miss"
  | "emergency_stop";

export interface FastPathAudioEvent {
  kind: FastPathAudioEventKind | string;
  utteranceId: string;
  actionKind: string;
  entityId: string;
  controlId: string;
  valueJson: string;
  topKJson: string;
  confidence: number;
  earlyExit: boolean;
  rewindFromSample16k: number;
  generation: number;
  reason: string;
}

export interface VoiceAudioPort {
  requestPermission(): string;
  start(capture: boolean): void;
  beginWake(): number;
  startWake(ticket: number, resumeFocus?: boolean): Promise<boolean>;
  stop(): void;
  enqueue(pcm: Uint8Array, rate: number): void;
  enqueueCue?(pcm: Uint8Array, rate: number): void;
  clearPlayback(): void;
  setMuted(muted: boolean): void;
  setAecMode?(mode: string): void;
  setCaptureMode(mode: string): void;
  playReadyCue(): void;
  playWakeSoftCue?(): void;
  playWakeAckPcm?(pcm: Uint8Array, rate: number): void;
  playDockCue?(docked: boolean): void;
  setCascadedConfig?(configJson: string): void;
  setWakeDoaEnabled?(enabled: boolean): void;
  takeWakeDoa?(wakeSeq: number): VoiceAudioStatusWakeDoa | null;
  setPlaybackGain?(gainLinear: number, rampMs?: number): void;
  drainCascadedEvents?(): CascadedAudioEvent[];
  pollCascadedTick?(): CascadedTickSnapshot;
  prewarmLocalAsr?(): void;
  releaseCascadedModelMemory?(): Promise<void>;
  transcribeLocal?(wavOrPcm: Uint8Array, sampleRate: number): Promise<string>;
  awaitLocalAsr?(utteranceId: string): Promise<string>;
  cancelLocalAsr?(utteranceId: string): void;
  takeLocalAsrMetrics?(): string;
  speakSystemTts?(utteranceId: string, text: string, lang: string): void;
  stopSystemTts?(): void;
  startModelDownload?(requestJson: string): void;
  pollModelDownload?(modelId: string): string;
  cancelModelDownload?(modelId: string): void;
  inspectModelDir?(requestJson: string): string;
  deleteModelDir?(virtualDir: string): void;
  setFastpathModel?(bytesOrBase64: Uint8Array | string): { ok: boolean; reason?: string } | void;
  pushFastpathIndex?(indexJson: string): { ok: boolean; reason?: string } | void;
  setFastpathHold?(enabled: boolean): void;
  drainFastpathEvents?(): FastPathAudioEvent[];
  takeWakeRewindPackets?(fromSample16k: number): Array<{
    pcm: Uint8Array;
    timestampMs: number;
    sampleRate: number;
  }>;
  drainCapture(): Array<{
    pcm: Uint8Array;
    timestampMs: number;
    sampleRate: number;
  }>;
  status(): {
    aecMode?: string;
    aecBackend?: string;
    aecActive?: boolean;
    aecSystemAvailable?: boolean;
    aecSystemEnabled?: boolean;
    aecBypassed?: boolean;
    aecDelayMs?: number;
    aecErleDb?: number;
    aecDetail?: string;
    aecMeasuredDelayMs?: number;
    echoGateSuppressed?: boolean;
    echoGateReason?: string;
    echoGateHangoverMs?: number;
    echoGateBargeInActive?: boolean;
    echoGateHolding?: boolean;
    echoGateSuppressedFrames?: number;
    echoGateBargeInCount?: number;
    echoGateLastBargeInReason?: string;
    echoRefRms?: number;
    state: string;
    permission: string;
    route?: string;
    error: string;
    errorCode?: string;
    wakeFocus?: string;
    queuedPlaybackMs: number;
    captureMode: string;
    wakeWord: string;
    wakeSeq?: number;
    kwsReady: boolean;
    wakeDoa?: VoiceAudioStatusWakeDoa | null;
    wakeDoaSeq?: number;
  };
}

export interface VoiceAudioStatusWakeDoa {
  status: string;
  azimuthDeg: number;
  confidence: number;
  snrDb: number;
  psr: number;
  inlierRatio: number;
  computeMs: number;
  micGeometrySource: string;
  degradeCode: string;
  degradeReason: string;
}

export interface VoiceConnectionTestInput {
  providerId?: string;
  apiKey?: string;
}

export type VoiceConnectionTestResult =
  | {
      readonly ok: true;
      readonly providerId: string;
    }
  | {
      readonly ok: false;
      readonly providerId: string;
      readonly stage: string;
      readonly code: string | number;
      readonly reason: string;
    };

export interface VoiceSocket {
  readonly closeCode?: number | null;
  readonly closeReason?: string | null;
  read(): Promise<string | Uint8Array | null>;
  write(value: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
  finalizeSession?(reason?: string, failure?: VoiceSessionFailure): void;
  getToolTraceContext?(callId: string): TraceContext | undefined;
  setResponseTraceContext?(context?: TraceContext): void;
}

export interface VoiceState {
  phase:
    | "idle"
    | "standby"
    | "permission"
    | "connecting"
    | "listening"
    | "speaking"
    | "error";
  muted: boolean;
  wakeEnabled: boolean;
  wakeAutoTurnEnabled?: boolean;
  wakeAckMode?: import("./wake-ack/catalog.js").WakeAckMode;
  wakeNeedsConfiguration?: boolean;
  transcript: string;
  userTranscript?: string;
  purpose?: "conversation" | "preview";
  broadcast?: boolean;
  activeVoiceId?: string;
  error: string;
  /** Bumped on every freshly published failure so repeated identical errors still read as new. */
  errorSeq?: number;
}

export interface VoiceProactiveNotice {
  id: string;
  readonly voiceOnly?: boolean;
  taskId?: string;
  traceContext?: TraceContext;
  spokenText: string;
  contextNote?: string;
  delivery?: "when_idle" | "interrupt";
  readonly verbatim?: boolean;
  readonly respectQuietHours?: boolean;
  readonly connectionId?: string;
  readonly kind?: "iui_choice" | "iui_failure" | "standard";
  readonly disallowTools?: boolean;
  readonly skipContextLedger?: boolean;
  readonly cancelOnUserTurn?: boolean;
  readonly suppressWhenMuted?: boolean;
  onResult?: (result: {
    readonly completed: boolean;
    readonly interruptedReason?: string;
    readonly error?: import("@super-looi/runtime/proactive").ProactiveFailure;
    readonly deliveryEvidence?: import("@super-looi/runtime/proactive").ProactiveSpeechEvidence;
  }) => void;
}

export type VoiceTaskSubmissionResult =
  | { status: "completed"; taskId: string; answer: string }
  | { status: "running_in_background"; taskId: string; latestSummary: string }
  | { status: "queued"; taskId: string; position: number; latestSummary: string }
  | {
      status: "waiting_user_confirmation";
      taskId: string;
      interactionKind: "approval" | "question";
      latestSummary: string;
    }
  | { status: "busy"; taskId: string; latestSummary: string }
  | { status: "failed"; taskId?: string; error: string };

export interface VoiceTaskStatusSnapshot {
  taskId: string;
  prompt: string;
  state: "running" | "queued" | "waiting_user" | "completed" | "failed" | "cancelled";
  latestSummary: string;
  queuePosition?: number;
  answer?: string;
  error?: string;
  pendingMessageFailures?: ReadonlyArray<{
    readonly message: string;
    readonly behavior: "steer" | "followUp";
    readonly reason: string;
  }>;
}

export interface VoiceTaskBridge {
  readonly hasActiveTask?: boolean;
  submit(
    prompt: string,
    traceContext?: TraceContext,
  ): Promise<VoiceTaskSubmissionResult>;
  inspect(taskId?: string): VoiceTaskStatusSnapshot | null;
  recentTasks?(): VoiceTaskStatusSnapshot[];
  cancel(taskId?: string, reason?: string): Promise<{ cancelled: boolean; taskId?: string }>;
  sendMessage?(message: string, behavior: "steer" | "followUp", taskId?: string): Promise<{ status: "queued" | "handled"; taskId: string }>;
}

export interface VoiceRuntimeOptions {
  home?: () => import("./tools/home.js").VoiceHome | undefined;
  schedule?: () => import("./tools/schedule.js").VoiceSchedule | undefined;
  isQuietHoursNow?: () => boolean;
  /** Live situational brief (time, personal memory, tasks, schedules, home overview). */
  ambientContext?: () => string;
  /** Connects voice expression requests to the host face priority arbitrator. */
  setExpression?: import("./tools/expression.js").VoiceExpressionHandler;
  /** Resolves natural-language expression moods via JEV decision model or small/main LLM. */
  expressionResolver?: import("./tools/expression.js").VoiceExpressionResolver;
  /** Fired whenever user speech onset is detected; `interruptedSpeaking` marks active barge-in. */
  onUserSpeechStarted?: (info: { readonly interruptedSpeaking: boolean }) => void;
  /** Fired asynchronously (fire-and-forget) when a wake word is spotted in standby. */
  onWakeDetected?: (event: import("../wake-orientation/coordinator.js").WakeDetectedEvent) => void | Promise<void>;
  /** Fired whenever voice conversation history updates (used by passive sidecar memory extraction). */
  onConversationUpdated?: (
    conversationId: string,
    messages: readonly import("@super-looi/runtime/telemetry").VoiceConversationMessage[],
  ) => void;
  /** Optional override for conversation idle sleep timeout in ms (defaults to 12000ms). */
  idleSleepMs?: number;
  resolveIdleSleepMs?: () => number | undefined;
  vault: Vault;
  /** Shared logical conversation used by the backend task runtime. */
  conversationId?: () => string;
  defaultLanguage?: () => "zh-CN" | "en-US";
  audio: VoiceAudioPort;
  localTts?: import("./cascaded/tts.js").CascadedLocalTtsPort;
  canAutoStandby?: () => boolean;
  /** Prerecorded 16 kHz mono PCM input for a real MOSS preview turn; never microphone capture. */
  previewInput?: () => Promise<Uint8Array>;
  connect: (
    url: string,
    options: { headers: Record<string, string> },
  ) => Promise<VoiceSocket>;
  fetch?: typeof globalThis.fetch;
  onState: (state: VoiceState) => void;
  onAudioLevel?: (level: number) => void;
  /** Keeps backend conversation context warm when a user finishes speaking. */
  onConversationActivity?: () => void;
  /** Legacy synchronous task callback retained for backward compatibility. */
  requestTask?: (prompt: string, traceContext?: TraceContext) => Promise<string>;
  /** Detached task bridge acknowledging submissions before execution finishes. */
  taskBridge?: VoiceTaskBridge;
  controlBody?: (
    action: string,
    durationMs?: number,
    options?: {
      headDegrees?: number;
      brightness?: number;
      speed?: number;
      turn?: number;
    },
  ) => Promise<unknown>;
  stopVoiceMotion?: () => Promise<unknown>;
  redactSecrets?: (text: string) => string;
  onSessionEnd?: () => void;
  /** Legacy alias for `onSessionEnd` retained for backward compatibility. */
  cancelTask?: () => void;
  protocol?: RealtimeProtocolAdapter;
  tracer?: LangfuseTracer;
  llmModelManager?: () => import("../agent/models.js").LlmModelManager | undefined;
  cascadedModelsDir?: string;
  /** Persistent directory for same-voice local wake-ack PCM cache (enables background pre-synthesis). */
  wakeAckCacheDir?: string;
  /** Optional override for continuous-speech observation window before speaking wake-ack (ms). */
  wakeAckObserveWindowMs?: number;
  initialPluginContext?: () => string;
  pluginVoiceTools?: () => readonly PluginVoiceTool[];
  evaluateVoiceToolCall?: (call: {
    toolName: string;
    arguments: Record<string, unknown>;
  }) => Promise<(Exclude<ToolCallBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  evaluateVoiceUserTurn?: (
    text: string,
  ) => Promise<(Exclude<UserTurnBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  assembleVoiceTurn?: (text: string) => Promise<AiTurnDraft>;
  intentRouter?: import("./intent-router.js").IntentRouter;
  emergencyStopBody?: () => void | Promise<unknown>;
}

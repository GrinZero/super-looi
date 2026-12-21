import { type ConversationLanguage } from "@super-looi/runtime/agent/language";
import { type LangfuseTracer, type TraceContext, type VoiceConversationMessage } from "@super-looi/runtime/telemetry";
import type { RealtimeProtocolAdapter } from "./protocol.js";
import type { VoiceToolHost } from "./tools/types.js";
import type { IntelligentUiVoiceToolPort } from "./tools/intelligent-ui.js";
import { describeVoiceFailure } from "./failure.js";
import type { AiTurnDraft, PluginVoiceTool, ToolCallBailResult, UserTurnBailResult } from "../plugins/contracts.js";
import type { VoiceAudioPort, VoiceSocket, VoiceState, VoiceTaskBridge } from "./types.js";

export interface LiveVoiceSessionOptions {
  apiKey: string;
  voiceId: string;
  purpose?: "conversation" | "preview";
  previewText?: string;
  initialLanguage: ConversationLanguage;
  initialContextNote?: string;
  getContextNote?: () => string;
  initialPluginContext?: string;
  ambientContext?: () => string;
  setExpression?: VoiceToolHost["setExpression"];
  expressionResolver?: VoiceToolHost["expressionResolver"];
  onUserSpeechStarted?: (info: { readonly interruptedSpeaking: boolean }) => void;
  onWakeAudioObserved?: (signal: { readonly rms?: number; readonly speechDetected?: boolean }) => void;
  onWakeCaptureReady?: () => void;
  readonly idleSleepMs?: number;
  pluginVoiceTools?: readonly PluginVoiceTool[];
  evaluateVoiceToolCall?: (call: {
    toolName: string;
    arguments: Record<string, unknown>;
  }) => Promise<(Exclude<ToolCallBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  readonly transcriptReceiver?: () => ((text: string) => boolean) | undefined;
  evaluateVoiceUserTurn?: (
    text: string,
  ) => Promise<(Exclude<UserTurnBailResult, undefined> & { readonly pluginId?: string }) | undefined>;
  assembleVoiceTurn?: (text: string) => Promise<AiTurnDraft>;
  sessionId?: string;
  history?: VoiceConversationMessage[];
  onConversation?: (messages: VoiceConversationMessage[]) => void;
  fromWakeWord: boolean;
  readonly initialMuted?: boolean;
  /** Optional override for handshake/session-ready deadline in ms (defaults to 15000ms). */
  readonly connectDeadlineMs?: number;
  protocol: RealtimeProtocolAdapter;
  audio: VoiceAudioPort;
  previewInput?: () => Promise<Uint8Array>;
  connect: (
    url: string,
    options: { headers: Record<string, string> },
  ) => Promise<VoiceSocket>;
  fetch?: typeof globalThis.fetch;
  takePrewarmedSocket?: (
    url: string,
    headers: Record<string, string>,
  ) => Promise<VoiceSocket | undefined>;
  tracer?: LangfuseTracer;
  requestTask?: (
    prompt: string,
    traceContext?: TraceContext,
  ) => Promise<string>;
  taskBridge?: VoiceTaskBridge;
  home?: VoiceToolHost["home"];
  schedule?: VoiceToolHost["schedule"];
  intelligentUi?: IntelligentUiVoiceToolPort;
  conversationId?: string;
  connectionId?: string;
  isQuietHoursNow?: () => boolean;
  onConversationActivity?: () => void;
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
  onStatePatch: (
    patch: Partial<
      Pick<
        VoiceState,
        | "phase"
        | "muted"
        | "transcript"
        | "userTranscript"
        | "purpose"
        | "activeVoiceId"
        | "error"
      >
    >,
  ) => void;
  onAudioLevel?: (level: number) => void;
  onSessionComplete: () => void;
  onSessionError: (errorMessage: string, failure?: ReturnType<typeof describeVoiceFailure>) => void;
}

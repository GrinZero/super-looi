import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { FaceExpression } from "@super-looi/runtime/face";
import type {
  PluginBackgroundTaskOptions,
  PluginBackgroundTaskResult,
  PluginLlmCompleteRequest,
} from "../agent/types.js";
import type { BodyActionReceipt, BodyControlInput, BodyStatusSnapshot } from "../body.js";
export type {
  PluginBackgroundTaskOptions,
  PluginBackgroundTaskResult,
  PluginLlmCompleteRequest,
} from "../agent/types.js";
import type {
  BodyCliffState,
  BodySensorPacket,
  NativeDeviceMotionSample,
} from "./shared-types.js";
export { type PluginManagementCapability } from "./management-contracts.js";
import type {
  PluginTelemetryCapability,
  PluginTraceContext,
} from "./telemetry-contracts.js";
export type {
  PluginSpanEndResult,
  PluginSpanHandle,
  PluginSpanOptions,
  PluginSubSpanInput,
  PluginTelemetryCapability,
  PluginTraceContext,
} from "./telemetry-contracts.js";
export {
  MAIL_READER_SERVICE_ID,
  type MailAccountSummary,
  type MailAddress,
  type MailAttachmentMeta,
  type MailAuthState,
  type MailLocator,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailPage,
  type MailProviderKind,
  type MailQuery,
  type MailReaderService,
  type MailSyncCursor,
  type MailThreadDetail,
  type MailThreadSummary,
} from "./mail-contracts.js";
export type {
  BodyCliffState,
  BodySensorPacket,
  NativeCroppedPortrait,
  NativeDeviceCameraFacesFrame,
  NativeDeviceMotionPort,
  NativeDeviceMotionSample,
  MotionBrokerAttachOptions,
} from "./shared-types.js";
import {
  HOST_PLUGIN_API_VERSION,
  PLUGIN_CATEGORIES,
  PLUGIN_PERMISSIONS,
  type AiTurnDraft,
  type BodyAttentionCueKind,
  type CliReceipt,
  type DetectedCameraFace,
  type FaceStagePosture,
  type FastPathActionKind,
  type FastPathControlOption,
  type FastPathControlSpec,
  type FastPathDomainPack,
  type FastPathEntitySpec,
  type FastPathExecutionMatch,
  type FastPathExecutionResult,
  type FastPathIntentRule,
  type LanHttpRequest,
  type LanHttpResponse,
  type LanRoomSession,
  type LocalizedText,
  type NativeLanHttpRequest,
  type NativeLanRoomInfo,
  type NativeLanRoomPort,
  type NativeSystemCalendarPort,
  type PluginAuthSnapshot,
  type PluginCategory,
  type PluginDependencyStatus,
  type PluginEvent,
  type PluginFailure,
  type PluginLifecycleState,
  type PluginManifest,
  type PluginPermission,
  type PluginServiceDependency,
  type PluginServiceDescriptor,
  type PluginServiceId,
  type PluginSnapshot,
  type PluginStagePresentation,
  type PluginTurnContextBlock,
  type PluginVoiceTool,
  type PluginWebSocketConnection,
  type PluginWebSocketOptions,
  type RemoteManagementOrigin,
  type ResumableStageView,
  type StageDrawerDetent,
  type SystemCalendarAttendee,
  type SystemCalendarEvent,
  type SystemCalendarEventInput,
  type SystemCalendarEventPatch,
  type SystemCalendarEventsQuery,
  type SystemCalendarInfo,
  type SystemCalendarPermissionStatus,
  type ToolCallBailResult,
  type UserTurnBailResult,
} from "./shared-types.js";

export {
  HOST_PLUGIN_API_VERSION,
  PLUGIN_CATEGORIES,
  PLUGIN_PERMISSIONS,
  type AiTurnDraft,
  type BodyAttentionCueKind,
  type CliReceipt,
  type DetectedCameraFace,
  type FaceStagePosture,
  type FastPathActionKind,
  type FastPathControlOption,
  type FastPathControlSpec,
  type FastPathDomainPack,
  type FastPathEntitySpec,
  type FastPathExecutionMatch,
  type FastPathExecutionResult,
  type FastPathIntentRule,
  type LanHttpRequest,
  type LanHttpResponse,
  type LanRoomSession,
  type LocalizedText,
  type NativeLanHttpRequest,
  type NativeLanRoomInfo,
  type NativeLanRoomPort,
  type NativeSystemCalendarPort,
  type PluginAuthSnapshot,
  type PluginCategory,
  type PluginDependencyStatus,
  type PluginEvent,
  type PluginFailure,
  type PluginLifecycleState,
  type PluginManifest,
  type PluginPermission,
  type PluginServiceDependency,
  type PluginServiceDescriptor,
  type PluginServiceId,
  type PluginSnapshot,
  type PluginStagePresentation,
  type PluginTurnContextBlock,
  type PluginVoiceTool,
  type PluginWebSocketConnection,
  type PluginWebSocketOptions,
  type RemoteManagementOrigin,
  type ResumableStageView,
  type StageDrawerDetent,
  type SystemCalendarAttendee,
  type SystemCalendarEvent,
  type SystemCalendarEventInput,
  type SystemCalendarEventPatch,
  type SystemCalendarEventsQuery,
  type SystemCalendarInfo,
  type SystemCalendarPermissionStatus,
  type ToolCallBailResult,
  type UserTurnBailResult,
};

export type Dispose = () => void | Promise<void>;

export interface EffectScope {
  readonly id: string;
  readonly active: boolean;
  onDispose(cleanup: Dispose): Dispose;
  fork(label?: string): EffectScope;
  dispose(): Promise<void>;
}

export interface PluginServiceRegistry {
  provide<TService extends object>(
    serviceId: PluginServiceId,
    implementation: TService,
    scope?: EffectScope,
  ): Dispose;
  get<TService extends object>(serviceId: PluginServiceId): TService;
  whenAvailable<TService extends object>(
    serviceId: PluginServiceId,
    callback: (service: TService, depScope: EffectScope) => void | Promise<void>,
    scope?: EffectScope,
  ): Dispose;
}

export interface PluginStorage {
  get<T = unknown>(key: string): T | undefined;
  set<T = unknown>(key: string, value: T): void;
  delete(key: string): void;
  entries(): Record<string, unknown>;
}

export interface PluginPaths {
  readonly dataDir: string;
  readonly cacheDir: string;
}

export interface PluginSecretCapability {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  keys(): string[];
}

export interface PluginNetworkCapability {
  connectWebSocket(
    url: string,
    options?: PluginWebSocketOptions,
    scope?: EffectScope,
  ): Promise<PluginWebSocketConnection>;
}

export interface PluginTaskContext {
  taskId: string;
  workspaceRoot: string;
  approvalMode: "ask" | "local_auto" | "yolo";
  commandTimeoutMs: number;
  scheduleExecutionPolicy?: "check_only" | "authorized_action";
  readonly traceContext?: PluginTraceContext;
  readonly getToolTraceContext?: (toolCallId: string) => PluginTraceContext | undefined;
  readonly onShellOutput?: (event: {
    readonly callId: string;
    readonly command: string;
    readonly stream: "stdout" | "stderr" | "status";
    readonly chunk: string;
  }) => void;
}

export type PluginTaskToolExposure = "direct" | "deferred" | "codemode" | "model-only" | "hidden";

export interface PluginTaskToolNamespace {
  readonly name: string;
  readonly description?: string;
  readonly instructions?: string;
}

export type PluginTaskTool = AgentTool<any> & {
  readonly exposure?: PluginTaskToolExposure;
  readonly defaultActive?: boolean;
  readonly namespace?: PluginTaskToolNamespace;
};

export interface ResumableStageSessionInput {
  readonly title: string;
  readonly subtitle?: string;
  readonly badgeText?: string;
  readonly onResume: () => Promise<void> | void;
}

export interface PluginStageCapability {
  usePresentation(presentation: PluginStagePresentation, scope?: EffectScope): Dispose;
  currentPresentation(): PluginStagePresentation | null;
  onHostExit(listener: () => void, scope?: EffectScope): Dispose;
  setResumableSession(session: ResumableStageSessionInput | null): void;
}

export type ScopedExpressionId = `plugin:${string}:${string}`;

export type FacePriorityLayer = "foreground_stage" | "background_ambient";

export interface FaceLease {
  setExpression(expression: FaceExpression | ScopedExpressionId | null): void;
  setGaze(gaze: { x: number; y: number } | null): void;
  triggerBlink(): void;
  release(): void;
}

export interface PluginFaceCapability {
  registerExpression(
    localId: string,
    recipe: Record<string, unknown>,
    options?: {
      closedRest?: boolean;
      allowsBlink?: boolean;
      allowsAudioResonance?: boolean;
      scope?: EffectScope;
    },
  ): ScopedExpressionId;
  acquireLease(layer: FacePriorityLayer, scope?: EffectScope): FaceLease;
}

export interface BodyServoLease {
  setDriveVector(speed: number, turn: number): Promise<void>;
  stopNow?(): Promise<void>;
  setHeadDegrees(degrees: number): Promise<void>;
  setLight(on: boolean, brightness?: number): Promise<void>;
  onPreempted(
    listener: (reason: "user_stop" | "user_panel" | "voice_command" | "undocked" | "higher_plugin") => void,
  ): Dispose;
  release(): Promise<void>;
}

export interface PluginBodyAttentionCapability {
  isAvailable(): boolean;
  performCue(kind: BodyAttentionCueKind): Promise<{
    readonly performed: boolean;
    readonly reason?: string;
  }>;
}

export interface PluginBodyCapability {
  status(): BodyStatusSnapshot;
  subscribeStatus(listener: (status: BodyStatusSnapshot) => void, scope?: EffectScope): Dispose;
  pulse(input: BodyControlInput): Promise<BodyActionReceipt>;
  acquireServo(
    priority: "foreground_stage" | "background_companion",
    scope?: EffectScope,
  ): Promise<BodyServoLease>;
  latestCliffState?(): BodyCliffState | null;
  recentSensorPackets?(): readonly BodySensorPacket[];
  subscribeSensorPackets?(
    listener: (packet: BodySensorPacket) => void,
    scope?: EffectScope,
  ): Dispose;
}

export interface DeviceCameraFrame {
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly facing: "front" | "back";
  readonly capturedAtMs: number;
  readonly capturedMonotonicMs?: number;
  readonly facesMonotonicMs?: number;
  readonly hfovDeg?: number;
  readonly faces: readonly DetectedCameraFace[];
}

export interface DeviceCameraFacesFrame {
  readonly width: number;
  readonly height: number;
  readonly facing: "front" | "back";
  readonly capturedAtMs: number;
  readonly capturedMonotonicMs?: number;
  readonly facesMonotonicMs?: number;
  readonly hfovDeg?: number;
  readonly faces: readonly DetectedCameraFace[];
}

export interface CroppedPortraitOptions {
  readonly facing: "front" | "back";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly portraitId?: string;
  readonly maxDimension?: number;
  readonly jpegQuality?: number;
}

export interface CroppedPortraitResult {
  readonly uri: string;
  readonly portraitId: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly capturedMonotonicMs?: number;
}

export interface PluginLanRoomCapability {
  openRoom(options: {
    scope?: EffectScope;
    preferredPort?: number;
    onRequest: (req: LanHttpRequest) => Promise<LanHttpResponse> | LanHttpResponse;
  }): Promise<LanRoomSession>;
  openLoopbackRoom?(onRequest: (req: LanHttpRequest) => LanHttpResponse): Promise<LanRoomSession>;
}

export interface PluginVisionCapability {
  permissionStatus(): "granted" | "denied" | "undetermined" | "unavailable";
  requestPermission(): Promise<"granted" | "denied" | "unavailable">;
  captureFrame(options: { facing: "front" | "back"; maxDimension?: 320 | 640 | 1280 }): Promise<DeviceCameraFrame>;
  captureFaces?(options: { facing: "front" | "back"; maxDimension?: 320 | 640 | 1280 }): Promise<DeviceCameraFacesFrame>;
  subscribeFrames(
    options: { facing: "front" | "back"; maxDimension?: 320 | 640 | 1280; maxFps?: number; includeJpeg?: true; scope?: EffectScope },
    onFrame: (frame: DeviceCameraFrame) => Promise<void> | void,
  ): Promise<{ readonly previewSessionId: string; close(): void }>;
  subscribeFrames(
    options: { facing: "front" | "back"; maxDimension?: 320 | 640 | 1280; maxFps?: number; includeJpeg: false; scope?: EffectScope },
    onFrame: (frame: DeviceCameraFacesFrame) => Promise<void> | void,
  ): Promise<{ readonly previewSessionId: string; close(): void }>;
  captureCroppedPortrait?(options: CroppedPortraitOptions): Promise<CroppedPortraitResult>;
  deletePortrait?(portraitIdOrUri: string): boolean;
  cameraHfovDeg?(facing: "front" | "back"): number | null;
}

export interface PluginEmbodiedWebRtcCapability {
  isAvailable(): boolean;
  status(): import("@super-looi/orca-bridge-protocol").MobileWebRtcState;
  acceptOffer(
    params: import("@super-looi/orca-bridge-protocol").MobileWebRtcOfferParams,
  ): Promise<import("@super-looi/orca-bridge-protocol").MobileWebRtcAnswerResult>;
  addIceCandidate(
    params: import("@super-looi/orca-bridge-protocol").MobileWebRtcIceParams,
  ): Promise<{ readonly accepted: boolean }>;
  reconfigure(
    params: import("@super-looi/orca-bridge-protocol").MobileWebRtcReconfigureParams,
  ): Promise<import("@super-looi/orca-bridge-protocol").MobileWebRtcState>;
  close(params?: {
    readonly sessionId?: string;
    readonly reason?: string;
  }): Promise<import("@super-looi/orca-bridge-protocol").MobileWebRtcState>;
  sendTelemetry(sessionId: string, payloadJson: string): boolean;
  nextEvent(
    sessionId: string,
    timeoutMs?: number,
  ): Promise<import("../embodied-webrtc.js").NativeEmbodiedWebRtcEvent | null>;
}

export type DeviceMotionSample = NativeDeviceMotionSample;

export interface PluginMotionCapability {
  availability(): "available" | "unavailable";
  latestSample(): DeviceMotionSample | null;
  resetHeading(headingDeg?: number): DeviceMotionSample | null;
  subscribeHeading(
    options: { rateHz?: number; scope?: EffectScope },
    onSample: (sample: DeviceMotionSample) => Promise<void> | void,
  ): Promise<{ readonly sessionId: string; close(): void }>;
}

export type MediaPlayMode =
  | "repeat_all"
  | "repeat_one"
  | "shuffle"
  | "shuffle_repeat";

export interface MediaPlaylistTrack {
  readonly id: string;
  readonly title: string;
  readonly artist?: string;
  readonly durationText?: string;
}

export type MediaPlayerControlAction =
  | { readonly type: "toggle_play_pause" }
  | { readonly type: "next" }
  | { readonly type: "previous" }
  | { readonly type: "cycle_play_mode" }
  | { readonly type: "set_play_mode"; readonly mode: MediaPlayMode }
  | { readonly type: "play_track_id"; readonly trackId: string }
  | { readonly type: "stop" };

export interface MediaPlaybackPresence {
  readonly status: "playing" | "paused" | "buffering";
  readonly title: string;
  readonly artist?: string;
  readonly ducked?: boolean;
  readonly sourceLabel?: string;
  readonly playMode?: MediaPlayMode;
  readonly currentTrackId?: string;
  readonly playlist?: readonly MediaPlaylistTrack[];
}

export type MediaAudioFocus = "full" | "ducked";

export interface MediaWebPlayerEvent {
  readonly kind: "message" | "login_opened" | "login_closed" | "error";
  readonly payload?: Record<string, unknown>;
  readonly message?: string;
  readonly code?: string;
}

export interface PluginMediaWebPlayerCapability {
  supported(): boolean;
  loadHtml(html: string, baseUrl: string): Promise<void>;
  evalJs(script: string): Promise<void>;
  stop(): Promise<void>;
  openLogin(url: string, title?: string): Promise<void>;
  closeLogin(): Promise<void>;
  onEvent(listener: (event: MediaWebPlayerEvent) => void, scope?: EffectScope): Dispose;
  audioFocus(): MediaAudioFocus;
  onAudioFocusChange(listener: (focus: MediaAudioFocus) => void, scope?: EffectScope): Dispose;
  setPlaybackPresence(presence: MediaPlaybackPresence | null): void;
  onControlAction?(
    listener: (action: MediaPlayerControlAction) => void,
    scope?: EffectScope,
  ): Dispose;
  requestVoiceStandby(): void;
}

export interface PluginSystemCalendarCapability {
  permissionStatus(): SystemCalendarPermissionStatus;
  requestPermission(): Promise<SystemCalendarPermissionStatus>;
  openSettings?(): Promise<boolean>;
  listCalendars(): Promise<readonly SystemCalendarInfo[]>;
  listEvents(query: SystemCalendarEventsQuery): Promise<readonly SystemCalendarEvent[]>;
  createEvent(input: SystemCalendarEventInput): Promise<SystemCalendarEvent>;
  updateEvent(eventId: string, patch: SystemCalendarEventPatch): Promise<SystemCalendarEvent>;
  deleteEvent(eventId: string, calendarId?: string): Promise<void>;
  onStoreChanged?(listener: () => void, scope?: EffectScope): Dispose;
}

export interface PluginSpeakOptions {
  readonly spokenText: string;
  readonly contextNote?: string;
  readonly delivery?: "when_idle" | "interrupt";
  readonly capturePolicy?: "duplex" | "muted_broadcast";
  readonly verbatim?: boolean;
  readonly respectQuietHours?: boolean;
  readonly holdAliveMs?: number;
  readonly closeToStandbyOnComplete?: boolean;
  readonly signal?: AbortSignal;
}

export interface PluginProactiveProposal {
  /** The plugin owns the visual surface, including a user's voice-only preference. */
  readonly voiceOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly id: string;
  readonly category:
    | "reminder"
    | "task_result"
    | "incoming_message"
    | "alert"
    | "approval_needed"
    | "status_update";
  readonly contract:
    | "user_explicit"
    | "user_delegated"
    | "rule_watch"
    | "external_push"
    | "agent_inferred";
  readonly title: string;
  readonly rawSummary: string;
  readonly spokenCandidate?: string;
  readonly contextReceipt?: string;
  readonly dedupeKey?: string;
  readonly threadKey?: string;
  readonly urgencyHint?: "critical" | "high" | "normal" | "low" | "silent";
  readonly expiresAtMs?: number;
  readonly followUpExpected?: boolean;
  readonly followUpWindowMs?: number;
  readonly expressionHint?: string;
  readonly customJudgePrompt?: string;
  readonly verbatim?: boolean;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly traceContext?: PluginTraceContext;
}

export interface PluginProactiveOutcome {
  readonly action: "speak_now" | "speak_coalesced" | "visual_only" | "os_notification" | "silent_record";
  readonly spoken: boolean;
  readonly channel: string;
  readonly spokenText?: string;
  readonly followUpExpected: boolean;
  readonly reason: string;
  readonly suppressedReason?: string;
  readonly error?: { readonly stage: string; readonly code?: string | number; readonly reason: string };
}

export type PluginContextSlice = Dispose & {
  updateSummary(summary: string): void;
};

export type FastPathDomainPackHandle = Dispose & {
  invalidateEntities(): void;
  updateEntities(entities: readonly FastPathEntitySpec[]): void;
};

export type { DecisionAnswer, DecisionQuestion, DecisionRequest, DecisionResult } from "../decision.js";
import type { DecisionRequest, DecisionResult } from "../decision.js";

export interface PluginAiCapability {
  decide(request: DecisionRequest): Promise<DecisionResult>;
  useContextSlice(
    slice: { readonly summary: string; readonly priority?: number },
    scope?: EffectScope,
  ): PluginContextSlice;
  usePersonaOverlay(
    overlay: { readonly mode: "append_rules" | "stage_persona"; readonly instructions: string },
    scope?: EffectScope,
  ): Dispose;
  useTurnAssembler(
    middleware: (
      draft: AiTurnDraft,
      signal: AbortSignal,
      next: (draft: AiTurnDraft) => Promise<AiTurnDraft>,
    ) => Promise<AiTurnDraft>,
    scope?: EffectScope,
  ): Dispose;
  interceptUserTurn(
    guard: (input: { channel: "voice" | "task"; text: string }) => Promise<UserTurnBailResult> | UserTurnBailResult,
    scope?: EffectScope,
  ): Dispose;
  interceptToolCall(
    guard: (call: {
      channel: "voice" | "task";
      sessionId?: string;
      toolName: string;
      approvalMode: string;
      arguments: Record<string, unknown>;
      scheduleExecutionPolicy?: "check_only" | "authorized_action";
    }) => Promise<ToolCallBailResult> | ToolCallBailResult,
    scope?: EffectScope,
  ): Dispose;
  useContribution(
    contribution: {
      /**
       * Optional explicit opt-in for voice-channel tools. Not recommended by default:
       * reserve for low-latency local/stage reflexes only; external queries, writes,
       * and multi-step work belong in `taskTools` (deferred via `tool_search`) behind `delegate_task`.
       */
      voiceTools?: readonly PluginVoiceTool[];
      taskTools?: (context: PluginTaskContext) => readonly PluginTaskTool[];
      skillPaths?: readonly string[];
    },
    scope?: EffectScope,
  ): Dispose;
  useFastPathDomainPack?(pack: FastPathDomainPack, scope?: EffectScope): FastPathDomainPackHandle;
  speak(options: PluginSpeakOptions): Promise<{ readonly completed: boolean; readonly interruptedReason?: string }>;
  proposeAnnouncement?(proposal: PluginProactiveProposal): Promise<PluginProactiveOutcome>;
  prepareBroadcast?(options?: { readonly holdAliveMs?: number }): Promise<boolean | void>;
  releaseBroadcast?(): void;
  listenUntil(deadlineMs: number, signal: AbortSignal, onTranscript?: (text: string) => boolean): Promise<void>;
  isQuietHoursNow(): boolean;
  complete(request: PluginLlmCompleteRequest): Promise<{ readonly text: string }>;
  runBackgroundTask(
    prompt: string,
    options?: PluginBackgroundTaskOptions,
  ): Promise<PluginBackgroundTaskResult>;
}

export interface PluginContext<TState = Record<string, unknown>> {
  readonly manifest: PluginManifest;
  readonly scope: EffectScope;
  forkScope(label?: string): EffectScope;
  readonly services: PluginServiceRegistry;
  readonly storage: PluginStorage;
  readonly paths: PluginPaths;

  enabled(): boolean;
  lifecycle(): PluginLifecycleState;
  ensureStarted(): Promise<void>;
  onAppForegroundChange(listener: (active: boolean) => void, scope?: EffectScope): Dispose;
  getState(): TState;
  setState(updater: TState | ((prev: TState) => TState)): void;

  getAuth(): PluginAuthSnapshot | undefined;
  setAuth(auth: PluginAuthSnapshot | undefined): void;
  getLastError(): PluginFailure | undefined;
  setLastExecution(receipt: CliReceipt | undefined): void;
  setLastError(failure: PluginFailure | undefined): void;
  markFailed(failure: PluginFailure): void;
  publish(event: Exclude<PluginEvent, { type: "state_changed" | "stage_changed" }>): void;

  readonly face?: PluginFaceCapability;
  readonly body?: PluginBodyCapability;
  readonly bodyAttention?: PluginBodyAttentionCapability;
  readonly vision?: PluginVisionCapability;
  readonly webrtc?: PluginEmbodiedWebRtcCapability;
  readonly motion?: PluginMotionCapability;
  readonly mediaWebPlayer?: PluginMediaWebPlayerCapability;
  readonly calendar?: PluginSystemCalendarCapability;
  readonly lan?: PluginLanRoomCapability;
  readonly secrets?: PluginSecretCapability;
  readonly network?: PluginNetworkCapability;
  readonly ai?: PluginAiCapability;
  readonly modelProviders?: import("./model-provider-contracts.js").PluginModelProviderCapability;
  readonly stage?: PluginStageCapability;
  readonly management?: import("./management-contracts.js").PluginManagementCapability;
  readonly telemetry: PluginTelemetryCapability;
}

export interface PluginRuntime<TCommand = unknown, TResult = unknown> {
  start(): Promise<void>;
  readonly guestCommand?: {
    readonly executable: string;
    onResult(operation: string, error?: Record<string, unknown>): void;
  };
  stop?(reason: "disabled" | "dependency_lost" | "app_shutdown"): Promise<void>;
  configure?(values: Record<string, string>): Promise<void>;
  handleCommand?(command: TCommand): Promise<TResult>;
  readonly auth?: {
    begin(): Promise<{ sessionId: string }>;
    cancel(): Promise<void>;
    logout(): Promise<void>;
    refresh(): Promise<void>;
  };
}

export interface PluginDefinition<TState = any, TCommand = any> {
  readonly manifest: PluginManifest;
  initialState(storage: PluginStorage): TState;
  uninstall?(): Promise<void> | void;
  migrate?(fromVersion: string, toVersion: string, storage: PluginStorage): Promise<void> | void;
  create(context: PluginContext<TState>): PluginRuntime<TCommand>;
}

/**
 * Runs exclusively inside Runtime VM #2.
 * Owns the singleton `MobileRuntime`, `VoiceRuntime`, `VoiceTaskCoordinator`,
 * `VoiceMemoryObserver`, and `VideoAccount`, wiring all backend domains directly
 * in-thread and streaming coalesced delta events to UI VM #1.
 */

import { randomUUID } from "node:crypto";
import type { HomeSemanticIndex } from "@super-looi/home-devices";
import { RobotFaceController, getFaceExpressionBehavior } from "@super-looi/runtime/face";
import { isWithinQuietHours } from "@super-looi/runtime/schedule";
import type { UserActionRef } from "@super-looi/contracts";
import { MobileRuntime } from "../application.js";
import fs from "node:fs";
import { LocalTtsRuntime } from "../local-tts.js";
import { PresentationController } from "../intelligent-ui/controller.js";
import { createDefaultStreamRunner } from "../intelligent-ui/generator.js";
import type { FastPathDomainPack, FastPathEntitySpec } from "../plugins/contracts.js";
import { VideoAccount, type XiaomiVideoAuthState, type XiaomiVideoLoginState } from "../video-account.js";
import { IntentRouter } from "../voice/intent-router.js";
import { VoiceRuntime } from "../voice/runtime.js";
import {
  DEFAULT_VOICE_MAX_CONCURRENT_TASKS,
  DEFAULT_VOICE_MAX_QUEUED_TASKS,
  VoiceTaskCoordinator,
  forwardVoiceTaskStep,
} from "../voice/task-coordinator.js";
import { VoiceMemoryObserver } from "../voice/memory-observer.js";
import type { VoiceState } from "../voice/types.js";
import type { InstalledPluginUiEntry, PluginFaceRecipe, RuntimeDeltaEvent, RuntimeHydrationPayload } from "../rpc/protocol.js";
import {
  createWorkerAppUpdateHost,
  createWorkerBleHost,
  createWorkerCalendarHost,
  createWorkerDevelopmentPackages,
  createWorkerDeviceCameraHost,
  createWorkerDeviceMotionHost,
  createWorkerEmbodiedWebRtcHost,
  createWorkerMediaWebPlayerHost,
  createWorkerLanRoomHost,
  phoneDriver,
  createWorkerScheduleHost,
  createWorkerVault,
  createWorkerVoiceAudio,
  createWorkerLocalTtsHost,
  createWorkerXiaomiCameraHost,
  requestUiModal,
} from "./native-adapters.js";
import { connectWorkerWebSocket } from "./web-globals.js";

declare const __looi_emit_event: (
  payloadJson: string,
  urgent?: boolean,
  coalesceKey?: string,
) => void;
declare const __looi_platform_os: string;

export function emitEvent(
  event: RuntimeDeltaEvent,
  options?: { urgent?: boolean; coalesceKey?: string },
): void {
  if (typeof __looi_emit_event !== "function") return;
  __looi_emit_event(
    JSON.stringify(event),
    options?.urgent ?? false,
    options?.coalesceKey ?? "",
  );
}

export interface WorkerUiContextState {
  lifecycle: string;
  activeSpace: string;
  locale: "zh-CN" | "en-US";
  selectedTaskId?: string;
  taskPageOffset: number;
  taskSearchQuery: string;
  taskStatusFilter: string;
  selectedWorkItemId?: string;
  homeLoggingIn: boolean;
  oauthRunning: boolean;
}

export class WorkerRuntimeServer {
  readonly vault = createWorkerVault();
  readonly audio = createWorkerVoiceAudio();
  readonly ble = createWorkerBleHost();
  readonly scheduleHost = createWorkerScheduleHost();
  readonly calendarHost = createWorkerCalendarHost();
  readonly deviceCameraHost = createWorkerDeviceCameraHost();
  readonly embodiedWebRtcHost = createWorkerEmbodiedWebRtcHost();
  readonly deviceMotionHost = createWorkerDeviceMotionHost();
  readonly lanRoomHost = createWorkerLanRoomHost();
  readonly xiaomiCameraHost = createWorkerXiaomiCameraHost();
  readonly updateHost = createWorkerAppUpdateHost();
  readonly localTtsHost = createWorkerLocalTtsHost();

  readonly runtime: MobileRuntime;
  readonly localTts: LocalTtsRuntime;
  readonly intentRouter: IntentRouter;
  readonly voice: VoiceRuntime;
  readonly voiceTaskCoordinator: VoiceTaskCoordinator;
  readonly voiceMemoryObserver: VoiceMemoryObserver;
  readonly videoAccount: VideoAccount;
  readonly pluginFaceDriver: RobotFaceController;
  private readonly pluginFaceRecipes = new Map<string, PluginFaceRecipe>();
  readonly intelligentUi: PresentationController;

  readonly uiContext: WorkerUiContextState = {
    lifecycle: "active",
    activeSpace: "face",
    locale: "zh-CN",
    taskPageOffset: 0,
    taskSearchQuery: "",
    taskStatusFilter: "all",
    homeLoggingIn: false,
    oauthRunning: false,
  };

  videoLogin: XiaomiVideoLoginState = {
    step: "credentials",
    attempt: 0,
    account: "",
    region: "cn",
    error: null,
    busy: false,
    canResume: false,
    captchaImage: "",
    destination: "",
    smsCountdown: 0,
  };
  videoAuth: XiaomiVideoAuthState = { authorized: false, account: "", cameraCount: 0 };
  voiceState: VoiceState;
  private lastDocked?: boolean;
  private bodyWatchTimer?: ReturnType<typeof setInterval>;
  private calendarWatchTimer?: ReturnType<typeof setInterval>;
  private devCatalogTimer?: ReturnType<typeof setInterval>;
  private iuiVoiceHoldTimer?: ReturnType<typeof setInterval>;
  private readonly unsubs: Array<() => void> = [];
  private closed = false;

  constructor(private readonly bootOptions: { approvalMode?: "ask" | "local_auto" | "yolo" } = {}) {
    const platformOs = typeof __looi_platform_os === "string" ? __looi_platform_os : "macos";

    this.runtime = new MobileRuntime(this.vault, () => {}, {
      phoneDriver,
      platform: platformOs,
      connect: connectWorkerWebSocket,
      developmentPackages: createWorkerDevelopmentPackages(),
      onPluginUiLifecycle: (event) => {
        if (event.kind === "mounted") {
          emitEvent(
            { type: "plugins.ui_mounted", pluginId: event.pluginId, digest: event.digest },
            { urgent: true },
          );
        } else {
          emitEvent(
            { type: "plugins.ui_unmounted", pluginId: event.pluginId },
            { urgent: true },
          );
        }
      },
    });

    if (bootOptions.approvalMode) {
      this.runtime.agent.setDefaultApprovalMode(bootOptions.approvalMode);
    }

    // Plugin face bridge: forwards plugin dynamic recipes & active face expression state to UI VM #1.
    this.pluginFaceDriver = new RobotFaceController({
      onPluginLayersChange: () => {
        emitEvent(
          { type: "face.plugin_lease", lease: this.pluginFaceDriver.getPluginLayerSummary() },
          { urgent: false, coalesceKey: "face.plugin_lease" },
        );
      },
    });
    this.pluginFaceDriver.attachRecipeSyncBridge((id, recipe) => {
      const pluginId = id.split(":")[1]!;
      if (recipe) {
        const entry = { id, recipe, behavior: getFaceExpressionBehavior(id) };
        this.pluginFaceRecipes.set(id, entry);
        emitEvent(
          { type: "face.recipe_register", pluginId, recipe: entry },
          { urgent: true },
        );
      } else {
        this.pluginFaceRecipes.delete(id);
        emitEvent(
          { type: "face.recipe_clear", pluginId, expressionId: id },
          { urgent: true },
        );
      }
    });
    this.runtime.plugins.attachFaceController(this.pluginFaceDriver);

    // Attach all direct Rust hardware services inside VM #2 (zero UI round-trip).
    this.runtime.plugins.attachNativeDeviceCamera(this.deviceCameraHost as any);
    this.runtime.plugins.attachNativeEmbodiedWebRtc(this.embodiedWebRtcHost as any);
    this.runtime.plugins.attachNativeDeviceMotion(this.deviceMotionHost as any);
    this.runtime.plugins.attachNativeLanRoom(this.lanRoomHost as any);
    this.runtime.plugins.attachNativeMediaWebPlayerHost(createWorkerMediaWebPlayerHost());
    this.runtime.plugins.attachNativeSystemCalendarHost(this.calendarHost as any);
    this.runtime.updates.attachNativeInstaller(this.updateHost as any);
    this.runtime.home.attachCamera(this.xiaomiCameraHost as any);
    this.runtime.body.attachNativeBle(this.ble as any);
    this.runtime.schedule.attachNative(this.scheduleHost as any);
    const localTtsPrefsPath = "/home/agent/local-tts-prefs.json";
    let lastLocalTtsReady = false;
    let lastLocalTtsVoiceSig = "";
    this.localTts = new LocalTtsRuntime({
      host: this.localTtsHost,
      audio: this.audio,
      secretStore: this.vault,
      storage: {
        get: () => {
          try {
            return fs.existsSync(localTtsPrefsPath)
              ? fs.readFileSync(localTtsPrefsPath, "utf8")
              : null;
          } catch {
            return null;
          }
        },
        set: (_key, value) => {
          try {
            fs.mkdirSync("/home/agent", { recursive: true });
            fs.writeFileSync(localTtsPrefsPath, value, "utf8");
          } catch {}
        },
      },
      onState: (snapshot) => {
        emitEvent(
          { type: "localTts.changed", snapshot },
          { urgent: false, coalesceKey: "localTts.changed" },
        );
        const nowReady = snapshot.ready;
        const nowVoiceSig = this.localTts?.asCascadedTtsPort().voiceSignature() ?? "";
        const readyChanged = nowReady !== lastLocalTtsReady;
        const voiceChanged = nowVoiceSig !== lastLocalTtsVoiceSig;
        if (readyChanged || voiceChanged) {
          lastLocalTtsReady = nowReady;
          lastLocalTtsVoiceSig = nowVoiceSig;
          if (this.voice) {
            if (readyChanged) {
              const refreshed = this.voice.refreshCredentials(false);
              emitEvent(
                { type: "voice.state", state: this.voice.snapshot(), config: refreshed },
                { urgent: true, coalesceKey: "voice.state" },
              );
            }
            this.voice.refreshWakeAck();
          }
        }
      },
      beforeStartAudio: () => {
        if (!this.voice) return;
        this.voice.stopIdleCue();
        const phase = this.voice.snapshot().phase ?? "idle";
        if (["connecting", "listening", "speaking"].includes(phase)) {
          this.voice.endSession();
        } else {
          this.voice.stopStandby();
        }
      },
    });

    this.videoAccount = new VideoAccount({
      native: () => this.xiaomiCameraHost as any,
      onChange: () => {
        this.videoLogin = { ...this.videoAccount.login };
        this.videoAuth = { ...this.videoAccount.auth };
        emitEvent(
          { type: "video.changed", login: this.videoLogin, auth: this.videoAuth },
          { urgent: true },
        );
      },
      onAuthorized: () => {
        void this.pushHomeSnapshot(true);
      },
    });

    this.voiceMemoryObserver = new VoiceMemoryObserver({
      stateDirectory: this.runtime.memoryStateDirectory,
      completeSmallLlm: (req) => this.runtime.completeSidecarSmallLlm(req),
    });

    this.voiceTaskCoordinator = new VoiceTaskCoordinator({
      maxConcurrentTasks: DEFAULT_VOICE_MAX_CONCURRENT_TASKS,
      maxQueuedTasks: DEFAULT_VOICE_MAX_QUEUED_TASKS,
      sendRunningTaskMessage: (taskId, message, behavior) =>
        this.runtime.agent.sendMessage(taskId, message, behavior, this.makeAction()),
      runTask: async (prompt, hooks, traceContext) => {
        const result = await this.runtime.agent.run(
          prompt,
          this.makeAction(),
          (event) => {
            forwardVoiceTaskStep(hooks, event);
            const tid = event.taskId ?? "";
            emitEvent(
              { type: "tasks.step", taskId: tid, event },
              { urgent: Boolean(event.interaction) },
            );
            if (event.interaction) {
              emitEvent(
                {
                  type: "tasks.interaction",
                  source: "foreground",
                  taskId: tid,
                  interaction: event.interaction,
                },
                { urgent: true },
              );
            }
          },
          {
            mode: "voice",
            approvalMode: this.runtime.agent.defaultApprovalMode(),
            defaultLanguage: this.uiContext.locale,
            traceContext,
          },
        );
        this.pushBodySnapshot();
        return result;
      },
      cancelRunningTask: async (taskId, reason) => {
        if (!taskId) {
          void this.runtime.body.stopNonPluginMotion().catch(() => {});
        }
        const stopped = await this.runtime.cancelForeground(taskId, reason);
        return Boolean(stopped.confirmed || stopped.runtimeExited);
      },
      onNotice: (notice) => {
        const details = notice.taskId ? this.runtime.agent.history.details(notice.taskId) : undefined;
        const traceContext = details?.trace
          ? {
              traceId: details.trace.traceId,
              parentSpanId: details.trace.spanId,
              traceName: "voice.notice",
              sessionId: details.sessionId,
            }
          : notice.traceContext;
        const noticeSpan = this.runtime.tracer.start("voice.notice", "span", traceContext, {
          "voice.notice_id": notice.id,
          ...(notice.taskId ? { "agent.runtime_task_id": notice.taskId } : {}),
          "langfuse.observation.output": notice,
        });
        const noticeTraceContext = noticeSpan.context.traceId ? noticeSpan.context : traceContext;
        noticeSpan.end();
        const isFailure = notice.id.includes("failed") || notice.id.includes("error");
        void this.runtime.proactive.submit({
          id: notice.id || `voice_task_${notice.taskId ?? Date.now()}`,
          source: "voice_task",
          category: isFailure ? "alert" : "task_result",
          contract: "user_delegated",
          dedupeKey: `voice_task:${notice.taskId ?? ""}:${notice.id}`,
          title: notice.contextNote ? notice.contextNote.slice(0, 60) : "Voice task",
          rawSummary: notice.contextNote ?? notice.spokenText,
          spokenCandidate: notice.spokenText,
          contextReceipt: notice.contextNote ?? `[VoiceTask ${notice.taskId ?? ""}] ${notice.spokenText}`,
          urgencyHint: isFailure ? "high" : "normal",
          expressionHint: isFailure ? "task_warning" : "task_verified",
          ...(notice.taskId ? { taskId: notice.taskId } : {}),
          ...(notice.verbatim !== undefined ? { verbatim: notice.verbatim } : {}),
          ...(notice.respectQuietHours !== undefined
            ? { respectQuietHours: notice.respectQuietHours }
            : {}),
          ...(noticeTraceContext ? { traceContext: noticeTraceContext } : {}),
        });
      },
      onContextNote: (note) => this.voice.setContextNote(note),
      onTasksChanged: () => this.voice.refreshAmbientContext(true),
    });

    this.intentRouter = new IntentRouter({
      homeSemanticIndex: this.runtime.home.raw.getSemanticIndex(),
    });
    this.unsubs.push(this.intentRouter.registerCorePack(this.createCoreHomeFastPathPack()));
    this.intentRouter.syncPluginPacks(this.runtime.plugins.fastPathDomainPacks());

    const rawHome = this.runtime.home.raw;
    const origDashboard = rawHome.dashboard.bind(rawHome);
    rawHome.dashboard = async (lang) => {
      const result = await origDashboard(lang);
      this.syncFastPathIndex();
      return result;
    };
    const origConnect = rawHome.connect.bind(rawHome);
    rawHome.connect = async () => {
      const result = await origConnect();
      this.syncFastPathIndex();
      return result;
    };
    const origSetSourceEnabled = rawHome.setSourceEnabled.bind(rawHome);
    rawHome.setSourceEnabled = async (source, enabled) => {
      const result = await origSetSourceEnabled(source, enabled);
      this.syncFastPathIndex();
      return result;
    };

    const mediaPlaying = () => {
      const status = this.runtime.plugins.mediaPlaybackPresence()?.status;
      return status === "playing" || status === "buffering";
    };
    this.voice = new VoiceRuntime({
      vault: this.vault,
      audio: this.audio,
      connect: connectWorkerWebSocket as any,
      tracer: this.runtime.tracer,
      intentRouter: this.intentRouter,
      emergencyStopBody: () => this.runtime.emergencyStop("user_stop"),
      canAutoStandby: () => !mediaPlaying() &&
        this.uiContext.lifecycle === "active" &&
        (this.uiContext.activeSpace === "face" || this.uiContext.activeSpace === "voice") &&
        !this.uiContext.homeLoggingIn && !this.uiContext.oauthRunning,
      resolveIdleSleepMs: () => mediaPlaying() ? 15_000 : undefined,
      llmModelManager: () => this.runtime.agent.models,
      cascadedModelsDir: "/home/voice-models",
      wakeAckCacheDir: "/home/voice-wake-ack",
      conversationId: () => this.runtime.agent.voiceConversationId(),
      defaultLanguage: () => this.uiContext.locale,
      ambientContext: () =>
        this.runtime.voiceAmbientContext(this.voiceTaskCoordinator.recentTasks()),
      redactSecrets: (text: string) => this.runtime.redactSecrets(text),
      taskBridge: this.voiceTaskCoordinator,
      home: () => this.runtime.home.voiceHome(),
      schedule: () => this.runtime.schedule.voiceSchedule(),
      localTts: this.localTts.asCascadedTtsPort(),
      isQuietHoursNow: () => this.runtime.schedule.isQuietHoursNow(),
      controlBody: async (actionName: string, durationMs?: number, extra?: any) => {
        const receipt = await this.runtime.body.control(
          {
            action: actionName as any,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(extra?.headDegrees !== undefined ? { headDegrees: extra.headDegrees } : {}),
            ...(extra?.brightness !== undefined ? { brightness: extra.brightness } : {}),
            ...(extra?.speed !== undefined ? { speed: extra.speed } : {}),
            ...(extra?.turn !== undefined ? { turn: extra.turn } : {}),
          },
          "voice_realtime",
        );
        this.pushBodySnapshot();
        return receipt as any;
      },
      stopVoiceMotion: async () => {
        await this.runtime.body.stopNonPluginMotion();
        this.pushBodySnapshot();
      },
      setExpression: (request: any) => {
        emitEvent({ type: "voice.expression", request }, { urgent: true });
        return { applied: true };
      },
      expressionResolver: {
        resolveWithDecision: (req: any) => this.runtime.decideVoiceExpressionWithJev(req),
        resolveWithSmallLlm: (req: any) => this.runtime.completeSidecarSmallLlm(req),
      },
      onUserSpeechStarted: ({ interruptedSpeaking }: { interruptedSpeaking: boolean }) => {
        emitEvent(
          { type: "voice.user_speech_started", interruptedSpeaking },
          { urgent: true },
        );
      },
      onWakeDetected: (event: any) => {
        this.runtime.wakeOrientation.onWakeDetected(event);
      },
      onConversationUpdated: (conversationId: string, messages: any) => {
        this.voiceMemoryObserver.observe(conversationId, messages);
        emitEvent(
          {
            type: "voice.conversation",
            conversationId,
            messages: Array.isArray(messages)
              ? messages.map((message) => ({
                  role: message.role,
                  content: message.content,
                }))
              : [],
          },
          { urgent: false, coalesceKey: "voice.conversation" },
        );
      },
      onConversationActivity: () => {
        this.runtime.agent.touchVoiceConversation();
      },
      onSessionEnd: () => {
        emitEvent({ type: "voice.session_ended" }, { urgent: true });
        void this.voiceMemoryObserver.flush().catch(() => {});
        void this.runtime.wakeOrientation.preempt("voice_stop").catch(() => {});
        void this.runtime.body.stopNonPluginMotion().catch(() => {});
      },
      initialPluginContext: () => this.runtime.plugins.ambientVoiceContext(),
      pluginVoiceTools: () => this.runtime.plugins.voiceTools(),
      evaluateVoiceToolCall: (ctx: any) => this.runtime.plugins.evaluateVoiceToolCall(ctx),
      evaluateVoiceUserTurn: (text: string) => this.runtime.plugins.evaluateVoiceUserTurn(text),
      assembleVoiceTurn: (text: string) => this.runtime.plugins.assembleVoiceTurn(text),
      onState: (state: VoiceState) => {
        const active = ["connecting", "listening", "speaking"].includes(state.phase);
        this.runtime.plugins.setMediaAudioFocus(active ? "ducked" : "full");
        this.voiceState = state;
        emitEvent(
          {
            type: "voice.state",
            state,
            config: this.voice.configuration(),
          },
          { urgent: true, coalesceKey: "voice.state" },
        );
        if (state.phase !== "listening" && state.phase !== "speaking") {
          emitEvent(
            { type: "voice.audio_level", level: 0 },
            { urgent: false, coalesceKey: "voice.audio_level" },
          );
        }
      },
      onAudioLevel: (level: number) => {
        emitEvent(
          { type: "voice.audio_level", level },
          { urgent: false, coalesceKey: "voice.audio_level" },
        );
      },
    } as any);

    this.voiceState = this.voice.snapshot();

    this.intelligentUi = new PresentationController({
      getUiSessionId: () => this.runtime.uiSessionId,
      getActiveSpace: () => this.uiContext.activeSpace,
      getLifecycle: () => this.uiContext.lifecycle,
      getLocale: () => this.uiContext.locale,
      isPluginStageActive: () => Boolean(this.runtime.plugins.activeStagePresentation()?.presentation.active),
      isVoiceConnectionActive: (connectionId, conversationId) =>
        this.voice.isConnectionActive(connectionId, conversationId),
      canResolveModel: (override) => {
        try {
          return this.runtime.agent.models.resolveTierPlan("main", override).candidates.length > 0;
        } catch {
          return false;
        }
      },
      streamRunner: createDefaultStreamRunner(this.runtime.agent.models as any),
      emitAvailable: (event, options) => emitEvent(event, options),
      assertUserAction: (action) => this.runtime.assertIntelligentUiAction(action),
      redactSecrets: (text) => this.runtime.redactSecrets(text),
      onSessionActiveChanged: (active) => {
        if (this.iuiVoiceHoldTimer) {
          clearInterval(this.iuiVoiceHoldTimer);
          this.iuiVoiceHoldTimer = undefined;
        }
        if (active) {
          this.voice.holdIdleForActive(15_000);
          this.iuiVoiceHoldTimer = setInterval(() => {
            this.voice.holdIdleForActive(15_000);
          }, 10_000);
        }
      },
      onTextSubmit: async (req) => {
        if (this.runtime.agent.isTextForegroundBusy()) {
          return {
            status: "completed",
            error: {
              stage: "ui.submit",
              code: "E_BUSY",
              reason: "another foreground text task is currently running",
            },
          };
        }
        const expectedConversationId = req.origin.conversationId ?? req.origin.sessionId;
        if (this.runtime.agent.currentConversationId() !== expectedConversationId) {
          return {
            status: "completed",
            error: {
              stage: "ui.submit",
              code: "E_SESSION_CHANGED",
              reason: "active conversation changed since the panel was created",
            },
          };
        }
        try {
          const result = await this.runtime.agent.run(
            req.formattedPrompt,
            req.userAction,
            (event) => {
              this.emitTaskStepEvent(event, req.runId);
            },
            {
              mode: "text",
              disableIntelligentUi: true,
              approvalMode: this.runtime.agent.defaultApprovalMode(),
              defaultLanguage: this.uiContext.locale,
            },
          );
          this.pushTasksActivity(true);
          return {
            status: "completed",
            result: {
              taskId: result.taskId,
              answer: result.answer,
            },
          };
        } catch (err) {
          const sanitizeFailure = (value: unknown, depth = 0): { stage: string; code: string | number; reason: string; cause?: { stage: string; code: string | number; reason: string } } => {
            const rec = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
            const failureObj =
              rec?.failure && typeof rec.failure === "object"
                ? (rec.failure as Record<string, unknown>)
                : undefined;
            const stage =
              typeof failureObj?.stage === "string"
                ? failureObj.stage
                : typeof rec?.stage === "string"
                  ? rec.stage
                  : "ui.submit";
            const code =
              typeof failureObj?.code === "string" || typeof failureObj?.code === "number"
                ? failureObj.code
                : typeof rec?.code === "string" || typeof rec?.code === "number"
                  ? rec.code
                  : "E_SUBMIT_FAILED";
            const rawReason =
              typeof failureObj?.reason === "string"
                ? failureObj.reason
                : typeof rec?.reason === "string"
                  ? rec.reason
                  : value instanceof Error
                    ? value.message
                    : String(value);
            const rawCause = failureObj?.cause ?? rec?.cause;
            const cause = rawCause !== undefined && depth < 4 ? sanitizeFailure(rawCause, depth + 1) : undefined;
            return {
              stage,
              code,
              reason: this.runtime.redactSecrets(rawReason),
              ...(cause ? { cause } : {}),
            };
          };
          return {
            status: "completed",
            error: sanitizeFailure(err),
          };
        }
      },
      onVoiceSubmit: async (req) => {
        return await this.voice.submitIntelligentUiChoice(req);
      },
      onVoicePanelFailure: (req) => {
        this.voice.notifyIntelligentUiFailure(req);
      },
      onMetrics: (metrics) => {
        const span = this.runtime.tracer.start("iui.metrics", "span", metrics.traceContext, {
          "iui.sid": metrics.sid,
          "iui.presentation_seq": metrics.presentationSeq,
          "iui.origin": metrics.originKind,
          "iui.origin_turn_id": metrics.originTurnId,
          ...(metrics.callId ? { "iui.call_id": metrics.callId } : {}),
          ...(metrics.originTaskId ? { "iui.origin_task_id": metrics.originTaskId } : {}),
          ...(metrics.originSessionId ? { "iui.origin_session_id": metrics.originSessionId } : {}),
          ...(metrics.originConversationId
            ? { "iui.origin_conversation_id": metrics.originConversationId }
            : {}),
          ...(metrics.originConnectionId
            ? { "iui.origin_connection_id": metrics.originConnectionId }
            : {}),
          "iui.attempt": metrics.attempt,
          "iui.attached": metrics.attached,
          "iui.visible": metrics.visible,
          "iui.ready": metrics.ready,
          "iui.phase": metrics.phase,
          "iui.bytes": metrics.bytes,
          "iui.buffered": metrics.buffered,
          "iui.repair_count": metrics.repairCount,
          ...(metrics.providerId ? { "iui.provider": metrics.providerId } : {}),
          ...(metrics.model ? { "iui.model": metrics.model } : {}),
          ...(metrics.firstFrameMs !== undefined ? { "iui.first_frame_ms": metrics.firstFrameMs } : {}),
          ...(metrics.finalMs !== undefined ? { "iui.final_ms": metrics.finalMs } : {}),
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
                ...(metrics.failure.line !== undefined ? { "iui.error_line": metrics.failure.line } : {}),
                ...(metrics.failure.column !== undefined
                  ? { "iui.error_column": metrics.failure.column }
                  : {}),
                ...(metrics.failure.siteId ? { "iui.error_site_id": metrics.failure.siteId } : {}),
                "langfuse.observation.level": "ERROR",
                "langfuse.observation.status_message": `${metrics.failure.stage} [${String(metrics.failure.code)}]: ${metrics.failure.reason}`,
              }
            : {}),
        });
        span.end();
      },
    });
    this.runtime.agent.setIntelligentUiPort({
      isFaceActive: () =>
        this.uiContext.lifecycle === "active" &&
        this.uiContext.activeSpace === "face" &&
        !this.runtime.plugins.activeStagePresentation()?.presentation.active,
      present: (origin, callId, input, signal, options) =>
        this.intelligentUi.present(origin, callId, input, signal, options),
      dismissForOrigin: (origin, reason) => this.intelligentUi.dismissForOrigin(origin, reason),
      noteTextUserTurn: (sessionId) => this.intelligentUi.noteTextUserTurn(sessionId),
      markOriginTaskOutcome: (taskId, outcome) =>
        this.intelligentUi.markOriginTaskOutcome(taskId, outcome),
    });
    this.voice.setIntelligentUiPort({
      isFaceActive: () =>
        this.uiContext.lifecycle === "active" &&
        this.uiContext.activeSpace === "face" &&
        !this.runtime.plugins.activeStagePresentation()?.presentation.active,
      present: (origin, callId, input, signal, options) =>
        this.intelligentUi.present(origin, callId, input, signal, options),
      dismiss: (origin, reason) => this.intelligentUi.dismissForOrigin(origin, reason),
      cancelByConnection: (connectionId, reason) =>
        this.intelligentUi.cancelByConnection(connectionId, reason),
    });

    this.wireInternalSubscriptions();
  }

  async initialize(): Promise<void> {
    await this.runtime.plugins.restorePackages();
    await this.runtime.plugins.startStartupPlugins();
    this.syncFastPathPacksAndIndex();
    void this.videoAccount.initialize().catch(() => {});
    this.startBackgroundWatchers();
    emitEvent(
      {
        type: "runtime.ready",
        uiSessionId: this.runtime.uiSessionId,
        installedPluginUis: this.installedPluginUis(),
      },
      { urgent: true },
    );
  }

  private actionSeq = 0;

  makeAction(): UserActionRef {
    const now = Date.now();
    return {
      event_id: `tap_${now}_${++this.actionSeq}`,
      ui_session_id: this.runtime.uiSessionId,
      kind: "tap",
      captured_at: new Date(now).toISOString(),
      expires_at: new Date(now + 10_000).toISOString(),
    };
  }

  installedPluginUis(): InstalledPluginUiEntry[] {
    return [...this.runtime.plugins.installedUiPackages()];
  }

  private emitTaskStepEvent(
    event: { taskId?: string; interaction?: unknown },
    runId?: string,
  ): void {
    const tid = event.taskId ?? "";
    const streamKey = typeof runId === "string" && runId ? runId : tid;
    emitEvent(
      { type: "tasks.step", taskId: streamKey, event },
      { urgent: Boolean(event.interaction) },
    );
    if (event.interaction) {
      emitEvent(
        {
          type: "tasks.interaction",
          source: "foreground",
          taskId: tid,
          interaction: event.interaction,
        },
        { urgent: true },
      );
    }
  }

  private wireInternalSubscriptions(): void {
    this.unsubs.push(
      this.runtime.updates.subscribe((snapshot) => {
        emitEvent({ type: "updates.changed", snapshot }, { urgent: true });
      }),
    );

    this.unsubs.push(
      this.runtime.plugins.subscribe((event) => {
        if (event.type === "auth_challenge" && typeof (event as any).url === "string") {
          emitEvent({ type: "ui.open_url", url: (event as any).url }, { urgent: true });
        }
        if (this.runtime.plugins.activeStagePresentation()?.presentation.active) {
          this.intelligentUi.cancelActive("plugin_preempt");
        }
        this.pushPluginsSnapshot();
      }),
    );

    this.unsubs.push(
      this.runtime.agent.history.subscribe((historyChanged) => {
        this.pushTasksActivity(historyChanged);
      }),
    );

    this.unsubs.push(
      this.runtime.agent.subscribeShellOutput((event) => {
        emitEvent({ type: "tasks.shell", event }, { urgent: false });
      }),
    );

    this.unsubs.push(
      this.runtime.workItems.subscribe((event) => {
        const items = this.runtime.workItems
          .list()
          .map((item) => this.runtime.workItems.get(item.id) ?? item);
        const selected = this.uiContext.selectedWorkItemId
          ? this.runtime.workItems.get(this.uiContext.selectedWorkItemId)
          : undefined;
        emitEvent(
          { type: "workItems.changed", items, selected },
          { urgent: true, coalesceKey: "workItems.changed" },
        );
        if (event.kind === "updated") {
          const item = this.runtime.workItems.get(event.workItemId);
          if (item && (item.state === "needs_user" || item.state === "done")) {
            const isNeedsUser = item.state === "needs_user";
            const summary =
              (isNeedsUser ? item.blocker || item.nextAction : item.summary) ||
              item.activities.at(-1)?.summary ||
              item.title;
            void this.runtime.proactive.submit({
              id: `work_item_${item.id}_${item.state}_${item.updatedAt}`,
              source: "work_item",
              category: isNeedsUser ? "approval_needed" : "task_result",
              contract: isNeedsUser ? "user_delegated" : "rule_watch",
              dedupeKey: `work_item:${item.id}:${item.state}`,
              title: item.title,
              rawSummary: summary,
              spokenCandidate: isNeedsUser
                ? `工作项 ${item.title} 需要你确认一下：${summary}`
                : `工作项 ${item.title} 已经完成了：${summary}`,
              contextReceipt: `[WorkItem ${item.id} (${item.state})] ${item.title}: ${summary}`,
              urgencyHint: isNeedsUser ? "high" : "normal",
              followUpExpected: isNeedsUser,
              expressionHint: isNeedsUser ? "task_warning" : "task_verified",
            });
          }
        }
      }),
    );

    this.unsubs.push(
      this.runtime.schedule.subscribeInteractions((event) => {
        if (event.type === "requested") {
          emitEvent(
            {
              type: "tasks.interaction",
              source: "schedule",
              taskId: event.taskId,
              interaction: event.interaction,
              ruleId: event.ruleId,
              ruleTitle: event.ruleTitle,
              runId: event.runId,
            },
            { urgent: true },
          );
        } else {
          emitEvent(
            {
              type: "tasks.interaction_resolved",
              taskId: event.taskId,
              requestId: event.interactionId,
            },
            { urgent: true },
          );
        }
      }),
    );

    this.unsubs.push(
      this.runtime.schedule.subscribeActivity((event) => {
        emitEvent(
          {
            type: "schedule.changed",
            snapshot: this.runtime.schedule.snapshotSync(),
            exactAlarm: this.runtime.schedule.exactAlarmStatus(),
          },
          { urgent: true, coalesceKey: "schedule.changed" },
        );
        if (event.kind === "run_settled" && (event as any).summary) {
          const safe = this.runtime.redactSecrets(String((event as any).summary));
          if ((event as any).importance === "silent") {
            this.voice.setContextNote(safe);
          } else {
            const title = String((event as any).title ?? "Schedule");
            void this.runtime.proactive.submit({
              id: `schedule_run_${event.runId ?? Date.now()}`,
              source: "schedule",
              category: "reminder",
              contract: "rule_watch",
              dedupeKey: `schedule:${event.ruleId ?? ""}:${event.runId ?? ""}`,
              title,
              rawSummary: safe,
              spokenCandidate: String((event as any).spokenSummary ?? safe),
              contextReceipt: `[Schedule ${title}] ${safe}`,
              urgencyHint: "normal",
              expressionHint: "task_verified",
            });
          }
        }
      }),
    );

    this.unsubs.push(
      this.runtime.agent.models.subscribeCatalog((snapshot) => {
        emitEvent(
          { type: "llm.catalog", snapshot },
          { urgent: true, coalesceKey: "llm.catalog" },
        );
      }),
    );

    this.unsubs.push(
      this.voice.subscribeCascadedModels((snapshot) => {
        emitEvent(
          { type: "voice.cascaded_models", snapshot, config: this.voice.configuration() },
          { urgent: false, coalesceKey: "voice.cascaded_models" },
        );
      }),
    );

    this.unsubs.push(
      this.voice.subscribeCascadedStageState((stage) => {
        emitEvent(
          { type: "voice.cascaded_stage", stage },
          { urgent: false, coalesceKey: "voice.cascaded_stage" },
        );
      }),
    );

    // Attach Proactive Foreground Bridge directly inside VM #2.
    this.runtime.proactive.attachForegroundBridge({
      isForegroundActive: () => this.uiContext.lifecycle === "active",
      voicePhase: () => this.voice.snapshot().phase,
      voicePurpose: () => this.voice.snapshot().purpose,
      exclusiveStagePluginId: () =>
        this.runtime.plugins.activeStagePresentation()?.pluginId ?? null,
      announceProactive: (request: any) => {
        this.localTts.stop();
        return this.voice.announceProactive(request);
      },
      recordContext: (note: string, syncActiveSession?: boolean) =>
        this.voice.setContextNote(note, syncActiveSession),
      showVisual: ({ title, body }: { title: string; body: string }) => {
        emitEvent({ type: "proactive.visual", title, body }, { urgent: true });
      },
    } as any);

    this.runtime.plugins.setMediaVoiceStandbyHandler(() => {
      this.voice.yieldToMediaPlayback();
    });
    this.unsubs.push(
      this.runtime.plugins.onMediaPlaybackPresenceChange((presence) => {
        if (presence?.status === "playing" || presence?.status === "buffering") {
          this.voice.stopStandby();
        }
        emitEvent({ type: "media.presence", presence }, { urgent: true });
      }),
    );

    // Attach Plugin AI Voice Bridge directly inside VM #2.
    this.runtime.plugins.setAiBridge({
      prepareBroadcast: (pluginId, opts) => this.voice.prepareBroadcast(pluginId, opts),
      releaseBroadcast: (pluginId) => this.voice.releaseBroadcast(pluginId),
      speak: (opts) => this.voice.speak(opts),
      listenUntil: (deadlineMs, signal, onTranscript, pluginId) =>
        this.voice.listenUntil(deadlineMs, signal, onTranscript, pluginId),
      onVoiceContextUpdated: (summaryPrompt) =>
        this.voice.setPluginContext(summaryPrompt, true),
      onVoiceToolsUpdated: () => this.voice.refreshPluginVoiceTools(),
      onFastPathPacksChanged: () => this.syncFastPathPacksAndIndex(),
    });
  }

  private syncFastPathIndex(): void {
    if (this.closed) return;
    const homeIndex = this.runtime.home.raw.getSemanticIndex();
    this.intentRouter.setHomeSemanticIndex(homeIndex);
  }

  private syncFastPathPacksAndIndex(): void {
    if (this.closed) return;
    this.intentRouter.syncPluginPacks(this.runtime.plugins.fastPathDomainPacks());
    this.syncFastPathIndex();
  }

  private createCoreHomeFastPathPack(): FastPathDomainPack {
    const projectEntities = (homeIndex: HomeSemanticIndex): FastPathEntitySpec[] =>
      homeIndex.entries.map((entry) => ({
        entityId: entry.controls[0]?.entityId ?? entry.applianceId,
        applianceId: entry.applianceId,
        name: entry.name,
        aliases: entry.aliases,
        room: entry.inferredRoom ?? entry.assignedRoom,
        roomAliases: entry.roomAliases,
        domain: entry.controls[0]?.domain ?? entry.semanticCategory,
        semanticCategory: entry.semanticCategory,
        riskTier: entry.riskTier,
        controls: entry.controls.map((c) => {
          const p = c.primitive;
          return {
            id: c.controlId,
            kind: c.kind,
            tier: c.tier,
            label: c.label,
            ...(p.kind === "range"
              ? { min: p.min, max: p.max, step: p.step, ...(p.unit ? { unit: p.unit } : {}) }
              : {}),
            ...(p.kind === "choice"
              ? { options: p.options.map((o) => ({ value: o.value, label: o.label })) }
              : {}),
          };
        }),
      }));

    return {
      packId: "home",
      version: "1.0.0",
      domain: "home",
      entities: () => projectEntities(this.runtime.home.raw.getSemanticIndex()),
      executeFastPath: async (match) => {
        const rawHome = this.runtime.home.raw;
        if (rawHome.configuration().mode === "disabled" || this.runtime.home.isLoginPending) {
          return {
            attemptedWrite: false,
            handled: false,
            stage: "home.fastpath",
            code: "ERR_HOME_UNAVAILABLE",
            reason: "Home runtime is disabled or login is pending",
          };
        }
        let conn = rawHome.connection();
        if (!conn.connectionId) {
          conn = await rawHome.connect();
        }
        if (!conn.connectionId) {
          return {
            attemptedWrite: false,
            handled: false,
            stage: "home.fastpath",
            code: "ERR_HOME_NOT_CONNECTED",
            reason: "Home connection unavailable",
          };
        }
        const canDispatch = () =>
          !match.signal.aborted &&
          !this.closed &&
          this.voice.isFastPathGenerationCurrent(match.generation);
        if (!canDispatch()) {
          return {
            attemptedWrite: false,
            handled: false,
            stage: "home.fastpath",
            code: "ERR_FASTPATH_STALE_GENERATION",
            reason: "Voice audio generation invalidated before dispatch",
          };
        }

        const requestId = `fp_${match.generation}_${Date.now()}_${randomUUID().slice(0, 8)}`;
        if (match.intentId === "room_batch") {
          const idx = rawHome.getSemanticIndex();
          const targetEntry =
            idx.byEntityId.get(match.entityId) ?? idx.byApplianceId.get(match.entityId);
          const room = targetEntry?.inferredRoom ?? targetEntry?.assignedRoom ?? "";
          if (!room) {
            return {
              attemptedWrite: false,
              handled: false,
              stage: "home.fastpath.room_batch",
              code: "ERR_ROOM_UNKNOWN",
              reason: "Cannot determine target room for room_batch",
            };
          }
          const batchVal = typeof match.value === "boolean" ? match.value : false;
          const batchRes = await rawHome.controlRoomBatch(
            room,
            { value: batchVal, category: "all" },
            (entityId, i) => ({
              connectionId: conn.connectionId!,
              requestId: `${requestId}_${i}_${entityId}`.slice(0, 150),
              canDispatch,
            }),
          );
          const anyApplied = batchRes.results.some(
            (r) => r.status === "applied" || r.status === "noop",
          );
          const anyFailed = batchRes.results.some((r) => r.status === "failed");
          return {
            attemptedWrite: batchRes.executedCount > 0,
            handled: !anyFailed && anyApplied,
            spokenReply: anyFailed
              ? `${room}部分设备执行失败`
              : `好的，已${batchVal ? "打开" : "关闭"}${room}设备`,
            receipt: batchRes,
          };
        }

        const controlId = match.controlId ?? "power";
        let targetValue = match.value;
        if (
          (match.intentId === "step_up" || match.intentId === "step_down") &&
          targetValue === null
        ) {
          const idx = rawHome.getSemanticIndex();
          const entry =
            idx.byEntityId.get(match.entityId) ?? idx.byApplianceId.get(match.entityId);
          const ctrlEntry = entry?.controls.find((c) => c.controlId === controlId);
          const prim = ctrlEntry?.primitive;
          const dir = match.intentId === "step_up" ? 1 : -1;
          if (prim?.kind === "range" && typeof prim.value === "number" && Number.isFinite(prim.value)) {
            const min = prim.min ?? -Infinity;
            const max = prim.max ?? Infinity;
            const step = prim.step && prim.step > 0 ? prim.step : 1;
            const span = Number.isFinite(min) && Number.isFinite(max) ? max - min : 0;
            const delta =
              span > 20 ? Math.max(step, Math.round((span * 0.15) / step) * step) : step;
            const nextVal = Math.min(max, Math.max(min, prim.value + dir * delta));
            targetValue = Math.round(nextVal * 1_000) / 1_000;
          } else if (
            prim?.kind === "choice" &&
            Array.isArray(prim.options) &&
            prim.options.length >= 2 &&
            prim.currentValue !== null &&
            prim.currentValue !== undefined
          ) {
            const curStr = String(prim.currentValue);
            const curIdx = prim.options.findIndex(
              (o) => String(o.value) === curStr || o.label === curStr,
            );
            if (curIdx >= 0) {
              const nextIdx = Math.min(prim.options.length - 1, Math.max(0, curIdx + dir));
              targetValue = prim.options[nextIdx]!.value;
            }
          }
          if (targetValue === null) {
            return {
              attemptedWrite: false,
              handled: false,
              stage: "home.fastpath.step",
              code: "ERR_CURRENT_VALUE_UNKNOWN",
              reason: `Cannot compute relative ${match.intentId} without current state for ${match.entityId}:${controlId}`,
            };
          }
        }
        try {
          const res = await rawHome.controlPrimitive(
            match.entityId,
            controlId,
            targetValue,
            {
              connectionId: conn.connectionId,
              requestId,
              canDispatch,
            },
          );
          const verified = res.receipt.status === "verified";
          const diagError = (
            res.receipt.diagnostics as
              | { error?: { stage?: string; code?: string; reason?: string } }
              | undefined
          )?.error;
          const idx = rawHome.getSemanticIndex();
          const entry =
            idx.byEntityId.get(match.entityId) ?? idx.byApplianceId.get(match.entityId);
          const label = entry?.name ?? "设备";
          const spokenReply = verified
            ? typeof res.actualTargetValue === "boolean"
              ? `好的，已${res.actualTargetValue ? "打开" : "关闭"}${label}`
              : res.actualTargetValue !== null
                ? `好的，已将${label}调到${res.actualTargetValue}`
                : `好的，已执行${label}`
            : `操作未确认，${diagError?.reason ?? res.receipt.reason_code ?? "请检查设备状态"}`;
          return {
            attemptedWrite: true,
            handled: verified,
            spokenReply,
            receipt: res.receipt,
            ...(diagError?.stage ? { stage: diagError.stage } : {}),
            ...(diagError?.code ? { code: diagError.code } : {}),
            ...(diagError?.reason ? { reason: diagError.reason } : {}),
          };
        } catch (error) {
          const errObj = error as {
            stage?: string;
            code?: string;
            reason?: string;
            message?: string;
          };
          const stage = errObj?.stage ?? "home.control_primitive";
          const code = errObj?.code ?? errObj?.message ?? "ERR_HOME_CONTROL_FAILED";
          const reason = errObj?.reason ?? errObj?.message ?? String(error);
          const preWrite =
            stage === "home.command_conversion" ||
            stage === "home.risk_guard" ||
            stage === "home.dispatch" ||
            code === "home_target_not_found" ||
            code === "home_target_ambiguous" ||
            code === "home_control_not_found" ||
            code === "home_control_forbidden" ||
            code === "home_control_requires_confirmation" ||
            code === "home_connection_changed" ||
            code === "home_action_cancelled";
          return {
            attemptedWrite: !preWrite,
            handled: false,
            ...(preWrite ? {} : { spokenReply: `设备控制失败：${reason}` }),
            receipt: { stage, code, reason },
            stage,
            code,
            reason,
          };
        }
      },
    };
  }

  private startBackgroundWatchers(): void {
    // Monitor body dock status inside VM #2 and emit only on change (eliminates UI 250ms polling).
    this.bodyWatchTimer = setInterval(() => {
      if (this.closed) return;
      const status = this.runtime.body.status();
      const docked = Boolean((status as any).docked ?? (status as any).isDocked);
      if (this.lastDocked !== undefined && this.lastDocked !== docked) {
        emitEvent({ type: "body.dock_changed", docked }, { urgent: true });
        try {
          this.voice.playDockCue(docked);
        } catch {}
      }
      this.lastDocked = docked;
      if (this.uiContext.activeSpace === "body" || (status as any).connected) {
        emitEvent(
          {
            type: "body.changed",
            configuration: this.runtime.body.configuration(),
            status,
          },
          { urgent: false, coalesceKey: "body.changed" },
        );
      }
    }, 350);

    if (this.runtime.plugins.watchesDevelopmentPackages) {
      this.devCatalogTimer = setInterval(() => {
        if (this.closed) return;
        void this.runtime.plugins.refreshCatalog().catch(() => {});
      }, 2000);
    }

    // Lightweight foreground check for OS calendar store changes (EventKit / ContentObserver).
    this.calendarWatchTimer = setInterval(() => {
      if (this.closed || this.uiContext.lifecycle !== "active") return;
      if (!this.runtime.plugins.hasSystemCalendarChangeListeners()) return;
      try {
        const changes = this.calendarHost.takeChangeCount();
        if (changes > 0) this.runtime.plugins.notifySystemCalendarChanged();
      } catch {}
    }, 1500);
  }

  pushPluginsSnapshot(): void {
    emitEvent(
      {
        type: "plugins.state_changed",
        snapshots: this.runtime.plugins.snapshots(),
        permissions: this.runtime.plugins.permissionEvents(),
        activeStage: this.runtime.plugins.activeStagePresentation(),
        resumableStage: this.runtime.plugins.resumableStage(),
      },
      { urgent: true, coalesceKey: "plugins.state_changed" },
    );
  }

  pushTasksActivity(historyChanged: boolean): void {
    const activeTasks = this.runtime.agent.activeTasks();
    const errors: string[] = [];
    const recordFailure = (stage: string, error: unknown) => {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      errors.push(`${stage}: ${reason}`);
    };
    let page: unknown;
    if (historyChanged) {
      try {
        page = this.runtime.agent.history.page(this.uiContext.taskPageOffset, 10, {
          query: this.uiContext.taskSearchQuery,
          status: this.uiContext.taskStatusFilter,
        });
      } catch (error) {
        recordFailure("history.page", error);
      }
    }
    let selectedTask: unknown;
    if (this.uiContext.selectedTaskId) {
      try {
        selectedTask = this.runtime.agent.history.details(this.uiContext.selectedTaskId);
      } catch (error) {
        recordFailure("history.details", error);
      }
    }
    emitEvent(
      {
        type: "tasks.activity",
        historyChanged,
        activeTasks,
        ...(page ? { page } : {}),
        ...(selectedTask ? { selectedTask } : {}),
      },
      { urgent: activeTasks.length === 0 || historyChanged, coalesceKey: "tasks.activity" },
    );
    if (errors.length) {
      const message = errors.join("\n");
      console.error("[looi-runtime-vm] tasks.activity", message);
      emitEvent({ type: "ui.notify", message }, { urgent: true, coalesceKey: "tasks.history.error" });
    }
  }

  pushBodySnapshot(): void {
    emitEvent(
      {
        type: "body.changed",
        configuration: this.runtime.body.configuration(),
        status: this.runtime.body.status(),
      },
      { urgent: true, coalesceKey: "body.changed" },
    );
  }

  async pushHomeSnapshot(refreshDashboard = false): Promise<void> {
    const dashboard = refreshDashboard
      ? await this.runtime.home.dashboard(this.uiContext.locale).catch(() =>
          this.runtime.home.cachedDashboard(this.uiContext.locale),
        )
      : this.runtime.home.cachedDashboard(this.uiContext.locale);
    emitEvent(
      {
        type: "home.changed",
        configuration: this.runtime.home.configuration(),
        connection: this.runtime.home.connection(),
        dashboard,
      },
      { urgent: true, coalesceKey: "home.changed" },
    );
  }

  syncUiContext(patch: Partial<WorkerUiContextState>): void {
    const prevLifecycle = this.uiContext.lifecycle;
    Object.assign(this.uiContext, patch);
    if (this.uiContext.lifecycle !== "active") {
      this.intelligentUi.cancelActive("background");
    } else if (this.uiContext.activeSpace !== "face") {
      this.intelligentUi.cancelActive("space_change");
    }
    if (patch.lifecycle !== undefined && patch.lifecycle !== prevLifecycle) {
      const active = patch.lifecycle === "active";
      this.runtime.body.setForegroundActive(active);
      this.runtime.plugins.setDeviceCameraForegroundActive(active);
      this.runtime.plugins.setDeviceMotionForegroundActive(active);
      this.runtime.plugins.setLanRoomForegroundActive(active);
      this.runtime.plugins.setForegroundActive(active);
      this.runtime.schedule.setForegroundActive(active);
      if (active) {
        this.pushBodySnapshot();
        void this.runtime.updates.onForegroundResumed().catch(() => {});
        try {
          if (this.runtime.plugins.hasSystemCalendarChangeListeners()) {
            this.calendarHost.setObserving(true);
            if (this.calendarHost.takeChangeCount() > 0) {
              this.runtime.plugins.notifySystemCalendarChanged();
            }
          }
        } catch {}
        if (!this.runtime.home.isLoginPending && !this.uiContext.homeLoggingIn) {
          void this.runtime.home.raw
            .warmUp()
            .then(() => this.syncFastPathIndex())
            .catch(() => {});
        }
      } else {
        this.localTts.stop();
        try {
          this.calendarHost.setObserving(false);
        } catch {}
        // Layer 1 stops immediately on background; Layer 2/3 tasks keep running under native keep-alive!
        void Promise.resolve(this.voice.stop()).catch(() => {});
        void Promise.resolve(this.runtime.body.stopNonPluginMotion()).catch(() => {});
      }
    }
  }

  buildHydration(): RuntimeHydrationPayload {
    return {
      uiSessionId: this.runtime.uiSessionId,
      watchesDevelopmentPackages: this.runtime.plugins.watchesDevelopmentPackages,
      installedPluginUis: this.installedPluginUis(),
      plugins: this.runtime.plugins.snapshots(),
      pluginPermissions: this.runtime.plugins.permissionEvents(),
      activeStage: this.runtime.plugins.activeStagePresentation(),
      resumableStage: this.runtime.plugins.resumableStage(),
      llmCatalog: this.runtime.agent.models.snapshot(),
      decision: this.runtime.decision.snapshot(),
      memoryDream: this.runtime.agent.memoryDreamSettings(),
      activeTasks: this.runtime.agent.activeTasks(),
      taskPage: this.runtime.agent.history.page(this.uiContext.taskPageOffset, 10, {
        query: this.uiContext.taskSearchQuery,
        status: this.uiContext.taskStatusFilter,
      }),
      workItems: this.runtime.workItems
        .list()
        .map((item) => this.runtime.workItems.get(item.id) ?? item),
      schedule: this.runtime.schedule.snapshotSync(),
      scheduleExactAlarm: this.runtime.schedule.exactAlarmStatus(),
      pendingInteractions: this.runtime.schedule.pendingInteractions(),
      homeConfiguration: this.runtime.home.configuration(),
      mediaPlayback: this.runtime.plugins.mediaPlaybackPresence(),
      homeConnection: this.runtime.home.connection(),
      homeDashboard: this.runtime.home.cachedDashboard(this.uiContext.locale),
      bodyConfiguration: this.runtime.body.configuration(),
      bodyStatus: this.runtime.body.status(),
      voiceState: this.voice.snapshot(),
      voiceConversation: this.voice.conversationSnapshot(),
      voiceConfig: this.voice.configuration(),
      localTts: this.localTts.snapshot(),
      cascadedConfig: this.voice.cascadedConfigSnapshot(),
      cascadedModels: this.voice.cascadedModelsSnapshot(),
      appUpdate: this.runtime.updates.snapshot(),
      pluginFaceLease: this.pluginFaceDriver.getPluginLayerSummary(),
      pluginFaceRecipes: [...this.pluginFaceRecipes.values()],
      videoLogin: this.videoLogin,
      videoAuth: this.videoAuth,
      systemPermissions: {
        calendar: this.calendarHost.permissionStatus(),
        notification: this.scheduleHost.permissionStatus(),
        camera: this.deviceCameraHost.permission(),
      },
      toolInventory: {
        voice: this.voice.toolInventory().tools,
        foreground: this.runtime.agent.taskToolInventory(true).tools,
        background: this.runtime.agent.taskToolInventory(false).tools,
      },
    };
  }

  async openUiUrl(url: string): Promise<void> {
    await requestUiModal("ui.openUrl", { url });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.bodyWatchTimer) clearInterval(this.bodyWatchTimer);
    if (this.calendarWatchTimer) clearInterval(this.calendarWatchTimer);
    if (this.devCatalogTimer) clearInterval(this.devCatalogTimer);
    if (this.iuiVoiceHoldTimer) {
      clearInterval(this.iuiVoiceHoldTimer);
      this.iuiVoiceHoldTimer = undefined;
    }
    this.intelligentUi.closeAll("runtime_close");
    for (const unsub of this.unsubs.splice(0)) {
      try {
        unsub();
      } catch {}
    }
    this.localTts.dispose();
    await Promise.resolve(this.voice.stop()).catch(() => {});
    await this.runtime.close().catch(() => {});
  }
}

export { isWithinQuietHours };

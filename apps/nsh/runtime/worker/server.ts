/**
 * Runs exclusively inside Runtime VM #2.
 * Owns the singleton `MobileRuntime`, `VoiceRuntime`, `VoiceTaskCoordinator`,
 * `VoiceMemoryObserver`, and `VideoAccount`, wiring all backend domains directly
 * in-thread and streaming coalesced delta events to UI VM #1.
 */

import { RobotFaceController } from "@super-looi/runtime/face";
import { isWithinQuietHours } from "@super-looi/runtime/schedule";
import type { UserActionRef } from "@super-looi/contracts";
import { MobileRuntime } from "../application.js";
import { VideoAccount, type XiaomiVideoAuthState, type XiaomiVideoLoginState } from "../video-account.js";
import { VoiceRuntime } from "../voice/runtime.js";
import { VoiceTaskCoordinator } from "../voice/task-coordinator.js";
import { VoiceMemoryObserver } from "../voice/memory-observer.js";
import type { VoiceState } from "../voice/types.js";
import type { InstalledPluginUiEntry, RuntimeDeltaEvent, RuntimeHydrationPayload } from "../rpc/protocol.js";
import {
  createWorkerAppUpdateHost,
  createWorkerBleHost,
  createWorkerCalendarHost,
  createWorkerDevelopmentPackages,
  createWorkerDeviceCameraHost,
  createWorkerDeviceMotionHost,
  createWorkerEmbodiedWebRtcHost,
  createWorkerLanRoomHost,
  createWorkerScheduleHost,
  createWorkerVault,
  createWorkerVoiceAudio,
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

  readonly runtime: MobileRuntime;
  readonly voice: VoiceRuntime;
  readonly voiceTaskCoordinator: VoiceTaskCoordinator;
  readonly voiceMemoryObserver: VoiceMemoryObserver;
  readonly videoAccount: VideoAccount;
  readonly pluginFaceDriver: RobotFaceController;

  readonly uiContext: WorkerUiContextState = {
    lifecycle: "active",
    activeSpace: "face",
    locale: "zh-CN",
    taskPageOffset: 0,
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
  private devCatalogTimer?: ReturnType<typeof setInterval>;
  private readonly unsubs: Array<() => void> = [];
  private closed = false;

  constructor(private readonly bootOptions: { approvalMode?: "ask" | "local_auto" | "yolo" } = {}) {
    const platformOs = typeof __looi_platform_os === "string" ? __looi_platform_os : "macos";

    this.runtime = new MobileRuntime(this.vault, () => {}, {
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
      onStateChange: () => {
        emitEvent(
          { type: "face.plugin_lease", lease: this.pluginFaceDriver.getState() },
          { urgent: false, coalesceKey: "face.plugin_lease" },
        );
      },
    });
    this.pluginFaceDriver.attachRecipeSyncBridge((id, recipe) => {
      const pluginId = id.split(":")[0] ?? id;
      if (recipe) {
        emitEvent(
          { type: "face.recipe_register", pluginId, recipe: { id, recipe } },
          { urgent: true },
        );
      } else {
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
    this.runtime.plugins.attachNativeSystemCalendarHost(this.calendarHost as any);
    this.runtime.updates.attachNativeInstaller(this.updateHost as any);
    this.runtime.home.attachCamera(this.xiaomiCameraHost as any);
    this.runtime.body.attachNativeBle(this.ble as any);
    this.runtime.schedule.attachNative(this.scheduleHost as any);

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
      sendRunningTaskMessage: (taskId, message, behavior) =>
        this.runtime.agent.sendMessage(taskId, message, behavior, this.makeAction()),
      runTask: async (prompt, _onProgress, traceContext) => {
        const result = await this.runtime.agent.run(
          prompt,
          this.makeAction(),
          (event) => {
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
          : undefined;
        this.runtime.tracer
          .start("voice.notice", "span", traceContext, {
            "langfuse.observation.output": notice,
          })
          .end();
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
          ...(notice.verbatim !== undefined ? { verbatim: notice.verbatim } : {}),
          ...(notice.respectQuietHours !== undefined
            ? { respectQuietHours: notice.respectQuietHours }
            : {}),
          ...(traceContext ? { traceContext } : {}),
        });
      },
      onContextNote: (note) => this.voice.setContextNote(note),
      onTasksChanged: () => this.voice.refreshAmbientContext(true),
    });

    this.voice = new VoiceRuntime({
      vault: this.vault,
      audio: this.audio,
      connect: connectWorkerWebSocket as any,
      tracer: this.runtime.tracer,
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

    this.wireInternalSubscriptions();
  }

  async initialize(): Promise<void> {
    await this.runtime.plugins.restorePackages();
    await this.runtime.plugins.startStartupPlugins();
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
          { type: "voice.cascaded_models", snapshot },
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
      announceProactive: (request: any) => this.voice.announceProactive(request),
      recordContext: (note: string, syncActiveSession?: boolean) =>
        this.voice.setContextNote(note, syncActiveSession),
      showVisual: ({ title, body }: { title: string; body: string }) => {
        emitEvent({ type: "proactive.visual", title, body }, { urgent: true });
      },
    } as any);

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
    });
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
  }

  pushPluginsSnapshot(): void {
    emitEvent(
      {
        type: "plugins.state_changed",
        snapshots: this.runtime.plugins.snapshots(),
        permissions: [],
        activeStage: this.runtime.plugins.activeStagePresentation(),
        resumableStage: this.runtime.plugins.resumableStage(),
      },
      { urgent: true, coalesceKey: "plugins.state_changed" },
    );
  }

  pushTasksActivity(historyChanged: boolean): void {
    const activeTasks = this.runtime.agent.activeTasks();
    const page = historyChanged
      ? this.runtime.agent.history.page(this.uiContext.taskPageOffset)
      : undefined;
    const selectedTask = this.uiContext.selectedTaskId
      ? this.runtime.agent.history.details(this.uiContext.selectedTaskId)
      : undefined;
    emitEvent(
      {
        type: "tasks.activity",
        historyChanged,
        activeTasks,
        ...(page ? { page } : {}),
        ...(selectedTask ? { selectedTask } : {}),
      },
      { urgent: false, coalesceKey: "tasks.activity" },
    );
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
      } else {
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
      activeStage: this.runtime.plugins.activeStagePresentation(),
      resumableStage: this.runtime.plugins.resumableStage(),
      llmCatalog: this.runtime.agent.models.snapshot(),
      decision: this.runtime.decision.snapshot(),
      memoryDream: this.runtime.agent.memoryDreamSettings(),
      activeTasks: this.runtime.agent.activeTasks(),
      taskPage: this.runtime.agent.history.page(this.uiContext.taskPageOffset),
      workItems: this.runtime.workItems
        .list()
        .map((item) => this.runtime.workItems.get(item.id) ?? item),
      schedule: this.runtime.schedule.snapshotSync(),
      scheduleExactAlarm: this.runtime.schedule.exactAlarmStatus(),
      pendingInteractions: this.runtime.schedule.pendingInteractions(),
      homeConfiguration: this.runtime.home.configuration(),
      homeConnection: this.runtime.home.connection(),
      homeDashboard: this.runtime.home.cachedDashboard(this.uiContext.locale),
      bodyConfiguration: this.runtime.body.configuration(),
      bodyStatus: this.runtime.body.status(),
      voiceState: this.voice.snapshot(),
      voiceConfig: this.voice.configuration(),
      cascadedConfig: this.voice.cascadedConfigSnapshot(),
      cascadedModels: this.voice.cascadedModelsStatus(),
      appUpdate: this.runtime.updates.snapshot(),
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
    if (this.devCatalogTimer) clearInterval(this.devCatalogTimer);
    for (const unsub of this.unsubs.splice(0)) {
      try {
        unsub();
      } catch {}
    }
    await Promise.resolve(this.voice.stop()).catch(() => {});
    await this.runtime.close().catch(() => {});
  }
}

export { isWithinQuietHours };

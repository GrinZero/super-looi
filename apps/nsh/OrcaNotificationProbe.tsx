import { cleanup, host, locale, mount, setColorScheme, signal, View } from "nsh";
import { Button } from "nsh/base";
import { bindLocale, resolveLocale } from "./i18n";
import { orcaBridgeManifest } from "./plugins/orca-bridge/manifest";
import {
  DEFAULT_NOTIFICATIONS,
  normalizeNotificationMode,
  type OrcaBridgePluginCommand,
  type OrcaBridgePluginState,
  type TaskBanner,
} from "./plugins/orca-bridge/contracts";
import orcaBridgeUiModule from "./plugins/orca-bridge/ui";
import { OrcaBridgeSettingsView } from "./plugins/orca-bridge/ui/SettingsView";
import type { VoiceState } from "./generated/looi-runtime.js";
import type { FaceVisualState } from "./ui/RobotFace";
import { registerPluginUiModule, unregisterPluginUiModule } from "./ui/plugins/registry";
import type { PluginViewContext } from "./ui/plugins/ui-contracts";
import { MorphableStage } from "./ui/stage/MorphableStage";

function makeSpeakingBanner(): TaskBanner {
  const now = Date.now();
  return {
    id: "banner-speaking-1",
    createdAt: now - 2000,
    expiresAt: now + 60_000,
    speechPhase: "speaking",
    spokenText: "Orca 里的「发布生产环境迁移脚本」正在等你确认。",
    decision: {
      source: "decision_api",
      action: "speak_now",
      model: "jev-decision-v2",
      confidence: 0.94,
      followUpExpected: true,
      reason: "等待你确认，判定主动语音提醒",
      decidedAt: now - 1800,
      latencyMs: 218,
    },
    tasks: [
      {
        taskId: "term-deploy-1",
        title: "发布生产环境迁移脚本",
        status: "needs_input",
        summary: "Claude · 等待确认数据库 Schema 变更",
        timestamp: now - 2000,
      },
    ],
  };
}

function makeQuietBatchBanner(): TaskBanner {
  const now = Date.now();
  return {
    id: "banner-batch-2",
    createdAt: now - 1000,
    expiresAt: now + 60_000,
    speechPhase: "skipped",
    spokenText: "Orca 有 3 条任务更新，1 项等你确认，1 项失败，1 项已完成。",
    decision: {
      source: "decision_api",
      action: "visual_only",
      model: "jev-decision-v2",
      confidence: 0.86,
      followUpExpected: false,
      reason: "常规进展，安静展示在屏幕即可",
      decidedAt: now - 900,
      latencyMs: 184,
    },
    tasks: [
      {
        taskId: "term-ui-1",
        title: "重构 Orca 通知前端与 Decision API",
        status: "completed",
        summary: "Claude · 34 tests passed",
        timestamp: now - 3500,
      },
      {
        taskId: "term-ios-2",
        title: "校验 iOS 横屏双模式渲染",
        status: "needs_input",
        summary: "Codex · 待验收浅色与深色截图",
        timestamp: now - 2200,
      },
      {
        taskId: "term-ci-3",
        title: "执行 Lint 守卫与类型检查",
        status: "failed",
        summary: "oxlint · 发现 1 处未使用导入",
        timestamp: now - 1000,
      },
    ],
  };
}

function OrcaNotificationProbe() {
  const params = (host.params ?? {}) as {
    view?: "stage" | "settings";
    theme?: "light" | "dark";
    scenario?: "speaking" | "batch_quiet";
  };
  if (params.theme === "light" || params.theme === "dark") {
    setColorScheme(params.theme);
  }
  const viewMode = signal<"stage" | "settings">(params.view === "settings" ? "settings" : "stage");
  const effectiveLocale = () => resolveLocale("system", locale());
  bindLocale(effectiveLocale);

  registerPluginUiModule(orcaBridgeUiModule);
  cleanup(() => unregisterPluginUiModule(orcaBridgeUiModule.pluginId));

  const state = signal<OrcaBridgePluginState>({
    notifications: DEFAULT_NOTIFICATIONS,
    taskBanner: params.scenario === "batch_quiet" ? makeQuietBatchBanner() : makeSpeakingBanner(),
    connectionState: "connected",
    paired: true,
    macHost: "10.11.18.197",
    macPort: 39417,
    macId: "mac-studio-1",
    macName: "Mac Studio",
    mobileDeviceId: "mob_probe_orca",
    rttMs: 12,
    trustPairedMacL2: true,
    embodiedModeActive: false,
    embodiedCameraPermission: "granted",
    embodiedStreaming: false,
    embodiedWebRtcState: "idle",
    embodiedFacing: "front",
    embodiedAudioReceive: true,
    embodiedAudioSend: true,
    embodiedDataChannelOpen: false,
    embodiedServoActive: false,
    lastHostSnapshot: {
      focusedWorkspace: {
        workspaceId: "ws-looi",
        displayName: "super-looi",
        branch: "feat-orca-notif-decision-ux",
        terminals: [{ id: "term-1", title: "claude" }],
      },
      agents: [
        {
          terminalId: "term-1",
          title: "Claude",
          agent: "claude",
          state: "waiting",
        },
      ],
      updatedAt: Date.now(),
    },
    auditLogs: [],
  });

  // LOOI keeps its pure neutral round-orb eyes completely untouched
  const faceState = signal<FaceVisualState>({
    expression: "neutral",
    gaze: { x: 0, y: 0 },
    blinkProgress: 0,
  });

  const voiceState = signal<VoiceState>({
    phase: "idle",
    muted: false,
    wakeEnabled: true,
    transcript: "",
    error: "",
  });

  const makeCtx = (): PluginViewContext<OrcaBridgePluginState, OrcaBridgePluginCommand> => ({
    pluginId: "orca-bridge",
    manifest: () => orcaBridgeManifest,
    state: () => state(),
    configuration: () => ({}),
    enabled: () => true,
    lifecycle: () => "active",
    dependencies: () => [],
    busy: () => false,
    uiError: () => "",
    auth: () => undefined,
    lastExecution: () => undefined,
    lastError: () => undefined,
    stagePresentation: () => undefined,
    locale: effectiveLocale,
    sendCommand: async <TResult = unknown,>(command: OrcaBridgePluginCommand) => {
      switch (command.type) {
        case "set_notifications":
          state.update((prev) => ({
            ...prev,
            notifications: {
              mode:
                command.patch.mode !== undefined
                  ? normalizeNotificationMode(command.patch.mode)
                  : prev.notifications.mode,
            },
          }));
          break;
        case "dismiss_task_banner":
          state.update((prev) => ({ ...prev, taskBanner: undefined }));
          break;
        case "speak_task_banner":
          state.update((prev) =>
            prev.taskBanner
              ? { ...prev, taskBanner: { ...prev.taskBanner, speechPhase: "speaking" } }
              : prev,
          );
          break;
        case "stop_task_speech":
          state.update((prev) =>
            prev.taskBanner
              ? { ...prev, taskBanner: { ...prev.taskBanner, speechPhase: "idle" } }
              : prev,
          );
          break;
      }
      return state() as unknown as TResult;
    },
    configure: async () => {},
    refresh: async () => {},
    beginLogin: async () => {},
    cancelLogin: async () => {},
    logout: async () => {},
    notify: () => {},
    exitStage: () => {},
    openStage: () => {},
    openPluginSettings: () => {},
  });

  return (
    <View class="flex-1 bg-stage-bg">
      <If
        when={viewMode() === "stage"}
        else={
          <View class="flex-1 bg-background p-4">
            <OrcaBridgeSettingsView ctx={makeCtx()} />
          </View>
        }
      >
        <MorphableStage
          active={true}
          ready={true}
          busy={false}
          faceState={faceState()}
          statusText="陪伴待机"
          toastText=""
          voiceState={voiceState()}
          voiceAudioLevel={0}
          voiceProviderLabel="豆包"
          wakeGuideDismissed={false}
          responseText=""
          composeOpen={false}
          composeDraft=""
          activeStage={null}
          getPluginViewContext={() => makeCtx()}
          onToggleVoice={() => state.update((prev) => ({ ...prev, taskBanner: makeSpeakingBanner() }))}
          onToggleCompose={() => state.update((prev) => ({ ...prev, taskBanner: makeQuietBatchBanner() }))}
          onChangeDraft={() => {}}
          onSubmitDraft={() => {}}
          onOpenSettings={() => viewMode.set("settings")}
          onOpenResponse={() => {}}
          onExitStage={() => {}}
        />
      </If>

      {/* Zero-footprint test drivers so screenshots stay 100% clean */}
      <Button
        testID="probe-theme-dark"
        onPress={() => setColorScheme("dark")}
        style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1, opacity: 0 }}
      />
      <Button
        testID="probe-theme-light"
        onPress={() => setColorScheme("light")}
        style={{ position: "absolute", left: 2, top: 0, width: 1, height: 1, opacity: 0 }}
      />
      <Button
        testID="probe-view-stage"
        onPress={() => viewMode.set("stage")}
        style={{ position: "absolute", left: 4, top: 0, width: 1, height: 1, opacity: 0 }}
      />
      <Button
        testID="probe-view-settings"
        onPress={() => viewMode.set("settings")}
        style={{ position: "absolute", left: 6, top: 0, width: 1, height: 1, opacity: 0 }}
      />
      <Button
        testID="probe-scenario-speaking"
        onPress={() => state.update((prev) => ({ ...prev, taskBanner: makeSpeakingBanner() }))}
        style={{ position: "absolute", left: 8, top: 0, width: 1, height: 1, opacity: 0 }}
      />
      <Button
        testID="probe-scenario-batch-quiet"
        onPress={() => state.update((prev) => ({ ...prev, taskBanner: makeQuietBatchBanner() }))}
        style={{ position: "absolute", left: 10, top: 0, width: 1, height: 1, opacity: 0 }}
      />
    </View>
  );
}

mount(OrcaNotificationProbe);

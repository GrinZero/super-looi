import { t } from "./i18n";
import { appInfo, computed, effect, host, mount, signal, View } from "nsh";
import { BackHandler } from "nsh/mobile";
import { createAppStore } from "./store";
import { listSelectableTierModels } from "./store-models";
import {
  ResponsePanel,
  setDisplayCutoutInsets,
  ToastDiagnosticDialog,
} from "./ui/Controls";
import { developmentHost } from "./generated/looi-ui-shared.js";
import { DeveloperToolsView } from "./ui/DeveloperToolsView";
import { GlobalInteractionModal } from "./ui/GlobalInteractionModal";
import { PluginPermissionPanel } from "./ui/PluginPermissionPanel";
import { ManagementShell } from "./ui/ManagementShell";
import { RetainedPage } from "./ui/RetainedPage";
import { MorphableStage } from "./ui/stage/MorphableStage";

function App() {
  const store = createAppStore();
  const development = developmentHost || appInfo().development;
  const debugPage = signal<"home" | "registry" | null>(null);
  const backFromDebug = () => debugPage.set(debugPage() === "registry" ? "home" : null);
  const compose = signal(false),
    draft = signal("");
  const responseOpen = signal(false);
  const responsePreferVoice = signal(false);
  const inspectedToastText = signal("");

  const openResponsePanel = (preferVoice = false) => {
    responsePreferVoice.set(preferVoice);
    responseOpen.set(true);
  };

  const openCompose = (open: boolean) => {
    if (open) store.intelligentUi.close("compose_open");
    compose.set(open);
  };
  const openDebugTools = () => {
    store.intelligentUi.close("debug_open");
    debugPage.set("home");
  };

  BackHandler.on("press", () => {
    if (debugPage()) {
      backFromDebug();
      return true;
    }
    if (store.activeSpace() === "face" && compose()) {
      compose.set(false);
      return true;
    }
    return store.goBack();
  });

  const missingCutout = signal({ left: 0, right: 0 });
  host.on<{ left: number; right: number }>("super-looi/display-cutout", (insets) => {
    if (missingCutout().left !== insets.left || missingCutout().right !== insets.right) {
      missingCutout.set(insets);
      setDisplayCutoutInsets(insets);
    }
  });

  const responseText = () => {
    const voice = store.voiceState();
    const inActiveVoice =
      voice.purpose !== "preview" &&
      ["connecting", "listening", "speaking"].includes(voice.phase);
    if (inActiveVoice) {
      if (voice.transcript) return voice.transcript;
      const history = store.voiceConversationMessages();
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]?.role === "assistant" && history[i]?.content) {
          return history[i]!.content;
        }
      }
      const lastTurn = history[history.length - 1];
      if (lastTurn?.content) return lastTurn.content;
    }
    return store.message();
  };

  let lastComposeNonce = 0;
  effect(() => {
    const nonce = store.composeRequestNonce();
    if (nonce > lastComposeNonce) {
      lastComposeNonce = nonce;
      openCompose(true);
    }
  });

  const inFace = computed(() => store.activeSpace() === "face");
  const selectableTierModels = computed(() => listSelectableTierModels(store.llm()));

  const toggleLiveVoice = () => {
    store.dismissWakeGuide();
    if (!store.ready()) return;
    const phase = store.voiceState().phase;
    if (phase === "speaking") {
      store.interruptVoice();
      return;
    }
    if (phase === "listening" || phase === "connecting") {
      store.stopVoice();
      return;
    }
    if (store.voiceConfigured()) {
      void store.startVoice();
      return;
    }
    store.openSpace("voice");
  };

  const send = () => {
    const text = draft().trim();
    if (!text || store.foregroundBusy() || !store.ready()) return;
    if (store.intelligentUi.hasActiveSession()) {
      store.intelligentUi.close("follow_up_send");
    }
    draft.set("");
    compose.set(false);
    void store.send(text);
  };

  const stopOrSteer = (guidance?: string) => {
    if (!store.ready()) return;
    const trimmed = guidance?.trim();
    if (trimmed) {
      const tasks = store.activeTasks();
      const target =
        tasks.find((item) => item.lane === "foreground" || item.lane !== "schedule") ??
        tasks[0];
      draft.set("");
      if (target) {
        void store.steerTask(target.id, trimmed);
      } else {
        compose.set(false);
        void store.send(trimmed);
      }
      return;
    }
    store.stop();
  };

  const composePlaceholder = computed(() =>
    development ? t("askLooiEgListFilesOrWrite") : t("stageComposePlaceholderSmart"),
  );

  const settingsHasAttention = computed(
    () =>
      store.pendingScheduleInteractionCount() > 0 ||
      store.availablePluginUpdateCount() > 0 ||
      store.hasAppUpdateNotice() ||
      store.workItems().some((item) => item.state === "needs_user") ||
      store.scheduleRules().some((rule) => rule.state === "unconfirmed"),
  );

  const inspectToast = (text: string) => {
    if (!text) return;
    inspectedToastText.set(text);
    store.clearToast();
  };

  return (
    <View class={inFace() ? "flex-1 bg-stage-bg" : "flex-1 bg-background"}>
      <View class="flex-1 min-h-0" style={{ display: debugPage() ? "none" : "flex" }}>
        <RetainedPage active={inFace()}>
          <MorphableStage
            active={inFace() && debugPage() === null}
            ready={store.ready()}
            busy={store.foregroundBusy()}
            cutoutInsets={missingCutout()}
            faceState={store.face()}
            statusText={store.status()}
            toastText={store.stageToast()}
            toastItem={store.faceToastItem()}
            onInspectToast={() => inspectToast(store.activeToastDetail())}
            voiceState={store.voiceState()}
            mediaPlayback={store.mediaPlayback()}
            onMediaControl={store.dispatchMediaControl}
            voiceConfigured={store.voiceConfigured()}
            voiceAudioLevel={store.voiceAudioLevel()}
            voiceProviderLabel={store.voiceProviderLabel()}
            wakeGuideDismissed={store.wakeGuideDismissed()}
            responseText={responseText()}
            messageTone={store.messageTone()}
            onRetryResponse={
              store.lastSentPrompt() ? () => store.retryLastPrompt() : undefined
            }
            composeOpen={compose()}
            composeDraft={draft()}
            composePlaceholder={composePlaceholder()}
            llmConfigured={Boolean(store.llm().active)}
            onOpenConfigureModel={() => {
              compose.set(false);
              store.openModelConnections();
            }}
            onStopOrSteer={stopOrSteer}
            onCloseCompose={() => compose.set(false)}
            settingsHasAttention={settingsHasAttention()}
            bootFailed={store.bootState() === "failed"}
            bootError={store.bootError()}
            onRetryBootstrap={() => store.retryBootstrap()}
            modelOverrideOptions={selectableTierModels()}
            turnModelOverride={store.turnModelOverride()}
            onSelectTurnModelOverride={(binding) => store.setTurnModelOverride(binding)}
            activeStage={store.activeStage()}
            intelligentUi={store.intelligentUi}
            resumableStage={store.resumableStage()}
            activeTasks={store.activeTasks()}
            onInspectActiveTask={(taskId) => store.openActiveTask(taskId)}
            getPluginViewContext={(id) => store.pluginViewContext(id)}
            onToggleVoice={toggleLiveVoice}
            onToggleCompose={() => openCompose(!compose())}
            onChangeDraft={(value) => draft.set(value)}
            onSubmitDraft={send}
            onOpenAgentTools={development ? openDebugTools : undefined}
            onOpenSettings={() => store.openSpace("models")}
            onOpenResponse={() => openResponsePanel(false)}
            onExitStage={(id) => store.exitPluginStage(id)}
            onResumeStage={(id) => {
              void store.resumePluginStage(id);
            }}
            registerBackInterceptor={(fn) => store.registerStageBackInterceptor(fn)}
            onReportStageCrash={(id, slot, error) =>
              store.reportPluginStageCrash(id, slot, error)
            }
          />
        </RetainedPage>
        <RetainedPage active={!inFace()}>
          <ManagementShell
            store={store}
            cutoutInsets={missingCutout()}
            onInspectToast={() => inspectToast(store.activeToastDetail())}
            onOpenVoiceTranscript={() => openResponsePanel(true)}
          />
        </RetainedPage>
      </View>

      <If when={development && debugPage() !== null}>
        <DeveloperToolsView
          cutoutInsets={missingCutout()}
          store={store}
          page={debugPage() ?? "home"}
          onOpenRegistry={() => debugPage.set("registry")}
          onBack={backFromDebug}
        />
      </If>

      <PluginPermissionPanel
        request={store.interaction() || responseOpen() ? undefined : store.activePermissionPrompt()}
        locale={store.effectiveLocale()}
        onClose={() => {
          const prompt = store.activePermissionPrompt();
          if (prompt) store.setPermissionDismissed(prompt.pluginId, prompt.key, true);
        }}
      />

      <ResponsePanel
        open={responseOpen()}
        text={responseText()}
        voiceMessages={store.voiceConversationMessages()}
        voiceState={store.voiceState()}
        preferVoiceTranscript={responsePreferVoice()}
        onClose={() => responseOpen.set(false)}
        onFollowUp={() => {
          if (store.activeSpace() !== "face") store.openSpace("face");
          openCompose(true);
        }}
      />

      <ToastDiagnosticDialog
        open={Boolean(inspectedToastText())}
        text={inspectedToastText()}
        onClose={() => inspectedToastText.set("")}
      />

      <GlobalInteractionModal store={store} />
    </View>
  );
}
mount(App);

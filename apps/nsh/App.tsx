import { t } from "./i18n";
import { appInfo, computed, effect, host, mount, signal, Text, View } from "nsh";
import { BackHandler } from "nsh/mobile";
import { createAppStore } from "./store";
import { listSelectableTierModels } from "./store-models";
import { ActionButton, Panel, ResponsePanel, TextField } from "./ui/Controls";
import { developmentHost } from "./generated/looi-ui-shared.js";
import { DeveloperToolsView } from "./ui/DeveloperToolsView";
import { PluginPermissionPanel } from "./ui/PluginPermissionPanel";
import { ManagementShell } from "./ui/ManagementShell";
import { RetainedPage } from "./ui/RetainedPage";
import { MorphableStage } from "./ui/stage/MorphableStage";

function App() {
  const store = createAppStore();
  const development = developmentHost || appInfo().development;
  const debugPage = signal<"home" | "registry" | null>(null);
  const backFromDebug = () => debugPage.set(debugPage() === "registry" ? "home" : null);
  BackHandler.on("press", () => {
    if (!debugPage()) return store.goBack();
    backFromDebug();
    return true;
  });
  const missingCutout = signal({ left: 0, right: 0 });
  host.on<{ left: number; right: number }>("super-looi/display-cutout", (insets) => {
    if (missingCutout().left !== insets.left || missingCutout().right !== insets.right)
      missingCutout.set(insets);
  });
  const compose = signal(false),
    draft = signal("");
  const questionAnswers = signal<Record<string, string>>({});
  const responseOpen = signal(false);

  const responseText = () =>
    ["listening", "speaking"].includes(store.voiceState().phase) &&
    store.voiceState().transcript
      ? store.voiceState().transcript
      : store.message();

  const approvalLabel = () => {
    const details = store.interaction()?.details;
    if (typeof details?.title === "string") return details.title;
    switch (details?.toolName) {
      case "edit":
      case "write":
      case "write_file":
        return details.willOverwrite ? t("overwriteFile") : t("createFile");
      case "read":
      case "read_file":
        return t("readFile");
      case "bash":
        return t("runALocalShellCommand");
      default:
        return t("executeAction", { action: String(details?.toolName ?? t("localAction")) });
    }
  };

  const questions = () => {
    const value = store.interaction()?.details.questions;
    return Array.isArray(value)
      ? value.filter(
          (
            item,
          ): item is {
            id: string;
            question: string;
            options?: Array<{ label: string }>;
          } =>
            Boolean(
              item &&
                typeof item.id === "string" &&
                typeof item.question === "string",
            ),
        )
      : [];
  };

  effect(() => {
    store.interaction()?.taskId;
    store.interaction()?.id;
    questionAnswers.set({});
  });

  let lastComposeNonce = 0;
  effect(() => {
    const nonce = store.composeRequestNonce();
    if (nonce > lastComposeNonce) {
      lastComposeNonce = nonce;
      compose.set(true);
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
    draft.set("");
    compose.set(false);
    void store.send(text);
  };

  return (
    <View
      class={
        inFace()
          ? "flex-1 bg-stage-bg"
          : "flex-1 bg-background"
      }
    >
      <View class="flex-1 min-h-0" style={{ display: debugPage() ? "none" : "flex" }}>
      <RetainedPage active={inFace()}>
        <MorphableStage
          active={inFace() && debugPage() === null}
          ready={store.ready()}
          busy={store.foregroundBusy()}
          cutoutInsets={missingCutout()}
          faceState={store.face()}
          statusText={store.status()}
          toastText={store.toast()}
          voiceState={store.voiceState()}
          voiceAudioLevel={store.voiceAudioLevel()}
          voiceProviderLabel={store.voiceProviderLabel()}
          wakeGuideDismissed={store.wakeGuideDismissed()}
          responseText={responseText()}
          composeOpen={compose()}
          composeDraft={draft()}
          modelOverrideOptions={selectableTierModels()}
          turnModelOverride={store.turnModelOverride()}
          onSelectTurnModelOverride={(binding) => store.setTurnModelOverride(binding)}
          activeStage={store.activeStage()}
          resumableStage={store.resumableStage()}
          activeTasks={store.activeTasks()}
          onInspectActiveTask={(taskId) => store.openActiveTask(taskId)}
          getPluginViewContext={(id) => store.pluginViewContext(id)}
          onToggleVoice={toggleLiveVoice}
          onToggleCompose={() => compose.set(!compose())}
          onChangeDraft={(value) => draft.set(value)}
          onSubmitDraft={send}
          onOpenAgentTools={development ? () => debugPage.set("home") : undefined}
          onOpenSettings={() => store.openSpace("models")}
          onOpenResponse={() => responseOpen.set(true)}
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
        />
      </RetainedPage>

      </View>

      <If when={development && debugPage() !== null}>
        <DeveloperToolsView cutoutInsets={missingCutout()} store={store} page={debugPage() ?? "home"}
          onOpenRegistry={() => debugPage.set("registry")} onBack={backFromDebug} />
      </If>

      <PluginPermissionPanel
        request={store.interaction() || responseOpen() ? undefined : store.activePermissionPrompt()}
        locale={store.effectiveLocale()}
        onClose={() => {
          const prompt = store.activePermissionPrompt();
          if (prompt) store.setPermissionDismissed(prompt.pluginId, prompt.key, true);
        }}
      />
      {/* Global View Response Modal */}
      <ResponsePanel
        open={responseOpen()}
        text={responseText()}
        onClose={() => responseOpen.set(false)}
      />

      {/* Global Interactive Security & Question Modal */}
      <Panel
        open={Boolean(store.interaction())}
        title={
          store.interaction()?.kind === "approval"
            ? t("allowThisAction")
            : t("looiNeedsYourAnswer")
        }
        dismissible={false}
        onClose={() => {
          void store.cancelInteractionTask(store.interaction());
        }}
      >
        <If
          when={
            store.interaction()?.source === "schedule" ||
            store.interactionQueueCount() > 1
          }
        >
          <View class="flex-row items-center justify-between gap-2 pb-1">
            <View
              testID="interaction-attribution"
              class={`rounded-full px-2.5 py-1 ${
                store.interaction()?.source === "schedule"
                  ? "bg-warning/15"
                  : "bg-secondary"
              }`}
            >
              <Text
                class={`text-xs font-medium ${
                  store.interaction()?.source === "schedule"
                    ? "text-warning"
                    : "text-secondary-foreground"
                }`}
              >
                {store.interaction()?.source === "schedule"
                  ? t("scheduleInteractionAttribution", {
                      title: store.interaction()?.ruleTitle ?? t("scheduleUntitledRule"),
                    })
                  : t("foregroundTaskLabel")}
              </Text>
            </View>
            <If when={store.interactionQueueCount() > 1}>
              <View
                testID="interaction-queue-badge"
                class="rounded-full bg-muted px-2.5 py-1"
              >
                <Text
                  class="text-xs font-medium text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`1 / ${store.interactionQueueCount()}`}
                </Text>
              </View>
            </If>
          </View>
        </If>
        <If
          when={store.interaction()?.kind === "approval"}
          else={
            <View>
              <View class="gap-4">
                <Each of={questions()} key={(question) => question.id}>
                  {(question) => (
                    <View class="gap-2">
                      <TextField
                        label={question().question}
                        value={questionAnswers()[question().id] ?? ""}
                        onChange={(value) =>
                          questionAnswers.update((previous) => ({
                            ...previous,
                            [question().id]: value,
                          }))
                        }
                      />
                      <If when={question().options?.length}>
                        <Text class="text-muted-foreground text-sm">
                          {question()
                            .options?.map((option) => option.label)
                            .join(" / ")}
                        </Text>
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </View>
          }
        >
          <Text class="text-foreground text-lg font-semibold">
            {approvalLabel()}
          </Text>
          <Text class="text-foreground text-base">
            {String(
              store.interaction()?.details.command ??
                store.interaction()?.details.message ??
                store.interaction()?.details.path ??
                store.interaction()?.details.toolName ??
                t("localAction"),
            )}
          </Text>
          <If when={store.interaction()?.details.operation === "write"}>
            <Text class="text-muted-foreground text-sm">{t("contentToWrite")}</Text>
            <View class="rounded-xl bg-background p-3" selectable={true}>
              <Text class="text-foreground text-sm font-mono">
                {String(store.interaction()?.details.content ?? "")}
              </Text>
            </View>
          </If>
          <Text class="text-muted-foreground text-sm">
            {t("allowThisActionOnceYouCanDecline")}</Text>
        </If>
        <View class="flex-row justify-end gap-3 pt-2">
          <ActionButton
            label={
              store.interaction()?.kind === "approval" ? t("decline") : t("stopTask")
            }
            onPress={() => {
              const current = store.interaction();
              if (!current) return;
              if (current.kind === "approval") store.approve(false, current);
              else void store.cancelInteractionTask(current);
            }}
          />
          <ActionButton
            label={
              store.interaction()?.kind === "approval" ? t("allowOnce") : t("submitAnswer")
            }
            kind="primary"
            disabled={
              store.interaction()?.kind === "question" &&
              (!questions().length ||
                questions().some(
                  (question) => !questionAnswers()[question.id]?.trim(),
                ))
            }
            onPress={() => {
              const current = store.interaction();
              if (!current) return;
              if (current.kind === "approval") store.approve(true, current);
              else
                store.answer(
                  questions().map((question) => ({
                    id: question.id,
                    selected: [],
                    custom: questionAnswers()[question.id],
                  })),
                  current,
                );
            }}
          />
        </View>
      </Panel>
    </View>
  );
}
mount(App);

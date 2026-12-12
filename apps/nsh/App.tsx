import { t } from "./i18n";
import { appInfo, computed, effect, host, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { createAppStore } from "./store";
import { listSelectableTierModels } from "./store-models";
import {
  ActionButton,
  Panel,
  ResponsePanel,
  setDisplayCutoutInsets,
  TextField,
  ToastDiagnosticDialog,
  UiIcon,
} from "./ui/Controls";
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
    if (missingCutout().left !== insets.left || missingCutout().right !== insets.right) {
      missingCutout.set(insets);
      setDisplayCutoutInsets(insets);
    }
  });
  const compose = signal(false),
    draft = signal("");
  const questionAnswers = signal<Record<string, string>>({});
  const questionSelected = signal<Record<string, string[]>>({});
  const responseOpen = signal(false);
  const inspectedToastText = signal("");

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
            multiSelect?: boolean;
            options?: Array<{ label: string; description?: string }>;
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
    questionSelected.set({});
  });

  const toggleQuestionOption = (questionId: string, label: string, multiSelect?: boolean) => {
    questionSelected.update((prev) => {
      const current = prev[questionId] ?? [];
      const exists = current.includes(label);
      const next = multiSelect
        ? exists
          ? current.filter((item) => item !== label)
          : [...current, label]
        : exists
          ? []
          : [label];
      return { ...prev, [questionId]: next };
    });
  };

  const isQuestionAnswered = (questionId: string) => {
    const chosen = questionSelected()[questionId];
    if (chosen && chosen.length > 0) return true;
    return Boolean(questionAnswers()[questionId]?.trim());
  };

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
            onInspectToast={() => inspectToast(store.stageToast())}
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
            onInspectToast={() => inspectToast(store.managementToast())}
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
        onClose={() => responseOpen.set(false)}
      />

      <ToastDiagnosticDialog
        open={Boolean(inspectedToastText())}
        text={inspectedToastText()}
        onClose={() => inspectedToastText.set("")}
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
        footer={
          <View class="flex-row justify-end gap-2.5">
            <ActionButton
              compact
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
              compact
              label={
                store.interaction()?.kind === "approval" ? t("allowOnce") : t("submitAnswer")
              }
              kind="primary"
              disabled={
                store.interaction()?.kind === "question" &&
                (!questions().length ||
                  questions().some((question) => !isQuestionAnswered(question.id)))
              }
              onPress={() => {
                const current = store.interaction();
                if (!current) return;
                if (current.kind === "approval") store.approve(true, current);
                else
                  store.answer(
                    questions().map((question) => {
                      const customText = questionAnswers()[question.id]?.trim();
                      return {
                        id: question.id,
                        selected: questionSelected()[question.id] ?? [],
                        ...(customText ? { custom: customText } : {}),
                      };
                    }),
                    current,
                  );
              }}
            />
          </View>
        }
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
                  ? "bg-warning-bg border border-warning-border"
                  : "bg-secondary border border-border"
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
            <View class="gap-4">
              <Each of={questions()} key={(question) => question.id}>
                {(question) => (
                  <View class="gap-2.5">
                    <Text class="text-foreground text-sm font-semibold">
                      {question().question}
                    </Text>
                    <If when={Boolean(question().options?.length)}>
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={question().options ?? []} key={(opt) => opt.label}>
                          {(opt) => {
                            const active = () =>
                              (questionSelected()[question().id] ?? []).includes(opt().label);
                            return (
                              <Button
                                testID={`question-option-${question().id}-${opt().label}`}
                                selected={active()}
                                accessibilityLabel={opt().label}
                                onPress={() =>
                                  toggleQuestionOption(
                                    question().id,
                                    opt().label,
                                    question().multiSelect,
                                  )
                                }
                                class={
                                  active()
                                    ? "min-h-11 px-3.5 py-2 rounded-xl border border-ring bg-accent flex-row items-center gap-2 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                                    : "min-h-11 px-3.5 py-2 rounded-xl border border-border bg-card flex-row items-center gap-2 hover:bg-muted transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                                }
                              >
                                <If when={active()}>
                                  <UiIcon name="check" size={13} tone="foreground" strokeWidth={2.4} />
                                </If>
                                <View class="gap-0.5">
                                  <Text
                                    class={
                                      active()
                                        ? "text-foreground text-xs font-semibold"
                                        : "text-foreground text-xs font-medium"
                                    }
                                  >
                                    {opt().label}
                                  </Text>
                                  <If when={Boolean(opt().description)}>
                                    <Text class="text-muted-foreground text-xs">
                                      {opt().description}
                                    </Text>
                                  </If>
                                </View>
                              </Button>
                            );
                          }}
                        </Each>
                      </View>
                    </If>
                    <TextField
                      compact
                      accessibilityLabel={question().question}
                      placeholder={
                        question().options?.length
                          ? t("questionCustomPlaceholder")
                          : undefined
                      }
                      value={questionAnswers()[question().id] ?? ""}
                      onChange={(value) =>
                        questionAnswers.update((previous) => ({
                          ...previous,
                          [question().id]: value,
                        }))
                      }
                    />
                  </View>
                )}
              </Each>
            </View>
          }
        >
          <Text class="text-foreground text-base font-semibold">{approvalLabel()}</Text>
          <Text class="text-foreground text-sm">
            {String(
              store.interaction()?.details.command ??
                store.interaction()?.details.message ??
                store.interaction()?.details.path ??
                store.interaction()?.details.toolName ??
                t("localAction"),
            )}
          </Text>
          <If when={store.interaction()?.details.operation === "write"}>
            <Text class="text-muted-foreground text-xs">{t("contentToWrite")}</Text>
            <View class="rounded-xl border border-border bg-background p-3" selectable={true}>
              <Text class="text-foreground text-xs font-mono">
                {String(store.interaction()?.details.content ?? "")}
              </Text>
            </View>
          </If>
          <Text class="text-muted-foreground text-xs">
            {t("allowThisActionOnceYouCanDecline")}
          </Text>
        </If>
      </Panel>
    </View>
  );
}
mount(App);

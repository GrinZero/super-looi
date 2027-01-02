import { t } from "../i18n";
import { effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { createAppStore } from "../store";
import { ActionButton, Panel, TextField, UiIcon } from "./Controls";

/** Global interactive approval & question modal with monospace command preview and progressive custom input. */
export function GlobalInteractionModal(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const questionAnswers = signal<Record<string, string>>({});
  const questionSelected = signal<Record<string, string[]>>({});
  const questionCustomOpen = signal<Record<string, boolean>>({});

  const approvalLabel = () => {
    const details = props.store.interaction()?.details;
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
    const value = props.store.interaction()?.details.questions;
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
    void props.store.interaction()?.taskId;
    void props.store.interaction()?.id;
    questionAnswers.set({});
    questionSelected.set({});
    questionCustomOpen.set({});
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

  const submitCurrentQuestions = () => {
    const current = props.store.interaction();
    if (!current || current.kind !== "question") return;
    const list = questions();
    if (!list.length || list.some((q) => !isQuestionAnswered(q.id))) return;
    props.store.answer(
      list.map((question) => {
        const customText = questionAnswers()[question.id]?.trim();
        return {
          id: question.id,
          selected: questionSelected()[question.id] ?? [],
          ...(customText ? { custom: customText } : {}),
        };
      }),
      current,
    );
  };

  return (
    <Panel
      open={Boolean(props.store.interaction())}
      title={
        props.store.interaction()?.kind === "approval"
          ? t("allowThisAction")
          : t("looiNeedsYourAnswer")
      }
      dismissible={false}
      onClose={() => {
        void props.store.cancelInteractionTask(props.store.interaction());
      }}
      footer={
        <View class="flex-row items-center justify-between gap-2.5">
          <If when={props.store.interaction()?.kind === "approval"} else={<View />}>
            <ActionButton
              compact
              kind="danger"
              testID="interaction-stop-task"
              label={t("stageApprovalStopTask")}
              onPress={() => {
                const current = props.store.interaction();
                if (current) void props.store.cancelInteractionTask(current);
              }}
            />
          </If>
          <View class="flex-row justify-end gap-2.5">
            <ActionButton
              compact
              label={
                props.store.interaction()?.kind === "approval" ? t("decline") : t("stopTask")
              }
              onPress={() => {
                const current = props.store.interaction();
                if (!current) return;
                if (current.kind === "approval") props.store.approve(false, current);
                else void props.store.cancelInteractionTask(current);
              }}
            />
            <ActionButton
              compact
              label={
                props.store.interaction()?.kind === "approval" ? t("allowOnce") : t("submitAnswer")
              }
              kind="primary"
              disabled={
                props.store.interaction()?.kind === "question" &&
                (!questions().length ||
                  questions().some((question) => !isQuestionAnswered(question.id)))
              }
              onPress={() => {
                const current = props.store.interaction();
                if (!current) return;
                if (current.kind === "approval") props.store.approve(true, current);
                else submitCurrentQuestions();
              }}
            />
          </View>
        </View>
      }
    >
      <If
        when={
          props.store.interaction()?.source === "schedule" ||
          props.store.interactionQueueCount() > 1
        }
      >
        <View class="flex-row items-center justify-between gap-2 pb-1">
          <View
            testID="interaction-attribution"
            class={`rounded-full px-2.5 py-1 ${
              props.store.interaction()?.source === "schedule"
                ? "bg-warning-bg border border-warning-border"
                : "bg-secondary border border-border"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                props.store.interaction()?.source === "schedule"
                  ? "text-warning"
                  : "text-secondary-foreground"
              }`}
            >
              {props.store.interaction()?.source === "schedule"
                ? t("scheduleInteractionAttribution", {
                    title: props.store.interaction()?.ruleTitle ?? t("scheduleUntitledRule"),
                  })
                : t("foregroundTaskLabel")}
            </Text>
          </View>
          <If when={props.store.interactionQueueCount() > 1}>
            <View testID="interaction-queue-badge" class="rounded-full bg-muted px-2.5 py-1">
              <Text
                class="text-xs font-medium text-muted-foreground"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`1 / ${props.store.interactionQueueCount()}`}
              </Text>
            </View>
          </If>
        </View>
      </If>
      <If
        when={props.store.interaction()?.kind === "approval"}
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
                  <If
                    when={
                      !question().options?.length ||
                      Boolean(questionCustomOpen()[question().id]) ||
                      Boolean(questionAnswers()[question().id])
                    }
                    else={
                      <View class="items-start">
                        <ActionButton
                          compact
                          kind="quiet"
                          testID={`question-custom-toggle-${question().id}`}
                          label={t("stageQuestionCustomToggle")}
                          onPress={() =>
                            questionCustomOpen.update((prev) => ({
                              ...prev,
                              [question().id]: true,
                            }))
                          }
                        />
                      </View>
                    }
                  >
                    <TextField
                      compact
                      accessibilityLabel={question().question}
                      placeholder={
                        question().options?.length
                          ? t("questionCustomPlaceholder")
                          : undefined
                      }
                      value={questionAnswers()[question().id] ?? ""}
                      onSubmit={submitCurrentQuestions}
                      onChange={(value) =>
                        questionAnswers.update((previous) => ({
                          ...previous,
                          [question().id]: value,
                        }))
                      }
                    />
                  </If>
                </View>
              )}
            </Each>
          </View>
        }
      >
        <Text class="text-foreground text-base font-semibold">{approvalLabel()}</Text>
        <View class="rounded-xl border border-border bg-background px-3 py-2" selectable={true}>
          <Text class="text-foreground text-xs font-mono">
            {String(
              props.store.interaction()?.details.command ??
                props.store.interaction()?.details.message ??
                props.store.interaction()?.details.path ??
                props.store.interaction()?.details.toolName ??
                t("localAction"),
            )}
          </Text>
        </View>
        <If when={props.store.interaction()?.details.operation === "write"}>
          <Text class="text-muted-foreground text-xs">{t("contentToWrite")}</Text>
          <View class="rounded-xl border border-border bg-background p-3" selectable={true}>
            <Text class="text-foreground text-xs font-mono">
              {String(props.store.interaction()?.details.content ?? "")}
            </Text>
          </View>
        </If>
      </If>
    </Panel>
  );
}

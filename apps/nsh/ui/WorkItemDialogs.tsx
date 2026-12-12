import { effect, signal, Text, View } from "nsh";
import type { WorkItem, WorkItemCriterion, WorkItemState } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import { ActionButton, AppDialog, SelectField, TextField } from "./Controls";
import { allowedWorkItemStates, workItemStateMeta } from "./work-item-view-model";

const CREATE_STATES: WorkItemState[] = [
  "todo",
  "in_progress",
  "waiting_cloud",
  "needs_user",
];

function stateLabel(state: WorkItemState): string {
  return t(workItemStateMeta(state).labelKey);
}

function mergeCriteriaLines(
  rawText: string,
  previous: readonly WorkItemCriterion[],
): Array<{ id?: string; text: string; done?: boolean; evidence?: string }> {
  const existingByText = new Map<string, WorkItemCriterion>();
  for (const criterion of previous) {
    existingByText.set(criterion.text.trim(), criterion);
  }
  return rawText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((text) => {
      const matched = existingByText.get(text);
      return matched
        ? { id: matched.id, text, done: matched.done, evidence: matched.evidence }
        : { text, done: false };
    });
}

/** Landscape two-column work-item editor modal built on unified cutout-safe AppDialog. */
export function WorkItemEditorDialog(props: {
  open: () => boolean;
  mode: () => "create" | "edit";
  initialItem?: () => WorkItem | undefined;
  onClose: () => void;
  onSubmit: (payload: {
    title: string;
    state: WorkItemState;
    nextAction: string;
    acceptanceCriteria: Array<{ id?: string; text: string; done?: boolean; evidence?: string }>;
  }) => void;
}) {
  const title = signal("");
  const state = signal<WorkItemState>("in_progress");
  const nextAction = signal("");
  const criteriaText = signal("");
  const errorMessage = signal("");

  effect(() => {
    if (!props.open()) return;
    errorMessage.set("");
    if (props.mode() === "edit") {
      const item = props.initialItem?.();
      title.set(item?.title ?? "");
      state.set(item?.state ?? "in_progress");
      nextAction.set(item?.nextAction ?? "");
      criteriaText.set((item?.acceptanceCriteria ?? []).map((c) => c.text).join("\n"));
    } else {
      title.set("");
      state.set("in_progress");
      nextAction.set("");
      criteriaText.set("");
    }
  });

  const submit = () => {
    const trimmedTitle = title().trim();
    if (!trimmedTitle) {
      errorMessage.set(t("workItemTitleRequired"));
      return;
    }
    const previous = props.mode() === "edit" ? props.initialItem?.()?.acceptanceCriteria ?? [] : [];
    try {
      props.onSubmit({
        title: trimmedTitle,
        state: state(),
        nextAction: nextAction().trim(),
        acceptanceCriteria: mergeCriteriaLines(criteriaText(), previous),
      });
      props.onClose();
    } catch (error) {
      errorMessage.set(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <AppDialog
      open={props.open()}
      title={t(props.mode() === "edit" ? "workItemEditTitle" : "workItemCreateTitle")}
      onClose={props.onClose}
      maxWidth={660}
      maxHeight={348}
      testID="work-item-dialog-heading"
      footer={
        <View class="flex-row justify-end gap-2">
          <ActionButton
            compact
            testID="work-item-dialog-cancel"
            label={t("cancel")}
            onPress={() => props.onClose()}
          />
          <ActionButton
            compact
            kind="primary"
            testID="work-item-dialog-save"
            label={t(props.mode() === "edit" ? "workItemSave" : "workItemCreateBtn")}
            onPress={() => submit()}
          />
        </View>
      }
    >
      <View class="flex-row items-start gap-4">
        <View class="flex-1 min-w-0 gap-2.5">
          <TextField
            testID="work-item-dialog-title"
            compact
            label={t("workItemTitleLabel")}
            value={title()}
            invalid={Boolean(errorMessage())}
            placeholder={t("workItemTitlePlaceholder")}
            onChange={(value) => {
              title.set(value);
              if (errorMessage()) errorMessage.set("");
            }}
          />

          <SelectField
            testID="work-item-dialog-state"
            compact
            label={t("workItemStateLabel")}
            value={state()}
            items={(
              props.mode() === "edit" && props.initialItem?.()
                ? allowedWorkItemStates(props.initialItem()!.state)
                : CREATE_STATES
            ).map((value) => ({ value, title: stateLabel(value) }))}
            onChange={(value) => state.set(value)}
          />

          <TextField
            testID="work-item-dialog-next-action"
            compact
            label={t("workItemNextActionLabel")}
            value={nextAction()}
            placeholder={t("workItemNextActionPlaceholder")}
            onChange={(value) => nextAction.set(value)}
          />
        </View>

        <View class="flex-1 min-w-0 gap-2.5">
          <TextField
            testID="work-item-dialog-criteria"
            compact
            multiline
            label={t("workItemCriteriaInputLabel")}
            value={criteriaText()}
            placeholder={t("workItemCriteriaInputPlaceholder")}
            onChange={(value) => criteriaText.set(value)}
          />

          <If when={Boolean(errorMessage())}>
            <View class="rounded-xl border border-destructive-border bg-destructive-bg px-3 py-2">
              <Text testID="work-item-dialog-error" class="text-destructive text-xs">
                {errorMessage()}
              </Text>
            </View>
          </If>
        </View>
      </View>
    </AppDialog>
  );
}

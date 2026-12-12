import { Clipboard, computed, effect, keyboardFrame, safeAreaInsets, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { WorkItem, WorkItemSessionRef, WorkItemState } from "../generated/looi-runtime.js";
import { formatDate, t } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton, CheckboxRow, IconButton, SelectField, UiIcon } from "./Controls";
import { PluginVectorIcon } from "./plugins/PluginVectorIcon";
import {
  allowedWorkItemStates,
  shortSessionId,
  workItemActivityKindLabelKey,
  workItemSessionKindLabelKey,
  workItemStateMeta,
} from "./work-item-view-model";

function stateOptions(currentState: WorkItemState) {
  return allowedWorkItemStates(currentState).map((value) => ({
    value,
    title: t(workItemStateMeta(value).labelKey),
  }));
}

function sessionActionHint(ref: WorkItemSessionRef): string {
  if (ref.kind === "agent_run") return t("workItemOpenTrace");
  if (ref.kind === "main_chat") return t("workItemSwitchChat");
  if (ref.url) return t("workItemOpenLink");
  if (ref.kind === "codex_cloud" || ref.kind === "agy_cloud") return t("workItemCopySessionId");
  return t("workItemOpenSession");
}

/** Right detail inspector & multi-turn control panel for the selected Work Item. */
export function WorkItemDetailPane(props: {
  store: ReturnType<typeof createAppStore>;
  item: () => WorkItem;
  wide: () => boolean;
  rightPadding: () => number;
  onEdit: () => void;
  onDelete: (item: WorkItem) => void;
}) {
  const insets = safeAreaInsets();
  const newCriterionText = signal("");
  const advanceInput = signal("");
  const expandedActivityId = signal<string | undefined>(undefined);

  let previousId: string | undefined;
  effect(() => {
    const id = props.item().id;
    if (previousId && previousId !== id) {
      newCriterionText.set("");
      advanceInput.set("");
      expandedActivityId.set(undefined);
    }
    previousId = id;
  });

  const current = () => props.item();
  const doneCount = computed(() =>
    current().acceptanceCriteria.filter((criterion) => criterion.done).length,
  );
  const totalCount = computed(() => current().acceptanceCriteria.length);
  const hasCloudSession = computed(() =>
    current().sessions.some(
      (session) => session.kind === "codex_cloud" || session.kind === "agy_cloud",
    ),
  );
  const uncheckedCount = computed(() =>
    current().acceptanceCriteria.filter((criterion) => !criterion.done).length,
  );
  const isClosedState = () =>
    current().state === "done" || current().state === "cancelled";

  const submitNewCriterion = () => {
    const text = newCriterionText().trim();
    if (!text) return;
    props.store.addWorkItemCriterion(current().id, text);
    newCriterionText.set("");
  };

  const submitAdvance = () => {
    const text = advanceInput().trim();
    advanceInput.set("");
    void props.store.advanceWorkItem(current().id, text);
  };

  return (
    <View class="flex-1 min-w-0 min-h-0 bg-card" style={{ paddingRight: props.rightPadding() }}>
      {/* Fixed Header */}
      <View class="px-4 py-2.5 border-b border-border gap-2 shrink-0">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <If when={!props.wide()}>
              <IconButton
                testID="work-item-detail-back"
                icon="back"
                label={t("back")}
                kind="outline"
                onPress={() => props.store.selectWorkItem(undefined)}
              />
            </If>
            <Text
              testID="work-item-detail-title"
              role="header"
              class="text-foreground text-base font-bold flex-1 min-w-0"
              style={{ numberOfLines: 2 }}
            >
              {current().title}
            </Text>
          </View>

          <View class="flex-row items-center gap-1.5 shrink-0">
            <SelectField
              testID="work-item-state-select"
              compact
              accessibilityLabel={t("workItemStateLabel")}
              value={current().state}
              items={stateOptions(current().state)}
              onChange={(nextState) => {
                if (nextState !== current().state) {
                  props.store.updateWorkItem(current().id, { state: nextState });
                }
              }}
            />
            <Menu
              offset={6}
              backdropClass="bg-backdrop"
              popupClass="min-w-40 rounded-xl border border-border bg-popover p-1 shadow-lg transition duration-150 motion-reduce:transition-none"
              popupStartingClass="opacity-0 scale-95 -translate-y-1"
              popupEndingClass="opacity-0 scale-95"
              popupStyle={props.wide() ? undefined : { marginRight: props.rightPadding() }}
              trigger={
                <View
                  testID="work-item-more-menu"
                  accessibilityLabel={t("workItemMenuLabel")}
                  class="w-11 h-11 rounded-xl border border-border bg-muted items-center justify-center hover:bg-accent active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <UiIcon name="moreHorizontal" size={18} tone="foreground" />
                </View>
              }
            >
              <MenuItem
                testID="work-item-menu-edit"
                class="min-h-11 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
                onSelect={props.onEdit}
              >
                <Text class="text-foreground text-sm font-medium">{t("workItemEditAction")}</Text>
              </MenuItem>
              <MenuSeparator class="my-1 h-px bg-border" />
              <MenuItem
                testID="work-item-menu-delete"
                class="min-h-11 rounded-lg px-3 justify-center hover:bg-muted focus-visible:bg-muted"
                onSelect={() => props.onDelete(current())}
              >
                <Text class="text-destructive text-sm font-semibold">{t("workItemDeleteAction")}</Text>
              </MenuItem>
            </Menu>
          </View>
        </View>

        <If when={Boolean(current().blocker) || current().state === "needs_user"}>
          <View
            testID="work-item-blocker-banner"
            class="rounded-xl border border-warning-border bg-warning-bg px-3 py-2 flex-row items-center justify-between gap-2.5"
          >
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-warning text-xs font-semibold">{t("workItemBlockerLabel")}</Text>
              <If when={Boolean(current().blocker || current().nextAction || current().summary)}>
                <Text class="text-foreground text-xs">
                  {current().blocker || current().nextAction || current().summary}
                </Text>
              </If>
            </View>
            <ActionButton
              compact
              kind="quiet"
              testID="work-item-resolve-blocker-btn"
              label={t("workItemResolveBlockerBtn")}
              onPress={() => {
                props.store.updateWorkItem(current().id, {
                  state: "in_progress",
                  blocker: null,
                });
              }}
            />
          </View>
        </If>
        <If when={current().state === "done" && uncheckedCount() > 0}>
          <Text class="text-muted-foreground text-xs">
            {t("workItemDoneCriteriaHint", { count: uncheckedCount() })}
          </Text>
        </If>
        <If
          when={
            !current().blocker &&
            current().state !== "needs_user" &&
            Boolean(current().nextAction || current().summary)
          }
        >
          <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 2 }}>
            {current().nextAction
              ? `${t("workItemNextActionPrefix")}${current().nextAction}`
              : current().summary}
          </Text>
        </If>
      </View>

      {/* Independent Scrollable Body */}
      <Scroll
        class="flex-1 min-h-0"
        contentClass="px-4 py-3 gap-4"
        contentStyle={{ paddingBottom: keyboardFrame().height > 0 ? 12 : 16 }}
      >
        {/* 1. Acceptance Criteria */}
        <View class="gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text role="header" class="text-foreground text-sm font-bold">
              {t("workItemCriteriaSection")}
            </Text>
            <Text
              testID="work-item-criteria-progress"
              class="text-muted-foreground text-xs font-medium"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {doneCount()}/{totalCount()}
            </Text>
          </View>

          <If
            when={totalCount() > 0}
            else={<Text class="text-muted-foreground text-xs">{t("workItemCriteriaEmpty")}</Text>}
          >
            <View class="gap-1">
              <Each of={current().acceptanceCriteria} key={(criterion) => criterion.id}>
                {(criterion) => (
                  <CheckboxRow
                    testID={`work-item-criterion-${criterion().id}`}
                    accessibilityLabel={`${criterion().text} · ${criterion().done ? t("workItemStateDone") : t("workItemStateTodo")}`}
                    label={criterion().text}
                    subtitle={criterion().evidence}
                    subtitleMono={true}
                    checked={criterion().done}
                    onChange={(nextDone) =>
                      props.store.toggleWorkItemCriterion(
                        current().id,
                        criterion().id,
                        nextDone,
                      )
                    }
                  />
                )}
              </Each>
            </View>
          </If>

          <View class="flex-row items-center gap-2 pt-0.5">
            <Input
              testID="work-item-add-criterion-input"
              accessibilityLabel={t("workItemAddCriterionPlaceholder")}
              value={newCriterionText()}
              placeholder={t("workItemAddCriterionPlaceholder")}
              onChange={(e) => newCriterionText.set(e.value)}
              onSubmit={submitNewCriterion}
              class="flex-1 min-h-11 rounded-xl border border-input bg-background px-3 text-foreground text-sm focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
            />
            <ActionButton
              compact
              testID="work-item-add-criterion-btn"
              label={t("workItemAddCriterionBtn")}
              disabled={!newCriterionText().trim()}
              onPress={submitNewCriterion}
            />
          </View>
        </View>

        <View class="h-px bg-border" />

        {/* 2. Linked Sessions */}
        <View class="gap-2">
          <Text role="header" class="text-foreground text-sm font-bold">
            {t("workItemSessionsSection")}
          </Text>
          <If
            when={current().sessions.length > 0}
            else={<Text class="text-muted-foreground text-xs">{t("workItemSessionsEmpty")}</Text>}
          >
            <View class="flex-row flex-wrap gap-2">
              <Each of={current().sessions} key={(session) => `${session.kind}:${session.id}`}>
                {(session) => (
                  <Button
                    testID={`work-item-session-${session().kind}-${session().id}`}
                    accessibilityLabel={`${t(workItemSessionKindLabelKey(session().kind))} ${session().label ?? session().id}`}
                    onPress={() => {
                      if (
                        (session().kind === "codex_cloud" || session().kind === "agy_cloud") &&
                        !session().url
                      ) {
                        void Clipboard.writeText(session().id).then(() =>
                          props.store.notify(t("workItemCopiedSessionId")),
                        );
                        return;
                      }
                      props.store.openLinkedSession(session());
                    }}
                    class="min-h-11 rounded-xl border border-border bg-muted px-3 py-1.5 flex-row items-center gap-2 hover:bg-accent active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PluginVectorIcon
                      name={
                        session().kind === "codex_cloud" || session().kind === "agy_cloud"
                          ? "cloud"
                          : "terminal"
                      }
                      tone="foreground"
                      size={14}
                    />
                    <View class="gap-0.5">
                      <Text class="text-foreground text-xs font-semibold">
                        {t(workItemSessionKindLabelKey(session().kind))}
                        {session().environmentName ? ` · ${session().environmentName}` : ""}
                      </Text>
                      <Text
                        class="text-muted-foreground text-xs font-mono"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {session().label
                          ? `${session().label} (${shortSessionId(session().id)})`
                          : shortSessionId(session().id)}
                      </Text>
                    </View>
                    <Text class="text-foreground text-xs font-medium pl-1">
                      {sessionActionHint(session())}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>

        <View class="h-px bg-border" />

        {/* 3. Agent Activity Log */}
        <View class="gap-2 pb-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text role="header" class="text-foreground text-sm font-bold">
              {t("workItemActivitiesSection")}
            </Text>
            <Text class="text-muted-foreground text-xs" style={{ fontVariant: ["tabular-nums"] }}>
              {current().activities.length}
            </Text>
          </View>
          <If
            when={current().activities.length > 0}
            else={
              <Text class="text-muted-foreground text-xs">{t("workItemActivitiesEmpty")}</Text>
            }
          >
            <View class="gap-2">
              <Each of={current().activities} key={(act) => act.id}>
                {(act) => {
                  const isExpanded = () => expandedActivityId() === act().id;
                  return (
                    <View
                      testID={`work-item-activity-${act().id}`}
                      class="border-b border-border pb-2 gap-1"
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="px-2 py-0.5 rounded-full bg-muted border border-border">
                          <Text class="text-muted-foreground text-xs font-medium">
                            {t(workItemActivityKindLabelKey(act().kind))}
                          </Text>
                        </View>
                        <Text
                          class="text-muted-foreground text-xs"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {formatDate(act().createdAt, {
                            month: "2-digit",
                            day: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </Text>
                      </View>
                      <Text class="text-foreground text-sm">{act().summary}</Text>
                      <If when={Boolean(act().detail)}>
                        <Button
                          testID={`work-item-activity-toggle-${act().id}`}
                          accessibilityLabel={`${act().summary} · ${t(isExpanded() ? "workItemLessDetails" : "workItemMoreDetails")}`}
                          onPress={() =>
                            expandedActivityId.set(isExpanded() ? undefined : act().id)
                          }
                          class="min-h-11 min-w-11 self-start justify-center rounded-lg px-2 focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <Text class="text-muted-foreground text-xs font-medium">
                            {t(isExpanded() ? "workItemLessDetails" : "workItemMoreDetails")}
                          </Text>
                        </Button>
                        <If when={isExpanded()}>
                          <View class="rounded-xl bg-muted border border-border px-3 py-2" selectable={true}>
                            <Text class="text-muted-foreground text-xs font-mono">
                              {act().detail}
                            </Text>
                          </View>
                        </If>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>

      {/* Fixed Bottom Advance Composer */}
      <View
        class="px-4 py-2 border-t border-border bg-card flex-row items-center gap-2 shrink-0"
        style={{
          paddingBottom: Math.max(10, insets().bottom, keyboardFrame().height),
        }}
      >
        <Input
          testID="work-item-advance-input"
          accessibilityLabel={t("workItemAdvancePlaceholder")}
          value={advanceInput()}
          placeholder={t("workItemAdvancePlaceholder")}
          onChange={(e) => advanceInput.set(e.value)}
          onSubmit={submitAdvance}
          class="flex-1 min-h-11 rounded-xl border border-input bg-background px-3.5 text-foreground text-sm focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
        />
        <If when={hasCloudSession()}>
          <IconButton
            testID="work-item-refresh-cloud"
            icon="refresh"
            label={t("workItemRefreshCloud")}
            kind="outline"
            busy={props.store.workItemBusy()}
            onPress={() => void props.store.refreshWorkItemCloudStatus(current().id)}
          />
        </If>
        <ActionButton
          compact
          kind="primary"
          testID="work-item-advance-btn"
          busy={props.store.workItemBusy()}
          disabled={props.store.busy() || props.store.workItemBusy()}
          label={
            advanceInput().trim()
              ? t("workItemSendAdvanceBtn")
              : isClosedState()
                ? t("workItemReopenAdvance")
                : t("workItemAdvanceBtn")
          }
          onPress={submitAdvance}
        />
      </View>
    </View>
  );
}

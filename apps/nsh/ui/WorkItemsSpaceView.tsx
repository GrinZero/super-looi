import { computed, effect, safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import type { WorkItem, WorkItemFilter, WorkItemSummary } from "../generated/looi-runtime.js";
import { formatDate, t } from "../i18n";
import type { createAppStore, TasksSubView } from "../store";
import { ActionButton, IconButton } from "./Controls";
import { ModelSegmentedTabs } from "./ModelPrimitives";
import {
  computeWorkItemCounts,
  filterWorkItems,
  workItemStateMeta,
} from "./work-item-view-model";
import { WorkItemDetailPane } from "./WorkItemDetailPane";
import { WorkItemEditorDialog } from "./WorkItemDialogs";

/** Top segmented bar shared by the Tasks workspace. */
export function TasksContextBar(props: { store: ReturnType<typeof createAppStore> }) {
  const counts = computed(() => computeWorkItemCounts(props.store.workItems()));
  const runningSessions = computed(() => props.store.activeTasks().length);
  const sessionsWaitingUser = computed(() =>
    props.store.activeTasks().some(
      (item) => item.state === "awaiting_approval" || item.state === "awaiting_input",
    ),
  );
  const tabs = () => [
    {
      value: "checklist" as const,
      label:
        counts().active > 0
          ? `${t("workItemsTab")} (${counts().active})`
          : t("workItemsTab"),
      testID: "tasks-tab-checklist",
    },
    {
      value: "sessions" as const,
      label:
        runningSessions() > 0
          ? `${t("taskSessionsTab")} (${runningSessions()})`
          : t("taskSessionsTab"),
      testID: "tasks-tab-sessions",
      showDot: runningSessions() > 0,
      ready: !sessionsWaitingUser(),
    },
    {
      value: "files" as const,
      label: t("workspaceFilesTab"),
      testID: "tasks-tab-files",
    },
  ];

  return (
    <View class="flex-1 min-w-0 h-11 flex-row items-center justify-between gap-2">
      <ModelSegmentedTabs
        accessibilityLabel={t("tasks")}
        value={props.store.tasksSubView()}
        items={tabs()}
        onChange={(value) => props.store.setTasksSubView(value as TasksSubView)}
      />
      <If
        when={props.store.tasksSubView() === "checklist"}
        else={
          <IconButton
            icon="refresh"
            label={t("refresh")}
            testID="refresh-tasks-btn"
            busy={
              props.store.tasksSubView() === "files"
                ? props.store.workspaceFiles.busy()
                : props.store.tasksSubView() === "sessions" &&
                  Boolean(props.store.taskHistoryLoading?.())
            }
            disabled={props.store.tasksSubView() === "sessions" && !props.store.ready()}
            onPress={() => {
              if (props.store.tasksSubView() === "files") {
                void props.store.workspaceFiles.refresh();
              } else {
                void props.store.refreshTasks(props.store.tasks().offset, { force: true });
              }
            }}
          />
        }
      >
        <ActionButton
          compact
          kind="quiet"
          testID="work-item-new-btn"
          label={t("workItemNew")}
          onPress={() => props.store.triggerCreateWorkItem()}
        />
      </If>
    </View>
  );
}

/** Landscape-first Work Item Checklist workspace (left filterable queue + right controllable inspector). */
export function WorkItemsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;
  const rightPadding = () => props.rightInset?.() ?? 0;

  const dialogOpen = signal(false);
  const dialogMode = signal<"create" | "edit">("create");

  let lastHandledCreateNonce = 0;
  effect(() => {
    const nonce = props.store.workItemCreateNonce();
    if (nonce > lastHandledCreateNonce) {
      lastHandledCreateNonce = nonce;
      dialogMode.set("create");
      dialogOpen.set(true);
    }
  });

  const allItems = () => props.store.workItems();
  const counts = computed(() => computeWorkItemCounts(allItems()));
  const visibleItems = computed(() => filterWorkItems(allItems(), props.store.workItemFilter()));
  const selected = () => props.store.selectedWorkItem();

  const handleDelete = (item: WorkItem) => {
    if (typeof props.store.deleteWorkItemWithUndo === "function") {
      props.store.deleteWorkItemWithUndo(item.id);
    } else {
      props.store.deleteWorkItem(item.id);
    }
  };

  const renderFilterChip = (filter: WorkItemFilter, label: string, count: () => number, warn = false) => {
    const active = () => props.store.workItemFilter() === filter;
    return (
      <Button
        testID={`work-item-filter-${filter}`}
        selected={active()}
        hitSlop={{ top: 4, bottom: 4 }}
        onPress={() => props.store.setWorkItemFilter(filter)}
        class={
          active()
            ? "min-h-9 px-2 rounded-xl bg-card border border-border flex-row items-center gap-1 shrink-0 transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
            : "min-h-9 px-2 rounded-xl bg-transparent border border-transparent flex-row items-center gap-1 shrink-0 hover:bg-muted transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        <If when={warn && count() > 0}>
          <View class="w-1.5 h-1.5 rounded-full bg-warning shrink-0" />
        </If>
        <Text
          class={
            active()
              ? "text-foreground text-xs font-semibold"
              : "text-muted-foreground text-xs font-medium"
          }
          style={{ numberOfLines: 1 }}
        >
          {label}
        </Text>
        <Text
          class={
            active()
              ? "text-foreground text-xs font-semibold"
              : "text-muted-foreground text-xs"
          }
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {count()}
        </Text>
      </Button>
    );
  };

  const renderRow = (item: () => WorkItemSummary) => {
    const isSelected = () => selected()?.id === item().id;
    const meta = () => workItemStateMeta(item().state);
    return (
      <Button
        testID={`work-item-row-${item().id}`}
        accessibilityLabel={`${item().title} · ${t(meta().labelKey)}`}
        selected={isSelected()}
        onPress={() => props.store.selectWorkItem(item().id)}
        class={
          isSelected()
            ? "w-full min-h-14 rounded-xl border border-border bg-card px-3 py-2.5 gap-1.5 transition-colors duration-120 motion-reduce:duration-0 focus-visible:ring-2 focus-visible:ring-ring"
            : "w-full min-h-14 rounded-xl border border-transparent px-3 py-2.5 gap-1.5 hover:bg-muted active:bg-accent transition-colors duration-120 motion-reduce:duration-0 focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
            <View class={`w-2 h-2 rounded-full shrink-0 ${meta().dotClass}`} />
            <Text class={`text-xs font-medium ${meta().textClass}`} style={{ numberOfLines: 1 }}>
              {t(meta().labelKey)}
            </Text>
          </View>
          <Text
            class="text-muted-foreground text-xs shrink-0"
            style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
          >
            {formatDate(item().updatedAt, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
          </Text>
        </View>

        <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 2 }}>
          {item().title}
        </Text>

        <If when={item().criteriaTotal > 0 || Boolean(item().blocker)}>
          <View class="flex-row items-center justify-between gap-2">
            <If when={item().criteriaTotal > 0}>
              <Text
                class="text-muted-foreground text-xs shrink-0"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {t("workItemCriteriaCount", {
                  done: item().criteriaDone,
                  total: item().criteriaTotal,
                })}
              </Text>
            </If>
            <If when={Boolean(item().blocker)}>
              <Text class="text-warning text-xs flex-1 text-right" style={{ numberOfLines: 1 }}>
                {item().blocker}
              </Text>
            </If>
          </View>
        </If>
      </Button>
    );
  };

  return (
    <View class="flex-1 flex-row min-h-0 min-w-0">
      <View
        class="flex-[4.2] min-w-0 min-h-0 flex-col bg-background border-r border-border overflow-hidden"
        style={{ display: wide() || !selected() ? "flex" : "none" }}
      >
        <View class="h-12 border-b border-border shrink-0 flex-row items-center overflow-hidden">
          <Scroll
            horizontal={true}
            scrollbar={false}
            class="flex-1 min-w-0 h-12"
            contentClass="px-2 flex-row items-center gap-0.5 h-12"
          >
            {renderFilterChip("all", t("workItemFilterAll"), () => counts().total)}
            {renderFilterChip("active", t("workItemFilterActive"), () => counts().active)}
            {renderFilterChip("needs_user", t("workItemFilterNeedsUser"), () => counts().needsUser, true)}
            {renderFilterChip("done", t("workItemFilterDone"), () => counts().done)}
          </Scroll>
        </View>

        <If
          when={visibleItems().length > 0}
          else={
            <If
              when={allItems().length > 0 && props.store.workItemFilter() !== "all"}
              else={
                <View testID="work-items-empty" class="flex-1 items-center justify-center px-5 gap-3">
                  <Text class="text-foreground text-sm font-semibold text-center">
                    {t("workItemEmptyTitle")}
                  </Text>
                  <Text class="text-muted-foreground text-xs text-center">
                    {t("workItemEmptyDesc")}
                  </Text>
                  <ActionButton
                    compact
                    kind="primary"
                    testID="work-items-empty-create"
                    label={t("workItemNew")}
                    onPress={() => {
                      dialogMode.set("create");
                      dialogOpen.set(true);
                    }}
                  />
                </View>
              }
            >
              <View testID="work-items-empty" class="flex-1 items-center justify-center px-5 gap-3">
                <Text class="text-foreground text-sm font-semibold text-center">
                  {t("workItemFilterEmptyTitle")}
                </Text>
                <Text class="text-muted-foreground text-xs text-center">
                  {t("workItemFilterEmptyHint")}
                </Text>
                <ActionButton
                  compact
                  kind="quiet"
                  testID="work-items-show-all-btn"
                  label={t("workItemShowAll")}
                  onPress={() => props.store.setWorkItemFilter("all")}
                />
              </View>
            </If>
          }
        >
          <Scroll
            class="flex-1 min-h-0"
            contentClass="p-2.5 gap-1"
            contentStyle={{ paddingBottom: Math.max(10, insets().bottom) }}
          >
            <Each of={visibleItems()} key={(item) => item.id}>
              {(item) => renderRow(item)}
            </Each>
          </Scroll>
        </If>
      </View>

      <If when={wide() || Boolean(selected())}>
        <View class="flex-[6.2] min-w-0 min-h-0 bg-card">
          <If
            when={Boolean(selected())}
            else={
              <View class="flex-1 items-center justify-center px-6" style={{ paddingRight: rightPadding() + 24 }}>
                <Text class="text-muted-foreground text-sm text-center">
                  {t("workItemSelectPrompt")}
                </Text>
              </View>
            }
          >
            <WorkItemDetailPane
              store={props.store}
              item={() => selected()!}
              wide={wide}
              rightPadding={rightPadding}
              onEdit={() => {
                dialogMode.set("edit");
                dialogOpen.set(true);
              }}
              onDelete={(item) => handleDelete(item)}
            />
          </If>
        </View>
      </If>

      <WorkItemEditorDialog
        open={() => dialogOpen()}
        mode={() => dialogMode()}
        initialItem={() => selected()}
        onClose={() => dialogOpen.set(false)}
        onSubmit={(payload) => {
          if (dialogMode() === "edit" && selected()) {
            const saved = props.store.updateWorkItem(selected()!.id, {
              title: payload.title,
              state: payload.state,
              nextAction: payload.nextAction || null,
              acceptanceCriteria: payload.acceptanceCriteria,
            });
            if (!saved) {
              throw new Error(props.store.toast() || t("workItemTitleRequired"));
            }
          } else {
            const created = props.store.createWorkItem({
              title: payload.title,
              state: payload.state,
              ...(payload.nextAction ? { nextAction: payload.nextAction } : {}),
              acceptanceCriteria: payload.acceptanceCriteria,
            });
            if (!created) {
              throw new Error(props.store.toast() || t("workItemTitleRequired"));
            }
          }
        }}
      />
    </View>
  );
}

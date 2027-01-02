import { computed, safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Input, Tab, Tabs, TextView } from "nsh/base";
import type { NativeTask } from "../generated/looi-runtime.js";
import { formatDate, t, translateMessage } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton, IconButton, LoadingIndicator } from "./Controls";
import { PluginVectorIcon } from "./plugins/PluginVectorIcon";
import { RetainedPage } from "./RetainedPage";
import { TaskLiveBanner } from "./TaskLiveBanner";
import { TaskReceipts } from "./TaskReceipts";
import { TaskShellOutput } from "./TaskShellOutput";
import { TaskModelUsageCard } from "./TaskModelUsageCard";
import { TaskRow, TaskStatus, taskStatus, taskTitle } from "./TaskSessionRow";
import { TaskTraceView } from "./TaskTraceView";
import { traceText } from "./task-trace-model";

type TaskStore = Pick<
  ReturnType<typeof createAppStore>,
  "task" | "tasks" | "inspectTask" | "closeTask" | "refreshTasks" | "shellOutput"
> &
  Partial<
    Pick<
      ReturnType<typeof createAppStore>,
      | "taskSearchQuery"
      | "setTaskSearchQuery"
      | "taskStatusFilter"
      | "setTaskStatusFilter"
      | "clearTaskFilters"
      | "taskHistoryLoading"
      | "taskHistoryError"
      | "copyTaskTrace"
      | "exportTaskTraceFile"
      | "cancelTaskById"
      | "steerTask"
      | "taskDetailLoading"
      | "send"
      | "backToFace"
      | "continueScheduledSession"
    >
  >;

const pageSize = 10;
const timestampStyle = { fontVariant: ["tabular-nums"] as ["tabular-nums"], numberOfLines: 1 };

const TASK_STATUS_FILTERS = [
  { id: "all", label: () => t("taskStatusFilterAll") },
  { id: "active", label: () => t("taskStatusFilterActive") },
  { id: "succeeded", label: () => t("completed") },
  { id: "failed", label: () => t("taskFailed") },
  { id: "cancelled", label: () => t("stopped") },
  { id: "needs_selection", label: () => t("taskNeedsSelection") },
  { id: "unknown", label: () => t("taskStatusFilterUnknown") },
] as const;

function TaskHistory(props: { store: TaskStore }) {
  const insets = safeAreaInsets();
  const page = () => props.store.tasks();
  const searchQuery = () => props.store.taskSearchQuery?.() ?? "";
  const statusFilter = () => props.store.taskStatusFilter?.() ?? "all";
  const isLoading = () => Boolean(props.store.taskHistoryLoading?.());
  const historyError = () => props.store.taskHistoryError?.() || "";
  const hasActiveFilters = () => Boolean(searchQuery().trim()) || statusFilter() !== "all";
  const retryHistory = () => {
    void props.store.refreshTasks(page().offset, { force: true });
  };
  const clearFilters = () => {
    if (props.store.clearTaskFilters) {
      props.store.clearTaskFilters();
    } else {
      props.store.setTaskSearchQuery?.("");
      props.store.setTaskStatusFilter?.("all");
    }
  };
  return (
    <View class="flex-1 min-w-0 min-h-0 bg-background">
      <View class="min-h-11 px-4 flex-row items-center justify-between gap-2 border-b border-border shrink-0">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {t("taskHistory")}
        </Text>
        <Text class="text-muted-foreground text-xs" style={timestampStyle}>
          {t("taskHistoryTotal", { count: page().total })}
        </Text>
      </View>
      <View class="px-2.5 py-2 gap-1.5 border-b border-border shrink-0">
        <View class="min-h-10 rounded-xl border border-input bg-card px-2.5 flex-row items-center gap-1.5">
          <PluginVectorIcon name="search" tone="muted" size={16} />
          <Input
            testID="task-search"
            accessibilityLabel={t("taskSearchPlaceholder")}
            value={searchQuery()}
            onChange={(e) => props.store.setTaskSearchQuery?.(e.value)}
            placeholder={t("taskSearchPlaceholder")}
            autoCorrect={false}
            autoCapitalize="none"
            maxLength={256}
            class="flex-1 min-w-0 min-h-10 text-foreground text-sm"
          />
          <If when={Boolean(searchQuery().trim())}>
            <Button
              testID="task-search-clear"
              hitSlop={6}
              onPress={() => props.store.setTaskSearchQuery?.("")}
              class="h-8 px-2.5 rounded-lg bg-muted items-center justify-center shrink-0 hover:bg-accent transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text class="text-muted-foreground text-xs font-medium">{t("taskClearSearch")}</Text>
            </Button>
          </If>
        </View>
        <View class="rounded-xl border border-border bg-muted overflow-hidden">
          <Scroll
            horizontal={true}
            scrollbar={false}
            class="w-full"
            contentClass="p-1 flex-row items-center gap-0.5"
          >
            <Each of={TASK_STATUS_FILTERS} key={(item) => item.id}>
              {(item) => (
                <Button
                  testID={`task-status-filter-${item().id}`}
                  selected={statusFilter() === item().id}
                  hitSlop={4}
                  onPress={() => props.store.setTaskStatusFilter?.(item().id)}
                  class={
                    statusFilter() === item().id
                      ? "min-h-9 px-2.5 rounded-lg border border-border bg-card items-center justify-center transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "min-h-9 px-2.5 rounded-lg border border-transparent items-center justify-center hover:bg-accent transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <Text
                    class={
                      statusFilter() === item().id
                        ? "text-foreground text-xs font-semibold"
                        : "text-muted-foreground text-xs font-medium"
                    }
                    style={{ numberOfLines: 1 }}
                  >
                    {item().label()}
                  </Text>
                </Button>
              )}
            </Each>
          </Scroll>
        </View>
      </View>
      <If
        when={page().items.length > 0}
        else={
          <If
            when={isLoading()}
            else={
              <If
                when={Boolean(historyError())}
                else={
                  <View class="flex-1 items-center justify-center px-5 gap-3">
                    <If
                      when={hasActiveFilters()}
                      else={
                        <>
                          <Text class="text-muted-foreground text-sm text-center">
                            {t("noTaskHistoryYet")}
                          </Text>
                          <If when={Boolean(props.store.backToFace)}>
                            <ActionButton
                              compact
                              kind="quiet"
                              testID="task-history-empty-start-chat"
                              label={t("taskEmptyStartChat")}
                              onPress={() => props.store.backToFace?.()}
                            />
                          </If>
                        </>
                      }
                    >
                      <Text class="text-muted-foreground text-sm text-center">
                        {t("taskHistoryNoMatches")}
                      </Text>
                      <ActionButton
                        compact
                        kind="quiet"
                        testID="task-history-clear-filters"
                        label={t("taskClearFilters")}
                        onPress={clearFilters}
                      />
                    </If>
                  </View>
                }
              >
                <View testID="task-history-error" class="flex-1 items-center justify-center px-5 gap-3">
                  <Text class="text-destructive text-sm text-center">
                    {translateMessage(historyError())}
                  </Text>
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="task-history-retry"
                    label={t("taskHistoryRetry")}
                    onPress={retryHistory}
                  />
                </View>
              </If>
            }
          >
            <View class="flex-1 items-center justify-center px-5">
              <LoadingIndicator testID="task-history-loading" label={t("taskHistoryLoading")} />
            </View>
          </If>
        }
      >
        <If when={Boolean(historyError())}>
          <View
            testID="task-history-error-banner"
            class="mx-2.5 mt-2 px-3 py-2 rounded-xl border border-destructive-border bg-destructive-bg flex-row items-center justify-between gap-2 shrink-0"
          >
            <Text class="flex-1 min-w-0 text-destructive text-xs">
              {translateMessage(historyError())}
            </Text>
            <ActionButton
              compact
              kind="quiet"
              testID="task-history-retry"
              label={t("taskHistoryRetry")}
              onPress={retryHistory}
            />
          </View>
        </If>
        <Each of={[page().offset]} key={(offset) => offset}>
          {() => (
            <Scroll
              class="flex-1 min-h-0"
              contentClass="px-2.5 py-2 gap-1.5"
              contentStyle={{ paddingBottom: Math.max(12, insets().bottom) }}
            >
              <Each of={page().items} key={(item) => item.id}>
                {(item) => (
                  <TaskRow
                    item={item()}
                    selected={props.store.task()?.id === item().id}
                    onPress={() => props.store.inspectTask(item().id)}
                  />
                )}
              </Each>
            </Scroll>
          )}
        </Each>
      </If>
      <If when={page().total > pageSize}>
        <View
          class="px-3 py-1.5 border-t border-border flex-row items-center justify-between gap-2 shrink-0"
          style={{ paddingBottom: Math.max(6, insets().bottom) }}
        >
          <IconButton
            testID="tasks-prev"
            icon="move_left"
            label={t("previous")}
            kind="outline"
            disabled={page().offset === 0}
            onPress={() => props.store.refreshTasks(Math.max(0, page().offset - pageSize))}
          />
          <Text class="text-muted-foreground text-xs" style={timestampStyle}>
            {t("taskPagePosition", {
              page: Math.floor(page().offset / pageSize) + 1,
              pages: Math.ceil(page().total / pageSize),
            })}
          </Text>
          <IconButton
            testID="tasks-next"
            icon="move_right"
            label={t("next")}
            kind="outline"
            disabled={page().offset + pageSize >= page().total}
            onPress={() => props.store.refreshTasks(page().offset + pageSize)}
          />
        </View>
      </If>
    </View>
  );
}

type TaskSection = "overview" | "activity" | "receipts";

function TaskInspector(props: {
  visible?: boolean;
  task: NativeTask;
  output: ReturnType<TaskStore["shellOutput"]>;
  rightInset?: () => number;
  onClose?: () => void;
  onCopyTrace?: TaskStore["copyTaskTrace"];
  onExportTraceFile?: TaskStore["exportTaskTraceFile"];
  onCancelTask?: TaskStore["cancelTaskById"];
  onSteerTask?: TaskStore["steerTask"];
  onRetryTask?: (prompt: string) => void;
}) {
  const insets = safeAreaInsets();
  const section = signal<TaskSection>("overview");
  const stopping = signal(false);
  const active = computed(() => taskStatus(props.task.state).active);
  const isCancelling = computed(() => stopping() || props.task.state === "cancelling");
  const receiptCount = () =>
    (props.task.result?.executions?.length ?? 0) +
    (props.task.result?.artifacts?.length ?? 0) +
    props.task.homeActions.length +
    (props.task.bodyActions?.length ?? 0) +
    Number(props.task.voiceToolCall?.output !== undefined);
  const commandOutput = () => {
    const output = props.output;
    if (!output || output.taskId !== props.task.id) return;
    const archived = props.task.result?.executions?.some(
      (receipt) => receipt.callId === output.callId,
    );
    return archived ? undefined : output;
  };
  const stopCurrentTask = async () => {
    if (!props.onCancelTask || isCancelling()) return;
    stopping.set(true);
    try {
      await props.onCancelTask(props.task.id);
    } finally {
      stopping.set(false);
    }
  };
  const sections = [
    { id: "overview", label: () => t("taskOverview") },
    { id: "activity", label: () => t("taskExecution") },
    { id: "receipts", label: () => t("taskReceipts") },
  ] as const;

  const contentPadStyle = () => ({
    paddingRight: (props.rightInset?.() ?? 0) + 16,
    paddingBottom: Math.max(16, insets().bottom + 8),
  });

  return (
    <View class="flex-1 min-h-0 min-w-0 bg-card">
      <View
        class="min-h-11 px-4 flex-row items-center gap-2 min-w-0 shrink-0"
        style={{ paddingRight: (props.rightInset?.() ?? 0) + 16 }}
      >
        <If when={Boolean(props.onClose)}>
          <IconButton
            testID="task-detail-close"
            label={t("back")}
            icon="back"
            onPress={() => props.onClose?.()}
          />
        </If>
        <Text
          class="text-foreground text-sm font-semibold flex-1 min-w-0"
          role="header"
          style={{ numberOfLines: 1 }}
        >
          {taskTitle(props.task)}
        </Text>
        <View class="px-2.5 py-0.5 rounded-full bg-muted border border-border shrink-0">
          <TaskStatus state={props.task.state} />
        </View>
        <If when={active() && Boolean(props.onCancelTask)}>
          <ActionButton
            compact={true}
            kind="danger"
            testID="task-stop-btn"
            busy={isCancelling()}
            disabled={isCancelling()}
            label={t(isCancelling() ? "taskLiveStoppingAction" : "taskLiveStopAction")}
            onPress={() => void stopCurrentTask()}
          />
        </If>
      </View>
      <Tabs
        class="flex-row px-4 border-b border-border shrink-0"
        indicatorClass="bottom-0 h-0.5 mx-1 bg-primary rounded-full"
      >
        <Each of={sections} key={(item) => item.id}>
          {(item) => (
            <Tab
              testID={`task-tab-${item().id}`}
              selected={section() === item().id}
              onPress={() => section.set(item().id)}
              class="group flex-1 min-w-0 min-h-11 px-1 border border-transparent rounded-t-lg flex-row items-center justify-center gap-1 hover:bg-muted active:bg-accent transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Text
                class="min-w-0 text-muted-foreground text-xs font-medium group-selected:text-foreground group-selected:font-semibold"
                style={{ numberOfLines: 1 }}
              >
                {item().label()}
              </Text>
              <If when={item().id === "receipts" && receiptCount() > 0}>
                <Text class="text-muted-foreground text-xs shrink-0" style={timestampStyle}>
                  {receiptCount()}
                </Text>
              </If>
            </Tab>
          )}
        </Each>
      </Tabs>
      <RetainedPage active={section() === "overview"}>
        <Scroll
          class="flex-1 min-h-0"
          contentClass="px-4 py-3 gap-4"
          contentStyle={contentPadStyle()}
        >
          <TaskLiveBanner
            visible={(props.visible ?? true) && section() === "overview"}
            task={props.task}
            output={commandOutput()}
            onSteer={props.onSteerTask}
          />
          <If when={Boolean(props.task.error)}>
            <View
              class="rounded-xl border border-destructive-border bg-destructive-bg px-3 py-2.5 gap-2"
              selectable={true}
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-destructive text-xs font-semibold" role="header">
                  {t("traceError")}
                </Text>
                <If when={Boolean(props.task.prompt && props.onRetryTask)}>
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="task-retry-btn"
                    label={t("taskRetryAction")}
                    onPress={() => props.onRetryTask?.(props.task.prompt)}
                  />
                </If>
              </View>
              <Text class="text-foreground text-sm">
                {translateMessage(props.task.error ?? "")}
              </Text>
            </View>
          </If>
          <If
            when={Boolean(props.task.result?.answer)}
            else={
              <If when={!props.task.error && !active() && !props.task.voiceToolCall}>
                <Text class="text-muted-foreground text-sm">{t("taskNoAnswer")}</Text>
              </If>
            }
          >
            <View class="gap-2 min-w-0">
              <Text class="text-foreground text-sm font-semibold" role="header">
                {t("taskAnswer")}
              </Text>
              <TextView
                class="text-foreground text-base"
                markdown={props.task.result?.answer}
                links="open"
                selectable={true}
              />
            </View>
          </If>
          <TaskModelUsageCard usage={props.task.modelUsage} />
          <View class="gap-2 border-t border-border pt-3 min-w-0">
            <Text class="text-foreground text-sm font-semibold" role="header">
              {t(props.task.voiceToolCall ? "traceInput" : "taskRequest")}
            </Text>
            <View selectable={true}>
              <Text
                class={
                  props.task.voiceToolCall
                    ? "text-foreground text-xs font-mono"
                    : "text-foreground text-sm"
                }
              >
                {props.task.voiceToolCall
                  ? traceText(props.task.voiceToolCall.input)
                  : props.task.prompt}
              </Text>
            </View>
          </View>
          <View class="flex-row items-center justify-between gap-2 border-t border-border pt-2.5 min-w-0" selectable={true}>
            <Text class="text-muted-foreground text-xs">
              {formatDate(props.task.updatedAt, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </Text>
          </View>
        </Scroll>
      </RetainedPage>
      <RetainedPage active={section() === "activity"}>
        <Scroll
          class="flex-1 min-h-0"
          contentClass="px-4 py-3 gap-4"
          contentStyle={contentPadStyle()}
        >
          <TaskShellOutput output={commandOutput()} taskId={props.task.id} live={active()} />
          <TaskTraceView
            task={props.task}
            onCopyTrace={props.onCopyTrace}
            onExportTraceFile={props.onExportTraceFile}
          />
        </Scroll>
      </RetainedPage>
      <RetainedPage active={section() === "receipts"}>
        <Scroll
          class="flex-1 min-h-0"
          contentClass="px-4 py-3 gap-3"
          contentStyle={contentPadStyle()}
        >
          <TaskReceipts task={props.task} count={receiptCount()} />
        </Scroll>
      </RetainedPage>
    </View>
  );
}

/** Edge-to-edge master-detail Sessions view aligned seamlessly with WorkItemsSpaceView (3.8 / 6.2 split). */
export function TasksSpaceView(props: {
  active?: boolean;
  store: TaskStore;
  rightInset?: () => number;
}) {
  const wide = () => windowSize().width >= 600;
  const currentTask = () => props.store.task();
  const retryTask = props.store.send
    ? (prompt: string) => {
        props.store.backToFace?.();
        void props.store.send?.(prompt);
      }
    : undefined;
  const loadingDetail = () => Boolean(props.store.taskDetailLoading?.());

  const selected = computed(() => {
    const task = currentTask();
    return task ? [task] : [];
  });

  return (
    <If
      when={wide()}
      else={
        <View class="flex-1 min-h-0 min-w-0 bg-background">
          <If
            when={Boolean(currentTask())}
            else={
              <If
                when={loadingDetail()}
                else={<TaskHistory store={props.store} />}
              >
                <View class="flex-1 items-center justify-center px-6">
                  <LoadingIndicator testID="task-detail-loading" label={t("taskLoadingDetail")} />
                </View>
              </If>
            }
          >
            <Each of={selected()} key={(task) => task.id}>
              {(task) => (
                <TaskInspector
                  visible={props.active}
                  rightInset={props.rightInset}
                  task={task()}
                  output={props.store.shellOutput(task().id)}
                  onClose={() => props.store.closeTask()}
                  onCopyTrace={props.store.copyTaskTrace}
                  onExportTraceFile={props.store.exportTaskTraceFile}
                  onCancelTask={props.store.cancelTaskById}
                  onSteerTask={props.store.steerTask}
                  onRetryTask={retryTask}
                />
              )}
            </Each>
          </If>
        </View>
      }
    >
      <View class="flex-1 flex-row min-h-0 min-w-0">
        <View class="flex-[3.8] min-w-0 min-h-0 bg-background border-r border-border">
          <TaskHistory store={props.store} />
        </View>
        <View class="flex-[6.2] min-w-0 min-h-0 bg-card">
          <If
            when={Boolean(currentTask())}
            else={
              <If
                when={loadingDetail()}
                else={
                  <View class="flex-1 items-center justify-center px-6 gap-3">
                    <Text class="text-muted-foreground text-sm text-center">
                      {props.store.tasks().total
                        ? t("taskSelectFromHistory")
                        : props.store.taskHistoryLoading?.()
                          ? t("taskHistoryLoading")
                          : props.store.taskHistoryError?.()
                            ? translateMessage(props.store.taskHistoryError?.() ?? "")
                            : Boolean(props.store.taskSearchQuery?.().trim()) ||
                                (props.store.taskStatusFilter?.() ?? "all") !== "all"
                              ? t("taskHistoryNoMatches")
                              : t("taskEmptyDescription")}
                    </Text>
                    <If
                      when={
                        !props.store.tasks().total &&
                        !props.store.taskHistoryLoading?.() &&
                        !props.store.taskHistoryError?.() &&
                        !props.store.taskSearchQuery?.().trim() &&
                        (props.store.taskStatusFilter?.() ?? "all") === "all" &&
                        Boolean(props.store.backToFace)
                      }
                    >
                      <ActionButton
                        compact
                        kind="quiet"
                        testID="task-empty-start-chat"
                        label={t("taskEmptyStartChat")}
                        onPress={() => props.store.backToFace?.()}
                      />
                    </If>
                  </View>
                }
              >
                <View class="flex-1 items-center justify-center px-6">
                  <LoadingIndicator testID="task-detail-loading" label={t("taskLoadingDetail")} />
                </View>
              </If>
            }
          >
            <Each of={selected()} key={(task) => task.id}>
              {(task) => (
                <TaskInspector
                  visible={props.active}
                  rightInset={props.rightInset}
                  task={task()}
                  output={props.store.shellOutput(task().id)}
                  onCopyTrace={props.store.copyTaskTrace}
                  onExportTraceFile={props.store.exportTaskTraceFile}
                  onCancelTask={props.store.cancelTaskById}
                  onSteerTask={props.store.steerTask}
                  onRetryTask={retryTask}
                />
              )}
            </Each>
          </If>
        </View>
      </View>
    </If>
  );
}

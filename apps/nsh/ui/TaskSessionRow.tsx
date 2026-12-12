import { computed, Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import type { NativeTaskSummary } from "../generated/looi-runtime.js";
import { formatDate, t } from "../i18n";
import { taskLaneBadgeLabel } from "./task-live-model";

const timestampStyle = { fontVariant: ["tabular-nums"] as ["tabular-nums"], numberOfLines: 1 };

export function taskTitle(item: NativeTaskSummary): string {
  if (!item.voiceToolName) return item.prompt;
  const tool = item.voiceToolName;
  const label =
    tool === "control_home_device"
      ? t("taskVoiceHomeControl")
      : tool === "list_home_devices"
        ? t("taskVoiceHomeQuery")
        : tool === "control_looi_body"
          ? t("taskVoiceBodyControl")
          : t("taskVoiceTool", { name: tool });
  return item.prompt ? `${label} · ${item.prompt}` : label;
}

export function taskStatus(state: string) {
  switch (state) {
    case "queued":
      return { label: t("queued"), dot: "bg-subtle-text", active: true };
    case "running":
      return { label: t("running"), dot: "bg-warning", active: true };
    case "awaiting_approval":
      return { label: t("awaitingApproval182"), dot: "bg-warning", active: true };
    case "awaiting_input":
      return { label: t("awaitingAnswer"), dot: "bg-warning", active: true };
    case "cancelling":
      return { label: t("stopping"), dot: "bg-warning", active: true };
    case "succeeded":
      return { label: t("completed"), dot: "bg-verified", active: false };
    case "failed":
      return { label: t("taskFailed"), dot: "bg-destructive", active: false };
    case "cancelled":
      return { label: t("stopped"), dot: "bg-subtle-text", active: false };
    case "needs_selection":
      return { label: t("taskNeedsSelection"), dot: "bg-warning", active: false };
    case "unknown":
      return { label: t("resultUnverified"), dot: "bg-destructive", active: false };
    default:
      return { label: t("stateUnverified"), dot: "bg-subtle-text", active: false };
  }
}

export function TaskStatus(props: { state: string }) {
  const status = computed(() => taskStatus(props.state));
  return (
    <View class="min-w-0 flex-row items-center gap-1.5">
      <View class={`h-1.5 w-1.5 shrink-0 rounded-full ${status().dot}`} />
      <Text class="text-muted-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
        {status().label}
      </Text>
    </View>
  );
}

/** Task session list row using full-card elevated selection (no left accent bar). */
export function TaskRow(props: {
  item: NativeTaskSummary;
  selected: boolean;
  onPress: () => void;
}) {
  const fullDate = () =>
    formatDate(props.item.updatedAt, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  const date = () => {
    const width = windowSize().width;
    return width >= 600 && width < 720
      ? formatDate(props.item.updatedAt, { month: "2-digit", day: "2-digit" })
      : fullDate();
  };
  return (
    <Button
      testID={`task-${props.item.id}`}
      accessibilityLabel={`${taskTitle(props.item)} · ${taskStatus(props.item.state).label} · ${fullDate()}`}
      selected={props.selected}
      onPress={props.onPress}
      class={
        props.selected
          ? "min-h-14 rounded-xl border border-border bg-card px-3 py-2.5 justify-center gap-1.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
          : "min-h-14 rounded-xl border border-transparent px-3 py-2.5 justify-center gap-1.5 hover:bg-muted transition-colors duration-120 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
      }
    >
      <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 2 }}>
        {taskTitle(props.item)}
      </Text>
      <View class="min-w-0 flex-row items-center justify-between gap-1.5">
        <View class="min-w-0 flex-row items-center gap-1.5">
          <TaskStatus state={props.item.state} />
          <If when={Boolean(taskLaneBadgeLabel(props.item.lane))}>
            <View class="px-1.5 py-0.5 rounded-md bg-muted shrink-0">
              <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                {taskLaneBadgeLabel(props.item.lane) ?? ""}
              </Text>
            </View>
          </If>
        </View>
        <Text class="text-muted-foreground text-xs shrink-0" style={timestampStyle}>
          {date()}
        </Text>
      </View>
    </Button>
  );
}

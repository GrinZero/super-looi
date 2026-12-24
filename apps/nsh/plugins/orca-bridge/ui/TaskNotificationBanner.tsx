import { computed, createMotion, effect, reduceMotion, signal, Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import { ToastDiagnosticDialog, UiIcon } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { countTaskStatuses, TASK_LABELS, type OrcaBridgePluginCommand, type OrcaBridgePluginState, type TaskBanner } from "../contracts";

const summaries = {
  completed: "orcaTaskDoneSummary",
  failed: "orcaTaskFailedSummary",
  needs_input: "orcaTaskInputSummary",
} as const;

function describe(task: TaskBanner["tasks"][number]): string {
  const context = task.summary ? `${task.summary} · ` : "";
  return `${t(TASK_LABELS[task.status])} · ${task.title}\n${context}${t(summaries[task.status])}`;
}

export function TaskNotificationBanner(props: {
  ctx: PluginViewContext<OrcaBridgePluginState, OrcaBridgePluginCommand>;
}) {
  const banner = () => props.ctx.state()?.taskBanner;
  const expiresAt = computed(() => banner()?.expiresAt);
  const detail = signal("");
  const motion = createMotion();
  const headline = () => {
    const tasks = banner()?.tasks;
    if (!tasks?.length) return "";
    if (tasks.length === 1) return describe(tasks[0]);
    const counts = countTaskStatuses(tasks);
    const breakdown = (["completed", "failed", "needs_input"] as const)
      .filter((status) => counts[status])
      .map((status) => `${t(TASK_LABELS[status])} ${counts[status]}`);
    return `${t("orcaTaskBatch", { count: tasks.length })}\n${breakdown.join(" · ")}`;
  };

  effect(() => {
    const end = expiresAt();
    if (!end) return;
    if (reduceMotion()) {
      motion.opacity.set(1);
      return;
    }
    motion.opacity.set(0);
    void motion.opacity.timing(1, { duration: 180, easing: "easeOut" });
    const timer = setTimeout(() => {
      void motion.opacity.timing(0, { duration: 180, easing: "easeOut" });
    }, Math.max(0, end - Date.now() - 180));
    return () => clearTimeout(timer);
  });

  return (
    <>
      <If when={Boolean(banner())}>
        <View style={{ ...motion.style, maxWidth: Math.min(500, windowSize().width - 96) }}>
          <Button
            testID="orca-task-banner"
            accessibilityLabel={`Orca · ${headline()} · ${t("toastInspectChip")}`}
            class="min-h-11 flex-row items-center gap-2.5 rounded-2xl border border-stage-pill-border bg-elevated-glass px-3.5 py-2 active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-ring transition-opacity duration-150 motion-reduce:transition-none"
            onPress={() => detail.set(banner()?.tasks.map(describe).join("\n\n") ?? "")}
          >
            <Text class="text-stage-fg text-xs font-medium" style={{ numberOfLines: 2, flexShrink: 1 }}>
              {`Orca · ${headline()}`}
            </Text>
            <UiIcon name="chevronRight" size={14} tone="stageFg" />
          </Button>
        </View>
      </If>
      <ToastDiagnosticDialog open={Boolean(detail())} text={detail()} onClose={() => detail.set("")} />
    </>
  );
}

import { cleanup, computed, effect, lifecycle, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { NativeActiveTaskSummary } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import {
  formatElapsedDuration,
  formatLiveStepSummary,
  isTaskWaitingUser,
  selectPrimaryActiveTask,
} from "./task-live-model";

const TABULAR_NUMS = { fontVariant: ["tabular-nums"] as ["tabular-nums"], numberOfLines: 1 };

/**
 * Quiet, tap-to-inspect live activity pill on the Face stage top bar.
 * Surfaces active long-running tasks (any lane) with current action and elapsed time.
 */
export function LiveTaskPill(props: {
  readonly active?: boolean;
  readonly tasks: readonly NativeActiveTaskSummary[];
  readonly onInspect: (taskId: string) => void;
}) {
  const nowMs = signal(Date.now());
  const hasTasks = computed(() => props.tasks.length > 0);
  const shouldTick = computed(
    () => (props.active ?? true) && lifecycle() === "active" && hasTasks(),
  );

  effect(() => {
    if (!shouldTick()) return;
    nowMs.set(Date.now());
    const timer = setInterval(() => {
      nowMs.set(Date.now());
    }, 1000);
    cleanup(() => clearInterval(timer));
  });

  const primary = computed(() => selectPrimaryActiveTask(props.tasks));
  const extraCount = computed(() => Math.max(0, props.tasks.length - 1));
  const waitingUser = computed(() => isTaskWaitingUser(primary()?.state));
  const summary = computed(() => {
    const task = primary();
    if (!task) return "";
    return formatLiveStepSummary(task.latestStep, task.state);
  });
  const elapsed = computed(() => {
    const task = primary();
    return task ? formatElapsedDuration(task.createdAt, nowMs()) : "00:00";
  });

  return (
    <If when={Boolean(primary())}>
      <View class="flex-1 min-w-0 flex-row items-center" style={{ pointerEvents: "box-none" }}>
        <Button
          testID="stage-live-task-pill"
          accessibilityLabel={t("taskLivePillA11y", {
            summary: summary(),
            elapsed: elapsed(),
          })}
          onPress={() => {
            const target = primary();
            if (target) props.onInspect(target.id);
          }}
          class="min-h-11 max-w-full px-3.5 rounded-full border border-stage-pill-border bg-elevated-glass flex-row items-center gap-2 transition-opacity duration-150 motion-reduce:transition-none active:opacity-75 focus:border-stage-pill-fg focus-visible:ring-2 focus-visible:ring-stage-ring"
          style={{ pointerEvents: "auto" }}
        >
          <View
            class={
              waitingUser()
                ? "w-2 h-2 rounded-full bg-warning shrink-0"
                : "w-2 h-2 rounded-full bg-verified shrink-0"
            }
          />
          <Text
            class="text-stage-pill-fg text-xs font-semibold shrink"
            style={{ numberOfLines: 1 }}
          >
            {summary()}
          </Text>
          <Text class="text-stage-muted text-xs font-medium shrink-0" style={TABULAR_NUMS}>
            {elapsed()}
          </Text>
          <If when={extraCount() > 0}>
            <View class="px-1.5 py-0.5 rounded-full bg-stage-pill-bg shrink-0">
              <Text class="text-stage-pill-fg text-xs font-bold" style={TABULAR_NUMS}>
                {t("taskLiveMoreCount", { count: extraCount() })}
              </Text>
            </View>
          </If>
        </Button>
      </View>
    </If>
  );
}

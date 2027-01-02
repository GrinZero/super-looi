import { cleanup, computed, effect, lifecycle, signal, Text, View } from "nsh";
import type { NativeTask } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import { ActionButton, LoadingIndicator, TextField } from "./Controls";
import { TaskShellOutput } from "./TaskShellOutput";
import {
  formatElapsedDuration,
  formatLiveStepSummary,
  isTaskActiveState,
  type LiveShellOutputBuffer,
} from "./task-live-model";

const TABULAR_NUMS = { fontVariant: ["tabular-nums"] as ["tabular-nums"], numberOfLines: 1 };

/**
 * Live execution surface shown at the top of Task Overview while a task is active:
 * shows current step, elapsed timer, live shell/CLI stream, and mid-run steer input.
 */
export function TaskLiveBanner(props: {
  readonly visible?: boolean;
  readonly task: NativeTask;
  readonly output?: LiveShellOutputBuffer;
  readonly onSteer?: (taskId: string, guidance: string) => Promise<boolean>;
}) {
  const nowMs = signal(Date.now());
  const draft = signal("");
  const steering = signal(false);

  const active = computed(() => isTaskActiveState(props.task.state));
  const shouldTick = computed(
    () => (props.visible ?? true) && lifecycle() === "active" && active(),
  );
  const canSteer = computed(() => props.task.state === "running" && Boolean(props.onSteer));

  effect(() => {
    void props.task.id;
    draft.set("");
    steering.set(false);
  });

  effect(() => {
    if (!shouldTick()) return;
    nowMs.set(Date.now());
    const timer = setInterval(() => {
      nowMs.set(Date.now());
    }, 1000);
    cleanup(() => clearInterval(timer));
  });

  const latestStep = computed(() => props.task.steps[props.task.steps.length - 1]);
  const summary = computed(() => formatLiveStepSummary(latestStep(), props.task.state));
  const stepNumber = computed(() => {
    const latest = latestStep();
    if (latest && latest.step > 0) return latest.step;
    return props.task.steps.length;
  });
  const elapsed = computed(() => formatElapsedDuration(props.task.createdAt, nowMs()));

  const submitSteer = async () => {
    const text = draft().trim();
    const targetId = props.task.id;
    if (!text || steering() || !props.onSteer) return;
    steering.set(true);
    try {
      const ok = await props.onSteer(targetId, text);
      if (ok && props.task.id === targetId) draft.set("");
    } finally {
      if (props.task.id === targetId) steering.set(false);
    }
  };

  return (
    <If when={active()}>
      <View
        testID="task-live-banner"
        class="rounded-2xl border border-border bg-muted px-3.5 py-3 gap-2.5 min-w-0"
      >
        <View class="flex-row items-center justify-between gap-2 min-w-0">
          <View class="flex-1 min-w-0">
            <LoadingIndicator inline={true} label={summary()} testID="task-live-indicator" />
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={stepNumber() > 0}>
              <Text class="text-muted-foreground text-xs font-medium" style={TABULAR_NUMS}>
                {t("taskLiveStepCount", { count: stepNumber() })}
              </Text>
            </If>
            <View class="px-2 py-0.5 rounded-full bg-card border border-border">
              <Text class="text-foreground text-xs font-medium" style={TABULAR_NUMS}>
                {elapsed()}
              </Text>
            </View>
          </View>
        </View>

        <TaskShellOutput output={props.output} taskId={props.task.id} live={true} />

        <If when={canSteer()}>
          <View class="flex-row items-center gap-2 min-w-0">
            <View class="flex-1 min-w-0">
              <TextField
                compact={true}
                testID="task-steer-input"
                value={draft()}
                placeholder={t("taskLiveSteerPlaceholder")}
                onChange={(value) => draft.set(value)}
                onSubmit={() => void submitSteer()}
              />
            </View>
            <ActionButton
              compact={true}
              kind="primary"
              testID="task-steer-send"
              label={t("taskLiveSteerSend")}
              disabled={steering() || !draft().trim()}
              onPress={() => void submitSteer()}
            />
          </View>
        </If>
      </View>
    </If>
  );
}

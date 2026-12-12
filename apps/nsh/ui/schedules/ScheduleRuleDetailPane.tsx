import { effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { ScheduleRule } from "../../generated/looi-ui-shared.js";
import { formatDate, t } from "../../i18n";
import type { createAppStore } from "../../store";
import { ActionButton, IconButton, LoadingIndicator, UiIcon } from "../Controls";
import {
  formatFailureLine,
  formatTriggerSummary,
  ruleStatusDotClass,
  ruleStatusLabel,
  runReasonLabel,
  runStatusDotClass,
  runStatusLabel,
} from "./schedules-utils";

type ScheduleRunItem = ReturnType<ReturnType<typeof createAppStore>["scheduleRuns"]>[number];

/** Right-hand detail pane showing an automation rule's prompt, trigger, precheck, and run history. */
export function ScheduleRuleDetailPane(props: {
  store: ReturnType<typeof createAppStore>;
  selectedRule: () => ScheduleRule | undefined;
  selectedRuns: () => ReadonlyArray<ScheduleRunItem>;
  onEditRule: (rule: ScheduleRule) => void;
  onDeleteRule: (rule: ScheduleRule) => void;
}) {
  const techOpen = signal(false);
  const showAllRuns = signal(false);
  effect(() => {
    void props.selectedRule()?.id;
    techOpen.set(false);
    showAllRuns.set(false);
  });
  const visibleRuns = () =>
    showAllRuns() ? props.selectedRuns() : props.selectedRuns().slice(0, 3);
  const isRunning = () => {
    const rule = props.selectedRule();
    return Boolean(
      rule &&
        (props.store.scheduleRunningRuleId() === rule.id || rule.state === "running"),
    );
  };

  return (
    <View class="flex-1 min-w-0 min-h-0 rounded-2xl bg-card border border-border overflow-hidden">
      <Scroll class="flex-1 min-h-0" contentClass="p-4 gap-3.5">
        <If
          when={Boolean(props.selectedRule())}
          else={
            <View class="py-12 items-center justify-center px-6">
              <Text class="text-muted-foreground text-sm text-center">
                {t("scheduleSelectRuleHint")}
              </Text>
            </View>
          }
        >
          <View class="gap-3.5">
            <View class="flex-row items-start justify-between gap-3">
              <View class="flex-1 min-w-0 gap-1.5">
                <Text role="header" class="text-foreground text-base font-bold">
                  {props.selectedRule()?.title ?? ""}
                </Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <View class="flex-row items-center gap-1.5 rounded-full bg-secondary px-2.5 py-0.5">
                    <If
                      when={isRunning()}
                      else={
                        <View class="flex-row items-center gap-1.5">
                          <View
                            class={
                              props.selectedRule()
                                ? ruleStatusDotClass(props.selectedRule()!)
                                : "w-2 h-2 rounded-full bg-subtle-text"
                            }
                          />
                          <Text class="text-secondary-foreground text-xs font-medium">
                            {props.selectedRule() ? ruleStatusLabel(props.selectedRule()!) : ""}
                          </Text>
                        </View>
                      }
                    >
                      <LoadingIndicator
                        inline
                        testID="schedule-running-indicator"
                        label={t("scheduleStateRunning")}
                      />
                    </If>
                  </View>
                  <View class="rounded-full bg-muted px-2.5 py-0.5">
                    <Text class="text-muted-foreground text-xs">
                      {props.selectedRule()?.origin === "agent_inferred"
                        ? t("scheduleOriginInferred")
                        : t("scheduleOriginUser")}
                    </Text>
                  </View>
                  <View class="rounded-full bg-muted px-2.5 py-0.5">
                    <Text class="text-muted-foreground text-xs">
                      {props.selectedRule()?.executionPolicy === "authorized_action"
                        ? t("schedulePolicyAuthorizedAction")
                        : t("schedulePolicyCheckOnly")}
                    </Text>
                  </View>
                </View>
              </View>

              <View class="flex-row items-center gap-2 shrink-0">
                <If
                  when={isRunning()}
                  else={
                    <IconButton
                      testID="schedule-run-now-btn"
                      icon="play"
                      label={t("scheduleRunNow")}
                      busy={false}
                      kind="outline"
                      onPress={() => {
                        const rule = props.selectedRule();
                        if (rule) void props.store.runScheduleRuleNow(rule.id);
                      }}
                    />
                  }
                >
                  <IconButton
                    testID="schedule-run-now-btn"
                    icon="refresh"
                    label={t("scheduleRunningNow")}
                    busy={true}
                    kind="outline"
                    onPress={() => {}}
                  />
                </If>
                <IconButton
                  icon="pencil"
                  kind="outline"
                  testID="schedule-edit-rule-btn"
                  label={t("editEllipsis")}
                  onPress={() => {
                    const rule = props.selectedRule();
                    if (rule) props.onEditRule(rule);
                  }}
                />
                <IconButton
                  icon="trash"
                  kind="danger"
                  testID="schedule-delete-rule-btn"
                  label={t("delete")}
                  onPress={() => {
                    const rule = props.selectedRule();
                    if (rule) props.onDeleteRule(rule);
                  }}
                />
              </View>
            </View>

            <If when={props.selectedRule()?.state === "unconfirmed"}>
              <View
                testID="schedule-unconfirmed-banner"
                class="rounded-xl bg-warning-bg border border-warning-border p-3 gap-2"
              >
                <Text class="text-warning text-xs font-medium">
                  {t("scheduleUnconfirmedBanner")}
                </Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="schedule-unconfirmed-resume-btn"
                    label={t("scheduleUnconfirmedResumeBtn")}
                    onPress={() => {
                      const rule = props.selectedRule();
                      if (rule) props.store.setScheduleRuleEnabled(rule.id, true);
                    }}
                  />
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="schedule-unconfirmed-complete-btn"
                    label={t("scheduleUnconfirmedCompleteBtn")}
                    onPress={() => {
                      const rule = props.selectedRule();
                      if (rule) void props.store.cancelScheduleRule(rule.id);
                    }}
                  />
                </View>
              </View>
            </If>
            <If when={props.store.scheduleQuietNow() && Boolean(props.selectedRule()?.enabled)}>
              <View class="rounded-xl border border-border bg-muted px-3 py-2">
                <Text class="text-muted-foreground text-xs">
                  {t("scheduleQuietActiveRuleHint")}
                </Text>
              </View>
            </If>

            <View class="rounded-xl bg-background border border-border p-3 gap-2">
              <Text class="text-muted-foreground text-xs font-medium">
                {t("schedulePromptSection")}
              </Text>
              <View selectable={true}>
                <Text class="text-foreground text-sm">
                  {props.selectedRule()?.prompt ?? ""}
                </Text>
              </View>
              <View class="pt-1 border-t border-border gap-1">
                <Text
                  class="text-muted-foreground text-xs"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {props.selectedRule()
                    ? `${t("scheduleTriggerLabel")}: ${formatTriggerSummary(props.selectedRule()!.trigger)}`
                    : ""}
                </Text>
                <Text
                  class="text-muted-foreground text-xs"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {`${t("scheduleNextRunLabel")}: ${
                    props.selectedRule()?.nextRunAt
                      ? formatDate(props.selectedRule()!.nextRunAt!)
                      : t("scheduleNoNextRun")
                  }`}
                </Text>
                <If when={Boolean(props.selectedRule()?.lastRunAt)}>
                  <Text
                    class="text-muted-foreground text-xs"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {`${t("scheduleLastRunLabel")}: ${
                      props.selectedRule()?.lastRunAt
                        ? formatDate(props.selectedRule()!.lastRunAt!)
                        : ""
                    }`}
                  </Text>
                </If>
                <If
                  when={Boolean(
                    props.selectedRule() &&
                      (props.selectedRule()!.origin === "agent_inferred" ||
                        props.selectedRule()!.chain.followUpCount > 0),
                  )}
                >
                  <Text
                    class="text-muted-foreground text-xs"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {t("scheduleFollowUpProgress", {
                      count: props.selectedRule()?.chain.followUpCount ?? 0,
                      max: props.selectedRule()?.chain.maxFollowUps ?? 0,
                    })}
                  </Text>
                </If>
                <If when={Boolean(props.selectedRule()?.precheck)}>
                  <View
                    testID="schedule-precheck-card"
                    class="rounded-xl border border-border bg-card px-3 py-2.5 gap-1.5"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-foreground text-xs font-semibold">
                        {t("schedulePrecheckConditionTitle")}
                      </Text>
                      <If when={Boolean(props.selectedRule()?.stopOnMatch)}>
                        <View class="rounded-full bg-secondary px-2 py-0.5 shrink-0">
                          <Text class="text-secondary-foreground text-xs font-medium">
                            {t("schedulePrecheckStopOnMatch")}
                          </Text>
                        </View>
                      </If>
                    </View>
                    <Text
                      testID="schedule-precheck-description"
                      class="text-foreground text-sm"
                    >
                      {props.selectedRule()?.precheck?.description?.trim() ||
                        t("schedulePrecheckConditionFallback")}
                    </Text>
                    <If when={Boolean(props.selectedRule()?.precheckState)}>
                      <Text class="text-muted-foreground text-xs">
                        {(() => {
                          const ps = props.selectedRule()?.precheckState;
                          if (!ps) return "";
                          const parts: string[] = [];
                          if (ps.lastCheckedAt) {
                            parts.push(
                              `${t("schedulePrecheckLastCheck")}: ${formatDate(ps.lastCheckedAt)}`,
                            );
                          }
                          if (ps.consecutiveUnmatched > 0) {
                            parts.push(
                              t("schedulePrecheckSilentCount", {
                                count: ps.consecutiveUnmatched,
                              }),
                            );
                          }
                          if (ps.consecutiveErrors > 0) {
                            parts.push(
                              t("schedulePrecheckErrorCount", {
                                count: ps.consecutiveErrors,
                              }),
                            );
                          }
                          if (ps.lastOutcome === "error" || ps.lastError) {
                            parts.push(t("schedulePrecheckErrorUserText"));
                          } else if (ps.lastSummary) {
                            parts.push(ps.lastSummary);
                          }
                          return parts.join(" · ");
                        })()}
                      </Text>
                    </If>
                  </View>
                </If>
                <If when={Boolean(props.selectedRule()?.dedupeKey)}>
                  <View class="pt-1">
                    <Button
                      testID="schedule-tech-details-toggle"
                      hitSlop={6}
                      onPress={() => techOpen.update((v) => !v)}
                      class="min-h-8 self-start flex-row items-center gap-1 rounded-lg px-1.5 hover:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <UiIcon
                        name={techOpen() ? "chevronUp" : "chevronDown"}
                        size={12}
                        tone="muted"
                        strokeWidth={1.8}
                      />
                      <Text class="text-muted-foreground text-xs font-medium">
                        {techOpen() ? t("scheduleTechDetailsHide") : t("scheduleTechDetailsShow")}
                      </Text>
                    </Button>
                    <If when={techOpen()}>
                      <View selectable={true} class="pt-1">
                        <Text class="text-muted-foreground text-xs font-mono">
                          {`${t("scheduleDedupeKeyLabel")}: ${props.selectedRule()?.dedupeKey ?? ""}`}
                        </Text>
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </View>

            <View class="gap-2">
              <Text class="text-foreground text-xs font-semibold">
                {t("scheduleHistorySection")}
              </Text>
              <If
                when={props.selectedRuns().length > 0}
                else={
                  <View class="rounded-xl bg-background border border-border p-3">
                    <Text class="text-muted-foreground text-xs">
                      {t("scheduleNoRunsYet")}
                    </Text>
                  </View>
                }
              >
                <Each of={visibleRuns()} key={(run) => run.id}>
                  {(run) => (
                    <View
                      testID={`schedule-run-item-${run().id}`}
                      class="rounded-xl bg-background border border-border p-3 gap-2"
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <View class={runStatusDotClass(run().status)} />
                          <Text class="text-foreground text-xs font-semibold">
                            {runStatusLabel(run().status)}
                          </Text>
                          <View class="rounded-full bg-secondary px-2 py-0.5">
                            <Text class="text-secondary-foreground text-xs">
                              {runReasonLabel(run().triggerReason)}
                            </Text>
                          </View>
                          <If when={Boolean(run().importance)}>
                            <View class="rounded-full bg-muted px-2 py-0.5">
                              <Text class="text-muted-foreground text-xs">
                                {run().importance === "notify"
                                  ? t("scheduleImportanceNotify")
                                  : t("scheduleImportanceSilent")}
                              </Text>
                            </View>
                          </If>
                        </View>
                        <Text
                          class="text-muted-foreground text-xs"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {formatDate(run().startedAt)}
                        </Text>
                      </View>

                      <If when={Boolean(run().summary)}>
                        <View selectable={true}>
                          <Text class="text-foreground text-xs">
                            {run().error?.stage?.startsWith("schedule.precheck")
                              ? t("schedulePrecheckErrorUserText")
                              : run().summary!}
                          </Text>
                        </View>
                      </If>

                      <If when={Boolean(run().error)}>
                        <View class="rounded-lg bg-destructive-bg border border-destructive-border p-2">
                          <Text class="text-destructive text-xs">
                            {formatFailureLine(run().error!)}
                          </Text>
                        </View>
                      </If>

                      <If when={Boolean(run().toolFailures?.length)}>
                        <View class="rounded-lg bg-destructive-bg border border-destructive-border p-2 gap-1">
                          <Text class="text-destructive text-xs font-semibold">
                            {t("scheduleToolFailures")}
                          </Text>
                          <Each of={run().toolFailures ?? []} key={(tf) => tf.callId}>
                            {(tf) => (
                              <Text class="text-destructive text-xs">
                                {`${tf().toolName}: ${formatFailureLine(tf())}`}
                              </Text>
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={Boolean(run().taskId || run().sessionId)}>
                        <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
                          <If when={Boolean(run().taskId)}>
                            <ActionButton
                              compact
                              testID={`schedule-run-view-task-${run().id}`}
                              label={t("scheduleViewTask")}
                              onPress={() =>
                                props.store.inspectScheduleTask(run().taskId!)
                              }
                            />
                          </If>
                          <If when={Boolean(run().sessionId)}>
                            <ActionButton
                              compact
                              kind="quiet"
                              testID={`schedule-run-continue-session-${run().id}`}
                              label={t("scheduleContinueSession")}
                              onPress={() => {
                                props.store.continueScheduledSession(run().sessionId!);
                              }}
                            />
                          </If>
                        </View>
                      </If>
                    </View>
                  )}
                </Each>
                <If when={props.selectedRuns().length > 3}>
                  <ActionButton
                    compact
                    kind="quiet"
                    testID="schedule-runs-toggle-more"
                    label={
                      showAllRuns()
                        ? t("scheduleRunHistoryLess")
                        : t("scheduleRunHistoryMore", { count: props.selectedRuns().length })
                    }
                    onPress={() => showAllRuns.update((v) => !v)}
                  />
                </If>
              </If>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

import { computed, effect, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  parseCron,
  previewCronOccurrences,
  type SchedulePrecheck,
  type ScheduleRule,
  type ScheduleTrigger,
} from "../../generated/looi-ui-shared.js";
import { t } from "../../i18n";
import type { createAppStore } from "../../store";
import { ActionButton, AppDialog, TextField } from "../Controls";
import {
  extractInlineError,
  formatLocalDateTime,
  formatMinuteClock,
  parseLocalDateTimeInput,
  parseMinuteClock,
  type TriggerKindOption,
} from "./schedules-utils";
export { ScheduleQuietDialog } from "./ScheduleQuietDialog";

const chipSelectedClass =
  "min-h-10 px-3 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring";
const chipIdleClass =
  "min-h-10 px-3 rounded-xl bg-muted border border-border items-center justify-center hover:bg-secondary active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring";

/** Create / edit automated rule dialog backed by unified cutout-safe AppDialog. */
export function ScheduleRuleDialog(props: {
  store: ReturnType<typeof createAppStore>;
  open: () => boolean;
  editingRule: () => ScheduleRule | null;
  onClose: () => void;
}) {
  const editingRuleId = signal<string | null>(null);
  const editingRuleOrigin = signal<"user" | "agent_inferred">("user");
  const editingRulePrecheck = signal<SchedulePrecheck | null>(null);
  const editingInitialTrigger = signal<ScheduleTrigger | null>(null);
  const dialogTitle = signal("");
  const dialogPrompt = signal("");
  const dialogPrecheckDesc = signal("");
  const dialogTriggerKind = signal<TriggerKindOption>("interval");
  const dialogOnceDatetime = signal("");
  const dialogIntervalMin = signal("15");
  const dialogDailyTime = signal("09:00");
  const dialogCronExpr = signal("0 9 * * *");
  const dialogPolicy = signal<"check_only" | "authorized_action">("check_only");
  const dialogRuleError = signal("");

  effect(() => {
    if (!props.open()) return;
    const rule = props.editingRule();
    dialogRuleError.set("");
    if (!rule) {
      editingRuleId.set(null);
      editingRuleOrigin.set("user");
      editingRulePrecheck.set(null);
      editingInitialTrigger.set(null);
      dialogTitle.set("");
      dialogPrompt.set("");
      dialogPrecheckDesc.set("");
      dialogTriggerKind.set("interval");
      dialogOnceDatetime.set(formatLocalDateTime(new Date(Date.now() + 15 * 60_000)));
      dialogIntervalMin.set("15");
      dialogDailyTime.set("09:00");
      dialogCronExpr.set("0 9 * * *");
      dialogPolicy.set("check_only");
      return;
    }
    editingRuleId.set(rule.id);
    editingRuleOrigin.set(rule.origin);
    editingRulePrecheck.set(rule.precheck ?? null);
    editingInitialTrigger.set(rule.trigger);
    dialogTitle.set(rule.title);
    dialogPrompt.set(rule.prompt);
    dialogPrecheckDesc.set(rule.precheck?.description ?? "");
    dialogPolicy.set(rule.executionPolicy);
    if (rule.trigger.kind === "once") {
      dialogTriggerKind.set("once");
      const parsed = new Date(rule.trigger.runAt);
      dialogOnceDatetime.set(
        Number.isNaN(parsed.getTime())
          ? formatLocalDateTime(new Date(Date.now() + 15 * 60_000))
          : formatLocalDateTime(parsed),
      );
    } else if (rule.trigger.kind === "interval") {
      dialogTriggerKind.set("interval");
      dialogIntervalMin.set(String(Math.max(1, Math.round(rule.trigger.everySeconds / 60))));
    } else {
      const dailyMatch = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(rule.trigger.expr.trim());
      if (dailyMatch) {
        dialogTriggerKind.set("daily");
        dialogDailyTime.set(
          formatMinuteClock(Number(dailyMatch[2]) * 60 + Number(dailyMatch[1])),
        );
      } else {
        dialogTriggerKind.set("cron");
        dialogCronExpr.set(rule.trigger.expr);
      }
    }
  });

  const setQuickDelayMinutes = (minutes: number) => {
    dialogOnceDatetime.set(formatLocalDateTime(new Date(Date.now() + minutes * 60_000)));
    dialogRuleError.set("");
  };

  const cronPreview = computed(() => {
    if (dialogTriggerKind() !== "cron") return null;
    const expr = dialogCronExpr().trim();
    if (!expr) return { dates: [] as string[], error: "" };
    try {
      parseCron(expr);
      const dates = previewCronOccurrences(expr, 3).map((d) => formatLocalDateTime(d));
      return { dates, error: "" };
    } catch (error) {
      return { dates: [] as string[], error: extractInlineError(error) };
    }
  });

  const submitRuleDialog = () => {
    dialogRuleError.set("");
    const title = dialogTitle().trim();
    const prompt = dialogPrompt().trim();
    if (!title || !prompt) {
      dialogRuleError.set(t("scheduleTitlePromptRequired"));
      return;
    }
    let trigger: ScheduleTrigger;
    const kind = dialogTriggerKind();
    if (kind === "once") {
      const iso = parseLocalDateTimeInput(dialogOnceDatetime());
      if (!iso) {
        dialogRuleError.set(t("scheduleInvalidDateTime"));
        return;
      }
      trigger = { kind: "once", runAt: iso };
    } else if (kind === "interval") {
      const mins = Number(dialogIntervalMin().trim());
      if (!Number.isFinite(mins) || mins < 1) {
        dialogRuleError.set(t("scheduleInvalidInterval"));
        return;
      }
      trigger = { kind: "interval", everySeconds: Math.round(mins * 60) };
    } else if (kind === "daily") {
      const totalMins = parseMinuteClock(dialogDailyTime());
      if (totalMins === null) {
        dialogRuleError.set(t("scheduleInvalidTimeHHMM"));
        return;
      }
      const hour = Math.floor(totalMins / 60);
      const min = totalMins % 60;
      trigger = { kind: "cron", expr: `${min} ${hour} * * *` };
    } else {
      const expr = dialogCronExpr().trim();
      try {
        parseCron(expr);
        previewCronOccurrences(expr, 1);
      } catch (error) {
        dialogRuleError.set(extractInlineError(error));
        return;
      }
      trigger = { kind: "cron", expr };
    }

    try {
      const id = editingRuleId();
      if (id) {
        const existingPc = editingRulePrecheck();
        const initialTrigger = editingInitialTrigger();
        const triggerChanged =
          !initialTrigger || JSON.stringify(initialTrigger) !== JSON.stringify(trigger);
        const trimmedPrecheckDesc = dialogPrecheckDesc().trim();
        props.store.updateScheduleRule(id, {
          title,
          prompt,
          ...(triggerChanged ? { trigger } : {}),
          ...(editingRuleOrigin() === "user" ? { executionPolicy: dialogPolicy() } : {}),
          ...(existingPc
            ? {
                precheck: {
                  kind: existingPc.kind,
                  entry: existingPc.entry,
                  ...(existingPc.runtime ? { runtime: existingPc.runtime } : {}),
                  ...(existingPc.timeoutSeconds !== undefined
                    ? { timeoutSeconds: existingPc.timeoutSeconds }
                    : {}),
                  ...(trimmedPrecheckDesc ? { description: trimmedPrecheckDesc } : {}),
                },
              }
            : {}),
        });
      } else {
        props.store.createScheduleRule({
          title,
          prompt,
          origin: "user",
          trigger,
          executionPolicy: dialogPolicy(),
          enabled: true,
        });
      }
      props.onClose();
    } catch (error) {
      dialogRuleError.set(extractInlineError(error));
    }
  };

  return (
    <AppDialog
      open={props.open()}
      title={editingRuleId() ? t("scheduleEditRuleTitle") : t("scheduleCreateRuleTitle")}
      onClose={props.onClose}
      maxWidth={700}
      maxHeight={356}
      footer={
        <View class="flex-row justify-end gap-2">
          <ActionButton
            compact
            testID="rule-dialog-cancel-btn"
            label={t("cancel")}
            onPress={() => props.onClose()}
          />
          <ActionButton
            compact
            kind="primary"
            testID="rule-dialog-save-btn"
            label={editingRuleId() ? t("scheduleSaveRule") : t("scheduleCreateRuleBtn")}
            onPress={() => submitRuleDialog()}
          />
        </View>
      }
    >
      <View class="flex-row items-start gap-4">
        <View class="w-[46%] min-w-0 gap-2.5">
          <TextField
            compact
            testID="rule-dialog-title-input"
            label={t("scheduleRuleTitleLabel")}
            placeholder={t("scheduleRuleTitlePlaceholder")}
            value={dialogTitle()}
            onChange={(value) => dialogTitle.set(value)}
          />

          <View class="gap-1.5">
            <Text class="text-muted-foreground text-xs font-medium">
              {t("scheduleRulePromptLabel")}
            </Text>
            <Input
              testID="rule-dialog-prompt-input"
              accessibilityLabel={t("scheduleRulePromptLabel")}
              value={dialogPrompt()}
              onChange={(e) => dialogPrompt.set(e.value)}
              placeholder={t("scheduleRulePromptPlaceholder")}
              multiline
              maxLength={8192}
              class="min-h-16 py-2 rounded-xl border border-input bg-background px-3.5 text-foreground text-sm focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
            />
          </View>

          <If when={Boolean(editingRulePrecheck())}>
            <TextField
              compact
              testID="rule-dialog-precheck-desc-input"
              label={t("schedulePrecheckDescriptionLabel")}
              placeholder={t("schedulePrecheckDescriptionPlaceholder")}
              value={dialogPrecheckDesc()}
              onChange={(value) => dialogPrecheckDesc.set(value)}
            />
          </If>
        </View>

        <View class="flex-1 min-w-0 gap-2.5">
          <View class="gap-1.5">
            <Text class="text-muted-foreground text-xs font-medium">
              {t("scheduleTriggerKindLabel")}
            </Text>
            <View class="flex-row flex-wrap gap-1.5">
              {(
                [
                  ["once", "scheduleKindOnce"],
                  ["interval", "scheduleKindInterval"],
                  ["daily", "scheduleKindDaily"],
                  ["cron", "scheduleKindCron"],
                ] as const
              ).map(([kind, labelKey]) => {
                const selected = () => dialogTriggerKind() === kind;
                return (
                  <Button
                    testID={`rule-dialog-kind-${kind}`}
                    selected={selected()}
                    onPress={() => {
                      dialogTriggerKind.set(kind);
                      dialogRuleError.set("");
                    }}
                    class={selected() ? chipSelectedClass : chipIdleClass}
                  >
                    <Text
                      class={
                        selected()
                          ? "text-foreground text-xs font-semibold"
                          : "text-muted-foreground text-xs font-medium"
                      }
                    >
                      {t(labelKey)}
                    </Text>
                  </Button>
                );
              })}
            </View>
          </View>

          <If when={dialogTriggerKind() === "once"}>
            <View class="gap-2">
              <Text class="text-muted-foreground text-xs font-medium">
                {t("scheduleOnceQuickLabel")}
              </Text>
              <View class="flex-row flex-wrap gap-1.5">
                {(
                  [
                    [5, "scheduleDelay5m"],
                    [15, "scheduleDelay15m"],
                    [30, "scheduleDelay30m"],
                    [60, "scheduleDelay1h"],
                  ] as const
                ).map(([mins, key]) => (
                  <Button
                    testID={`rule-dialog-delay-${mins}m`}
                    onPress={() => setQuickDelayMinutes(mins)}
                    class={chipIdleClass}
                  >
                    <Text class="text-foreground text-xs font-medium">{t(key)}</Text>
                  </Button>
                ))}
              </View>
              <TextField
                compact
                testID="rule-dialog-once-input"
                label={t("scheduleOnceDatetimeLabel")}
                placeholder="2026-11-23 18:00"
                value={dialogOnceDatetime()}
                onChange={(value) => dialogOnceDatetime.set(value)}
              />
            </View>
          </If>

          <If when={dialogTriggerKind() === "interval"}>
            <TextField
              compact
              testID="rule-dialog-interval-input"
              label={t("scheduleIntervalMinutesLabel")}
              placeholder="15"
              value={dialogIntervalMin()}
              onChange={(value) => dialogIntervalMin.set(value)}
            />
          </If>

          <If when={dialogTriggerKind() === "daily"}>
            <TextField
              compact
              testID="rule-dialog-daily-input"
              label={t("scheduleDailyTimeLabel")}
              placeholder="09:00"
              value={dialogDailyTime()}
              onChange={(value) => dialogDailyTime.set(value)}
            />
          </If>

          <If when={dialogTriggerKind() === "cron"}>
            <View class="gap-2">
              <TextField
                compact
                testID="rule-dialog-cron-input"
                label={t("scheduleCronExprLabel")}
                placeholder="0 9 29 2 *"
                value={dialogCronExpr()}
                onChange={(value) => dialogCronExpr.set(value)}
              />
              <View
                testID="rule-dialog-cron-preview"
                class="rounded-xl bg-background border border-border p-2.5 gap-1"
              >
                <Text class="text-muted-foreground text-xs font-medium">
                  {t("scheduleCronPreviewTitle")}
                </Text>
                <If
                  when={!cronPreview()?.error}
                  else={
                    <Text testID="rule-dialog-cron-error" class="text-destructive text-xs">
                      {cronPreview()?.error ?? ""}
                    </Text>
                  }
                >
                  <Each of={cronPreview()?.dates ?? []} key={(item) => item}>
                    {(item) => (
                      <Text
                        class="text-foreground text-xs"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {item()}
                      </Text>
                    )}
                  </Each>
                </If>
              </View>
            </View>
          </If>

          <View class="gap-1.5">
            <Text class="text-muted-foreground text-xs font-medium">
              {t("scheduleExecutionPolicyLabel")}
            </Text>
            <If
              when={!(editingRuleId() && editingRuleOrigin() === "agent_inferred")}
              else={
                <Text class="text-muted-foreground text-xs">
                  {t("schedulePolicyLockedNote")}
                </Text>
              }
            >
              <View class="gap-1">
                <View class="flex-row flex-wrap gap-1.5">
                  <Button
                    testID="rule-dialog-policy-check_only"
                    selected={dialogPolicy() === "check_only"}
                    onPress={() => dialogPolicy.set("check_only")}
                    class={dialogPolicy() === "check_only" ? chipSelectedClass : chipIdleClass}
                  >
                    <Text
                      class={
                        dialogPolicy() === "check_only"
                          ? "text-foreground text-xs font-semibold"
                          : "text-muted-foreground text-xs font-medium"
                      }
                    >
                      {t("schedulePolicyCheckOnly")}
                    </Text>
                  </Button>
                  <Button
                    testID="rule-dialog-policy-authorized_action"
                    selected={dialogPolicy() === "authorized_action"}
                    onPress={() => dialogPolicy.set("authorized_action")}
                    class={
                      dialogPolicy() === "authorized_action" ? chipSelectedClass : chipIdleClass
                    }
                  >
                    <Text
                      class={
                        dialogPolicy() === "authorized_action"
                          ? "text-foreground text-xs font-semibold"
                          : "text-muted-foreground text-xs font-medium"
                      }
                    >
                      {t("schedulePolicyAuthorizedAction")}
                    </Text>
                  </Button>
                </View>
                <Text class="text-muted-foreground text-xs">
                  {dialogPolicy() === "authorized_action"
                    ? t("schedulePolicyAuthorizedDesc")
                    : t("schedulePolicyCheckOnlyDesc")}
                </Text>
              </View>
            </If>
          </View>
        </View>
      </View>

      <If when={Boolean(dialogRuleError())}>
        <View class="rounded-xl bg-destructive-bg border border-destructive-border p-2.5">
          <Text testID="rule-dialog-error" class="text-destructive text-xs">
            {dialogRuleError()}
          </Text>
        </View>
      </If>
    </AppDialog>
  );
}

import { computed, Scroll, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import type { ScheduleRule } from "../../generated/looi-ui-shared.js";
import { formatDate, t } from "../../i18n";
import type { createAppStore, ScheduleRuleFilter } from "../../store";
import { ActionButton, ToggleSwitch } from "../Controls";
import { ScheduleRuleDetailPane } from "./ScheduleRuleDetailPane";
import {
  canToggleRuleEnabled,
  formatTriggerSummary,
  ruleStatusDotClass,
  ruleStatusLabel,
} from "./schedules-utils";

/** Landscape split master-detail view for automated rules and their run history. */
export function ScheduleRulesPane(props: {
  store: ReturnType<typeof createAppStore>;
  onCreateRule: () => void;
  onEditRule: (rule: ScheduleRule) => void;
}) {
  const ruleFilter = () => props.store.scheduleRuleFilter();

  const filteredRules = computed(() => {
    const filter = ruleFilter();
    const rules = props.store.scheduleRules();
    if (filter === "all") return rules;
    return rules.filter((rule) => rule.origin === filter);
  });

  const selectedRule = computed(() => {
    const id = props.store.selectedScheduleRuleId();
    if (!id) return undefined;
    return props.store.scheduleRules().find((rule) => rule.id === id);
  });

  const selectedRuns = computed(() => {
    const rule = selectedRule();
    if (!rule) return [];
    return [...props.store.scheduleRuns()]
      .filter((run) => run.ruleId === rule.id)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  });

  const confirmDeleteRule = async (rule: ScheduleRule) => {
    const result = await AlertDialog.show({
      title: t("scheduleDeleteRuleConfirmTitle", { title: rule.title }),
      description: t("scheduleDeleteRuleConfirmDesc"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("delete"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      await props.store.deleteScheduleRule(rule.id);
    }
  };

  const renderFilterChip = (filter: ScheduleRuleFilter, label: () => string, testID: string) => {
    const active = () => ruleFilter() === filter;
    return (
      <Button
        testID={testID}
        selected={active()}
        onPress={() => props.store.setScheduleRuleFilter(filter)}
        class={
          active()
            ? "min-h-9 px-3 rounded-xl bg-accent border border-border items-center justify-center active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
            : "min-h-9 px-3 rounded-xl bg-transparent border border-transparent items-center justify-center hover:bg-muted active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        <Text
          class={
            active()
              ? "text-foreground text-xs font-semibold"
              : "text-muted-foreground text-xs font-medium"
          }
        >
          {label()}
        </Text>
      </Button>
    );
  };

  return (
    <View class="flex-1 min-h-0 flex-row gap-3">
      {/* Left 42% rule list */}
      <View class="w-[42%] min-w-0 min-h-0 rounded-2xl bg-card border border-border overflow-hidden">
        <View class="px-2.5 py-2 border-b border-border flex-row items-center gap-1 flex-wrap">
          {renderFilterChip("all", () => t("scheduleFilterAll"), "schedule-filter-all")}
          {renderFilterChip("user", () => t("scheduleFilterUser"), "schedule-filter-user")}
          {renderFilterChip(
            "agent_inferred",
            () => t("scheduleFilterInferred"),
            "schedule-filter-inferred",
          )}
        </View>

        <Scroll class="flex-1 min-h-0" contentClass="p-2.5 gap-2">
          <If
            when={filteredRules().length > 0}
            else={
              <View testID="schedule-empty-state" class="p-4 gap-3 items-start">
                <Text class="text-foreground text-sm font-semibold">
                  {t("scheduleEmptyTitle")}
                </Text>
                <Text class="text-muted-foreground text-xs">
                  {ruleFilter() === "all"
                    ? t("scheduleEmptyDesc")
                    : t("scheduleFilteredEmptyDesc")}
                </Text>
                <ActionButton
                  compact
                  kind="quiet"
                  testID="schedule-empty-cta"
                  label={
                    ruleFilter() === "all"
                      ? t("scheduleNewRule")
                      : t("scheduleShowAllRules")
                  }
                  onPress={() => {
                    if (ruleFilter() === "all") props.onCreateRule();
                    else props.store.setScheduleRuleFilter("all");
                  }}
                />
              </View>
            }
          >
            <Each of={filteredRules()} key={(rule) => rule.id}>
              {(rule) => {
                const isSelected = () => props.store.selectedScheduleRuleId() === rule().id;
                return (
                  <View
                    testID={`schedule-rule-row-${rule().id}`}
                    class={
                      isSelected()
                        ? "rounded-xl border border-ring bg-muted flex-row items-center transition-colors duration-150 motion-reduce:transition-none"
                        : "rounded-xl border border-border bg-background flex-row items-center transition-colors duration-150 motion-reduce:transition-none"
                    }
                  >
                    <Button
                      testID={`schedule-rule-select-${rule().id}`}
                      selected={isSelected()}
                      accessibilityLabel={rule().title}
                      onPress={() => props.store.selectScheduleRule(rule().id)}
                      class="flex-1 min-w-0 min-h-11 px-3 py-2.5 items-start gap-1 focus-visible:ring-2 focus-visible:ring-ring rounded-l-xl"
                    >
                      <View class="w-full flex-row items-center gap-2">
                        <Text
                          class="flex-1 min-w-0 text-foreground text-sm font-semibold"
                          style={{ numberOfLines: 1 }}
                        >
                          {rule().title}
                        </Text>
                        <View class="rounded-full bg-secondary px-2 py-0.5 shrink-0">
                          <Text class="text-secondary-foreground text-xs font-medium">
                            {rule().origin === "agent_inferred"
                              ? t("scheduleOriginInferred")
                              : t("scheduleOriginUser")}
                          </Text>
                        </View>
                      </View>
                      <Text
                        class="text-muted-foreground text-xs"
                        style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                      >
                        {rule().precheck
                          ? `${formatTriggerSummary(rule().trigger)} · ${t("schedulePrecheckBadge")}`
                          : formatTriggerSummary(rule().trigger)}
                      </Text>
                      <If when={Boolean(rule().precheck?.description?.trim())}>
                        <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                          {rule().precheck?.description?.trim() ?? ""}
                        </Text>
                      </If>
                      <View class="w-full flex-row items-center justify-between gap-2 pt-0.5">
                        <View class="flex-row items-center gap-1.5 shrink-0">
                          <View class={ruleStatusDotClass(rule())} />
                          <Text class="text-muted-foreground text-xs font-medium">
                            {ruleStatusLabel(rule())}
                          </Text>
                        </View>
                        <Text
                          class="text-muted-foreground text-xs"
                          style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                        >
                          {rule().nextRunAt
                            ? t("scheduleNextRunPrefix", {
                                time: formatDate(rule().nextRunAt!),
                              })
                            : t("scheduleNoNextRun")}
                        </Text>
                      </View>
                    </Button>

                    <View class="pr-3 justify-center shrink-0">
                      <ToggleSwitch
                        testID={`schedule-rule-toggle-${rule().id}`}
                        accessibilityLabel={rule().title}
                        checked={rule().enabled}
                        disabled={!canToggleRuleEnabled(rule())}
                        hitSlop={10}
                        onChange={(checked) =>
                          props.store.setScheduleRuleEnabled(rule().id, checked)
                        }
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>
        </Scroll>
      </View>

      {/* Right 58% rule detail & run history */}
      <ScheduleRuleDetailPane
        store={props.store}
        selectedRule={selectedRule}
        selectedRuns={selectedRuns}
        onEditRule={props.onEditRule}
        onDeleteRule={(rule) => void confirmDeleteRule(rule)}
      />
    </View>
  );
}

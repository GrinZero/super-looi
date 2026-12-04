import { signal, Text, View } from "nsh";
import { formatDate, t } from "../../../i18n";
import { ActionButton, CheckboxChip, SwitchRow, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_GITLAB_COMMAND_PREFIXES,
  type GitLabEventKind,
  type GitLabPluginCommand,
  type GitLabPluginState,
  type GitLabTriggerLogEntry,
  type GitLabTriggerRule,
} from "../contracts";

const EVENT_OPTIONS: readonly GitLabEventKind[] = [
  "merge_request",
  "issue",
  "note",
  "push",
  "pipeline",
];

function formatEventKindLabel(kind: GitLabEventKind): string {
  switch (kind) {
    case "merge_request":
      return t("gitlabRuleEventMr");
    case "issue":
      return t("gitlabRuleEventIssue");
    case "note":
      return t("gitlabRuleEventNote");
    case "push":
      return t("gitlabRuleEventPush");
    case "pipeline":
      return t("gitlabRuleEventPipeline");
  }
}

function formatOutcomeLabel(outcome: GitLabTriggerLogEntry["outcome"]): string {
  switch (outcome) {
    case "queued":
      return t("gitlabOutcomeQueued");
    case "running":
      return t("gitlabOutcomeRunning");
    case "succeeded":
      return t("gitlabOutcomeSucceeded");
    case "failed":
      return t("gitlabOutcomeFailed");
    case "filtered_out":
      return t("gitlabOutcomeFiltered");
    case "deduplicated":
      return t("gitlabOutcomeDeduplicated");
    case "ignored_self":
      return t("gitlabOutcomeIgnoredSelf");
    case "rejected_auth":
      return t("gitlabOutcomeRejectedAuth");
  }
}

function outcomeToneClass(outcome: GitLabTriggerLogEntry["outcome"]): string {
  switch (outcome) {
    case "succeeded":
      return "text-verified text-xs font-semibold";
    case "queued":
    case "running":
      return "text-warning text-xs font-semibold";
    case "failed":
    case "rejected_auth":
      return "text-destructive text-xs font-semibold";
    default:
      return "text-muted-foreground text-xs";
  }
}

export function RulesAndLogsPanel(props: {
  ctx: PluginViewContext<GitLabPluginState, GitLabPluginCommand>;
}) {
  const editingId = signal<string | null>(null);
  const ruleName = signal("");
  const projectPattern = signal("*");
  const branchPattern = signal("");
  const selectedEvents = signal<GitLabEventKind[]>(["note"]);
  const actionsCsv = signal("");
  const pipelineStatusesCsv = signal("");
  const requireMention = signal(true);
  const voiceNotify = signal(false);
  const instruction = signal("");

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  const openEditor = (rule?: GitLabTriggerRule) => {
    if (rule) {
      editingId.set(rule.id);
      ruleName.set(rule.name);
      projectPattern.set(rule.projectPattern || "*");
      branchPattern.set(rule.branchPattern ?? "");
      selectedEvents.set(rule.events.length > 0 ? [...rule.events] : ["note"]);
      actionsCsv.set((rule.actions ?? []).join(","));
      pipelineStatusesCsv.set((rule.pipelineStatuses ?? []).join(","));
      requireMention.set(Boolean(rule.requireMentionOrCommand));
      voiceNotify.set(Boolean(rule.voiceNotify));
      instruction.set(rule.instruction ?? "");
    } else {
      editingId.set(`rule_${Date.now()}`);
      ruleName.set("");
      projectPattern.set("*");
      branchPattern.set("");
      selectedEvents.set(["merge_request", "note"]);
      actionsCsv.set("");
      pipelineStatusesCsv.set("");
      requireMention.set(false);
      voiceNotify.set(true);
      instruction.set("");
    }
  };

  const toggleEventKind = (kind: GitLabEventKind, checked: boolean) => {
    const current = selectedEvents();
    if (checked) {
      if (!current.includes(kind)) {
        selectedEvents.set([...current, kind]);
      }
      return;
    }
    const next = current.filter((item) => item !== kind);
    if (next.length > 0) {
      selectedEvents.set(next);
    }
  };

  const handleSaveRule = () => {
    const id = editingId();
    if (!id) return;
    const existing = (state()?.rules ?? []).find((item) => item.id === id);
    const parseCsv = (raw: string) =>
      raw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

    const actions = parseCsv(actionsCsv());
    const pipelineStatuses = parseCsv(pipelineStatusesCsv());
    const preservedPrefixes = existing?.commandPrefixes?.length
      ? existing.commandPrefixes
      : [...DEFAULT_GITLAB_COMMAND_PREFIXES];

    const nextRule: GitLabTriggerRule = {
      id,
      name: ruleName().trim() || projectPattern().trim() || t("gitlabDefaultRuleTitle"),
      enabled: existing ? existing.enabled : true,
      projectPattern: projectPattern().trim() || "*",
      events: selectedEvents(),
      ...(actions.length > 0 ? { actions } : {}),
      ...(pipelineStatuses.length > 0 ? { pipelineStatuses } : {}),
      ...(branchPattern().trim() ? { branchPattern: branchPattern().trim() } : {}),
      requireMentionOrCommand: requireMention(),
      ...(requireMention() ? { commandPrefixes: preservedPrefixes } : {}),
      ...(instruction().trim() ? { instruction: instruction().trim() } : {}),
      voiceNotify: voiceNotify(),
    };

    void props.ctx.sendCommand({ type: "save_rule", rule: nextRule }).then((res) => {
      if (res && !props.ctx.uiError()) {
        editingId.set(null);
        props.ctx.notify(t("gitlabRuleSaved"));
      }
    });
  };

  const rules = () => state()?.rules ?? [];
  const logs = () => [...(state()?.recentTriggers ?? [])].slice(-15).reverse();

  return (
    <View class="gap-3">
      {/* Trigger Rules */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-bold" role="header">
            {t("gitlabRulesSection")}
          </Text>
          <ActionButton
            testID="gitlab-new-rule-btn"
            compact
            label={t("gitlabNewRule")}
            disabled={busy() || !enabled()}
            onPress={() => openEditor()}
          />
        </View>

        <If when={editingId() !== null}>
          <View class="rounded-xl bg-muted p-3 gap-2.5">
            <TextField
              testID="gitlab-rule-name"
              compact
              label={t("gitlabRuleNameLabel")}
              value={ruleName()}
              onChange={ruleName.set}
              placeholder={t("gitlabRuleNamePlaceholder")}
            />
            <View class="flex-row gap-2">
              <View class="flex-1 min-w-0">
                <TextField
                  testID="gitlab-rule-project"
                  compact
                  mono
                  label={t("gitlabRuleProjectLabel")}
                  value={projectPattern()}
                  onChange={projectPattern.set}
                  placeholder={t("gitlabRuleProjectPlaceholder")}
                />
              </View>
              <View class="w-36">
                <TextField
                  testID="gitlab-rule-branch"
                  compact
                  mono
                  label={t("gitlabRuleBranchLabel")}
                  value={branchPattern()}
                  onChange={branchPattern.set}
                  placeholder={t("gitlabRuleBranchPlaceholder")}
                />
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-muted-foreground text-xs font-medium">{t("gitlabRuleEventsLabel")}</Text>
              <View class="flex-row flex-wrap gap-2">
                <Each of={EVENT_OPTIONS} key={(item) => item}>
                  {(kind) => (
                    <CheckboxChip
                      label={formatEventKindLabel(kind())}
                      checked={selectedEvents().includes(kind())}
                      disabled={busy() || !enabled()}
                      onChange={(checked) => toggleEventKind(kind(), checked)}
                    />
                  )}
                </Each>
              </View>
            </View>

            <TextField
              testID="gitlab-rule-actions"
              compact
              mono
              label={t("gitlabRuleActionsLabel")}
              value={actionsCsv()}
              onChange={actionsCsv.set}
              placeholder={t("gitlabRuleActionsPlaceholder")}
            />
            <TextField
              testID="gitlab-rule-pipeline-statuses"
              compact
              mono
              label={t("gitlabRulePipelineStatusesLabel")}
              value={pipelineStatusesCsv()}
              onChange={pipelineStatusesCsv.set}
              placeholder={t("gitlabRulePipelinePlaceholder")}
            />
            <SwitchRow
              testID="gitlab-rule-mention-switch"
              label={t("gitlabRuleMentionOnly")}
              checked={requireMention()}
              disabled={busy() || !enabled()}
              onChange={requireMention.set}
            />
            <SwitchRow
              testID="gitlab-rule-voice-switch"
              label={t("gitlabRuleVoiceNotify")}
              checked={voiceNotify()}
              disabled={busy() || !enabled()}
              onChange={voiceNotify.set}
            />
            <TextField
              testID="gitlab-rule-instruction"
              compact
              multiline
              label={t("gitlabRuleInstructionLabel")}
              value={instruction()}
              onChange={instruction.set}
              placeholder={t("gitlabRuleInstructionPlaceholder")}
            />

            <View class="flex-row items-center justify-end gap-2">
              <ActionButton
                testID="gitlab-cancel-rule"
                compact
                label={t("gitlabCancelEdit")}
                onPress={() => editingId.set(null)}
              />
              <ActionButton
                testID="gitlab-save-rule"
                compact
                kind="primary"
                label={t("gitlabSaveRule")}
                disabled={busy() || !enabled()}
                onPress={handleSaveRule}
              />
            </View>
          </View>
        </If>

        <View class="gap-2">
          <Each of={rules()} key={(item) => item.id}>
            {(rule) => (
              <View class="rounded-xl bg-muted p-2.5 gap-2">
                <SwitchRow
                  label={rule().name}
                  checked={rule().enabled}
                  disabled={busy() || !enabled()}
                  variant="flat"
                  showDivider={false}
                  onChange={(checked) => {
                    void props.ctx.sendCommand({ type: "toggle_rule", ruleId: rule().id, enabled: checked });
                  }}
                />
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="flex-1 min-w-0 text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
                    {rule().projectPattern} · {rule().events.map(formatEventKindLabel).join(", ")}
                    {rule().requireMentionOrCommand ? ` · ${t("gitlabMentionCmdTag")}` : ""}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <ActionButton
                      compact
                      label={t("gitlabEditRule")}
                      disabled={busy() || !enabled()}
                      onPress={() => openEditor(rule())}
                    />
                    <ActionButton
                      compact
                      kind="danger"
                      label={t("gitlabDeleteRule")}
                      disabled={busy() || !enabled()}
                      onPress={() => {
                        void props.ctx.sendCommand({ type: "delete_rule", ruleId: rule().id });
                      }}
                    />
                  </View>
                </View>
              </View>
            )}
          </Each>
        </View>
      </View>

      <View class="h-px bg-border" />

      {/* Recent Trigger Logs */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-bold" role="header">
            {t("gitlabLogsSection")}
          </Text>
          <If when={logs().length > 0}>
            <ActionButton
              testID="gitlab-clear-logs"
              compact
              label={t("gitlabClearLogs")}
              disabled={busy() || !enabled()}
              onPress={() => {
                void props.ctx.sendCommand({ type: "clear_trigger_logs" });
              }}
            />
          </If>
        </View>

        <If
          when={logs().length > 0}
          else={<Text class="text-muted-foreground text-xs">{t("gitlabNoLogs")}</Text>}
        >
          <View class="gap-1.5">
            <Each of={logs()} key={(item) => item.id}>
              {(entry) => (
                <View class="rounded-xl bg-muted px-2.5 py-2 gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="flex-1 min-w-0 text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                      {entry().projectPath} · {entry().objectLabel}
                    </Text>
                    <Text class={outcomeToneClass(entry().outcome)}>
                      {formatOutcomeLabel(entry().outcome)}
                    </Text>
                  </View>
                  <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                    @{entry().actorUsername} · {entry().title}
                  </Text>
                  <If when={Boolean(entry().error || entry().reason || entry().answerPreview)}>
                    <Text
                      class={entry().error ? "text-destructive text-xs font-mono" : "text-muted-foreground text-xs"}
                      style={{ numberOfLines: 2 }}
                    >
                      {entry().error
                        ? `[stage=${entry().error!.stage}${entry().error!.code === undefined ? "" : ` code=${entry().error!.code}`}] ${entry().error!.reason}`
                        : entry().answerPreview || entry().reason}
                    </Text>
                  </If>
                  <If when={Boolean(entry().blockedApprovals?.length)}>
                    <Text class="text-warning text-xs font-mono" style={{ numberOfLines: 1 }}>
                      {t("gitlabBlockedApprovalsPrefix")}
                      {(entry().blockedApprovals ?? [])
                        .map((b) => b.operation || b.toolName || "-")
                        .join(", ")}
                    </Text>
                  </If>
                  <Text class="text-subtle-text text-xs font-mono">
                    {formatDate(entry().receivedAt, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                    {entry().ruleName ? ` · ${entry().ruleName}` : ""}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}

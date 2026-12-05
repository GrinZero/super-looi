import { signal, Text, View } from "nsh";
import { formatDate, t } from "../../../i18n";
import { ActionButton, CheckboxChip, SwitchRow, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_GITHUB_COMMAND_PREFIXES,
  type GitHubEventKind,
  type GitHubPluginCommand,
  type GitHubPluginState,
  type GitHubTriggerLogEntry,
  type GitHubTriggerRule,
} from "../contracts";

const EVENT_OPTIONS: readonly GitHubEventKind[] = [
  "pull_request",
  "issue",
  "comment",
  "push",
  "workflow_run",
];

function formatEventKindLabel(kind: GitHubEventKind): string {
  switch (kind) {
    case "pull_request":
      return t("githubRuleEventPr");
    case "issue":
      return t("githubRuleEventIssue");
    case "comment":
      return t("githubRuleEventComment");
    case "push":
      return t("githubRuleEventPush");
    case "workflow_run":
      return t("githubRuleEventWorkflow");
  }
}

function formatOutcomeLabel(outcome: GitHubTriggerLogEntry["outcome"]): string {
  switch (outcome) {
    case "queued":
      return t("githubOutcomeQueued");
    case "running":
      return t("githubOutcomeRunning");
    case "succeeded":
      return t("githubOutcomeSucceeded");
    case "failed":
      return t("githubOutcomeFailed");
    case "filtered_out":
      return t("githubOutcomeFiltered");
    case "deduplicated":
      return t("githubOutcomeDeduplicated");
    case "ignored_self":
      return t("githubOutcomeIgnoredSelf");
    case "rejected_auth":
      return t("githubOutcomeRejectedAuth");
  }
}

function outcomeToneClass(outcome: GitHubTriggerLogEntry["outcome"]): string {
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
  ctx: PluginViewContext<GitHubPluginState, GitHubPluginCommand>;
}) {
  const editingId = signal<string | null>(null);
  const ruleName = signal("");
  const repositoryPattern = signal("*");
  const branchPattern = signal("");
  const selectedEvents = signal<GitHubEventKind[]>(["comment"]);
  const actionsCsv = signal("");
  const workflowConclusionsCsv = signal("");
  const requireMention = signal(true);
  const voiceNotify = signal(false);
  const instruction = signal("");

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  const openEditor = (rule?: GitHubTriggerRule) => {
    if (rule) {
      editingId.set(rule.id);
      ruleName.set(rule.name);
      repositoryPattern.set(rule.repositoryPattern || "*");
      branchPattern.set(rule.branchPattern ?? "");
      selectedEvents.set(rule.events.length > 0 ? [...rule.events] : ["comment"]);
      actionsCsv.set((rule.actions ?? []).join(","));
      workflowConclusionsCsv.set((rule.workflowConclusions ?? []).join(","));
      requireMention.set(Boolean(rule.requireMentionOrCommand));
      voiceNotify.set(Boolean(rule.voiceNotify));
      instruction.set(rule.instruction ?? "");
    } else {
      editingId.set(`rule_${Date.now()}`);
      ruleName.set("");
      repositoryPattern.set("*");
      branchPattern.set("");
      selectedEvents.set(["pull_request", "comment"]);
      actionsCsv.set("");
      workflowConclusionsCsv.set("");
      requireMention.set(false);
      voiceNotify.set(true);
      instruction.set("");
    }
  };

  const toggleEventKind = (kind: GitHubEventKind, checked: boolean) => {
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
    const workflowConclusions = parseCsv(workflowConclusionsCsv());
    const preservedPrefixes = existing?.commandPrefixes?.length
      ? existing.commandPrefixes
      : [...DEFAULT_GITHUB_COMMAND_PREFIXES];

    const nextRule: GitHubTriggerRule = {
      id,
      name: ruleName().trim() || repositoryPattern().trim() || t("githubDefaultRuleTitle"),
      enabled: existing ? existing.enabled : true,
      repositoryPattern: repositoryPattern().trim() || "*",
      events: selectedEvents(),
      ...(actions.length > 0 ? { actions } : {}),
      ...(workflowConclusions.length > 0 ? { workflowConclusions } : {}),
      ...(branchPattern().trim() ? { branchPattern: branchPattern().trim() } : {}),
      requireMentionOrCommand: requireMention(),
      ...(requireMention() ? { commandPrefixes: preservedPrefixes } : {}),
      ...(instruction().trim() ? { instruction: instruction().trim() } : {}),
      voiceNotify: voiceNotify(),
    };

    void props.ctx.sendCommand({ type: "save_rule", rule: nextRule }).then((res) => {
      if (res && !props.ctx.uiError()) {
        editingId.set(null);
        props.ctx.notify(t("githubRuleSaved"));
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
            {t("githubRulesSection")}
          </Text>
          <ActionButton
            testID="github-new-rule-btn"
            compact
            label={t("githubNewRule")}
            disabled={busy() || !enabled()}
            onPress={() => openEditor()}
          />
        </View>

        <If when={editingId() !== null}>
          <View class="rounded-xl bg-muted p-3 gap-2.5">
            <TextField
              testID="github-rule-name"
              compact
              label={t("githubRuleNameLabel")}
              value={ruleName()}
              onChange={ruleName.set}
              placeholder={t("githubRuleNamePlaceholder")}
            />
            <View class="flex-row gap-2">
              <View class="flex-1 min-w-0">
                <TextField
                  testID="github-rule-repo"
                  compact
                  mono
                  label={t("githubRuleRepoLabel")}
                  value={repositoryPattern()}
                  onChange={repositoryPattern.set}
                  placeholder={t("githubRuleRepoPlaceholder")}
                />
              </View>
              <View class="w-36">
                <TextField
                  testID="github-rule-branch"
                  compact
                  mono
                  label={t("githubRuleBranchLabel")}
                  value={branchPattern()}
                  onChange={branchPattern.set}
                  placeholder={t("githubRuleBranchPlaceholder")}
                />
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-muted-foreground text-xs font-medium">{t("githubRuleEventsLabel")}</Text>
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
              testID="github-rule-actions"
              compact
              mono
              label={t("githubRuleActionsLabel")}
              value={actionsCsv()}
              onChange={actionsCsv.set}
              placeholder={t("githubRuleActionsPlaceholder")}
            />
            <TextField
              testID="github-rule-workflow-conclusions"
              compact
              mono
              label={t("githubRuleWorkflowConclusionsLabel")}
              value={workflowConclusionsCsv()}
              onChange={workflowConclusionsCsv.set}
              placeholder={t("githubRuleWorkflowPlaceholder")}
            />
            <SwitchRow
              testID="github-rule-mention-switch"
              label={t("githubRuleMentionOnly")}
              checked={requireMention()}
              disabled={busy() || !enabled()}
              onChange={requireMention.set}
            />
            <SwitchRow
              testID="github-rule-voice-switch"
              label={t("githubRuleVoiceNotify")}
              checked={voiceNotify()}
              disabled={busy() || !enabled()}
              onChange={voiceNotify.set}
            />
            <TextField
              testID="github-rule-instruction"
              compact
              multiline
              label={t("githubRuleInstructionLabel")}
              value={instruction()}
              onChange={instruction.set}
              placeholder={t("githubRuleInstructionPlaceholder")}
            />

            <View class="flex-row items-center justify-end gap-2">
              <ActionButton
                testID="github-cancel-rule"
                compact
                label={t("githubCancelEdit")}
                onPress={() => editingId.set(null)}
              />
              <ActionButton
                testID="github-save-rule"
                compact
                kind="primary"
                label={t("githubSaveRule")}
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
                    {rule().repositoryPattern} · {rule().events.map(formatEventKindLabel).join(", ")}
                    {rule().requireMentionOrCommand ? ` · ${t("githubMentionCmdTag")}` : ""}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <ActionButton
                      compact
                      label={t("githubEditRule")}
                      disabled={busy() || !enabled()}
                      onPress={() => openEditor(rule())}
                    />
                    <ActionButton
                      compact
                      kind="danger"
                      label={t("githubDeleteRule")}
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
            {t("githubLogsSection")}
          </Text>
          <If when={logs().length > 0}>
            <ActionButton
              testID="github-clear-logs"
              compact
              label={t("githubClearLogs")}
              disabled={busy() || !enabled()}
              onPress={() => {
                void props.ctx.sendCommand({ type: "clear_trigger_logs" });
              }}
            />
          </If>
        </View>

        <If
          when={logs().length > 0}
          else={<Text class="text-muted-foreground text-xs">{t("githubNoLogs")}</Text>}
        >
          <View class="gap-1.5">
            <Each of={logs()} key={(item) => item.id}>
              {(entry) => (
                <View class="rounded-xl bg-muted px-2.5 py-2 gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="flex-1 min-w-0 text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                      {entry().repository} · {entry().objectLabel}
                    </Text>
                    <Text class={outcomeToneClass(entry().outcome)}>
                      {formatOutcomeLabel(entry().outcome)}
                    </Text>
                  </View>
                  <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                    @{entry().actorLogin} · {entry().title}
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
                      {t("githubBlockedApprovalsPrefix")}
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

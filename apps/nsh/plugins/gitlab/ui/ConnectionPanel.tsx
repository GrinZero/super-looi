import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { t } from "../../../i18n";
import { ActionButton, DeckDisclosure, LoadingIndicator, SwitchRow, TextField } from "../../../ui/Controls";
import { formatCliDownloadProgress } from "../../../ui/plugins/cli-progress";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_GITLAB_INSTANCE_URL,
  DEFAULT_GITLAB_WEBHOOK_PORT,
  type GitLabPluginCommand,
  type GitLabPluginState,
} from "../contracts";

export function ConnectionPanel(props: {
  ctx: PluginViewContext<GitLabPluginState, GitLabPluginCommand>;
}) {
  const instanceUrl = signal(DEFAULT_GITLAB_INSTANCE_URL);
  const token = signal("");
  const preferredPort = signal(String(DEFAULT_GITLAB_WEBHOOK_PORT));
  const publicBaseUrl = signal("");
  const ignoreSelfActor = signal(true);
  const showSecret = signal(false);
  const copiedWhich = signal<"url" | "secret" | null>(null);
  const localValidationError = signal("");

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  let syncedConfigKey = "";
  effect(() => {
    const st = state();
    if (!st) return;
    const nextKey = JSON.stringify([
      props.ctx.pluginId,
      st.instanceUrl,
      st.hasToken,
      st.preferredPort,
      st.publicBaseUrl ?? "",
      st.ignoreSelfActor,
    ]);
    if (syncedConfigKey !== nextKey) {
      syncedConfigKey = nextKey;
      instanceUrl.set(st.instanceUrl || DEFAULT_GITLAB_INSTANCE_URL);
      preferredPort.set(String(st.preferredPort || DEFAULT_GITLAB_WEBHOOK_PORT));
      publicBaseUrl.set(st.publicBaseUrl ?? "");
      ignoreSelfActor.set(st.ignoreSelfActor);
      localValidationError.set("");
    }
  });

  effect(() => {
    if (!copiedWhich()) return;
    const timer = setTimeout(() => copiedWhich.set(null), 1800);
    return () => clearTimeout(timer);
  });

  const connState = () => state()?.connectionState ?? "unconfigured";
  const cliStatus = () => state()?.cliStatus ?? "pending";
  const hasToken = () => Boolean(state()?.hasToken);
  const webhookSecret = () => state()?.webhook?.secret ?? "";

  const statusDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    switch (connState()) {
      case "connected":
        return "w-2 h-2 rounded-full bg-verified";
      case "listening":
        return "w-2 h-2 rounded-full bg-warning";
      case "error":
        return "w-2 h-2 rounded-full bg-destructive";
      case "stopped":
      case "unconfigured":
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };

  const statusLabel = () => {
    if (!enabled()) return t("pluginDisabled");
    switch (connState()) {
      case "connected":
        return t("gitlabStateConnected");
      case "listening":
        return t("gitlabStateListening");
      case "stopped":
        return t("gitlabStateStopped");
      case "error":
        return t("gitlabStateError");
      case "unconfigured":
      default:
        return t("gitlabStateUnconfigured");
    }
  };

  const cliLabel = () => {
    switch (cliStatus()) {
      case "ready":
        return t("gitlabCliReady");
      case "installing":
        return t("gitlabCliInstalling");
      case "error":
        return t("gitlabCliError");
      case "pending":
      default:
        return t("gitlabCliPending");
    }
  };

  const diagnosticText = () => {
    if (localValidationError()) return localValidationError();
    const uiErr = props.ctx.uiError();
    if (uiErr && !uiErr.includes("gitlab.cli.")) return uiErr;
    const failure = props.ctx.lastError();
    if (!failure || failure.stage.startsWith("gitlab.cli.")) return "";
    return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
  };

  const copyText = (which: "url" | "secret", raw: string | undefined) => {
    const value = raw?.trim();
    if (!value) return;
    void Clipboard.writeText(value)
      .then((outcome) => {
        if (outcome === "failed") {
          copiedWhich.set(null);
          props.ctx.notify(`[stage=gitlab.clipboard.${which} code=ERR_CLIPBOARD_WRITE] Clipboard write failed`);
          return;
        }
        copiedWhich.set(which);
      })
      .catch((err) => {
        copiedWhich.set(null);
        const detail = err instanceof Error ? err.message : String(err);
        props.ctx.notify(`[stage=gitlab.clipboard.${which} code=ERR_CLIPBOARD_WRITE] ${detail}`);
      });
  };

  const handleSave = () => {
    const portText = preferredPort().trim();
    if (!/^\d+$/.test(portText)) {
      localValidationError.set(t("gitlabInvalidPortError"));
      return;
    }
    const parsedPort = Number.parseInt(portText, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      localValidationError.set(t("gitlabInvalidPortError"));
      return;
    }
    localValidationError.set("");

    const nextToken = token().trim();
    void props.ctx
      .sendCommand<GitLabPluginState>({
        type: "save_connection",
        instanceUrl: instanceUrl().trim() || DEFAULT_GITLAB_INSTANCE_URL,
        ...(nextToken ? { token: nextToken } : {}),
        preferredPort: parsedPort,
        publicBaseUrl: publicBaseUrl().trim(),
        ignoreSelfActor: ignoreSelfActor(),
      })
      .then((res) => {
        if (!res || props.ctx.uiError() || res.cliStatus === "error" || res.connectionState === "error") {
          return;
        }
        token.set("");
        props.ctx.notify(res.hasToken ? t("gitlabConnectionSaved") : t("gitlabListenerSaved"));
      });
  };

  return (
    <View class="gap-3">
      <If when={Boolean(diagnosticText())}>
        <Scroll
          testID="gitlab-diagnostic-error"
          class="max-h-24 rounded-xl bg-muted border border-destructive px-3 py-2"
        >
          <Text class="text-destructive text-xs font-mono">{diagnosticText()}</Text>
        </Scroll>
      </If>

      {/* Connection Header */}
      <View class="gap-2">
        <Text class="text-foreground text-sm font-bold" role="header">
          {t("gitlabConnectionSection")}
        </Text>

        <View class="flex-row items-center gap-2.5">
          <View class="w-10 h-10 rounded-xl bg-muted items-center justify-center shrink-0">
            <PluginVectorIcon name="code" tone="foreground" size={18} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
              {state()?.user
                ? `@${state()!.user!.username} · ${state()!.user!.name}`
                : props.ctx.manifest().name[props.ctx.locale()]}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <View class={statusDotClass()} />
              <Text testID="gitlab-connection-state" class="text-muted-foreground text-xs font-medium">
                {statusLabel()}
              </Text>
              <If when={(state()?.pendingTasks ?? 0) > 0}>
                <Text class="text-warning text-xs font-medium">
                  · {t("gitlabPendingTasks")} {state()?.pendingTasks}
                </Text>
              </If>
            </View>
          </View>
        </View>

        <If when={Boolean(state()?.lastTestResult)}>
          <Text
            testID="gitlab-test-result"
            class={state()?.lastTestResult?.ok ? "text-verified text-xs font-mono" : "text-destructive text-xs font-mono"}
          >
            {state()?.lastTestResult?.message}
          </Text>
        </If>
      </View>

      {/* glab CLI & SKILL Runtime Status */}
      <DeckDisclosure
        title={t("gitlabCliLabel")}
        summary={`${cliLabel()}${state()?.cliVersion ? ` · v${state()!.cliVersion}` : ""}`}
        autoOpenWhen={cliStatus() === "error" || cliStatus() === "installing"}
      >
        <Text
          testID="gitlab-cli-status"
          class={
            cliStatus() === "ready"
              ? "text-verified text-xs font-semibold"
              : cliStatus() === "error"
                ? "text-destructive text-xs font-semibold"
                : "text-muted-foreground text-xs"
          }
        >
          {cliLabel()}
          {state()?.cliVersion ? ` · v${state()!.cliVersion}` : ""}
        </Text>
        <If when={cliStatus() === "installing"}>
          <LoadingIndicator
            inline
            label={formatCliDownloadProgress(
              state()?.cliProgress,
              props.ctx.locale(),
              t("gitlabCliInstalling"),
            )}
          />
        </If>
        <Text class="text-muted-foreground text-xs font-mono">
          {t("gitlabSkillsPrefix")}
          {(state()?.installedSkills ?? []).join(", ") || "-"}
        </Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <ActionButton
            testID="gitlab-reinstall-cli"
            compact
            kind={cliStatus() === "error" ? "primary" : undefined}
            label={t(cliStatus() === "error" ? "pluginRetryInstall" : "gitlabReinstallCli")}
            disabled={busy() || !enabled() || cliStatus() === "installing"}
            onPress={() => {
              void props.ctx.sendCommand({ type: "reinstall_cli" });
            }}
          />
        </View>
        <If when={Boolean(state()?.cliError)}>
          <Scroll class="max-h-28 rounded-lg border border-destructive bg-card p-2">
            <Text testID="gitlab-cli-error" class="text-destructive text-xs font-mono">
              {`[stage=${state()?.cliError?.stage}${state()?.cliError?.code === undefined ? "" : ` code=${state()?.cliError?.code}`}] ${state()?.cliError?.reason}`}
            </Text>
          </Scroll>
        </If>
      </DeckDisclosure>

      <If when={hasToken()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <ActionButton
            testID="gitlab-test-connection"
            compact
            label={t("gitlabTestConnection")}
            disabled={busy() || !enabled() || !hasToken()}
            onPress={() => {
              void props.ctx.sendCommand({ type: "test_connection" });
            }}
          />
        </View>
      </If>

      <View class="h-px bg-border" />

      {/* Credentials & Instance Settings */}
      <View class="gap-2.5">
        <TextField
          testID="gitlab-instance-url"
          compact
          mono
          label={t("gitlabInstanceUrlLabel")}
          value={instanceUrl()}
          onChange={instanceUrl.set}
          placeholder={t("gitlabInstanceUrlPlaceholder")}
        />
        <TextField
          testID="gitlab-token"
          compact
          masked
          mono
          label={t("gitlabTokenLabel")}
          value={token()}
          onChange={token.set}
          placeholder={hasToken() ? t("gitlabTokenSavedPlaceholder") : t("gitlabTokenPlaceholder")}
        />
        <View class="flex-row gap-2">
          <View class="w-32">
            <TextField
              testID="gitlab-webhook-port"
              compact
              mono
              label={t("gitlabWebhookPortLabel")}
              value={preferredPort()}
              onChange={(val) => {
                preferredPort.set(val);
                if (localValidationError()) localValidationError.set("");
              }}
              placeholder="18765"
            />
          </View>
          <View class="flex-1 min-w-0">
            <TextField
              testID="gitlab-public-base-url"
              compact
              mono
              label={t("gitlabPublicBaseUrlLabel")}
              value={publicBaseUrl()}
              onChange={publicBaseUrl.set}
              placeholder={t("gitlabPublicBaseUrlPlaceholder")}
            />
          </View>
        </View>
        <SwitchRow
          testID="gitlab-ignore-self-switch"
          label={t("gitlabIgnoreSelfSwitch")}
          checked={ignoreSelfActor()}
          disabled={busy() || !enabled()}
          onChange={ignoreSelfActor.set}
        />
        <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
          <ActionButton
            testID="gitlab-clear-credentials"
            compact
            kind="danger"
            label={t("gitlabClearCredentials")}
            disabled={busy() || !enabled() || !hasToken()}
            onPress={() => {
              void props.ctx.sendCommand({ type: "clear_credentials" }).then((res) => {
                if (res && !props.ctx.uiError()) {
                  token.set("");
                  props.ctx.notify(t("gitlabCredentialsCleared"));
                }
              });
            }}
          />
          <ActionButton
            testID="gitlab-save-connection"
            compact
            kind="primary"
            label={t("gitlabSaveConnection")}
            disabled={busy() || !enabled()}
            onPress={handleSave}
          />
        </View>
      </View>

      <View class="h-px bg-border" />

      {/* Webhook Endpoint & Setup Guide */}
      <View class="gap-2">
        <Text class="text-foreground text-sm font-bold" role="header">
          {t("gitlabWebhookSection")}
        </Text>

        <View class="rounded-xl bg-muted p-3 gap-2">
          <Text class="text-muted-foreground text-xs">{t("gitlabWebhookUrlLabel")}</Text>
          <Text testID="gitlab-webhook-url" class="text-foreground text-xs font-mono">
            {state()?.activeWebhookUrl || "-"}
          </Text>
          <Text class="text-muted-foreground text-xs pt-1">{t("gitlabWebhookSecretLabel")}</Text>
          <Text testID="gitlab-webhook-secret" class="text-foreground text-xs font-mono">
            {!webhookSecret()
              ? "-"
              : showSecret()
                ? webhookSecret()
                : "••••••••••••••••••••••••••••••••"}
          </Text>
          <View class="flex-row flex-wrap items-center gap-2 pt-1">
            <ActionButton
              testID="gitlab-copy-url"
              compact
              label={copiedWhich() === "url" ? t("gitlabCopied") : t("gitlabCopyUrl")}
              disabled={!state()?.activeWebhookUrl}
              onPress={() => copyText("url", state()?.activeWebhookUrl)}
            />
            <ActionButton
              testID="gitlab-copy-secret"
              compact
              label={copiedWhich() === "secret" ? t("gitlabCopied") : t("gitlabCopySecret")}
              disabled={!webhookSecret()}
              onPress={() => copyText("secret", webhookSecret())}
            />
            <ActionButton
              testID="gitlab-toggle-secret"
              compact
              label={showSecret() ? t("gitlabHideSecret") : t("gitlabShowSecret")}
              disabled={!webhookSecret()}
              onPress={() => showSecret.set(!showSecret())}
            />
            <ActionButton
              testID="gitlab-refresh-address"
              compact
              label={t("gitlabRefreshAddress")}
              disabled={busy() || !enabled()}
              onPress={() => {
                void props.ctx.sendCommand({ type: "refresh_webhook_address" });
              }}
            />
            <ActionButton
              testID="gitlab-regenerate-secret"
              compact
              label={t("gitlabRegenerateSecret")}
              disabled={busy() || !enabled()}
              onPress={() => {
                void props.ctx.sendCommand({ type: "regenerate_webhook_secret" });
              }}
            />
          </View>
        </View>

        <View class="rounded-xl bg-muted p-3 gap-1">
          <Text class="text-foreground text-xs font-bold">{t("gitlabWebhookGuideTitle")}</Text>
          <Text class="text-muted-foreground text-xs">{t("gitlabWebhookStep1")}</Text>
          <Text class="text-muted-foreground text-xs">{t("gitlabWebhookStep2")}</Text>
          <Text class="text-muted-foreground text-xs">{t("gitlabWebhookStep3")}</Text>
        </View>
      </View>
    </View>
  );
}

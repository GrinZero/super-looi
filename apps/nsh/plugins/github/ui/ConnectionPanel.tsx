import { effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, DeckDisclosure, LoadingIndicator, SwitchRow, TextField } from "../../../ui/Controls";
import { formatCliDownloadProgress } from "../../../ui/plugins/cli-progress";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_GITHUB_INSTANCE_URL,
  DEFAULT_GITHUB_WEBHOOK_PORT,
  type GitHubAuthMethod,
  type GitHubPluginCommand,
  type GitHubPluginState,
} from "../contracts";
import { OAuthDeviceCard } from "./OAuthDeviceCard";
import { WebhookEndpointCard } from "./WebhookEndpointCard";

export function ConnectionPanel(props: {
  ctx: PluginViewContext<GitHubPluginState, GitHubPluginCommand>;
}) {
  const instanceUrl = signal(DEFAULT_GITHUB_INSTANCE_URL);
  const authMode = signal<GitHubAuthMethod>("oauth");
  const token = signal("");
  const preferredPort = signal(String(DEFAULT_GITHUB_WEBHOOK_PORT));
  const publicBaseUrl = signal("");
  const ignoreSelfActor = signal(true);
  const localValidationError = signal("");
  const suppressedUiError = signal("");

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  let syncedConfigKey = "";
  effect(() => {
    const st = state();
    if (!st) return;
    if (st.connectionState === "connected" && !props.ctx.lastError()) {
      suppressedUiError.set(props.ctx.uiError());
    }
    const nextKey = JSON.stringify([
      props.ctx.pluginId,
      st.instanceUrl,
      st.hasToken,
      st.authMethod ?? "",
      st.preferredPort,
      st.publicBaseUrl ?? "",
      st.ignoreSelfActor,
    ]);
    if (syncedConfigKey !== nextKey) {
      syncedConfigKey = nextKey;
      instanceUrl.set(st.instanceUrl || DEFAULT_GITHUB_INSTANCE_URL);
      if (st.authMethod) authMode.set(st.authMethod);
      preferredPort.set(String(st.preferredPort || DEFAULT_GITHUB_WEBHOOK_PORT));
      publicBaseUrl.set(st.publicBaseUrl ?? "");
      ignoreSelfActor.set(st.ignoreSelfActor);
      localValidationError.set("");
    }
  });

  const connState = () => state()?.connectionState ?? "unconfigured";
  const cliStatus = () => state()?.cliStatus ?? "pending";
  const hasToken = () => Boolean(state()?.hasToken);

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
        return t("githubStateConnected");
      case "listening":
        return t("githubStateListening");
      case "stopped":
        return t("githubStateStopped");
      case "error":
        return t("githubStateError");
      case "unconfigured":
      default:
        return t("githubStateUnconfigured");
    }
  };

  const cliLabel = () => {
    switch (cliStatus()) {
      case "ready":
        return t("githubCliReady");
      case "installing":
        return t("githubCliInstalling");
      case "error":
        return t("githubCliError");
      case "pending":
      default:
        return t("githubCliPending");
    }
  };

  const diagnosticText = () => {
    if (localValidationError()) return localValidationError();
    const uiErr = props.ctx.uiError();
    if (uiErr && uiErr !== suppressedUiError() && !uiErr.includes("github.cli.")) return uiErr;
    const failure = props.ctx.lastError();
    if (!failure || failure.stage.startsWith("github.cli.")) return "";
    return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
  };

  const parsePortOrSetError = (): number | undefined => {
    const portText = preferredPort().trim();
    if (!/^\d+$/.test(portText)) {
      localValidationError.set(t("githubInvalidPortError"));
      return undefined;
    }
    const parsedPort = Number.parseInt(portText, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      localValidationError.set(t("githubInvalidPortError"));
      return undefined;
    }
    localValidationError.set("");
    return parsedPort;
  };

  const handleSave = (includeToken: boolean) => {
    const parsedPort = parsePortOrSetError();
    if (parsedPort === undefined) return;
    const nextToken = includeToken ? token().trim() : "";
    void props.ctx
      .sendCommand<GitHubPluginState>({
        type: "save_connection",
        instanceUrl: instanceUrl().trim() || DEFAULT_GITHUB_INSTANCE_URL,
        ...(nextToken ? { token: nextToken } : {}),
        preferredPort: parsedPort,
        publicBaseUrl: publicBaseUrl().trim(),
        ignoreSelfActor: ignoreSelfActor(),
      })
      .then((res) => {
        if (!res || props.ctx.uiError() || res.cliStatus === "error" || res.connectionState === "error") {
          return;
        }
        if (includeToken) token.set("");
        props.ctx.notify(res.hasToken ? t("githubConnectionSaved") : t("githubListenerSaved"));
      });
  };

  return (
    <View class="gap-3">
      <If when={Boolean(diagnosticText())}>
        <Scroll
          testID="github-diagnostic-error"
          class="max-h-24 rounded-xl bg-muted border border-destructive px-3 py-2"
        >
          <Text class="text-destructive text-xs font-mono">{diagnosticText()}</Text>
        </Scroll>
      </If>

      {/* Connection Header */}
      <View class="gap-2">
        <Text class="text-foreground text-sm font-bold" role="header">
          {t("githubConnectionSection")}
        </Text>

        <View class="flex-row items-center gap-2.5">
          <View class="w-10 h-10 rounded-xl bg-muted items-center justify-center shrink-0">
            <PluginVectorIcon name="code" tone="foreground" size={18} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
              {state()?.user
                ? `@${state()!.user!.login} · ${state()!.user!.name}`
                : props.ctx.manifest().name[props.ctx.locale()]}
            </Text>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <View class={statusDotClass()} />
              <Text testID="github-connection-state" class="text-muted-foreground text-xs font-medium">
                {statusLabel()}
              </Text>
              <If when={hasToken() && Boolean(state()?.authMethod)}>
                <Text testID="github-auth-method-badge" class="text-muted-foreground text-xs font-mono">
                  · {state()?.authMethod === "oauth" ? "OAuth" : "PAT"}
                </Text>
              </If>
              <If when={(state()?.pendingTasks ?? 0) > 0}>
                <Text class="text-warning text-xs font-medium">
                  · {t("githubPendingTasks")} {state()?.pendingTasks}
                </Text>
              </If>
            </View>
          </View>
        </View>

        <If when={Boolean(state()?.lastTestResult)}>
          <Text
            testID="github-test-result"
            class={state()?.lastTestResult?.ok ? "text-verified text-xs font-mono" : "text-destructive text-xs font-mono"}
          >
            {state()?.lastTestResult?.message}
          </Text>
        </If>
      </View>

      {/* gh CLI & SKILL Runtime Status */}
      <DeckDisclosure
        title={t("githubCliLabel")}
        summary={`${cliLabel()}${state()?.cliVersion ? ` · v${state()!.cliVersion}` : ""}`}
        autoOpenWhen={cliStatus() === "error" || cliStatus() === "installing"}
      >
        <Text
          testID="github-cli-status"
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
              t("githubCliInstalling"),
            )}
          />
        </If>
        <Text class="text-muted-foreground text-xs font-mono">
          {t("githubSkillsPrefix")}
          {(state()?.installedSkills ?? []).join(", ") || "-"}
        </Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <ActionButton
            testID="github-reinstall-cli"
            compact
            kind={cliStatus() === "error" ? "primary" : undefined}
            label={t(cliStatus() === "error" ? "pluginRetryInstall" : "githubReinstallCli")}
            disabled={busy() || !enabled() || cliStatus() === "installing"}
            onPress={() => {
              void props.ctx.sendCommand({ type: "reinstall_cli" });
            }}
          />
        </View>
        <If when={Boolean(state()?.cliError)}>
          <Scroll class="max-h-28 rounded-lg border border-destructive bg-card p-2">
            <Text testID="github-cli-error" class="text-destructive text-xs font-mono">
              {`[stage=${state()?.cliError?.stage}${state()?.cliError?.code === undefined ? "" : ` code=${state()?.cliError?.code}`}] ${state()?.cliError?.reason}`}
            </Text>
          </Scroll>
        </If>
      </DeckDisclosure>

      <If when={hasToken()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <ActionButton
            testID="github-test-connection"
            compact
            label={t("githubTestConnection")}
            disabled={busy() || !enabled() || !hasToken()}
            onPress={() => {
              void props.ctx.sendCommand({ type: "test_connection" });
            }}
          />
          <ActionButton
            testID="github-clear-credentials"
            compact
            kind="danger"
            label={t("githubClearCredentials")}
            disabled={busy() || !enabled()}
            onPress={() => {
              void props.ctx.sendCommand({ type: "clear_credentials" }).then((res) => {
                if (res && !props.ctx.uiError()) {
                  token.set("");
                  props.ctx.notify(t("githubCredentialsCleared"));
                }
              });
            }}
          />
        </View>
      </If>

      <View class="h-px bg-border" />

      {/* Instance URL & Authentication Mode */}
      <View class="gap-2.5">
        <TextField
          testID="github-instance-url"
          compact
          mono
          label={t("githubInstanceUrlLabel")}
          value={instanceUrl()}
          onChange={instanceUrl.set}
          placeholder={t("githubInstanceUrlPlaceholder")}
        />

        <View class="flex-row gap-2">
          <Button
            testID="github-mode-oauth"
            selected={authMode() === "oauth"}
            disabled={busy() || !enabled()}
            onPress={() => authMode.set("oauth")}
            class={
              authMode() === "oauth"
                ? "flex-1 min-h-11 rounded-xl border border-ring bg-muted px-3 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
                : "flex-1 min-h-11 rounded-xl border border-border bg-card px-3 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
            }
          >
            <Text class={authMode() === "oauth" ? "text-foreground text-xs font-semibold" : "text-muted-foreground text-xs font-medium"}>
              {t("githubModeOAuth")}
            </Text>
          </Button>
          <Button
            testID="github-mode-pat"
            selected={authMode() === "pat"}
            disabled={busy() || !enabled()}
            onPress={() => authMode.set("pat")}
            class={
              authMode() === "pat"
                ? "flex-1 min-h-11 rounded-xl border border-ring bg-muted px-3 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
                : "flex-1 min-h-11 rounded-xl border border-border bg-card px-3 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
            }
          >
            <Text class={authMode() === "pat" ? "text-foreground text-xs font-semibold" : "text-muted-foreground text-xs font-medium"}>
              {t("githubModePat")}
            </Text>
          </Button>
        </View>

        <If
          when={authMode() === "oauth"}
          else={
            <View class="gap-2">
              <TextField
                testID="github-token"
                compact
                masked
                mono
                label={t("githubTokenLabel")}
                value={token()}
                onChange={token.set}
                placeholder={hasToken() ? t("githubTokenSavedPlaceholder") : t("githubTokenPlaceholder")}
              />
              <View class="flex-row items-center justify-end">
                <ActionButton
                  testID="github-save-connection"
                  compact
                  kind="primary"
                  label={t("githubSaveConnection")}
                  disabled={busy() || !enabled()}
                  onPress={() => handleSave(true)}
                />
              </View>
            </View>
          }
        >
          <OAuthDeviceCard ctx={props.ctx} instanceUrl={instanceUrl} />
        </If>

        <View class="flex-row gap-2">
          <View class="w-32">
            <TextField
              testID="github-webhook-port"
              compact
              mono
              label={t("githubWebhookPortLabel")}
              value={preferredPort()}
              onChange={(val) => {
                preferredPort.set(val);
                if (localValidationError()) localValidationError.set("");
              }}
              placeholder={String(DEFAULT_GITHUB_WEBHOOK_PORT)}
            />
          </View>
          <View class="flex-1 min-w-0">
            <TextField
              testID="github-public-base-url"
              compact
              mono
              label={t("githubPublicBaseUrlLabel")}
              value={publicBaseUrl()}
              onChange={publicBaseUrl.set}
              placeholder={t("githubPublicBaseUrlPlaceholder")}
            />
          </View>
        </View>
        <SwitchRow
          testID="github-ignore-self-switch"
          label={t("githubIgnoreSelfSwitch")}
          checked={ignoreSelfActor()}
          disabled={busy() || !enabled()}
          onChange={ignoreSelfActor.set}
        />
        <If when={authMode() === "oauth"}>
          <View class="flex-row items-center justify-end">
            <ActionButton
              testID="github-save-listener"
              compact
              label={t("githubSaveListener")}
              disabled={busy() || !enabled()}
              onPress={() => handleSave(false)}
            />
          </View>
        </If>
      </View>

      <View class="h-px bg-border" />

      <WebhookEndpointCard ctx={props.ctx} />
    </View>
  );
}

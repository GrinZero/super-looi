import { Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, LoadingIndicator } from "../../../ui/Controls";
import { formatCliDownloadProgress } from "../../../ui/plugins/cli-progress";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { MailAccountView, MailPluginCommand, MailPluginState } from "../contracts";
import { GmailOAuthCard } from "./GmailOAuthCard";
import { ImapAccountForm } from "./ImapAccountForm";

function accountDotClass(acc: MailAccountView): string {
  switch (acc.authState) {
    case "connected":
      return "w-2 h-2 rounded-full bg-verified";
    case "authorizing":
    case "reauth_required":
      return "w-2 h-2 rounded-full bg-warning";
    case "error":
      return "w-2 h-2 rounded-full bg-destructive";
    default:
      return "w-2 h-2 rounded-full bg-subtle-text";
  }
}

function accountStateLabel(acc: MailAccountView): string {
  switch (acc.authState) {
    case "connected":
      return t("mailStateConnected");
    case "authorizing":
      return t("mailStateAuthorizing");
    case "reauth_required":
      return t("mailStateReauth");
    case "error":
      return t("mailStateError");
    default:
      return t("mailStateUnconfigured");
  }
}

export function AccountPanel(props: {
  ctx: PluginViewContext<MailPluginState, MailPluginCommand>;
}) {
  const addMode = signal<"gmail" | "imap">("gmail");
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const accounts = () => state()?.accounts ?? [];

  const cliStatus = () => state()?.cliStatus ?? "pending";
  const cliDotClass = () => {
    switch (cliStatus()) {
      case "ready":
        return "w-2 h-2 rounded-full bg-verified";
      case "installing":
        return "w-2 h-2 rounded-full bg-warning";
      case "error":
        return "w-2 h-2 rounded-full bg-destructive";
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };
  const cliLabel = () => {
    switch (cliStatus()) {
      case "ready":
        return `${t("mailCliReady")} · v${state()?.cliVersion ?? "3.0.0"}`;
      case "installing":
        return t("mailCliInstalling");
      case "error":
        return t("mailCliError");
      default:
        return t("mailCliPending");
    }
  };

  return (
    <View class="gap-3">
      {/* Connected Accounts Card */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
        <Text role="header" class="text-foreground text-sm font-semibold">
          {t("mailAccountsSection")}
        </Text>

        <If
          when={accounts().length > 0}
          else={
            <Text class="text-muted-foreground text-xs">{t("mailNoAccounts")}</Text>
          }
        >
          <View class="gap-2.5">
            <Each of={accounts()} key={(item) => item.id}>
              {(accSignal) => {
                const acc = () => accSignal();
                return (
                  <View class="rounded-xl border border-border bg-muted p-3 gap-2">
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <View class={accountDotClass(acc())} />
                        <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                          {acc().email}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <View class="rounded-full bg-card border border-border px-2 py-0.5">
                          <Text class="text-muted-foreground text-xs">
                            {acc().provider === "gmail_oauth" ? t("mailProviderGmail") : t("mailProviderImap")}
                          </Text>
                        </View>
                        <If when={acc().isDefault}>
                          <View class="rounded-full bg-primary px-2 py-0.5">
                            <Text class="text-primary-foreground text-xs font-medium">
                              {t("mailDefaultBadge")}
                            </Text>
                          </View>
                        </If>
                      </View>
                    </View>

                    <Text class="text-muted-foreground text-xs">
                      {`${acc().label} · ${accountStateLabel(acc())}`}
                    </Text>

                    <If when={Boolean(acc().lastError)}>
                      <View class="rounded-lg border border-destructive bg-card p-2">
                        <Text class="text-destructive text-xs font-mono">
                          {`[${acc().lastError?.stage}${acc().lastError?.code ? ` code=${acc().lastError?.code}` : ""}] ${acc().lastError?.reason}`}
                        </Text>
                      </View>
                    </If>

                    <View class="flex-row flex-wrap gap-2">
                      <ActionButton
                        compact
                        label={t("mailTestConnection")}
                        disabled={busy() || !enabled()}
                        onPress={() => void props.ctx.sendCommand({ type: "test_account", accountId: acc().id })}
                      />
                      <If when={acc().provider === "gmail_oauth"}>
                        <ActionButton
                          compact
                          label={t("mailRefreshAuth")}
                          disabled={busy() || !enabled()}
                          onPress={() => void props.ctx.sendCommand({ type: "refresh_gmail_auth", accountId: acc().id })}
                        />
                        <ActionButton
                          compact
                          label={t("mailRelogin")}
                          disabled={busy() || !enabled()}
                          onPress={() => {
                            addMode.set("gmail");
                            void props.ctx.sendCommand({
                              type: "begin_gmail_oauth",
                              accountId: acc().id,
                              label: acc().label,
                              clientMode: acc().gmail?.clientMode ?? "custom",
                              scopeMode: acc().gmail?.scopeMode ?? "readonly",
                              loginHint: acc().email,
                            });
                          }}
                        />
                      </If>
                      <If when={!acc().isDefault}>
                        <ActionButton
                          compact
                          label={t("mailSetDefault")}
                          disabled={busy() || !enabled()}
                          onPress={() => void props.ctx.sendCommand({ type: "set_default_account", accountId: acc().id })}
                        />
                      </If>
                      <ActionButton
                        compact
                        kind="danger"
                        label={t("mailRemoveAccount")}
                        disabled={busy() || !enabled()}
                        onPress={() => void props.ctx.sendCommand({ type: "remove_account", accountId: acc().id })}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={Boolean(state()?.lastTestResult)}>
          <Text
            class={state()?.lastTestResult?.ok ? "text-verified text-xs" : "text-destructive text-xs"}
          >
            {state()?.lastTestResult?.message}
          </Text>
        </If>
      </View>

      {/* Add Account Card */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <Text role="header" class="text-foreground text-sm font-semibold">
          {t("mailAddAccountSection")}
        </Text>

        <View class="flex-row gap-2">
          <View class="flex-1">
            <ActionButton
              compact
              kind={addMode() === "gmail" ? "primary" : "quiet"}
              selected={addMode() === "gmail"}
              label={t("mailModeGmailOAuth")}
              onPress={() => addMode.set("gmail")}
              testID="mail-tab-gmail"
            />
          </View>
          <View class="flex-1">
            <ActionButton
              compact
              kind={addMode() === "imap" ? "primary" : "quiet"}
              selected={addMode() === "imap"}
              label={t("mailModeCustomImap")}
              onPress={() => addMode.set("imap")}
              testID="mail-tab-imap"
            />
          </View>
        </View>

        <If when={addMode() === "gmail"} else={<ImapAccountForm ctx={props.ctx} />}>
          <GmailOAuthCard ctx={props.ctx} />
        </If>
      </View>

      {/* Guest CLI & Skills Card */}
      <View class="rounded-2xl border border-border bg-card p-3 gap-2.5">
        <View class="flex-row items-center justify-between gap-1.5">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-1.5 min-w-0">
              <View class={`${cliDotClass()} shrink-0`} />
              <Text class="text-foreground text-xs font-semibold flex-1 min-w-0">
                {t("mailCliSection")}
              </Text>
            </View>
            <Text
              class={
                cliStatus() === "ready"
                  ? "text-verified text-xs font-medium"
                  : cliStatus() === "error"
                    ? "text-destructive text-xs font-medium"
                    : "text-muted-foreground text-xs"
              }
              style={{ numberOfLines: 1 }}
            >
              {cliLabel()}
            </Text>
          </View>
          <Button
            testID="mail-reinstall-cli"
            disabled={busy() || !enabled() || cliStatus() === "installing"}
            onPress={() => void props.ctx.sendCommand({ type: "reinstall_cli" })}
            class={
              cliStatus() === "error"
                ? "min-h-11 shrink-0 rounded-xl bg-primary px-2.5 items-center justify-center active:opacity-70 transition-colors duration-150 focus:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-35"
                : "min-h-11 shrink-0 rounded-xl border border-border bg-card px-2.5 items-center justify-center hover:bg-muted active:bg-muted transition-colors duration-150 focus:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-35"
            }
          >
            <Text
              class={
                cliStatus() === "error"
                  ? "text-primary-foreground text-xs font-semibold"
                  : "text-foreground text-xs font-medium"
              }
            >
              {t(cliStatus() === "error" ? "pluginRetryInstall" : "mailReinstallCli")}
            </Text>
          </Button>
        </View>

        <If when={cliStatus() === "installing"}>
          <LoadingIndicator
            inline
            label={formatCliDownloadProgress(
              state()?.cliProgress,
              props.ctx.locale(),
              t("mailCliInstalling"),
            )}
          />
        </If>

        <If when={(state()?.installedSkills?.length ?? 0) > 0}>
          <Text class="text-muted-foreground text-xs">
            {`${t("mailSkillsPrefix")}${(state()?.installedSkills ?? []).join(", ")}`}
          </Text>
        </If>

        <If when={Boolean(state()?.cliError)}>
          <Scroll class="max-h-28 rounded-xl border border-destructive bg-muted p-2">
            <Text class="text-destructive text-xs font-mono">
              {`[${state()?.cliError?.stage}${state()?.cliError?.code ? ` code=${state()?.cliError?.code}` : ""}] ${state()?.cliError?.reason}`}
            </Text>
          </Scroll>
        </If>
      </View>
    </View>
  );
}

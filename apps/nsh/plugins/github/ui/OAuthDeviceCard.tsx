import { Clipboard, effect, openUrl, signal, Text, View } from "nsh";
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger, Button } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, LoadingIndicator, SelectField, TextField } from "../../../ui/Controls";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import { QrCodeCanvas } from "../../../ui/QrCodeCanvas";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_GITHUB_INSTANCE_URL,
  type GitHubOAuthClientMode,
  type GitHubOAuthScopePreset,
  type GitHubPluginCommand,
  type GitHubPluginState,
} from "../contracts";

export function OAuthDeviceCard(props: {
  ctx: PluginViewContext<GitHubPluginState, GitHubPluginCommand>;
  instanceUrl: () => string;
}) {
  const defaultConfigured = () => Boolean(props.ctx.state()?.defaultOAuthClientConfigured);
  const clientMode = signal<GitHubOAuthClientMode>(defaultConfigured() ? "default" : "custom");
  const customClientId = signal("");
  const scopePreset = signal<GitHubOAuthScopePreset>("repo");
  const copiedCode = signal(false);
  const guideOpen = signal<string[]>([]);

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const oauth = () => props.ctx.state()?.oauth;
  const authorizing = () => oauth()?.status === "authorizing" && Boolean(oauth()?.userCode);

  effect(() => {
    if (!copiedCode()) return;
    const timer = setTimeout(() => copiedCode.set(false), 1800);
    return () => clearTimeout(timer);
  });

  const handleBegin = () => {
    void props.ctx.sendCommand({
      type: "begin_oauth",
      instanceUrl: props.instanceUrl().trim() || DEFAULT_GITHUB_INSTANCE_URL,
      clientMode: clientMode(),
      ...(clientMode() === "custom" ? { clientId: customClientId().trim() } : {}),
      scopePreset: scopePreset(),
    });
  };

  const handleOpenBrowser = (url: string) => {
    void openUrl(url)
      .then((res) => {
        if (res && typeof res === "object" && "opened" in res && res.opened === false) {
          props.ctx.notify("[stage=github.oauth.open_url code=ERR_OPEN_URL] Failed to open verification URL");
        }
      })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        props.ctx.notify(`[stage=github.oauth.open_url code=ERR_OPEN_URL] ${detail}`);
      });
  };

  const handleCopyUserCode = () => {
    const code = oauth()?.userCode;
    if (!code) return;
    void Clipboard.writeText(code)
      .then((outcome) => {
        if (outcome === "failed") {
          props.ctx.notify("[stage=github.clipboard.user_code code=ERR_CLIPBOARD_WRITE] Clipboard write failed");
          return;
        }
        copiedCode.set(true);
      })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        props.ctx.notify(`[stage=github.clipboard.user_code code=ERR_CLIPBOARD_WRITE] ${detail}`);
      });
  };

  return (
    <View class="rounded-xl bg-muted p-3 gap-2.5">
      <If
        when={authorizing()}
        else={
          <View class="gap-2.5">
            <View class="flex-row gap-2">
              <Button
                testID="github-oauth-client-default"
                selected={clientMode() === "default"}
                disabled={busy() || !enabled() || !defaultConfigured()}
                onPress={() => clientMode.set("default")}
                class={
                  clientMode() === "default"
                    ? "flex-1 min-h-11 rounded-xl border border-ring bg-card px-2.5 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
                    : "flex-1 min-h-11 rounded-xl border border-border bg-background px-2.5 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
                }
              >
                <Text
                  class={
                    clientMode() === "default"
                      ? "text-foreground text-xs font-semibold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                >
                  {t("githubOAuthClientDefault")}
                </Text>
              </Button>
              <Button
                testID="github-oauth-client-custom"
                selected={clientMode() === "custom"}
                disabled={busy() || !enabled()}
                onPress={() => clientMode.set("custom")}
                class={
                  clientMode() === "custom"
                    ? "flex-1 min-h-11 rounded-xl border border-ring bg-card px-2.5 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
                    : "flex-1 min-h-11 rounded-xl border border-border bg-background px-2.5 items-center justify-center hover:bg-accent active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring transition-colors duration-150 motion-reduce:duration-0 motion-reduce:active:scale-100 disabled:opacity-40"
                }
              >
                <Text
                  class={
                    clientMode() === "custom"
                      ? "text-foreground text-xs font-semibold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                >
                  {t("githubOAuthClientCustom")}
                </Text>
              </Button>
            </View>

            <If when={!defaultConfigured() && clientMode() === "custom"}>
              <Text class="text-muted-foreground text-xs">{t("githubOAuthDefaultUnavailable")}</Text>
            </If>

            <If when={clientMode() === "custom"}>
              <TextField
                testID="github-oauth-client-id"
                compact
                mono
                label={t("githubOAuthClientIdLabel")}
                value={customClientId()}
                onChange={customClientId.set}
                placeholder={t("githubOAuthClientIdPlaceholder")}
              />
            </If>

            <SelectField<GitHubOAuthScopePreset>
              testID="github-oauth-scope"
              compact
              label={t("githubOAuthScopeLabel")}
              value={scopePreset()}
              onChange={scopePreset.set}
              disabled={busy() || !enabled()}
              items={[
                { value: "repo", title: t("githubOAuthScopeRepo") },
                { value: "readonly", title: t("githubOAuthScopeReadonly") },
              ]}
            />

            <If when={oauth()?.status === "expired" || oauth()?.status === "denied" || oauth()?.status === "error"}>
              <Text testID="github-oauth-status-error" class="text-destructive text-xs font-mono">
                {oauth()?.error
                  ? `[stage=${oauth()!.error!.stage}${oauth()!.error!.code !== undefined ? ` code=${oauth()!.error!.code}` : ""}] ${oauth()!.error!.reason}`
                  : oauth()?.status === "expired"
                    ? t("githubOAuthExpired")
                    : t("githubOAuthDenied")}
              </Text>
            </If>

            <View class="flex-row items-center justify-end">
              <ActionButton
                testID="github-oauth-begin"
                compact
                kind="primary"
                label={t("githubOAuthBeginLogin")}
                disabled={busy() || !enabled() || (clientMode() === "custom" && !customClientId().trim())}
                onPress={handleBegin}
              />
            </View>

            <Accordion value={guideOpen()} onChange={(e) => guideOpen.set(e.value)}>
              <AccordionItem value="guide">
                <AccordionHeader>
                  <AccordionTrigger class="min-h-11 py-2 px-1 -mx-1 rounded-lg flex-row items-center justify-between gap-2 hover:bg-card active:bg-card focus-visible:ring-2 focus-visible:ring-ring">
                    <Text class="text-muted-foreground text-xs font-semibold">{t("githubOAuthGuideTitle")}</Text>
                    <PluginVectorIcon
                      name={guideOpen().includes("guide") ? "chevron_down" : "chevron_right"}
                      tone="muted"
                      size={14}
                    />
                  </AccordionTrigger>
                </AccordionHeader>
                <AccordionPanel class="pt-1.5 gap-1">
                  <Text class="text-muted-foreground text-xs">{t("githubOAuthGuideStep1")}</Text>
                  <Text class="text-muted-foreground text-xs">{t("githubOAuthGuideStep2")}</Text>
                  <Text class="text-muted-foreground text-xs">{t("githubOAuthGuideStep3")}</Text>
                </AccordionPanel>
              </AccordionItem>
            </Accordion>
          </View>
        }
      >
        <View testID="github-oauth-pending" class="gap-2.5">
          <LoadingIndicator inline label={t("githubOAuthWaiting")} />

          <View class="rounded-xl bg-card border border-border p-3 items-center gap-2">
            <Text class="text-muted-foreground text-xs">{t("githubOAuthUserCodeLabel")}</Text>
            <Text testID="github-oauth-user-code" class="text-foreground text-xl font-bold font-mono tracking-widest">
              {oauth()?.userCode ?? ""}
            </Text>
            <If when={Boolean(oauth()?.verificationUri)}>
              <QrCodeCanvas
                testID="github-oauth-qr"
                value={oauth()!.verificationUri!}
                label={t("githubOAuthQrTitle")}
                description={t("githubOAuthWaiting")}
                size={136}
                zoomable
                locale={props.ctx.locale()}
                openUrlLabel={t("githubOAuthOpenBrowser")}
                onOpenUrl={handleOpenBrowser}
                onNotify={(msg) => props.ctx.notify(msg)}
              />
            </If>
          </View>

          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row flex-wrap items-center gap-2">
              <If when={Boolean(oauth()?.verificationUri)}>
                <ActionButton
                  testID="github-oauth-open-browser"
                  compact
                  kind="primary"
                  label={t("githubOAuthOpenBrowser")}
                  onPress={() => handleOpenBrowser(oauth()!.verificationUri!)}
                />
              </If>
              <ActionButton
                testID="github-oauth-copy-code"
                compact
                label={copiedCode() ? t("githubCopied") : t("githubOAuthCopyCode")}
                onPress={handleCopyUserCode}
              />
            </View>
            <ActionButton
              testID="github-oauth-cancel"
              compact
              label={t("githubCancel")}
              onPress={() => {
                void props.ctx.sendCommand({ type: "cancel_oauth" });
              }}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

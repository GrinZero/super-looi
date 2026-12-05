import { Clipboard, effect, openUrl, signal, Text, View } from "nsh";
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, LoadingIndicator, SelectField, TextField } from "../../../ui/Controls";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import { QrCodeCanvas } from "../../../ui/QrCodeCanvas";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  GmailOAuthClientMode,
  GmailScopeMode,
  MailPluginCommand,
  MailPluginState,
} from "../contracts";

export function GmailOAuthCard(props: {
  ctx: PluginViewContext<MailPluginState, MailPluginCommand>;
}) {
  const defaultConfigured = () => Boolean(props.ctx.state()?.defaultGmailClientConfigured);
  const label = signal("");
  const clientMode = signal<GmailOAuthClientMode>(defaultConfigured() ? "default" : "custom");
  const scopeMode = signal<GmailScopeMode>("readonly");
  const clientId = signal("");
  const clientSecret = signal("");
  const hostedDomain = signal("");
  const loginHint = signal("");
  const customRedirectUri = signal("");
  const customAuthEndpoint = signal("");
  const customTokenEndpoint = signal("");
  const customApiBaseUrl = signal("");
  const callbackInput = signal("");
  const copied = signal(false);
  const advancedOpen = signal<string[]>([]);
  const guideOpen = signal<string[]>([]);

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const oauth = () => props.ctx.state()?.oauth;
  const authorizing = () => oauth()?.status === "authorizing" && Boolean(oauth()?.authUrl);

  effect(() => {
    if (!copied()) return;
    const timer = setTimeout(() => copied.set(false), 1800);
    return () => clearTimeout(timer);
  });

  const handleOpenBrowser = (url: string) => {
    void openUrl(url).catch((err) => {
      props.ctx.notify(err instanceof Error ? err.message : String(err));
    });
  };

  const handleCopyAuthUrl = () => {
    const url = oauth()?.authUrl;
    if (!url) return;
    void Clipboard.writeText(url)
      .then(() => copied.set(true))
      .catch((err) => props.ctx.notify(err instanceof Error ? err.message : String(err)));
  };

  const handleBegin = () => {
    void props.ctx.sendCommand({
      type: "begin_gmail_oauth",
      ...(label().trim() ? { label: label().trim() } : {}),
      clientMode: clientMode(),
      scopeMode: scopeMode(),
      ...(clientMode() === "custom" ? { clientId: clientId().trim(), clientSecret: clientSecret().trim() } : {}),
      ...(hostedDomain().trim() ? { hostedDomain: hostedDomain().trim() } : {}),
      ...(loginHint().trim() ? { loginHint: loginHint().trim() } : {}),
      ...(customRedirectUri().trim() ? { customRedirectUri: customRedirectUri().trim() } : {}),
      ...(customAuthEndpoint().trim() ? { customAuthEndpoint: customAuthEndpoint().trim() } : {}),
      ...(customTokenEndpoint().trim() ? { customTokenEndpoint: customTokenEndpoint().trim() } : {}),
      ...(customApiBaseUrl().trim() ? { customApiBaseUrl: customApiBaseUrl().trim() } : {}),
    });
  };

  const handleComplete = (raw?: string) => {
    const value = (raw ?? callbackInput()).trim();
    if (!value) return;
    void props.ctx.sendCommand({ type: "complete_gmail_oauth", callbackInput: value }).then(() => {
      callbackInput.set("");
    });
  };

  const handlePasteAndComplete = () => {
    void Clipboard.readText()
      .then((text) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        callbackInput.set(trimmed);
        handleComplete(trimmed);
      })
      .catch((err) => props.ctx.notify(err instanceof Error ? err.message : String(err)));
  };

  return (
    <View class="gap-2.5">
      <TextField
        compact
        label={t("mailAccountLabelField")}
        value={label()}
        onChange={(v) => label.set(v)}
        placeholder={t("mailAccountLabelPlaceholder")}
        testID="mail-gmail-label"
      />

      <SelectField
        compact
        label={t("mailGmailClientModeLabel")}
        value={clientMode()}
        onChange={(v) => clientMode.set(v)}
        items={[
          { title: t("mailGmailClientDefault"), value: "default" },
          { title: t("mailGmailClientCustom"), value: "custom" },
        ]}
        testID="mail-gmail-client-mode"
      />

      <If when={clientMode() === "default" && !defaultConfigured()}>
        <View class="rounded-xl border border-warning bg-muted p-2.5">
          <Text class="text-warning text-xs">{t("mailGmailDefaultUnavailable")}</Text>
        </View>
      </If>

      <SelectField
        compact
        label={t("mailGmailScopeLabel")}
        value={scopeMode()}
        onChange={(v) => scopeMode.set(v)}
        items={[
          { title: t("mailGmailScopeReadonly"), value: "readonly" },
          { title: t("mailGmailScopeModify"), value: "modify" },
        ]}
        testID="mail-gmail-scope"
      />

      <If when={clientMode() === "custom"}>
        <View class="gap-2.5">
          <TextField
            compact
            mono
            label={t("mailGmailClientIdLabel")}
            value={clientId()}
            onChange={(v) => clientId.set(v)}
            placeholder={t("mailGmailClientIdPlaceholder")}
            testID="mail-gmail-client-id"
          />
          <TextField
            compact
            masked
            mono
            label={t("mailGmailClientSecretLabel")}
            value={clientSecret()}
            onChange={(v) => clientSecret.set(v)}
            placeholder={t("mailGmailClientSecretPlaceholder")}
            testID="mail-gmail-client-secret"
          />
        </View>
      </If>

      <TextField
        compact
        label={t("mailGmailHostedDomainLabel")}
        value={hostedDomain()}
        onChange={(v) => hostedDomain.set(v)}
        placeholder={t("mailGmailHostedDomainPlaceholder")}
        testID="mail-gmail-hd"
      />

      <TextField
        compact
        label={t("mailGmailLoginHintLabel")}
        value={loginHint()}
        onChange={(v) => loginHint.set(v)}
        placeholder={t("mailGmailLoginHintPlaceholder")}
        testID="mail-gmail-login-hint"
      />

      <Accordion value={advancedOpen()} onChange={(ev) => advancedOpen.set(ev.value)}>
        <AccordionItem value="advanced" class="rounded-xl border border-border bg-muted px-3">
          <AccordionHeader>
            <AccordionTrigger
              testID="mail-gmail-advanced-toggle"
              class="min-h-11 flex-row items-center justify-between gap-2"
            >
              <Text class="text-foreground text-xs font-medium">{t("mailGmailAdvancedTitle")}</Text>
              <PluginVectorIcon
                name={advancedOpen().includes("advanced") ? "chevron_down" : "chevron_right"}
                tone="muted"
                size={14}
              />
            </AccordionTrigger>
          </AccordionHeader>
          <AccordionPanel reveal={true} accessibilityLabel={t("mailGmailAdvancedTitle")}>
            <View class="pb-3 gap-2">
              <TextField
                compact
                mono
                label={t("mailGmailCustomRedirectLabel")}
                value={customRedirectUri()}
                onChange={(v) => customRedirectUri.set(v)}
                placeholder={t("mailGmailCustomRedirectPlaceholder")}
                testID="mail-gmail-redirect"
              />
              <TextField
                compact
                mono
                label={t("mailGmailCustomAuthUrlLabel")}
                value={customAuthEndpoint()}
                onChange={(v) => customAuthEndpoint.set(v)}
                placeholder="https://accounts.google.com/o/oauth2/v2/auth"
              />
              <TextField
                compact
                mono
                label={t("mailGmailCustomTokenUrlLabel")}
                value={customTokenEndpoint()}
                onChange={(v) => customTokenEndpoint.set(v)}
                placeholder="https://oauth2.googleapis.com/token"
              />
              <TextField
                compact
                mono
                label={t("mailGmailCustomApiUrlLabel")}
                value={customApiBaseUrl()}
                onChange={(v) => customApiBaseUrl.set(v)}
                placeholder="https://gmail.googleapis.com/gmail/v1"
              />
            </View>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>

      <ActionButton
        compact
        kind="primary"
        label={t("mailGmailBeginLogin")}
        disabled={busy() || !enabled()}
        onPress={handleBegin}
        testID="mail-gmail-begin"
      />

      <If when={authorizing()}>
        <View class="rounded-xl border border-border bg-muted p-3 gap-2.5">
          <LoadingIndicator inline label={t("mailGmailOAuthWaiting")} />
          <View class="flex-row items-start gap-3">
            <QrCodeCanvas
              value={oauth()?.authUrl ?? ""}
              size={120}
              label={t("mailGmailBeginLogin")}
              onOpenUrl={handleOpenBrowser}
              locale={props.ctx.locale()}
              surface="card"
              onNotify={(msg) => props.ctx.notify(msg)}
            />
            <View class="flex-1 min-w-0 gap-2">
              <View class="flex-row flex-wrap gap-2">
                <ActionButton
                  compact
                  kind="primary"
                  label={t("mailGmailOpenBrowser")}
                  disabled={busy() || !enabled()}
                  onPress={() => handleOpenBrowser(oauth()?.authUrl ?? "")}
                  testID="mail-gmail-open-browser"
                />
                <ActionButton
                  compact
                  label={copied() ? t("mailCopied") : t("mailGmailCopyLink")}
                  disabled={busy() || !enabled()}
                  onPress={handleCopyAuthUrl}
                  testID="mail-gmail-copy-link"
                />
              </View>
              <Text class="text-muted-foreground text-xs font-mono">
                {oauth()?.redirectUri}
              </Text>
            </View>
          </View>

          <TextField
            compact
            mono
            label={t("mailGmailCallbackLabel")}
            value={callbackInput()}
            onChange={(v) => callbackInput.set(v)}
            placeholder={t("mailGmailCallbackPlaceholder")}
            onSubmit={() => handleComplete()}
            testID="mail-gmail-callback-input"
          />

          <View class="flex-row flex-wrap gap-2">
            <ActionButton
              compact
              kind="primary"
              label={t("mailGmailPasteAndComplete")}
              disabled={busy() || !enabled()}
              onPress={handlePasteAndComplete}
              testID="mail-gmail-paste-complete"
            />
            <ActionButton
              compact
              label={t("mailGmailCompleteLogin")}
              disabled={busy() || !enabled() || !callbackInput().trim()}
              onPress={() => handleComplete()}
              testID="mail-gmail-complete"
            />
            <ActionButton
              compact
              kind="danger"
              label={t("mailCancel")}
              disabled={busy()}
              onPress={() => void props.ctx.sendCommand({ type: "cancel_gmail_oauth" })}
              testID="mail-gmail-cancel"
            />
          </View>
        </View>
      </If>

      <If when={oauth()?.status === "error" && Boolean(oauth()?.error)}>
        <View class="rounded-xl border border-destructive bg-card p-2.5">
          <Text class="text-destructive text-xs font-mono">
            {`[${oauth()?.error?.stage}${oauth()?.error?.code ? ` code=${oauth()?.error?.code}` : ""}] ${oauth()?.error?.reason}`}
          </Text>
        </View>
      </If>

      <Accordion value={guideOpen()} onChange={(ev) => guideOpen.set(ev.value)}>
        <AccordionItem value="guide" class="rounded-xl border border-border bg-muted px-3">
          <AccordionHeader>
            <AccordionTrigger
              testID="mail-gmail-guide-toggle"
              class="min-h-11 flex-row items-center justify-between gap-2"
            >
              <Text class="text-foreground text-xs font-medium">{t("mailGmailGuideTitle")}</Text>
              <PluginVectorIcon
                name={guideOpen().includes("guide") ? "chevron_down" : "chevron_right"}
                tone="muted"
                size={14}
              />
            </AccordionTrigger>
          </AccordionHeader>
          <AccordionPanel reveal={true} accessibilityLabel={t("mailGmailGuideTitle")}>
            <View class="pb-3 gap-1.5">
              <Text class="text-muted-foreground text-xs">{t("mailGmailGuideStep1")}</Text>
              <Text class="text-muted-foreground text-xs">{t("mailGmailGuideStep2")}</Text>
              <Text class="text-muted-foreground text-xs">{t("mailGmailGuideStep3")}</Text>
            </View>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </View>
  );
}

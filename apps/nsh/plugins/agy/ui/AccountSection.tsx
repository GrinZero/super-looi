import { Clipboard, effect, openUrl, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, IconButton, TextField } from "../../../ui/Controls";
import { formatCliDownloadProgress } from "../../../ui/plugins/cli-progress";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { AgyAuthMode, AgyPluginCommand, AgyPluginState } from "../contracts";

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

export function AccountSection(props: {
  ctx: PluginViewContext<AgyPluginState, AgyPluginCommand>;
  geminiBaseUrl: () => string;
  setGeminiBaseUrl: (value: string) => void;
}) {
  const apiKeyDraft = signal("");
  const oauthCodeDraft = signal("");
  const manualCodeExpanded = signal(false);
  const localValidationError = signal("");
  const actionBusy = signal(false);

  const busy = () => props.ctx.busy() || actionBusy();
  const enabled = () => props.ctx.enabled();
  const auth = () => props.ctx.auth();
  const state = () => props.ctx.state();
  const authMode = () => state()?.authMode ?? "google_oauth";
  const isOAuth = () => authMode() === "google_oauth";
  const isApiKeyMode = () => authMode() === "gemini_api_key";
  const authorizing = () => isOAuth() && auth()?.state === "authorizing";
  const signedIn = () => auth()?.state === "signed_in";
  const isCliInstalling = () => state()?.cliStatus === "installing";
  const isCliError = () => state()?.cliStatus === "error";

  effect(() => {
    if (signedIn() && isApiKeyMode()) {
      apiKeyDraft.set("");
      localValidationError.set("");
    }
    if (!authorizing()) {
      manualCodeExpanded.set(false);
      oauthCodeDraft.set("");
    }
  });

  const statusDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    if (isCliInstalling() || authorizing()) return "w-2 h-2 rounded-full bg-warning";
    if (isCliError() || auth()?.state === "unavailable") return "w-2 h-2 rounded-full bg-destructive";
    if (signedIn()) return "w-2 h-2 rounded-full bg-verified";
    return "w-2 h-2 rounded-full bg-subtle-text";
  };

  const statusLabel = () => {
    if (!enabled()) return t("pluginDisabled");
    if (isCliInstalling()) {
      return formatCliDownloadProgress(state()?.cliProgress, props.ctx.locale(), t("pluginCliInstalling"));
    }
    if (isCliError()) return t("agyCliError");
    if (state()?.cliInstallRequired) return t("agyCliMissing");
    if (authorizing()) return t("pluginAuthorizing");
    if (signedIn()) return auth()?.accountLabel ? `${t("pluginSignedIn")} · ${auth()!.accountLabel}` : t("pluginSignedIn");
    if (auth()?.state === "unavailable") return t("pluginAccountUnavailable");
    return t("pluginSignedOut");
  };

  const diagnosticError = () => {
    if (localValidationError()) return localValidationError();
    if (props.ctx.uiError()) return props.ctx.uiError();
    const failure = props.ctx.lastError();
    if (failure) {
      return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
    }
    return "";
  };

  const switchAuthMode = async (mode: AgyAuthMode) => {
    if (mode === authMode() || busy() || !enabled()) return;
    localValidationError.set("");
    actionBusy.set(true);
    try {
      await props.ctx.sendCommand({ type: "set_auth_mode", authMode: mode });
    } finally {
      actionBusy.set(false);
    }
  };

  const handleSaveApiKey = async () => {
    const key = apiKeyDraft().trim();
    if (!key) {
      localValidationError.set("[stage=agy.auth.gemini code=ERR_AGY_API_KEY_EMPTY] " + t("agyApiKeyPlaceholder"));
      return;
    }
    localValidationError.set("");
    actionBusy.set(true);
    try {
      const updated = await props.ctx.sendCommand({
        type: "save_api_key",
        apiKey: key,
        baseUrl: props.geminiBaseUrl().trim() || DEFAULT_GEMINI_BASE_URL,
      });
      if (updated) {
        apiKeyDraft.set("");
      }
    } finally {
      actionBusy.set(false);
    }
  };

  const handleClearApiKey = async () => {
    localValidationError.set("");
    actionBusy.set(true);
    try {
      const updated = await props.ctx.sendCommand({ type: "clear_api_key" });
      if (updated && !props.ctx.uiError()) {
        props.ctx.notify(t("agyKeyCleared"));
      }
    } finally {
      actionBusy.set(false);
    }
  };

  const handleSubmitOAuthCode = async () => {
    const code = oauthCodeDraft().trim();
    if (!code) {
      localValidationError.set("[stage=agy.login.code code=ERR_AGY_OAUTH_CODE_EMPTY] " + t("agyManualCodePlaceholder"));
      return;
    }
    localValidationError.set("");
    actionBusy.set(true);
    try {
      const updated = await props.ctx.sendCommand({ type: "submit_oauth_code", code });
      if (updated) {
        oauthCodeDraft.set("");
        manualCodeExpanded.set(false);
      }
    } finally {
      actionBusy.set(false);
    }
  };

  return (
    <View class="gap-3">
      {/* Section 1: Account & Auth Mode */}
      <View class="gap-2.5">
        <Text class="text-foreground text-sm font-bold" role="header">
          {t("pluginAccountSection")}
        </Text>

        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <View class="w-10 h-10 rounded-xl bg-muted border border-border items-center justify-center shrink-0">
              <PluginVectorIcon name="sparkles" tone="foreground" size={18} />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                {t("agyGoogleAccountTitle")}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <View class={statusDotClass()} />
                <Text testID="agy-account-state" class="text-muted-foreground text-xs font-medium" style={{ numberOfLines: 1 }}>
                  {statusLabel()}
                </Text>
              </View>
            </View>
          </View>

          <If when={isOAuth()}>
            <View class="shrink-0">
              <If when={Boolean(state()?.cliVersion) && !signedIn() && !authorizing()}>
                <ActionButton
                  testID="agy-oauth-login"
                  compact
                  kind="primary"
                  label={t("agySignIn")}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx.beginLogin();
                  }}
                />
              </If>
              <If when={authorizing()}>
                <ActionButton
                  testID="agy-oauth-cancel"
                  compact
                  label={t("pluginCancel")}
                  disabled={busy()}
                  onPress={() => {
                    void props.ctx.cancelLogin();
                  }}
                />
              </If>
              <If when={signedIn()}>
                <ActionButton
                  testID="agy-logout"
                  compact
                  label={t("pluginSignOut")}
                  disabled={busy()}
                  onPress={() => {
                    void props.ctx.logout();
                  }}
                />
              </If>
            </View>
          </If>
        </View>

        <Text class="text-muted-foreground text-xs">{t("agyPluginDescription")}</Text>

        {/* Auth Mode Switcher */}
        <View class="gap-1.5">
          <Text class="text-muted-foreground text-xs font-medium">{t("agyAuthModeLabel")}</Text>
          <View class="flex-row gap-2">
            <Button
              testID="agy-mode-oauth"
              selected={isOAuth()}
              disabled={busy() || !enabled()}
              onPress={() => {
                void switchAuthMode("google_oauth");
              }}
              class={
                isOAuth()
                  ? "flex-1 min-h-11 rounded-xl border border-primary bg-primary/15 px-3 items-center justify-center transition duration-150 motion-reduce:duration-0 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                  : "flex-1 min-h-11 rounded-xl border border-border bg-background px-3 items-center justify-center hover:bg-muted transition duration-150 motion-reduce:duration-0 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
              }
            >
              <Text class={isOAuth() ? "text-primary text-xs font-semibold" : "text-foreground text-xs font-medium"} style={{ numberOfLines: 1 }}>
                {t("agyAuthModeOAuth")}
              </Text>
            </Button>
            <Button
              testID="agy-mode-apikey"
              selected={isApiKeyMode()}
              disabled={busy() || !enabled()}
              onPress={() => {
                void switchAuthMode("gemini_api_key");
              }}
              class={
                isApiKeyMode()
                  ? "flex-1 min-h-11 rounded-xl border border-primary bg-primary/15 px-3 items-center justify-center transition duration-150 motion-reduce:duration-0 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                  : "flex-1 min-h-11 rounded-xl border border-border bg-background px-3 items-center justify-center hover:bg-muted transition duration-150 motion-reduce:duration-0 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
              }
            >
              <Text class={isApiKeyMode() ? "text-primary text-xs font-semibold" : "text-foreground text-xs font-medium"} style={{ numberOfLines: 1 }}>
                {t("agyAuthModeApiKey")}
              </Text>
            </Button>
          </View>
        </View>

        {/* OAuth Controls */}
        <If when={isOAuth()}>
          <View class="gap-2">
            <View class="flex-row flex-wrap items-center gap-2">
              <Button
                testID="agy-refresh"
                disabled={busy() || authorizing() || !enabled()}
                onPress={() => {
                  void props.ctx.refresh();
                }}
                class="min-h-11 px-3.5 rounded-full border border-border bg-background flex-row items-center gap-1.5 hover:bg-muted active:scale-[0.97] motion-reduce:active:scale-100 transition-colors duration-150 motion-reduce:duration-0 focus:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
              >
                <PluginVectorIcon name="refresh" tone="foreground" size={14} />
                <Text class="text-foreground text-xs font-medium">{t("pluginRefresh")}</Text>
              </Button>

              <If when={authorizing() && Boolean(auth()?.url)}>
                <ActionButton
                  compact
                  label={t("pluginOpenSignIn")}
                  onPress={() => {
                    const url = auth()?.url;
                    if (!url) return;
                    void openUrl(url)
                      .then((res) => {
                        if (res && typeof res === "object" && "opened" in res && res.opened === false) {
                          props.ctx.notify("[stage=agy.oauth.open_url code=ERR_OPEN_URL] Failed to open verification URL");
                        }
                      })
                      .catch((err) => {
                        const msg = err instanceof Error ? err.message : String(err);
                        props.ctx.notify(`[stage=agy.oauth.open_url code=ERR_OPEN_URL] ${msg}`);
                      });
                  }}
                />
                <IconButton
                  icon="copy"
                  kind="outline"
                  label={t("copyLink")}
                  onPress={() => {
                    const url = auth()?.url;
                    if (!url) return;
                    void Clipboard.writeText(url)
                      .then((outcome) => {
                        if (outcome === "failed") {
                          props.ctx.notify("[stage=agy.clipboard.oauth_url code=ERR_CLIPBOARD_WRITE] Clipboard write failed");
                        }
                      })
                      .catch((err) => {
                        const msg = err instanceof Error ? err.message : String(err);
                        props.ctx.notify(`[stage=agy.clipboard.oauth_url code=ERR_CLIPBOARD_WRITE] ${msg}`);
                      });
                  }}
                />
              </If>

              <If when={authorizing() && !state()?.oauthRequiresCode}>
                <ActionButton
                  testID="agy-toggle-code"
                  compact
                  label={t("agyManualCodeToggle")}
                  disabled={busy()}
                  onPress={() => manualCodeExpanded.set(!manualCodeExpanded())}
                />
              </If>
            </View>

            <If when={authorizing() && Boolean(auth()?.url)}>
              <Text class="text-muted-foreground text-xs">{t("pluginContinueInBrowser")}</Text>
            </If>

            <If when={authorizing() && (Boolean(state()?.oauthRequiresCode) || manualCodeExpanded())}>
              <View class="rounded-xl bg-muted border border-border p-2.5 gap-2">
                <TextField
                  testID="agy-oauth-code-input"
                  compact
                  mono
                  value={oauthCodeDraft()}
                  placeholder={t("agyManualCodePlaceholder")}
                  onChange={(val) => oauthCodeDraft.set(val)}
                  onSubmit={() => {
                    void handleSubmitOAuthCode();
                  }}
                />
                <View class="flex-row justify-end">
                  <ActionButton
                    testID="agy-oauth-code-submit"
                    compact
                    kind="primary"
                    label={t("agyManualCodeSubmit")}
                    disabled={busy() || !oauthCodeDraft().trim()}
                    onPress={() => {
                      void handleSubmitOAuthCode();
                    }}
                  />
                </View>
              </View>
            </If>

            <If when={signedIn() && Boolean(state()?.usageSummary?.summary)}>
              <Text class="text-muted-foreground text-xs font-mono">
                {t("agyUsagePrefix")}
                {state()!.usageSummary!.summary}
              </Text>
            </If>
          </View>
        </If>

        {/* Gemini API Key Form */}
        <If when={isApiKeyMode()}>
          <View class="rounded-xl bg-muted border border-border p-3 gap-2.5">
            <TextField
              testID="agy-gemini-key-input"
              compact
              masked
              mono
              label={t("agyApiKeyLabel")}
              value={apiKeyDraft()}
              placeholder={state()?.hasApiKey ? t("agyApiKeySavedPlaceholder") : t("agyApiKeyPlaceholder")}
              onChange={(val) => apiKeyDraft.set(val)}
              onSubmit={() => {
                void handleSaveApiKey();
              }}
            />
            <TextField
              testID="agy-gemini-url-input"
              compact
              mono
              label={t("agyBaseUrlLabel")}
              value={props.geminiBaseUrl()}
              placeholder={DEFAULT_GEMINI_BASE_URL}
              onChange={(val) => props.setGeminiBaseUrl(val)}
            />
            <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
              <If when={Boolean(state()?.hasApiKey)}>
                <ActionButton
                  testID="agy-clear-key"
                  compact
                  kind="danger"
                  label={t("agyClearKey")}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void handleClearApiKey();
                  }}
                />
              </If>
              <ActionButton
                testID="agy-save-key"
                compact
                kind="primary"
                label={t("agyVerifyAndSaveKey")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  void handleSaveApiKey();
                }}
              />
            </View>
            <Text class="text-muted-foreground text-xs">{t("agyRemoteDisabledHint")}</Text>
          </View>
        </If>

        <If when={Boolean(diagnosticError())}>
          <Scroll class="max-h-24 rounded-xl bg-muted border border-destructive px-3 py-2">
            <Text testID="agy-error" class="text-destructive text-xs font-mono">
              {diagnosticError()}
            </Text>
          </Scroll>
        </If>
      </View>

      <View class="h-px bg-border" />

      {/* Section 2: Capabilities */}
      <View class="gap-2.5">
        <Text class="text-foreground text-sm font-bold" role="header">
          {t("pluginAgentTools")}
        </Text>

        <View class="flex-row items-center gap-2.5">
          <View class="w-9 h-9 rounded-xl bg-muted border border-border items-center justify-center shrink-0">
            <PluginVectorIcon name="terminal" tone="foreground" size={16} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-xs font-semibold">{t("agyExecTitle")}</Text>
            <Text class="text-muted-foreground text-xs">{t("agyExecDescription")}</Text>
          </View>
        </View>

        <View class="flex-row items-center gap-2.5">
          <View class="w-9 h-9 rounded-xl bg-muted border border-border items-center justify-center shrink-0">
            <PluginVectorIcon name="cloud" tone="foreground" size={16} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-xs font-semibold">{t("agyRemoteTitle")}</Text>
            <Text class="text-muted-foreground text-xs">{t("agyRemoteDescription")}</Text>
          </View>
        </View>

        <View class="flex-row items-center gap-2.5">
          <View class="w-9 h-9 rounded-xl bg-muted border border-border items-center justify-center shrink-0">
            <PluginVectorIcon name="sparkles" tone="foreground" size={16} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-xs font-semibold">{t("agyUsageTitle")}</Text>
            <Text class="text-muted-foreground text-xs">{t("agyUsageDescription")}</Text>
          </View>
        </View>
      </View>
    </View>
  );
}

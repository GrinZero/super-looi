import { Clipboard, cleanup, effect, openUrl, platform, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { OAuthBrowser } from "super-looi/native";
import type { LlmBrandId, LlmChannelStatus } from "../generated/looi-runtime.js";
import { formatDate, t, translateMessage } from "../i18n";
import { nativeErrorReason, uiMessage } from "../runtime/messages";
import type { createAppStore } from "../store";
import { ActionButton, IconButton, LoadingIndicator, TextField } from "./Controls";

/** OAuth authentication panel for LLM channels (sign-in prompt, connected summary, device code, and browser callback). */
export function ModelsOAuthSection(props: {
  store: ReturnType<typeof createAppStore>;
  brandId: () => LlmBrandId;
  channel: () => LlmChannelStatus;
  testIdPrefix?: string;
}) {
  const tid = (id: string) => `${props.testIdPrefix ?? ""}${id}`;
  const oauthCallbackUrl = signal("");
  const browserError = signal("");
  const showManualCallback = signal(false);
  let browser: OAuthBrowser | undefined;

  effect(() => {
    void props.channel().providerId;
    oauthCallbackUrl.set("");
    showManualCallback.set(false);
  });

  const confirmDisconnect = async () => {
    const result = await AlertDialog.show({
      title: t("modelConfirmClearCredTitle", { brand: props.channel().label }),
      description: t("modelConfirmClearCredBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("modelConfirmClearCredConfirm"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      void props.store.removeProviderCredential(props.channel().providerId);
    }
  };

  const oauthExpiryStatus = () => {
    if (props.channel().oauthAutoRefresh) {
      return {
        expired: false,
        label: t("modelOauthAutoRefresh"),
      };
    }
    const raw = props.channel().oauthExpiresAt;
    if (!raw) return null;
    const ts = typeof raw === "number" ? raw : Date.parse(String(raw));
    if (!Number.isFinite(ts)) return null;
    if (ts <= Date.now()) return { expired: true, label: t("modelOauthExpiredBadge") };
    return {
      expired: false,
      label: t("modelOauthExpiresAt", {
        time: formatDate(ts, { dateStyle: "short", timeStyle: "short" }),
      }),
    };
  };

  const manualCallbackVisible = () =>
    showManualCallback() ||
    Boolean(oauthCallbackUrl().trim()) ||
    Boolean(browserError()) ||
    Boolean(props.store.oauth().error);

  effect(() => {
    const flow = props.store.oauth();
    if (!flow.running || flow.providerId !== props.channel().providerId || flow.kind === "progress") {
      browser?.close();
    }
  });
  cleanup(() => browser?.close());

  const openSigninPage = async (url: string) => {
    browserError.set("");
    try {
      if (props.channel().providerId === "openai" && (platform.os === "ios" || platform.os === "android")) {
        browser ??= new OAuthBrowser();
        browser.open(url);
      } else if (!(await openUrl(url)).opened) {
        browserError.set(t("oauthBrowserUnavailable"));
      }
    } catch (error) {
      browserError.set(translateMessage(uiMessage("oauthBrowserError", { reason: nativeErrorReason(error) })));
    }
  };

  const startOAuth = () => {
    const providerId = props.channel().providerId;
    browserError.set("");
    void props.store.startProviderOAuth(providerId, providerId === "openai"
      ? (url) => { void openSigninPage(url); }
      : undefined);
  };

  const copyOAuthText = async (text: string, success: string) => {
    try {
      const status = await Clipboard.writeText(text);
      if (status === "written") {
        props.store.notifySuccess(uiMessage(success));
      } else if (status === "requested") {
        props.store.notify(uiMessage("clipboardWriteRequested"));
      } else {
        props.store.notifyError(uiMessage("clipboardWriteRejected"));
      }
      return status !== "failed";
    } catch (error) {
      props.store.notifyError(uiMessage("clipboardWriteError", { reason: nativeErrorReason(error) }));
      return false;
    }
  };

  const copyAndOpenDeviceOAuth = async () => {
    const { userCode, url } = props.store.oauth();
    if (userCode && !(await copyOAuthText(userCode, "oauthCodeCopied"))) return;
    if (!url) return;
    try {
      if (!(await openUrl(url)).opened) props.store.notifyError(uiMessage("oauthBrowserUnavailable"));
    } catch (error) {
      props.store.notifyError(uiMessage("oauthBrowserError", { reason: nativeErrorReason(error) }));
    }
  };

  const copyOAuthLoginUrl = async () => {
    const url = props.store.oauth().url;
    if (url) await copyOAuthText(url, "signinLinkCopied");
  };

  return (
    <View class="gap-3 border-t border-border pt-3">
      <If
        when={
          props.store.oauth().running &&
          props.store.oauth().providerId === props.channel().providerId
        }
        else={
          <If
            when={props.channel().hasOAuth}
            else={
              <View class="flex-row items-center justify-between gap-3 rounded-xl bg-muted px-3.5 py-2.5">
                <Text class="text-muted-foreground text-xs flex-1 min-w-0">
                  {t("signInOnTheOfficialWebsiteTokens")}
                </Text>
                <ActionButton
                  label={
                    props.brandId() === "kimi"
                      ? t("signInWithKimiCode")
                      : props.brandId() === "xai"
                        ? t("signInWithXai")
                        : t("signInWithChatgpt")
                  }
                  testID={tid("oauth-start-btn")}
                  kind="primary"
                  compact={true}
                  disabled={!props.store.ready()}
                  onPress={startOAuth}
                />
              </View>
            }
          >
            <View class="gap-3 rounded-xl border border-border bg-muted p-3.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <View
                    class={
                      oauthExpiryStatus()?.expired
                        ? "w-2 h-2 rounded-full bg-destructive shrink-0"
                        : "w-2 h-2 rounded-full bg-verified shrink-0"
                    }
                  />
                  <Text
                    class={
                      oauthExpiryStatus()?.expired
                        ? "text-destructive text-xs font-semibold"
                        : "text-verified text-xs font-semibold"
                    }
                  >
                    {oauthExpiryStatus()?.expired
                      ? oauthExpiryStatus()!.label
                      : t("subscriptionAccountConnected")}
                  </Text>
                </View>
              </View>
              <If when={Boolean(oauthExpiryStatus()) && !oauthExpiryStatus()?.expired}>
                <Text class="text-muted-foreground text-xs">
                  {oauthExpiryStatus()!.label}
                </Text>
              </If>
              <View class="flex-row flex-wrap gap-2">
                <ActionButton
                  label={t("reauthorize")}
                  compact={true}
                  onPress={startOAuth}
                />
                <ActionButton
                  label={t("disconnect")}
                  kind="danger"
                  compact={true}
                  onPress={() => void confirmDisconnect()}
                />
              </View>
            </View>
          </If>
        }
      >
        <If
          when={props.store.oauth().kind === "device_code"}
          else={
            <If
              when={
                props.store.oauth().kind === "auth_url" ||
                props.store.oauth().kind === "awaiting_callback"
              }
              else={
                <View class="gap-2.5 rounded-xl border border-border bg-muted p-3.5">
                  <LoadingIndicator
                    inline={true}
                    label={props.store.oauth().instructions || t("authorizing")}
                  />
                  <View class="flex-row justify-end">
                    <ActionButton
                      label={t("cancel")}
                      compact={true}
                      onPress={() => props.store.cancelProviderOAuth()}
                    />
                  </View>
                </View>
              }
            >
              <View class="gap-2.5 rounded-xl border border-border bg-muted p-3.5">
                <Text class="text-foreground text-xs font-semibold">
                  {t("browserAuthorization")}
                </Text>
                <If when={Boolean(props.store.oauth().url)}>
                  <View class="flex-row items-center gap-2">
                    <View class="flex-1 min-w-0">
                      <ActionButton
                        label={t("openSigninPage")}
                        testID={tid("oauth-open-signin")}
                        compact={true}
                        kind="primary"
                        onPress={() => void openSigninPage(props.store.oauth().url)}
                      />
                    </View>
                    <IconButton
                      icon="copy"
                      kind="outline"
                      label={t("copyLink")}
                      testID={tid("oauth-copy-login-url")}
                      onPress={copyOAuthLoginUrl}
                    />
                  </View>
                </If>
                <If
                  when={manualCallbackVisible()}
                  else={
                    <View class="flex-row items-center justify-between gap-2 pt-0.5">
                      <ActionButton
                        label={t("cancelAuthorization")}
                        testID={tid("oauth-cancel")}
                        kind="danger"
                        compact={true}
                        onPress={() => props.store.cancelProviderOAuth()}
                      />
                      <ActionButton
                        label={t("modelOauthManualToggle")}
                        testID={tid("oauth-manual-toggle")}
                        kind="quiet"
                        compact={true}
                        onPress={() => showManualCallback.set(true)}
                      />
                    </View>
                  }
                >
                  <View class="gap-2">
                    <TextField
                      compact={true}
                      label={t("ifTheBrowserDidNotRedirectPaste")}
                      testID={tid("oauth-callback-input")}
                      value={oauthCallbackUrl()}
                      onChange={(v) => oauthCallbackUrl.set(v)}
                      placeholder={props.store.oauth().callbackPlaceholder}
                    />
                    <If when={Boolean(browserError()) || (!oauthCallbackUrl() && Boolean(props.store.oauth().error))}>
                      <Text role="alert" class="text-destructive text-xs">
                        {browserError() || props.store.oauth().error}
                      </Text>
                    </If>
                    <View class="flex-row flex-wrap justify-between gap-2">
                      <ActionButton
                        label={t("cancelAuthorization")}
                        testID={tid("oauth-cancel")}
                        kind="danger"
                        compact={true}
                        onPress={() => props.store.cancelProviderOAuth()}
                      />
                      <ActionButton
                        label={t("submitCallbackUrl")}
                        kind="primary"
                        compact={true}
                        disabled={!oauthCallbackUrl().trim()}
                        onPress={() => {
                          void props.store.submitProviderOAuthCallback(
                            oauthCallbackUrl().trim(),
                          );
                          oauthCallbackUrl.set("");
                        }}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </If>
          }
        >
          <View class="gap-3 rounded-xl border border-border bg-muted p-3.5">
            <Text class="text-muted-foreground text-xs">
              {t("copyTheDeviceCodeBelowThenAuthorize")}
            </Text>
            <View class="items-center py-1 rounded-lg bg-card border border-border">
              <Text class="text-xl font-mono font-bold tracking-widest text-foreground">
                {props.store.oauth().userCode || "----"}
              </Text>
            </View>
            <View class="flex-row flex-wrap justify-between gap-2">
              <ActionButton
                label={t("cancelAuthorization")}
                compact={true}
                onPress={() => props.store.cancelProviderOAuth()}
              />
              <ActionButton
                label={t("copyCodeAndOpenBrowser")}
                kind="primary"
                compact={true}
                onPress={copyAndOpenDeviceOAuth}
              />
            </View>
          </View>
        </If>
      </If>
      <If when={!props.store.oauth().running && props.store.oauth().providerId === props.channel().providerId && Boolean(props.store.oauth().error)}>
        <Text role="alert" class="text-destructive text-xs">{props.store.oauth().error}</Text>
      </If>
    </View>
  );
}

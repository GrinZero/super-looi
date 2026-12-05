import { Clipboard, effect, openUrl, signal, Text, View } from "nsh";
import type { LlmBrandId, LlmChannelStatus } from "../generated/looi-runtime.js";
import { t } from "../i18n";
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

  effect(() => {
    props.channel().providerId;
    oauthCallbackUrl.set("");
  });

  const copyOAuthText = async (text: string, success: string) => {
    try {
      const status = await Clipboard.writeText(text);
      props.store.notify(
        uiMessage(
          status === "written"
            ? success
            : status === "requested"
              ? "clipboardWriteRequested"
              : "clipboardWriteRejected",
        ),
      );
      return status !== "failed";
    } catch (error) {
      props.store.notify(uiMessage("clipboardWriteError", { reason: nativeErrorReason(error) }));
      return false;
    }
  };

  const copyAndOpenDeviceOAuth = async () => {
    const { userCode, url } = props.store.oauth();
    if (userCode && !(await copyOAuthText(userCode, "oauthCodeCopied"))) return;
    if (!url) return;
    try {
      if (!(await openUrl(url)).opened) props.store.notify(uiMessage("oauthBrowserUnavailable"));
    } catch (error) {
      props.store.notify(uiMessage("oauthBrowserError", { reason: nativeErrorReason(error) }));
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
              <View class="gap-2.5 rounded-xl border border-border bg-muted p-3.5">
                <Text class="text-muted-foreground text-xs">
                  {t("signInOnTheOfficialWebsiteTokens")}
                </Text>
                <View class="flex-row justify-end">
                  <ActionButton
                    label={
                      props.brandId() === "kimi"
                        ? t("signInWithKimiCode")
                        : t("signInWithChatgpt")
                    }
                    testID={tid("oauth-start-btn")}
                    kind="primary"
                    compact={true}
                    disabled={!props.store.ready()}
                    onPress={() =>
                      void props.store.startProviderOAuth(props.channel().providerId)
                    }
                  />
                </View>
              </View>
            }
          >
            <View class="gap-3 rounded-xl border border-border bg-muted p-3.5">
              <View class="flex-row items-center gap-2">
                <View class="w-2 h-2 rounded-full bg-verified shrink-0" />
                <Text class="text-verified text-xs font-semibold">
                  {t("subscriptionAccountConnected")}
                </Text>
              </View>
              <Text class="text-muted-foreground text-xs">
                {t("oauthCredentialsAreActiveYouCanReauthorize")}
              </Text>
              <View class="flex-row flex-wrap gap-2">
                <ActionButton
                  label={t("reauthorize")}
                  compact={true}
                  onPress={() =>
                    props.store.startProviderOAuth(props.channel().providerId)
                  }
                />
                <ActionButton
                  label={t("disconnect")}
                  kind="danger"
                  compact={true}
                  onPress={() =>
                    props.store.removeProviderCredential(props.channel().providerId)
                  }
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
                        compact={true}
                        kind="primary"
                        onPress={() =>
                          openUrl(props.store.oauth().url).catch(() => {})
                        }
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
                <TextField
                  compact={true}
                  label={t("ifTheBrowserDidNotRedirectPaste")}
                  testID={tid("oauth-callback-input")}
                  value={oauthCallbackUrl()}
                  onChange={(v) => oauthCallbackUrl.set(v)}
                  placeholder="http://127.0.0.1:1455/auth/callback?code=..."
                />
                <If when={!oauthCallbackUrl() && Boolean(props.store.oauth().error)}>
                  <Text role="alert" class="text-destructive text-xs">
                    {props.store.oauth().error}
                  </Text>
                </If>
                <View class="flex-row flex-wrap justify-between gap-2">
                  <ActionButton
                    label={t("cancelAuthorization")}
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
                      props.store.submitProviderOAuthCallback(
                        oauthCallbackUrl().trim(),
                      );
                      oauthCallbackUrl.set("");
                    }}
                  />
                </View>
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
    </View>
  );
}

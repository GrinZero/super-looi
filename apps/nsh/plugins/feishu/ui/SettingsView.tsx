import { effect, Scroll, signal, Text, View, windowSize } from "nsh";
import { t, formatDate } from "../../../i18n";
import { ActionButton, SelectField, SwitchRow, TextField } from "../../../ui/Controls";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  FeishuDomain,
  FeishuPluginCommand,
  FeishuPluginState,
} from "../contracts";

export function FeishuSettingsView(props: {
  ctx: PluginViewContext<FeishuPluginState, FeishuPluginCommand>;
}) {
  const domain = signal<FeishuDomain>("feishu");
  const appId = signal("");
  const appSecret = signal("");
  const alertEnabled = signal(true);
  const alertPrompt = signal("");
  const testReceiveId = signal("");
  const testText = signal("");

  const wide = () => windowSize().width >= 600;
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  let syncedCredsKey = "";
  let syncedVoiceAlertKey = "";
  let prefilledReceiveId = false;
  effect(() => {
    const st = state();
    if (!st) return;

    const nextCredsKey = JSON.stringify([
      props.ctx.pluginId,
      st.domain,
      st.appId,
      st.hasAppSecret,
    ]);
    if (syncedCredsKey !== nextCredsKey) {
      syncedCredsKey = nextCredsKey;
      domain.set(st.domain === "lark" ? "lark" : "feishu");
      appId.set(st.appId ?? "");
    }

    const nextVoiceKey = JSON.stringify([
      props.ctx.pluginId,
      st.voiceAlert?.enabled,
      st.voiceAlert?.prompt,
    ]);
    if (syncedVoiceAlertKey !== nextVoiceKey) {
      syncedVoiceAlertKey = nextVoiceKey;
      alertEnabled.set(st.voiceAlert?.enabled ?? true);
      alertPrompt.set(st.voiceAlert?.prompt ?? "");
    }

    if (!prefilledReceiveId && st.recentMessages?.length) {
      for (let i = st.recentMessages.length - 1; i >= 0; i--) {
        const candidate = st.recentMessages[i]?.chatId;
        if (candidate && candidate !== "reply") {
          prefilledReceiveId = true;
          testReceiveId.set(candidate);
          break;
        }
      }
    }
  });

  const connState = () => state()?.connectionState ?? "unconfigured";
  const hasSecret = () => Boolean(state()?.hasAppSecret);
  const configured = () => Boolean(state()?.appId) && hasSecret();

  const statusDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    switch (connState()) {
      case "connected":
        return "w-2 h-2 rounded-full bg-verified";
      case "connecting":
      case "reconnecting":
        return "w-2 h-2 rounded-full bg-warning";
      case "error":
        return "w-2 h-2 rounded-full bg-destructive";
      case "unconfigured":
      case "stopped":
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };

  const statusLabel = () => {
    if (!enabled()) return t("pluginDisabled");
    switch (connState()) {
      case "connected":
        return t("feishuStateConnected");
      case "connecting":
        return t("feishuStateConnecting");
      case "reconnecting":
        return t("feishuStateReconnecting");
      case "error":
        return t("feishuStateError");
      case "stopped":
        return t("feishuStateStopped");
      case "unconfigured":
      default:
        return t("feishuStateUnconfigured");
    }
  };

  const diagnosticError = () => {
    const failure = props.ctx.lastError();
    if (failure) {
      return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
    }
    return props.ctx.uiError();
  };

  const recentFeed = () => {
    const list = state()?.recentMessages ?? [];
    return [...list].slice(-10).reverse();
  };

  return (
    <View
      class={
        wide()
          ? "flex-1 min-h-0 flex-row gap-3.5"
          : "flex-1 min-h-0 gap-3"
      }
    >
      {/* Left Column: Connection & Credentials */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <View class="gap-2.5">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuConnectionSection")}
            </Text>

            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                <View class="w-10 h-10 rounded-xl bg-muted border border-border items-center justify-center shrink-0">
                  <PluginVectorIcon name="message" tone="foreground" size={18} />
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text
                    class="text-foreground text-sm font-semibold"
                    style={{ numberOfLines: 1 }}
                  >
                    {state()?.botName || props.ctx.manifest().name[props.ctx.locale()]}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <View class={statusDotClass()} />
                    <Text
                      testID="feishu-connection-state"
                      class="text-muted-foreground text-xs font-medium"
                      style={{ numberOfLines: 1 }}
                    >
                      {statusLabel()}
                    </Text>
                    <If when={(state()?.pendingBotTasks ?? 0) > 0}>
                      <Text class="text-warning text-xs font-medium">
                        · {t("feishuPendingTasks")} {state()?.pendingBotTasks}
                      </Text>
                    </If>
                  </View>
                </View>
              </View>
            </View>

            <If when={Boolean(diagnosticError())}>
              <View class="rounded-xl bg-muted border border-destructive px-3 py-2">
                <Text testID="feishu-error" class="text-destructive text-xs font-mono">
                  {diagnosticError()}
                </Text>
              </View>
            </If>

            <SelectField<FeishuDomain>
              testID="feishu-domain-select"
              compact
              label={t("feishuDomainLabel")}
              value={domain()}
              disabled={busy() || !enabled()}
              items={[
                { value: "feishu", title: t("feishuDomainCn") },
                { value: "lark", title: t("feishuDomainLark") },
              ]}
              onChange={(value) => domain.set(value)}
            />

            <TextField
              testID="feishu-app-id"
              compact
              label={t("feishuAppIdLabel")}
              value={appId()}
              onChange={appId.set}
              placeholder={t("feishuAppIdPlaceholder")}
            />

            <TextField
              testID="feishu-app-secret"
              compact
              masked
              label={t("feishuAppSecretLabel")}
              value={appSecret()}
              onChange={appSecret.set}
              placeholder={
                hasSecret()
                  ? t("feishuAppSecretSavedPlaceholder")
                  : t("feishuAppSecretPlaceholder")
              }
            />

            <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
              <ActionButton
                testID="feishu-save-connect"
                compact
                kind="primary"
                label={t("feishuSaveAndConnect")}
                disabled={busy() || !enabled() || !appId().trim() || (!appSecret().trim() && !hasSecret())}
                onPress={() => {
                  const nextSecret = appSecret().trim();
                  void props.ctx
                    .sendCommand({
                      type: "save_credentials",
                      domain: domain(),
                      appId: appId().trim(),
                      ...(nextSecret ? { appSecret: nextSecret } : {}),
                    })
                    .then((res) => {
                      if (res && !props.ctx.uiError()) {
                        appSecret.set("");
                      }
                    });
                }}
              />

              <ActionButton
                testID="feishu-test-connection"
                compact
                label={t("feishuTestConnection")}
                disabled={busy() || !enabled() || !configured()}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "test_connection" });
                }}
              />

              <ActionButton
                testID="feishu-reconnect"
                compact
                label={t("feishuReconnect")}
                disabled={busy() || !enabled() || !configured()}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "reconnect" });
                }}
              />

              <If when={configured() || hasSecret()}>
                <ActionButton
                  testID="feishu-clear-credentials"
                  compact
                  kind="danger"
                  label={t("feishuClearCredentials")}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "clear_credentials" }).then((res) => {
                      if (res && !props.ctx.uiError()) {
                        appId.set("");
                        appSecret.set("");
                        props.ctx.notify(t("feishuCredentialsCleared"));
                      }
                    });
                  }}
                />
              </If>
            </View>

            <If when={Boolean(state()?.lastTestResult)}>
              <View class="rounded-xl bg-muted border border-border px-3 py-2">
                <Text
                  testID="feishu-last-test-result"
                  class={
                    state()?.lastTestResult?.ok
                      ? "text-verified text-xs font-medium"
                      : "text-destructive text-xs font-mono"
                  }
                >
                  {state()?.lastTestResult?.message}
                </Text>
              </View>
            </If>
          </View>

          <View class="h-px bg-border" />

          <View class="gap-1.5 rounded-xl bg-muted border border-border p-3">
            <Text class="text-foreground text-xs font-bold">
              {t("feishuSetupGuideTitle")}
            </Text>
            <Text class="text-muted-foreground text-xs">{t("feishuSetupStep1")}</Text>
            <Text class="text-muted-foreground text-xs">{t("feishuSetupStep2")}</Text>
            <Text class="text-muted-foreground text-xs">{t("feishuSetupStep3")}</Text>
          </View>
        </Scroll>
      </View>

      {/* Right Column: Smart Voice Alerts + Recent Messages + Quick Send */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          {/* Smart Voice Alerts */}
          <View class="gap-2.5">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuVoiceAlertSection")}
            </Text>

            <SwitchRow
              testID="feishu-voice-alert-switch"
              label={t("feishuVoiceAlertToggle")}
              checked={alertEnabled()}
              disabled={busy() || !enabled()}
              onChange={(checked) => {
                alertEnabled.set(checked);
                void props.ctx
                  .sendCommand({
                    type: "save_voice_alert",
                    enabled: checked,
                    prompt: alertPrompt(),
                  })
                  .then((res) => {
                    if (!res || props.ctx.uiError()) {
                      alertEnabled.set(!checked);
                    }
                  });
              }}
            />

            <Text class="text-muted-foreground text-xs">
              {t("feishuVoiceAlertQuietHoursHint")}
            </Text>

            <TextField
              testID="feishu-voice-alert-prompt"
              compact
              multiline
              label={t("feishuVoiceAlertPromptLabel")}
              value={alertPrompt()}
              onChange={alertPrompt.set}
              placeholder={t("feishuVoiceAlertPromptPlaceholder")}
            />

            <View class="flex-row flex-wrap items-center justify-between gap-2">
              <ActionButton
                testID="feishu-reset-prompt"
                compact
                label={t("feishuResetPrompt")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "reset_voice_alert_prompt" });
                }}
              />
              <ActionButton
                testID="feishu-save-prompt"
                compact
                kind="primary"
                label={t("feishuSavePrompt")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  void props.ctx
                    .sendCommand({
                      type: "save_voice_alert",
                      enabled: alertEnabled(),
                      prompt: alertPrompt(),
                    })
                    .then((res) => {
                      if (res && !props.ctx.uiError()) {
                        props.ctx.notify(t("feishuPromptSaved"));
                      }
                    });
                }}
              />
            </View>

            <If when={Boolean(state()?.lastVoiceAlertDecision)}>
              <View class="rounded-xl bg-muted border border-border p-2.5 gap-1">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-foreground text-xs font-semibold">
                    {t("feishuLastDecisionTitle")}
                  </Text>
                  <Text
                    class={
                      state()?.lastVoiceAlertDecision?.shouldNotify
                        ? "text-verified text-xs font-semibold"
                        : "text-muted-foreground text-xs"
                    }
                  >
                    {state()?.lastVoiceAlertDecision?.shouldNotify
                      ? t("feishuDecisionNotify")
                      : t("feishuDecisionSilent")}
                  </Text>
                </View>
                <If when={Boolean(state()?.lastVoiceAlertDecision?.spokenText)}>
                  <Text class="text-foreground text-xs">
                    “{state()?.lastVoiceAlertDecision?.spokenText}”
                  </Text>
                </If>
                <Text class="text-muted-foreground text-xs">
                  {state()?.lastVoiceAlertDecision?.reason}
                </Text>
              </View>
            </If>
          </View>

          <View class="h-px bg-border" />

          {/* Recent Messages */}
          <View class="gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuRecentMessagesSection")}
            </Text>

            <If
              when={recentFeed().length > 0}
              else={
                <Text class="text-muted-foreground text-xs">
                  {t("feishuNoRecentMessages")}
                </Text>
              }
            >
              <View class="gap-1.5">
                <Each of={recentFeed()} key={(item) => `${item.direction}_${item.messageId}`}>
                  {(item) => (
                    <View class="rounded-xl bg-muted border border-border px-2.5 py-2 gap-1">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-foreground text-xs font-semibold">
                          {item().direction === "inbound"
                            ? t("feishuDirectionInbound")
                            : t("feishuDirectionOutbound")}{" "}
                          · {item().chatType} · {item().chatId}
                        </Text>
                        <Text class="text-muted-foreground text-xs font-mono">
                          {formatDate(item().createdAt, { hour: "2-digit", minute: "2-digit" })}
                        </Text>
                      </View>
                      <Text
                        class="text-muted-foreground text-xs"
                        style={{ numberOfLines: 2 }}
                      >
                        {item().text}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>

          <View class="h-px bg-border" />

          {/* Quick Test Send */}
          <View class="gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuTestSendSection")}
            </Text>

            <TextField
              testID="feishu-test-receive-id"
              compact
              label={t("feishuReceiveIdLabel")}
              value={testReceiveId()}
              onChange={(value) => {
                prefilledReceiveId = true;
                testReceiveId.set(value);
              }}
              placeholder={t("feishuReceiveIdPlaceholder")}
            />

            <TextField
              testID="feishu-test-message-text"
              compact
              label={t("feishuTestMessageLabel")}
              value={testText()}
              onChange={testText.set}
              placeholder={t("feishuTestMessagePlaceholder")}
            />

            <View class="flex-row justify-end">
              <ActionButton
                testID="feishu-send-test-btn"
                compact
                kind="primary"
                label={t("feishuSendMessageButton")}
                disabled={
                  busy() ||
                  !enabled() ||
                  !configured() ||
                  !testReceiveId().trim() ||
                  !testText().trim()
                }
                onPress={() => {
                  const target = testReceiveId().trim();
                  const body = testText().trim();
                  void props.ctx
                    .sendCommand({
                      type: "send_test_message",
                      receiveId: target,
                      receiveIdType: "chat_id",
                      text: body,
                    })
                    .then((res) => {
                      if (res && !props.ctx.uiError()) {
                        testText.set("");
                        props.ctx.notify(t("feishuSendSuccess"));
                      }
                    });
                }}
              />
            </View>
          </View>
        </Scroll>
      </View>
    </View>
  );
}

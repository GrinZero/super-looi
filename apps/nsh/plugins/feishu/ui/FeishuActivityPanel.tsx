import { Scroll, Text, View } from "nsh";
import { formatDate, t } from "../../../i18n";
import { ActionButton, DeckDisclosure, SwitchRow, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  FeishuPluginCommand,
  FeishuPluginState,
  FeishuRecentMessage,
} from "../contracts";

function formatRecentChatLabel(item: FeishuRecentMessage): string {
  if (item.chatType === "p2p") return t("feishuChatTypeP2p");
  if (item.chatType === "group") return item.chatName?.trim() || t("feishuChatTypeGroup");
  return item.chatId;
}

/** Right-column Feishu activity panel: voice alert switch, collapsible prompt rules, recent feed, and quick test send. */
export function FeishuActivityPanel(props: {
  ctx: PluginViewContext<FeishuPluginState, FeishuPluginCommand>;
  alertEnabled: () => boolean;
  setAlertEnabled: (next: boolean) => void;
  alertPrompt: () => string;
  setAlertPrompt: (next: string) => void;
  testText: () => string;
  setTestText: (next: string) => void;
  configured: () => boolean;
  receiveMessages: () => boolean;
}) {
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  const recentFeed = () => {
    const list = state()?.recentMessages ?? [];
    return [...list].slice(-10).reverse();
  };

  return (
    <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
      <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
        {/* Smart Voice Alerts */}
        <View class="gap-2">
          <SwitchRow
            variant="flat"
            showDivider={false}
            testID="feishu-voice-alert-switch"
            label={t("feishuVoiceAlertToggle")}
            checked={props.alertEnabled()}
            disabled={busy() || !enabled()}
            onChange={(checked) => {
              props.setAlertEnabled(checked);
              void props.ctx
                .sendCommand({
                  type: "save_voice_alert",
                  enabled: checked,
                  prompt: props.alertPrompt(),
                })
                .then((res) => {
                  if (!res || props.ctx.uiError()) {
                    props.setAlertEnabled(!checked);
                  }
                });
            }}
          />

          <If when={!props.receiveMessages()}>
            <Text testID="feishu-voice-alert-inbound-hint" class="text-muted-foreground text-xs">
              {t("feishuVoiceAlertRequiresInboundHint")}
            </Text>
          </If>

          <DeckDisclosure title={t("feishuVoiceAlertPromptLabel")}>
            <TextField
              testID="feishu-voice-alert-prompt"
              compact
              multiline
              value={props.alertPrompt()}
              onChange={props.setAlertPrompt}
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
                label={t("feishuSavePrompt")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  void props.ctx
                    .sendCommand({
                      type: "save_voice_alert",
                      enabled: props.alertEnabled(),
                      prompt: props.alertPrompt(),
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
          </DeckDisclosure>
        </View>

        <View class="h-px bg-border" />

        {/* Recent Messages */}
        <View class="gap-2">
          <Text class="text-muted-foreground text-xs font-semibold" role="header">
            {t("feishuRecentMessagesSection")}
          </Text>

          <If
            when={recentFeed().length > 0}
            else={
              <Text class="text-muted-foreground text-xs">
                {props.configured() && !props.receiveMessages()
                  ? t("feishuNoRecentMessagesIdle")
                  : t("feishuNoRecentMessages")}
              </Text>
            }
          >
            <View class="gap-1.5">
              <Each of={recentFeed()} key={(item) => `${item.direction}_${item.messageId}`}>
                {(item) => (
                  <View class="rounded-xl bg-background px-2.5 py-2 gap-1">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-foreground text-xs font-semibold">
                        {item().direction === "inbound"
                          ? t("feishuDirectionInbound")
                          : t("feishuDirectionOutbound")}{" "}
                        · {formatRecentChatLabel(item())}
                      </Text>
                      <Text class="text-muted-foreground text-xs font-mono">
                        {formatDate(item().createdAt, { hour: "2-digit", minute: "2-digit" })}
                      </Text>
                    </View>
                    <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 2 }}>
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
          <Text class="text-muted-foreground text-xs font-semibold" role="header">
            {t("feishuTestSendSection")}
          </Text>

          <Text testID="feishu-test-send-hint" class="text-muted-foreground text-xs">
            {!props.configured()
              ? t("feishuTestSendUnconfiguredHint")
              : state()?.testTargetSource === "bound_user"
                ? t("feishuTestSendSelfHint")
                : state()?.testTargetSource === "recent_p2p"
                  ? t("feishuTestSendRecentHint")
                  : t("feishuTestSendNeedDmHint")}
          </Text>

          <View class="flex-row items-end gap-2">
            <View class="flex-1 min-w-0">
              <TextField
                testID="feishu-test-message-text"
                compact
                value={props.testText()}
                onChange={props.setTestText}
                placeholder={t("feishuTestMessagePlaceholder")}
              />
            </View>
            <ActionButton
              testID="feishu-send-test-btn"
              compact
              kind="primary"
              label={t(
                state()?.testTargetSource === "recent_p2p"
                  ? "feishuSendTestToRecentButton"
                  : "feishuSendTestToSelfButton",
              )}
              disabled={
                busy() ||
                !enabled() ||
                !props.configured() ||
                !state()?.testTargetSource
              }
              onPress={() => {
                const body = props.testText().trim() || t("feishuTestMessagePlaceholder");
                void props.ctx
                  .sendCommand<FeishuPluginState>({
                    type: "send_test_message",
                    text: body,
                  })
                  .then((res) => {
                    if (res?.lastTestResult?.ok && !props.ctx.uiError()) {
                      props.setTestText("");
                      props.ctx.notify(t("feishuSendSuccess"));
                    }
                  });
              }}
            />
          </View>
        </View>
      </Scroll>
    </View>
  );
}

import { safeAreaInsets, Scroll, signal, Text, View } from "nsh";
import { t, translateMessage } from "../i18n";
import type { createAppStore } from "../store";
import { CascadedVoiceSettings } from "./CascadedVoiceSettings";
import { ActionButton, ExternalLink, SwitchRow } from "./Controls";
import { LocalTtsSection } from "./LocalTtsSection";
import { ModelOptionGroup } from "./ModelPrimitives";
import { RealtimeVoiceSettings } from "./RealtimeVoiceSettings";
import { VoiceStagePane } from "./VoiceStagePane";
import { voiceProviderLabel, VOICE_PROVIDERS } from "./doubao-voices";

/** Landscape voice conversation stage and provider/cascaded settings inspector. */
export function VoiceSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
  onOpenTranscript?: () => void;
}) {
  const insets = safeAreaInsets();
  const rightPadding = () => props.rightInset?.() ?? 0;
  const providerResetSeq = signal(0);
  const choosingProvider = signal(false);
  const state = () => props.store.voiceState();
  const isCascaded = () => props.store.voiceProviderId() === "cascaded";
  const activeDocsProvider = () =>
    VOICE_PROVIDERS.find(
      (provider) => provider.id === props.store.voiceProviderId() && Boolean(provider.docsUrl),
    );

  const selectVoiceProvider = (providerId: string) => {
    choosingProvider.set(false);
    if (props.store.voiceProviderId() === providerId) return;
    providerResetSeq.update((n) => n + 1);
    void Promise.resolve(props.store.selectVoiceProvider(providerId)).catch((cause) => {
      props.store.notifyError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  return (
    <View class="flex-1 flex-row min-h-0 bg-card">
      <View style={{ flex: 4.2, minWidth: 0, minHeight: 0 }} class="bg-background">
        <VoiceStagePane
          store={props.store}
          compact={false}
          onOpenTranscript={props.onOpenTranscript}
        />
      </View>
      <View
        style={{ flex: 5.8, minWidth: 0, minHeight: 0 }}
        class="border-l border-border bg-card"
      >
        <Scroll
          testID="voice-configuration"
          class="flex-1 min-h-0"
          contentClass="px-4 py-2.5"
          contentStyle={{
            paddingRight: rightPadding() + 16,
            paddingBottom: 14,
          }}
        >
          <View class="gap-2 bg-card">
            {/* Section 1: Voice Services */}
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text role="header" class="text-foreground text-sm font-bold">
                  {t("voiceServiceSection")}
                </Text>
                <If when={Boolean(activeDocsProvider())}>
                  <ExternalLink
                    testID="voice-provider-docs"
                    label={t("officialDocumentation")}
                    accessibilityLabel={`${props.store.voiceProviderLabel()} ${t("officialDocumentation")}`}
                    href={activeDocsProvider()?.docsUrl ?? ""}
                    onError={(message) => props.store.notifyError(message)}
                  />
                </If>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text
                  class="flex-1 text-foreground text-sm font-semibold"
                  testID="voice-current-provider"
                >
                  {translateMessage(voiceProviderLabel(props.store.voiceProviderId()))}
                </Text>
                <ActionButton
                  testID="voice-switch-provider"
                  compact={true}
                  label={choosingProvider() ? t("cancel") : t("voiceSwitchModel")}
                  onPress={() => choosingProvider.update((open) => !open)}
                />
              </View>

              <If when={choosingProvider()}>
                <ModelOptionGroup
                  value={props.store.voiceProviderId()}
                  items={VOICE_PROVIDERS.map((provider) => ({
                    value: provider.id,
                    testID: `voice-provider-${provider.id}`,
                    label: translateMessage(provider.label),
                    showDot: true,
                    ready: props.store.isVoiceProviderConfigured(provider.id),
                  }))}
                  onChange={selectVoiceProvider}
                />
              </If>

              <If
                when={isCascaded()}
                else={
                  <RealtimeVoiceSettings
                    store={props.store}
                    resetKey={() => `${props.store.voiceProviderId()}:${providerResetSeq()}`}
                  />
                }
              >
                <CascadedVoiceSettings store={props.store} />
              </If>
            </View>

            {/* Section 2: Wake-up */}
            <View class="border-t border-border pt-2.5 gap-2">
              <Text role="header" class="text-foreground text-sm font-bold">
                {t("voiceWakeSection")}
              </Text>
              <SwitchRow
                variant="flat"
                showDivider={false}
                testID="wake-toggle"
                label={t("voiceAutoWake")}
                checked={state().wakeEnabled}
                onChange={(checked) => props.store.setWakeEnabled(checked)}
              />
              <If when={state().wakeEnabled}>
                <View class="gap-2 pt-1">
                  <View class="gap-1.5">
                    <Text class="text-muted-foreground text-xs font-medium">
                      {t("voiceWakeAckLabel")}
                    </Text>
                    <ModelOptionGroup
                      value={state().wakeAckMode ?? "voice"}
                      items={[
                        {
                          value: "voice",
                          testID: "wake-ack-mode-voice",
                          label: t("voiceWakeAckVoice"),
                        },
                        {
                          value: "chime",
                          testID: "wake-ack-mode-chime",
                          label: t("voiceWakeAckChime"),
                        },
                        {
                          value: "off",
                          testID: "wake-ack-mode-off",
                          label: t("voiceWakeAckOff"),
                        },
                      ]}
                      onChange={(value) => {
                        if (value === "voice" || value === "chime" || value === "off") {
                          props.store.setWakeAckMode(value);
                        }
                      }}
                    />
                  </View>
                  <View class="gap-1">
                    <SwitchRow
                      variant="flat"
                      showDivider={false}
                      testID="wake-auto-turn-toggle"
                      label={t("voiceWakeAutoTurn")}
                      checked={state().wakeAutoTurnEnabled !== false}
                      onChange={(checked) => props.store.setWakeAutoTurnEnabled(checked)}
                    />
                    <Text
                      testID="wake-auto-turn-prereq-hint"
                      class="text-muted-foreground text-xs"
                    >
                      {t("wakeAutoTurnPrereqHint")}
                    </Text>
                  </View>
                </View>
              </If>
            </View>
            <LocalTtsSection store={props.store} />
          </View>
        </Scroll>
      </View>
    </View>
  );
}

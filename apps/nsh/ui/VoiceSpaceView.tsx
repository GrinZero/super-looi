import { safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { Switch } from "nsh/base";
import { t, translateMessage } from "../i18n";
import type { createAppStore } from "../store";
import { CascadedVoiceSettings } from "./CascadedVoiceSettings";
import { ActionButton, ExternalLink } from "./Controls";
import { ModelOptionGroup } from "./ModelPrimitives";
import { RealtimeVoiceSettings } from "./RealtimeVoiceSettings";
import { VoiceStagePane } from "./VoiceStagePane";
import { voiceProviderLabel, VOICE_PROVIDERS } from "./doubao-voices";

/** Voice conversation stage and provider/cascaded settings inspector. */
export function VoiceSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
}) {
  const insets = safeAreaInsets();
  const rightPadding = () => props.rightInset?.() ?? 0;
  const providerResetSeq = signal(0);
  const choosingProvider = signal(false);
  const state = () => props.store.voiceState();
  const isCascaded = () => props.store.voiceProviderId() === "cascaded";

  const selectVoiceProvider = (providerId: string) => {
    choosingProvider.set(false);
    if (props.store.voiceProviderId() === providerId) return;
    providerResetSeq.update((n) => n + 1);
    props.store.selectVoiceProvider(providerId);
  };

  const renderConfiguration = (compact = false) => (
    <View
      testID="voice-configuration"
      class={
        compact
          ? "rounded-2xl border border-border bg-card p-3.5 gap-2.5"
          : "gap-2.5 bg-card"
      }
    >
      {/* Section 1: Voice Services */}
      <View class="gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text role="header" class="text-foreground text-sm font-bold">
            {t("voiceServiceSection")}
          </Text>
          <Each
            of={VOICE_PROVIDERS.filter(
              (provider) => provider.id === props.store.voiceProviderId() && Boolean(provider.docsUrl),
            )}
            key={(provider) => provider.id}
          >
            {(provider) => (
              <ExternalLink
                testID="voice-provider-docs"
                label={t("officialDocumentation")}
                accessibilityLabel={`${props.store.voiceProviderLabel()} ${t("officialDocumentation")}`}
                href={provider().docsUrl}
                onError={(message) => props.store.notify(message)}
              />
            )}
          </Each>
        </View>

        <View class="flex-row items-center justify-between gap-2">
          <Text class="flex-1 text-foreground text-sm font-semibold" testID="voice-current-provider">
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

      {/* Section 3: Wake-up */}
      <View class="border-t border-border pt-2 gap-1.5">
        <Text role="header" class="text-foreground text-sm font-bold">
          {t("voiceWakeSection")}
        </Text>
        <View class="min-h-9 rounded-xl border border-border bg-muted px-3 py-1 flex-row items-center justify-between gap-3">
          <Text
            class="text-foreground text-xs font-semibold flex-1"
            style={{ numberOfLines: 1 }}
          >
            {t("voiceAutoWake")}
          </Text>
          <Switch
            testID="wake-toggle"
            accessibilityLabel={t("voiceAutoWake")}
            checked={state().wakeEnabled}
            hitSlop={10}
            onChange={(ev) => props.store.setWakeEnabled(ev.checked)}
            class="flex-row items-center justify-center disabled:opacity-40"
            trackClass="w-11 h-6 rounded-full bg-border border border-border p-0.5 justify-center checked:bg-verified checked:border-verified"
            thumbClass="w-5 h-5 rounded-full bg-card checked:translate-x-5"
          />
        </View>
        <View class="gap-1.5 pt-0.5">
          <Text class="text-foreground text-xs font-semibold">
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
          <Text class="text-muted-foreground text-xs">
            {t("voiceWakeAckHint")}
          </Text>
        </View>
        <View class="min-h-9 rounded-xl border border-border bg-muted px-3 py-1 flex-row items-center justify-between gap-3">
          <Text
            class="text-foreground text-xs font-semibold flex-1"
            style={{ numberOfLines: 1 }}
          >
            {t("voiceWakeAutoTurn")}
          </Text>
          <Switch
            testID="wake-auto-turn-toggle"
            accessibilityLabel={t("voiceWakeAutoTurn")}
            checked={state().wakeAutoTurnEnabled !== false}
            hitSlop={10}
            onChange={(ev) => props.store.setWakeAutoTurnEnabled(ev.checked)}
            class="flex-row items-center justify-center disabled:opacity-40"
            trackClass="w-11 h-6 rounded-full bg-border border border-border p-0.5 justify-center checked:bg-verified checked:border-verified"
            thumbClass="w-5 h-5 rounded-full bg-card checked:translate-x-5"
          />
        </View>
        <Text class="text-muted-foreground text-xs">
          {t("voiceWakeAutoTurnHint")}
        </Text>
      </View>
    </View>
  );

  return (
    <If
      when={windowSize().width >= 600}
      else={
        <View class="flex-1 min-h-0 min-w-0 bg-background">
          <Scroll class="flex-1 min-h-0" contentClass="p-3 gap-3 pb-6">
            <VoiceStagePane store={props.store} compact={true} />
            {renderConfiguration(true)}
          </Scroll>
        </View>
      }
    >
      <View class="flex-1 flex-row min-h-0 bg-card">
        <View style={{ flex: 4.2, minWidth: 0, minHeight: 0 }} class="bg-background">
          <VoiceStagePane store={props.store} compact={false} />
        </View>
        <View
          style={{ flex: 5.8, minWidth: 0, minHeight: 0 }}
          class="border-l border-border bg-card"
        >
          <Scroll
            class="flex-1 min-h-0"
            contentClass="px-5 py-3.5"
            contentStyle={{
              paddingRight: rightPadding() + 20,
              paddingBottom: Math.max(14, insets().bottom),
            }}
          >
            {renderConfiguration(false)}
          </Scroll>
        </View>
      </View>
    </If>
  );
}

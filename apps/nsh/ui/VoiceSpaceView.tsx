import { t, translateMessage } from "../i18n";
import { Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Switch } from "nsh/base";
import type { createAppStore } from "../store";
import { CascadedVoiceSettings } from "./CascadedVoiceSettings";
import { ExternalLink } from "./Controls";
import { RealtimeVoiceSettings } from "./RealtimeVoiceSettings";
import { VoiceStagePane } from "./VoiceStagePane";
import { VOICE_PROVIDERS, type VoiceProviderId } from "./doubao-voices";

/** Top context bar for the Voice space: clean page title without duplicate provider pills. */
export function VoiceServiceBar(_props: {
  store: ReturnType<typeof createAppStore>;
}) {
  return (
    <View class="flex-1 min-w-0 h-11 flex-row items-center">
      <Text class="text-foreground text-base font-bold">{t("liveVoice")}</Text>
    </View>
  );
}

/** Voice conversation stage and provider/cascaded settings inspector. */
export function VoiceSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const providerResetSeq = signal(0);
  const state = () => props.store.voiceState();
  const isCascaded = () => props.store.voiceProviderId() === "cascaded";

  const selectVoiceProvider = (providerId: VoiceProviderId) => {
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

        {/* Extensible Wrapping Provider Selector */}
        <View
          testID="voice-current-provider"
          class="rounded-xl border border-border bg-muted p-1 flex-row flex-wrap items-center gap-1"
        >
          {VOICE_PROVIDERS.map((provider) => {
            const isSelected = () => props.store.voiceProviderId() === provider.id;
            return (
              <Button
                testID={`voice-provider-${provider.id}`}
                selected={isSelected()}
                hitSlop={4}
                onPress={() => selectVoiceProvider(provider.id)}
                class={
                  isSelected()
                    ? "grow shrink-0 min-h-9 px-3 rounded-lg border border-border bg-card flex-row items-center justify-center gap-1.5"
                    : "grow shrink-0 min-h-9 px-3 rounded-lg border border-transparent flex-row items-center justify-center gap-1.5 active:bg-card"
                }
              >
                <View
                  class={
                    props.store.isVoiceProviderConfigured(provider.id)
                      ? "w-1.5 h-1.5 rounded-full bg-verified shrink-0"
                      : "w-1.5 h-1.5 rounded-full bg-border shrink-0"
                  }
                />
                <Text
                  class={
                    isSelected()
                      ? "text-foreground text-xs font-bold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                  style={{ numberOfLines: 1 }}
                >
                  {translateMessage(provider.label)}
                </Text>
              </Button>
            );
          })}
        </View>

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
      </View>
    </View>
  );

  return (
    <If
      when={windowSize().width >= 600}
      else={
        <Scroll class="flex-1" contentClass="gap-2 pb-4">
          <VoiceStagePane store={props.store} compact={true} />
          {renderConfiguration(true)}
        </Scroll>
      }
    >
      <View class="flex-1 flex-row min-h-0 bg-card">
        <View style={{ flex: 4.2, minWidth: 0, minHeight: 0 }}>
          <VoiceStagePane store={props.store} compact={false} />
        </View>
        <View
          style={{ flex: 5.8, minWidth: 0, minHeight: 0 }}
          class="border-l border-border bg-card"
        >
          <Scroll class="flex-1" contentClass="px-5 py-2.5 pb-3">
            {renderConfiguration(false)}
          </Scroll>
        </View>
      </View>
    </If>
  );
}

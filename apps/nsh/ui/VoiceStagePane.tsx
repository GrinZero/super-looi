import { t } from "../i18n";
import { reduceMotion, safeAreaInsets, Scroll, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import type { createAppStore } from "../store";
import { AmbientAura, type AmbientAuraTone } from "./primitives/AmbientAura";
import { VoiceInlineIcon } from "./VoiceInlineIcon";
import { shouldShowVoiceStageSubtitles } from "./voice-transcript-model";

export { VoiceInlineIcon };

const STAGE_WAVE_RATIOS = [
  0.14, 0.14, 0.24, 0.52, 0.34, 0.82, 0.56, 1, 0.56, 0.82, 0.34, 0.52, 0.24,
  0.14, 0.14,
];

/** Left-hand landscape voice stage: status capsule, cascaded activity badges, waveform, live subtitles, and call actions. */
export function VoiceStagePane(props: {
  store: ReturnType<typeof createAppStore>;
  compact?: boolean;
  onOpenTranscript?: () => void;
}) {
  const insets = safeAreaInsets();
  const state = () => props.store.voiceState();
  const conversationMessages = () => props.store.voiceConversationMessages?.() ?? [];
  const isCascaded = () => props.store.voiceProviderId() === "cascaded";
  const cascadedCfg = () => props.store.cascadedConfig?.();
  const cascadedModels = () => props.store.cascadedModels?.();
  const cascadedStage = () =>
    props.store.cascadedStage?.() ?? { activity: "idle" as const, ducking: false, interrupted: false };

  const isPreviewing = () => state().purpose === "preview";
  const active = () => ["connecting", "listening", "speaking"].includes(state().phase);
  const connected = () => ["listening", "speaking"].includes(state().phase);
  const inConversation = () => active() && !isPreviewing();
  const showLiveSubtitles = () => shouldShowVoiceStageSubtitles(state());
  const hasTranscriptHistory = () =>
    conversationMessages().length > 0 || showLiveSubtitles();
  const audioActive = () =>
    state().phase === "speaking" || (state().phase === "listening" && !state().muted);

  const localModel = () => cascadedCfg()?.localAsrModel ?? "sensevoice";
  const localModelState = () => cascadedModels()?.[localModel()]?.state;
  const cascadedCanStart = () => {
    if (!isCascaded()) return props.store.voiceConfigured();
    if (!props.store.voiceConfigured()) return false;
    const cfg = cascadedCfg();
    if (!cfg) return true;
    if (cfg.asrMode === "cloud") return cfg.hasCloudAsrApiKey;
    return localModelState() === "ready";
  };

  const voiceNeedsReconnect = () =>
    connected() &&
    !isPreviewing() &&
    state().activeVoiceId !== undefined &&
    state().activeVoiceId !== props.store.voiceId();

  const stageBadgeText = () => {
    const provider = props.store.voiceProviderLabel();
    const current = state();
    if (current.phase !== "permission" && (current.error || current.phase === "error")) {
      return `${provider} · ${t("voiceBadgeFailed")}`;
    }
    if (isPreviewing()) return `${provider} · ${t("voiceBadgePreviewing")}`;
    if (connected()) return `${provider} · ${t("voiceBadgeInCall")}`;
    if (current.phase === "connecting") return `${provider} · ${t("voiceBadgeConnecting")}`;
    if (current.phase === "permission") return `${provider} · ${t("voiceAwaitingMicrophone")}`;
    if (current.phase === "standby") return `${provider} · ${t("voiceBadgeStandby")}`;
    if (cascadedCanStart()) return `${provider} · ${t("voiceBadgeReady")}`;
    return `${provider} · ${t("voiceBadgeUnconfigured")}`;
  };

  const stageDotClass = () => {
    const current = state();
    if (current.phase !== "permission" && (current.error || current.phase === "error")) {
      return "w-2 h-2 rounded-full bg-destructive";
    }
    if (current.phase === "connecting" || current.phase === "permission") {
      return "w-2 h-2 rounded-full bg-warning";
    }
    if (connected() || current.phase === "standby") {
      return "w-2 h-2 rounded-full bg-verified";
    }
    return "w-2 h-2 rounded-full bg-border";
  };

  const statusLabel = () => {
    const current = state();
    if (current.error && current.phase !== "permission") return t("voiceSessionInterrupted");
    if (isPreviewing()) {
      return current.phase === "connecting" ? t("voicePreparingPreviewStatus") : t("voicePreviewingStatus");
    }
    if (isCascaded() && current.phase === "listening" && !current.muted && cascadedStage().activity === "thinking") {
      return t("voiceThinkingStatus");
    }
    switch (current.phase) {
      case "permission":
        return t("voiceAwaitingMicrophone");
      case "connecting":
        return t("voiceConnectingStatus");
      case "speaking":
        return t("voiceSpeakingStatus");
      case "listening":
        return current.muted ? t("voiceMicMuted") : t("voiceListeningStatus");
      case "error":
        return t("voiceSessionInterrupted");
      case "standby":
        return t("voiceWakeStandby");
      default:
        return cascadedCanStart() ? t("voiceReadyToTalk") : t("voiceNeedsCredentials");
    }
  };

  const statusDetail = () => {
    const current = state();
    if (current.phase === "permission") return t("voicePermissionHint");
    if (current.error || current.phase === "error") return "";
    if (current.phase === "connecting") return t("voiceConnectingHint");
    if (connected()) {
      return t(current.muted ? "voiceUnmuteHint" : "voiceConversationLive");
    }
    if (isCascaded() && !cascadedCanStart()) {
      const cfg = cascadedCfg();
      if (cfg?.asrMode === "cloud" && !cfg.hasCloudAsrApiKey) return t("cascadedAsrCloudMissingHint");
      return t("cascadedAsrNeedModelOrCloudPrompt");
    }
    if (!props.store.voiceConfigured()) return t("voiceSaveKeyToStart");
    return t(current.phase === "standby" ? "voiceStartOrWake" : "voiceTapToStart");
  };

  const showCascadedIndicators = () =>
    isCascaded() &&
    !isPreviewing() &&
    (connected() || cascadedStage().interrupted || Boolean(cascadedStage().gateDegradedReason));

  const showStreamingTag = () =>
    isCascaded() &&
    Boolean(cascadedCfg()?.streamingSubtitleEnabled) &&
    state().phase === "listening" &&
    !state().muted;

  const stageVisible = () =>
    typeof props.store.activeSpace !== "function" || props.store.activeSpace() === "voice";

  const voiceAuraTone = (): AmbientAuraTone => {
    const current = state();
    if (current.phase === "error" || current.phase === "permission" || current.phase === "connecting") {
      return "attention";
    }
    if (connected() || isPreviewing()) return "live";
    return "idle";
  };

  return (
    <View
      testID="voice-session"
      class={
        props.compact
          ? "rounded-2xl border border-border bg-card px-4 py-3 items-center justify-between gap-2 relative overflow-hidden"
          : "flex-1 px-4 py-4 items-center justify-between gap-3 bg-background relative overflow-hidden"
      }
      style={
        props.compact
          ? undefined
          : { paddingBottom: Math.max(16, insets().bottom) }
      }
    >
      <If when={!props.compact}>
        <AmbientAura
          variant="voice_orb"
          tone={voiceAuraTone()}
          active={stageVisible() && (connected() || isPreviewing() || state().phase === "connecting")}
          level={stageVisible() && audioActive() ? Math.max(0.22, props.store.voiceAudioLevel()) : 0}
        />
      </If>
      {/* Top Status Capsule + Cascaded Stage Indicators */}
      <View class="items-center gap-1.5">
        <View
          testID="voice-stage-badge"
          class={
            props.compact
              ? "px-3.5 py-1.5 rounded-full bg-muted flex-row items-center gap-2"
              : "px-3.5 py-1.5 rounded-full bg-card border border-border flex-row items-center gap-2"
          }
        >
          <View class={stageDotClass()} />
          <Text class="text-foreground text-xs font-semibold">{stageBadgeText()}</Text>
        </View>

        <If when={showCascadedIndicators()}>
          <View testID="cascaded-stage-indicators" class="flex-row flex-wrap items-center justify-center gap-1.5">
            <If when={connected() && !state().muted}>
              <View
                testID="cascaded-activity-pill"
                class={
                  cascadedStage().activity === "thinking"
                    ? "px-2.5 py-0.5 rounded-full border border-warning/40 bg-warning/15 flex-row items-center gap-1"
                    : "px-2.5 py-0.5 rounded-full border border-verified/30 bg-verified/15 flex-row items-center gap-1"
                }
              >
                <View class={cascadedStage().activity === "thinking" ? "w-1.5 h-1.5 rounded-full bg-warning" : "w-1.5 h-1.5 rounded-full bg-verified"} />
                <Text class={cascadedStage().activity === "thinking" ? "text-warning text-xs font-medium" : "text-verified text-xs font-medium"}>
                  {cascadedStage().activity === "thinking"
                    ? t("voiceStageActivityThinking")
                    : state().phase === "speaking"
                      ? t("voiceStageActivitySpeaking")
                      : t("voiceStageActivityListening")}
                </Text>
              </View>
            </If>
            <If when={cascadedStage().ducking}>
              <View testID="cascaded-ducking-pill" class="px-2.5 py-0.5 rounded-full border border-warning/40 bg-warning/15">
                <Text class="text-warning text-xs font-medium">{t("voiceStageDuckingBadge")}</Text>
              </View>
            </If>
            <If when={cascadedStage().interrupted}>
              <View testID="cascaded-interrupted-pill" class="px-2.5 py-0.5 rounded-full border border-border bg-muted">
                <Text class="text-foreground text-xs font-medium">{t("voiceStageInterruptedBadge")}</Text>
              </View>
            </If>
            <If when={Boolean(cascadedStage().gateDegradedReason)}>
              <Popover
                offset={6}
                popupClass="max-w-64 rounded-xl border border-border bg-popover p-2.5 shadow-md transition duration-150 motion-reduce:transition-none"
                popupStartingClass="opacity-0 scale-95 -translate-y-1"
                popupEndingClass="opacity-0 scale-95"
                trigger={
                  <View
                    testID="cascaded-gate-degraded-pill"
                    hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                    class="px-2.5 py-0.5 rounded-full border border-warning/40 bg-warning/15 active:opacity-75"
                  >
                    <Text class="text-warning text-xs font-medium">{t("voiceGateDegradedLabel")}</Text>
                  </View>
                }
              >
                <Text class="text-muted-foreground text-xs leading-4">
                  {t("voiceGateDegradedHint")}
                </Text>
              </Popover>
            </If>
          </View>
        </If>
      </View>

      {/* Center Waveform, Heading & Live Dialogue Subtitles */}
      <View class={props.compact ? "w-full items-center justify-center gap-1.5" : "w-full items-center justify-center gap-3 my-auto py-1"}>
        <View
          class={props.compact ? "h-8 flex-row items-center justify-center gap-1.5" : "h-12 flex-row items-center justify-center gap-1.5"}
          accessibilityElementsHidden={true}
        >
          <Each of={STAGE_WAVE_RATIOS} key="index">
            {(ratio) => (
              <View
                class={audioActive() ? "w-1 rounded-full bg-verified" : connected() ? "w-1 rounded-full bg-primary" : "w-1 rounded-full bg-border"}
                style={{
                  height:
                    audioActive() && !reduceMotion()
                      ? Math.round(6 + ratio() * (24 + props.store.voiceAudioLevel() * 22))
                      : Math.round(5 + ratio() * 30),
                }}
              />
            )}
          </Each>
        </View>

        <Text testID="voice-session-status" class="text-foreground text-2xl font-bold text-center">
          {statusLabel()}
        </Text>

        <If
          when={showLiveSubtitles()}
          else={
            <If
              when={isPreviewing()}
              else={
                <Text class="text-muted-foreground text-xs text-center px-4">{statusDetail()}</Text>
              }
            >
              <Text class="text-muted-foreground text-sm text-center px-4" style={{ numberOfLines: 2 }}>
                {`“${state().transcript || t("voicePreviewSampleText")}”`}
              </Text>
            </If>
          }
        >
          <View class="w-full min-w-0 px-3 py-0.5 gap-1 items-start" selectable={true} style={{ maxWidth: 400 }}>
            <If when={Boolean(state().userTranscript)}>
              <View class="w-full min-w-0 flex-row items-start gap-1">
                <Text class="text-muted-foreground text-sm shrink-0">{t("voiceTurnYou")}</Text>
                <Text testID="voice-user-subtitle" class="flex-1 min-w-0 text-foreground text-sm" style={{ numberOfLines: 2, flexShrink: 1 }}>
                  {state().userTranscript}
                </Text>
                <If when={showStreamingTag()}>
                  <View class="px-1.5 py-0.5 rounded bg-muted border border-border shrink-0">
                    <Text class="text-muted-foreground text-xs">{t("voiceStreamingTag")}</Text>
                  </View>
                </If>
              </View>
            </If>
            <If when={Boolean(state().transcript)}>
              <View class="w-full min-w-0 flex-row items-start gap-1">
                <Text class="text-muted-foreground text-sm shrink-0">{t("voiceTurnLooi")}</Text>
                <Text testID="voice-reply-subtitle" class="flex-1 min-w-0 text-foreground text-sm" style={{ numberOfLines: 2, flexShrink: 1 }}>
                  {state().transcript}
                </Text>
              </View>
            </If>
          </View>
        </If>

        <If when={hasTranscriptHistory() && Boolean(props.onOpenTranscript)}>
          <Button
            testID="voice-open-transcript-btn"
            hitSlop={8}
            onPress={() => props.onOpenTranscript?.()}
            class="px-3.5 py-1.5 rounded-full border border-border bg-card flex-row items-center justify-center gap-1.5 active:bg-muted focus:border-ring"
          >
            <Text class="text-foreground text-xs font-medium">
              {conversationMessages().length > 0
                ? t("voiceOpenTranscriptCount", { count: conversationMessages().length })
                : t("voiceOpenTranscript")}
            </Text>
          </Button>
        </If>

        <If when={voiceNeedsReconnect()}>
          <View class="px-3 py-1.5 rounded-full border border-border bg-muted flex-row items-center gap-2">
            <Text class="text-muted-foreground text-xs">{t("voiceSavedReconnectHint")}</Text>
            <Button
              testID="apply-voice-reconnect-btn"
              hitSlop={10}
              onPress={() => void props.store.restartVoiceSession()}
              class="px-2.5 py-1 rounded-full bg-primary items-center justify-center active:opacity-75"
            >
              <Text class="text-primary-foreground text-xs font-semibold">{t("voiceApplyAndReconnect")}</Text>
            </Button>
          </View>
        </If>

        <If when={state().error && state().phase !== "permission"}>
          <Scroll class="w-full min-w-0" contentClass="px-3 py-1" style={{ maxHeight: props.compact ? 110 : 140 }}>
            <View class="w-full min-w-0" selectable={true}>
              <Text testID="voice-session-error" role="alert" class="w-full text-destructive text-xs text-center leading-4">
                {state().error}
              </Text>
            </View>
          </Scroll>
        </If>
      </View>

      {/* Bottom Action Bar */}
      <View class="w-full flex-row flex-wrap items-center justify-center gap-2.5">
        <If when={connected() && !isPreviewing()}>
          <Button
            testID="voice-space-mute"
            onPress={() => props.store.muteVoice(!state().muted)}
            class="min-h-12 px-5 rounded-full border border-foreground bg-card flex-row items-center justify-center gap-2 active:bg-muted focus:border-ring"
          >
            <VoiceInlineIcon kind={state().muted ? "mic_off" : "mic"} tone="foreground" size={16} />
            <Text class="text-foreground text-sm font-semibold">
              {state().muted ? t("unmute247") : t("mute")}
            </Text>
          </Button>
          <If when={state().phase === "speaking"}>
            <Button
              testID="voice-space-interrupt"
              onPress={() => props.store.interruptVoice()}
              class="min-h-12 px-4 rounded-full border border-border bg-muted flex-row items-center justify-center active:opacity-75 focus:border-ring"
            >
              <Text class="text-foreground text-sm font-medium">{t("interrupt")}</Text>
            </Button>
          </If>
        </If>

        <If when={state().error && !active() && state().phase !== "permission" && state().wakeEnabled && !state().wakeNeedsConfiguration && props.store.voiceConfigured()}>
          <Button
            testID="voice-retry-wake"
            onPress={() => void props.store.retryVoiceWake()}
            class="min-h-12 px-5 rounded-full border border-foreground bg-card items-center justify-center active:bg-muted"
          >
            <Text class="text-foreground text-sm font-medium">{t("voiceRetryWake")}</Text>
          </Button>
        </If>

        <If when={state().phase === "permission"}>
          <Button
            testID="voice-open-mic-settings"
            onPress={() => void props.store.openSystemSettingsFor("microphone")}
            class="min-h-12 px-5 rounded-full border border-foreground bg-card items-center justify-center active:bg-muted"
          >
            <Text class="text-foreground text-sm font-medium">{t("voiceMicPermissionAction")}</Text>
          </Button>
        </If>

        <If
          when={
            !cascadedCanStart() &&
            !active() &&
            isCascaded() &&
            cascadedCfg()?.asrMode === "local" &&
            localModelState() !== "ready"
          }
          else={
            <If
              when={!props.store.voiceConfigured() && !active() && Boolean(props.compact)}
              else={
                <Button
                  testID="voice-space-toggle"
                  disabled={!props.store.ready() || (!cascadedCanStart() && !active())}
                  onPress={() => {
                    if (active()) props.store.stopVoice();
                    else void props.store.startVoice();
                  }}
                  class="min-h-12 px-7 rounded-full bg-primary flex-row items-center justify-center gap-2.5 active:opacity-80 focus:border-ring disabled:opacity-35"
                >
                  <VoiceInlineIcon kind={active() ? "stop" : "mic"} tone="primaryFg" size={16} />
                  <Text class="text-primary-foreground text-sm font-semibold">
                    {active()
                      ? isPreviewing()
                        ? t("voiceStopPreview")
                        : t("voiceEndConversation")
                      : t("voiceStartConversation")}
                  </Text>
                </Button>
              }
            >
              <Button
                testID="voice-stage-configure"
                onPress={() => props.store.openSpace("voice")}
                class="min-h-12 px-7 rounded-full bg-primary flex-row items-center justify-center gap-2 active:opacity-80"
              >
                <Text class="text-primary-foreground text-sm font-semibold">
                  {t("voiceStageConfigureAction")}
                </Text>
              </Button>
            </If>
          }
        >
          <Button
            testID="voice-stage-download-asr"
            disabled={
              !props.store.ready() ||
              localModelState() === "downloading" ||
              localModelState() === "verifying"
            }
            onPress={() => void props.store.downloadCascadedModel(localModel())}
            class="min-h-12 px-6 rounded-full bg-primary flex-row items-center justify-center gap-2 active:opacity-80 disabled:opacity-35"
          >
            <Text class="text-primary-foreground text-sm font-semibold">
              {localModelState() === "downloading"
                ? t("cascadedModelStateDownloading")
                : t("voiceStageDownloadModelAction")}
            </Text>
          </Button>
        </If>
      </View>
    </View>
  );
}

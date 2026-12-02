import { t } from "../i18n";
import { Canvas, reduceMotion, safeAreaInsets, Scroll, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import type { createAppStore } from "../store";

export function VoiceInlineIcon(props: {
  kind: "mic" | "mic_off" | "stop" | "play" | "check";
  tone?: "foreground" | "primaryFg" | "muted";
  size?: number;
}) {
  const box = () => props.size ?? 16;
  const resolveColor = () => {
    if (props.tone === "primaryFg") return token("primary-foreground");
    if (props.tone === "muted") return token("muted-foreground");
    return token("foreground");
  };

  return (
    <Canvas
      style={{ width: box(), height: box() }}
      draw={(cx, size) => {
        cx.clearRect(0, 0, size.width, size.height);
        cx.save();
        cx.scale(size.width / 24, size.height / 24);
        const color = resolveColor();
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        if (props.kind === "mic" || props.kind === "mic_off") {
          cx.beginPath();
          cx.moveTo(9, 6);
          cx.arc(12, 6, 3, Math.PI, 0, false);
          cx.lineTo(15, 11);
          cx.arc(12, 11, 3, 0, Math.PI, false);
          cx.closePath();
          cx.stroke();
          cx.beginPath();
          cx.arc(12, 11, 6.5, 0, Math.PI, false);
          cx.stroke();
          cx.beginPath();
          cx.moveTo(12, 17.5);
          cx.lineTo(12, 21);
          cx.moveTo(8.5, 21);
          cx.lineTo(15.5, 21);
          cx.stroke();
          if (props.kind === "mic_off") {
            cx.beginPath();
            cx.moveTo(4, 4);
            cx.lineTo(20, 20);
            cx.stroke();
          }
        } else if (props.kind === "stop") {
          cx.beginPath();
          cx.moveTo(8, 6.5);
          cx.lineTo(16, 6.5);
          cx.quadraticCurveTo(17.5, 6.5, 17.5, 8);
          cx.lineTo(17.5, 16);
          cx.quadraticCurveTo(17.5, 17.5, 16, 17.5);
          cx.lineTo(8, 17.5);
          cx.quadraticCurveTo(6.5, 17.5, 6.5, 16);
          cx.lineTo(6.5, 8);
          cx.quadraticCurveTo(6.5, 6.5, 8, 6.5);
          cx.closePath();
          cx.stroke();
        } else if (props.kind === "play") {
          cx.beginPath();
          cx.moveTo(8, 6);
          cx.lineTo(18, 12);
          cx.lineTo(8, 18);
          cx.closePath();
          cx.fill();
        } else if (props.kind === "check") {
          cx.lineWidth = 2.6;
          cx.beginPath();
          cx.moveTo(6, 12.5);
          cx.lineTo(10.2, 16.5);
          cx.lineTo(18, 8);
          cx.stroke();
        }
        cx.restore();
      }}
    />
  );
}

const STAGE_WAVE_RATIOS = [
  0.14, 0.14, 0.24, 0.52, 0.34, 0.82, 0.56, 1, 0.56, 0.82, 0.34, 0.52, 0.24,
  0.14, 0.14,
];

/** Left-hand landscape voice stage: status capsule, cascaded activity badges, waveform, live subtitles, and call actions. */
export function VoiceStagePane(props: {
  store: ReturnType<typeof createAppStore>;
  compact?: boolean;
}) {
  const insets = safeAreaInsets();
  const state = () => props.store.voiceState();
  const isCascaded = () => props.store.voiceProviderId() === "cascaded";
  const cascadedCfg = () => props.store.cascadedConfig?.();
  const cascadedModels = () => props.store.cascadedModels?.();
  const cascadedStage = () =>
    props.store.cascadedStage?.() ?? { activity: "idle" as const, ducking: false, interrupted: false };

  const isPreviewing = () => state().purpose === "preview";
  const active = () => ["connecting", "listening", "speaking"].includes(state().phase);
  const connected = () => ["listening", "speaking"].includes(state().phase);
  const inConversation = () => active() && !isPreviewing();
  const audioActive = () =>
    state().phase === "speaking" || (state().phase === "listening" && !state().muted);

  const cascadedCanStart = () => {
    if (!isCascaded()) return props.store.voiceConfigured();
    if (!props.store.voiceConfigured()) return false;
    const cfg = cascadedCfg();
    if (!cfg) return true;
    if (cfg.asrMode === "cloud") return cfg.hasCloudAsrApiKey;
    const models = cascadedModels();
    if (!models || models.sensevoice.state !== "ready") return false;
    return true;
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

  return (
    <View
      testID="voice-session"
      class={
        props.compact
          ? "rounded-2xl border border-border bg-card px-4 py-3 items-center justify-between gap-2"
          : "flex-1 px-4 py-4 items-center justify-between gap-3 bg-background"
      }
      style={
        props.compact
          ? undefined
          : { paddingBottom: Math.max(16, insets().bottom) }
      }
    >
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
              <View testID="cascaded-gate-degraded-pill" class="px-2.5 py-0.5 rounded-full border border-warning/40 bg-warning/15">
                <Text class="text-warning text-xs font-medium">{t("voiceStageGateDegradedBadge")}</Text>
              </View>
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
                class={audioActive() ? "w-1 rounded-full bg-foreground" : connected() ? "w-1 rounded-full bg-muted-foreground" : "w-1 rounded-full bg-border"}
                style={{
                  height:
                    audioActive() && !reduceMotion()
                      ? Math.round(4 + ratio() * (22 + props.store.voiceAudioLevel() * 22))
                      : Math.round(4 + ratio() * 34),
                }}
              />
            )}
          </Each>
        </View>

        <Text testID="voice-session-status" class="text-foreground text-2xl font-bold text-center">
          {statusLabel()}
        </Text>

        <If
          when={!isPreviewing() && Boolean(state().userTranscript || state().transcript)}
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

        <If when={state().phase === "error" && state().wakeEnabled && !state().wakeNeedsConfiguration && props.store.voiceConfigured()}>
          <Button
            testID="voice-retry-wake"
            onPress={() => void props.store.retryVoiceWake()}
            class="min-h-12 px-5 rounded-full border border-foreground bg-card items-center justify-center active:bg-muted"
          >
            <Text class="text-foreground text-sm font-medium">{t("voiceRetryWake")}</Text>
          </Button>
        </If>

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
      </View>
    </View>
  );
}

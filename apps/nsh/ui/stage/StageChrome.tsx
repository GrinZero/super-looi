import { t } from "../../i18n";
import { Clipboard, effect, reduceMotion, Scroll, signal, Text, View, windowSize, type ScrollRef } from "nsh";
import { Button } from "nsh/base";
import { ActionButton } from "../primitives/Button";
import { UiIcon } from "../primitives/Icon";
import { Panel } from "../primitives/Overlay";

const WAVE_RATIOS = [0.34, 0.56, 0.84, 1, 0.78, 0.52, 0.34];

/** Lightweight iconographic LIVE voice trigger: communicates call state through waveform geometry and semantic tokens without text clutter. */
export function LiveVoiceButton(props: {
  phase:
    | "idle"
    | "standby"
    | "permission"
    | "connecting"
    | "listening"
    | "speaking"
    | "error";
  muted: boolean;
  configured?: boolean;
  audioLevel: number;
  accessibilityLabel: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const active = () =>
    props.phase === "connecting" ||
    props.phase === "listening" ||
    props.phase === "speaking";
  const hasAttention = () => props.phase === "error" || props.phase === "permission";

  const surfaceClass = () => {
    const base =
      "w-11 h-11 rounded-full border flex-row items-center justify-center relative transition duration-150 motion-reduce:transition-none active:scale-[0.95] motion-reduce:active:scale-100 active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg disabled:opacity-40";
    if (props.phase === "connecting") {
      return `${base} border-warning bg-stage-pill-bg hover:bg-stage-hover-bg`;
    }
    if (props.phase === "error") {
      return `${base} border-stage-rose-border bg-stage-rose-bg hover:bg-stage-hover-bg`;
    }
    if (props.phase === "permission") {
      return `${base} border-stage-amber-border bg-stage-amber-bg hover:bg-stage-hover-bg`;
    }
    if ((props.phase === "listening" && !props.muted) || props.phase === "speaking") {
      return `${base} border-verified bg-live-active-bg`;
    }
    if (props.phase === "standby") {
      return `${base} border-eye-edge bg-stage-pill-bg hover:bg-stage-hover-bg`;
    }
    return `${base} border-stage-pill-border bg-stage-pill-bg hover:bg-stage-hover-bg`;
  };

  const idleBarClass = () =>
    props.phase === "error"
      ? "rounded-full bg-face-rose-core"
      : props.phase === "permission"
        ? "rounded-full bg-face-amber-core"
        : props.configured === false
          ? "rounded-full bg-stage-muted"
          : "rounded-full bg-eye-core";

  const barHeight = (base: number, boost: number) => {
    if (props.phase === "listening" && props.muted) return 4;
    const energy =
      !reduceMotion() && (props.phase === "listening" || props.phase === "speaking")
        ? Math.max(0, Math.min(1, props.audioLevel))
        : 0;
    return Math.min(18, Math.round(base + energy * boost));
  };

  const listeningBarClass = () =>
    props.muted ? "rounded-full bg-stage-muted" : "rounded-full bg-verified";

  return (
    <Button
      testID="voice-toggle"
      selected={active()}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={() => props.onPress()}
      class={surfaceClass()}
      style={{ minWidth: 44, minHeight: 44 }}
    >
      <If
        when={props.phase === "connecting"}
        else={
          <If
            when={props.phase === "speaking"}
            else={
              <If
                when={props.phase === "listening"}
                else={
                  <View class="flex-row items-center justify-center gap-1" style={{ height: 20 }}>
                    <View class={idleBarClass()} style={{ width: 2.5, height: 6 }} />
                    <View class={idleBarClass()} style={{ width: 2.5, height: 12 }} />
                    <View class={idleBarClass()} style={{ width: 2.5, height: 6 }} />
                  </View>
                }
              >
                <View class="flex-row items-center justify-center gap-1" style={{ height: 20 }}>
                  <View class={listeningBarClass()} style={{ width: 2.5, height: barHeight(8, 5) }} />
                  <View class={listeningBarClass()} style={{ width: 2.5, height: barHeight(16, 2) }} />
                  <View class={listeningBarClass()} style={{ width: 2.5, height: barHeight(12, 6) }} />
                  <View class={listeningBarClass()} style={{ width: 2.5, height: barHeight(8, 5) }} />
                </View>
              </If>
            }
          >
            <View class="flex-row items-center justify-center gap-1" style={{ height: 20 }}>
              <View class="rounded-full bg-verified" style={{ width: 2.5, height: barHeight(8, 7) }} />
              <View class="bg-verified" style={{ width: 8, height: 8, borderRadius: 2.5 }} />
              <View class="rounded-full bg-verified" style={{ width: 2.5, height: barHeight(8, 7) }} />
            </View>
          </If>
        }
      >
        <View class="flex-row items-center justify-center gap-1" style={{ height: 20 }}>
          <View class="w-1.5 h-1.5 rounded-full bg-warning" />
          <View class="w-1.5 h-1.5 rounded-full bg-warning" />
          <View class="w-1.5 h-1.5 rounded-full bg-warning" />
        </View>
      </If>
      <If when={hasAttention()}>
        <View
          class={
            props.phase === "error"
              ? "absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-destructive"
              : "absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-warning"
          }
        />
      </If>
    </Button>
  );
}

/** 7-bar symmetric acoustic wave ornament matching LooiWaveOrnament. */
export function WaveOrnament(props: { compact?: boolean }) {
  const scale = () => (props.compact ? 0.72 : 1);
  return (
    <View
      accessibilityElementsHidden={true}
      class="flex-row items-center gap-1"
      style={{ opacity: 0.6, height: 24 }}
    >
      {WAVE_RATIOS.map((ratio) => (
        <View
          class="rounded-full bg-eye-core"
          style={{
            width: 2.5,
            height: Math.max(4, Math.round(24 * ratio * scale())),
          }}
        />
      ))}
    </View>
  );
}

/** Bottom wake guide bar for the pure-face home screen. */
export function WakeGuideBar(props: {
  onPress: () => void;
  active: boolean;
  configured?: boolean;
}) {
  const narrow = () => windowSize().width < 440;
  const unconfigured = () => props.configured === false;
  return (
    <Button
      testID="wake-guide"
      accessibilityLabel={
        unconfigured()
          ? t("stageWakeConfigureHint")
          : props.active
            ? t("sayHeyLooiToWakeMeOr")
            : t("tapToStartALiveVoiceConversation")
      }
      onPress={() => props.onPress()}
      class="flex-row items-center justify-center gap-3 px-4 py-1.5 rounded-full border border-stage-pill-border bg-stage-pill-bg hover:bg-stage-hover-bg transition duration-150 motion-reduce:transition-none active:scale-[0.97] motion-reduce:active:scale-100 active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
      style={{ minHeight: 44 }}
    >
      <If when={!narrow()}>
        <WaveOrnament compact />
      </If>
      <Text
        class={
          narrow()
            ? "text-stage-pill-fg text-xs font-medium text-center"
            : "text-stage-pill-fg text-sm font-medium text-center"
        }
        style={{ letterSpacing: 0.4 }}
      >
        {unconfigured()
          ? t("stageWakeConfigureHint")
          : props.active
            ? t("wakeGuideActive")
            : t("tapToStartLive")}
      </Text>
      <If when={!narrow()}>
        <WaveOrnament compact />
      </If>
    </Button>
  );
}

/** Bounded reply preview with native vertical scrolling, compact keyboard quote mode, and error recovery CTA. */
export function ResponsePreview(props: {
  text: string;
  tone?: "reply" | "error";
  compactQuote?: boolean;
  onOpen: () => void;
  onRetry?: () => void;
}) {
  const textHeight = signal(0);
  const maxTextHeight = 72;
  const isError = () => props.tone === "error";
  const overflows = () => !props.compactQuote && textHeight() > maxTextHeight;
  let scroll: ScrollRef | undefined;
  let previousText = "";
  effect(() => {
    const text = props.text;
    if (!text.startsWith(previousText)) scroll?.scrollTo({ y: 0, animated: false });
    previousText = text;
  });

  return (
    <If
      when={Boolean(props.compactQuote)}
      else={
        <View
          testID="subtitle-capsule"
          class={`w-full border px-5 py-3 flex-row items-center gap-3 ${
            isError()
              ? "border-stage-rose-border bg-stage-panel"
              : "border-stage-pill-border bg-glass-bg"
          } ${overflows() ? "rounded-3xl" : "rounded-full"}`}
          style={{ maxWidth: 720, minHeight: 54 }}
        >
          <View class="flex-row items-center gap-0.5" accessibilityElementsHidden={true}>
            <View class={`w-1 h-2.5 rounded-full ${isError() ? "bg-destructive" : "bg-eye-core"}`} />
            <View class={`w-1 h-4 rounded-full ${isError() ? "bg-destructive" : "bg-eye-core"}`} />
            <View class={`w-1 h-2.5 rounded-full ${isError() ? "bg-destructive" : "bg-eye-core"}`} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Scroll
              testID="subtitle-scroll"
              ref={(node) => {
                scroll = node;
              }}
              style={{ maxHeight: maxTextHeight }}
              bounces={false}
            >
              <Button
                testID="subtitle-text-action"
                accessibilityLabel={t("viewFullReply")}
                class="active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                onPress={() => props.onOpen()}
              >
                <Text
                  testID="subtitle-text"
                  class={isError() ? "text-face-rose-core text-sm font-medium" : "text-stage-fg text-base font-medium"}
                  onLayout={(event) => textHeight.set(event.bounds.size.height)}
                >
                  {props.text}
                </Text>
              </Button>
            </Scroll>
            <If when={overflows()}>
              <Button
                testID="subtitle-open-full"
                accessibilityLabel={t("viewFullReply")}
                accessibilityHint={t("tapToViewFullReply")}
                hitSlop={{ top: 6, bottom: 12, left: 6, right: 6 }}
                class="self-end flex-row items-center gap-1 pt-0.5 active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
                onPress={() => props.onOpen()}
              >
                <Text class="text-stage-muted text-xs font-medium">{t("viewFullReply")}</Text>
                <UiIcon name="chevronRight" size={12} tone="stageMuted" strokeWidth={2} />
              </Button>
            </If>
          </View>
          <If when={isError() && Boolean(props.onRetry)}>
            <Button
              testID="subtitle-retry-btn"
              accessibilityLabel={t("stageReplyRetry")}
              hitSlop={6}
              onPress={() => props.onRetry?.()}
              class="min-h-9 shrink-0 rounded-full bg-eye-core px-3.5 items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-ring"
            >
              <Text class="text-stage-bg text-xs font-bold">{t("stageReplyRetry")}</Text>
            </Button>
          </If>
        </View>
      }
    >
      <Button
        testID="subtitle-capsule-quote"
        accessibilityLabel={t("viewFullReply")}
        hitSlop={6}
        onPress={() => props.onOpen()}
        class={`w-full rounded-full border px-4 py-1.5 flex-row items-center gap-2 active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring ${
          isError()
            ? "border-stage-rose-border bg-stage-rose-bg"
            : "border-stage-pill-border bg-glass-bg"
        }`}
        style={{ maxWidth: 720, minHeight: 36 }}
      >
        <View
          class={isError() ? "w-1.5 h-1.5 rounded-full bg-destructive shrink-0" : "w-1.5 h-1.5 rounded-full bg-eye-core shrink-0"}
        />
        <Text class="flex-1 min-w-0 text-stage-fg text-xs font-medium" style={{ numberOfLines: 1 }}>
          {props.text}
        </Text>
      </Button>
    </If>
  );
}

export function ResponsePanel(props: {
  open: boolean;
  text: string;
  onClose: () => void;
  onFollowUp?: () => void;
}) {
  const copied = signal(false);
  effect(() => {
    void props.open;
    void props.text;
    copied.set(false);
  });
  return (
    <Panel
      open={props.open}
      title={t("looisReply")}
      onClose={props.onClose}
      height={460}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <ActionButton
            compact
            kind="quiet"
            testID="response-panel-copy"
            label={copied() ? t("copied") : t("copy")}
            onPress={() => {
              void Clipboard.writeText(props.text)
                .then(() => copied.set(true))
                .catch(() => copied.set(false));
            }}
          />
          <If when={Boolean(props.onFollowUp)}>
            <ActionButton
              compact
              kind="primary"
              testID="response-panel-followup"
              label={t("stageReplyFollowUp")}
              onPress={() => {
                props.onClose();
                props.onFollowUp?.();
              }}
            />
          </If>
        </View>
      }
    >
      <View selectable={true}>
        <Text testID="full-reply-text" class="text-foreground text-base">
          {props.text}
        </Text>
      </View>
    </Panel>
  );
}

/** Persistent stage-level recovery banner when local runtime bootstrap fails. */
export function StageBootErrorBanner(props: {
  error?: string;
  onRetry?: () => void;
}) {
  return (
    <View
      testID="stage-boot-error-banner"
      class="w-full rounded-2xl border border-stage-rose-border bg-stage-panel px-4 py-2.5 flex-row items-center justify-between gap-3"
      style={{ maxWidth: 640, pointerEvents: "auto" }}
    >
      <View class="flex-1 min-w-0 gap-0.5">
        <Text class="text-face-rose-core text-xs font-semibold">
          {t("bootFailedTitle")}
        </Text>
        <If when={Boolean(props.error)}>
          <Text class="text-stage-muted text-xs" style={{ numberOfLines: 2 }}>
            {props.error}
          </Text>
        </If>
      </View>
      <If when={Boolean(props.onRetry)}>
        <Button
          testID="stage-boot-retry-btn"
          hitSlop={6}
          onPress={() => props.onRetry?.()}
          class="min-h-10 shrink-0 rounded-full bg-eye-core px-4 items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-ring"
        >
          <Text class="text-stage-bg text-xs font-bold">{t("bootRetryAction")}</Text>
        </Button>
      </If>
    </View>
  );
}

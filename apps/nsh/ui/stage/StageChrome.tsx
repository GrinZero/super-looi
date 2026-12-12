import { t } from "../../i18n";
import { effect, reduceMotion, Scroll, signal, Text, View, windowSize, type ScrollRef } from "nsh";
import { Button } from "nsh/base";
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
  audioLevel: number;
  accessibilityLabel: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const active = () =>
    props.phase === "connecting" ||
    props.phase === "listening" ||
    props.phase === "speaking";

  const surfaceClass = () => {
    const base =
      "w-11 h-11 rounded-full border flex-row items-center justify-center transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg disabled:opacity-40";
    if (props.phase === "connecting") {
      return `${base} border-warning bg-stage-pill-bg hover:bg-stage-hover-bg`;
    }
    if ((props.phase === "listening" && !props.muted) || props.phase === "speaking") {
      return `${base} border-verified bg-live-active-bg`;
    }
    return `${base} border-stage-pill-border bg-stage-pill-bg hover:bg-stage-hover-bg`;
  };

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
                    <View class="rounded-full bg-eye-core" style={{ width: 2.5, height: 6 }} />
                    <View class="rounded-full bg-eye-core" style={{ width: 2.5, height: 12 }} />
                    <View class="rounded-full bg-eye-core" style={{ width: 2.5, height: 6 }} />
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
    </Button>
  );
}

/** 7-bar symmetric acoustic wave ornament matching LooiWaveOrnament. */
export function WaveOrnament(props: { compact?: boolean }) {
  const scale = () => (props.compact ? 0.72 : 1);
  return (
    <View class="flex-row items-center gap-1" style={{ opacity: 0.6, height: 24 }}>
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
export function WakeGuideBar(props: { onPress: () => void; active: boolean }) {
  const narrow = () => windowSize().width < 440;
  return (
    <Button
      testID="wake-guide"
      accessibilityLabel={
        props.active ? t("sayHeyLooiToWakeMeOr") : t("tapToStartALiveVoiceConversation")
      }
      onPress={() => props.onPress()}
      class="flex-row items-center justify-center gap-3 px-3 py-1 rounded-full active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring focus-visible:ring-offset-2 focus-visible:ring-offset-stage-bg"
      style={{ minHeight: 52 }}
    >
      <If when={!narrow()}>
        <WaveOrnament />
      </If>
      <View
        class="relative flex-row items-center justify-center px-5 py-1.5"
        style={{ minHeight: 44 }}
      >
        <View class="absolute left-0 top-0 bottom-0 w-3 rounded-l-full border-l-2 border-stage-pill-border" />
        <Text
          class={
            narrow()
              ? "text-stage-muted text-sm text-center"
              : "text-stage-muted text-base text-center"
          }
        >
          <If
            when={props.active}
            else={
              <Text class="text-stage-muted">{t("tapToStartALiveVoiceConversation")}</Text>
            }
          >
            {t("wakeGuideActive")}
            {"  ·  "}
            <Text class="text-stage-muted text-xs">{t("tapToStartLive")}</Text>
          </If>
        </Text>
        <View class="absolute right-0 top-0 bottom-0 w-3 rounded-r-full border-r-2 border-stage-pill-border" />
      </View>
      <If when={!narrow()}>
        <WaveOrnament />
      </If>
    </Button>
  );
}

/** Bounded reply preview with native vertical scrolling. */
export function ResponsePreview(props: { text: string; onOpen: () => void }) {
  const textHeight = signal(0);
  const maxTextHeight = 72;
  const overflows = () => textHeight() > maxTextHeight;
  let scroll: ScrollRef | undefined;
  let previousText = "";
  effect(() => {
    const text = props.text;
    if (!text.startsWith(previousText)) scroll?.scrollTo({ y: 0, animated: false });
    previousText = text;
  });
  return (
    <View
      testID="subtitle-capsule"
      class={`w-full border border-stage-pill-border bg-glass-bg px-5 py-3 flex-row items-center gap-3 ${overflows() ? "rounded-3xl" : "rounded-full"}`}
      style={{ maxWidth: 720, minHeight: 54 }}
    >
      <View class="flex-row items-center gap-0.5" accessibilityElementsHidden={true}>
        <View class="w-1 h-2.5 rounded-full bg-eye-core" />
        <View class="w-1 h-4 rounded-full bg-eye-core" />
        <View class="w-1 h-2.5 rounded-full bg-eye-core" />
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
              class="text-stage-fg text-base font-medium"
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
            hitSlop={{ bottom: 12 }}
            class="items-start active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-ring"
            onPress={() => props.onOpen()}
          >
            <Text class="text-stage-muted text-xs">{t("tapToViewFullReply")}</Text>
          </Button>
        </If>
      </View>
    </View>
  );
}

export function ResponsePanel(props: { open: boolean; text: string; onClose: () => void }) {
  return (
    <Panel open={props.open} title={t("looisReply")} onClose={props.onClose} height={460}>
      <View selectable={true}>
        <Text testID="full-reply-text" class="text-foreground text-base">
          {props.text}
        </Text>
      </View>
    </Panel>
  );
}

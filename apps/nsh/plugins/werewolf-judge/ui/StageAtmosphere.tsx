import {
  Canvas,
  createMotion,
  effect,
  reduceMotion,
  Scroll,
  signal,
  Text,
  token,
  View,
  windowSize,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import type {
  WerewolfPhase,
  WerewolfPublicState,
} from "../contracts";
import { WerewolfStageIcon, type WerewolfIconTone } from "./WerewolfIcons";

export interface StageAtmosphereSpec {
  readonly panelBorderClass: string;
  readonly accentBarClass: string;
  readonly iconTone: WerewolfIconTone;
  readonly badgeBgClass: string;
  readonly badgeTextClass: string;
}

export function resolvePhaseAtmosphere(
  phase: WerewolfPhase,
  winner?: "good" | "werewolf" | null,
): StageAtmosphereSpec {
  switch (phase) {
    case "night_wolf":
      return {
        panelBorderClass: "border-stage-rose-border",
        accentBarClass: "bg-face-rose-core",
        iconTone: "rose",
        badgeBgClass: "border-stage-rose-border bg-stage-rose-bg",
        badgeTextClass: "text-face-rose-core",
      };
    case "night_guard":
    case "night_intro":
    case "dawn_settle":
      return {
        panelBorderClass: "border-stage-mist-border",
        accentBarClass: "bg-face-mist-core",
        iconTone: "mist",
        badgeBgClass: "border-stage-mist-border bg-stage-mist-bg",
        badgeTextClass: "text-face-mist-core",
      };
    case "night_witch":
      return {
        panelBorderClass: "border-stage-rose-border",
        accentBarClass: "bg-face-rose-core",
        iconTone: "rose",
        badgeBgClass: "border-stage-rose-border bg-stage-rose-bg",
        badgeTextClass: "text-face-rose-core",
      };
    case "night_seer":
      return {
        panelBorderClass: "border-stage-amber-border",
        accentBarClass: "bg-face-amber-core",
        iconTone: "amber",
        badgeBgClass: "border-stage-amber-border bg-stage-amber-bg",
        badgeTextClass: "text-face-amber-core",
      };
    case "game_over":
      if (winner === "werewolf") {
        return {
          panelBorderClass: "border-stage-rose-border",
          accentBarClass: "bg-face-rose-core",
          iconTone: "rose",
          badgeBgClass: "border-stage-rose-border bg-stage-rose-bg",
          badgeTextClass: "text-face-rose-core",
        };
      }
      return {
        panelBorderClass: "border-stage-sage-border",
        accentBarClass: "bg-face-sage-core",
        iconTone: "sage",
        badgeBgClass: "border-stage-sage-border bg-stage-sage-bg",
        badgeTextClass: "text-face-sage-core",
      };
    case "day_voting":
    case "day_pk_voting":
    case "leave_resolution":
    case "sheriff_election":
    case "dawn_announce":
    case "day_discussion":
    case "day_pk_speech":
    case "dealing":
      return {
        panelBorderClass: "border-stage-amber-border",
        accentBarClass: "bg-face-amber-core",
        iconTone: "amber",
        badgeBgClass: "border-stage-amber-border bg-stage-amber-bg",
        badgeTextClass: "text-face-amber-core",
      };
    default:
      return {
        panelBorderClass: "border-stage-pill-border",
        accentBarClass: "bg-eye-core",
        iconTone: "stageFg",
        badgeBgClass: "border-stage-pill-border bg-stage-tile",
        badgeTextClass: "text-stage-pill-fg",
      };
  }
}

/**
 * Floating live judge cue bar shown during full-face nightfall / dawn settle moments
 * so tabletop players never miss an announcement even in noisy party rooms.
 */
export function JudgeLiveCueBar(props: {
  text: string;
  speaking: boolean;
  connecting?: boolean;
  muted: boolean;
  degraded: boolean;
  locale: "zh-CN" | "en-US";
}) {
  const enter = createMotion(
    reduceMotion() ? {} : { enter: "fadeIn", duration: 180 },
  );

  return (
    <View
      testID="werewolf-judge-live-cue"
      class="shrink-0 self-center max-w-xl rounded-full border border-stage-mist-border bg-stage-panel px-4 py-2 flex-row items-center gap-2.5"
      style={{ pointerEvents: "none", opacity: enter.opacity }}
    >
      <WerewolfStageIcon
        name={props.muted ? "speaker_off" : "waveform"}
        tone={
          props.degraded
            ? "amber"
            : props.speaking || props.connecting
              ? "mist"
              : "stageMuted"
        }
        size={15}
      />
      <Text
        class="text-stage-fg text-xs font-semibold shrink min-w-0"
        style={{ numberOfLines: 2 }}
      >
        {props.text}
      </Text>
      <If when={props.degraded}>
        <Text class="text-face-amber-core text-[11px] font-semibold shrink-0">
          {props.locale === "en-US" ? "Subtitles" : "字幕模式"}
        </Text>
      </If>
      <If when={!props.degraded && !props.muted && Boolean(props.connecting)}>
        <Text class="text-face-mist-core text-[11px] font-semibold shrink-0">
          {props.locale === "en-US" ? "Connecting…" : "连接语音中…"}
        </Text>
      </If>
    </View>
  );
}

/**
 * Ceremonial transition curtain displayed while the outgoing night role closes eyes
 * and LOOI completes its anti-cheat acoustic decoy sweep.
 */
export function NightTransitionCurtain(props: {
  phase: WerewolfPhase;
  speechText: string;
  locale: "zh-CN" | "en-US";
}) {
  const enter = createMotion(
    reduceMotion() ? {} : { enter: "fadeIn", duration: 180 },
  );
  const spec = () => resolvePhaseAtmosphere(props.phase);

  return (
    <View
      testID="werewolf-night-closing-curtain"
      class="flex-1 items-center justify-center gap-3 px-6"
      style={{ opacity: enter.opacity }}
    >
      <View
        class={`w-14 h-14 rounded-full border items-center justify-center ${spec().badgeBgClass}`}
      >
        <WerewolfStageIcon
          name="privacy_shield"
          tone={spec().iconTone}
          size={28}
        />
      </View>
      <Text class="text-stage-fg text-lg font-bold text-center">
        {props.speechText ||
          (props.locale === "en-US"
            ? "Please close your eyes."
            : "行动已确认，请闭眼。")}
      </Text>
      <Text class="text-stage-pill-muted text-xs text-center">
        {props.locale === "en-US"
          ? "Privacy shield locked · transitioning smoothly to next night turn"
          : "防窥界面已锁定 · 正在衔接下一位夜间角色"}
      </Text>
    </View>
  );
}

/**
 * Smooth circular countdown ring rendered on Canvas for the 10-second pre-night ceremony.
 */
export function FirstNightCountdownRing(props: {
  remainingSec: number | null;
  totalSec?: number;
}) {
  const total = () => Math.max(1, props.totalSec ?? 10);
  const ratio = () => {
    const rem = props.remainingSec;
    if (rem === null) return 0;
    return Math.max(0, Math.min(1, rem / total()));
  };

  return (
    <View class="relative w-24 h-24 items-center justify-center">
      <Canvas
        testID="werewolf-first-night-ring"
        class="w-24 h-24"
        style={{ pointerEvents: "none" }}
        draw={(cx, size) => {
          cx.clearRect(0, 0, size.width, size.height);
          const center = Math.min(size.width, size.height) / 2;
          const r = center - 5;
          cx.lineWidth = 4;
          cx.strokeStyle = token("stage-pill-border");
          cx.beginPath();
          cx.arc(center, center, r, 0, Math.PI * 2);
          cx.stroke();

          const currentRatio = ratio();
          if (currentRatio > 0) {
            cx.strokeStyle = token(
              (props.remainingSec ?? 10) <= 3
                ? "face-amber-core"
                : "face-sage-core",
            );
            cx.lineCap = "round";
            cx.beginPath();
            cx.arc(
              center,
              center,
              r,
              -Math.PI / 2,
              -Math.PI / 2 + Math.PI * 2 * currentRatio,
            );
            cx.stroke();
          }
        }}
      />
      <View
        class="absolute inset-0 items-center justify-center"
        style={{ pointerEvents: "none" }}
      >
        <Text
          testID="werewolf-first-night-countdown"
          class={
            props.remainingSec !== null && props.remainingSec <= 3
              ? "text-face-amber-core text-4xl font-bold text-center"
              : "text-face-sage-core text-4xl font-bold text-center"
          }
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {props.remainingSec ?? "—"}
        </Text>
      </View>
    </View>
  );
}

/**
 * Compact horizontal speaking-order strip so every player sees who spoke,
 * who is currently speaking, and who is up next without asking the host.
 */
export function SpeakingOrderStrip(props: {
  order: readonly number[];
  speakingSeat: number | null;
  sheriffSeat: number | null;
  locale: "zh-CN" | "en-US";
}) {
  const activeIdx = () =>
    props.speakingSeat === null ? -1 : props.order.indexOf(props.speakingSeat);

  return (
    <If when={props.order.length > 0 && props.speakingSeat !== null}>
      <Scroll
        testID="werewolf-speaking-order-strip"
        horizontal
        class="shrink-0"
        contentClass="flex-row items-center gap-1 py-0.5"
      >
        <Text class="text-stage-pill-muted text-[11px] font-medium mr-1 shrink-0">
          {props.locale === "en-US" ? "Order" : "发言序"}
        </Text>
        <Each of={props.order} key={(seat) => seat}>
          {(seatAcc) => {
            const seat = () => seatAcc();
            const idx = () => props.order.indexOf(seat());
            const isCurrent = () => seat() === props.speakingSeat;
            const isDone = () => activeIdx() >= 0 && idx() < activeIdx();
            const isNext = () => activeIdx() >= 0 && idx() === activeIdx() + 1;
            const isSheriff = () => props.sheriffSeat === seat();
            return (
              <View class="flex-row items-center gap-1 shrink-0">
                <View
                  class={
                    isCurrent()
                      ? "px-2 py-0.5 rounded-full border border-stage-amber-border bg-stage-amber-bg flex-row items-center gap-1"
                      : isNext()
                        ? "px-2 py-0.5 rounded-full border border-stage-pill-border bg-stage-tile"
                        : isDone()
                          ? "px-1.5 py-0.5 rounded-full bg-stage-pill-bg opacity-55"
                          : "px-1.5 py-0.5 rounded-full bg-stage-tile"
                  }
                >
                  <Text
                    class={
                      isCurrent()
                        ? "text-face-amber-core text-[11px] font-bold"
                        : isNext()
                          ? "text-stage-fg text-[11px] font-semibold"
                          : "text-stage-pill-muted text-[11px] font-medium"
                    }
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {props.locale === "en-US"
                      ? `#${seat()}${isSheriff() ? "★" : ""}${isDone() ? "✓" : ""}`
                      : `${seat()}号${isSheriff() ? "★" : ""}${isDone() ? "✓" : ""}`}
                  </Text>
                </View>
                <If when={idx() < props.order.length - 1}>
                  <Text class="text-stage-pill-muted text-[10px]">→</Text>
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </If>
  );
}

/**
 * Zero-spoiler Public Chronicle dialog allowing host & players to check
 * last night's casualties, recent vote tallies, and public event timeline anytime during the day.
 */
export function PublicChronicleDialog(props: {
  open: boolean;
  state: WerewolfPublicState;
  locale: "zh-CN" | "en-US";
  testIdPrefix?: string;
  onClose: () => void;
}) {
  const tab = signal<"events" | "ballots">("events");
  const isEn = () => props.locale === "en-US";
  const prefix = () => props.testIdPrefix ?? "werewolf-chronicle";
  const eventsReversed = signal<WerewolfPublicState["publicEvents"]>([]);
  const tallies = signal<WerewolfPublicState["voteTallies"]>([]);
  const abstainedSeats = signal<number[]>([]);
  const hasBallots = signal(false);
  let lastEventsKey = "";
  let lastBallotsKey = "";
  effect(() => {
    const list = props.state.publicEvents;
    const key = `${list.length}:${list[list.length - 1]?.id ?? ""}`;
    if (key !== lastEventsKey) {
      lastEventsKey = key;
      eventsReversed.set([...list].reverse());
    }
  });
  effect(() => {
    const talliesList = props.state.voteTallies;
    const voters = Object.entries(props.state.votesByVoter);
    const key = `${talliesList.map((t) => `${t.targetSeat}:${t.weightedVotes}`).join(",")}|${voters.map(([k, v]) => `${k}:${v}`).join(",")}`;
    if (key !== lastBallotsKey) {
      lastBallotsKey = key;
      tallies.set(talliesList);
      hasBallots.set(talliesList.length > 0 || voters.length > 0);
      abstainedSeats.set(
        voters
          .filter(([, target]) => target === null)
          .map(([voter]) => Number(voter))
          .sort((a, b) => a - b),
      );
    }
  });

  return (
    <Dialog
      testID={`${prefix()}-dialog`}
      open={props.open}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="fullScreen"
      accessibilityLabel={isEn() ? "Public Match Chronicle" : "本局公开战报"}
      closeOnEscape={true}
      closeOnBackdropPress={true}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-backdrop"
      class="m-auto rounded-3xl border border-stage-pill-border bg-stage-panel p-4 shadow-lg"
      style={{
        width: Math.min(540, windowSize().width - 32),
        maxHeight: Math.max(220, windowSize().height - 28),
      }}
    >
      <View class="flex-1 min-h-0 gap-3">
        <View class="flex-row items-center justify-between gap-2 shrink-0">
          <View class="flex-row items-center gap-2">
            <WerewolfStageIcon name="clock" tone="amber" size={18} />
            <Text role="header" class="text-stage-fg text-base font-bold">
              {isEn() ? "Public Tabletop Chronicle" : "本局公开战报"}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5">
            <Button
              testID={`${prefix()}-tab-events`}
              selected={tab() === "events"}
              onPress={() => tab.set("events")}
              class={
                tab() === "events"
                  ? "min-h-11 px-3.5 rounded-full border border-stage-amber-border bg-stage-amber-bg items-center justify-center focus-visible:ring-2 focus-visible:ring-face-amber-edge"
                  : "min-h-11 px-3.5 rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center focus-visible:ring-2 focus-visible:ring-face-amber-edge"
              }
            >
              <Text
                class={
                  tab() === "events"
                    ? "text-face-amber-core text-xs font-bold"
                    : "text-stage-pill-fg text-xs font-medium"
                }
              >
                {isEn() ? "Timeline" : "事件流"}
              </Text>
            </Button>
            <Button
              testID={`${prefix()}-tab-ballots`}
              selected={tab() === "ballots"}
              onPress={() => tab.set("ballots")}
              class={
                tab() === "ballots"
                  ? "min-h-11 px-3.5 rounded-full border border-stage-amber-border bg-stage-amber-bg items-center justify-center focus-visible:ring-2 focus-visible:ring-face-amber-edge"
                  : "min-h-11 px-3.5 rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center focus-visible:ring-2 focus-visible:ring-face-amber-edge"
              }
            >
              <Text
                class={
                  tab() === "ballots"
                    ? "text-face-amber-core text-xs font-bold"
                    : "text-stage-pill-fg text-xs font-medium"
                }
              >
                {isEn() ? "Last Ballot" : "最近票型"}
              </Text>
            </Button>
          </View>
        </View>

        <View class="h-px bg-stage-pill-border shrink-0" />

        <Scroll
          class="flex-1 min-h-0"
          style={{ maxHeight: Math.max(120, windowSize().height - 150) }}
          contentClass="gap-2"
        >
          <If
            when={tab() === "events"}
            else={
              <If
                when={hasBallots()}
                else={
                  <Text class="text-stage-pill-muted text-sm text-center py-6">
                    {isEn()
                      ? "No public ballots have been published yet."
                      : "本局暂未公布公开投票票型。"}
                  </Text>
                }
              >
                <Each of={tallies()} key={(item) => item.targetSeat}>
                  {(tallyAcc) => {
                    const item = () => tallyAcc();
                    return (
                      <View class="rounded-xl border border-stage-pill-border bg-stage-tile px-3 py-2 flex-row items-center justify-between gap-2">
                        <Text
                          class="text-stage-fg text-sm font-bold shrink-0"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {isEn() ? `#${item().targetSeat}` : `${item().targetSeat}号`}
                        </Text>
                        <Text class="text-stage-pill-muted text-xs flex-1 min-w-0">
                          {isEn()
                            ? `← ${item().voterSeats.map((s) => `#${s}`).join(", ")}`
                            : `← ${item().voterSeats.map((s) => `${s}号`).join("、")}`}
                        </Text>
                        <Text
                          class="text-face-amber-core text-xs font-bold shrink-0"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {isEn()
                            ? `${item().weightedVotes} ${item().weightedVotes === 1 ? "vote" : "votes"}`
                            : `${item().weightedVotes} 票`}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
                <If when={abstainedSeats().length > 0}>
                  <Text class="text-stage-pill-muted text-xs px-1">
                    {isEn()
                      ? `Abstained: ${abstainedSeats().map((s) => `#${s}`).join(", ")}`
                      : `弃票：${abstainedSeats().map((s) => `${s}号`).join("、")}`}
                  </Text>
                </If>
              </If>
            }
          >
            <If
              when={eventsReversed().length > 0}
              else={
                <Text class="text-stage-pill-muted text-sm text-center py-6">
                  {isEn() ? "No public events yet." : "暂无公开战报记录。"}
                </Text>
              }
            >
              <Each of={eventsReversed()} key={(ev) => ev.id}>
                {(evAcc) => {
                  const ev = () => evAcc();
                  return (
                    <View class="rounded-xl border border-stage-pill-border bg-stage-tile px-3 py-2 flex-row items-start gap-2.5">
                      <View class="px-2 py-0.5 rounded-full bg-stage-pill-bg shrink-0">
                        <Text
                          class="text-face-amber-core text-[11px] font-bold"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {isEn() ? `D${ev().day}` : `第${ev().day}天`}
                        </Text>
                      </View>
                      <Text class="text-stage-fg text-xs flex-1 min-w-0">
                        {ev().text}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </If>
          </If>
        </Scroll>

        <View class="flex-row justify-end shrink-0">
          <Button
            testID={`${prefix()}-close-btn`}
            onPress={props.onClose}
            class="min-h-11 px-5 rounded-full bg-eye-core items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-face-amber-edge"
          >
            <Text class="text-stage-bg text-xs font-bold">
              {isEn() ? "Close" : "关闭"}
            </Text>
          </Button>
        </View>
      </View>
    </Dialog>
  );
}

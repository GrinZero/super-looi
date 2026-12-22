import { createMotion, effect, openUrl, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  CalendarActiveReminderCard,
  CalendarPluginCommand,
  CalendarPluginState,
} from "../contracts";
import {
  formatCountdown,
  formatEventTimeRange,
  meetingPlatformLabel,
  providerLabel,
  readCalendarState,
  stageProviderAccentClass,
  textByLocale,
} from "./copy";
import { safeMeetingJoinUrl } from "../runtime/meeting-link";

function toLocalIsoDate(ms: number): string {
  const d = new Date(ms);
  return (
    String(d.getFullYear()).padStart(4, "0") +
    "-" +
    String(d.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(d.getDate()).padStart(2, "0")
  );
}

/**
 * Deterministic compact horizontal pre-meeting reminder bar rendered via the
 * generic `FloatingBanner` slot below the Stage top bar so the RobotFace eyes
 * and bottom voice controls remain unobstructed.
 */
export function CalendarPreMeetingCard(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
}) {
  const locale = () => props.ctx.locale();
  const state = () => readCalendarState(props.ctx.state());
  const nowMs = signal(Date.now());
  const joining = signal(false);
  const enterMotion = createMotion();

  effect(() => {
    const timer = setInterval(() => nowMs.set(Date.now()), 30_000);
    return () => clearInterval(timer);
  });

  const card = (): CalendarActiveReminderCard | undefined => {
    const s = state();
    if (s.stage.open) return undefined;
    const active = s.activeReminderCard;
    if (!active) return undefined;
    if (nowMs() >= active.expiresAtMs) return undefined;
    return active;
  };

  let lastCardKey = "";
  effect(() => {
    const active = card();
    const key = active ? `${active.dedupeKey}:${active.shownAtMs}` : "";
    if (!key || key === lastCardKey) {
      if (!key) lastCardKey = "";
      return;
    }
    lastCardKey = key;
    if (reduceMotion()) {
      enterMotion.opacity.set(1);
      enterMotion.translateY.set(0);
      return;
    }
    enterMotion.opacity.set(0);
    enterMotion.translateY.set(-8);
    void enterMotion.opacity.timing(1, { duration: 180, easing: "easeOut" });
    void enterMotion.translateY.timing(0, { duration: 220, easing: "easeOut" });
  });

  const handleJoin = async (target: CalendarActiveReminderCard) => {
    const safeUrl = safeMeetingJoinUrl(target.meetingUrl);
    if (!safeUrl) {
      props.ctx.notify(
        textByLocale(
          locale(),
          "该会议链接未通过安全校验（仅支持可信会议平台的 HTTPS 链接）。",
          "Meeting link rejected: only HTTPS URLs from trusted meeting platforms are allowed.",
        ),
      );
      return;
    }
    if (joining()) return;
    joining.set(true);
    try {
      const res = await openUrl(safeUrl);
      if (!res.opened) {
        props.ctx.notify(
          textByLocale(
            locale(),
            "无法打开会议链接，请在设备中安装对应会议应用或复制链接。",
            "Unable to open meeting link on this device.",
          ),
        );
      }
    } catch (err) {
      props.ctx.notify(err instanceof Error ? err.message : String(err));
    } finally {
      joining.set(false);
    }
  };

  const handleViewDetails = async (target: CalendarActiveReminderCard) => {
    await props.ctx.sendCommand({
      type: "open_stage",
      viewMode: "today",
      selectedDateIso: toLocalIsoDate(target.startMs),
      selectedEventKey: target.eventKey,
    });
    props.ctx.openStage();
  };

  const handleDismiss = async (target: CalendarActiveReminderCard) => {
    await props.ctx.sendCommand({
      type: "dismiss_reminder_card",
      dedupeKey: target.dedupeKey,
    });
  };

  return (
    <Each of={card() ? [card()!] : []} key={(c) => `${c.dedupeKey}:${c.shownAtMs}`}>
      {(active) => {
        const accent = () => stageProviderAccentClass(active().provider);
        const sourceTag = () =>
          active().meetingPlatform
            ? meetingPlatformLabel(active().meetingPlatform!, locale())
            : providerLabel(active().provider, locale());
        const timeLine = () =>
          `${formatCountdown(active().startMs, nowMs(), locale())} · ${formatEventTimeRange(active(), locale())}`;
        return (
          <View
            testID="calendar-premeeting-card"
            role="alert"
            class="w-full max-w-[720px] flex-row items-center justify-between gap-3 rounded-2xl border border-stage-pill-border bg-elevated-glass px-3.5 py-1.5"
            style={{
              pointerEvents: "auto",
              opacity: enterMotion.opacity,
              transform: [{ translateY: enterMotion.translateY }],
            }}
          >
            {/* Left: compact timing + badge + title/location */}
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2 min-w-0">
                <View class="w-1.5 h-1.5 rounded-full bg-eye-core shrink-0" />
                <Text class="text-stage-pill-fg text-xs font-semibold shrink-0">
                  {timeLine()}
                </Text>
                <View class={`rounded-md border px-1.5 py-0.5 shrink-0 ${accent().box}`}>
                  <Text class={`text-xs font-medium leading-3 ${accent().text}`}>
                    {sourceTag()}
                  </Text>
                </View>
                <If when={Boolean(active().quietHours)}>
                  <View class="rounded-md border border-stage-pill-border bg-stage-tile px-1.5 py-0.5 shrink-0">
                    <Text class="text-stage-pill-muted text-xs leading-3">
                      {textByLocale(locale(), "静默", "Silent")}
                    </Text>
                  </View>
                </If>
              </View>
              <View class="flex-row items-center gap-1.5 min-w-0">
                <Text
                  testID="calendar-premeeting-title"
                  class="text-stage-fg text-sm font-bold leading-5 shrink min-w-0"
                  style={{ numberOfLines: 1 }}
                >
                  {active().title}
                </Text>
                <If when={Boolean(active().location)}>
                  <Text class="text-stage-muted text-xs shrink-0" style={{ numberOfLines: 1 }}>
                    · {active().location}
                  </Text>
                </If>
              </View>
            </View>

            {/* Right: quick deterministic actions */}
            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={Boolean(safeMeetingJoinUrl(active().meetingUrl))}>
                <Button
                  testID="calendar-premeeting-join-btn"
                  disabled={joining()}
                  onPress={() => void handleJoin(active())}
                  class="min-h-11 px-3.5 rounded-xl border border-stage-amber-border bg-stage-amber-bg items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                >
                  <Text class="text-stage-pill-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
                    {textByLocale(locale(), "立即入会", "Join Meeting")}
                  </Text>
                </Button>
              </If>
              <Button
                testID="calendar-premeeting-details-btn"
                onPress={() => void handleViewDetails(active())}
                class={
                  safeMeetingJoinUrl(active().meetingUrl)
                    ? "min-h-11 px-3 rounded-xl border border-stage-pill-border bg-stage-tile items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                    : "min-h-11 px-3.5 rounded-xl border border-stage-amber-border bg-stage-amber-bg items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                }
              >
                <Text class="text-stage-pill-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
                  {textByLocale(locale(), "查看详情", "Details")}
                </Text>
              </Button>
              <Button
                testID="calendar-premeeting-dismiss-btn"
                accessibilityLabel={textByLocale(locale(), "知道了", "Dismiss")}
                onPress={() => void handleDismiss(active())}
                class="min-h-11 px-3 rounded-xl border border-stage-pill-border bg-stage-pill-bg items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
              >
                <Text class="text-stage-pill-muted text-xs font-medium" style={{ numberOfLines: 1 }}>
                  {textByLocale(locale(), "知道了", "Got it")}
                </Text>
              </Button>
            </View>
          </View>
        );
      }}
    </Each>
  );
}

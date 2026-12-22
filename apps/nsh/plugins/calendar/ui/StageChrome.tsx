import { effect, openUrl, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import type { PluginViewContext, StageDrawerDetent } from "../../../ui/plugins/ui-contracts";
import type {
  CalendarEvent,
  CalendarPluginCommand,
  CalendarPluginState,
  CalendarRsvpStatus,
} from "../contracts";
import {
  formatCountdown,
  formatDateHeading,
  formatEventTimeRange,
  meetingPlatformLabel,
  providerLabel,
  readCalendarState,
  rsvpLabel,
  stageProviderAccentClass,
  textByLocale,
} from "./copy";
import { safeMeetingJoinUrl } from "../runtime/meeting-link";

function nextUpcomingEvent(events: readonly CalendarEvent[], nowMs: number): CalendarEvent | undefined {
  return events.find((e) => e.status !== "cancelled" && e.endMs >= nowMs);
}

function useClockNowMs(): () => number {
  const nowMs = signal(Date.now());
  effect(() => {
    const timer = setInterval(() => nowMs.set(Date.now()), 30_000);
    return () => clearInterval(timer);
  });
  return () => nowMs();
}

export function CalendarStageCapsule(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
}) {
  const locale = () => props.ctx.locale();
  const state = () => readCalendarState(props.ctx.state());
  const nowMs = useClockNowMs();
  const nextEv = () => nextUpcomingEvent(state().events, nowMs());
  const todayCount = () => {
    const now = new Date(nowMs());
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const end = start + 86_400_000;
    return state().events.filter(
      (e) => e.status !== "cancelled" && (e.endMs > e.startMs ? e.endMs > start && e.startMs < end : e.startMs >= start && e.startMs < end),
    ).length;
  };

  return (
    <View
      testID="calendar-stage-capsule"
      class="min-h-11 flex-row items-center gap-2 rounded-full border border-stage-pill-border bg-stage-pill-bg px-3.5 py-2"
    >
      <View class="w-2 h-2 rounded-full bg-eye-core shrink-0" />
      <Text class="text-stage-pill-fg text-xs font-semibold" style={{ numberOfLines: 1 }}>
        {textByLocale(locale(), `今日 ${todayCount()} 场`, `${todayCount()} Today`)}
        {nextEv() ? ` · ${formatCountdown(nextEv()!.startMs, nowMs(), locale())}` : ""}
      </Text>
    </View>
  );
}

export function CalendarStageCompanion(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
}) {
  const locale = () => props.ctx.locale();
  const state = () => readCalendarState(props.ctx.state());
  const nowMs = useClockNowMs();
  const nextEv = () => nextUpcomingEvent(state().events, nowMs());

  return (
    <View testID="calendar-stage-companion" class="px-4 pb-3 gap-1.5 items-center">
      <If
        when={Boolean(nextEv())}
        else={
          <View class="w-full rounded-2xl border border-stage-pill-border bg-stage-panel px-3.5 py-2.5 items-center">
            <Text class="text-stage-muted text-xs text-center">
              {textByLocale(locale(), "今日后续暂无日程安排", "No more upcoming events")}
            </Text>
          </View>
        }
      >
        <View class="w-full rounded-2xl border border-stage-pill-border bg-stage-panel px-3.5 py-2.5 gap-1">
          <Text class="text-stage-pill-muted text-xs font-medium">
            {textByLocale(locale(), "下一场 · ", "Up Next · ")}
            {nextEv() ? formatCountdown(nextEv()!.startMs, nowMs(), locale()) : ""}
          </Text>
          <Text class="text-stage-fg text-sm font-semibold" style={{ numberOfLines: 2 }}>
            {nextEv()?.title ?? ""}
          </Text>
          <Text class="text-stage-muted text-xs" style={{ numberOfLines: 1 }}>
            {nextEv() ? formatEventTimeRange(nextEv()!, locale()) : ""}
            {nextEv()?.location ? ` · ${nextEv()?.location}` : ""}
          </Text>
        </View>
      </If>
    </View>
  );
}

const RSVP_ACTIONS: readonly { readonly status: CalendarRsvpStatus; readonly zh: string; readonly en: string }[] = [
  { status: "accepted", zh: "接受", en: "Accept" },
  { status: "tentative", zh: "待定", en: "Maybe" },
  { status: "declined", zh: "拒绝", en: "Decline" },
];

export function CalendarStageDrawer(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
  detent: () => StageDrawerDetent;
  requestDetent?: (detent: Exclude<StageDrawerDetent, "closed">) => void;
}) {
  const locale = () => props.ctx.locale();
  const state = () => readCalendarState(props.ctx.state());
  const selected = (): CalendarEvent | undefined => {
    const key = state().stage.selectedEventKey;
    return key ? state().events.find((e) => e.key === key) : undefined;
  };

  const confirmDelete = async (ev: CalendarEvent) => {
    const res = await AlertDialog.show({
      title: textByLocale(locale(), `删除日程「${ev.title}」？`, `Delete "${ev.title}"?`),
      description: textByLocale(
        locale(),
        "将从对应的云端或系统日历中移除此日程。",
        "This permanently removes the event from its calendar.",
      ),
      actions: [
        { id: "cancel", label: textByLocale(locale(), "取消", "Cancel"), role: "cancel" },
        { id: "confirm", label: textByLocale(locale(), "删除", "Delete"), role: "destructive" },
      ],
    });
    if (res.action === "confirm") {
      await props.ctx.sendCommand({ type: "delete_event", eventKey: ev.key });
    }
  };

  return (
    <View testID="calendar-stage-drawer" class="flex-1 min-h-0 px-4 pb-3">
      <If when={Boolean(selected())}>
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-2">
          <View class="flex-row items-start justify-between gap-2">
            <View class="flex-1 min-w-0 gap-1">
              <View class="flex-row items-center gap-2 flex-wrap">
                <View
                  class={`rounded-lg border px-2 py-0.5 ${stageProviderAccentClass(selected()?.provider ?? "system").box}`}
                >
                  <Text
                    class={`text-xs font-medium ${stageProviderAccentClass(selected()?.provider ?? "system").text}`}
                  >
                    {selected()?.calendarTitle ?? ""} ·{" "}
                    {selected() ? providerLabel(selected()!.provider, locale()) : ""}
                  </Text>
                </View>
                <If when={Boolean(selected()?.meetingPlatform)}>
                  <View class="rounded-lg border border-stage-amber-border bg-stage-amber-bg px-2 py-0.5">
                    <Text class="text-stage-pill-fg text-xs font-medium">
                      {selected()?.meetingPlatform ? meetingPlatformLabel(selected()!.meetingPlatform!, locale()) : ""}
                    </Text>
                  </View>
                </If>
                <If when={Boolean(selected()?.myRsvp)}>
                  <Text class="text-stage-pill-muted text-xs">
                    {selected()?.myRsvp ? rsvpLabel(selected()!.myRsvp!, locale()) : ""}
                  </Text>
                </If>
              </View>
              <Text class="text-stage-fg text-base font-bold" role="header">
                {selected()?.title ?? ""}
              </Text>
              <Text class="text-stage-muted text-xs">
                {selected() ? formatDateHeading(selected()!.startMs, locale()) : ""} ·{" "}
                {selected() ? formatEventTimeRange(selected()!, locale()) : ""}
                {selected()?.timeZone ? ` (${selected()?.timeZone})` : ""}
              </Text>
            </View>

            <Button
              onPress={() => void props.ctx.sendCommand({ type: "update_stage", selectedEventKey: null })}
              class="min-h-11 px-3 rounded-xl border border-stage-pill-border bg-stage-tile items-center justify-center shrink-0"
            >
              <Text class="text-stage-pill-fg text-xs font-medium">
                {textByLocale(locale(), "收起", "Close")}
              </Text>
            </Button>
          </View>

          <If when={Boolean(selected()?.location)}>
            <Text class="text-stage-fg text-xs">
              {textByLocale(locale(), "地点：", "Location: ")}
              {selected()?.location ?? ""}
            </Text>
          </If>

          <If when={Boolean(selected()?.organizer)}>
            <Text class="text-stage-muted text-xs">
              {textByLocale(locale(), "组织者：", "Organizer: ")}
              {selected()?.organizer ?? ""}
            </Text>
          </If>

          <If when={Boolean(selected()?.description)}>
            <View class="rounded-xl border border-stage-pill-border bg-stage-tile p-3">
              <Text class="text-stage-fg text-xs">{selected()?.description ?? ""}</Text>
            </View>
          </If>

          <If when={Boolean(selected()?.attendees?.length)}>
            <View class="gap-1">
              <Text class="text-stage-pill-muted text-xs font-medium">
                {textByLocale(locale(), "参会人", "Attendees")} ({selected()?.attendees?.length ?? 0})
              </Text>
              <Text class="text-stage-muted text-xs">
                {(selected()?.attendees ?? [])
                  .slice(0, 8)
                  .map((a) => a.name || a.email || "")
                  .filter(Boolean)
                  .join("、")}
              </Text>
            </View>
          </If>

          <If when={Boolean(props.ctx.uiError())}>
            <View class="rounded-xl border border-stage-rose-border bg-stage-rose-bg px-3 py-2">
              <Text class="text-stage-pill-fg text-xs">{props.ctx.uiError()}</Text>
            </View>
          </If>

          <View class="flex-row flex-wrap items-center gap-2 pt-1">
            <If when={Boolean(safeMeetingJoinUrl(selected()?.meetingUrl))}>
              <Button
                testID="calendar-stage-join-btn"
                onPress={async () => {
                  const safeUrl = safeMeetingJoinUrl(selected()?.meetingUrl);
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
                  try {
                    const res = await openUrl(safeUrl);
                    if (!res.opened) {
                      props.ctx.notify(
                        textByLocale(locale(), "无法打开会议链接。", "Unable to open meeting link."),
                      );
                    }
                  } catch (err) {
                    props.ctx.notify(err instanceof Error ? err.message : String(err));
                  }
                }}
                class="min-h-11 px-3.5 rounded-xl border border-stage-amber-border bg-stage-amber-bg items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
              >
                <Text class="text-stage-pill-fg text-xs font-semibold">
                  {textByLocale(locale(), "立即入会", "Join Meeting")}
                </Text>
              </Button>
            </If>
            <If when={Boolean(selected()?.canRsvp)}>
              <Each of={RSVP_ACTIONS} key={(act) => act.status}>
                {(act) => {
                  const active = () => selected()?.myRsvp === act().status;
                  return (
                    <Button
                      disabled={props.ctx.busy()}
                      onPress={() => {
                        const ev = selected();
                        if (ev) {
                          void props.ctx.sendCommand({
                            type: "rsvp_event",
                            eventKey: ev.key,
                            status: act().status,
                          });
                        }
                      }}
                      class={
                        active()
                          ? "min-h-11 px-3.5 rounded-xl border border-stage-sage-border bg-stage-sage-bg items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                          : "min-h-11 px-3.5 rounded-xl border border-stage-pill-border bg-stage-tile items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                      }
                    >
                      <Text class="text-stage-pill-fg text-xs font-medium">
                        {textByLocale(locale(), act().zh, act().en)}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </If>

            <If when={Boolean(selected()?.canEdit)}>
              <Button
                disabled={props.ctx.busy()}
                onPress={() => {
                  const ev = selected();
                  if (ev) void confirmDelete(ev);
                }}
                class="min-h-11 px-3.5 rounded-xl border border-stage-rose-border bg-stage-rose-bg items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
              >
                <Text class="text-stage-pill-fg text-xs font-medium">
                  {textByLocale(locale(), "删除日程", "Delete Event")}
                </Text>
              </Button>
            </If>
          </View>
        </Scroll>
      </If>
    </View>
  );
}

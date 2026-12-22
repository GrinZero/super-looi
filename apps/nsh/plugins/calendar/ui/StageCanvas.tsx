import { Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { CalendarEvent, CalendarPluginCommand, CalendarPluginState } from "../contracts";
import {
  formatDateHeading,
  formatEventTimeRange,
  meetingPlatformLabel,
  providerLabel,
  readCalendarState,
  stageProviderAccentClass,
  textByLocale,
} from "./copy";
import { QuickCreateEventDialog } from "./QuickCreateEventDialog";

export function CalendarStageCanvas(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
}) {
  const locale = () => props.ctx.locale();
  const state = () => readCalendarState(props.ctx.state());
  const viewMode = () => state().stage.viewMode ?? "today";
  const createOpen = signal(false);

  const visibleEvents = (): CalendarEvent[] => {
    const all = state().events.filter((e) => e.status !== "cancelled");
    if (viewMode() === "week") return all;
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const end = start + 86_400_000;
    return all.filter((e) => (e.endMs > e.startMs ? e.endMs > start && e.startMs < end : e.startMs >= start && e.startMs < end));
  };

  const hasWritable = () => state().calendars.some((c) => !c.readOnly && c.enabled);

  return (
    <View testID="calendar-stage-canvas" class="flex-1 min-h-0 p-3 pr-4 pb-4">
      <View class="flex-1 min-h-0 rounded-3xl border border-stage-pill-border bg-stage-panel p-4 gap-3">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <View class="flex-row items-center gap-1.5 rounded-xl border border-stage-pill-border bg-stage-tile p-1">
            <Button
              disabled={props.ctx.busy()}
              onPress={() => void props.ctx.sendCommand({ type: "update_stage", viewMode: "today" })}
              class={
                viewMode() === "today"
                  ? "min-h-11 px-3.5 rounded-lg bg-stage-pill-bg border border-stage-pill-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                  : "min-h-11 px-3.5 rounded-lg items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
              }
            >
              <Text class={viewMode() === "today" ? "text-stage-fg text-xs font-semibold" : "text-stage-muted text-xs"}>
                {textByLocale(locale(), "今日日程", "Today")}
              </Text>
            </Button>
            <Button
              disabled={props.ctx.busy()}
              onPress={() => void props.ctx.sendCommand({ type: "update_stage", viewMode: "week" })}
              class={
                viewMode() === "week"
                  ? "min-h-11 px-3.5 rounded-lg bg-stage-pill-bg border border-stage-pill-border items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
                  : "min-h-11 px-3.5 rounded-lg items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
              }
            >
              <Text class={viewMode() === "week" ? "text-stage-fg text-xs font-semibold" : "text-stage-muted text-xs"}>
                {textByLocale(locale(), "未来 7 天", "Next 7 Days")}
              </Text>
            </Button>
          </View>

          <View class="flex-row items-center gap-2">
            <Button
              disabled={props.ctx.busy()}
              onPress={() => void props.ctx.sendCommand({ type: "sync_now", force: true })}
              class="min-h-11 px-3.5 rounded-xl border border-stage-pill-border bg-stage-tile items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
            >
              <Text class="text-stage-pill-fg text-xs font-medium">
                {state().syncing ? textByLocale(locale(), "同步中…", "Syncing...") : textByLocale(locale(), "刷新", "Refresh")}
              </Text>
            </Button>
            <If when={hasWritable()}>
              <Button
                testID="calendar-stage-new-event-btn"
                disabled={props.ctx.busy()}
                onPress={() => createOpen.set(true)}
                class="min-h-11 px-3.5 rounded-xl border border-stage-amber-border bg-stage-amber-bg items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-stage-pill-fg"
              >
                <Text class="text-stage-pill-fg text-xs font-semibold">
                  {textByLocale(locale(), "+ 新建", "+ New")}
                </Text>
              </Button>
            </If>
          </View>
        </View>

        <If when={Boolean(props.ctx.uiError())}>
          <View class="rounded-xl border border-stage-rose-border bg-stage-rose-bg px-3 py-2">
            <Text class="text-stage-pill-fg text-xs" style={{ numberOfLines: 2 }}>
              {props.ctx.uiError()}
            </Text>
          </View>
        </If>

        <If when={state().sourceErrors.length > 0}>
          <View class="rounded-xl border border-stage-rose-border bg-stage-rose-bg px-3 py-2">
            <Text class="text-stage-pill-fg text-xs" style={{ numberOfLines: 2 }}>
              {textByLocale(locale(), "部分源同步异常：", "Partial sync warning: ")}
              {state().sourceErrors.map((e) => `${e.sourceName}(${e.code ?? e.stage})`).join(" · ")}
            </Text>
          </View>
        </If>

        <Scroll class="flex-1 min-h-0" contentClass="gap-2 pr-1">
          <If
            when={visibleEvents().length > 0}
            else={
              <View class="rounded-2xl border border-stage-pill-border bg-stage-tile p-5 items-center justify-center gap-1">
                <Text class="text-stage-fg text-sm font-semibold">
                  {viewMode() === "today"
                    ? textByLocale(locale(), "今天暂无日程", "Nothing scheduled today")
                    : textByLocale(locale(), "未来 7 天暂无日程", "No events in the next 7 days")}
                </Text>
                <Text class="text-stage-muted text-xs text-center">
                  {textByLocale(
                    locale(),
                    "你可以直接用语音说“帮我明天上午 10 点约个会议”。",
                    "Ask LOOI by voice to schedule or check your free slots.",
                  )}
                </Text>
              </View>
            }
          >
            <Each of={visibleEvents()} key={(ev) => ev.key}>
              {(ev) => {
                const selected = () => state().stage.selectedEventKey === ev().key;
                const accent = () => stageProviderAccentClass(ev().provider);
                return (
                  <Button
                    onPress={() =>
                      void props.ctx.sendCommand({
                        type: "update_stage",
                        selectedEventKey: selected() ? null : ev().key,
                      })
                    }
                    class={
                      selected()
                        ? `w-full rounded-2xl border p-3.5 items-stretch gap-1.5 ${accent().box}`
                        : "w-full rounded-2xl border border-stage-pill-border bg-stage-tile p-3.5 items-stretch gap-1.5 active:opacity-80"
                    }
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-stage-fg text-sm font-semibold flex-1 min-w-0" style={{ numberOfLines: 1 }}>
                        {ev().title}
                      </Text>
                      <If when={Boolean(ev().meetingPlatform)}>
                        <View class="rounded-lg border border-stage-amber-border bg-stage-amber-bg px-2 py-0.5 shrink-0">
                          <Text class="text-stage-pill-fg text-xs font-medium">
                            {ev().meetingPlatform ? meetingPlatformLabel(ev().meetingPlatform!, locale()) : ""}
                          </Text>
                        </View>
                      </If>
                      <View class={`rounded-lg border px-2 py-0.5 shrink-0 ${accent().box}`}>
                        <Text class={`text-xs font-medium ${accent().text}`}>
                          {providerLabel(ev().provider, locale())}
                        </Text>
                      </View>
                    </View>
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-stage-muted text-xs" style={{ numberOfLines: 1 }}>
                        {formatDateHeading(ev().startMs, locale())} · {formatEventTimeRange(ev(), locale())}
                        {ev().location ? ` · ${ev().location}` : ""}
                      </Text>
                      <Text class="text-stage-pill-muted text-xs shrink-0" style={{ numberOfLines: 1 }}>
                        {ev().calendarTitle}
                      </Text>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </If>
        </Scroll>
      </View>

      <QuickCreateEventDialog ctx={props.ctx} open={() => createOpen()} onClose={() => createOpen.set(false)} />
    </View>
  );
}

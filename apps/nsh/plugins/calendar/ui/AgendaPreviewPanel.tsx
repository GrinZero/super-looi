import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { ActionButton, SelectField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { CalendarPluginCommand, CalendarPluginState } from "../contracts";
import { formatDateHeading, formatEventTimeRange, providerLabel, textByLocale } from "./copy";
import { QuickCreateEventDialog } from "./QuickCreateEventDialog";

export function AgendaPreviewPanel(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
  state: () => CalendarPluginState;
}) {
  const locale = () => props.ctx.locale();
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const createOpen = signal(false);

  const writableCalendars = () => props.state().calendars.filter((c) => !c.readOnly && c.enabled);
  const defaultKey = () => {
    const def = props.state().defaultWriteTarget;
    if (!def) return writableCalendars()[0]?.key ?? "";
    return writableCalendars().find((c) => c.sourceId === def.sourceId && c.calendarId === def.calendarId)?.key ?? "";
  };

  return (
    <View class="gap-3">
      <If when={props.state().sourceErrors.length > 0}>
        <View class="rounded-2xl border border-destructive bg-card p-3 gap-1.5">
          <Text class="text-destructive text-xs font-semibold" role="header">
            {textByLocale(locale(), "部分日历源同步失败", "Partial Sync Failures")}
          </Text>
          <Each of={props.state().sourceErrors} key={(err) => `${err.sourceId}:${err.stage}:${err.code ?? ""}`}>
            {(err) => (
              <Text class="text-destructive text-xs">
                {err().sourceName} ({err().code ?? err().stage}): {err().reason}
              </Text>
            )}
          </Each>
        </View>
      </If>

      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-semibold" role="header">
            {textByLocale(locale(), "子日历与写入目标", "Calendars & Write Target")}
          </Text>
          <ActionButton
            compact
            disabled={!enabled() || busy()}
            label={props.state().syncing
              ? textByLocale(locale(), "同步中…", "Syncing...")
              : textByLocale(locale(), "立即同步", "Sync Now")}
            onPress={() => void props.ctx.sendCommand({ type: "sync_now", force: true })}
          />
        </View>

        <If when={writableCalendars().length > 0}>
          <SelectField
            compact
            label={textByLocale(locale(), "默认新建写入日历", "Default Write Calendar")}
            value={defaultKey()}
            disabled={!enabled() || busy()}
            onChange={(val) => {
              const target = writableCalendars().find((c) => c.key === val);
              if (target) {
                void props.ctx.sendCommand({
                  type: "set_default_write_calendar",
                  sourceId: target.sourceId,
                  calendarId: target.calendarId,
                });
              }
            }}
            items={writableCalendars().map((c) => ({
              value: c.key,
              title: `${c.title} (${providerLabel(c.provider, locale())})`,
            }))}
          />
        </If>

        <If when={props.state().calendars.length > 0}>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={props.state().calendars} key={(cal) => cal.key}>
              {(cal) => (
                <Button
                  selected={cal().enabled}
                  hitSlop={{ top: 2, bottom: 2 }}
                  disabled={!enabled() || busy()}
                  onPress={() =>
                    void props.ctx.sendCommand({
                      type: "toggle_calendar",
                      calendarKey: cal().key,
                      enabled: !cal().enabled,
                    })
                  }
                  class={
                    cal().enabled
                      ? "min-h-10 px-3 rounded-xl border border-ring bg-accent flex-row items-center gap-1.5 transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "min-h-10 px-3 rounded-xl border border-border bg-muted flex-row items-center gap-1.5 transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <View
                    class={
                      cal().enabled
                        ? "w-1.5 h-1.5 rounded-full bg-verified shrink-0"
                        : "w-1.5 h-1.5 rounded-full bg-subtle-text shrink-0"
                    }
                  />
                  <Text class={cal().enabled ? "text-foreground text-xs font-semibold" : "text-muted-foreground text-xs"}>
                    {cal().title}
                    {cal().readOnly ? textByLocale(locale(), " (只读)", " (RO)") : ""}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </View>

      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5">
            <Text class="text-foreground text-sm font-semibold" role="header">
              {textByLocale(locale(), "未来 7 天聚合议程", "Upcoming 7 Days")}
            </Text>
            <If when={Boolean(props.state().lastSyncAt)}>
              <Text class="text-muted-foreground text-xs">
                {textByLocale(locale(), "共 ", "")}
                {props.state().events.length}
                {textByLocale(locale(), " 条日程", " events")}
              </Text>
            </If>
          </View>
          <ActionButton
            testID="calendar-quick-create-btn"
            compact
            disabled={!enabled() || busy() || writableCalendars().length === 0}
            label={textByLocale(locale(), "+ 新建日程", "+ New Event")}
            onPress={() => createOpen.set(true)}
          />
        </View>

        <If
          when={props.state().events.length > 0}
          else={
            <View class="rounded-xl border border-border bg-muted p-3">
              <Text class="text-muted-foreground text-xs">
                {textByLocale(locale(), "未来 7 天暂无日程安排。", "No events scheduled in the next 7 days.")}
              </Text>
            </View>
          }
        >
          <View class="gap-2">
            <Each of={props.state().events.slice(0, 20)} key={(ev) => ev.key}>
              {(ev) => (
                <View class="rounded-xl border border-border bg-background p-3 gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-foreground text-xs font-semibold flex-1 min-w-0" style={{ numberOfLines: 1 }}>
                      {ev().title}
                    </Text>
                    <Text class="text-muted-foreground text-xs">{ev().calendarTitle}</Text>
                  </View>
                  <Text class="text-muted-foreground text-xs">
                    {formatDateHeading(ev().startMs, locale())} · {formatEventTimeRange(ev(), locale())}
                    {ev().location ? ` · ${ev().location}` : ""}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      <QuickCreateEventDialog ctx={props.ctx} open={() => createOpen()} onClose={() => createOpen.set(false)} />
    </View>
  );
}

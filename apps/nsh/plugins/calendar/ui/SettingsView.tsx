import { Scroll, signal, Text, View, windowSize } from "nsh";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  CalendarPluginCommand,
  CalendarPluginState,
  CalendarSourceSummary,
} from "../contracts";
import { AgendaPreviewPanel } from "./AgendaPreviewPanel";
import { readCalendarState, textByLocale } from "./copy";
import { SourceEditorDialog } from "./SourceEditorDialog";
import { SourceListPanel } from "./SourceListPanel";

export function CalendarSettingsView(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
}) {
  const wide = () => windowSize().width >= 600;
  const locale = () => props.ctx.locale();
  const state = () => readCalendarState(props.ctx.state());

  const dialogOpen = signal(false);
  const editingSource = signal<CalendarSourceSummary | null>(null);

  const openCreateSource = () => {
    editingSource.set(null);
    dialogOpen.set(true);
  };

  const openEditSource = (src: CalendarSourceSummary) => {
    editingSource.set(src);
    dialogOpen.set(true);
  };

  return (
    <View testID="calendar-settings-view" class="flex-1 min-h-0">
      <If when={Boolean(props.ctx.uiError() || props.ctx.lastError())}>
        <View class="mb-2 rounded-xl border border-destructive bg-card px-3 py-2">
          <Text class="text-destructive text-xs">
            {props.ctx.uiError() ||
              (props.ctx.lastError()
                ? `[${props.ctx.lastError()!.stage}${props.ctx.lastError()!.code !== undefined ? ` · ${props.ctx.lastError()!.code}` : ""}] ${props.ctx.lastError()!.reason}`
                : "")}
          </Text>
        </View>
      </If>

      <If
        when={wide()}
        else={
          <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-4">
            <SourceListPanel
              ctx={props.ctx}
              state={state}
              onAddSource={openCreateSource}
              onEditSource={openEditSource}
            />
            <AgendaPreviewPanel ctx={props.ctx} state={state} />
          </Scroll>
        }
      >
        <View class="flex-1 min-h-0 flex-row gap-3">
          <Scroll class="w-[44%] min-w-0 min-h-0" contentClass="gap-3 pb-3 pr-1">
            <SourceListPanel
              ctx={props.ctx}
              state={state}
              onAddSource={openCreateSource}
              onEditSource={openEditSource}
            />
          </Scroll>
          <Scroll class="flex-1 min-w-0 min-h-0" contentClass="gap-3 pb-3 pl-1">
            <AgendaPreviewPanel ctx={props.ctx} state={state} />
          </Scroll>
        </View>
      </If>

      <If when={!props.ctx.enabled()}>
        <View class="mt-2 rounded-xl border border-border bg-muted px-3 py-2">
          <Text class="text-muted-foreground text-xs">
            {textByLocale(locale(), "日历中心当前已停用；启用后将自动同步并接入语音与任务工具。", "Calendar Hub is disabled. Enable it to sync and expose voice/task tools.")}
          </Text>
        </View>
      </If>

      <SourceEditorDialog
        ctx={props.ctx}
        open={() => dialogOpen()}
        editing={() => editingSource()}
        state={state}
        onClose={() => dialogOpen.set(false)}
      />
    </View>
  );
}

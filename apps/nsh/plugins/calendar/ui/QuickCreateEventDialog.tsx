import { effect, keyboardFrame, reduceMotion, Scroll, signal, Text, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import { ActionButton, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { CalendarPluginCommand, CalendarPluginState } from "../contracts";
import { textByLocale } from "./copy";

function formatLocalDateTimeInput(d: Date): string {
  return (
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
    `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
  );
}

function parseLocalInput(raw: string): number {
  const trimmed = raw.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 0, 0, 0, 0).getTime();
  }
  return Date.parse(trimmed.replace(" ", "T"));
}

export function QuickCreateEventDialog(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
  open: () => boolean;
  onClose: () => void;
}) {
  const locale = () => props.ctx.locale();
  const wide = () => windowSize().width >= 600;
  const title = signal("");
  const startStr = signal("");
  const endStr = signal("");
  const location = signal("");
  const validationError = signal<string | undefined>(undefined);

  const resetDefaultsIfEmpty = () => {
    if (startStr()) return;
    const now = new Date();
    now.setMinutes(0, 0, 0);
    now.setHours(now.getHours() + 1);
    const end = new Date(now.getTime() + 3_600_000);
    startStr.set(formatLocalDateTimeInput(now));
    endStr.set(formatLocalDateTimeInput(end));
  };

  const handleClose = () => {
    title.set("");
    startStr.set("");
    endStr.set("");
    location.set("");
    validationError.set(undefined);
    props.onClose();
  };

  const submitCreate = async () => {
    resetDefaultsIfEmpty();
    validationError.set(undefined);
    if (!title().trim()) {
      validationError.set(textByLocale(locale(), "请输入日程标题", "Please enter an event title"));
      return;
    }
    const s = parseLocalInput(startStr());
    const e = parseLocalInput(endStr());
    if (!Number.isFinite(s) || !Number.isFinite(e)) {
      validationError.set(textByLocale(locale(), "请输入有效的时间格式 (YYYY-MM-DD HH:MM)", "Invalid date/time format (YYYY-MM-DD HH:MM)"));
      return;
    }
    const res = await props.ctx.sendCommand({
      type: "create_event",
      input: {
        title: title().trim(),
        startMs: s,
        endMs: Math.max(s, e),
        ...(location().trim() ? { location: location().trim() } : {}),
      },
    });
    if (!res) return;
    handleClose();
  };

  effect(() => {
    if (props.open()) {
      validationError.set(undefined);
      resetDefaultsIfEmpty();
    }
  });

  return (
    <Dialog
      open={props.open()}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="fullScreen"
      onOpenChange={(ev) => {
        if (!ev.open) handleClose();
      }}
      class="m-auto rounded-3xl border border-border bg-popover"
      backdropClass="bg-backdrop"
      style={{
        width: Math.min(wide() ? 520 : 420, windowSize().width - 32),
        height: Math.max(180, Math.min(340, windowSize().height - keyboardFrame().height - 20)),
        marginBottom: keyboardFrame().height,
        padding: 16,
      }}
    >
      <View class="flex-1 min-h-0 gap-3">
        <Text class="text-foreground text-base font-bold" role="header">
          {textByLocale(locale(), "快速新建日程", "Quick Create Event")}
        </Text>
        <Scroll class="flex-1 min-h-0" contentClass="gap-2.5 pr-1">
          <TextField
            compact
            label={textByLocale(locale(), "日程标题", "Title")}
            placeholder={textByLocale(locale(), "例如：项目对齐会", "e.g. Project Sync")}
            value={title()}
            onChange={(v) => title.set(v)}
          />
          <TextField
            compact
            mono
            label={textByLocale(locale(), "开始时间 (YYYY-MM-DD HH:MM)", "Start (YYYY-MM-DD HH:MM)")}
            value={startStr()}
            onChange={(v) => startStr.set(v)}
          />
          <TextField
            compact
            mono
            label={textByLocale(locale(), "结束时间 (YYYY-MM-DD HH:MM)", "End (YYYY-MM-DD HH:MM)")}
            value={endStr()}
            onChange={(v) => endStr.set(v)}
          />
          <TextField
            compact
            label={textByLocale(locale(), "地点（可选）", "Location (optional)")}
            value={location()}
            onChange={(v) => location.set(v)}
          />
        </Scroll>
        <If when={Boolean(validationError() || props.ctx.uiError())}>
          <View class="rounded-xl border border-destructive bg-card px-3 py-2">
            <Text class="text-destructive text-xs">{validationError() || props.ctx.uiError()}</Text>
          </View>
        </If>
        <View class="flex-row justify-end gap-2 pt-1 border-t border-border">
          <ActionButton compact label={textByLocale(locale(), "取消", "Cancel")} onPress={handleClose} />
          <ActionButton compact kind="primary" disabled={props.ctx.busy()} label={textByLocale(locale(), "创建", "Create")} onPress={() => void submitCreate()} />
        </View>
      </View>
    </Dialog>
  );
}

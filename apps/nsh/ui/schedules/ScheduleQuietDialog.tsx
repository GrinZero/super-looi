import { computed, effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { QuietHoursWindow } from "../../generated/looi-ui-shared.js";
import { t } from "../../i18n";
import type { createAppStore } from "../../store";
import { ActionButton, AppDialog, TextField } from "../Controls";
import {
  DAY_KEYS,
  extractInlineError,
  formatMinuteClock,
  parseMinuteClock,
} from "./schedules-utils";

const chipSelectedClass =
  "min-h-10 px-3 rounded-xl bg-accent border border-ring items-center justify-center active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring";
const chipIdleClass =
  "min-h-10 px-3 rounded-xl bg-muted border border-border items-center justify-center hover:bg-secondary active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring";

/** Add / edit quiet hours window dialog backed by unified cutout-safe AppDialog. */
export function ScheduleQuietDialog(props: {
  store: ReturnType<typeof createAppStore>;
  open: () => boolean;
  editingWindow: () => QuietHoursWindow | null;
  onClose: () => void;
}) {
  const editingQuietId = signal<string | null>(null);
  const quietLabelDraft = signal("");
  const quietStartDraft = signal("23:00");
  const quietEndDraft = signal("08:00");
  const quietDaysDraft = signal<number[]>([]);
  const quietDialogError = signal("");

  effect(() => {
    if (!props.open()) return;
    const win = props.editingWindow();
    quietDialogError.set("");
    if (!win) {
      editingQuietId.set(null);
      quietLabelDraft.set("");
      quietStartDraft.set("23:00");
      quietEndDraft.set("08:00");
      quietDaysDraft.set([]);
      return;
    }
    editingQuietId.set(win.id);
    quietLabelDraft.set(win.label ?? "");
    quietStartDraft.set(formatMinuteClock(win.startMinute));
    quietEndDraft.set(formatMinuteClock(win.endMinute));
    quietDaysDraft.set(win.daysOfWeek ? [...win.daysOfWeek] : []);
  });

  const toggleQuietDay = (day: number) => {
    quietDaysDraft.update((prev) =>
      prev.includes(day)
        ? prev.filter((item) => item !== day)
        : [...prev, day].sort((a, b) => a - b),
    );
  };

  const crossesMidnightPreview = computed(() => {
    const start = parseMinuteClock(quietStartDraft());
    const end = parseMinuteClock(quietEndDraft());
    if (start === null || end === null || end >= start) return null;
    return { start: formatMinuteClock(start), end: formatMinuteClock(end) };
  });

  const submitQuietDialog = () => {
    quietDialogError.set("");
    const startMinute = parseMinuteClock(quietStartDraft());
    const endMinute = parseMinuteClock(quietEndDraft());
    if (startMinute === null || endMinute === null) {
      quietDialogError.set(t("scheduleInvalidTimeHHMM"));
      return;
    }
    if (startMinute === endMinute) {
      quietDialogError.set(t("quietSameMinuteError"));
      return;
    }
    const label = quietLabelDraft().trim();
    const days = quietDaysDraft();
    try {
      const id = editingQuietId();
      if (id) {
        props.store.updateQuietHoursWindow(id, {
          ...(label ? { label } : { label: undefined }),
          startMinute,
          endMinute,
          daysOfWeek: days.length > 0 && days.length < 7 ? days : undefined,
        });
      } else {
        props.store.addQuietHoursWindow({
          ...(label ? { label } : {}),
          startMinute,
          endMinute,
          ...(days.length > 0 && days.length < 7 ? { daysOfWeek: days } : {}),
          enabled: true,
        });
      }
      props.onClose();
    } catch (error) {
      quietDialogError.set(extractInlineError(error));
    }
  };

  return (
    <AppDialog
      open={props.open()}
      title={editingQuietId() ? t("quietEditDialogTitle") : t("quietAddDialogTitle")}
      onClose={props.onClose}
      maxWidth={540}
      maxHeight={336}
      footer={
        <View class="flex-row justify-end gap-2">
          <ActionButton
            compact
            testID="quiet-dialog-cancel-btn"
            label={t("cancel")}
            onPress={() => props.onClose()}
          />
          <ActionButton
            compact
            kind="primary"
            testID="quiet-dialog-save-btn"
            label={t("quietSaveWindow")}
            onPress={() => submitQuietDialog()}
          />
        </View>
      }
    >
      <TextField
        compact
        testID="quiet-dialog-label-input"
        label={t("quietLabelField")}
        placeholder={t("quietLabelPlaceholder")}
        value={quietLabelDraft()}
        onChange={(value) => quietLabelDraft.set(value)}
      />

      <View class="flex-row gap-3">
        <View class="flex-1 min-w-0">
          <TextField
            compact
            testID="quiet-dialog-start-input"
            label={t("quietStartField")}
            placeholder="23:00"
            value={quietStartDraft()}
            onChange={(value) => quietStartDraft.set(value)}
          />
        </View>
        <View class="flex-1 min-w-0">
          <TextField
            compact
            testID="quiet-dialog-end-input"
            label={t("quietEndField")}
            placeholder="08:00"
            value={quietEndDraft()}
            onChange={(value) => quietEndDraft.set(value)}
          />
        </View>
      </View>

      <If when={Boolean(crossesMidnightPreview())}>
        <Text testID="quiet-dialog-midnight-hint" class="text-warning text-xs">
          {t("quietMidnightHint", {
            start: crossesMidnightPreview()?.start ?? "",
            end: crossesMidnightPreview()?.end ?? "",
          })}
        </Text>
      </If>

      <View class="gap-1.5">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <Text class="text-muted-foreground text-xs font-medium">{t("quietDaysField")}</Text>
          <View class="flex-row items-center gap-1.5">
            <Button
              testID="quiet-days-everyday"
              onPress={() => quietDaysDraft.set([])}
              class={quietDaysDraft().length === 0 ? chipSelectedClass : chipIdleClass}
            >
              <Text class="text-foreground text-xs font-medium">{t("scheduleDaysEveryday")}</Text>
            </Button>
            <Button
              testID="quiet-days-weekdays"
              onPress={() => quietDaysDraft.set([1, 2, 3, 4, 5])}
              class={
                quietDaysDraft().length === 5 &&
                [1, 2, 3, 4, 5].every((d) => quietDaysDraft().includes(d))
                  ? chipSelectedClass
                  : chipIdleClass
              }
            >
              <Text class="text-foreground text-xs font-medium">{t("scheduleDaysWeekdays")}</Text>
            </Button>
            <Button
              testID="quiet-days-weekend"
              onPress={() => quietDaysDraft.set([0, 6])}
              class={
                quietDaysDraft().length === 2 &&
                quietDaysDraft().includes(0) &&
                quietDaysDraft().includes(6)
                  ? chipSelectedClass
                  : chipIdleClass
              }
            >
              <Text class="text-foreground text-xs font-medium">{t("scheduleDaysWeekend")}</Text>
            </Button>
          </View>
        </View>
        <View class="flex-row flex-wrap gap-1.5">
          {DAY_KEYS.map((key, dayIndex) => {
            const selected = () => quietDaysDraft().includes(dayIndex);
            return (
              <Button
                testID={`quiet-dialog-day-${dayIndex}`}
                selected={selected()}
                onPress={() => toggleQuietDay(dayIndex)}
                class={selected() ? chipSelectedClass : chipIdleClass}
              >
                <Text
                  class={
                    selected()
                      ? "text-foreground text-xs font-semibold"
                      : "text-muted-foreground text-xs font-medium"
                  }
                >
                  {t(key)}
                </Text>
              </Button>
            );
          })}
        </View>
        <Text class="text-muted-foreground text-xs">{t("scheduleQuietDaysHint")}</Text>
      </View>

      <If when={Boolean(quietDialogError())}>
        <View class="rounded-xl bg-destructive-bg border border-destructive-border p-2.5">
          <Text testID="quiet-dialog-error" class="text-destructive text-xs">
            {quietDialogError()}
          </Text>
        </View>
      </If>
    </AppDialog>
  );
}

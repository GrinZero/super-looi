import { Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { ActionButton, SwitchRow } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  CalendarPluginCommand,
  CalendarPluginState,
  CalendarSourceSummary,
} from "../contracts";
import { providerLabel, statusDotClass, statusLabel, textByLocale } from "./copy";

const LEAD_OPTIONS: readonly (5 | 10 | 15 | 30)[] = [5, 10, 15, 30];

export function SourceListPanel(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
  state: () => CalendarPluginState;
  onAddSource: () => void;
  onEditSource: (source: CalendarSourceSummary) => void;
}) {
  const locale = () => props.ctx.locale();
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();

  const confirmDelete = async (source: CalendarSourceSummary) => {
    const res = await AlertDialog.show({
      title: textByLocale(locale(), `删除日历源「${source.label}」？`, `Remove "${source.label}"?`),
      description: textByLocale(
        locale(),
        "将移除该日历源及其在本机密钥库中的授权凭据。",
        "This removes the calendar source and its stored credentials from the device vault.",
      ),
      actions: [
        { id: "cancel", label: textByLocale(locale(), "取消", "Cancel"), role: "cancel" },
        { id: "confirm", label: textByLocale(locale(), "删除", "Remove"), role: "destructive" },
      ],
    });
    if (res.action === "confirm") {
      await props.ctx.sendCommand({ type: "remove_source", sourceId: source.id });
    }
  };

  return (
    <View class="gap-3">
      {/* Stage entrance card */}
      <View class="rounded-2xl border border-border bg-card p-3.5 flex-row items-center justify-between gap-3">
        <Text class="text-foreground text-sm font-semibold flex-1 min-w-0" role="header">
          {textByLocale(locale(), "日历舞台", "Calendar Stage")}
        </Text>
        <ActionButton
          testID="calendar-open-stage-btn"
          compact
          kind="primary"
          disabled={!enabled() || busy()}
          label={textByLocale(locale(), "打开舞台", "Open Stage")}
          onPress={async () => {
            await props.ctx.sendCommand({ type: "open_stage", viewMode: "today" });
            props.ctx.openStage();
          }}
        />
      </View>

      {/* Sources list */}
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-semibold" role="header">
            {textByLocale(locale(), "日历源连接", "Calendar Sources")}
          </Text>
          <ActionButton
            testID="calendar-add-source-btn"
            compact
            disabled={!enabled() || busy()}
            label={textByLocale(locale(), "+ 添加源", "+ Add Source")}
            onPress={props.onAddSource}
          />
        </View>

        <If
          when={props.state().sources.length > 0}
          else={
            <View class="rounded-xl border border-border bg-muted p-3 gap-1">
              <Text class="text-foreground text-xs font-medium">
                {textByLocale(locale(), "还没有配置日历源", "No calendar sources configured")}
              </Text>
              <Text class="text-muted-foreground text-xs">
                {textByLocale(
                  locale(),
                  "支持系统日历、Google、飞书个人日历、CalDAV（iCloud / QQ / 网易等）与 ICS 订阅。",
                  "Connect System, Google, Feishu, CalDAV (iCloud, Nextcloud, Fastmail), or ICS feeds.",
                )}
              </Text>
            </View>
          }
        >
          <View class="gap-2">
            <Each of={props.state().sources} key={(src) => src.id}>
              {(src) => (
                <View class="rounded-xl border border-border bg-background p-3 gap-2.5">
                  {/* Row 1: Full-width source identity & status */}
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <View class={`w-2 h-2 rounded-full shrink-0 ${statusDotClass(src().status)}`} />
                      <Text class="text-foreground text-xs font-semibold shrink min-w-0" style={{ numberOfLines: 1 }}>
                        {src().label}
                      </Text>
                      <Text class="text-muted-foreground text-xs shrink-0">
                        · {providerLabel(src().provider, locale())}
                      </Text>
                    </View>
                    <Text class="text-muted-foreground text-xs shrink-0" style={{ numberOfLines: 1 }}>
                      {src().provider === "system" && props.state().systemPermission === "denied"
                        ? textByLocale(locale(), "需系统设置开启", "Enable in Settings")
                        : statusLabel(src().status, locale())}
                      {src().accountLabel ? ` · ${src().accountLabel}` : ""}
                    </Text>
                  </View>

                  <If when={src().provider === "system" && src().status === "permission_required"}>
                    <Text class="text-muted-foreground text-xs leading-4">
                      {props.state().systemPermission === "denied"
                        ? textByLocale(
                            locale(),
                            "系统日历权限已拒绝，请点击「前往系统设置」或前往「设置 → 系统权限」开启。",
                            "System calendar permission was denied. Open System Settings or App Settings → Permissions to enable it.",
                          )
                        : textByLocale(
                            locale(),
                            "尚未开启系统日历权限，可点击「授权」或在「设置 → 系统权限」中统一管理。",
                            "System calendar permission is not granted yet. Tap Grant or manage it in Settings → System Permissions.",
                          )}
                    </Text>
                  </If>

                  <If when={Boolean(src().lastError) && src().status !== "permission_required"}>
                    <Text class="text-destructive text-xs">
                      {src().lastError?.code ? `[${src().lastError?.code}] ` : ""}
                      {src().lastError?.reason}
                    </Text>
                  </If>

                  {/* Row 2: Dedicated action bar */}
                  <View class="flex-row flex-wrap items-center gap-2">
                    <If when={src().provider === "system" && src().status === "permission_required"}>
                      <ActionButton
                        testID="calendar-grant-system-btn"
                        compact
                        kind="primary"
                        disabled={!enabled() || busy()}
                        label={
                          props.state().systemPermission === "denied"
                            ? textByLocale(locale(), "前往系统设置", "Open Settings")
                            : textByLocale(locale(), "授权", "Grant")
                        }
                        onPress={() => void props.ctx.sendCommand({ type: "request_system_permission" })}
                      />
                    </If>
                    <If when={(src().provider === "google" || src().provider === "feishu") && src().status === "reauth_required"}>
                      <ActionButton
                        compact
                        kind="primary"
                        disabled={!enabled() || busy()}
                        label={textByLocale(locale(), "登录", "Authorize")}
                        onPress={() => void props.ctx.sendCommand({ type: "begin_oauth", sourceId: src().id })}
                      />
                    </If>
                    <Button
                      disabled={busy()}
                      onPress={() => props.onEditSource(src())}
                      class="min-h-11 px-3 rounded-xl border border-border bg-card items-center justify-center active:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Text class="text-foreground text-xs font-medium">
                        {textByLocale(locale(), "配置", "Edit")}
                      </Text>
                    </Button>
                    <Button
                      disabled={busy()}
                      onPress={() => void confirmDelete(src())}
                      class="min-h-11 px-3 rounded-xl border border-border bg-card items-center justify-center active:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Text class="text-destructive text-xs font-medium">
                        {textByLocale(locale(), "移除", "Del")}
                      </Text>
                    </Button>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* Pre-meeting voice reminder settings */}
      <View testID="calendar-reminder-settings" class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
        <SwitchRow
          testID="calendar-reminder-enabled-switch"
          variant="flat"
          showDivider={false}
          label={textByLocale(locale(), "会前语音提醒", "Pre-meeting voice reminder")}
          checked={props.state().reminder.enabled}
          disabled={!enabled() || busy()}
          onChange={(next) =>
            void props.ctx.sendCommand({
              type: "save_reminder",
              reminder: { ...props.state().reminder, enabled: next },
            })
          }
        />

        <View class="flex-row gap-1.5">
          <Each of={LEAD_OPTIONS} key={(mins) => String(mins)}>
            {(mins) => {
              const selected = () => props.state().reminder.leadMinutes === mins();
              return (
                <Button
                  selected={selected()}
                  hitSlop={{ top: 2, bottom: 2 }}
                  disabled={!enabled() || busy()}
                  onPress={() =>
                    void props.ctx.sendCommand({
                      type: "save_reminder",
                      reminder: { ...props.state().reminder, leadMinutes: mins() },
                    })
                  }
                  class={
                    selected()
                      ? "flex-1 min-h-10 rounded-xl border border-ring bg-accent items-center justify-center transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      : "flex-1 min-h-10 rounded-xl border border-transparent bg-muted items-center justify-center hover:bg-accent/60 transition-colors duration-150 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <Text class={selected() ? "text-foreground text-xs font-semibold" : "text-muted-foreground text-xs font-medium"}>
                    {mins()} {textByLocale(locale(), "分", "m")}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        <View class="border-t border-border pt-1 gap-0.5">
          <SwitchRow
            testID="calendar-meetings-only-switch"
            variant="flat"
            showDivider={false}
            label={textByLocale(locale(), "仅提醒会议", "Meetings only")}
            checked={Boolean(props.state().reminder.meetingsOnly)}
            disabled={!enabled() || busy() || !props.state().reminder.enabled}
            onChange={(next) =>
              void props.ctx.sendCommand({
                type: "save_reminder",
                reminder: { ...props.state().reminder, meetingsOnly: next },
              })
            }
          />
          <SwitchRow
            testID="calendar-include-allday-switch"
            variant="flat"
            showDivider={false}
            label={textByLocale(locale(), "包含全天日程", "Include all-day events")}
            checked={Boolean(props.state().reminder.includeAllDay)}
            disabled={!enabled() || busy() || !props.state().reminder.enabled}
            onChange={(next) =>
              void props.ctx.sendCommand({
                type: "save_reminder",
                reminder: { ...props.state().reminder, includeAllDay: next },
              })
            }
          />
        </View>

        <If when={Boolean(props.state().lastReminder)}>
          <View class="rounded-xl border border-border bg-muted p-2.5 gap-0.5">
            <Text class="text-muted-foreground text-xs">
              {textByLocale(locale(), "最近提醒：", "Last reminder: ")}
              {props.state().lastReminder?.title}
              {props.state().lastReminder?.skippedReason === "quiet_hours"
                ? textByLocale(locale(), "（勿扰时段静默展示）", " (shown silently in Quiet Hours)")
                : props.state().lastReminder?.state === "retrying"
                  ? textByLocale(
                      locale(),
                      `（待重试 ${props.state().lastReminder?.attempt ?? 1}）`,
                      ` (retrying #${props.state().lastReminder?.attempt ?? 1})`,
                    )
                  : props.state().lastReminder?.skippedReason === "os_notification_failed"
                    ? textByLocale(locale(), "（系统通知未送达）", " (OS notification failed)")
                    : ""}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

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
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-sm font-semibold" role="header">
              {textByLocale(locale(), "全屏日历舞台", "Calendar Stage")}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {textByLocale(
                locale(),
                "桌面陪伴态同屏展示今日与未来 7 天聚合议程",
                "Show aggregated agenda alongside LOOI on the main stage",
              )}
            </Text>
          </View>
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
      <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
        <Text class="text-foreground text-sm font-semibold" role="header">
          {textByLocale(locale(), "会前语音提醒", "Pre-Meeting Voice Reminder")}
        </Text>
        <View class="gap-1.5">
          <SwitchRow
            label={textByLocale(locale(), "会前自动播报提醒", "Speak upcoming reminders")}
            checked={props.state().reminder.enabled}
            disabled={!enabled() || busy()}
            onChange={(next) =>
              void props.ctx.sendCommand({
                type: "save_reminder",
                reminder: { ...props.state().reminder, enabled: next },
              })
            }
          />
          <Text class="text-muted-foreground text-xs">
            {textByLocale(
              locale(),
              "自动遵守全局勿扰时段设置",
              "Automatically respects global Quiet Hours",
            )}
          </Text>
        </View>

        <View class="gap-1.5">
          <Text class="text-muted-foreground text-xs font-medium">
            {textByLocale(locale(), "提前提醒时间", "Lead Time")}
          </Text>
          <View class="flex-row gap-2">
            <Each of={LEAD_OPTIONS} key={(mins) => String(mins)}>
              {(mins) => {
                const selected = () => props.state().reminder.leadMinutes === mins();
                return (
                  <Button
                    disabled={!enabled() || busy()}
                    onPress={() =>
                      void props.ctx.sendCommand({
                        type: "save_reminder",
                        reminder: { ...props.state().reminder, leadMinutes: mins() },
                      })
                    }
                    class={
                      selected()
                        ? "flex-1 min-h-11 rounded-xl bg-primary items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                        : "flex-1 min-h-11 rounded-xl border border-border bg-muted items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                    }
                  >
                    <Text class={selected() ? "text-primary-foreground text-xs font-semibold" : "text-foreground text-xs font-medium"}>
                      {mins()} {textByLocale(locale(), "分", "m")}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        <If when={Boolean(props.state().lastReminder)}>
          <View class="rounded-xl border border-border bg-muted p-2.5 gap-0.5">
            <Text class="text-muted-foreground text-xs">
              {textByLocale(locale(), "最近提醒：", "Last reminder: ")}
              {props.state().lastReminder?.title}
              {props.state().lastReminder?.skippedReason === "quiet_hours"
                ? textByLocale(locale(), "（勿扰时段静默跳过）", " (skipped in Quiet Hours)")
                : ""}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

import { Clipboard, effect, keyboardFrame, openUrl, reduceMotion, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Dialog } from "nsh/base";
import { ActionButton, SelectField, TextField } from "../../../ui/Controls";
import { QrCodeCanvas } from "../../../ui/QrCodeCanvas";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  CalDavPresetId,
  CalendarPluginCommand,
  CalendarPluginState,
  CalendarSourceConfigInput,
  CalendarSourceKind,
  CalendarSourceSummary,
  FeishuCalendarAuthMode,
  FeishuCalendarDomain,
} from "../contracts";
import { CALDAV_UI_PRESETS, textByLocale } from "./copy";

const KIND_OPTIONS: readonly CalendarSourceKind[] = ["system", "google", "feishu", "caldav", "ics"];

export function SourceEditorDialog(props: {
  ctx: PluginViewContext<CalendarPluginState, CalendarPluginCommand>;
  open: () => boolean;
  editing: () => CalendarSourceSummary | null;
  state: () => CalendarPluginState;
  onClose: () => void;
}) {
  const locale = () => props.ctx.locale();
  const wide = () => windowSize().width >= 600;
  const kind = signal<CalendarSourceKind>("google");
  const label = signal("");
  const googleClientId = signal("");
  const googleClientSecret = signal("");
  const feishuAuthMode = signal<FeishuCalendarAuthMode>("feishu_plugin");
  const feishuDomain = signal<FeishuCalendarDomain>("feishu");
  const feishuAppId = signal("");
  const feishuAppSecret = signal("");
  const caldavPreset = signal<CalDavPresetId>("icloud");
  const caldavUrl = signal("https://caldav.icloud.com");
  const caldavUser = signal("");
  const caldavPass = signal("");
  const icsUrl = signal("");
  const callbackInput = signal("");
  const oauthSourceId = signal<string | undefined>(undefined);
  const openUrlError = signal<string | undefined>(undefined);

  effect(() => {
    if (!props.open()) return;
    const src = props.editing();
    callbackInput.set("");
    openUrlError.set(undefined);
    oauthSourceId.set(src?.id);
    if (src) {
      kind.set(src.provider);
      label.set(src.label);
      googleClientId.set(src.googleClientId ?? "");
      googleClientSecret.set("");
      feishuAuthMode.set(src.feishuAuthMode ?? "feishu_plugin");
      feishuDomain.set(src.feishuDomain ?? "feishu");
      feishuAppId.set(src.feishuAppId ?? "");
      feishuAppSecret.set("");
      caldavPreset.set(src.caldavPreset ?? "icloud");
      caldavUrl.set(src.caldavServerUrl ?? "https://caldav.icloud.com");
      caldavUser.set(src.caldavUsername ?? "");
      caldavPass.set("");
      icsUrl.set(src.icsUrl ?? "");
    } else {
      kind.set("google");
      label.set("");
      googleClientId.set("");
      googleClientSecret.set("");
      feishuAuthMode.set(props.state().feishuConnectorAvailable ? "feishu_plugin" : "standalone");
      feishuDomain.set(props.state().feishuConnectorDomain ?? "feishu");
      feishuAppId.set("");
      feishuAppSecret.set("");
      caldavPreset.set("icloud");
      caldavUrl.set("https://caldav.icloud.com");
      caldavUser.set("");
      caldavPass.set("");
      icsUrl.set("");
    }
  });

  const buildInput = (): CalendarSourceConfigInput => {
    const id = props.editing()?.id;
    switch (kind()) {
      case "system":
        return { provider: "system", ...(id ? { id } : {}), label: label() || "系统日历" };
      case "google":
        return {
          provider: "google",
          ...(id ? { id } : {}),
          label: label() || "Google Calendar",
          clientId: googleClientId(),
          ...(googleClientSecret().trim() ? { clientSecret: googleClientSecret() } : {}),
        };
      case "feishu":
        return {
          provider: "feishu",
          ...(id ? { id } : {}),
          label: label() || "飞书日历",
          authMode: feishuAuthMode(),
          domain: feishuDomain(),
          ...(feishuAuthMode() === "standalone" ? { appId: feishuAppId() } : {}),
          ...(feishuAuthMode() === "standalone" && feishuAppSecret().trim()
            ? { appSecret: feishuAppSecret() }
            : {}),
        };
      case "caldav":
        return {
          provider: "caldav",
          ...(id ? { id } : {}),
          label: label() || "CalDAV",
          preset: caldavPreset(),
          serverUrl: caldavUrl(),
          username: caldavUser(),
          ...(caldavPass().trim() ? { password: caldavPass() } : {}),
        };
      case "ics":
        return {
          provider: "ics",
          ...(id ? { id } : {}),
          label: label() || "ICS 订阅",
          url: icsUrl(),
        };
    }
  };

  const handleSave = async (startOAuth = false) => {
    openUrlError.set(undefined);
    const nextState = await props.ctx.sendCommand<CalendarPluginState>({ type: "upsert_source", source: buildInput() });
    if (!nextState) return;
    if (startOAuth) {
      const target = props.editing()?.id
        ? nextState.sources.find((s) => s.id === props.editing()!.id)
        : nextState.sources[nextState.sources.length - 1];
      if (target) {
        oauthSourceId.set(target.id);
        await props.ctx.sendCommand({ type: "begin_oauth", sourceId: target.id });
        return;
      }
    }
    props.onClose();
  };

  const oauth = () => props.state().oauthSession;
  const activeOAuthForThis = () => {
    const o = oauth();
    if (!o || o.status === "cancelled") return undefined;
    const targetId = props.editing()?.id ?? oauthSourceId();
    if (!targetId || o.sourceId !== targetId) return undefined;
    if (o.provider !== kind()) return undefined;
    return o;
  };

  return (
    <Dialog
      open={props.open()}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="fullScreen"
      onOpenChange={(ev) => {
        if (!ev.open) props.onClose();
      }}
      class="m-auto rounded-3xl border border-border bg-popover"
      backdropClass="bg-backdrop"
      style={{
        width: Math.min(wide() ? 700 : 520, windowSize().width - 32),
        height: Math.max(180, Math.min(365, windowSize().height - keyboardFrame().height - 20)),
        marginBottom: keyboardFrame().height,
        padding: 16,
      }}
    >
      <View class="flex-1 min-h-0 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-base font-bold" role="header">
            {props.editing()
              ? textByLocale(locale(), "配置日历源", "Configure Source")
              : textByLocale(locale(), "添加日历源", "Add Calendar Source")}
          </Text>
          <Button onPress={props.onClose} class="min-h-11 px-3 rounded-xl items-center justify-center">
            <Text class="text-muted-foreground text-xs font-medium">
              {textByLocale(locale(), "关闭", "Close")}
            </Text>
          </Button>
        </View>

        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pr-1">
          <If when={!props.editing()}>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={KIND_OPTIONS} key={(k) => k}>
                {(k) => {
                  const selected = () => kind() === k();
                  return (
                    <Button
                      disabled={props.ctx.busy()}
                      onPress={() => kind.set(k())}
                      class={
                        selected()
                          ? "min-h-11 px-3 rounded-xl bg-primary items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                          : "min-h-11 px-3 rounded-xl border border-border bg-muted items-center justify-center active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                      }
                    >
                      <Text class={selected() ? "text-primary-foreground text-xs font-semibold" : "text-foreground text-xs font-medium"}>
                        {k() === "system" ? textByLocale(locale(), "系统", "System")
                          : k() === "google" ? "Google"
                          : k() === "feishu" ? textByLocale(locale(), "飞书", "Feishu")
                          : k() === "caldav" ? "CalDAV" : "ICS"}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>

          <TextField
            compact
            label={textByLocale(locale(), "显示名称", "Label")}
            placeholder={textByLocale(locale(), "例如：工作日历", "e.g. Work Calendar")}
            value={label()}
            onChange={(v) => label.set(v)}
          />

          <If when={kind() === "system"}>
            <View class="rounded-xl border border-border bg-muted p-3 gap-2">
              <Text class="text-foreground text-xs">
                {textByLocale(locale(), "当前系统日历权限：", "System calendar permission: ")}
                {props.state().systemPermission}
              </Text>
              <ActionButton
                compact
                label={textByLocale(locale(), "申请系统日历访问权限", "Request OS Calendar Access")}
                onPress={() => void props.ctx.sendCommand({ type: "request_system_permission" })}
              />
            </View>
          </If>

          <If when={kind() === "google"}>
            <View class="gap-2.5">
              <TextField
                compact
                mono
                label="Google OAuth Client ID"
                placeholder="xxx.apps.googleusercontent.com"
                value={googleClientId()}
                onChange={(v) => googleClientId.set(v)}
              />
              <TextField
                compact
                mono
                masked
                label={textByLocale(locale(), "Client Secret（可选）", "Client Secret (optional)")}
                placeholder={props.editing()?.googleHasClientSecret ? "•••••••• (已保存)" : "Optional"}
                value={googleClientSecret()}
                onChange={(v) => googleClientSecret.set(v)}
              />
            </View>
          </If>

          <If when={kind() === "feishu"}>
            <View class="gap-2.5">
              <SelectField<FeishuCalendarAuthMode>
                compact
                label={textByLocale(locale(), "应用身份来源", "Feishu App Source")}
                value={feishuAuthMode()}
                onChange={(v) => feishuAuthMode.set(v)}
                items={[
                  {
                    value: "feishu_plugin",
                    title: props.state().feishuConnectorAvailable
                      ? textByLocale(
                          locale(),
                          `复用飞书连接器 (${props.state().feishuConnectorAppId ?? ""})`,
                          `Reuse Feishu Connector (${props.state().feishuConnectorAppId ?? ""})`,
                        )
                      : textByLocale(locale(), "复用飞书连接器（未配置）", "Reuse Feishu Connector (not configured)"),
                  },
                  {
                    value: "standalone",
                    title: textByLocale(locale(), "独立配置飞书应用", "Standalone Feishu App"),
                  },
                ]}
              />
              <If when={feishuAuthMode() === "standalone"}>
                <View class="gap-2">
                  <SelectField<FeishuCalendarDomain>
                    compact
                    label={textByLocale(locale(), "服务区", "Region")}
                    value={feishuDomain()}
                    onChange={(v) => feishuDomain.set(v)}
                    items={[
                      { value: "feishu", title: "飞书 (feishu.cn)" },
                      { value: "lark", title: "Lark (larksuite.com)" },
                    ]}
                  />
                  <TextField compact mono label="App ID" placeholder="cli_..." value={feishuAppId()} onChange={(v) => feishuAppId.set(v)} />
                  <TextField
                    compact
                    mono
                    masked
                    label="App Secret"
                    placeholder={props.editing()?.feishuHasAppSecret ? "•••••••• (已保存)" : "App Secret"}
                    value={feishuAppSecret()}
                    onChange={(v) => feishuAppSecret.set(v)}
                  />
                </View>
              </If>
            </View>
          </If>

          <If when={kind() === "caldav"}>
            <View class="gap-2">
              <SelectField<CalDavPresetId>
                compact
                label={textByLocale(locale(), "服务商预设", "CalDAV Provider")}
                value={caldavPreset()}
                onChange={(preset) => {
                  caldavPreset.set(preset);
                  const found = CALDAV_UI_PRESETS.find((p) => p.id === preset);
                  if (found?.defaultUrl) caldavUrl.set(found.defaultUrl);
                }}
                items={CALDAV_UI_PRESETS.map((p) => ({
                  value: p.id,
                  title: locale() === "en-US" ? p.labelEn : p.labelZh,
                }))}
              />
              <TextField compact mono label={textByLocale(locale(), "服务器地址", "Server URL")} value={caldavUrl()} onChange={(v) => caldavUrl.set(v)} />
              <TextField compact label={textByLocale(locale(), "用户名 / 邮箱", "Username / Email")} value={caldavUser()} onChange={(v) => caldavUser.set(v)} />
              <TextField
                compact
                masked
                label={textByLocale(locale(), "应用专用密码", "App-Specific Password")}
                placeholder={props.editing()?.caldavHasPassword ? "•••••••• (已保存)" : "Password"}
                value={caldavPass()}
                onChange={(v) => caldavPass.set(v)}
              />
            </View>
          </If>

          <If when={kind() === "ics"}>
            <TextField
              compact
              mono
              label={textByLocale(locale(), "订阅链接（https / webcal）", "Feed URL (https / webcal)")}
              placeholder="webcal://..."
              value={icsUrl()}
              onChange={(v) => icsUrl.set(v)}
            />
          </If>

          {/* OAuth Authorization Section */}
          <If when={Boolean(activeOAuthForThis())}>
            <View class="rounded-xl border border-border bg-muted p-3 gap-2.5">
              <Text class="text-foreground text-xs font-semibold">
                {activeOAuthForThis()?.status === "succeeded"
                  ? textByLocale(locale(), "授权已完成", "Authorization Succeeded")
                  : textByLocale(locale(), "完成 OAuth 用户授权", "Complete OAuth Authorization")}
              </Text>
              <If
                when={
                  activeOAuthForThis()?.status === "pending" ||
                  activeOAuthForThis()?.status === "exchanging"
                }
              >
                <View class="flex-row items-center gap-3">
                  <QrCodeCanvas value={activeOAuthForThis()?.authorizeUrl ?? ""} size={96} locale={locale()} />
                  <View class="flex-1 min-w-0 gap-2">
                    <Text class="text-muted-foreground text-xs">
                      {textByLocale(
                        locale(),
                        "点击打开浏览器或扫码授权；若切换应用导致回环断开，可粘贴回调链接或授权码完成。",
                        "Open browser or scan QR; paste callback URL/code below if mobile OS suspends loopback.",
                      )}
                    </Text>
                    <View class="flex-row flex-wrap gap-2">
                      <ActionButton
                        compact
                        disabled={props.ctx.busy()}
                        label={textByLocale(locale(), "打开授权页", "Open Auth Page")}
                        onPress={async () => {
                          const url = activeOAuthForThis()?.authorizeUrl;
                          if (!url) return;
                          openUrlError.set(undefined);
                          try {
                            const r = await openUrl(url);
                            if (r && typeof r === "object" && "opened" in r && !r.opened) {
                              openUrlError.set(
                                String(
                                  (r as { reason?: string }).reason ??
                                    textByLocale(locale(), "无法打开浏览器，请扫码或复制链接授权", "Unable to open browser; scan QR or copy URL."),
                                ),
                              );
                            }
                          } catch (err) {
                            openUrlError.set(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      />
                      <ActionButton
                        compact
                        label={textByLocale(locale(), "复制链接", "Copy URL")}
                        onPress={() => {
                          const url = activeOAuthForThis()?.authorizeUrl;
                          if (url) void Clipboard.writeText(url);
                        }}
                      />
                      <ActionButton
                        compact
                        disabled={props.ctx.busy()}
                        label={textByLocale(locale(), "取消授权", "Cancel Auth")}
                        onPress={() => void props.ctx.sendCommand({ type: "cancel_oauth" })}
                      />
                    </View>
                  </View>
                </View>
                <View class="flex-row items-end gap-2">
                  <View class="flex-1 min-w-0">
                    <TextField
                      compact
                      mono
                      label={textByLocale(locale(), "粘贴回调链接或授权码", "Paste Callback URL or Code")}
                      placeholder="http://127.0.0.1:.../oauth/callback?code=... 或 code"
                      value={callbackInput()}
                      onChange={(v) => callbackInput.set(v)}
                    />
                  </View>
                  <ActionButton
                    compact
                    disabled={props.ctx.busy()}
                    label={textByLocale(locale(), "提交", "Submit")}
                    onPress={() => {
                      const sessionId = activeOAuthForThis()?.sessionId;
                      if (sessionId) {
                        void props.ctx.sendCommand({
                          type: "submit_oauth_callback",
                          sessionId,
                          rawInput: callbackInput(),
                        });
                      }
                    }}
                  />
                </View>
              </If>
              <If when={Boolean(activeOAuthForThis()?.error)}>
                <Text class="text-destructive text-xs">
                  [{activeOAuthForThis()?.error?.code}] {activeOAuthForThis()?.error?.reason}
                </Text>
              </If>
            </View>
          </If>
        </Scroll>

        <If when={Boolean(props.ctx.uiError() || openUrlError())}>
          <View class="rounded-xl border border-destructive bg-card px-3 py-2">
            <Text class="text-destructive text-xs">{props.ctx.uiError() || openUrlError()}</Text>
          </View>
        </If>

        <View class="flex-row justify-end gap-2 pt-1 border-t border-border">
          <If when={kind() === "google" || kind() === "feishu"}>
            <ActionButton
              compact
              disabled={props.ctx.busy()}
              label={textByLocale(locale(), "保存并发起授权", "Save & Authorize")}
              onPress={() => void handleSave(true)}
            />
          </If>
          <ActionButton
            compact
            kind="primary"
            disabled={props.ctx.busy()}
            label={textByLocale(locale(), "保存配置", "Save")}
            onPress={() => void handleSave(false)}
          />
        </View>
      </View>
    </Dialog>
  );
}

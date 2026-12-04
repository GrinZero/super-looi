import {
  Clipboard,
  effect,
  openUrl,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
} from "nsh";
import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "nsh/base";
import { formatDate, t } from "../../../i18n";
import {
  ActionButton,
  IconButton,
  LoadingIndicator,
  SelectField,
  SwitchRow,
  TextField,
} from "../../../ui/Controls";
import { QrCodeCanvas } from "../../../ui/QrCodeCanvas";
import { formatCliDownloadProgress } from "../../../ui/plugins/cli-progress";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  buildFeishuAppLinkUrl,
  type FeishuDomain,
  type FeishuPluginCommand,
  type FeishuPluginState,
  type FeishuRecentMessage,
} from "../contracts";

function formatRecentChatLabel(item: FeishuRecentMessage): string {
  if (item.chatType === "p2p") {
    return t("feishuChatTypeP2p");
  }
  if (item.chatType === "group") {
    return item.chatName?.trim() || t("feishuChatTypeGroup");
  }
  return item.chatName?.trim() || t("feishuChatTypeUnknown");
}

export function FeishuSettingsView(props: {
  ctx: PluginViewContext<FeishuPluginState, FeishuPluginCommand>;
}) {
  const domain = signal<FeishuDomain>("feishu");
  const appId = signal("");
  const appSecret = signal("");
  const manualExpanded = signal(false);
  const qrLinkCopied = signal(false);
  const alertEnabled = signal(true);
  const alertPrompt = signal("");
  const testText = signal("");

  const wide = () => windowSize().width >= 600;
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();

  let syncedCredsKey = "";
  let syncedSwitchedDomainKey = "";
  let syncedVoiceAlertKey = "";
  effect(() => {
    const st = state();
    if (!st) return;

    const nextCredsKey = JSON.stringify([
      props.ctx.pluginId,
      st.domain,
      st.appId,
      st.hasAppSecret,
    ]);
    if (syncedCredsKey !== nextCredsKey) {
      syncedCredsKey = nextCredsKey;
      domain.set(st.domain === "lark" ? "lark" : "feishu");
      appId.set(st.appId ?? "");
    }

    if (st.registration?.switchedDomain) {
      const nextSwitchKey = `${props.ctx.pluginId}:${st.registration.domain}`;
      if (syncedSwitchedDomainKey !== nextSwitchKey) {
        syncedSwitchedDomainKey = nextSwitchKey;
        domain.set(st.registration.domain === "lark" ? "lark" : "feishu");
      }
    } else {
      syncedSwitchedDomainKey = "";
    }

    const nextVoiceKey = JSON.stringify([
      props.ctx.pluginId,
      st.voiceAlert?.enabled,
      st.voiceAlert?.prompt,
    ]);
    if (syncedVoiceAlertKey !== nextVoiceKey) {
      syncedVoiceAlertKey = nextVoiceKey;
      alertEnabled.set(st.voiceAlert?.enabled ?? true);
      alertPrompt.set(st.voiceAlert?.prompt ?? "");
    }
  });

  effect(() => {
    if (!qrLinkCopied()) return;
    const timer = setTimeout(() => qrLinkCopied.set(false), 1800);
    return () => clearTimeout(timer);
  });

  const connState = () => state()?.connectionState ?? "unconfigured";
  const hasSecret = () => Boolean(state()?.hasAppSecret);
  const configured = () => Boolean(state()?.appId) && hasSecret();
  const reg = () => state()?.registration;
  const regStatus = () => reg()?.status ?? "idle";
  const isRegInFlight = () => regStatus() === "starting" || regStatus() === "pending";
  const isRegTerminalError = () =>
    regStatus() === "error" || regStatus() === "expired" || regStatus() === "denied";

  const statusDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    switch (connState()) {
      case "connected":
        return "w-2 h-2 rounded-full bg-verified";
      case "connecting":
      case "reconnecting":
        return "w-2 h-2 rounded-full bg-warning";
      case "error":
        return "w-2 h-2 rounded-full bg-destructive";
      case "unconfigured":
      case "stopped":
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };

  const statusLabel = () => {
    if (!enabled()) return t("pluginDisabled");
    switch (connState()) {
      case "connected":
        return t("feishuStateConnected");
      case "connecting":
        return t("feishuStateConnecting");
      case "reconnecting":
        return t("feishuStateReconnecting");
      case "error":
        return t("feishuStateError");
      case "stopped":
        return t("feishuStateStopped");
      case "unconfigured":
      default:
        return t("feishuStateUnconfigured");
    }
  };

  const diagnosticError = () => {
    const uiErr = props.ctx.uiError();
    if (uiErr) return uiErr;
    const failure = props.ctx.lastError();
    if (failure) {
      return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
    }
    return "";
  };

  const cliStatus = () => state()?.cliStatus ?? "pending";
  const cliDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    switch (cliStatus()) {
      case "ready":
        return "w-2 h-2 rounded-full bg-verified";
      case "installing":
        return "w-2 h-2 rounded-full bg-warning";
      case "error":
        return "w-2 h-2 rounded-full bg-destructive";
      case "pending":
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };
  const cliLabel = () => {
    switch (cliStatus()) {
      case "ready":
        return t("feishuCliReady");
      case "installing":
        return t("feishuCliInstalling");
      case "error":
        return t("feishuCliError");
      case "pending":
      default:
        return t("feishuCliPending");
    }
  };

  const showTopDiagnosticError = () => {
    const uiErr = props.ctx.uiError();
    if (uiErr) {
      if (uiErr.includes("feishu.cli.")) return false;
      return !(isRegTerminalError() && uiErr.includes("feishu.registration"));
    }
    const failure = props.ctx.lastError();
    if (!failure || failure.stage.startsWith("feishu.cli.")) return false;
    return !(isRegTerminalError() && failure.stage.startsWith("feishu.registration"));
  };

  const qrErrorText = () => {
    const cur = reg();
    if (!cur) return "";
    if (cur.status === "expired") {
      return cur.error
        ? `${t("feishuQrExpired")} [stage=${cur.error.stage}${cur.error.code === undefined ? "" : ` code=${cur.error.code}`}]`
        : t("feishuQrExpired");
    }
    if (cur.status === "denied") {
      return cur.error
        ? `${t("feishuQrDenied")} [stage=${cur.error.stage}${cur.error.code === undefined ? "" : ` code=${cur.error.code}`}]`
        : t("feishuQrDenied");
    }
    if (cur.error) {
      return `[stage=${cur.error.stage}${cur.error.code === undefined ? "" : ` code=${cur.error.code}`}] ${cur.error.reason}`;
    }
    return t("feishuQrError");
  };

  const waitingStatusText = () => {
    const cur = reg();
    if (cur?.switchedDomain) {
      return cur.domain === "lark"
        ? t("feishuQrSwitchedToLark")
        : t("feishuQrSwitchedToFeishu");
    }
    return activeRegDomain() === "lark"
      ? t("feishuQrWaitingScanLark")
      : t("feishuQrWaitingScan");
  };

  const activeRegDomain = (): FeishuDomain =>
    reg()?.domain === "lark" ? "lark" : "feishu";

  const qrAppLinkUrl = () =>
    buildFeishuAppLinkUrl(reg()?.qrCodeUrl ?? "", activeRegDomain());

  const handleOpenQrUrl = (rawUrl: string) => {
    const url = rawUrl.trim();
    if (!url) return;
    void openUrl(url)
      .then(({ opened }) => {
        if (!opened) {
          props.ctx.notify(`openUrl ${url}: ${t("linkNoHandler")}`);
        }
      })
      .catch((cause) => {
        const code =
          cause && typeof cause === "object" && "code" in cause
            ? ` [${String((cause as { code?: unknown }).code)}]`
            : "";
        props.ctx.notify(
          `openUrl${code} ${url}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      });
  };

  const handleBeginRegistration = () => {
    qrLinkCopied.set(false);
    void props.ctx.sendCommand({
      type: "begin_registration",
      domain: domain(),
    });
  };

  const recentFeed = () => {
    const list = state()?.recentMessages ?? [];
    return [...list].slice(-10).reverse();
  };

  return (
    <View
      class={
        wide()
          ? "flex-1 min-h-0 flex-row gap-3.5"
          : "flex-1 min-h-0 gap-3"
      }
    >
      {/* Left Column: Connection Status + One-Click QR Binding + Collapsible Manual Config */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3 gap-2.5">
          {/* Connection Status Header */}
          <View class="gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuConnectionSection")}
            </Text>

            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                <View class="w-10 h-10 rounded-xl bg-muted border border-border items-center justify-center shrink-0">
                  <PluginVectorIcon name="message" tone="foreground" size={18} />
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text
                    class="text-foreground text-sm font-semibold"
                    style={{ numberOfLines: 1 }}
                  >
                    {state()?.botName || props.ctx.manifest().name[props.ctx.locale()]}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <View class={statusDotClass()} />
                    <Text
                      testID="feishu-connection-state"
                      class="text-muted-foreground text-xs font-medium"
                      style={{ numberOfLines: 1 }}
                    >
                      {statusLabel()}
                    </Text>
                    <If when={(state()?.pendingBotTasks ?? 0) > 0}>
                      <Text class="text-warning text-xs font-medium">
                        · {t("feishuPendingTasks")} {state()?.pendingBotTasks}
                      </Text>
                    </If>
                  </View>
                  <If when={configured()}>
                    <Text
                      testID="feishu-configured-summary"
                      class="text-muted-foreground text-xs font-mono"
                      style={{ numberOfLines: 1 }}
                    >
                      {state()?.appId} ·{" "}
                      {state()?.domain === "lark" ? "Lark" : "Feishu"}
                    </Text>
                  </If>
                </View>
              </View>
            </View>

            <If when={configured() || hasSecret()}>
              <View class="flex-row flex-wrap items-center gap-2">
                <ActionButton
                  testID="feishu-test-connection"
                  compact
                  label={t("feishuTestConnection")}
                  disabled={busy() || !enabled() || !configured()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "test_connection" });
                  }}
                />

                <ActionButton
                  testID="feishu-group-permission"
                  compact
                  label={props.ctx.locale() === "zh-CN" ? "检查群消息权限" : "Check group access"}
                  disabled={busy() || !enabled() || !configured()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "check_group_message_permission" }).then(result => {
                      if (result && !props.ctx.uiError()) props.ctx.notify(props.ctx.locale() === "zh-CN"
                        ? "群消息读取权限已开通" : "Group message access is enabled");
                    });
                  }}
                />
                <ActionButton
                  testID="feishu-reconnect"
                  compact
                  label={t("feishuReconnect")}
                  disabled={busy() || !enabled() || !configured()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "reconnect" });
                  }}
                />

                <ActionButton
                  testID="feishu-clear-credentials"
                  compact
                  kind="danger"
                  label={t("feishuClearCredentials")}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx
                      .sendCommand({ type: "clear_credentials" })
                      .then((res) => {
                        if (res && !props.ctx.uiError()) {
                          appId.set("");
                          appSecret.set("");
                          props.ctx.notify(t("feishuCredentialsCleared"));
                        }
                      });
                  }}
                />
              </View>
            </If>

            <If when={showTopDiagnosticError()}>
              <Scroll class="max-h-24 rounded-xl bg-muted border border-destructive px-3 py-2">
                <Text testID="feishu-error" class="text-destructive text-xs font-mono" selectable>
                  {diagnosticError()}
                </Text>
              </Scroll>
            </If>

            <If when={Boolean(state()?.lastTestResult)}>
              <View class="rounded-xl bg-muted border border-border px-3 py-2">
                <Text
                  testID="feishu-last-test-result"
                  class={
                    state()?.lastTestResult?.ok
                      ? "text-verified text-xs font-medium"
                      : "text-destructive text-xs font-mono"
                  }
                >
                  {state()?.lastTestResult?.message}
                </Text>
              </View>
            </If>

            {/* lark-cli & Guest Environment Card */}
            <View class="rounded-xl bg-muted border border-border p-3 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <View class={cliDotClass()} />
                    <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                      {t("feishuCliSection")}
                    </Text>
                  </View>
                  <Text
                    testID="feishu-cli-status"
                    class={
                      cliStatus() === "ready"
                        ? "text-verified text-xs font-medium"
                        : cliStatus() === "error"
                          ? "text-destructive text-xs font-medium"
                          : "text-muted-foreground text-xs"
                    }
                    style={{ numberOfLines: 1 }}
                  >
                    {cliLabel()}
                    {state()?.cliVersion ? ` · v${state()!.cliVersion}` : ""}
                  </Text>
                </View>
                <ActionButton
                  testID="feishu-reinstall-cli"
                  compact
                  kind={cliStatus() === "error" ? "primary" : undefined}
                  label={t(cliStatus() === "error" ? "feishuReinstallCli" : "feishuSyncCli")}
                  disabled={busy() || !enabled() || cliStatus() === "installing"}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "reinstall_cli" });
                  }}
                />
              </View>

              <If when={cliStatus() === "installing"}>
                <LoadingIndicator
                  inline
                  label={formatCliDownloadProgress(
                    state()?.cliProgress,
                    props.ctx.locale(),
                    t("feishuCliInstalling"),
                  )}
                />
              </If>

              <If when={Boolean(state()?.cliError)}>
                <Scroll class="max-h-28 rounded-lg border border-destructive bg-card p-2">
                  <Text testID="feishu-cli-error" class="text-destructive text-xs font-mono">
                    {`[stage=${state()?.cliError?.stage}${state()?.cliError?.code === undefined ? "" : ` code=${state()?.cliError?.code}`}] ${state()?.cliError?.reason}`}
                  </Text>
                </Scroll>
              </If>
            </View>
          </View>

          <View class="h-px bg-border" />

          {/* Primary Onboarding: One-Click QR Binding */}
          <View class="gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuQrBindSection")}
            </Text>

            <SelectField<FeishuDomain>
              testID="feishu-domain-select"
              compact
              label={t("feishuDomainLabel")}
              value={domain()}
              disabled={busy() || !enabled() || isRegInFlight()}
              items={[
                { value: "feishu", title: t("feishuDomainCn") },
                { value: "lark", title: t("feishuDomainLark") },
              ]}
              onChange={(value) => domain.set(value)}
            />

            <If when={regStatus() === "idle" || regStatus() === "succeeded"}>
              <Text class="text-muted-foreground text-xs">
                {t("feishuQrBindHint")}
              </Text>

              <If when={regStatus() === "succeeded"}>
                <View class="rounded-xl bg-muted border border-border px-3 py-2">
                  <Text
                    testID="feishu-qr-succeeded"
                    class="text-verified text-xs font-medium"
                  >
                    {t("feishuQrSucceeded")}
                  </Text>
                </View>
              </If>

              <View class="flex-row flex-wrap items-center gap-2">
                <ActionButton
                  testID="feishu-qr-bind-start"
                  compact
                  kind={configured() ? "quiet" : "primary"}
                  label={
                    configured()
                      ? t("feishuQrRebind")
                      : domain() === "lark"
                        ? t("feishuQrBindStartLark")
                        : t("feishuQrBindStartFeishu")
                  }
                  disabled={busy() || !enabled()}
                  onPress={handleBeginRegistration}
                />
              </View>
            </If>

            <If when={regStatus() === "starting"}>
              <View class="rounded-xl bg-muted border border-border px-3 py-3">
                <LoadingIndicator
                  testID="feishu-qr-starting"
                  inline
                  label={t("feishuQrStarting")}
                />
              </View>
            </If>

            <If when={regStatus() === "pending" && Boolean(reg()?.qrCodeUrl)}>
              <View class="rounded-xl bg-muted border border-border p-3 gap-2.5">
                <LoadingIndicator
                  testID="feishu-qr-waiting"
                  inline
                  label={waitingStatusText()}
                />

                <View class="flex-row items-start gap-3">
                  <QrCodeCanvas
                    testID="feishu-bind-qr"
                    value={qrAppLinkUrl()}
                    copyValue={reg()?.qrCodeUrl ?? ""}
                    size={132}
                    label={t("feishuQrDialogTitle")}
                    description={t("feishuQrDialogDesc")}
                    emptyLabel={t("feishuQrStarting")}
                    openUrlLabel={
                      activeRegDomain() === "lark"
                        ? t("feishuQrOpenInLark")
                        : t("feishuQrOpenInApp")
                    }
                    onOpenUrl={handleOpenQrUrl}
                    locale={props.ctx.locale()}
                    surface="card"
                    onNotify={(msg) => props.ctx.notify(msg)}
                  />

                  <View class="flex-1 min-w-0 gap-2">
                    <Text class="text-muted-foreground text-xs">
                      {activeRegDomain() === "lark"
                        ? t("feishuQrScanHintLark")
                        : t("feishuQrScanHint")}
                    </Text>

                    <If when={Boolean(reg()?.userCode)}>
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-muted-foreground text-xs">
                          {t("feishuQrUserCodeLabel")}
                        </Text>
                        <Text
                          testID="feishu-qr-user-code"
                          class="text-foreground text-xs font-mono font-semibold"
                        >
                          {reg()?.userCode}
                        </Text>
                      </View>
                    </If>

                    <View class="flex-row flex-wrap items-center gap-2">
                      <ActionButton
                        testID="feishu-qr-open-url"
                        compact
                        kind="primary"
                        label={
                          activeRegDomain() === "lark"
                            ? t("feishuQrOpenInLark")
                            : t("feishuQrOpenInApp")
                        }
                        disabled={busy() || !enabled()}
                        onPress={() => handleOpenQrUrl(qrAppLinkUrl())}
                      />

                      <IconButton
                        icon={qrLinkCopied() ? "check" : "copy"}
                        kind="outline"
                        testID="feishu-qr-copy-url"
                        label={
                          qrLinkCopied()
                            ? t("feishuQrLinkCopied")
                            : t("feishuQrCopyLink")
                        }
                        disabled={busy() || !enabled()}
                        onPress={() => {
                          const url = reg()?.qrCodeUrl?.trim();
                          if (!url) return;
                          void Clipboard.writeText(url)
                            .then(() => {
                              qrLinkCopied.set(true);
                            })
                            .catch((err) => {
                              const detail =
                                err instanceof Error ? err.message : String(err);
                              const message = detail.includes("code=")
                                ? detail
                                : `[stage=feishu.qr.copy code=ERR_CLIPBOARD_WRITE] ${detail || "Clipboard write failed"}`;
                              qrLinkCopied.set(false);
                              props.ctx.notify(message);
                            });
                        }}
                      />

                      <ActionButton
                        testID="feishu-qr-cancel"
                        compact
                        label={t("feishuQrCancel")}
                        disabled={busy()}
                        onPress={() => {
                          qrLinkCopied.set(false);
                          void props.ctx.sendCommand({ type: "cancel_registration" });
                        }}
                      />
                    </View>
                  </View>
                </View>
              </View>
            </If>

            <If when={isRegTerminalError()}>
              <View class="gap-2">
                <View class="rounded-xl bg-muted border border-destructive px-3 py-2">
                  <Text
                    testID="feishu-qr-error"
                    class="text-destructive text-xs font-mono"
                  >
                    {qrErrorText()}
                  </Text>
                </View>

                <View class="flex-row flex-wrap items-center gap-2">
                  <ActionButton
                    testID="feishu-qr-retry"
                    compact
                    kind="primary"
                    label={t("feishuQrRetry")}
                    disabled={busy() || !enabled()}
                    onPress={handleBeginRegistration}
                  />
                  <ActionButton
                    testID="feishu-qr-dismiss"
                    compact
                    label={t("feishuQrCancel")}
                    disabled={busy()}
                    onPress={() => {
                      void props.ctx.sendCommand({ type: "cancel_registration" });
                    }}
                  />
                </View>
              </View>
            </If>
          </View>

          <View class="h-px bg-border" />

          {/* Collapsible Fallback: Manual App ID / App Secret */}
          <Accordion
            value={manualExpanded() ? ["manual"] : []}
            onChange={(event) => manualExpanded.set(event.value.includes("manual"))}
          >
            <AccordionItem value="manual">
              <AccordionHeader>
                <AccordionTrigger
                  testID="feishu-manual-toggle"
                  accessibilityLabel={t("feishuManualSectionTitle")}
                  class="min-h-11 rounded-xl px-2 -mx-2 py-1 flex-row items-center justify-between gap-2 hover:bg-muted active:bg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card transition-colors duration-150"
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-foreground text-sm font-bold">
                      {t("feishuManualSectionTitle")}
                    </Text>
                    <Text
                      class="text-muted-foreground text-xs"
                      style={{ numberOfLines: 1 }}
                    >
                      {t("feishuManualSectionHint")}
                    </Text>
                  </View>
                  <PluginVectorIcon
                    name={manualExpanded() ? "chevron_down" : "chevron_right"}
                    tone="muted"
                    size={16}
                  />
                </AccordionTrigger>
              </AccordionHeader>

              <AccordionPanel
                reveal={true}
                accessibilityLabel={t("feishuManualSectionTitle")}
              >
                <View class="gap-2.5 pt-2.5">
                  <TextField
                    testID="feishu-app-id"
                    compact
                    label={t("feishuAppIdLabel")}
                    value={appId()}
                    onChange={appId.set}
                    placeholder={t("feishuAppIdPlaceholder")}
                  />

                  <TextField
                    testID="feishu-app-secret"
                    compact
                    masked
                    label={t("feishuAppSecretLabel")}
                    value={appSecret()}
                    onChange={appSecret.set}
                    placeholder={
                      hasSecret()
                        ? t("feishuAppSecretSavedPlaceholder")
                        : t("feishuAppSecretPlaceholder")
                    }
                  />

                  <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
                    <ActionButton
                      testID="feishu-save-connect"
                      compact
                      kind="primary"
                      label={t("feishuSaveAndConnect")}
                      disabled={
                        busy() ||
                        !enabled() ||
                        !appId().trim() ||
                        (!appSecret().trim() && !hasSecret())
                      }
                      onPress={() => {
                        const nextSecret = appSecret().trim();
                        void props.ctx
                          .sendCommand({
                            type: "save_credentials",
                            domain: domain(),
                            appId: appId().trim(),
                            ...(nextSecret ? { appSecret: nextSecret } : {}),
                          })
                          .then((res) => {
                            if (res && !props.ctx.uiError()) {
                              appSecret.set("");
                            }
                          });
                      }}
                    />
                  </View>

                  <View class="gap-1.5 rounded-xl bg-muted border border-border p-3">
                    <Text class="text-foreground text-xs font-bold">
                      {t("feishuSetupGuideTitle")}
                    </Text>
                    <Text class="text-muted-foreground text-xs">{t("feishuSetupStep1")}</Text>
                    <Text class="text-muted-foreground text-xs">{t("feishuSetupStep2")}</Text>
                    <Text class="text-muted-foreground text-xs">{t("feishuSetupStep3")}</Text>
                  </View>
                </View>
              </AccordionPanel>
            </AccordionItem>
          </Accordion>
        </Scroll>
      </View>

      {/* Right Column: Smart Voice Alerts + Recent Messages + Quick Send */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          {/* Smart Voice Alerts */}
          <View class="gap-2.5">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuVoiceAlertSection")}
            </Text>

            <SwitchRow
              testID="feishu-voice-alert-switch"
              label={t("feishuVoiceAlertToggle")}
              checked={alertEnabled()}
              disabled={busy() || !enabled()}
              onChange={(checked) => {
                alertEnabled.set(checked);
                void props.ctx
                  .sendCommand({
                    type: "save_voice_alert",
                    enabled: checked,
                    prompt: alertPrompt(),
                  })
                  .then((res) => {
                    if (!res || props.ctx.uiError()) {
                      alertEnabled.set(!checked);
                    }
                  });
              }}
            />

            <Text class="text-muted-foreground text-xs">
              {t("feishuVoiceAlertQuietHoursHint")}
            </Text>

            <TextField
              testID="feishu-voice-alert-prompt"
              compact
              multiline
              label={t("feishuVoiceAlertPromptLabel")}
              value={alertPrompt()}
              onChange={alertPrompt.set}
              placeholder={t("feishuVoiceAlertPromptPlaceholder")}
            />

            <View class="flex-row flex-wrap items-center justify-between gap-2">
              <ActionButton
                testID="feishu-reset-prompt"
                compact
                label={t("feishuResetPrompt")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "reset_voice_alert_prompt" });
                }}
              />
              <ActionButton
                testID="feishu-save-prompt"
                compact
                kind="primary"
                label={t("feishuSavePrompt")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  void props.ctx
                    .sendCommand({
                      type: "save_voice_alert",
                      enabled: alertEnabled(),
                      prompt: alertPrompt(),
                    })
                    .then((res) => {
                      if (res && !props.ctx.uiError()) {
                        props.ctx.notify(t("feishuPromptSaved"));
                      }
                    });
                }}
              />
            </View>

            <If when={Boolean(state()?.lastVoiceAlertDecision)}>
              <View class="rounded-xl bg-muted border border-border p-2.5 gap-1">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-foreground text-xs font-semibold">
                    {t("feishuLastDecisionTitle")}
                  </Text>
                  <Text
                    class={
                      state()?.lastVoiceAlertDecision?.shouldNotify
                        ? "text-verified text-xs font-semibold"
                        : "text-muted-foreground text-xs"
                    }
                  >
                    {state()?.lastVoiceAlertDecision?.shouldNotify
                      ? t("feishuDecisionNotify")
                      : t("feishuDecisionSilent")}
                  </Text>
                </View>
                <If when={Boolean(state()?.lastVoiceAlertDecision?.spokenText)}>
                  <Text class="text-foreground text-xs">
                    “{state()?.lastVoiceAlertDecision?.spokenText}”
                  </Text>
                </If>
                <Text class="text-muted-foreground text-xs">
                  {state()?.lastVoiceAlertDecision?.reason}
                </Text>
              </View>
            </If>
          </View>

          <View class="h-px bg-border" />

          {/* Recent Messages */}
          <View class="gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuRecentMessagesSection")}
            </Text>

            <If
              when={recentFeed().length > 0}
              else={
                <Text class="text-muted-foreground text-xs">
                  {t("feishuNoRecentMessages")}
                </Text>
              }
            >
              <View class="gap-1.5">
                <Each of={recentFeed()} key={(item) => `${item.direction}_${item.messageId}`}>
                  {(item) => (
                    <View class="rounded-xl bg-muted border border-border px-2.5 py-2 gap-1">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-foreground text-xs font-semibold">
                          {item().direction === "inbound"
                            ? t("feishuDirectionInbound")
                            : t("feishuDirectionOutbound")}{" "}
                          · {formatRecentChatLabel(item())}
                        </Text>
                        <Text class="text-muted-foreground text-xs font-mono">
                          {formatDate(item().createdAt, { hour: "2-digit", minute: "2-digit" })}
                        </Text>
                      </View>
                      <Text
                        class="text-muted-foreground text-xs"
                        style={{ numberOfLines: 2 }}
                      >
                        {item().text}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>

          <View class="h-px bg-border" />

          {/* Quick Test Send */}
          <View class="gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("feishuTestSendSection")}
            </Text>

            <Text testID="feishu-test-send-hint" class="text-muted-foreground text-xs">
              {!configured()
                ? t("feishuTestSendUnconfiguredHint")
                : state()?.testTargetSource === "bound_user"
                  ? t("feishuTestSendSelfHint")
                  : state()?.testTargetSource === "recent_p2p"
                    ? t("feishuTestSendRecentHint")
                    : t("feishuTestSendNeedDmHint")}
            </Text>

            <TextField
              testID="feishu-test-message-text"
              compact
              label={t("feishuTestMessageLabel")}
              value={testText()}
              onChange={testText.set}
              placeholder={t("feishuTestMessagePlaceholder")}
            />

            <View class="flex-row justify-end">
              <ActionButton
                testID="feishu-send-test-btn"
                compact
                kind="primary"
                label={t(
                  state()?.testTargetSource === "recent_p2p"
                    ? "feishuSendTestToRecentButton"
                    : "feishuSendTestToSelfButton",
                )}
                disabled={
                  busy() ||
                  !enabled() ||
                  !configured() ||
                  !state()?.testTargetSource
                }
                onPress={() => {
                  const body = testText().trim() || t("feishuTestMessagePlaceholder");
                  void props.ctx
                    .sendCommand<FeishuPluginState>({
                      type: "send_test_message",
                      text: body,
                    })
                    .then((res) => {
                      if (res?.lastTestResult?.ok && !props.ctx.uiError()) {
                        testText.set("");
                        props.ctx.notify(t("feishuSendSuccess"));
                      }
                    });
                }}
              />
            </View>
          </View>
        </Scroll>
      </View>
    </View>
  );
}

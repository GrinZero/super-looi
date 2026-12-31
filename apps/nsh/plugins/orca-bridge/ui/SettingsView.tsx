import { Scroll, signal, Text, View, windowSize } from "nsh";
import { t } from "../../../i18n";
import { ActionButton, DeckDisclosure, SwitchRow, TextField } from "../../../ui/Controls";
import { ModelSegmentedTabs } from "../../../ui/ModelPrimitives";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  DEFAULT_NOTIFICATIONS,
  normalizeNotificationSettings,
  type NotificationMode,
  type NotificationSettings,
  type OrcaBridgePluginCommand,
  type OrcaBridgePluginState,
} from "../contracts";
import { OrcaNotifGlyph } from "./TaskNotificationIcons";

export function OrcaBridgeSettingsView(props: {
  ctx: PluginViewContext<OrcaBridgePluginState, OrcaBridgePluginCommand>;
}) {
  const pairCode = signal("");
  const targetAddressDraft = signal<string | null>(null);
  const localError = signal("");

  const wide = () => windowSize().width >= 600;
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const connState = () => state()?.connectionState ?? "unpaired";
  const notifications = () =>
    state()?.notifications
      ? normalizeNotificationSettings(state()!.notifications)
      : DEFAULT_NOTIFICATIONS;
  const updateNotifications = (patch: Partial<NotificationSettings>) => {
    if (busy() || !enabled()) return;
    void props.ctx.sendCommand({ type: "set_notifications", patch });
  };
  const notificationHint = () => {
    switch (notifications().mode) {
      case "smart":
        return t("orcaNotifySmartDesc");
      case "silent":
        return t("orcaNotifySilentDesc");
      case "off":
        return t("orcaNotifyOffDesc");
    }
  };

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
      default:
        return "w-2 h-2 rounded-full bg-subtle-text";
    }
  };

  const statusText = () => {
    if (!enabled()) return t("pluginDisabled");
    switch (connState()) {
      case "connected":
        return state()?.rttMs !== null && state()?.rttMs !== undefined
          ? `${t("orcaBridgeStateConnected")} · ${state()!.rttMs}ms`
          : t("orcaBridgeStateConnected");
      case "connecting":
        return t("orcaBridgeStateConnecting");
      case "backgrounded":
        return t("orcaBridgeStateBackgrounded");
      case "reconnecting":
        return t("orcaBridgeStateReconnecting");
      case "disconnected":
        return t("orcaBridgeStateDisconnected");
      case "error":
        return t("orcaBridgeStateError");
      case "unpaired":
      default:
        return t("orcaBridgeStateUnpaired");
    }
  };

  const diagnosticText = () => {
    if (localError()) return localError();
    const uiErr = props.ctx.uiError();
    if (uiErr) return uiErr;
    const failure = props.ctx.lastError();
    if (!failure) return "";
    return `[stage=${failure.stage}${failure.code === undefined ? "" : ` code=${failure.code}`}] ${failure.reason}`;
  };

  const currentTargetAddress = () => {
    const s = state();
    return s?.macHost && s?.macPort ? `${s.macHost}:${s.macPort}` : "";
  };

  const targetAddressValue = () => targetAddressDraft() ?? currentTargetAddress();

  const handleUpdateTarget = () => {
    const raw = targetAddressValue().trim();
    if (!raw) {
      localError.set(t("orcaBridgeTargetAddressRequired"));
      return;
    }
    localError.set("");
    void props.ctx.sendCommand({ type: "update_target", host: raw }).then((res) => {
      if (res && !props.ctx.uiError()) {
        targetAddressDraft.set(null);
        props.ctx.notify(t("orcaBridgeTargetAddressUpdated"));
      }
    });
  };

  const handlePair = () => {
    const code = pairCode().trim();
    if (!code.startsWith("looi-orca://pair/v1/")) {
      localError.set(t("orcaBridgePairCodeRequired"));
      return;
    }
    localError.set("");
    void props.ctx.sendCommand({ type: "pair_with_code", code }).then((res) => {
      if (res && !props.ctx.uiError()) {
        pairCode.set("");
        targetAddressDraft.set(null);
        props.ctx.notify(t("orcaBridgePairSuccess"));
      }
    });
  };

  const snap = () => state()?.lastHostSnapshot;
  const embodiedActive = () => Boolean(state()?.embodiedModeActive);
  const embodiedStreaming = () => Boolean(state()?.embodiedStreaming);
  const embodiedServoActive = () => Boolean(state()?.embodiedServoActive);

  const embodiedStatusSummary = () => {
    if (!embodiedActive()) return t("orcaBridgeEmbodiedIdle");
    const perm = state()?.embodiedCameraPermission;
    const parts: string[] = [];
    if (embodiedStreaming()) {
      const s = state();
      const flags = [
        s?.embodiedFacing ?? "front",
        s?.embodiedWebRtcState === "connected" ? "WebRTC" : "WebRTC…",
        ...(s?.embodiedAudioReceive || s?.embodiedAudioSend ? ["Audio"] : []),
        ...(s?.embodiedDataChannelOpen ? ["DC"] : []),
      ];
      parts.push(`${t("orcaBridgeEmbodiedStreaming")} (${flags.join(" · ")})`);
    }
    if (embodiedServoActive()) {
      parts.push(t("orcaBridgeEmbodiedServoActive"));
    }
    if (perm === "denied") {
      parts.push(t("orcaBridgeEmbodiedPermissionDenied"));
    } else if (perm === "unavailable") {
      parts.push(t("orcaBridgeEmbodiedPermissionUnavailable"));
    } else if (perm === "undetermined") {
      parts.push(t("orcaBridgeEmbodiedPermissionPending"));
    }
    if (parts.length === 0) return t("orcaBridgeEmbodiedReady");
    return parts.join(" · ");
  };

  return (
    <View class={wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}>
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <If when={Boolean(diagnosticText())}>
            <Scroll testID="orca-bridge-diagnostic-error" class="max-h-24 rounded-xl bg-muted border border-destructive px-3 py-2">
              <View selectable={true}>
                <Text class="text-destructive text-xs font-mono">{diagnosticText()}</Text>
              </View>
            </Scroll>
          </If>

          <Text class="text-foreground text-sm font-bold" role="header">
            {t("orcaBridgeConnectionSection")}
          </Text>

          <View class="flex-row items-center gap-2.5">
            <View class="w-10 h-10 rounded-xl bg-muted items-center justify-center shrink-0">
              <PluginVectorIcon name="link" tone="foreground" size={18} />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                {state()?.macName
                  ? `${state()!.macName} (${state()?.macHost}:${state()?.macPort})`
                  : props.ctx.manifest().name[props.ctx.locale()]}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <View class={statusDotClass()} />
                <Text testID="orca-bridge-connection-state" class="text-muted-foreground text-xs font-medium">
                  {statusText()}
                </Text>
              </View>
            </View>
          </View>

          <If when={Boolean(state()?.paired)}>
            <DeckDisclosure title={t("orcaBridgeTargetAddressLabel")} summary={currentTargetAddress() || undefined}>
              <View class="gap-2">
                <TextField
                  testID="orca-bridge-target-address"
                  compact
                  mono
                  value={targetAddressValue()}
                  onChange={(val) => {
                    targetAddressDraft.set(val);
                    if (localError()) localError.set("");
                  }}
                  placeholder={t("orcaBridgeTargetAddressPlaceholder")}
                />
                <View class="flex-row items-center gap-2">
                  <ActionButton
                    testID="orca-bridge-update-target-btn"
                    compact
                    label={t("orcaBridgeTargetAddressUpdateButton")}
                    disabled={busy() || !enabled() || !targetAddressValue().trim()}
                    onPress={handleUpdateTarget}
                  />
                </View>
              </View>
            </DeckDisclosure>
          </If>

          <TextField
            testID="orca-bridge-pair-code"
            compact
            mono
            label={t("orcaBridgePairCodeLabel")}
            value={pairCode()}
            onChange={(val) => {
              pairCode.set(val);
              if (localError()) localError.set("");
            }}
            placeholder={t("orcaBridgePairCodePlaceholder")}
          />

          <View class="flex-row flex-wrap items-center gap-2">
            <ActionButton
              testID="orca-bridge-pair-btn"
              compact
              kind="primary"
              label={t("orcaBridgePairButton")}
              disabled={busy() || !enabled()}
              onPress={handlePair}
            />
            <If when={Boolean(state()?.paired)}>
              <ActionButton
                testID="orca-bridge-reconnect-btn"
                compact
                label={t("orcaBridgeReconnectButton")}
                disabled={busy() || !enabled() || connState() === "connected"}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "reconnect" });
                }}
              />
              <ActionButton
                testID="orca-bridge-disconnect-btn"
                compact
                label={t("orcaBridgeDisconnectButton")}
                disabled={busy() || !enabled() || connState() !== "connected"}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "disconnect" });
                }}
              />
              <ActionButton
                testID="orca-bridge-unpair-btn"
                compact
                kind="danger"
                label={t("orcaBridgeUnpairButton")}
                disabled={busy() || !enabled()}
                onPress={() => {
                  targetAddressDraft.set(null);
                  void props.ctx.sendCommand({ type: "unpair" });
                }}
              />
            </If>
          </View>
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <Text class="text-foreground text-sm font-bold" role="header">
            {t("orcaBridgeEmbodiedSection")}
          </Text>

          <View class="rounded-xl bg-background p-3 gap-2">
            <SwitchRow
              variant="flat"
              showDivider={false}
              testID="orca-bridge-embodied-mode-switch"
              label={t("orcaBridgeEmbodiedSwitch")}
              checked={embodiedActive()}
              disabled={busy() || !enabled()}
              onChange={(checked) => {
                void props.ctx.sendCommand({ type: "set_embodied_mode", active: checked });
              }}
            />
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                <View
                  class={
                    embodiedActive()
                      ? embodiedStreaming() || embodiedServoActive()
                        ? "w-2 h-2 rounded-full bg-verified shrink-0"
                        : "w-2 h-2 rounded-full bg-warning shrink-0"
                      : "w-2 h-2 rounded-full bg-subtle-text shrink-0"
                  }
                />
                <Text
                  testID="orca-bridge-embodied-status"
                  class="text-muted-foreground text-xs"
                  style={{ numberOfLines: 2 }}
                >
                  {embodiedStatusSummary()}
                </Text>
              </View>
              <If when={embodiedActive() || embodiedStreaming() || embodiedServoActive()}>
                <ActionButton
                  testID="orca-bridge-embodied-stop-btn"
                  compact
                  kind="danger"
                  label={t("orcaBridgeEmbodiedStopButton")}
                  disabled={busy() || !enabled()}
                  onPress={() => {
                    void props.ctx.sendCommand({ type: "embodied_emergency_stop" }).then((res) => {
                      if (res && !props.ctx.uiError()) {
                        props.ctx.notify(t("orcaBridgeEmbodiedStoppedToast"));
                      }
                    });
                  }}
                />
              </If>
            </View>
          </View>

          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-sm font-bold" role="header">
              {t("orcaTaskNotifications")}
            </Text>
            <If when={notifications().mode === "smart"}>
              <View
                testID="orca-notify-decision-badge"
                class="flex-row items-center gap-1 rounded-full border border-verified-border bg-verified-bg px-2 py-0.5 shrink-0"
              >
                <OrcaNotifGlyph name="spark" tone="verified" size={11} />
                <Text class="text-verified text-xs font-medium" style={{ numberOfLines: 1 }}>
                  {t("orcaNotifySmartBadge")}
                </Text>
              </View>
            </If>
          </View>
          <View
            testID="orca-notification-card"
            class={
              busy() || !enabled()
                ? "rounded-xl bg-background p-3 gap-2.5 opacity-50"
                : "rounded-xl bg-background p-3 gap-2.5"
            }
          >
            <ModelSegmentedTabs<NotificationMode>
              accessibilityLabel={t("orcaNotificationMode")}
              fullWidth={true}
              value={notifications().mode}
              items={[
                { value: "smart", label: t("orcaNotifySmart"), testID: "orca-notify-mode-smart", showDot: true, dotTone: "verified" },
                { value: "silent", label: t("orcaNotifySilent"), testID: "orca-notify-mode-silent" },
                { value: "off", label: t("orcaNotifyOff"), testID: "orca-notify-mode-off" },
              ]}
              onChange={(mode) => updateNotifications({ mode })}
            />
            <Text testID="orca-notification-mode-desc" class="text-muted-foreground text-xs">
              {notificationHint()}
            </Text>
          </View>

          <Text class="text-foreground text-sm font-bold" role="header">
            {t("orcaBridgeSecuritySection")}
          </Text>

          <SwitchRow
            variant="flat"
            showDivider={false}
            testID="orca-bridge-trust-l2-switch"
            label={t("orcaBridgeTrustL2Switch")}
            checked={Boolean(state()?.trustPairedMacL2)}
            disabled={busy() || !enabled()}
            onChange={(checked) => {
              void props.ctx.sendCommand({ type: "set_trust_l2", trust: checked });
            }}
          />

          <View class="rounded-xl bg-background p-3 gap-1">
            <Text class="text-muted-foreground text-xs font-semibold">{t("orcaBridgeContextTitle")}</Text>
            <If
              when={Boolean(snap()?.focusedWorkspace)}
              else={<Text class="text-muted-foreground text-xs">{t("orcaBridgeContextEmpty")}</Text>}
            >
              <Text class="text-foreground text-xs font-mono">
                {`${snap()!.focusedWorkspace!.displayName} (${snap()!.focusedWorkspace!.branch}) · ${snap()!.focusedWorkspace!.terminals.length} / ${snap()!.agents.length}`}
              </Text>
            </If>
          </View>

          <DeckDisclosure
            title={t("orcaBridgeAuditTitle")}
            summary={String((state()?.auditLogs ?? []).length)}
          >
            <If
              when={(state()?.auditLogs ?? []).length > 0}
              else={<Text class="text-muted-foreground text-xs">{t("orcaBridgeAuditEmpty")}</Text>}
            >
              <View class="gap-1.5">
                <Each of={(state()?.auditLogs ?? []).slice(0, 10)} key={(item) => item.id}>
                  {(entry) => (
                    <View class="rounded-lg border border-border bg-card px-2.5 py-1.5 gap-0.5">
                      <Text class="text-foreground text-xs font-mono">
                        {`${entry().direction === "mobile_to_mac" ? "M→D" : "D→M"} · ${entry().method} · ${entry().ok ? "OK" : entry().code ?? "ERR"}`}
                      </Text>
                      <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                        {entry().summary}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </DeckDisclosure>
        </Scroll>
      </View>
    </View>
  );
}

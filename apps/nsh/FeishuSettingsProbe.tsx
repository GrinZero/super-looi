import { host, locale, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { bindLocale, resolveLocale } from "./i18n";
import type {
  FeishuPluginCommand,
  FeishuPluginState,
} from "./plugins/feishu/contracts";
import { feishuManifest } from "./plugins/feishu/manifest";
import { DEFAULT_FEISHU_VOICE_ALERT_PROMPT } from "./plugins/feishu/runtime/voice-alert";
import { FeishuSettingsView } from "./plugins/feishu/ui/SettingsView";
import type { PluginFailure } from "./runtime/plugins/shared-types";
import type { PluginViewContext } from "./ui/plugins/ui-contracts";

function FeishuSettingsProbe() {
  const launchParams = (host.params ?? {}) as { hideProbeBar?: boolean };
  const effectiveLocale = () => resolveLocale("system", locale());
  bindLocale(effectiveLocale);

  const state = signal<FeishuPluginState>({
    domain: "feishu",
    appId: "",
    hasAppSecret: false,
    receiveMessages: false,
    connectionState: "unconfigured",
    pendingBotTasks: 0,
    voiceAlert: {
      enabled: true,
      prompt: DEFAULT_FEISHU_VOICE_ALERT_PROMPT,
    },
    recentMessages: [],
  });
  const lastError = signal<PluginFailure | undefined>(undefined);
  const uiError = signal("");
  const notice = signal("");

  const ctx: PluginViewContext<FeishuPluginState, FeishuPluginCommand> = {
    pluginId: "feishu",
    manifest: () => feishuManifest,
    state: () => state(),
    configuration: () => ({}),
    enabled: () => true,
    lifecycle: () => "active",
    dependencies: () => [],
    busy: () => false,
    uiError: () => uiError(),
    auth: () => undefined,
    lastExecution: () => undefined,
    lastError: () => lastError(),
    stagePresentation: () => undefined,
    locale: effectiveLocale,
    sendCommand: async <TResult = unknown,>(command: FeishuPluginCommand) => {
      switch (command.type) {
        case "begin_registration": {
          const domain = command.domain === "lark" ? "lark" : "feishu";
          const host = domain === "lark" ? "open.larksuite.com" : "open.feishu.cn";
          lastError.set(undefined);
          state.update((prev) => ({
            ...prev,
            registration: {
              status: "pending",
              domain,
              userCode: "LOOI-8888",
              qrCodeUrl: `https://${host}/page/launcher?user_code=LOOI-8888&from=sdk&tp=sdk&source=super-looi&name=LOOI`,
              expiresAt: "2026-11-29T01:00:00.000Z",
              pollIntervalSec: 5,
            },
          }));
          return state() as unknown as TResult;
        }
        case "cancel_registration": {
          if (lastError()?.stage.startsWith("feishu.registration")) {
            lastError.set(undefined);
          }
          state.update((prev) => ({
            ...prev,
            registration: undefined,
          }));
          return state() as unknown as TResult;
        }
        case "save_credentials": {
          lastError.set(undefined);
          state.update((prev) => {
            const identityChanged = Boolean(
              prev.appId && (prev.appId !== command.appId || prev.domain !== command.domain),
            );
            const appChanged = Boolean(prev.appId && prev.appId !== command.appId);
            const nextReceive = prev.appId && prev.hasAppSecret && !identityChanged
              ? prev.receiveMessages
              : false;
            return {
              ...prev,
              domain: command.domain,
              appId: command.appId,
              hasAppSecret: true,
              receiveMessages: nextReceive,
              connectionState: nextReceive ? "connected" : "configured_idle",
              botName: "Manual Bot",
              ...(appChanged ? { testTargetSource: undefined, recentMessages: [] } : {}),
              registration: undefined,
            };
          });
          return state() as unknown as TResult;
        }
        case "set_receive_messages": {
          lastError.set(undefined);
          state.update((prev) => {
            const configured = Boolean(prev.appId && prev.hasAppSecret);
            const nextReceive = configured && command.enabled;
            return {
              ...prev,
              receiveMessages: nextReceive,
              connectionState: !configured
                ? "unconfigured"
                : nextReceive
                  ? "connected"
                  : "configured_idle",
            };
          });
          return state() as unknown as TResult;
        }
        case "clear_credentials": {
          lastError.set(undefined);
          state.update((prev) => ({
            ...prev,
            appId: "",
            hasAppSecret: false,
            receiveMessages: false,
            botName: undefined,
            testTargetSource: undefined,
            recentMessages: [],
            connectionState: "unconfigured",
            registration: undefined,
          }));
          return state() as unknown as TResult;
        }
        case "send_test_message": {
          const text = command.text?.trim() || "你好，这是来自 LOOI 的飞书测试消息";
          state.update((prev) => ({
            ...prev,
            lastTestResult: { ok: true, at: "2026-11-29T00:30:00.000Z", message: "Message sent" },
            recentMessages: [
              ...prev.recentMessages,
              {
                messageId: `om_probe_${prev.recentMessages.length + 1}`,
                chatId: "oc_probe_dm",
                chatType: "p2p",
                messageType: "text",
                senderId: "ou_bot_probe",
                text,
                createdAt: "2026-11-29T00:30:00.000Z",
                direction: "outbound",
              },
            ],
          }));
          return state() as unknown as TResult;
        }
        default:
          return state() as unknown as TResult;
      }
    },
    configure: async () => {},
    refresh: async () => {},
    beginLogin: async () => {},
    cancelLogin: async () => {},
    logout: async () => {},
    notify: (msg) => notice.set(msg),
    exitStage: () => {},
    openStage: () => {},
    openPluginSettings: () => {},
  };

  return (
    <View class="flex-1 min-h-0 bg-background p-3 gap-2">
      <If when={!launchParams.hideProbeBar}>
        <View class="flex-row items-center gap-2 shrink-0">
          <Button
            testID="probe-switch-lark"
            onPress={() => {
              state.update((prev) => ({
                ...prev,
                registration: prev.registration
                  ? {
                      ...prev.registration,
                      domain: "lark",
                      switchedDomain: true,
                    }
                  : undefined,
              }));
            }}
            class="px-2 py-1 rounded border border-border bg-card"
          >
            <Text class="text-foreground text-xs">Switch Lark</Text>
          </Button>

          <Button
            testID="probe-complete-bind"
            onPress={() => {
              uiError.set("");
              lastError.set(undefined);
              state.update((prev) => ({
                ...prev,
                domain: "lark",
                appId: "cli_qr_lark_1",
                hasAppSecret: true,
                receiveMessages: false,
                connectionState: "configured_idle",
                botName: "LOOI Lark",
                testTargetSource: "bound_user",
                recentMessages: [
                  {
                    messageId: "om_probe_group_1",
                    chatId: "oc_probe_group_1",
                    chatType: "group",
                    chatName: "LOOI 产品群",
                    messageType: "text",
                    senderId: "ou_member_1",
                    text: "帮我看一下今天日程",
                    createdAt: "2026-11-29T00:18:00.000Z",
                    direction: "inbound",
                    mentionedBot: true,
                  },
                ],
                registration: {
                  status: "succeeded",
                  domain: "lark",
                  completedAt: "2026-11-29T00:20:00.000Z",
                },
              }));
            }}
            class="px-2 py-1 rounded border border-border bg-card"
          >
            <Text class="text-foreground text-xs">Complete Bind</Text>
          </Button>

          <Button
            testID="probe-expire-bind"
            onPress={() => {
              const failure: PluginFailure = {
                stage: "feishu.registration.poll",
                code: "expired_token",
                reason: "Registration QR code expired",
              };
              lastError.set(failure);
              state.update((prev) => ({
                ...prev,
                registration: {
                  status: "expired",
                  domain: "lark",
                  error: failure,
                },
              }));
            }}
            class="px-2 py-1 rounded border border-border bg-card"
          >
            <Text class="text-foreground text-xs">Expire Bind</Text>
          </Button>

          <Button
            testID="probe-set-ui-error"
            onPress={() => {
              uiError.set("[stage=feishu.command.save_credentials code=ERR_FEISHU_INVALID_APP_ID] App ID cannot be empty");
            }}
            class="px-2 py-1 rounded border border-border bg-card"
          >
            <Text class="text-foreground text-xs">Set UI Error</Text>
          </Button>

          <If when={Boolean(notice())}>
            <Text testID="probe-notice" class="text-muted-foreground text-xs">
              {notice()}
            </Text>
          </If>
        </View>
      </If>

      <FeishuSettingsView ctx={ctx} />
    </View>
  );
}

mount(FeishuSettingsProbe);

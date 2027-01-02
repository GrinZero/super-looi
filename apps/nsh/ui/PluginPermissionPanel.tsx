import { Clipboard, effect, signal, Text, View } from "nsh";
import { ActionButton, DeckDisclosure, Panel } from "./Controls";
import { QrCodeCanvas } from "./QrCodeCanvas";
import type { PendingPluginPermission } from "../runtime/plugins/permission-prompts";

export function PluginPermissionPanel(props: {
  request?: PendingPluginPermission;
  locale: "zh-CN" | "en-US";
  onClose: () => void;
}) {
  const copied = signal(false);
  const error = signal("");
  const english = () => props.locale === "en-US";
  const admin = () => props.request?.actor === "admin";
  effect(() => {
    void props.request?.key;
    void props.request?.url;
    copied.set(false);
    error.set("");
  });
  async function copy() {
    const request = props.request;
    if (!request) return;
    try {
      await Clipboard.writeText(request.copyText[props.locale]);
      if (props.request?.key === request.key && props.request.url === request.url) {
        error.set("");
        copied.set(true);
      }
    } catch (cause) {
      if (props.request?.key === request.key) error.set(String(cause));
    }
  }
  return (
    <Panel open={Boolean(props.request)} height={242}
      title={props.request?.title[props.locale] ?? ""} onClose={props.onClose}>
      <If when={Boolean(props.request)}>
        <View testID="plugin-permission-panel" class="flex-row items-center gap-4">
          <QrCodeCanvas value={props.request?.url ?? ""} size={132}
            description={props.request?.description[props.locale]} copyValue={props.request?.copyText[props.locale]}
            testID="plugin-permission-qr" label={english() ? "Scan with your phone" : "用常用手机扫码"}
            locale={props.locale} onNotify={message => error.set(message)} />
          <View class="flex-1 min-w-0 gap-2">
            <Text class="text-foreground text-sm">{props.request?.description[props.locale]}</Text>
            <If when={Boolean(props.request?.scopes.length)}>
              <DeckDisclosure title={english() ? "Requested scopes" : "所需权限"} summary={String(props.request?.scopes.length ?? 0)}>
                <Text class="text-muted-foreground text-xs font-mono">{props.request?.scopes.join(" · ")}</Text>
              </DeckDisclosure>
            </If>
            <ActionButton compact kind="primary" testID="plugin-permission-copy"
              label={copied() ? (english() ? "Copied" : "已复制") : admin()
                ? (english() ? "Copy for administrator" : "复制给管理员")
                : (english() ? "Copy authorization link" : "复制授权链接")}
              onPress={() => void copy()} />
            <If when={Boolean(error())}><Text class="text-destructive text-xs">{error()}</Text></If>
          </View>
        </View>
      </If>
    </Panel>
  );
}

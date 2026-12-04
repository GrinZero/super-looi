import { Scroll, View, windowSize } from "nsh";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { MailPluginCommand, MailPluginState } from "../contracts";
import { AccountPanel } from "./AccountPanel";
import { MailExplorerPanel } from "./MailExplorerPanel";

export function MailSettingsView(props: {
  ctx: PluginViewContext<MailPluginState, MailPluginCommand>;
}) {
  const wide = () => windowSize().width >= 600;

  return (
    <If
      when={wide()}
      else={
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-4">
          <AccountPanel ctx={props.ctx} />
          <MailExplorerPanel ctx={props.ctx} />
        </Scroll>
      }
    >
      <View class="flex-1 min-h-0 flex-row gap-3">
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-4">
          <AccountPanel ctx={props.ctx} />
        </Scroll>
        <Scroll class="flex-1 min-h-0" contentClass="gap-3 pb-4">
          <MailExplorerPanel ctx={props.ctx} />
        </Scroll>
      </View>
    </If>
  );
}

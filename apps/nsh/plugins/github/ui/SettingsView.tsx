import { Scroll, View, windowSize } from "nsh";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { GitHubPluginCommand, GitHubPluginState } from "../contracts";
import { ConnectionPanel } from "./ConnectionPanel";
import { RulesAndLogsPanel } from "./RulesAndLogsPanel";

export function GitHubSettingsView(props: {
  ctx: PluginViewContext<GitHubPluginState, GitHubPluginCommand>;
}) {
  const wide = () => windowSize().width >= 600;

  return (
    <View
      class={
        wide()
          ? "flex-1 min-h-0 flex-row gap-3.5"
          : "flex-1 min-h-0 gap-3"
      }
    >
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <ConnectionPanel ctx={props.ctx} />
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <RulesAndLogsPanel ctx={props.ctx} />
        </Scroll>
      </View>
    </View>
  );
}

import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { MINIMAX_CN_MODELS } from "../runtime/models";

export function MinimaxProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="MiniMax"
      description={t("providerMinimaxSummary")}
      channels={[
        {
          providerId: "minimax-cn",
          label: "国内站 (minimaxi.com)",
          baseUrl: "https://api.minimaxi.com/anthropic",
          protocolLabel: "Anthropic Messages",
          authTypes: ["api_key"],
          defaultModelId: "MiniMax-M3.1-Flash",
        },
        {
          providerId: "minimax",
          label: "国际站 (minimax.io)",
          baseUrl: "https://api.minimax.io/anthropic",
          protocolLabel: "Anthropic Messages",
          authTypes: ["api_key"],
          defaultModelId: "MiniMax-M3.1-Flash",
        },
      ]}
      models={MINIMAX_CN_MODELS}
    />
  );
}

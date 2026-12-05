import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { KIMI_CODING_MODELS } from "../runtime/models";

export function KimiProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="Kimi / Moonshot"
      description={t("providerKimiSummary")}
      channels={[
        {
          providerId: "kimi-coding",
          label: "Kimi Code (会员订阅)",
          baseUrl: "https://api.kimi.com/coding/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["oauth", "api_key"],
          defaultModelId: "k3.1-pro",
        },
        {
          providerId: "moonshotai-cn",
          label: "Moonshot 开放平台 (国内)",
          baseUrl: "https://api.moonshot.cn/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "kimi-k3.1-pro",
        },
        {
          providerId: "moonshotai",
          label: "Moonshot 开放平台 (国际)",
          baseUrl: "https://api.moonshot.ai/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "kimi-k3.1-pro",
        },
      ]}
      models={KIMI_CODING_MODELS}
    />
  );
}

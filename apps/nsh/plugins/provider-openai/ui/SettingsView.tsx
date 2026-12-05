import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { OPENAI_MODELS } from "../runtime/models";

export function OpenAiProviderSettingsView(props: {
  ctx: PluginViewContext;
}) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="OpenAI / ChatGPT"
      description={t("providerOpenAiSummary")}
      channels={[
        {
          providerId: "openai",
          label: "官方 API / ChatGPT 订阅",
          baseUrl: "https://api.openai.com/v1",
          protocolLabel: "OpenAI Responses",
          authTypes: ["oauth", "api_key"],
          defaultModelId: "gpt-5.4",
        },
      ]}
      models={OPENAI_MODELS}
    />
  );
}

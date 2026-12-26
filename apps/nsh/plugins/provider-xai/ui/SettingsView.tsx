import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { XAI_MODELS } from "../runtime/models";

export function XaiProviderSettingsView(props: {
  ctx: PluginViewContext;
}) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="xAI / Grok"
      description={t("providerXaiSummary")}
      channels={[
        {
          providerId: "xai",
          label: t("runtimeOfficialApiSupergrokSubscription"),
          baseUrl: "https://api.x.ai/v1",
          protocolLabel: "OpenAI Responses",
          authTypes: ["oauth", "api_key"],
          defaultModelId: "grok-4.7",
          recommendedModels: {
            main: "grok-4.7",
            subagent: "grok-4.6",
            small: "grok-4.3",
          },
          models: XAI_MODELS,
        },
      ]}
    />
  );
}

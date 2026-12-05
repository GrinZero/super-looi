import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { XIAOMI_MODELS } from "../runtime/models";

export function XiaomiProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="小米 MiMo"
      description={t("providerXiaomiSummary")}
      channels={[
        {
          providerId: "xiaomi",
          label: "普通按量 API",
          baseUrl: "https://api.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
        },
        {
          providerId: "xiaomi-token-plan-cn",
          label: "Token Plan (国内)",
          baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
        },
        {
          providerId: "xiaomi-token-plan-sgp",
          label: "Token Plan (新加坡)",
          baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
        },
        {
          providerId: "xiaomi-token-plan-ams",
          label: "Token Plan (欧洲)",
          baseUrl: "https://token-plan-ams.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
        },
      ]}
      models={XIAOMI_MODELS}
    />
  );
}

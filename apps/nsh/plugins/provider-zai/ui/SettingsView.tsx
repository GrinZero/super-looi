import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { ZAI_CODING_CN_MODELS } from "../runtime/models";

export function ZaiProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="智谱 / Z.AI"
      description={t("providerZaiSummary")}
      channels={[
        {
          providerId: "zai-cn",
          label: "标准 API (国内 BigModel)",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
        },
        {
          providerId: "zai-intl",
          label: "标准 API (国际 Z.AI)",
          baseUrl: "https://api.z.ai/api/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
        },
        {
          providerId: "zai-coding-cn",
          label: "Coding Plan 专属 (国内)",
          baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
        },
        {
          providerId: "zai",
          label: "Coding Plan 专属 (国际)",
          baseUrl: "https://api.z.ai/api/coding/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
        },
      ]}
      models={ZAI_CODING_CN_MODELS}
    />
  );
}

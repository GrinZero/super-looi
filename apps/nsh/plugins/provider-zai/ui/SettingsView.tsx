import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { ZAI_CODING_CN_MODELS, ZAI_MODELS } from "../runtime/models";

export function ZaiProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel={t("runtimeZhipuZai")}
      description={t("providerZaiSummary")}
      channels={[
        {
          providerId: "zai-cn",
          label: t("runtimeStandardApiChinaBigmodel"),
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
          recommendedModels: {
            main: "glm-5.4",
            subagent: "glm-5.3-flash",
            small: "glm-5.3-flash",
          },
          models: ZAI_CODING_CN_MODELS,
        },
        {
          providerId: "zai-intl",
          label: t("runtimeStandardApiGlobalZai"),
          baseUrl: "https://api.z.ai/api/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
          recommendedModels: {
            main: "glm-5.4",
            subagent: "glm-5.3-flash",
            small: "glm-5.3-flash",
          },
          models: ZAI_MODELS,
        },
        {
          providerId: "zai-coding-cn",
          label: t("runtimeCodingPlanChina"),
          baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
          recommendedModels: {
            main: "glm-5.4",
            subagent: "glm-5.3-flash",
            small: "glm-5.3-flash",
          },
          models: ZAI_CODING_CN_MODELS,
        },
        {
          providerId: "zai",
          label: t("runtimeCodingPlanGlobal"),
          baseUrl: "https://api.z.ai/api/coding/paas/v4",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "glm-5.3-flash",
          recommendedModels: {
            main: "glm-5.4",
            subagent: "glm-5.3-flash",
            small: "glm-5.3-flash",
          },
          models: ZAI_MODELS,
        },
      ]}
    />
  );
}

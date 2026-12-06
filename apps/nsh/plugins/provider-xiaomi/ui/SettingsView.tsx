import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  XIAOMI_MODELS,
  XIAOMI_TOKEN_PLAN_AMS_MODELS,
  XIAOMI_TOKEN_PLAN_CN_MODELS,
  XIAOMI_TOKEN_PLAN_SGP_MODELS,
} from "../runtime/models";

export function XiaomiProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel={t("runtimeXiaomiMimo")}
      description={t("providerXiaomiSummary")}
      channels={[
        {
          providerId: "xiaomi",
          label: t("runtimePayasyougoApi"),
          baseUrl: "https://api.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
          recommendedModels: {
            main: "mimo-v2.6-pro",
            subagent: "mimo-v2.6-flash",
            small: "mimo-v2.6-flash",
          },
          models: XIAOMI_MODELS,
        },
        {
          providerId: "xiaomi-token-plan-cn",
          label: t("runtimeTokenPlanChina"),
          baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
          recommendedModels: {
            main: "mimo-v2.6-pro",
            subagent: "mimo-v2.6-flash",
            small: "mimo-v2.6-flash",
          },
          models: XIAOMI_TOKEN_PLAN_CN_MODELS,
        },
        {
          providerId: "xiaomi-token-plan-sgp",
          label: t("runtimeTokenPlanSingapore"),
          baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
          recommendedModels: {
            main: "mimo-v2.6-pro",
            subagent: "mimo-v2.6-flash",
            small: "mimo-v2.6-flash",
          },
          models: XIAOMI_TOKEN_PLAN_SGP_MODELS,
        },
        {
          providerId: "xiaomi-token-plan-ams",
          label: t("runtimeTokenPlanEurope"),
          baseUrl: "https://token-plan-ams.xiaomimimo.com/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "mimo-v2.6-flash",
          recommendedModels: {
            main: "mimo-v2.6-pro",
            subagent: "mimo-v2.6-flash",
            small: "mimo-v2.6-flash",
          },
          models: XIAOMI_TOKEN_PLAN_AMS_MODELS,
        },
      ]}
    />
  );
}

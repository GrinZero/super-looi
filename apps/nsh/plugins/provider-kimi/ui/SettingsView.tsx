import { t } from "../../../i18n";
import { ModelProviderPluginSettingsView } from "../../../ui/plugins/ModelProviderPluginSettingsView";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  KIMI_CODING_MODELS,
  MOONSHOT_CN_MODELS,
  MOONSHOT_GLOBAL_MODELS,
} from "../runtime/models";

export function KimiProviderSettingsView(props: { ctx: PluginViewContext }) {
  return (
    <ModelProviderPluginSettingsView
      ctx={props.ctx}
      brandLabel="Kimi / Moonshot"
      description={t("providerKimiSummary")}
      channels={[
        {
          providerId: "kimi-coding",
          label: t("runtimeKimiCodeSubscription"),
          baseUrl: "https://api.kimi.com/coding/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["oauth", "api_key"],
          defaultModelId: "k3.1-pro",
          recommendedModels: {
            main: "k3.1-pro",
            subagent: "kimi-for-coding",
            small: "kimi-for-coding-highspeed",
          },
          models: KIMI_CODING_MODELS,
        },
        {
          providerId: "moonshotai-cn",
          label: t("runtimeMoonshotPlatformChina"),
          baseUrl: "https://api.moonshot.cn/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "kimi-k3.1-pro",
          recommendedModels: {
            main: "kimi-k3.1-pro",
            subagent: "kimi-k2.7-code",
            small: "kimi-k2.6",
          },
          models: MOONSHOT_CN_MODELS,
        },
        {
          providerId: "moonshotai",
          label: t("runtimeMoonshotPlatformGlobal"),
          baseUrl: "https://api.moonshot.ai/v1",
          protocolLabel: "OpenAI Chat Completions",
          authTypes: ["api_key"],
          defaultModelId: "kimi-k3.1-pro",
          recommendedModels: {
            main: "kimi-k3.1-pro",
            subagent: "kimi-k2.7-code",
            small: "kimi-k2.6",
          },
          models: MOONSHOT_GLOBAL_MODELS,
        },
      ]}
    />
  );
}

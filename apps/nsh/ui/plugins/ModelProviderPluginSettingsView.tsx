import { Scroll, Text, View, windowSize } from "nsh";
import { t } from "../../i18n";
import type { PluginViewContext } from "./ui-contracts";

export interface ProviderPluginChannelSummary {
  providerId: string;
  label: string;
  baseUrl: string;
  protocolLabel: string;
  authTypes: ReadonlyArray<"api_key" | "oauth">;
  defaultModelId: string;
}

export interface ProviderPluginModelSummary {
  id: string;
  name: string;
  api: string;
  contextWindow: number;
  maxTokens: number;
  reasoning?: boolean;
}

export interface ModelProviderPluginSettingsProps {
  ctx: PluginViewContext<any, any>;
  brandLabel: string;
  description: string;
  channels: ReadonlyArray<ProviderPluginChannelSummary>;
  models: ReadonlyArray<ProviderPluginModelSummary>;
}

function formatContextTokens(tokens: number): string {
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function ModelProviderPluginSettingsView(
  props: ModelProviderPluginSettingsProps,
) {
  const wide = () => windowSize().width >= 600;
  const enabled = () => props.ctx.enabled();

  return (
    <View class={wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}>
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <View class="gap-1">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-semibold text-foreground">{props.brandLabel}</Text>
              <View class="px-2 py-0.5 rounded-full border border-border bg-secondary">
                <Text class="text-[11px] text-secondary-foreground">
                  {enabled() ? t("pluginEnabledLabel") : t("pluginDisabledLabel")}
                </Text>
              </View>
            </View>
            <Text class="text-xs text-muted-foreground">{props.description}</Text>
          </View>

          <View class="gap-2">
            <Text class="text-xs font-medium text-muted-foreground">
              {t("providerChannelsHeading")}
            </Text>
            {props.channels.map((ch) => (
              <View
                key={ch.providerId}
                class="p-2.5 rounded-xl border border-border bg-background gap-1"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-medium text-foreground">{ch.label}</Text>
                  <Text class="text-[11px] text-muted-foreground">{ch.protocolLabel}</Text>
                </View>
                <Text class="text-[11px] text-muted-foreground">{ch.baseUrl}</Text>
                <View class="flex-row flex-wrap gap-1.5 pt-0.5">
                  {ch.authTypes.map((auth) => (
                    <View
                      key={auth}
                      class="px-2 py-0.5 rounded-md border border-border bg-secondary"
                    >
                      <Text class="text-[10px] text-secondary-foreground">
                        {auth === "oauth" ? "OAuth" : "API Key"}
                      </Text>
                    </View>
                  ))}
                  {ch.defaultModelId ? (
                    <View class="px-2 py-0.5 rounded-md border border-border bg-secondary">
                      <Text class="text-[10px] text-secondary-foreground">
                        {ch.defaultModelId}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            ))}
          </View>
        </Scroll>
      </View>

      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-muted-foreground">
              {t("providerPresetModelsHeading")}
            </Text>
            <Text class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {String(props.models.length)}
            </Text>
          </View>

          <View class="gap-1.5">
            {props.models.slice(0, 12).map((model) => (
              <View
                key={model.id}
                class="p-2 rounded-lg border border-border bg-background flex-row items-center justify-between gap-2"
              >
                <View class="flex-1 min-w-0">
                  <Text class="text-xs font-medium text-foreground" numberOfLines={1}>
                    {model.name || model.id}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground" numberOfLines={1}>
                    {model.id}
                  </Text>
                </View>
                <Text
                  class="text-[11px] text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {formatContextTokens(model.contextWindow)}
                </Text>
              </View>
            ))}
          </View>

          <View class="p-2.5 rounded-xl border border-border bg-secondary/40 gap-0.5">
            <Text class="text-xs font-medium text-foreground">
              {t("providerConfigureInModelsPage")}
            </Text>
            <Text class="text-[11px] text-muted-foreground">
              {t("providerConfigureInModelsHint")}
            </Text>
          </View>
        </Scroll>
      </View>
    </View>
  );
}

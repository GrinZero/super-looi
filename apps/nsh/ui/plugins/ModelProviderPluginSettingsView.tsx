import { computed, Scroll, Text, View, windowSize } from "nsh";
import { t } from "../../i18n";
import type { PluginViewContext } from "./ui-contracts";

export interface ProviderPluginChannelSummary {
  providerId: string;
  label: string;
  baseUrl: string;
  protocolLabel: string;
  authTypes: ReadonlyArray<"api_key" | "oauth">;
  defaultModelId?: string;
  recommendedModels?: {
    main?: string;
    subagent?: string;
    small?: string;
  };
  models?: ReadonlyArray<ProviderPluginModelSummary>;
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
  models?: ReadonlyArray<ProviderPluginModelSummary>;
}

function collectUniqueChannelModels(
  channels: ReadonlyArray<ProviderPluginChannelSummary>,
  fallbackModels?: ReadonlyArray<ProviderPluginModelSummary>,
): ProviderPluginModelSummary[] {
  const seen = new Set<string>();
  const collected: ProviderPluginModelSummary[] = [];
  const pushAll = (items?: ReadonlyArray<ProviderPluginModelSummary>) => {
    if (!items) return;
    for (const model of items) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      collected.push(model);
    }
  };
  for (const ch of channels) pushAll(ch.models);
  pushAll(fallbackModels);
  return collected;
}

function formatContextTokens(tokens: number): string {
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

/**
 * Shared read-only summary pane shown inside each Model Provider plugin's detail page.
 */
export function ModelProviderPluginSettingsView(
  props: ModelProviderPluginSettingsProps,
) {
  const wide = () => windowSize().width >= 600;
  const enabled = () => props.ctx.enabled();
  const allModels = computed(() => collectUniqueChannelModels(props.channels, props.models));
  const hasPresetModels = () => allModels().length > 0;
  const renderSetupHint = () => (
    <View class="p-2.5 rounded-xl border border-border bg-muted gap-0.5">
      <Text class="text-xs font-medium text-foreground">
        {t("providerConfigureInModelsPage")}
      </Text>
      <Text class="text-xs text-muted-foreground">
        {t("providerConfigureInModelsHint")}
      </Text>
    </View>
  );

  return (
    <View class={hasPresetModels() && wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}>
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <View class="gap-1">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-semibold text-foreground">{props.brandLabel}</Text>
              <View class="px-2 py-0.5 rounded-full border border-border bg-secondary">
                <Text class="text-xs text-secondary-foreground">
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
            <Each of={props.channels} key={(ch) => ch.providerId}>
              {(ch) => (
                <View class="p-2.5 rounded-xl border border-border bg-background gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-foreground">{ch().label}</Text>
                    <Text class="text-xs text-muted-foreground">{ch().protocolLabel}</Text>
                  </View>
                  <Text class="text-xs text-muted-foreground font-mono">{ch().baseUrl}</Text>
                  <View class="flex-row flex-wrap gap-1.5 pt-0.5">
                    <Each of={ch().authTypes} key={(auth) => auth}>
                      {(auth) => (
                        <View class="px-2 py-0.5 rounded-md border border-border bg-secondary">
                          <Text class="text-xs text-secondary-foreground">
                            {auth() === "oauth" ? "OAuth" : "API Key"}
                          </Text>
                        </View>
                      )}
                    </Each>
                    <If when={Boolean(ch().recommendedModels?.main || ch().defaultModelId)}>
                      <View class="px-2 py-0.5 rounded-md border border-border bg-secondary">
                        <Text class="text-xs text-secondary-foreground font-mono">
                          {`${t("tierMainTag")}: ${ch().recommendedModels?.main ?? ch().defaultModelId}`}
                        </Text>
                      </View>
                    </If>
                    <If when={Boolean(ch().recommendedModels?.subagent)}>
                      <View class="px-2 py-0.5 rounded-md border border-border bg-secondary">
                        <Text class="text-xs text-secondary-foreground font-mono">
                          {`${t("tierSubagentTag")}: ${ch().recommendedModels!.subagent}`}
                        </Text>
                      </View>
                    </If>
                    <If when={Boolean(ch().recommendedModels?.small)}>
                      <View class="px-2 py-0.5 rounded-md border border-border bg-secondary">
                        <Text class="text-xs text-secondary-foreground font-mono">
                          {`${t("tierSmallTag")}: ${ch().recommendedModels!.small}`}
                        </Text>
                      </View>
                    </If>
                  </View>
                </View>
              )}
            </Each>
          </View>
          <If when={!hasPresetModels()}>{renderSetupHint()}</If>
        </Scroll>
      </View>

      <If when={hasPresetModels()}>
        <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
          <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs font-medium text-muted-foreground">
                {t("providerPresetModelsHeading")}
              </Text>
              <Text class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {String(allModels().length)}
              </Text>
            </View>

            <View class="gap-1.5">
              <Each of={allModels()} key={(model) => model.id}>
                {(model) => (
                  <View class="p-2 rounded-lg border border-border bg-background flex-row items-center justify-between gap-2">
                    <View class="flex-1 min-w-0">
                      <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                        {model().name || model().id}
                      </Text>
                      <Text class="text-xs text-muted-foreground font-mono" style={{ numberOfLines: 1 }}>
                        {model().id}
                      </Text>
                    </View>
                    <Text
                      class="text-xs text-muted-foreground"
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {formatContextTokens(model().contextWindow)}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
            {renderSetupHint()}
          </Scroll>
        </View>
      </If>
    </View>
  );
}

import { computed, Scroll, Text, View } from "nsh";
import { t } from "../../i18n";
import { ActionButton, DeckDisclosure } from "../Controls";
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
 * Clean C-end summary pane for Model Provider plugins: hero connect action upfront, technical specs tucked in disclosure.
 */
export function ModelProviderPluginSettingsView(
  props: ModelProviderPluginSettingsProps,
) {
  const enabled = () => props.ctx.enabled();
  const allModels = computed(() => collectUniqueChannelModels(props.channels, props.models));
  const inferredBrandId = () =>
    props.ctx.pluginId.replace(/^(?:model-provider-|provider-)/, "");

  return (
    <View class="flex-1 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
      <Scroll class="flex-1 min-h-0" contentClass="p-4 gap-3.5">
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row items-center gap-2">
              <Text class="text-base font-bold text-foreground" role="header">
                {props.brandLabel}
              </Text>
              <View class="px-2 py-0.5 rounded-full bg-muted">
                <Text class={enabled() ? "text-xs font-medium text-verified" : "text-xs text-muted-foreground"}>
                  {enabled() ? t("pluginEnabledLabel") : t("pluginDisabledLabel")}
                </Text>
              </View>
            </View>
            <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>
              {props.description}
            </Text>
          </View>
          <If when={Boolean(props.ctx.openModelConnections)}>
            <ActionButton
              testID="provider-plugin-open-models-btn"
              kind="primary"
              compact={true}
              label={t("pluginConfigureInModelsCta")}
              onPress={() => props.ctx.openModelConnections?.(inferredBrandId())}
            />
          </If>
        </View>

        <If when={allModels().length > 0}>
          <View class="gap-2">
            <Text class="text-xs font-semibold text-muted-foreground">
              {t("providerPresetModelsHeading")}
            </Text>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={allModels()} key={(model) => model.id}>
                {(model) => (
                  <View class="px-2.5 py-1 rounded-lg bg-background border border-border flex-row items-center gap-1.5">
                    <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {model().name || model().id}
                    </Text>
                    <Text
                      class="text-xs text-subtle-text"
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {formatContextTokens(model().contextWindow)}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        <DeckDisclosure
          title={t("providerChannelsHeading")}
          summary={String(props.channels.length)}
        >
          <View class="gap-2">
            <Each of={props.channels} key={(ch) => ch.providerId}>
              {(ch) => (
                <View class="p-2.5 rounded-xl bg-card border border-border gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-semibold text-foreground">{ch().label}</Text>
                    <Text class="text-xs text-muted-foreground">{ch().protocolLabel}</Text>
                  </View>
                  <Text class="text-xs text-muted-foreground font-mono" style={{ numberOfLines: 1 }}>
                    {ch().baseUrl}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </DeckDisclosure>
      </Scroll>
    </View>
  );
}

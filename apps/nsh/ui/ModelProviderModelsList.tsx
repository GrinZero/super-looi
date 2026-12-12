import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { LlmChannelStatus, LlmModelItem } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton, IconButton, LoadingIndicator, TextField } from "./Controls";

/** Available models list and custom model ID addition section inside ModelProviderConnectionPanel. */
export function ModelProviderModelsList(props: {
  store: ReturnType<typeof createAppStore>;
  channel: () => LlmChannelStatus;
  isGloballyActiveChannel: () => boolean;
  localModelChoice: () => string;
  extraModelId: () => string;
  onChangeExtraModelId: (value: string) => void;
  onPickModel: (model: LlmModelItem) => void;
  onAddCustomModel: () => void;
}) {
  return (
    <View class="gap-2.5 border-t border-border pt-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-foreground text-sm font-semibold" role="header">
            {t("availableModels")}
          </Text>
          <If
            when={props.isGloballyActiveChannel()}
            else={
              <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                {props.store.llm().active
                  ? t("activeModel", { model: props.store.llm().active?.modelId })
                  : t("noModelSelected")}
              </Text>
            }
          >
            <View class="flex-row items-center gap-1.5">
              <View class="w-1.5 h-1.5 rounded-full bg-verified shrink-0" />
              <Text class="text-verified text-xs font-medium" style={{ numberOfLines: 1 }}>
                {t("activeForThisConversation")}
              </Text>
            </View>
          </If>
        </View>
        <If when={props.channel().hasApiKey || props.channel().hasOAuth}>
          <IconButton
            testID="refresh-provider-models"
            icon="refresh"
            kind="outline"
            label={t("refresh")}
            busy={props.store.isProviderModelsRefreshing(props.channel().providerId)}
            disabled={!props.store.ready()}
            onPress={() => {
              void props.store.refreshProviderModels(props.channel().providerId);
            }}
          />
        </If>
      </View>

      <View class="gap-1">
        <If when={!props.channel().modelsFetched}>
          <If
            when={
              (props.channel().hasApiKey || props.channel().hasOAuth) &&
              props.store.isProviderModelsRefreshing(props.channel().providerId)
            }
            else={
              <If
                when={Boolean(props.channel().modelsError)}
                else={
                  <Text class="text-muted-foreground text-xs py-1">
                    {props.channel().hasApiKey || props.channel().hasOAuth
                      ? t("loadingOnlineModels")
                      : t("connectToLoadAvailableModels")}
                  </Text>
                }
              >
                <Text role="alert" class="text-destructive text-xs py-1">
                  {props.channel().modelsError}
                </Text>
              </If>
            }
          >
            <View class="py-1.5">
              <LoadingIndicator inline label={t("loadingOnlineModels")} />
            </View>
          </If>
        </If>
        <If when={props.channel().modelsFetched && !props.channel().models.length}>
          <Text class="text-muted-foreground text-xs py-1">
            {t("noModelsReturnedEnterAModelId")}
          </Text>
        </If>
        <Each of={props.channel().models} key={(m) => m.id}>
          {(m) => {
            const defaultModelId = () =>
              props.channel().recommendedModels?.main?.[0] || props.channel().defaultModelId;
            const isGlobalActive = () =>
              props.isGloballyActiveChannel() && props.store.llm().active?.modelId === m().id;
            const hasGlobalActive = () =>
              props.isGloballyActiveChannel() && Boolean(props.store.llm().active?.modelId);
            const isChosen = () =>
              props.localModelChoice() === m().id ||
              (!props.localModelChoice() && !hasGlobalActive() && defaultModelId() === m().id);
            const active = () => isGlobalActive() || isChosen();

            return (
              <Button
                selected={active()}
                onPress={() => props.onPickModel(m())}
                class={
                  active()
                    ? "w-full min-h-11 px-3 py-2 rounded-xl border border-border bg-muted flex-row items-center justify-between gap-2 transition-colors duration-120 motion-reduce:transition-none active:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                    : "w-full min-h-11 px-3 py-2 rounded-xl border border-transparent hover:bg-muted active:bg-accent flex-row items-center justify-between gap-2 transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text
                      class={
                        active()
                          ? "text-foreground text-xs font-semibold"
                          : "text-foreground text-xs font-medium"
                      }
                      style={{ numberOfLines: 1 }}
                    >
                      {m().name || m().id}
                    </Text>
                    <If when={Boolean(m().name) && m().name !== m().id}>
                      <Text class="text-muted-foreground font-mono text-xs" style={{ numberOfLines: 1 }}>
                        {m().id}
                      </Text>
                    </If>
                  </View>
                  <If when={m().reasoning}>
                    <View class="px-1.5 py-0.5 rounded-md bg-secondary border border-border shrink-0">
                      <Text class="text-muted-foreground text-xs">{t("reasoning")}</Text>
                    </View>
                  </If>
                </View>
                <If
                  when={isGlobalActive()}
                  else={
                    <Text
                      class={
                        active()
                          ? "text-foreground text-xs font-semibold shrink-0"
                          : "text-muted-foreground text-xs shrink-0"
                      }
                    >
                      {props.channel().hasApiKey || props.channel().hasOAuth
                        ? t("select")
                        : t("selectLater")}
                    </Text>
                  }
                >
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <View class="w-1.5 h-1.5 rounded-full bg-verified" />
                    <Text class="text-verified text-xs font-semibold">{t("inUse")}</Text>
                  </View>
                </If>
              </Button>
            );
          }}
        </Each>
      </View>

      <View class="flex-row items-center gap-2 pt-1">
        <View class="flex-1 min-w-0">
          <TextField
            compact={true}
            mono={true}
            accessibilityLabel={t("customModelId")}
            testID="custom-extra-model-input"
            value={props.extraModelId()}
            onChange={props.onChangeExtraModelId}
            placeholder={t("customModelInputPlaceholder")}
            onSubmit={props.onAddCustomModel}
          />
        </View>
        <ActionButton
          label={t("addModelShort")}
          testID="add-custom-model-btn"
          compact={true}
          kind="quiet"
          disabled={!props.extraModelId().trim()}
          onPress={props.onAddCustomModel}
        />
      </View>
    </View>
  );
}

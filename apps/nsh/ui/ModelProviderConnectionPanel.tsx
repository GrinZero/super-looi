import { effect, safeAreaInsets, Scroll, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import type {
  CompatibleApiProtocol,
  LlmBrandId,
  LlmBrandStatus,
  LlmChannelStatus,
  LlmModelItem,
} from "../generated/looi-runtime.js";
import { t } from "../i18n";
import { uiMessage } from "../runtime/messages";
import type { createAppStore } from "../store";
import { ActionButton, TextField } from "./Controls";
import { readClipboardSecret } from "./clipboard-secret";
import {
  ModelOptionGroup,
  ModelSegmentedTabs,
  ModelStatusBadge,
} from "./ModelPrimitives";
import { ModelProviderModelsList } from "./ModelProviderModelsList";
import { ModelsOAuthSection } from "./ModelsOAuthSection";
import { OpenAiSetupBanner } from "./OpenAiSetupStep2";

const CUSTOM_PROTOCOLS: ReadonlyArray<{ value: CompatibleApiProtocol; label: string }> = [
  { value: "openai-completions", label: "OpenAI Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
];

/**
 * Single-column focused provider connection form + available model picker,
 * eliminating 4-column landscape crowding while keeping credentials and models accessible in one flow.
 */
export function ModelProviderConnectionPanel(props: {
  store: ReturnType<typeof createAppStore>;
  brandId: () => LlmBrandId;
  brand: () => LlmBrandStatus | undefined;
  rightInset?: () => number;
  showOpenAiGuide?: () => boolean;
  onOpenOpenAiGuide?: () => void;
}) {
  const insets = safeAreaInsets();
  const rightPadding = () => props.rightInset?.() ?? 0;

  const selectedChannelId = signal<string>("");
  const authMode = signal<"api_key" | "oauth">("api_key");
  const apiKey = signal("");
  const customApi = signal<CompatibleApiProtocol>("openai-completions");
  const customBaseUrl = signal("");
  const customModelId = signal("");
  const extraModelId = signal("");
  const saving = signal(false);
  const localModelChoice = signal("");

  let lastBrandId: LlmBrandId | null = null;
  effect(() => {
    const bId = props.brandId();
    const currentBrand = props.brand();
    if (!currentBrand || !currentBrand.channels.length) return;
    if (bId !== lastBrandId) {
      lastBrandId = bId;
      const activeProvider = props.store.llm().active?.providerId;
      const activeInBrand = currentBrand.channels.find((ch) => ch.providerId === activeProvider);
      selectedChannelId.set(activeInBrand?.providerId ?? currentBrand.channels[0].providerId);
    }
  });

  const channel = (): LlmChannelStatus => {
    const currentBrand = props.brand();
    if (!currentBrand || !currentBrand.channels.length) {
      return {
        providerId: "custom",
        label: t("compatibleEndpoint"),
        baseUrl: "",
        protocolLabel: "OpenAI Chat Completions",
        authTypes: ["api_key"],
        defaultModelId: "",
        hasApiKey: false,
        hasOAuth: false,
        oauthExpiresAt: null,
        models: [],
      };
    }
    return (
      currentBrand.channels.find((ch) => ch.providerId === selectedChannelId()) ??
      currentBrand.channels[0]
    );
  };

  let lastChannelKey = "";
  effect(() => {
    const ch = channel();
    const bId = props.brandId();
    const key = `${props.store.ready()}:${bId}:${ch.providerId}`;
    if (key === lastChannelKey) return;
    lastChannelKey = key;
    authMode.set(
      ch.hasOAuth || (!ch.hasApiKey && ch.authTypes.includes("oauth")) ? "oauth" : "api_key",
    );
    if (bId === "custom") {
      const custom = props.store.llm().custom;
      customApi.set(custom.api || "openai-completions");
      customBaseUrl.set(custom.baseUrl || "");
      customModelId.set(custom.modelId || "");
    }
    apiKey.set("");
    extraModelId.set("");
    localModelChoice.set("");
    if (
      props.store.ready() &&
      (ch.hasApiKey || ch.hasOAuth) &&
      !props.store.isProviderModelsRefreshing(ch.providerId)
    ) {
      void props.store.refreshProviderModels(ch.providerId);
    }
  });

  const isGloballyActiveChannel = () =>
    props.store.llm().active?.providerId === channel().providerId;

  const pasteApiKey = async () => {
    const providerId = channel().providerId;
    const text = await readClipboardSecret(props.store.notify);
    if (text && channel().providerId === providerId) apiKey.set(text);
  };

  const saveConfiguration = async () => {
    if (saving()) return;
    saving.set(true);
    try {
      const targetModel =
        localModelChoice().trim() ||
        customModelId().trim() ||
        channel().recommendedModels?.main?.[0] ||
        channel().defaultModelId ||
        "";
      if (props.brandId() === "custom") {
        await props.store.saveProviderApiKey({
          providerId: "custom",
          apiKey: apiKey().trim() || undefined,
          modelId: targetModel,
          custom: { api: customApi(), baseUrl: customBaseUrl().trim(), modelId: targetModel },
          setActive: true,
        });
      } else {
        await props.store.saveProviderApiKey({
          providerId: channel().providerId,
          apiKey: apiKey().trim() || undefined,
          modelId: targetModel,
          setActive: true,
        });
      }
      apiKey.set("");
    } catch (cause) {
      props.store.notify(
        cause instanceof Error
          ? cause.message
          : typeof cause === "string" && cause.trim()
            ? cause
            : String(cause || "@looi:couldNotSaveSettings"),
      );
    } finally {
      saving.set(false);
    }
  };

  const handlePickModel = async (modelItem: LlmModelItem) => {
    const ch = channel();
    if (ch.hasApiKey || ch.hasOAuth) {
      await props.store.selectActiveModel(ch.providerId, modelItem.id);
    } else {
      localModelChoice.set(modelItem.id);
      props.store.notify(uiMessage("selectPendingModel", { model: modelItem.id }));
    }
  };

  const handleAddCustomModel = async () => {
    const raw = extraModelId().trim();
    if (!raw) return;
    const ch = channel();
    if (ch.hasApiKey || ch.hasOAuth) {
      await props.store.selectActiveModel(ch.providerId, raw, true);
    } else {
      localModelChoice.set(raw);
      props.store.notify(uiMessage("addPendingModel", { model: raw }));
    }
    extraModelId.set("");
  };

  const confirmClearCredentials = async () => {
    const brandName = props.brand()?.label ?? channel().label;
    const result = await AlertDialog.show({
      title: t("modelConfirmClearCredTitle", { brand: brandName }),
      description: t("modelConfirmClearCredBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("modelConfirmClearCredConfirm"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      void props.store.removeProviderCredential(channel().providerId);
    }
  };

  return (
    <Scroll
      class="flex-1 min-h-0 bg-card"
      contentClass="pl-4 py-3 gap-4"
      contentStyle={{
        paddingRight: rightPadding() + 16,
        paddingBottom: Math.max(16, insets().bottom + 8),
      }}
    >
      {/* Connection Configuration Section */}
      <View class="gap-2.5">
        <View class="gap-0.5 pb-1">
          <View class="flex-row items-center justify-between gap-2">
            <Text
              class="text-foreground text-base font-bold flex-1 min-w-0"
              role="header"
              style={{ numberOfLines: 1 }}
            >
              {props.brand()?.label ?? t("modelService")}
            </Text>
            <If when={channel().hasApiKey || channel().hasOAuth}>
              <ModelStatusBadge tone="verified" label={t("credentialsSaved")} />
            </If>
          </View>
          <If when={props.brandId() === "custom" && Boolean(channel().baseUrl)}>
            <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
              {channel().baseUrl}
            </Text>
          </If>
        </View>

        <If
          when={
            props.brandId() === "openai" &&
            Boolean(props.showOpenAiGuide?.()) &&
            Boolean(props.onOpenOpenAiGuide)
          }
        >
          <OpenAiSetupBanner onStart={() => props.onOpenOpenAiGuide?.()} />
        </If>

        <If when={(props.brand()?.channels.length ?? 0) > 1}>
          <ModelOptionGroup
            layout="wrap"
            value={channel().providerId}
            items={(props.brand()?.channels ?? []).map((ch) => ({
              value: ch.providerId,
              label: ch.label,
              showDot: true,
              ready: ch.hasApiKey || ch.hasOAuth,
            }))}
            onChange={(providerId) => selectedChannelId.set(providerId)}
          />
        </If>

        <If when={props.brandId() === "custom"}>
          <View class="gap-2.5">
            <View class="gap-1.5">
              <Text class="text-muted-foreground text-xs font-medium">{t("apiProtocol")}</Text>
              <ModelOptionGroup
                layout="wrap"
                value={customApi()}
                items={CUSTOM_PROTOCOLS}
                onChange={(protocol) => customApi.set(protocol)}
              />
            </View>
            <View class="flex-row gap-2.5">
              <View class="flex-[1.3] min-w-0">
                <TextField
                  compact={true}
                  mono={true}
                  label={t("serviceEndpointHttps")}
                  testID="custom-base-url"
                  value={customBaseUrl()}
                  onChange={(v) => customBaseUrl.set(v)}
                  placeholder="https://api.example.com/v1"
                />
              </View>
              <View class="flex-1 min-w-0">
                <TextField
                  compact={true}
                  mono={true}
                  label={t("defaultModelId")}
                  testID="custom-model-id"
                  value={customModelId()}
                  onChange={(v) => customModelId.set(v)}
                  placeholder="gpt-4.1 / deepseek-chat"
                />
              </View>
            </View>
          </View>
        </If>

        <If when={channel().authTypes.includes("oauth") && channel().authTypes.includes("api_key")}>
          <ModelSegmentedTabs
            accessibilityLabel={t("authentication")}
            fullWidth={true}
            value={authMode()}
            items={[
              {
                value: "oauth",
                label: t("authTabOauth"),
                showDot: channel().hasOAuth,
                ready: channel().hasOAuth,
              },
              {
                value: "api_key",
                label: t("authTabApiKey"),
                showDot: channel().hasApiKey,
                ready: channel().hasApiKey,
              },
            ]}
            onChange={(mode) => authMode.set(mode)}
          />
        </If>

        <If
          when={
            channel().authTypes.includes("oauth") &&
            (authMode() === "oauth" || !channel().authTypes.includes("api_key"))
          }
          else={
            <View class="gap-2.5">
              <View class="flex-row items-end gap-2">
                <View class="flex-1 min-w-0">
                  <TextField
                    compact={true}
                    label="API Key"
                    testID="model-key"
                    value={apiKey()}
                    onChange={(v) => apiKey.set(v)}
                    masked={true}
                    revealable={true}
                    placeholder={
                      channel().hasApiKey
                        ? t("savedInTheSystemKeychainLeaveBlank")
                        : "sk-..."
                    }
                    onSubmit={saveConfiguration}
                  />
                </View>
                <ActionButton
                  label={t("voicePasteKey")}
                  testID="paste-model-key"
                  compact={true}
                  onPress={pasteApiKey}
                />
              </View>
              <View class="flex-row items-center justify-between gap-2 pt-0.5">
                <If when={channel().hasApiKey || channel().hasOAuth} else={<View />}>
                  <ActionButton
                    label={t("clearCredentials")}
                    testID="clear-provider-btn"
                    kind="danger"
                    compact={true}
                    onPress={() => void confirmClearCredentials()}
                  />
                </If>
                <ActionButton
                  label={saving() ? t("saving") : t("saveAndUseModel")}
                  testID="save-provider-btn"
                  kind="primary"
                  compact={true}
                  busy={saving()}
                  disabled={
                    !props.store.ready() ||
                    saving() ||
                    (!apiKey().trim() && !channel().hasApiKey) ||
                    (props.brandId() === "custom" &&
                      (!customBaseUrl().trim() || !customModelId().trim()))
                  }
                  onPress={saveConfiguration}
                />
              </View>
            </View>
          }
        >
          <ModelsOAuthSection store={props.store} brandId={props.brandId} channel={channel} />
        </If>
      </View>

      {/* Available Models Section */}
      <ModelProviderModelsList
        store={props.store}
        channel={channel}
        isGloballyActiveChannel={isGloballyActiveChannel}
        localModelChoice={localModelChoice}
        extraModelId={extraModelId}
        onChangeExtraModelId={(v) => extraModelId.set(v)}
        onPickModel={handlePickModel}
        onAddCustomModel={handleAddCustomModel}
      />
    </Scroll>
  );
}

import { effect, safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import type { CompatibleApiProtocol, LlmBrandId, LlmChannelStatus, LlmModelItem } from "../generated/looi-runtime.js";
import { t } from "../i18n";
import { uiMessage } from "../runtime/messages";
import type { createAppStore } from "../store";
import { ActionButton, IconButton, TextField } from "./Controls";
import { ModelOptionGroup, ModelSegmentedTabs, ModelSourceItem, ModelSourceRail, ModelStatusBadge, readClipboardSecret } from "./ModelPrimitives";
import { ModelsOAuthSection } from "./ModelsOAuthSection";
import { OpenAiSetupBanner } from "./OpenAiSetupStep2";

const CUSTOM_PROTOCOLS: ReadonlyArray<{ value: CompatibleApiProtocol; label: string }> = [
  { value: "openai-completions", label: "OpenAI Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
];

/** Unified text-LLM configuration workspace: source rail + connection form + available model picker. */
export function ModelsSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
  showOpenAiGuide?: () => boolean;
  onOpenOpenAiGuide?: () => void;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;
  const rightPadding = () => props.rightInset?.() ?? 0;

  const selectedBrandId = signal<LlmBrandId>("openai");
  const selectedChannelId = signal<string>("");
  const authMode = signal<"api_key" | "oauth">("api_key");
  const apiKey = signal("");
  const customApi = signal<CompatibleApiProtocol>("openai-completions");
  const customBaseUrl = signal("");
  const customModelId = signal("");
  const extraModelId = signal("");
  const saving = signal(false);
  const localModelChoice = signal("");

  let lastSyncedActiveBrand: LlmBrandId | null = null;
  effect(() => {
    const activeBrand = props.store.llm().active?.brandId ?? null;
    if (activeBrand && activeBrand !== lastSyncedActiveBrand) {
      lastSyncedActiveBrand = activeBrand;
      selectedBrandId.set(activeBrand);
    }
  });

  const brandId = (): LlmBrandId => selectedBrandId();
  const brand = () => props.store.llm().brands.find((item) => item.brandId === brandId());

  let lastBrandId: LlmBrandId | null = null;
  effect(() => {
    const bId = brandId();
    const currentBrand = brand();
    if (!currentBrand || !currentBrand.channels.length) return;
    if (bId !== lastBrandId) {
      lastBrandId = bId;
      const activeProvider = props.store.llm().active?.providerId;
      const activeInBrand = currentBrand.channels.find((ch) => ch.providerId === activeProvider);
      selectedChannelId.set(activeInBrand?.providerId ?? currentBrand.channels[0].providerId);
    }
  });

  const channel = (): LlmChannelStatus => {
    const currentBrand = brand();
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
    return currentBrand.channels.find((ch) => ch.providerId === selectedChannelId()) ?? currentBrand.channels[0];
  };

  let lastChannelKey = "";
  effect(() => {
    const ch = channel();
    const bId = brandId();
    const key = `${props.store.ready()}:${bId}:${ch.providerId}`;
    if (key === lastChannelKey) return;
    lastChannelKey = key;
    authMode.set(ch.hasOAuth || (!ch.hasApiKey && ch.authTypes.includes("oauth")) ? "oauth" : "api_key");
    if (bId === "custom") {
      const custom = props.store.llm().custom;
      customApi.set(custom.api || "openai-completions");
      customBaseUrl.set(custom.baseUrl || "");
      customModelId.set(custom.modelId || "");
    }
    apiKey.set("");
    extraModelId.set("");
    localModelChoice.set("");
    if (props.store.ready() && (ch.hasApiKey || ch.hasOAuth)) {
      void props.store.refreshProviderModels(ch.providerId);
    }
  });

  const isGloballyActiveChannel = () => props.store.llm().active?.providerId === channel().providerId;

  const pasteApiKey = async () => {
    const providerId = channel().providerId;
    const text = await readClipboardSecret(props.store.notify);
    if (text && channel().providerId === providerId) apiKey.set(text);
  };

  const saveConfiguration = async () => {
    if (saving()) return;
    saving.set(true);
    try {
      const targetModel = localModelChoice().trim() || customModelId().trim() || channel().defaultModelId || "";
      if (brandId() === "custom") {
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
      props.store.notify(cause instanceof Error ? cause.message : "@looi:couldNotSaveSettings");
    } finally {
      saving.set(false);
    }
  };

  const handlePickModel = async (modelItem: LlmModelItem) => {
    const ch = channel();
    if (ch.hasApiKey || ch.hasOAuth) await props.store.selectActiveModel(ch.providerId, modelItem.id);
    else {
      localModelChoice.set(modelItem.id);
      props.store.notify(uiMessage("selectPendingModel", { model: modelItem.id }));
    }
  };

  const handleAddCustomModel = async () => {
    const raw = extraModelId().trim();
    if (!raw) return;
    const ch = channel();
    if (ch.hasApiKey || ch.hasOAuth) await props.store.selectActiveModel(ch.providerId, raw, true);
    else {
      localModelChoice.set(raw);
      props.store.notify(uiMessage("addPendingModel", { model: raw }));
    }
    extraModelId.set("");
  };

  const renderConnectionSection = () => (
    <View class={wide() ? "gap-2.5" : "rounded-2xl border border-border bg-card p-4 gap-3"}>
      <View class="gap-1">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-semibold flex-1 min-w-0" role="header" style={{ numberOfLines: 1 }}>
            {brand()?.label ?? t("modelService")}
          </Text>
          <If when={channel().hasApiKey || channel().hasOAuth}>
            <ModelStatusBadge tone="verified" label={t("credentialsSaved")} />
          </If>
        </View>
        <Text class="text-muted-foreground text-xs font-mono" style={{ numberOfLines: 1 }}>
          {channel().baseUrl || (brandId() === "custom" ? t("customEndpoint") : t("officialEndpoint"))}
        </Text>
      </View>

      <If when={brandId() === "openai" && Boolean(props.showOpenAiGuide?.()) && Boolean(props.onOpenOpenAiGuide)}>
        <OpenAiSetupBanner onStart={() => props.onOpenOpenAiGuide?.()} />
      </If>

      <If when={(brand()?.channels.length ?? 0) > 1}>
        <View class="gap-1.5 border-t border-border pt-2.5">
          <Text class="text-muted-foreground text-xs font-medium">{t("connectionChannel")}</Text>
          <ModelOptionGroup
            layout="stack"
            value={channel().providerId}
            items={(brand()?.channels ?? []).map((ch) => ({
              value: ch.providerId,
              label: ch.label,
              showDot: true,
              ready: ch.hasApiKey || ch.hasOAuth,
            }))}
            onChange={(providerId) => selectedChannelId.set(providerId)}
          />
        </View>
      </If>

      <If when={brandId() === "custom"}>
        <View class="gap-2.5 border-t border-border pt-2.5">
          <View class="gap-1.5">
            <Text class="text-muted-foreground text-xs font-medium">{t("apiProtocol")}</Text>
            <ModelOptionGroup
              layout="stack"
              value={customApi()}
              items={CUSTOM_PROTOCOLS}
              onChange={(protocol) => customApi.set(protocol)}
            />
          </View>
          <TextField
            compact={true}
            mono={true}
            label={t("serviceEndpointHttps")}
            testID="custom-base-url"
            value={customBaseUrl()}
            onChange={(v) => customBaseUrl.set(v)}
            placeholder="https://api.example.com/v1"
          />
          <TextField
            compact={true}
            mono={true}
            label={t("defaultModelId")}
            testID="custom-model-id"
            value={customModelId()}
            onChange={(v) => customModelId.set(v)}
            placeholder="gpt-4.1 / deepseek-chat / claude-sonnet-4-5"
          />
        </View>
      </If>

      <If when={channel().authTypes.includes("oauth") && channel().authTypes.includes("api_key")}>
        <View class="gap-1.5 border-t border-border pt-2.5">
          <Text class="text-muted-foreground text-xs font-medium">{t("authentication")}</Text>
          <ModelSegmentedTabs
            accessibilityLabel={t("authentication")}
            fullWidth={true}
            value={authMode()}
            items={[
              { value: "oauth", label: t("authTabOauth"), showDot: channel().hasOAuth, ready: channel().hasOAuth },
              { value: "api_key", label: t("authTabApiKey"), showDot: channel().hasApiKey, ready: channel().hasApiKey },
            ]}
            onChange={(mode) => authMode.set(mode)}
          />
        </View>
      </If>

      <If
        when={channel().authTypes.includes("oauth") && (authMode() === "oauth" || !channel().authTypes.includes("api_key"))}
        else={
          <View class="gap-2.5 border-t border-border pt-2.5">
            <View class="flex-row items-end gap-2">
              <View class="flex-1 min-w-0">
                <TextField
                  compact={true}
                  label="API Key"
                  testID="model-key"
                  value={apiKey()}
                  onChange={(v) => apiKey.set(v)}
                  masked={true}
                  placeholder={channel().hasApiKey ? t("savedInTheSystemKeychainLeaveBlank") : "sk-..."}
                  onSubmit={saveConfiguration}
                />
              </View>
              <ActionButton label={t("voicePasteKey")} testID="paste-model-key" compact={true} onPress={pasteApiKey} />
            </View>
            <View class="flex-row items-center justify-between gap-2 pt-0.5">
              <If when={channel().hasApiKey || channel().hasOAuth} else={<View />}>
                <ActionButton
                  label={t("clearCredentials")}
                  testID="clear-provider-btn"
                  kind="danger"
                  compact={true}
                  onPress={() => props.store.removeProviderCredential(channel().providerId)}
                />
              </If>
              <ActionButton
                label={saving() ? t("saving") : t("saveAndUseModel")}
                testID="save-provider-btn"
                kind="primary"
                compact={true}
                disabled={
                  !props.store.ready() ||
                  saving() ||
                  (!apiKey().trim() && !channel().hasApiKey) ||
                  (brandId() === "custom" && (!customBaseUrl().trim() || !customModelId().trim()))
                }
                onPress={saveConfiguration}
              />
            </View>
          </View>
        }
      >
        <ModelsOAuthSection store={props.store} brandId={brandId} channel={channel} />
      </If>
    </View>
  );

  const renderModelsHeader = () => (
    <View class="flex-row items-center justify-between gap-2">
      <View class="flex-1 min-w-0 gap-0.5">
        <Text class="text-foreground text-sm font-semibold" role="header">{t("availableModels")}</Text>
        <If
          when={isGloballyActiveChannel()}
          else={
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {props.store.llm().active ? t("activeModel", { model: props.store.llm().active?.modelId }) : t("noModelSelected")}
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
      <If when={channel().hasApiKey || channel().hasOAuth}>
        <IconButton
          testID="refresh-provider-models"
          icon="refresh"
          kind="outline"
          label={t("refresh")}
          busy={props.store.isProviderModelsRefreshing(channel().providerId)}
          disabled={!props.store.ready()}
          onPress={() => { void props.store.refreshProviderModels(channel().providerId); }}
        />
      </If>
    </View>
  );

  const renderModelsRows = () => (
    <View class="gap-1">
      <If when={!channel().modelsFetched}>
        <Text class="text-muted-foreground text-xs py-3 px-1">
          {channel().hasApiKey || channel().hasOAuth
            ? props.store.isProviderModelsRefreshing(channel().providerId)
              ? t("loadingOnlineModels")
              : channel().modelsError || t("loadingOnlineModels")
            : t("connectToLoadAvailableModels")}
        </Text>
      </If>
      <If when={channel().modelsFetched && !channel().models.length}>
        <Text class="text-muted-foreground text-xs py-3 px-1">{t("noModelsReturnedEnterAModelId")}</Text>
      </If>
      <Each of={channel().models} key={(m) => m.id}>
        {(m) => {
          const isGlobalActive = () => isGloballyActiveChannel() && props.store.llm().active?.modelId === m().id;
          const isChosen = () => localModelChoice() === m().id || (!localModelChoice() && channel().defaultModelId === m().id);
          const active = () => isGlobalActive() || isChosen();

          return (
            <Button
              selected={active()}
              onPress={() => handlePickModel(m())}
              class={
                active()
                  ? "w-full min-h-11 px-3 py-2 rounded-xl border border-border bg-muted flex-row items-center justify-between gap-2 transition-colors duration-120 motion-reduce:transition-none active:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  : "w-full min-h-11 px-3 py-2 rounded-xl border border-transparent hover:bg-muted active:bg-accent flex-row items-center justify-between gap-2 transition-colors duration-120 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
              }
            >
              <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text
                    class={active() ? "text-foreground font-mono text-xs font-semibold" : "text-foreground font-mono text-xs font-medium"}
                    style={{ numberOfLines: 1 }}
                  >
                    {m().id}
                  </Text>
                  <If when={m().name !== m().id}>
                    <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>{m().name}</Text>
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
                  <Text class={active() ? "text-foreground text-xs font-semibold shrink-0" : "text-muted-foreground text-xs shrink-0"}>
                    {channel().hasApiKey || channel().hasOAuth ? t("select") : t("selectLater")}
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
  );

  const renderAddCustomModelBar = () => (
    <View class="flex-row items-center gap-2">
      <View class="flex-1 min-w-0">
        <TextField
          compact={true}
          mono={true}
          accessibilityLabel={t("customModelId")}
          testID="custom-extra-model-input"
          value={extraModelId()}
          onChange={(v) => extraModelId.set(v)}
          placeholder={t("customModelInputPlaceholder")}
          onSubmit={handleAddCustomModel}
        />
      </View>
      <ActionButton
        label={t("addModelShort")}
        testID="add-custom-model-btn"
        compact={true}
        kind="quiet"
        disabled={!extraModelId().trim()}
        onPress={handleAddCustomModel}
      />
    </View>
  );

  const renderSourceRail = () => (
    <ModelSourceRail accessibilityLabel={t("modelService")}>
      <Each of={props.store.llm().brands} key={(b) => b.brandId}>
        {(b) => {
          const hasCreds = () => b().configured || b().channels.some((c) => c.hasApiKey || c.hasOAuth);
          return (
            <ModelSourceItem
              testID={`brand-${b().brandId}`}
              label={b().label}
              selected={selectedBrandId() === b().brandId}
              configured={hasCreds()}
              active={props.store.llm().active?.brandId === b().brandId}
              onPress={() => selectedBrandId.set(b().brandId)}
            />
          );
        }}
      </Each>
    </ModelSourceRail>
  );

  return (
    <If
      when={wide()}
      else={
        <View class="flex-1 min-h-0 min-w-0 bg-background">
          {renderSourceRail()}
          <Scroll class="flex-1 min-h-0" contentClass="p-3 gap-3 pb-6">
            {renderConnectionSection()}
            <View class="rounded-2xl border border-border bg-card p-4 gap-3">
              <View class="border-b border-border pb-2.5">{renderModelsHeader()}</View>
              {renderModelsRows()}
              <View class="border-t border-border pt-3">{renderAddCustomModelBar()}</View>
            </View>
          </Scroll>
        </View>
      }
    >
      <View class="flex-1 flex-row min-h-0 min-w-0 bg-card">
        {renderSourceRail()}
        <View style={{ flexGrow: 5.1, flexShrink: 1, flexBasis: 0, minWidth: 0, minHeight: 0 }} class="bg-card border-r border-border">
          <Scroll
            class="flex-1 min-h-0"
            contentClass="px-3.5 py-3 gap-2.5"
            contentStyle={{ paddingBottom: Math.max(14, insets().bottom) }}
          >
            {renderConnectionSection()}
          </Scroll>
        </View>
        <View style={{ flexGrow: 4.9, flexShrink: 1, flexBasis: rightPadding(), minWidth: 0, minHeight: 0 }} class="bg-card">
          <View class="pl-3.5 py-2.5 border-b border-border shrink-0" style={{ paddingRight: rightPadding() + 14 }}>
            {renderModelsHeader()}
          </View>
          <Scroll class="flex-1 min-h-0" contentClass="pl-2.5 py-2" contentStyle={{ paddingRight: rightPadding() + 10 }}>
            {renderModelsRows()}
          </Scroll>
          <View
            class="pl-3.5 py-2.5 border-t border-border bg-card shrink-0"
            style={{ paddingRight: rightPadding() + 14, paddingBottom: Math.max(10, insets().bottom) }}
          >
            {renderAddCustomModelBar()}
          </View>
        </View>
      </View>
    </If>
  );
}

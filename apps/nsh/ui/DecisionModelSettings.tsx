import { Clipboard, effect, safeAreaInsets, Scroll, signal, Text, View, windowSize } from "nsh";
import { t } from "../i18n";
import {
  decisionProtocols,
  decisionProviders,
  isCustomDecision,
  type DecisionProtocol,
  type DecisionProviderId,
} from "../runtime/decision-catalog";
import { nativeErrorReason, uiMessage } from "../runtime/messages";
import type { createAppStore } from "../store";
import { ActionButton, ExternalLink, SelectField, TextField } from "./Controls";
import {
  ModelSegmentedTabs,
  ModelSourceItem,
  ModelSourceRail,
  ModelStatusBadge,
} from "./ModelPrimitives";

const CUSTOM_GATEWAY_IDS = ["openrouter", "vercel", "custom"] as const;

/** Unified decision-model settings workspace: source rail + focused single-pane provider form. */
export function DecisionModelSettings(props: {
  store: ReturnType<typeof createAppStore>;
  rightInset?: () => number;
}) {
  const insets = safeAreaInsets();
  const wide = () => windowSize().width >= 600;
  const rightPadding = () => props.rightInset?.() ?? 0;

  const selectedDecision = signal<DecisionProviderId | null>(null);
  const lastCustomDecision = signal<DecisionProviderId | null>(null);
  const endpoint = signal("");
  const model = signal("");
  const apiKey = signal("");
  const protocol = signal<DecisionProtocol>("openai");

  const provider = (): DecisionProviderId =>
    selectedDecision() ?? props.store.decisionSettings()?.active ?? "jev";
  const profile = () =>
    props.store.decisionSettings()?.profiles.find((item) => item.id === provider());
  const manual = () => provider() === "custom";
  const guide = () => decisionProviders[manual() ? protocol() : provider()];

  effect(() => {
    const saved = profile();
    if (saved) {
      endpoint.set(saved.endpoint);
      model.set(saved.model);
      protocol.set(saved.protocol);
      apiKey.set("");
    }
  });

  const selectProvider = (id: DecisionProviderId) => {
    if (isCustomDecision(id)) lastCustomDecision.set(id);
    selectedDecision.set(id);
  };

  const pasteApiKey = async () => {
    try {
      const text = (await Clipboard.readText()).trim();
      if (text) apiKey.set(text);
      else props.store.notify(uiMessage("voiceClipboardEmpty"));
    } catch (error) {
      props.store.notify(uiMessage("voiceClipboardReadError", { reason: nativeErrorReason(error) }));
    }
  };

  const save = () => {
    try {
      props.store.saveDecisionSettings({
        provider: provider(),
        protocol: protocol(),
        endpoint: endpoint(),
        model: model(),
        apiKey: apiKey(),
      });
      apiKey.set("");
    } catch (error) {
      props.store.notify(error instanceof Error ? error.message : String(error));
    }
  };

  const statusTone = (): "verified" | "muted" =>
    profile()?.hasKey ? "verified" : "muted";

  const statusLabel = () => {
    const p = profile();
    if (!p?.hasKey) return t("voiceUnconfiguredBadge");
    if (props.store.decisionSettings()?.active === provider()) return t("inUse");
    return t("voiceConfiguredBadge");
  };

  const customProfiles = () =>
    props.store.decisionSettings()?.profiles.filter((item) => isCustomDecision(item.id)) ?? [];

  const renderSourceRail = () => (
    <ModelSourceRail accessibilityLabel={t("decisionModels")}>
      <Each
        of={
          props.store
            .decisionSettings()
            ?.profiles.filter((item) => !isCustomDecision(item.id)) ?? []
        }
        key={(item) => item.id}
      >
        {(item) => {
          const isSelected = () => provider() === item().id;
          const isActive = () =>
            props.store.decisionSettings()?.active === item().id && item().hasKey;
          return (
            <ModelSourceItem
              testID={`decision-provider-${item().id}`}
              label={item().label}
              selected={isSelected()}
              configured={item().hasKey}
              active={isActive()}
              onPress={() => selectProvider(item().id)}
            />
          );
        }}
      </Each>
      <ModelSourceItem
        testID="decision-provider-custom"
        label={t("decisionCustom")}
        selected={isCustomDecision(provider())}
        configured={customProfiles().some((item) => item.hasKey)}
        active={customProfiles().some(
          (item) => props.store.decisionSettings()?.active === item.id && item.hasKey,
        )}
        onPress={() => {
          const active = props.store.decisionSettings()?.active;
          selectProvider(
            lastCustomDecision() ??
              (active && isCustomDecision(active) ? active : "openrouter"),
          );
        }}
      />
    </ModelSourceRail>
  );

  const renderInspectorForm = () => (
    <View class={wide() ? "gap-3.5" : "rounded-2xl border border-border bg-card p-4 gap-3.5"}>
      <View class="flex-row items-center justify-between gap-2 pb-2.5 border-b border-border">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-foreground text-sm font-semibold" role="header">
            {manual() ? t("customEndpoint") : guide().label}
          </Text>
          <If when={!manual()}>
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {decisionProtocols[protocol()]}
            </Text>
          </If>
        </View>
        <View class="flex-row items-center gap-2 shrink-0">
          <If when={manual()}>
            <SelectField
              compact={true}
              accessibilityLabel={t("apiProtocol")}
              value={protocol()}
              items={(Object.keys(decisionProtocols) as DecisionProtocol[]).map(
                (value) => ({ value, title: decisionProtocols[value] }),
              )}
              onChange={(value) => protocol.set(value)}
            />
          </If>
          <ModelStatusBadge tone={statusTone()} label={statusLabel()} />
        </View>
      </View>

      <If when={isCustomDecision(provider())}>
        <ModelSegmentedTabs
          accessibilityLabel={t("decisionCustom")}
          value={provider()}
          items={CUSTOM_GATEWAY_IDS.map((id) => ({
            value: id,
            testID: `decision-preset-${id}`,
            label:
              id === "custom"
                ? t("decisionManual")
                : id === "vercel"
                  ? "Vercel"
                  : decisionProviders[id].label,
            showDot: true,
            ready: Boolean(
              props.store.decisionSettings()?.profiles.find((p) => p.id === id)?.hasKey,
            ),
          }))}
          onChange={(id) => selectProvider(id)}
        />
      </If>

      <View class={wide() ? "flex-row gap-3" : "gap-3"}>
        <View class={wide() ? "flex-[6] min-w-0" : ""}>
          <TextField
            compact={true}
            mono={true}
            label={t("serviceEndpointHttps")}
            value={endpoint()}
            onChange={(value) => endpoint.set(value)}
            placeholder="https://api.example.com/v1/decisions"
          />
        </View>
        <View class={wide() ? "flex-[4] min-w-0" : ""}>
          <TextField
            compact={true}
            mono={true}
            label={t("defaultModelId")}
            value={model()}
            onChange={(value) => model.set(value)}
            placeholder="jev-latest"
          />
        </View>
      </View>

      <View class="gap-1.5">
        <View class="flex-row items-end gap-2">
          <View class="flex-1 min-w-0">
            <TextField
              compact={true}
              label={t("apiKey")}
              masked={true}
              value={apiKey()}
              onChange={(value) => apiKey.set(value)}
              placeholder={
                profile()?.hasKey ? t("savedSecurelyLeaveBlankForTheSame") : "sk-..."
              }
              onSubmit={save}
            />
          </View>
          <ActionButton
            label={t("voicePasteKey")}
            compact={true}
            onPress={pasteApiKey}
          />
        </View>
        <Text class="text-muted-foreground text-xs">
          {manual() ? t("decisionManualHint") : t("decisionSetupHint")}
        </Text>
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <View class="flex-row flex-wrap items-center gap-1">
          <ExternalLink
            label={manual() ? t("decisionProtocolDocs") : t("officialDocumentation")}
            href={guide().docs}
            testID="decision-provider-guide"
            onError={(message) => props.store.notify(message)}
          />
          <If when={!manual()}>
            <ExternalLink
              label={t("decisionGetKey")}
              href={guide().keys}
              testID="decision-provider-keys"
              onError={(message) => props.store.notify(message)}
            />
          </If>
        </View>
        <ActionButton
          compact={true}
          label={t("saveAndUseModel")}
          kind="primary"
          onPress={save}
          disabled={!props.store.decisionSettings() || !endpoint().trim() || !model().trim()}
        />
      </View>
    </View>
  );

  return (
    <If
      when={wide()}
      else={
        <View class="flex-1 min-h-0 min-w-0 bg-background">
          {renderSourceRail()}
          <Scroll class="flex-1 min-h-0" contentClass="p-3 pb-6">
            {renderInspectorForm()}
          </Scroll>
        </View>
      }
    >
      <View class="flex-1 flex-row min-h-0 min-w-0 bg-card">
        {renderSourceRail()}
        <View class="flex-1 min-w-0 min-h-0 bg-card">
          <Scroll
            class="flex-1 min-h-0"
            contentClass="px-5 py-3.5"
            contentStyle={{
              paddingRight: rightPadding() + 20,
              paddingBottom: Math.max(14, insets().bottom),
            }}
          >
            {renderInspectorForm()}
          </Scroll>
        </View>
      </View>
    </If>
  );
}

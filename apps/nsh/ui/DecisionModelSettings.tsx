import { effect, safeAreaInsets, Scroll, signal, Text, View } from "nsh";
import { t } from "../i18n";
import {
  decisionProtocols,
  decisionProviders,
  isCustomDecision,
  type DecisionProtocol,
  type DecisionProviderId,
} from "../runtime/decision-catalog";
import type { createAppStore } from "../store";
import { ActionButton, ExternalLink, LoadingIndicator, SelectField, TextField } from "./Controls";
import { readClipboardSecret } from "./clipboard-secret";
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
  const rightPadding = () => props.rightInset?.() ?? 0;

  const selectedDecision = signal<DecisionProviderId | null>(null);
  const lastCustomDecision = signal<DecisionProviderId | null>(null);
  const endpoint = signal("");
  const model = signal("");
  const apiKey = signal("");
  const protocol = signal<DecisionProtocol>("openai");
  const saving = signal(false);
  const customizePreset = signal(false);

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
    customizePreset.set(false);
    selectedDecision.set(id);
  };

  const pasteApiKey = async () => {
    const text = await readClipboardSecret(props.store);
    if (text) apiKey.set(text);
  };

  const save = async () => {
    if (saving()) return;
    saving.set(true);
    try {
      await props.store.saveDecisionSettings({
        provider: provider(),
        protocol: protocol(),
        endpoint: endpoint(),
        model: model(),
        apiKey: apiKey(),
      });
      apiKey.set("");
    } catch {
      // `store.saveDecisionSettings` already reports transparent error toast via `fail(error)`.
    } finally {
      saving.set(false);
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

  const endpointError = () => {
    const raw = endpoint().trim();
    if (!raw) return undefined;
    return /^https:\/\//i.test(raw) ? undefined : t("decisionHttpsRequired");
  };

  const renderInspectorForm = () => (
    <View class="gap-3.5">
      <View class="flex-row items-center justify-between gap-2 pb-1">
        <Text class="text-foreground text-base font-bold flex-1 min-w-0" role="header" style={{ numberOfLines: 1 }}>
          {manual() ? t("customEndpoint") : guide().label}
        </Text>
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

      <If when={!props.store.decisionSettings()}>
        <LoadingIndicator inline={true} label={t("modelLoadingList")} />
      </If>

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

      <If
        when={manual() || customizePreset() || Boolean(endpointError())}
        else={
          <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-muted px-3 py-2">
            <Text class="text-muted-foreground text-xs font-mono flex-1 min-w-0" style={{ numberOfLines: 1 }}>
              {model() || profile()?.model || "—"}
            </Text>
            <ActionButton
              label={t("modelDecisionCustomizeToggle")}
              testID="decision-customize-toggle"
              kind="quiet"
              compact={true}
              onPress={() => customizePreset.set(true)}
            />
          </View>
        }
      >
        <View class="flex-row gap-3">
          <View class="flex-[6] min-w-0">
            <TextField
              compact={true}
              mono={true}
              label={t("serviceEndpointHttps")}
              value={endpoint()}
              error={endpointError()}
              onChange={(value) => endpoint.set(value)}
              placeholder="https://api.example.com/v1/decisions"
            />
          </View>
          <View class="flex-[4] min-w-0">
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
      </If>

        <View class="flex-row items-end gap-2">
          <View class="flex-1 min-w-0">
            <TextField
              compact={true}
              label={t("apiKey")}
              masked={true}
              revealable={true}
              value={apiKey()}
              onChange={(value) => apiKey.set(value)}
              placeholder={
                profile()?.hasKey ? t("savedSecurelyLeaveBlankForTheSame") : "sk-..."
              }
              onSubmit={() => void save()}
            />
          </View>
          <ActionButton
            label={t("voicePasteKey")}
            compact={true}
            onPress={pasteApiKey}
          />
        </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <View class="flex-row flex-wrap items-center gap-1">
          <ExternalLink
            label={manual() ? t("decisionProtocolDocs") : t("officialDocumentation")}
            href={guide().docs}
            testID="decision-provider-guide"
            onError={(message) => props.store.notifyError(message)}
          />
          <If when={!manual()}>
            <ExternalLink
              label={t("decisionGetKey")}
              href={guide().keys}
              testID="decision-provider-keys"
              onError={(message) => props.store.notifyError(message)}
            />
          </If>
        </View>
        <ActionButton
          compact={true}
          label={saving() ? t("saving") : t("saveAndUseModel")}
          kind="primary"
          busy={saving()}
          onPress={() => void save()}
          disabled={
            saving() ||
            !props.store.decisionSettings() ||
            !endpoint().trim() ||
            Boolean(endpointError()) ||
            !model().trim()
          }
        />
      </View>
    </View>
  );

  return (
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
  );
}

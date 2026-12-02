import { effect, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { decisionProviders, decisionProtocols, isCustomDecision, type DecisionProtocol, type DecisionProviderId } from "../runtime/decision-catalog";
import type { createAppStore } from "../store";
import { ModelSettingsLayout } from "./ModelSettingsLayout";
import { ActionButton, ExternalLink, SelectField, TextField } from "./Controls";

export function DecisionModelSettings(props: {
  store: ReturnType<typeof createAppStore>;
  provider: DecisionProviderId;
  onSelect: (id: DecisionProviderId) => void;
}) {
  const endpoint = signal("");
  const model = signal("");
  const apiKey = signal("");
  const protocol = signal<DecisionProtocol>("openai");
  const profile = () => props.store.decisionSettings()?.profiles.find(item => item.id === props.provider);
  const manual = () => props.provider === "custom";
  const guide = () => decisionProviders[manual() ? protocol() : props.provider];
  effect(() => {
    const saved = profile();
    if (saved) {
      endpoint.set(saved.endpoint);
      model.set(saved.model);
      protocol.set(saved.protocol);
      apiKey.set("");
    }
  });

  function save() {
    try {
      props.store.saveDecisionSettings({ provider: props.provider, protocol: protocol(), endpoint: endpoint(), model: model(), apiKey: apiKey() });
      apiKey.set("");
    } catch (error) {
      props.store.notify(error instanceof Error ? error.message : String(error));
    }
  }

  const connection = () => (
    <View class="rounded-2xl border border-border bg-card p-4 gap-2">
      <View class="flex-row items-center justify-between gap-2">
        <View class="gap-0.5">
          <Text class="text-foreground text-sm font-semibold">{manual() ? t("customEndpoint") : guide().label}</Text>
          <If when={!manual()}><Text class="text-muted-foreground text-xs">{decisionProtocols[protocol()]}</Text></If>
        </View>
        <If when={manual()}>
          <SelectField compact={true} accessibilityLabel={t("apiProtocol")} value={protocol()}
            items={(Object.keys(decisionProtocols) as DecisionProtocol[]).map(value => ({ value, title: decisionProtocols[value] }))}
            onChange={value => protocol.set(value)} />
        </If>
      </View>
      <If when={isCustomDecision(props.provider)}>
        <View class="flex-row flex-wrap gap-1">
          {(["openrouter", "vercel", "custom"] as const).map(id => (
            <ActionButton compact={true} label={id === "custom" ? t("decisionManual") : id === "vercel" ? "Vercel" : decisionProviders[id].label}
              testID={`decision-preset-${id}`} kind={props.provider === id ? "primary" : "quiet"} onPress={() => props.onSelect(id)} />
          ))}
        </View>
      </If>
      <TextField compact={true} label={t("serviceEndpointHttps")} value={endpoint()} onChange={value => endpoint.set(value)} />
      <TextField compact={true} label={t("defaultModelId")} value={model()} onChange={value => model.set(value)} />
    </View>
  );

  const credentials = () => (
    <View class="rounded-2xl border border-border bg-card p-4 gap-2">
      <TextField compact={true} label={t("apiKey")} masked={true} value={apiKey()} onChange={value => apiKey.set(value)}
        placeholder={profile()?.hasKey ? t("savedSecurelyLeaveBlankForTheSame") : ""} />
      <Text class="text-muted-foreground text-xs">{manual() ? t("decisionManualHint") : t("decisionSetupHint")}</Text>
      <View class="flex-row flex-wrap items-center gap-1">
        <ExternalLink label={manual() ? t("decisionProtocolDocs") : t("officialDocumentation")} href={guide().docs}
          testID="decision-provider-guide" onError={message => props.store.notify(message)} />
        <If when={!manual()}>
          <ExternalLink label={t("decisionGetKey")} href={guide().keys}
            testID="decision-provider-keys" onError={message => props.store.notify(message)} />
        </If>
      </View>
      <If when={profile()?.hasKey && props.store.decisionSettings()?.active === props.provider}>
        <Text class="text-verified text-xs">{t("activeModel", { model: profile()?.model })}</Text>
      </If>
      <ActionButton compact={true} label={t("saveAndUseModel")} kind="primary" onPress={save}
        disabled={!props.store.decisionSettings() || !endpoint().trim() || !model().trim()} />
    </View>
  );

  return <ModelSettingsLayout left={connection} right={credentials} />;
}

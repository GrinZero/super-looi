import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { decisionProviders, decisionProtocols, isCustomDecision, type DecisionProtocol, type DecisionProviderId } from "../runtime/decision-catalog";
import type { createAppStore } from "../store";
import { ActionButton, ExternalLink, TextField } from "./Controls";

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

  return (
    <Scroll class="flex-1" contentClass="p-4">
      <View class="rounded-2xl border border-border bg-card p-4 gap-3">
        <If when={isCustomDecision(props.provider)}>
          <View class="flex-row flex-wrap gap-2">
            {(["openrouter", "vercel", "custom"] as const).map(id => (
              <ActionButton compact={true} label={id === "custom" ? t("decisionManual") : decisionProviders[id].label}
                testID={`decision-preset-${id}`} kind={props.provider === id ? "primary" : "quiet"} onPress={() => props.onSelect(id)} />
            ))}
          </View>
        </If>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-sm font-semibold">{manual() ? t("customEndpoint") : guide().label} · {decisionProtocols[protocol()]}</Text>
          <View class="flex-row items-center gap-1">
            <ExternalLink label={manual() ? t("decisionProtocolDocs") : t("officialDocumentation")} href={guide().docs}
              testID="decision-provider-guide" onError={message => props.store.notify(message)} />
            <If when={!manual()}>
              <ExternalLink label={t("decisionGetKey")} href={guide().keys}
                testID="decision-provider-keys" onError={message => props.store.notify(message)} />
            </If>
          </View>
        </View>
        <Text class="text-muted-foreground text-xs">{manual() ? t("decisionManualHint") : t("decisionSetupHint")}</Text>
        <If when={manual()}>
          <View class="flex-row flex-wrap gap-2">
            {(Object.keys(decisionProtocols) as DecisionProtocol[]).map(id => (
              <ActionButton compact={true} label={decisionProtocols[id]} kind={protocol() === id ? "primary" : "quiet"}
                onPress={() => protocol.set(id)} />
            ))}
          </View>
        </If>
        <If when={profile()?.hasKey && props.store.decisionSettings()?.active === props.provider}>
          <Text class="text-verified text-xs">{t("activeModel", { model: profile()?.model })}</Text>
        </If>
        <TextField label={t("serviceEndpointHttps")} value={endpoint()} onChange={value => endpoint.set(value)} />
        <TextField label={t("defaultModelId")} value={model()} onChange={value => model.set(value)} />
        <TextField label={t("apiKey")} masked={true} value={apiKey()} onChange={value => apiKey.set(value)}
          placeholder={profile()?.hasKey ? t("savedSecurelyLeaveBlankForTheSame") : ""} />
        <ActionButton label={t("saveAndUseModel")} kind="primary" onPress={save}
          disabled={!props.store.decisionSettings() || !endpoint().trim() || !model().trim()} />
      </View>
    </Scroll>
  );
}

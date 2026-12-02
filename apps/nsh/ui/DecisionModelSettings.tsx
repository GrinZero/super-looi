import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton, TextField } from "./Controls";

export function DecisionModelSettings(props: { store: ReturnType<typeof createAppStore> }) {
  const endpoint = signal("");
  const model = signal("");
  const apiKey = signal("");
  effect(() => {
    const saved = props.store.decisionSettings();
    if (saved) {
      endpoint.set(saved.endpoint);
      model.set(saved.model);
      apiKey.set("");
    }
  });

  function save() {
    try {
      props.store.saveDecisionSettings({ endpoint: endpoint(), model: model(), apiKey: apiKey() });
      apiKey.set("");
    } catch (error) {
      props.store.notify(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <Scroll class="flex-1" contentClass="p-4">
      <View class="rounded-2xl border border-border bg-card p-4 gap-3">
        <Text class="text-foreground text-sm font-semibold">{t("decisionModels")} · System One</Text>
        <TextField label={t("serviceEndpointHttps")} value={endpoint()} onChange={value => endpoint.set(value)} />
        <TextField label={t("defaultModelId")} value={model()} onChange={value => model.set(value)} />
        <TextField label={t("apiKey")} masked={true} value={apiKey()} onChange={value => apiKey.set(value)}
          placeholder={props.store.decisionSettings()?.hasKey ? t("savedSecurelyLeaveBlankForTheSame") : ""} />
        <ActionButton label={t("saveAndUseModel")} kind="primary" onPress={save}
          disabled={!props.store.decisionSettings() || !endpoint().trim() || !model().trim()} />
      </View>
    </Scroll>
  );
}

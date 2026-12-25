import { t, translateMessage } from "../i18n";
import { nativeErrorReason, uiMessage } from "../runtime/messages";
import { Clipboard, effect, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import type {
  CascadedLocalAsrModelId,
  CascadedModelId,
  CascadedPausePreset,
  CascadedVoiceConfig,
} from "../generated/looi-runtime.js";
import type { createAppStore } from "../store";
import { CascadedModelCard } from "./CascadedModelCard";
import { CascadedTtsSlot } from "./CascadedTtsSlot";
import { ActionButton, SelectField, ToggleSwitch } from "./Controls";

const LOCAL_MODELS: Array<{ value: CascadedLocalAsrModelId; title: string }> = [
  { value: "sensevoice", title: "SenseVoiceSmall INT8 · 241 MB" },
  { value: "whisper-small", title: "Whisper Small INT8 · 375 MB" },
  { value: "whisper-turbo", title: "Whisper Large-v3-Turbo INT8 · 1.04 GB" },
];

const PAUSE_PRESETS: ReadonlyArray<{
  id: CascadedPausePreset;
  labelKey: "cascadedPauseFast" | "cascadedPauseBalanced" | "cascadedPausePatient";
}> = [
  { id: "fast", labelKey: "cascadedPauseFast" },
  { id: "balanced", labelKey: "cascadedPauseBalanced" },
  { id: "patient", labelKey: "cascadedPausePatient" },
];

/** Landscape-friendly settings panel for Cascaded Voice mode (3 slots, pause presets, streaming toggle, and model cards). */
export function CascadedVoiceSettings(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const initial = props.store.cascadedConfig();
  const cloudAsrUrlDraft = signal(initial.cloudAsrBaseUrl);
  const cloudAsrModelDraft = signal(initial.cloudAsrModel);
  const cloudAsrKeyDraft = signal("");
  const showCloudAsrKey = signal(false);
  const asrError = signal("");
  const savingCloudAsr = signal(false);
  const llmCustomExpanded = signal(initial.llmOverride !== null);
  const advancedOpen = signal(initial.llmOverride !== null);
  const modelActionBusy = signal<CascadedModelId | null>(null);
  const releasingModels = signal(false);

  let syncedAsrUrl = initial.cloudAsrBaseUrl;
  let syncedAsrModel = initial.cloudAsrModel;
  effect(() => {
    const next = props.store.cascadedConfig();
    if (next.cloudAsrBaseUrl !== syncedAsrUrl) {
      if (cloudAsrUrlDraft() === syncedAsrUrl) cloudAsrUrlDraft.set(next.cloudAsrBaseUrl);
      syncedAsrUrl = next.cloudAsrBaseUrl;
    }
    if (next.cloudAsrModel !== syncedAsrModel) {
      if (cloudAsrModelDraft() === syncedAsrModel) cloudAsrModelDraft.set(next.cloudAsrModel);
      syncedAsrModel = next.cloudAsrModel;
    }
  });

  let lastZipformerDownloading = false;
  effect(() => {
    const downloading = props.store.cascadedModels()?.zipformer.state === "downloading";
    if (downloading && !lastZipformerDownloading) {
      advancedOpen.set(true);
    }
    lastZipformerDownloading = downloading;
  });

  const cfg = () => props.store.cascadedConfig();
  const isLlmCustomSelected = () => llmCustomExpanded() || cfg().llmOverride !== null;
  const models = () => props.store.cascadedModels();
  const releaseModels = async () => {
    releasingModels.set(true);
    try {
      await props.store.releaseCascadedModelMemory();
      props.store.notify(uiMessage("cascadedMemoryReleased"));
    } catch (error) {
      props.store.notify(nativeErrorReason(error));
    } finally {
      releasingModels.set(false);
    }
  };

  const patchConfig = async (patch: Partial<CascadedVoiceConfig>, toastKey?: string): Promise<boolean> => {
    try {
      await props.store.updateCascadedConfig(patch);
      if (toastKey) props.store.notify(toastKey);
      return true;
    } catch (error) {
      const reason = nativeErrorReason(error) || String(error);
      props.store.notify(uiMessage("cascadedSettingsInvalidToast", { reason }));
      return false;
    }
  };

  const readClipboard = async () => {
    try {
      const text = (await Clipboard.readText()).trim();
      if (!text) props.store.notify(uiMessage("voiceClipboardEmpty"));
      return text;
    } catch (error) {
      props.store.notify(uiMessage("voiceClipboardReadError", { reason: nativeErrorReason(error) }));
      return "";
    }
  };

  const llmModelChoices = () => {
    const snap = props.store.llm();
    const items: Array<{ value: string; title: string; group: string }> = [];
    for (const brand of snap.brands) {
      for (const ch of brand.channels) {
        if (!ch.hasApiKey && !ch.hasOAuth) continue;
        if (ch.providerId === "custom" && snap.custom.modelId) {
          items.push({
            value: `custom:::${snap.custom.modelId}`,
            title: snap.custom.modelId,
            group: translateMessage(ch.label),
          });
          continue;
        }
        for (const m of ch.models) {
          items.push({
            value: `${ch.providerId}:::${m.id}`,
            title: m.name || m.id,
            group: translateMessage(ch.label),
          });
        }
      }
    }
    const override = cfg().llmOverride;
    if (override) {
      const val = `${override.providerId}:::${override.modelId}`;
      if (!items.some((i) => i.value === val)) {
        items.unshift({ value: val, title: override.modelId, group: override.providerId });
      }
    }
    return items;
  };

  const activeLlmSummary = () => {
    const activeSel = props.store.llm().active;
    if (!activeSel) return t("cascadedLlmNoneActive");
    return t("cascadedLlmActivePrefix", { model: `${activeSel.providerId} / ${activeSel.modelId}` });
  };

  const saveCloudAsr = async () => {
    if (savingCloudAsr()) return;
    asrError.set("");
    const key = cloudAsrKeyDraft().trim();
    if (!key && !cfg().hasCloudAsrApiKey) {
      asrError.set("@looi:cascadedAsrCloudMissingHint");
      return;
    }
    savingCloudAsr.set(true);
    try {
      await props.store.updateCascadedConfig({
        asrMode: "cloud",
        cloudAsrBaseUrl: cloudAsrUrlDraft().trim(),
        cloudAsrModel: cloudAsrModelDraft().trim(),
        ...(key ? { cloudAsrApiKey: key } : {}),
      });
      cloudAsrKeyDraft.set("");
      showCloudAsrKey.set(false);
      props.store.notify("@looi:cascadedAsrSavedToast");
    } catch (error) {
      asrError.set(nativeErrorReason(error) || String(error));
    } finally {
      savingCloudAsr.set(false);
    }
  };

  const confirmClearCloudAsrKey = async () => {
    const result = await AlertDialog.show({
      title: t("voiceConfirmClearKeyTitle"),
      description: t("voiceConfirmClearKeyBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("voiceClearKey"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      await patchConfig({ cloudAsrApiKey: "" });
    }
  };

  const runModelOp = async (id: CascadedModelId, op: "download" | "cancel" | "delete") => {
    modelActionBusy.set(id);
    try {
      if (op === "download") await props.store.downloadCascadedModel(id);
      else if (op === "cancel") await props.store.cancelCascadedModelDownload(id);
      else await props.store.deleteCascadedModel(id);
    } catch {
      // Exact stage/code error is stored on card.lastError and rendered inside CascadedModelCard.
    } finally {
      if (modelActionBusy() === id) modelActionBusy.set(null);
    }
  };

  const segmentBtnClass = (selected: boolean) =>
    selected
      ? "grow shrink-0 min-h-9 px-2.5 rounded-lg border border-border bg-card items-center justify-center transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
      : "grow shrink-0 min-h-9 px-2.5 rounded-lg border border-transparent items-center justify-center active:bg-card transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <View testID="cascaded-voice-settings" class="gap-3">
      {/* Slot 1: Recognition (Local ASR vs Cloud ASR) */}
      <View class="rounded-xl border border-border bg-background p-3 gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedAsrSection")}</Text>
          <If when={cfg().hasCloudAsrApiKey}>
            <Text class="text-verified text-xs font-mono">{cfg().cloudAsrKeyHint || t("voiceConfiguredBadge")}</Text>
          </If>
        </View>
        <View class="rounded-xl border border-border bg-muted p-1 flex-row items-center gap-1">
          <Button
            testID="cascaded-asr-local"
            selected={cfg().asrMode === "local"}
            hitSlop={{ top: 4, bottom: 4 }}
            onPress={() => void patchConfig({ asrMode: "local" })}
            class={segmentBtnClass(cfg().asrMode === "local")}
          >
            <Text class={cfg().asrMode === "local" ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t("cascadedAsrLocal")}
            </Text>
          </Button>
          <Button
            testID="cascaded-asr-cloud"
            selected={cfg().asrMode === "cloud"}
            hitSlop={{ top: 4, bottom: 4 }}
            onPress={() => void patchConfig({ asrMode: "cloud" })}
            class={segmentBtnClass(cfg().asrMode === "cloud")}
          >
            <Text class={cfg().asrMode === "cloud" ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t("cascadedAsrCloud")}
            </Text>
          </Button>
        </View>

        <If when={cfg().asrMode === "local"}>
          <SelectField
            testID="cascaded-local-asr-model"
            accessibilityLabel={t("cascadedAsrLocalModelLabel")}
            compact={true}
            disabled={!props.store.ready()}
            items={LOCAL_MODELS}
            value={cfg().localAsrModel}
            onChange={(value) => void patchConfig({ localAsrModel: value })}
          />
        </If>
        <If when={cfg().asrMode === "local" && models()?.[cfg().localAsrModel]?.state !== "ready" && !cfg().hasCloudAsrApiKey}>
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-muted-foreground text-xs flex-1 min-w-0">{t("cascadedAsrNeedModelOrCloudPrompt")}</Text>
            <Button
              testID="cascaded-switch-cloud-asr"
              hitSlop={{ top: 6, bottom: 6 }}
              onPress={() => void patchConfig({ asrMode: "cloud" })}
              class="min-h-8 px-2.5 rounded-lg border border-border bg-card items-center justify-center active:bg-muted shrink-0"
            >
              <Text class="text-foreground text-xs font-medium">{t("cascadedAsrSwitchToCloud")}</Text>
            </Button>
          </View>
        </If>

        <If when={cfg().asrMode === "cloud"}>
          <View class="gap-2 pt-1 border-t border-border">
            <Text class={cfg().hasCloudAsrApiKey ? "text-verified text-xs" : "text-warning text-xs"}>
              {cfg().hasCloudAsrApiKey ? t("cascadedAsrCloudSavedHint") : t("cascadedAsrCloudMissingHint")}
            </Text>
            <View class="flex-row gap-2">
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudUrlLabel")}</Text>
                <Input
                  testID="cascaded-cloud-asr-url"
                  accessibilityLabel={t("cascadedAsrCloudUrlLabel")}
                  value={cloudAsrUrlDraft()}
                  onChange={(e) => { cloudAsrUrlDraft.set(e.value); asrError.set(""); }}
                  placeholder="https://api.openai.com/v1"
                  autoCorrect={false}
                  autoCapitalize="none"
                  class="min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                />
              </View>
              <View class="w-32 gap-1">
                <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudModelLabel")}</Text>
                <Input
                  testID="cascaded-cloud-asr-model"
                  accessibilityLabel={t("cascadedAsrCloudModelLabel")}
                  value={cloudAsrModelDraft()}
                  onChange={(e) => { cloudAsrModelDraft.set(e.value); asrError.set(""); }}
                  placeholder="whisper-1"
                  autoCorrect={false}
                  autoCapitalize="none"
                  class="min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                />
              </View>
            </View>
            <View class="gap-1">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-muted-foreground text-xs">{t("cascadedAsrCloudKeyLabel")}</Text>
                <View class="flex-row items-center gap-1.5">
                  <Button hitSlop={{ top: 6, bottom: 6 }} onPress={() => void readClipboard().then((v) => { if (v) cloudAsrKeyDraft.set(v); })} class="min-h-8 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                    <Text class="text-foreground text-xs">{t("voicePasteKey")}</Text>
                  </Button>
                  <Button hitSlop={{ top: 6, bottom: 6 }} onPress={() => showCloudAsrKey.set(!showCloudAsrKey())} class="min-h-8 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                    <Text class="text-muted-foreground text-xs">{showCloudAsrKey() ? t("voiceHideKey") : t("voiceShowKey")}</Text>
                  </Button>
                </View>
              </View>
              <Input
                testID="cascaded-cloud-asr-key"
                accessibilityLabel={t("cascadedAsrCloudKeyLabel")}
                value={cloudAsrKeyDraft()}
                onChange={(e) => { cloudAsrKeyDraft.set(e.value); asrError.set(""); }}
                masked={!showCloudAsrKey()}
                placeholder={cfg().cloudAsrKeyHint || "sk-..."}
                autoCorrect={false}
                autoCapitalize="none"
                onSubmit={() => void saveCloudAsr()}
                class="min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
              />
            </View>
            <If when={Boolean(asrError())}>
              <Text role="alert" class="text-destructive text-xs">{translateMessage(asrError())}</Text>
            </If>
            <View class="flex-row items-center justify-end gap-2">
              <If when={cfg().hasCloudAsrApiKey}>
                <ActionButton
                  label={t("voiceClearKey")}
                  testID="cascaded-cloud-asr-clear"
                  kind="danger"
                  compact={true}
                  onPress={() => void confirmClearCloudAsrKey()}
                />
              </If>
              <ActionButton
                label={t("cascadedAsrSaveSettings")}
                testID="cascaded-cloud-asr-save"
                kind="primary"
                compact={true}
                busy={savingCloudAsr()}
                disabled={savingCloudAsr()}
                onPress={() => void saveCloudAsr()}
              />
            </View>
          </View>
        </If>
      </View>

      {/* Required Offline ASR Pack (shown upfront when Local ASR is active) */}
      <If when={cfg().asrMode === "local"}>
        <CascadedModelCard
          modelId={cfg().localAsrModel}
          card={models()?.[cfg().localAsrModel]}
          requiredForLocalAsr={true}
          hasCloudAsrKey={cfg().hasCloudAsrApiKey}
          busyAction={modelActionBusy() === cfg().localAsrModel}
          onDownload={() => void runModelOp(cfg().localAsrModel, "download")}
          onCancel={() => void runModelOp(cfg().localAsrModel, "cancel")}
          onDelete={() => void runModelOp(cfg().localAsrModel, "delete")}
        />
      </If>

      {/* Slot 3: Voice Synthesis */}
      <CascadedTtsSlot store={props.store} onPatch={patchConfig} />

      {/* Live Captions While Speaking (Essential User-Facing Toggle) */}
      <View class="rounded-xl border border-border bg-background p-3 gap-1">
        <View class="min-h-9 flex-row items-center justify-between gap-3">
          <Text class="text-foreground text-xs font-semibold flex-1">{t("voiceCascadedStreamingTitle")}</Text>
          <ToggleSwitch
            testID="cascaded-streaming-subtitle-toggle"
            accessibilityLabel={t("voiceCascadedStreamingTitle")}
            checked={cfg().streamingSubtitleEnabled}
            onChange={(checked) => void patchConfig({ streamingSubtitleEnabled: checked })}
          />
        </View>
        <Text class="text-muted-foreground text-xs">{t("voiceCascadedStreamingHint")}</Text>
      </View>

      {/* Progressive Disclosure: Advanced Parameters */}
      <View class="gap-2">
        <View class="flex-row">
          <ActionButton
            testID="cascaded-advanced-toggle"
            kind="quiet"
            compact={true}
            label={advancedOpen() ? t("voiceCascadedAdvancedHide") : t("voiceCascadedAdvancedShow")}
            onPress={() => advancedOpen.update((v) => !v)}
          />
        </View>

        <If when={advancedOpen()}>
          <View class="gap-3">
            {/* Conversation Model Override */}
            <View class="rounded-xl border border-border bg-background p-3 gap-2">
              <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedLlmSection")}</Text>
              <View class="rounded-xl border border-border bg-muted p-1 flex-row items-center gap-1">
                <Button
                  testID="cascaded-llm-follow-app"
                  selected={!isLlmCustomSelected()}
                  hitSlop={{ top: 4, bottom: 4 }}
                  onPress={() => {
                    llmCustomExpanded.set(false);
                    if (cfg().llmOverride !== null) void patchConfig({ llmOverride: null });
                  }}
                  class={segmentBtnClass(!isLlmCustomSelected())}
                >
                  <Text class={!isLlmCustomSelected() ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
                    {t("cascadedLlmFollowApp")}
                  </Text>
                </Button>
                <Button
                  testID="cascaded-llm-custom"
                  selected={isLlmCustomSelected()}
                  hitSlop={{ top: 4, bottom: 4 }}
                  onPress={() => {
                    llmCustomExpanded.set(true);
                    if (cfg().llmOverride) return;
                    const first = llmModelChoices()[0];
                    if (first) {
                      const idx = first.value.indexOf(":::");
                      if (idx > 0) void patchConfig({ llmOverride: { providerId: first.value.slice(0, idx), modelId: first.value.slice(idx + 3) } });
                    } else {
                      const activeSel = props.store.llm().active;
                      if (activeSel) void patchConfig({ llmOverride: { providerId: activeSel.providerId, modelId: activeSel.modelId } });
                    }
                  }}
                  class={segmentBtnClass(isLlmCustomSelected())}
                >
                  <Text class={isLlmCustomSelected() ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
                    {t("cascadedLlmCustomOverride")}
                  </Text>
                </Button>
              </View>
              <If
                when={isLlmCustomSelected()}
                else={<Text class="text-muted-foreground text-xs font-mono">{activeLlmSummary()}</Text>}
              >
                <If
                  when={llmModelChoices().length > 0}
                  else={
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-warning text-xs flex-1 min-w-0">{t("cascadedLlmNoConfiguredModels")}</Text>
                      <ActionButton label={t("cascadedLlmOpenModelsBtn")} compact={true} onPress={() => props.store.openModelConnections()} />
                    </View>
                  }
                >
                  <SelectField
                    accessibilityLabel={t("cascadedLlmSelectModelLabel")}
                    testID="cascaded-llm-override-select"
                    compact={true}
                    items={llmModelChoices()}
                    value={cfg().llmOverride ? `${cfg().llmOverride!.providerId}:::${cfg().llmOverride!.modelId}` : ""}
                    onChange={(val) => {
                      const idx = val.indexOf(":::");
                      if (idx <= 0) return;
                      patchConfig({ llmOverride: { providerId: val.slice(0, idx), modelId: val.slice(idx + 3) } });
                    }}
                  />
                </If>
              </If>
            </View>

            {/* Pause Presets */}
            <View class="rounded-xl border border-border bg-background p-3 gap-1.5">
              <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedPauseSection")}</Text>
              <View class="rounded-xl border border-border bg-muted p-1 flex-row items-center gap-1">
                {PAUSE_PRESETS.map((preset) => (
                  <Button
                    testID={`cascaded-pause-${preset.id}`}
                    selected={cfg().pausePreset === preset.id}
                    hitSlop={{ top: 4, bottom: 4 }}
                    onPress={() => void patchConfig({ pausePreset: preset.id })}
                    class={segmentBtnClass(cfg().pausePreset === preset.id)}
                  >
                    <Text class={cfg().pausePreset === preset.id ? "text-foreground text-xs font-bold tabular-nums" : "text-muted-foreground text-xs font-medium tabular-nums"}>
                      {t(preset.labelKey)}
                    </Text>
                  </Button>
                ))}
              </View>
            </View>

            {/* Optional Local Models & Memory Release */}
            {LOCAL_MODELS.map(({ value }) => (
              <If when={cfg().asrMode !== "local" || cfg().localAsrModel !== value}>
                <CascadedModelCard
                  modelId={value}
                  card={models()?.[value]}
                  requiredForLocalAsr={false}
                  hasCloudAsrKey={cfg().hasCloudAsrApiKey}
                  busyAction={modelActionBusy() === value}
                  onDownload={() => void runModelOp(value, "download")}
                  onCancel={() => void runModelOp(value, "cancel")}
                  onDelete={() => void runModelOp(value, "delete")}
                />
              </If>
            ))}
            <CascadedModelCard modelId="zipformer" card={models()?.zipformer} requiredForLocalAsr={false} hasCloudAsrKey={cfg().hasCloudAsrApiKey} busyAction={modelActionBusy() === "zipformer"} onDownload={() => void runModelOp("zipformer", "download")} onCancel={() => void runModelOp("zipformer", "cancel")} onDelete={() => void runModelOp("zipformer", "delete")} />
            <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2">
              <Text class="flex-1 text-muted-foreground text-xs">{t("cascadedMemoryHint")}</Text>
              <ActionButton testID="cascaded-release-memory" compact={true} busy={releasingModels()} label={releasingModels() ? t("cascadedMemoryReleasing") : t("cascadedMemoryRelease")} disabled={releasingModels() || !["idle", "standby", "error"].includes(props.store.voiceState().phase)} onPress={() => void releaseModels()} />
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

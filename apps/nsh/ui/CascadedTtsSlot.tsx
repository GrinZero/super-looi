import { MINIMAX_TTS_VOICES } from "../runtime/voice/minimax-voices";
import { t, translateMessage } from "../i18n";
import { nativeErrorReason, uiMessage } from "../runtime/messages";
import { Clipboard, effect, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import type { CascadedTtsSource, CascadedVoiceConfig } from "../generated/looi-runtime.js";
import type { createAppStore } from "../store";
import { ActionButton, SelectField } from "./Controls";
import { VoiceInlineIcon } from "./VoiceStagePane";
import {
  MIMO_TTS_DEFAULT_VOICE_ID,
  OPENAI_TTS_DEFAULT_VOICE_ID,
  cascadedTtsPresets,
  voicePresetForProvider,
} from "./doubao-voices";

const MIMO_PROVIDER_IDS = new Set([
  "xiaomi",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "xiaomi-token-plan-ams",
]);

const TTS_SOURCES: ReadonlyArray<{
  id: CascadedTtsSource;
  labelKey: "cascadedTtsAuto" | "cascadedTtsLocal" | "cascadedTtsMimo" | "cascadedTtsMinimax" | "cascadedTtsOpenai" | "cascadedTtsCustom" | "cascadedTtsSystem";
}> = [
  { id: "auto", labelKey: "cascadedTtsAuto" },
  { id: "local", labelKey: "cascadedTtsLocal" },
  { id: "mimo", labelKey: "cascadedTtsMimo" },
  { id: "minimax", labelKey: "cascadedTtsMinimax" },
  { id: "openai", labelKey: "cascadedTtsOpenai" },
  { id: "custom", labelKey: "cascadedTtsCustom" },
  { id: "system", labelKey: "cascadedTtsSystem" },
];

/** Voice Synthesis slot for Cascaded Voice mode: Auto / MiMo / OpenAI / Custom / System TTS + preset & preview. */
export function CascadedTtsSlot(props: {
  store: ReturnType<typeof createAppStore>;
  onPatch: (patch: Partial<CascadedVoiceConfig>, toastKey?: string) => void | boolean | Promise<boolean>;
}) {
  const initial = props.store.cascadedConfig();
  const customTtsUrlDraft = signal(initial.ttsCustomBaseUrl);
  const customTtsModelDraft = signal(initial.ttsCustomModel);
  const customTtsKeyDraft = signal("");
  const showCustomTtsKey = signal(false);
  const ttsError = signal("");
  const savingCustomTts = signal(false);

  const editingVoice = signal(false);
  const voiceModeTab = signal<"preset" | "custom">("preset");
  const voiceIdDraft = signal("");
  const savingVoiceId = signal(false);

  let syncedTtsUrl = initial.ttsCustomBaseUrl;
  let syncedTtsModel = initial.ttsCustomModel;
  effect(() => {
    const next = props.store.cascadedConfig();
    if (next.ttsCustomBaseUrl !== syncedTtsUrl) {
      if (customTtsUrlDraft() === syncedTtsUrl) customTtsUrlDraft.set(next.ttsCustomBaseUrl);
      syncedTtsUrl = next.ttsCustomBaseUrl;
    }
    if (next.ttsCustomModel !== syncedTtsModel) {
      if (customTtsModelDraft() === syncedTtsModel) customTtsModelDraft.set(next.ttsCustomModel);
      syncedTtsModel = next.ttsCustomModel;
    }
  });

  const cfg = () => props.store.cascadedConfig();
  const voiceState = () => props.store.voiceState();
  const isPreviewing = () => voiceState().purpose === "preview";
  const active = () => ["connecting", "listening", "speaking"].includes(voiceState().phase);
  const inConversation = () => active() && !isPreviewing();

  const hasMimoKey = () =>
    props.store.llm().brands.some(
      (b) => b.brandId === "xiaomi" && b.channels.some((c) => MIMO_PROVIDER_IDS.has(c.providerId) && c.hasApiKey),
    );
  const hasMinimaxKey = () => props.store.llm().brands.some(
    (brand) => brand.brandId === "minimax" && brand.channels.some((channel) => channel.hasApiKey),
  );
  const hasOpenAiKey = () => props.store.isVoiceProviderConfigured("openai");
  const hasLocalTtsReady = () => props.store.localTtsState().ready;

  const resolvedAutoTtsChannel = (): "local" | "mimo" | "minimax" | "openai" | "custom" | "system" => {
    if (hasMimoKey()) return "mimo";
    if (hasOpenAiKey()) return "openai";
    if (hasMinimaxKey()) return "minimax";
    if (cfg().ttsCustomBaseUrl.trim()) return "custom";
    if (hasLocalTtsReady()) return "local";
    return "system";
  };

  const effectiveTtsChannel = (): "local" | "mimo" | "minimax" | "openai" | "custom" | "system" => {
    const source = cfg().ttsSource;
    return source === "auto" ? resolvedAutoTtsChannel() : source;
  };

  const defaultVoiceForChannel = (ch: "local" | "mimo" | "minimax" | "openai" | "custom" | "system"): string => {
    if (ch === "minimax") return MINIMAX_TTS_VOICES[0].id;
    if (ch === "mimo") return MIMO_TTS_DEFAULT_VOICE_ID;
    if (ch === "openai" || ch === "custom") return OPENAI_TTS_DEFAULT_VOICE_ID;
    return "";
  };

  const presetChannel = (): "mimo" | "minimax" | "openai" | "custom" => {
    const ch = effectiveTtsChannel();
    return ch === "system" || ch === "local" ? "custom" : ch;
  };

  const isPresetForOtherChannel = (voiceId: string): boolean => {
    const trimmed = voiceId.trim();
    if (!trimmed || effectiveTtsChannel() === "custom" || effectiveTtsChannel() === "local") return false;
    return !voicePresetForProvider("cascaded", trimmed, presetChannel()) && Boolean(voicePresetForProvider("cascaded", trimmed));
  };

  const isTtsChannelPreviewReady = (): boolean => {
    switch (cfg().ttsSource) {
      case "auto":
      case "system":
        return true;
      case "local":
        return hasLocalTtsReady();
      case "minimax":
        return hasMinimaxKey();
      case "mimo":
        return hasMimoKey();
      case "openai":
        return hasOpenAiKey();
      case "custom":
        return Boolean(cfg().ttsCustomBaseUrl.trim());
    }
  };

  const selectTtsSource = (nextSource: CascadedTtsSource) => {
    const nextChannel = nextSource === "auto" ? resolvedAutoTtsChannel() : nextSource;
    const currentVoiceId = cfg().ttsVoiceId.trim();
    const keepVoice =
      nextChannel !== "system" &&
      nextChannel !== "local" &&
      Boolean(currentVoiceId) &&
      (nextChannel === "custom" || Boolean(voicePresetForProvider("cascaded", currentVoiceId, nextChannel)));
    editingVoice.set(false);
    voiceModeTab.set("preset");
    props.onPatch({
      ttsSource: nextSource,
      ...(currentVoiceId && !keepVoice ? { ttsVoiceId: "" } : {}),
    });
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

  const saveCustomTts = async () => {
    if (savingCustomTts()) return;
    ttsError.set("");
    savingCustomTts.set(true);
    try {
      await props.store.updateCascadedConfig({
        ttsSource: "custom",
        ttsCustomBaseUrl: customTtsUrlDraft().trim(),
        ttsCustomModel: customTtsModelDraft().trim(),
        ...(customTtsKeyDraft().trim() ? { ttsCustomApiKey: customTtsKeyDraft().trim() } : {}),
      });
      customTtsKeyDraft.set("");
      showCustomTtsKey.set(false);
      props.store.notify("@looi:cascadedTtsSavedToast");
    } catch (error) {
      ttsError.set(nativeErrorReason(error) || String(error));
    } finally {
      savingCustomTts.set(false);
    }
  };

  const confirmClearCustomTtsKey = async () => {
    const result = await AlertDialog.show({
      title: t("voiceConfirmClearKeyTitle"),
      description: t("voiceConfirmClearKeyBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("voiceClearKey"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      await props.onPatch({ ttsCustomApiKey: "" });
    }
  };

  const handlePreviewVoice = () => {
    if (!props.store.ready()) return;
    if (isPreviewing() && active()) {
      props.store.stopVoice();
      return;
    }
    if (!isTtsChannelPreviewReady()) return;
    const saved = props.store.voiceId();
    const draft =
      editingVoice() && voiceModeTab() === "custom"
        ? voiceIdDraft().trim()
        : isPresetForOtherChannel(saved)
          ? ""
          : saved;
    ttsError.set("");
    void props.store.previewVoice(draft);
  };

  const segmentBtnClass = (selected: boolean) =>
    selected
      ? "grow shrink-0 min-h-9 px-2.5 rounded-lg border border-border bg-card items-center justify-center transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
      : "grow shrink-0 min-h-9 px-2.5 rounded-lg border border-transparent items-center justify-center active:bg-card transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <View class="rounded-xl border border-border bg-background p-3 gap-2">
      <Text role="header" class="text-foreground text-xs font-bold">{t("cascadedTtsSection")}</Text>
      <View class="rounded-xl border border-border bg-muted p-1 flex-row flex-wrap items-center gap-1">
        {TTS_SOURCES.map((src) => (
          <Button
            testID={`cascaded-tts-${src.id}`}
            selected={cfg().ttsSource === src.id}
            hitSlop={{ top: 4, bottom: 4 }}
            onPress={() => selectTtsSource(src.id)}
            class={segmentBtnClass(cfg().ttsSource === src.id)}
          >
            <Text class={cfg().ttsSource === src.id ? "text-foreground text-xs font-bold" : "text-muted-foreground text-xs font-medium"}>
              {t(src.labelKey)}
            </Text>
          </Button>
        ))}
      </View>

      <If when={cfg().ttsSource === "auto"}>
        <Text class="text-muted-foreground text-xs">{t("cascadedTtsAutoHint")}</Text>
      </If>
      <If when={effectiveTtsChannel() === "system"}>
        <Text class="text-muted-foreground text-xs">{t("cascadedTtsSystemHint")}</Text>
      </If>
      <If when={effectiveTtsChannel() === "local" && hasLocalTtsReady()}>
        <Text class="text-muted-foreground text-xs">{t("cascadedTtsLocalReadyHint")}</Text>
      </If>
      <If when={cfg().ttsSource === "local" && !hasLocalTtsReady()}>
        <Text class="text-warning text-xs">{t("cascadedTtsLocalNotReadyHint")}</Text>
      </If>
      <If when={cfg().ttsSource === "mimo" && !hasMimoKey()}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-warning text-xs flex-1 min-w-0">{t("cascadedTtsMissingMimoKey")}</Text>
          <ActionButton
            label={t("voiceOpenModelsAction")}
            compact={true}
            onPress={() => props.store.openModelConnections("xiaomi")}
          />
        </View>
      </If>
      <If when={cfg().ttsSource === "minimax" && !hasMinimaxKey()}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-warning text-xs flex-1 min-w-0">{t("cascadedTtsMissingMinimaxKey")}</Text>
          <ActionButton
            label={t("voiceOpenModelsAction")}
            compact={true}
            onPress={() => props.store.openModelConnections("minimax")}
          />
        </View>
      </If>
      <If when={cfg().ttsSource === "openai" && !hasOpenAiKey()}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-warning text-xs flex-1 min-w-0">{t("cascadedTtsMissingOpenaiKey")}</Text>
          <ActionButton
            label={t("voiceOpenModelsAction")}
            compact={true}
            onPress={() => props.store.openModelConnections("openai")}
          />
        </View>
      </If>

      <If when={cfg().ttsSource === "custom"}>
        <View class="gap-2 pt-1 border-t border-border">
          <If when={!cfg().ttsCustomBaseUrl.trim()}>
            <Text class="text-warning text-xs">{t("cascadedTtsMissingCustomUrl")}</Text>
          </If>
          <View class="flex-row gap-2">
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-muted-foreground text-xs">{t("cascadedTtsCustomUrlLabel")}</Text>
              <Input
                testID="cascaded-custom-tts-url"
                accessibilityLabel={t("cascadedTtsCustomUrlLabel")}
                value={customTtsUrlDraft()}
                onChange={(e) => { customTtsUrlDraft.set(e.value); ttsError.set(""); }}
                placeholder="https://api.example.com/v1"
                autoCorrect={false}
                autoCapitalize="none"
                class="min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
              />
            </View>
            <View class="w-28 gap-1">
              <Text class="text-muted-foreground text-xs">{t("cascadedTtsCustomModelLabel")}</Text>
              <Input
                testID="cascaded-custom-tts-model"
                accessibilityLabel={t("cascadedTtsCustomModelLabel")}
                value={customTtsModelDraft()}
                onChange={(e) => { customTtsModelDraft.set(e.value); ttsError.set(""); }}
                placeholder="tts-1"
                autoCorrect={false}
                autoCapitalize="none"
                class="min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
              />
            </View>
          </View>
          <View class="gap-1">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-muted-foreground text-xs">{t("cascadedTtsCustomKeyLabel")}</Text>
              <View class="flex-row items-center gap-1.5">
                <Button hitSlop={{ top: 6, bottom: 6 }} onPress={() => void readClipboard().then((v) => { if (v) customTtsKeyDraft.set(v); })} class="min-h-8 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                  <Text class="text-foreground text-xs">{t("voicePasteKey")}</Text>
                </Button>
                <Button hitSlop={{ top: 6, bottom: 6 }} onPress={() => showCustomTtsKey.set(!showCustomTtsKey())} class="min-h-8 px-2 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                  <Text class="text-muted-foreground text-xs">{showCustomTtsKey() ? t("voiceHideKey") : t("voiceShowKey")}</Text>
                </Button>
              </View>
            </View>
            <Input
              testID="cascaded-custom-tts-key"
              accessibilityLabel={t("cascadedTtsCustomKeyLabel")}
              value={customTtsKeyDraft()}
              onChange={(e) => { customTtsKeyDraft.set(e.value); ttsError.set(""); }}
              masked={!showCustomTtsKey()}
              placeholder={cfg().ttsCustomKeyHint || "sk-..."}
              autoCorrect={false}
              autoCapitalize="none"
              onSubmit={() => void saveCustomTts()}
              class="min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
            />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <If when={cfg().hasTtsCustomApiKey}>
              <ActionButton label={t("voiceClearKey")} kind="danger" compact={true} onPress={() => void confirmClearCustomTtsKey()} />
            </If>
            <ActionButton
              label={t("cascadedTtsSaveCustom")}
              testID="cascaded-custom-tts-save"
              kind={editingVoice() ? "quiet" : "primary"}
              compact={true}
              busy={savingCustomTts()}
              disabled={savingCustomTts()}
              onPress={() => void saveCustomTts()}
            />
          </View>
        </View>
      </If>

      <View class="flex-row items-center gap-2">
        <If when={effectiveTtsChannel() !== "system" && effectiveTtsChannel() !== "local"}>
          <View class="flex-1 min-w-0">
            <SelectField
              accessibilityLabel={t("voiceOutputVoice")}
              testID="voice-preset-select"
              compact={true}
              disabled={!props.store.ready()}
              items={[
                ...cascadedTtsPresets(presetChannel()).map((voice) => ({
                  value: voice.id,
                  title: t(voice.name),
                  group: t(voice.group),
                })),
                { value: "custom", title: t("voiceUseCustomId"), group: t("voiceCustomPresetGroup") },
              ]}
              value={
                editingVoice() && voiceModeTab() === "custom"
                  ? "custom"
                  : voicePresetForProvider("cascaded", cfg().ttsVoiceId, presetChannel())
                    ? cfg().ttsVoiceId
                    : cfg().ttsVoiceId && !isPresetForOtherChannel(cfg().ttsVoiceId)
                      ? "custom"
                      : defaultVoiceForChannel(effectiveTtsChannel())
              }
              onChange={(id) => {
                if (id === "custom") {
                  voiceModeTab.set("custom");
                  const current = cfg().ttsVoiceId;
                  voiceIdDraft.set(
                    voicePresetForProvider("cascaded", current, presetChannel()) || isPresetForOtherChannel(current)
                      ? ""
                      : current,
                  );
                  editingVoice.set(true);
                  return;
                }
                if (isPreviewing() && active()) props.store.stopVoice();
                void (async () => {
                  try {
                    await props.store.configureVoiceId(id);
                    ttsError.set("");
                    voiceModeTab.set("preset");
                    editingVoice.set(false);
                  } catch (error) {
                    ttsError.set(nativeErrorReason(error) || String(error));
                  }
                })();
              }}
            />
          </View>
        </If>
        <Button
          testID="preview-voice-btn"
          hitSlop={6}
          disabled={!props.store.ready() || (!isTtsChannelPreviewReady() && !(isPreviewing() && active()))}
          onPress={handlePreviewVoice}
          class="min-h-9 px-3 rounded-xl border border-border bg-muted flex-row items-center justify-center gap-1.5 shrink-0 active:bg-card focus:border-ring disabled:opacity-35"
        >
          <VoiceInlineIcon kind={isPreviewing() && active() ? "stop" : "play"} tone="foreground" size={11} />
          <Text class="text-foreground text-xs font-semibold">
            {isPreviewing() && active() ? t("voiceStopPreview") : inConversation() ? t("voiceEndAndPreview") : t("voicePreviewBtn")}
          </Text>
        </Button>
      </View>

      <If when={editingVoice() && effectiveTtsChannel() !== "system" && effectiveTtsChannel() !== "local"}>
        <View class="flex-row items-center gap-2 pt-1">
          <Input
            testID="voice-id"
            accessibilityLabel={t("speakerId")}
            value={voiceIdDraft()}
            onChange={(e) => { voiceModeTab.set("custom"); voiceIdDraft.set(e.value); }}
            placeholder="voice_id"
            autoCorrect={false}
            autoCapitalize="none"
            class="flex-1 min-w-0 min-h-11 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
          />
          <ActionButton
            label={t("voiceSaveSelection")}
            kind="primary"
            compact={true}
            busy={savingVoiceId()}
            disabled={savingVoiceId() || !voiceIdDraft().trim()}
            onPress={() => {
              if (savingVoiceId()) return;
              savingVoiceId.set(true);
              void (async () => {
                try {
                  await props.store.configureVoiceId(voiceIdDraft().trim());
                  ttsError.set("");
                  editingVoice.set(false);
                } catch (error) {
                  ttsError.set(nativeErrorReason(error) || String(error));
                } finally {
                  savingVoiceId.set(false);
                }
              })();
            }}
          />
        </View>
      </If>
      <If when={Boolean(ttsError())}>
        <Text role="alert" class="text-destructive text-xs">{translateMessage(ttsError())}</Text>
      </If>
    </View>
  );
}

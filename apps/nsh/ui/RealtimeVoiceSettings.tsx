import { t, translateMessage } from "../i18n";
import { nativeErrorReason } from "../runtime/messages";
import { cleanup, effect, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import type { createAppStore } from "../store";
import { ActionButton, SelectField } from "./Controls";
import { readClipboardSecret } from "./clipboard-secret";
import { ModelStatusBadge } from "./ModelPrimitives";
import { VoiceInlineIcon } from "./VoiceStagePane";
import {
  defaultVoiceIdForProvider,
  voicePresetForProvider,
  voicePresetsForProvider,
} from "./doubao-voices";

/** Credential drawer and timbre audition controls for Realtime voice providers (Doubao, MOSS-Live, OpenAI). */
export function RealtimeVoiceSettings(props: {
  store: ReturnType<typeof createAppStore>;
  resetKey: () => string;
}) {
  const voiceKey = signal("");
  const showPlainKey = signal(false);
  const editingKey = signal<boolean | null>(null);
  const replacingKey = signal(false);
  const keyError = signal("");
  const savingKey = signal(false);
  const testingKey = signal(false);
  const draftVerified = signal(false);
  let probeAbortController: AbortController | null = null;
  let probeSeq = 0;

  const abortActiveProbe = () => {
    probeSeq += 1;
    if (probeAbortController) {
      probeAbortController.abort();
      probeAbortController = null;
    }
    testingKey.set(false);
  };

  cleanup(() => abortActiveProbe());

  const editingVoice = signal(false);
  const voiceModeTab = signal<"preset" | "custom">("preset");
  const voiceIdDraft = signal("");
  const voiceError = signal("");
  const savingVoiceId = signal(false);
  let lastResetKey = props.resetKey();

  effect(() => {
    const current = props.resetKey();
    if (current !== lastResetKey) {
      lastResetKey = current;
      abortActiveProbe();
      editingKey.set(null);
      replacingKey.set(false);
      voiceKey.set("");
      showPlainKey.set(false);
      keyError.set("");
      draftVerified.set(false);
      editingVoice.set(false);
      voiceModeTab.set("preset");
      voiceIdDraft.set("");
      voiceError.set("");
    }
  });

  const state = () => props.store.voiceState();
  const isPreviewing = () => state().purpose === "preview";
  const active = () => ["connecting", "listening", "speaking"].includes(state().phase);
  const connected = () => ["listening", "speaking"].includes(state().phase);
  const inConversation = () => active() && !isPreviewing();

  const keyDrawerOpen = () => {
    const manual = editingKey();
    if (manual !== null) return manual;
    return !props.store.voiceConfigured();
  };
  const keyInputOpen = () => !props.store.voiceConfigured() || replacingKey();
  const providerDefaultVoiceId = () => defaultVoiceIdForProvider(props.store.voiceProviderId());

  const effectivePreviewVoiceId = () => {
    if (editingVoice() && voiceModeTab() === "custom") return voiceIdDraft().trim();
    return props.store.voiceId();
  };

  const currentTimbreSummary = () => {
    const saved = props.store.voiceId();
    const preset = voicePresetForProvider(props.store.voiceProviderId(), saved);
    if (preset) return t(preset.name);
    return saved || t("defaultVoice");
  };

  const saveKeyButtonLabel = () => {
    if (isPreviewing() && active()) return t("voiceSaveAndStopPreview");
    if (inConversation()) return t("voiceSaveAndEndCall");
    return t("voiceSaveKeyBtn");
  };

  const voiceVerification = () => props.store.voiceVerification(props.store.voiceProviderId());
  const isVoiceVerified = () => {
    if (draftVerified()) return true;
    if (!props.store.voiceConfigured()) return false;
    return voiceVerification().status === "verified";
  };
  const inlineVoiceError = () => {
    if (keyError()) return translateMessage(keyError());
    const verification = voiceVerification();
    if (verification.status === "failed" && verification.error) {
      return translateMessage(verification.error);
    }
    return "";
  };

  const testVoiceConnection = async (useSavedKey = false) => {
    const draftKey = useSavedKey ? "" : voiceKey().trim();
    if (!props.store.ready() || savingKey() || testingKey()) return;
    if (!useSavedKey && !draftKey && !props.store.voiceConfigured()) return;
    abortActiveProbe();
    const seq = probeSeq;
    const controller = new AbortController();
    probeAbortController = controller;
    testingKey.set(true);
    keyError.set("");
    draftVerified.set(false);
    try {
      const result = await props.store.testVoiceConnection(
        {
          providerId: props.store.voiceProviderId(),
          ...(draftKey ? { apiKey: draftKey } : {}),
        },
        { signal: controller.signal },
      );
      if (seq !== probeSeq || controller.signal.aborted) return;
      if (result.ok) {
        keyError.set("");
        if (draftKey) draftVerified.set(true);
      } else {
        draftVerified.set(false);
        keyError.set(result.reason || "@looi:couldNotSaveVoiceSettings");
      }
    } catch (cause) {
      if (seq !== probeSeq || controller.signal.aborted) return;
      draftVerified.set(false);
      keyError.set(nativeErrorReason(cause) || "@looi:couldNotSaveVoiceSettings");
    } finally {
      if (probeAbortController === controller) {
        probeAbortController = null;
      }
      if (seq === probeSeq) {
        testingKey.set(false);
      }
    }
  };

  const saveVoiceKey = async () => {
    const trimmed = voiceKey().trim();
    if (!props.store.ready() || !trimmed || savingKey()) return;
    abortActiveProbe();
    draftVerified.set(false);
    savingKey.set(true);
    try {
      await props.store.configureVoice(trimmed);
      voiceKey.set("");
      showPlainKey.set(false);
      keyError.set("");
      replacingKey.set(false);
      editingKey.set(false);
      props.store.notify("@looi:voiceKeySavedToast");
    } catch (cause) {
      keyError.set(nativeErrorReason(cause) || "@looi:couldNotSaveVoiceSettings");
    } finally {
      savingKey.set(false);
    }
  };

  const confirmClearVoiceKey = async () => {
    const result = await AlertDialog.show({
      title: t("voiceConfirmClearKeyTitle"),
      description: t("voiceConfirmClearKeyBody"),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("voiceClearKey"), role: "destructive" },
      ],
    });
    if (result.action !== "confirm") return;
    try {
      await props.store.clearVoiceCredentials();
      if (props.store.voiceConfigured()) {
        replacingKey.set(false);
        editingKey.set(false);
      } else {
        replacingKey.set(true);
        editingKey.set(true);
      }
      props.store.notify("@looi:voiceKeyClearedToast");
    } catch (cause) {
      keyError.set(nativeErrorReason(cause) || "@looi:couldNotSaveVoiceSettings");
    }
  };

  const pasteKeyFromClipboard = async () => {
    const text = await readClipboardSecret(props.store);
    if (!text) return;
    abortActiveProbe();
    draftVerified.set(false);
    voiceKey.set(text);
    keyError.set("");
  };

  const pasteSpeakerIdFromClipboard = async () => {
    const text = await readClipboardSecret(props.store);
    if (!text) return;
    voiceModeTab.set("custom");
    voiceIdDraft.set(text);
    voiceError.set("");
  };

  const saveVoiceId = async () => {
    if (!props.store.ready() || savingVoiceId()) return;
    const candidate = voiceIdDraft().trim();
    if (!candidate) return;
    const nextId = candidate === providerDefaultVoiceId() ? "" : candidate;
    savingVoiceId.set(true);
    try {
      if (isPreviewing() && active()) props.store.stopVoice();
      await props.store.configureVoiceId(nextId);
      voiceError.set("");
      editingVoice.set(false);
      props.store.notify("@looi:voiceSpeakerSavedToast");
    } catch (cause) {
      voiceError.set(nativeErrorReason(cause) || "@looi:couldNotSaveSpeakerId");
    } finally {
      savingVoiceId.set(false);
    }
  };

  const handlePreviewVoice = () => {
    if (!props.store.ready() || !props.store.voiceConfigured()) return;
    if (isPreviewing() && active()) {
      props.store.stopVoice();
      return;
    }
    const candidate = effectivePreviewVoiceId();
    if (
      editingVoice() &&
      voiceModeTab() === "custom" &&
      candidate &&
      !/^[A-Za-z0-9_-]{1,256}$/.test(candidate)
    ) {
      voiceError.set(
        props.store.voiceProviderId() === "doubao"
          ? "@looi:runtimeEnterAValidDoubaoSpeakerId"
          : "@looi:voiceSpeakerIdInvalid",
      );
      return;
    }
    voiceError.set("");
    void props.store.previewVoice(candidate);
  };

  return (
    <View class="gap-2.5">
      {/* Active Provider Credential Status Bar */}
      <View class="min-h-10 border-t border-border pt-2 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <If
            when={isVoiceVerified()}
            else={
              <If
                when={props.store.voiceConfigured()}
                else={<ModelStatusBadge tone="muted" label={t("voiceUnconfiguredBadge")} />}
              >
                <ModelStatusBadge tone="warning" label={t("savedUnverified")} />
              </If>
            }
          >
            <ModelStatusBadge tone="verified" label={t("connectionVerified")} />
          </If>
          <If when={props.store.voiceConfigured() && Boolean(props.store.voiceKeyHint())}>
            <Text class="text-muted-foreground text-xs font-mono flex-1 min-w-0" style={{ numberOfLines: 1 }}>
              {`· ${props.store.voiceKeyHint()}`}
            </Text>
          </If>
        </View>
        <Button
          testID="edit-voice-key"
          hitSlop={6}
          onPress={() => {
            if (keyDrawerOpen()) {
              abortActiveProbe();
              editingKey.set(false);
              replacingKey.set(false);
              voiceKey.set("");
              showPlainKey.set(false);
              keyError.set("");
              draftVerified.set(false);
            } else {
              editingKey.set(true);
              replacingKey.set(!props.store.voiceConfigured());
            }
          }}
          class="min-h-9 px-2.5 rounded-lg border border-border bg-muted items-center justify-center hover:bg-accent active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Text class="text-foreground text-xs font-medium">
            {keyDrawerOpen() ? t("voiceCollapseAction") : props.store.voiceConfigured() ? t("voiceChangeKey") : t("voiceConfigureAction")}
          </Text>
        </Button>
      </View>

      <If when={!keyDrawerOpen() && Boolean(inlineVoiceError())}>
        <Text role="alert" testID="voice-test-error" class="text-destructive text-xs">
          {inlineVoiceError()}
        </Text>
      </If>

      {/* Flattened Key Management Drawer */}
      <If when={keyDrawerOpen()}>
        <View class="pt-1 pb-1 gap-2.5">
          <If
            when={keyInputOpen()}
            else={
              <View class="gap-2.5">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-muted-foreground text-xs">{t("voiceKeySecurityHint")}</Text>
                    <Text class="text-foreground text-xs font-mono font-semibold">{props.store.voiceKeyHint() || "••••••••••••"}</Text>
                  </View>
                  <If
                    when={isVoiceVerified()}
                    else={<ModelStatusBadge tone="warning" label={t("savedUnverified")} />}
                  >
                    <ModelStatusBadge tone="verified" label={t("connectionVerified")} />
                  </If>
                </View>
                <If when={Boolean(inlineVoiceError())}>
                  <Text role="alert" testID="voice-test-error" class="text-destructive text-xs">
                    {inlineVoiceError()}
                  </Text>
                </If>
                <View class="flex-row items-center justify-end gap-2 pt-2 border-t border-border">
                  <ActionButton
                    label={t("voiceClearKey")}
                    testID="clear-voice-key-btn"
                    kind="danger"
                    compact={true}
                    onPress={() => void confirmClearVoiceKey()}
                  />
                  <ActionButton
                    label={
                      testingKey()
                        ? t("testingConnection")
                        : !isVoiceVerified() && Boolean(inlineVoiceError())
                          ? t("retryTest")
                          : t("testConnection")
                    }
                    testID="test-saved-voice-btn"
                    kind="quiet"
                    compact={true}
                    busy={testingKey()}
                    disabled={!props.store.ready() || testingKey()}
                    onPress={() => void testVoiceConnection(true)}
                  />
                  <ActionButton
                    label={t("voiceReplaceKey")}
                    testID="replace-voice-key-btn"
                    compact={true}
                    onPress={() => {
                      abortActiveProbe();
                      replacingKey.set(true);
                      voiceKey.set("");
                      keyError.set("");
                      draftVerified.set(false);
                    }}
                  />
                </View>
              </View>
            }
          >
            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-muted-foreground text-xs font-medium">API Key</Text>
                <View class="flex-row items-center gap-1.5">
                  <Button testID="paste-voice-key-btn" hitSlop={6} onPress={() => void pasteKeyFromClipboard()} class="min-h-9 px-2.5 rounded-lg border border-border bg-muted items-center justify-center hover:bg-accent active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring">
                    <Text class="text-foreground text-xs font-medium">{t("voicePasteKey")}</Text>
                  </Button>
                  <Button testID="toggle-voice-key-mask" hitSlop={6} onPress={() => showPlainKey.set(!showPlainKey())} class="min-h-9 px-2.5 rounded-lg border border-border bg-muted items-center justify-center hover:bg-accent active:opacity-80 transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring">
                    <Text class="text-muted-foreground text-xs font-medium">{showPlainKey() ? t("voiceHideKey") : t("voiceShowKey")}</Text>
                  </Button>
                </View>
              </View>
              <Input
                testID="voice-key"
                accessibilityLabel="API Key"
                value={voiceKey()}
                onChange={(e) => {
                  abortActiveProbe();
                  voiceKey.set(e.value);
                  keyError.set("");
                  draftVerified.set(false);
                }}
                masked={!showPlainKey()}
                placeholder={t("enterProviderKey", { provider: props.store.voiceProviderLabel() })}
                autoCorrect={false}
                autoCapitalize="none"
                maxLength={8192}
                onSubmit={saveVoiceKey}
                class="min-h-11 rounded-xl border border-input bg-background px-3.5 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
              />
              <If when={Boolean(inlineVoiceError())}>
                <Text role="alert" testID="voice-test-error" class="text-destructive text-xs">
                  {inlineVoiceError()}
                </Text>
              </If>
              <View class="flex-row items-center justify-end gap-2">
                <ActionButton
                  label={t("cancel")}
                  compact={true}
                  onPress={() => {
                    abortActiveProbe();
                    replacingKey.set(false);
                    editingKey.set(false);
                    voiceKey.set("");
                    showPlainKey.set(false);
                    keyError.set("");
                    draftVerified.set(false);
                  }}
                />
                <ActionButton
                  label={testingKey() ? t("testingConnection") : t("testConnection")}
                  testID="test-voice-btn"
                  kind="quiet"
                  compact={true}
                  busy={testingKey()}
                  disabled={!props.store.ready() || savingKey() || testingKey() || !voiceKey().trim()}
                  onPress={() => void testVoiceConnection(false)}
                />
                <ActionButton
                  label={saveKeyButtonLabel()}
                  testID="save-voice-btn"
                  kind="primary"
                  compact={true}
                  busy={savingKey()}
                  disabled={!props.store.ready() || savingKey() || !voiceKey().trim()}
                  onPress={() => void saveVoiceKey()}
                />
              </View>
            </View>
          </If>
        </View>
      </If>

      {/* Section 2: Voice Timbre & Inline Audition */}
      <View class="border-t border-border pt-2 gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text role="header" class="text-foreground text-sm font-bold">{t("voiceTimbreSection")}</Text>
          <Button
            testID="edit-voice-id"
            hitSlop={8}
            disabled={!props.store.ready()}
            onPress={() => {
              if (editingVoice()) {
                editingVoice.set(false);
                voiceModeTab.set("preset");
                voiceError.set("");
              } else {
                const saved = props.store.voiceId();
                const providerId = props.store.voiceProviderId();
                voiceModeTab.set("custom");
                voiceIdDraft.set(voicePresetForProvider(providerId, saved) ? "" : saved);
                voiceError.set("");
                editingVoice.set(true);
              }
            }}
            class="min-h-7 px-2 rounded-lg flex-row items-center gap-1 active:bg-muted disabled:opacity-40"
          >
            <Text class="text-muted-foreground text-xs font-medium" style={{ numberOfLines: 1, maxWidth: 160 }}>
              {editingVoice()
                ? t("voiceCollapseAction")
                : voicePresetForProvider(props.store.voiceProviderId(), props.store.voiceId())
                  ? t("voiceCustomize")
                  : currentTimbreSummary()}
            </Text>
          </Button>
        </View>

        <View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0">
            <SelectField
              accessibilityLabel={t("voiceOutputVoice")}
              testID="voice-preset-select"
              compact={true}
              disabled={!props.store.ready()}
              items={[
                ...voicePresetsForProvider(props.store.voiceProviderId()).map((voice) => ({
                  value: voice.id,
                  title: t(voice.name),
                  group: t(voice.group),
                })),
                { value: "custom", title: t("voiceUseCustomId"), group: t("voiceCustomPresetGroup") },
              ]}
              value={
                editingVoice() && voiceModeTab() === "custom"
                  ? "custom"
                  : voicePresetForProvider(props.store.voiceProviderId(), props.store.voiceId())
                    ? props.store.voiceId() || providerDefaultVoiceId()
                    : "custom"
              }
              onChange={(id) => {
                if (id === "custom") {
                  voiceModeTab.set("custom");
                  voiceIdDraft.set(voicePresetForProvider(props.store.voiceProviderId(), props.store.voiceId()) ? "" : props.store.voiceId());
                  voiceError.set("");
                  editingVoice.set(true);
                  return;
                }
                const nextId = id === providerDefaultVoiceId() ? "" : id;
                void (async () => {
                  try {
                    if (isPreviewing() && active()) props.store.stopVoice();
                    await props.store.configureVoiceId(nextId);
                    voiceModeTab.set("preset");
                    voiceIdDraft.set(id);
                    voiceError.set("");
                    editingVoice.set(false);
                  } catch (cause) {
                    voiceError.set(nativeErrorReason(cause) || "@looi:couldNotSaveSpeakerId");
                  }
                })();
              }}
            />
          </View>
          <Button
            testID="preview-voice-btn"
            hitSlop={6}
            disabled={
              !props.store.ready() ||
              (!props.store.voiceConfigured() && !isPreviewing()) ||
              (!isPreviewing() && editingVoice() && voiceModeTab() === "custom" && !voiceIdDraft().trim())
            }
            onPress={handlePreviewVoice}
            class="min-h-9 px-3 rounded-xl border border-border bg-muted flex-row items-center justify-center gap-1.5 shrink-0 active:bg-card focus:border-ring disabled:opacity-35"
          >
            <VoiceInlineIcon kind={isPreviewing() && active() ? "stop" : "play"} tone="foreground" size={11} />
            <Text class="text-foreground text-xs font-semibold">
              {isPreviewing() && active() ? t("voiceStopPreview") : inConversation() ? t("voiceEndAndPreview") : t("voicePreviewBtn")}
            </Text>
          </Button>
        </View>

        <If when={!editingVoice() && Boolean(voiceError())}>
          <Text role="alert" class="text-destructive text-xs">{translateMessage(voiceError())}</Text>
        </If>

        <If when={editingVoice()}>
          <View class="rounded-xl border border-border bg-background p-3 gap-2.5">
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-muted-foreground text-xs font-medium">{t("speakerId")}</Text>
                <Button testID="paste-voice-id-btn" hitSlop={6} onPress={() => void pasteSpeakerIdFromClipboard()} class="min-h-8 px-2.5 rounded-lg border border-border bg-card items-center justify-center active:bg-muted">
                  <Text class="text-foreground text-xs font-medium">{t("voicePasteKey")}</Text>
                </Button>
              </View>
              <Input
                testID="voice-id"
                accessibilityLabel={t("speakerId")}
                value={voiceIdDraft()}
                onChange={(e) => { voiceModeTab.set("custom"); voiceIdDraft.set(e.value); voiceError.set(""); }}
                placeholder={t("enterAClonedSpeakerIdEgS")}
                autoCorrect={false}
                autoCapitalize="none"
                maxLength={256}
                onSubmit={saveVoiceId}
                class="min-h-11 rounded-xl border border-input bg-card px-3.5 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
              />
            </View>
            <If when={voiceError()}>
              <Text role="alert" class="text-destructive text-xs">{translateMessage(voiceError())}</Text>
            </If>
            <View class="flex-row flex-wrap items-center justify-end gap-2">
              <If when={Boolean(props.store.voiceId()) && props.store.voiceId() !== providerDefaultVoiceId()}>
                <ActionButton
                  label={t("resetToDefault")}
                  testID="restore-voice-id-btn"
                  compact={true}
                  onPress={() => {
                    void (async () => {
                      try {
                        await props.store.configureVoiceId("");
                        voiceIdDraft.set("");
                        voiceModeTab.set("preset");
                        voiceError.set("");
                        editingVoice.set(false);
                        props.store.notify("@looi:voiceSpeakerSavedToast");
                      } catch (cause) {
                        voiceError.set(nativeErrorReason(cause) || "@looi:couldNotSaveSpeakerId");
                      }
                    })();
                  }}
                />
              </If>
              <ActionButton
                label={t("cancel")}
                testID="cancel-voice-id"
                compact={true}
                onPress={() => { editingVoice.set(false); voiceModeTab.set("preset"); voiceIdDraft.set(""); voiceError.set(""); }}
              />
              <ActionButton
                label={t("voiceSaveSelection")}
                testID="save-voice-id-btn"
                kind={editingKey() || replacingKey() || !props.store.voiceConfigured() ? "quiet" : "primary"}
                compact={true}
                busy={savingVoiceId()}
                disabled={
                  !props.store.ready() ||
                  savingVoiceId() ||
                  !voiceIdDraft().trim() ||
                  voiceIdDraft().trim() === (props.store.voiceId() || providerDefaultVoiceId())
                }
                onPress={() => void saveVoiceId()}
              />
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

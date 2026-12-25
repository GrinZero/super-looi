import { signal, Text, View } from "nsh";
import { Button, Input, Switch } from "nsh/base";
import {
  LOCAL_TTS_LANGUAGES,
  LOCAL_TTS_PACKS,
  localTtsVoiceById,
  localTtsVoicesForLanguage,
  type LocalTtsLanguageCode,
  type LocalTtsPackId,
} from "../generated/looi-ui-shared.js";
import { t } from "../i18n";
import type { createAppStore } from "../store";
import { ActionButton, SelectField } from "./Controls";

const SPEED_OPTIONS = [
  { value: "0.85", title: "0.85x" },
  { value: "1", title: "1.0x" },
  { value: "1.15", title: "1.15x" },
  { value: "1.3", title: "1.3x" },
];

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Section 4 of VoiceSpaceView: on-device sherpa-onnx TTS pack management, voice selection, and audition. */
export function LocalTtsSection(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const customSidDraft = signal<string | null>(null);
  const studentConfigOpen = signal(false);
  const studentUrlDraft = signal<string | null>(null);
  const studentTokenDraft = signal("");
  const tts = () => props.store.localTtsState();
  const prefs = () => tts().preferences;
  const active = () => tts().phase === "loading" || tts().phase === "speaking";

  const selectedVoice = () => localTtsVoiceById(prefs().voiceId);
  const showCustomZhSid = () =>
    prefs().language === "zh" && selectedVoice()?.packId === "zh-vits-theresa";

  const statusBadgeText = () => {
    const current = tts();
    if (current.phase === "loading") return t("localTtsStatusLoading");
    if (current.phase === "speaking") return t("localTtsStatusSpeaking");
    if (current.download.active) return t("localTtsStatusDownloading");
    if (!current.supported) return t("localTtsMobileOnlyBadge");
    if (!current.ready) return t("localTtsStatusMissing");
    if (current.model.loaded) return t("localTtsStatusLoaded");
    return t("localTtsStatusReady");
  };

  const statusDotClass = () => {
    const current = tts();
    if (current.error) return "w-2 h-2 rounded-full bg-destructive shrink-0";
    if (current.phase === "loading" || current.download.active) {
      return "w-2 h-2 rounded-full bg-warning shrink-0";
    }
    if (current.phase === "speaking" || current.ready) {
      return "w-2 h-2 rounded-full bg-verified shrink-0";
    }
    return "w-2 h-2 rounded-full bg-border shrink-0";
  };

  const packTitle = (packId: LocalTtsPackId): string => {
    if (packId === "zh-vits-theresa") return t("localTtsPackZhTitle");
    if (packId === "supertonic-3-int8") return t("localTtsPackMultiTitle");
    return t("localTtsPackStudentTitle");
  };

  const packSubtitle = (packId: LocalTtsPackId): string => {
    const current = tts().packs.find((p) => p.id === packId);
    const spec = LOCAL_TTS_PACKS.find((p) => p.id === packId);
    if (packId === "looi-vits-zh") {
      if (current?.manifestError) return current.manifestError;
      if (current?.installed && current.complete) {
        const name = current.manifestName || "looi-vits-zh";
        const langs = current.manifestLanguages?.length
          ? ` · ${current.manifestLanguages.map((l) => l.toUpperCase()).join("/")}`
          : "";
        return `${name}${langs} · ${formatMegabytes(current.bytesOnDisk)}`;
      }
      return t("localTtsPackStudentHint");
    }
    const langs = spec?.languages.map((l) => l.toUpperCase()).join(" / ") ?? "";
    const sizeText =
      current?.installed && current.bytesOnDisk > 0
        ? formatMegabytes(current.bytesOnDisk)
        : `~${formatMegabytes(spec?.approxBytes ?? 0)}`;
    return `${langs} · ${sizeText}`;
  };

  const downloadProgressText = (packId: LocalTtsPackId): string => {
    const dl = tts().download;
    if (!dl.active || dl.packId !== packId) return "";
    if (dl.stage === "extracting") return t("localTtsExtracting");
    if (dl.totalBytes > 0) {
      const pct = Math.min(100, Math.round((dl.downloadedBytes / dl.totalBytes) * 100));
      return `${pct}% · ${formatMegabytes(dl.downloadedBytes)}`;
    }
    return formatMegabytes(dl.downloadedBytes);
  };

  const applyCustomZhSid = () => {
    const raw = (
      customSidDraft() ??
      (prefs().customZhSid !== null ? String(prefs().customZhSid) : "")
    ).trim();
    if (!raw) {
      props.store.configureLocalTts({ customZhSid: null });
      customSidDraft.set(null);
      return;
    }
    if (!/^\d+$/.test(raw)) {
      props.store.notify(t("localTtsCustomSidInvalid"));
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 803) {
      props.store.notify(t("localTtsCustomSidInvalid"));
      return;
    }
    props.store.configureLocalTts({ customZhSid: parsed });
    customSidDraft.set(null);
  };

  const downloadStudentPack = () => {
    if (!props.store.ready() || tts().download.active) return;
    const rawUrl = (studentUrlDraft() ?? prefs().studentPackUrl ?? "").trim();
    if (!rawUrl || !(rawUrl.startsWith("https://") || rawUrl.startsWith("http://"))) {
      props.store.notify(t("localTtsStudentUrlInvalid"));
      return;
    }
    const rawToken = studentTokenDraft().trim();
    studentUrlDraft.set(null);
    studentTokenDraft.set("");
    void props.store.installLocalTtsPack("looi-vits-zh", {
      url: rawUrl,
      ...(rawToken ? { bearerToken: rawToken } : {}),
    });
  };

  return (
    <View
      testID="local-tts-section"
      class="border-t border-border pt-2.5 gap-2"
    >
      {/* Header & Runtime Status Capsule */}
      <View class="flex-row items-center justify-between gap-2">
        <Text role="header" class="text-foreground text-sm font-bold">
          {t("localTtsSectionTitle")}
        </Text>
        <View
          testID="local-tts-status-badge"
          class="px-2.5 py-1 rounded-full bg-muted border border-border flex-row items-center gap-1.5"
        >
          <View class={statusDotClass()} />
          <Text class="text-foreground text-xs font-medium">
            {statusBadgeText()}
          </Text>
        </View>
      </View>

      {/* Auto Read LLM Replies Switch */}
      <View class="min-h-9 rounded-xl border border-border bg-muted px-3 py-1 flex-row items-center justify-between gap-3">
        <Text
          class="text-foreground text-xs font-semibold flex-1"
          style={{ numberOfLines: 1 }}
        >
          {t("localTtsReadRepliesToggle")}
        </Text>
        <Switch
          testID="local-tts-read-replies-toggle"
          accessibilityLabel={t("localTtsReadRepliesToggle")}
          checked={prefs().readRepliesAloud}
          hitSlop={10}
          onChange={(ev) =>
            props.store.configureLocalTts({ readRepliesAloud: ev.checked })
          }
          class="flex-row items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-muted disabled:opacity-40"
          trackClass="w-11 h-6 rounded-full bg-border border border-border p-0.5 justify-center transition-colors duration-150 motion-reduce:transition-none checked:bg-verified checked:border-verified"
          thumbClass="w-5 h-5 rounded-full bg-card transition-transform duration-150 motion-reduce:transition-none checked:translate-x-5"
        />
      </View>

      {/* Auto-Switch Language by Text Toggle */}
      <View class="min-h-9 rounded-xl border border-border bg-muted px-3 py-1 flex-row items-center justify-between gap-3">
        <Text
          class="text-foreground text-xs font-semibold flex-1"
          style={{ numberOfLines: 1 }}
        >
          {t("localTtsAutoLanguageToggle")}
        </Text>
        <Switch
          testID="local-tts-auto-language-toggle"
          accessibilityLabel={t("localTtsAutoLanguageToggle")}
          checked={prefs().autoLanguage}
          hitSlop={10}
          onChange={(ev) =>
            props.store.configureLocalTts({ autoLanguage: ev.checked })
          }
          class="flex-row items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-muted disabled:opacity-40"
          trackClass="w-11 h-6 rounded-full bg-border border border-border p-0.5 justify-center transition-colors duration-150 motion-reduce:transition-none checked:bg-verified checked:border-verified"
          thumbClass="w-5 h-5 rounded-full bg-card transition-transform duration-150 motion-reduce:transition-none checked:translate-x-5"
        />
      </View>

      {/* Language & Voice Selectors */}
      <View class="flex-row items-center gap-2">
        <View class="flex-1 min-w-0">
          <SelectField
            testID="local-tts-language-select"
            accessibilityLabel={t("localTtsLanguageLabel")}
            compact={true}
            disabled={!props.store.ready()}
            items={LOCAL_TTS_LANGUAGES.map((lang) => ({
              value: lang.code,
              title: lang.nativeLabel,
            }))}
            value={prefs().language}
            onChange={(value) => {
              props.store.configureLocalTts({
                language: value as LocalTtsLanguageCode,
              });
            }}
          />
        </View>
        <View class="flex-1 min-w-0">
          <SelectField
            testID="local-tts-voice-select"
            accessibilityLabel={t("localTtsVoiceLabel")}
            compact={true}
            disabled={!props.store.ready()}
            items={localTtsVoicesForLanguage(prefs().language).map((voice) => {
              const studentName =
                voice.packId === "looi-vits-zh"
                  ? tts().packs.find((p) => p.id === "looi-vits-zh")?.manifestName
                  : null;
              return {
                value: voice.id,
                title: studentName || voice.label,
              };
            })}
            value={prefs().voiceId}
            onChange={(value) => {
              props.store.configureLocalTts({ voiceId: value });
            }}
          />
        </View>
      </View>

      {/* Speed & Audition Controls */}
      <View class="flex-row items-center gap-2">
        <View class="w-28 shrink-0">
          <SelectField
            testID="local-tts-speed-select"
            accessibilityLabel={t("localTtsSpeedLabel")}
            compact={true}
            disabled={!props.store.ready()}
            items={SPEED_OPTIONS}
            value={String(prefs().speed)}
            onChange={(value) => {
              const parsed = Number.parseFloat(value);
              if (Number.isFinite(parsed)) {
                props.store.configureLocalTts({ speed: parsed });
              }
            }}
          />
        </View>
        <Button
          testID="local-tts-preview-btn"
          hitSlop={6}
          disabled={!props.store.ready() || (!active() && !tts().ready)}
          onPress={() => {
            if (active()) {
              props.store.stopLocalTts();
            } else {
              void props.store.previewLocalTts();
            }
          }}
          class={
            active()
              ? "flex-1 min-h-11 px-3 rounded-xl border border-border bg-primary flex-row items-center justify-center transition-colors duration-150 motion-reduce:transition-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-35"
              : "flex-1 min-h-11 px-3 rounded-xl border border-border bg-muted flex-row items-center justify-center transition-colors duration-150 motion-reduce:transition-none active:bg-card focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:opacity-35"
          }
        >
          <Text
            class={
              active()
                ? "text-primary-foreground text-xs font-semibold"
                : "text-foreground text-xs font-semibold"
            }
          >
            {active() ? t("localTtsStopPreviewBtn") : t("localTtsPreviewBtn")}
          </Text>
        </Button>
      </View>

      {/* Optional Chinese VITS Custom Speaker ID (0-803) */}
      <If when={showCustomZhSid()}>
        <View class="flex-row items-center gap-2">
          <Input
            testID="local-tts-custom-sid"
            accessibilityLabel={t("localTtsCustomSidPlaceholder")}
            value={
              customSidDraft() ??
              (prefs().customZhSid !== null ? String(prefs().customZhSid) : "")
            }
            onChange={(e) => customSidDraft.set(e.value)}
            placeholder={t("localTtsCustomSidPlaceholder")}
            autoCorrect={false}
            autoCapitalize="none"
            maxLength={4}
            onSubmit={applyCustomZhSid}
            class="flex-1 min-h-11 py-2 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
          />
          <ActionButton
            testID="local-tts-apply-sid-btn"
            label={t("localTtsApplySidBtn")}
            compact={true}
            disabled={!props.store.ready()}
            onPress={applyCustomZhSid}
          />
        </View>
      </If>

      {/* Performance Readout (First Chunk Latency & RTF) */}
      <If when={tts().lastFirstChunkMs !== null}>
        <Text
          testID="local-tts-metrics"
          class="text-muted-foreground text-xs font-mono"
        >
          {t("localTtsMetricsLine", {
            firstMs: Math.round(tts().lastFirstChunkMs ?? 0),
            synthMs: Math.round(tts().lastSynthMs ?? 0),
            rtf: (tts().lastRtf ?? 0).toFixed(2),
          })}
        </Text>
      </If>

      {/* Structured Native Error Banner */}
      <If when={Boolean(tts().error)}>
        <Text
          testID="local-tts-error"
          role="alert"
          class="text-destructive text-xs"
        >
          {`[${tts().error?.code ?? "ERR"}] ${tts().error?.reason ?? ""}`}
        </Text>
      </If>

      {/* Model Packs Management List */}
      <View class="rounded-xl border border-border bg-background overflow-hidden">
        {LOCAL_TTS_PACKS.map((spec, index) => {
          const packStatus = () =>
            tts().packs.find((item) => item.id === spec.id);
          const isDownloadingThis = () =>
            tts().download.active && tts().download.packId === spec.id;
          const isInstalled = () =>
            Boolean(packStatus()?.installed && packStatus()?.complete && !packStatus()?.manifestError);

          return (
            <View
              testID={`local-tts-pack-${spec.id}`}
              class={index === 0 ? "px-3 py-2 gap-2" : "px-3 py-2 border-t border-border gap-2"}
            >
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text
                    class="text-foreground text-xs font-semibold"
                    style={{ numberOfLines: 1 }}
                  >
                    {packTitle(spec.id)}
                  </Text>
                  <Text
                    class={
                      spec.id === "looi-vits-zh" && !isDownloadingThis() && !isInstalled()
                        ? "text-muted-foreground text-xs"
                        : "text-muted-foreground text-xs font-mono"
                    }
                    style={{ numberOfLines: 1 }}
                  >
                    {isDownloadingThis()
                      ? downloadProgressText(spec.id)
                      : packSubtitle(spec.id)}
                  </Text>
                </View>

                <If
                  when={isDownloadingThis()}
                  else={
                    <If
                      when={isInstalled()}
                      else={
                        <If
                          when={Boolean(spec.downloadUrl)}
                          else={
                            <View class="flex-row items-center gap-1.5 shrink-0">
                              <ActionButton
                                testID="local-tts-student-config-toggle"
                                label={t("localTtsStudentSourceBtn")}
                                compact={true}
                                disabled={!props.store.ready() || tts().download.active}
                                onPress={() => studentConfigOpen.set(!studentConfigOpen())}
                              />
                              <ActionButton
                                testID="local-tts-refresh-packs"
                                label={t("localTtsRefreshBtn")}
                                compact={true}
                                disabled={!props.store.ready()}
                                onPress={() => props.store.refreshLocalTts()}
                              />
                            </View>
                          }
                        >
                          <ActionButton
                            testID={`local-tts-download-${spec.id}`}
                            label={t("localTtsDownloadBtn")}
                            compact={true}
                            disabled={
                              !props.store.ready() || tts().download.active
                            }
                            onPress={() =>
                              void props.store.installLocalTtsPack(spec.id)
                            }
                          />
                        </If>
                      }
                    >
                      <View class="flex-row items-center gap-2 shrink-0">
                        <Text class="text-verified text-xs font-medium">
                          {t("localTtsInstalledBadge")}
                        </Text>
                        <If when={spec.id === "looi-vits-zh"}>
                          <ActionButton
                            testID="local-tts-student-config-toggle"
                            label={t("localTtsStudentSourceBtn")}
                            compact={true}
                            disabled={!props.store.ready() || tts().download.active}
                            onPress={() => studentConfigOpen.set(!studentConfigOpen())}
                          />
                        </If>
                        <ActionButton
                          testID={`local-tts-remove-${spec.id}`}
                          label={t("localTtsRemoveBtn")}
                          kind="danger"
                          compact={true}
                          disabled={!props.store.ready() || tts().download.active}
                          onPress={() =>
                            void props.store.removeLocalTtsPack(spec.id)
                          }
                        />
                      </View>
                    </If>
                  }
                >
                  <ActionButton
                    testID="local-tts-cancel-download"
                    label={t("cancel")}
                    kind="danger"
                    compact={true}
                    onPress={() => props.store.cancelLocalTtsDownload()}
                  />
                </If>
              </View>

              <If when={spec.id === "looi-vits-zh" && studentConfigOpen()}>
                <View
                  testID="local-tts-student-config"
                  class="gap-1.5 pt-1 border-t border-border"
                >
                  <Input
                    testID="local-tts-student-url"
                    accessibilityLabel={t("localTtsStudentUrlPlaceholder")}
                    value={studentUrlDraft() ?? prefs().studentPackUrl ?? ""}
                    onChange={(e) => studentUrlDraft.set(e.value)}
                    placeholder={t("localTtsStudentUrlPlaceholder")}
                    autoCorrect={false}
                    autoCapitalize="none"
                    onSubmit={downloadStudentPack}
                    class="min-h-11 py-2 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <View class="flex-row items-center gap-2">
                    <Input
                      testID="local-tts-student-token"
                      accessibilityLabel={t("localTtsStudentTokenPlaceholder")}
                      value={studentTokenDraft()}
                      onChange={(e) => studentTokenDraft.set(e.value)}
                      masked={true}
                      placeholder={
                        tts().studentPackHasToken
                          ? t("localTtsStudentTokenSavedPlaceholder")
                          : t("localTtsStudentTokenPlaceholder")
                      }
                      autoCorrect={false}
                      autoCapitalize="none"
                      onSubmit={downloadStudentPack}
                      class="flex-1 min-h-11 py-2 rounded-xl border border-input bg-card px-3 text-foreground text-xs font-mono focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    <ActionButton
                      testID="local-tts-download-looi-vits-zh"
                      label={isInstalled() ? t("localTtsUpdateBtn") : t("localTtsDownloadBtn")}
                      compact={true}
                      disabled={!props.store.ready() || tts().download.active}
                      onPress={downloadStudentPack}
                    />
                  </View>
                </View>
              </If>
            </View>
          );
        })}
      </View>

      {/* Active Resident Model Footer */}
      <If when={tts().model.loaded}>
        <View class="flex-row items-center justify-between gap-2 pt-0.5">
          <Text
            class="text-muted-foreground text-xs font-mono flex-1 min-w-0"
            style={{ numberOfLines: 1 }}
          >
            {t("localTtsLoadedModelInfo", {
              packId: tts().model.packId,
              rate: tts().model.sampleRate,
            })}
          </Text>
          <ActionButton
            testID="local-tts-unload-btn"
            label={t("localTtsUnloadBtn")}
            compact={true}
            disabled={!props.store.ready()}
            onPress={() => void props.store.unloadLocalTtsModel()}
          />
        </View>
      </If>
    </View>
  );
}

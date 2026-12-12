import { t } from "../i18n";
import { Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import type { CascadedModelCardSnapshot, CascadedModelId } from "../generated/looi-runtime.js";
import { LoadingIndicator } from "./Controls";

function formatDecimalMB(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** Independent on-demand download card for a local cascaded ASR model (SenseVoice or Zipformer). */
export function CascadedModelCard(props: {
  modelId: CascadedModelId;
  card: CascadedModelCardSnapshot | undefined;
  requiredForLocalAsr: boolean;
  hasCloudAsrKey: boolean;
  busyAction: boolean;
  onDownload: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const defaultTotal = () => (props.modelId === "sensevoice" ? 241_357_257 : 198_270_793);
  const title = () =>
    props.modelId === "sensevoice" ? t("voiceCascadedAsrTitle") : t("voiceCascadedCaptionsTitle");
  const techName = () =>
    props.modelId === "sensevoice" ? "SenseVoiceSmall INT8" : "Streaming Zipformer";
  const description = () =>
    props.modelId === "sensevoice" ? t("cascadedModelSensevoiceDesc") : t("cascadedModelZipformerDesc");

  const isLoading = () => props.card === undefined;
  const state = () => props.card?.state ?? "not_installed";
  const installedBytes = () => props.card?.installedBytes ?? 0;
  const totalBytes = () => props.card?.totalBytes ?? defaultTotal();

  const confirmDelete = async () => {
    const result = await AlertDialog.show({
      title: t("voiceConfirmDeleteModelTitle", { name: title() }),
      description: t("voiceConfirmDeleteModelBody", { size: formatDecimalMB(totalBytes()) }),
      actions: [
        { id: "cancel", label: t("cancel"), role: "cancel" },
        { id: "confirm", label: t("voiceConfirmDeleteModelConfirm"), role: "destructive" },
      ],
    });
    if (result.action === "confirm") {
      props.onDelete();
    }
  };
  const percent = () => {
    const p = props.card?.progress?.percent;
    if (typeof p === "number") return Math.max(0, Math.min(100, p));
    const total = totalBytes();
    if (total <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((installedBytes() / total) * 1000) / 10));
  };

  const statusText = () => {
    switch (state()) {
      case "ready":
        return t("cascadedModelStateReady");
      case "verifying":
        return t("modelVerifying");
      case "downloading":
        return `${t("cascadedModelStateDownloading")} ${percent().toFixed(0)}%`;
      case "partial":
        return `${t("cascadedModelStatePartial")} · ${formatDecimalMB(installedBytes())}`;
      default:
        return t("cascadedModelStateNotInstalled");
    }
  };

  const statusBadgeClass = () => {
    switch (state()) {
      case "ready":
        return "px-2 py-0.5 rounded-full border border-verified/30 bg-verified/15";
      case "downloading":
      case "verifying":
        return "px-2 py-0.5 rounded-full border border-warning/40 bg-warning/15";
      default:
        return "px-2 py-0.5 rounded-full border border-border bg-muted";
    }
  };

  const statusTextClass = () => {
    switch (state()) {
      case "ready":
        return "text-verified text-xs font-semibold tabular-nums";
      case "downloading":
      case "verifying":
        return "text-warning text-xs font-semibold tabular-nums";
      default:
        return "text-muted-foreground text-xs font-medium tabular-nums";
    }
  };

  const lastError = () => props.card?.lastError;
  const showNeedsSensevoicePrompt = () =>
    !isLoading() &&
    props.modelId === "sensevoice" &&
    props.requiredForLocalAsr &&
    state() !== "ready" &&
    !props.hasCloudAsrKey;

  return (
    <View
      testID={`cascaded-model-card-${props.modelId}`}
      class="rounded-xl border border-border bg-background p-3 gap-2"
    >
      {/* Header Row */}
      <View class="flex-row items-start justify-between gap-2">
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Text class="text-foreground text-xs font-bold">{title()}</Text>
            <View class="px-1.5 py-0.5 rounded bg-muted border border-border">
              <Text class="text-muted-foreground text-xs">
                {props.modelId === "sensevoice"
                  ? t("cascadedModelRequiredBadge")
                  : t("cascadedModelOptionalBadge")}
              </Text>
            </View>
          </View>
          <Text class="text-muted-foreground text-xs">{description()}</Text>
        </View>
        <If
          when={!isLoading()}
          else={<LoadingIndicator inline={true} label={t("modelLoadingList")} />}
        >
          <View class={statusBadgeClass()}>
            <Text testID={`cascaded-model-status-${props.modelId}`} class={statusTextClass()}>
              {statusText()}
            </Text>
          </View>
        </If>
      </View>

      {/* Guidance Prompt for Local ASR SenseVoice */}
      <If when={showNeedsSensevoicePrompt()}>
        <View
          testID="cascaded-sensevoice-required-prompt"
          class="rounded-lg border border-warning/40 bg-warning/15 px-2.5 py-1.5"
        >
          <Text class="text-warning text-xs font-medium">
            {t("cascadedAsrNeedModelOrCloudPrompt")}
          </Text>
        </View>
      </If>

      {/* Progress Bar & Bytes */}
      <If when={state() === "downloading" || state() === "verifying" || state() === "partial"}>
        <View class="gap-1">
          <View class="flex-row items-center justify-between gap-2">
            <If when={Boolean(props.card?.progress?.file)} else={<View class="flex-1" />}>
              <Text class="text-muted-foreground text-xs font-mono tabular-nums flex-1 min-w-0" style={{ numberOfLines: 1 }}>
                {t("cascadedModelFileProgress", {
                  index: props.card!.progress!.fileIndex + 1,
                  count: props.card!.progress!.fileCount,
                  file: props.card!.progress!.file,
                })}
              </Text>
            </If>
            <Text class="text-foreground text-xs font-mono tabular-nums shrink-0">
              {`${formatDecimalMB(installedBytes())} / ${formatDecimalMB(totalBytes())}`}
            </Text>
          </View>
          <View class="h-1.5 w-full rounded-full bg-muted overflow-hidden">
            <View
              class="h-full rounded-full bg-primary"
              style={{ width: `${percent()}%` }}
            />
          </View>
        </View>
      </If>

      {/* Exact Stage/Code Error Display */}
      <If when={Boolean(lastError())}>
        <Text
          testID={`cascaded-model-error-${props.modelId}`}
          role="alert"
          class="text-destructive text-xs font-mono"
        >
          {t("cascadedModelErrorLine", {
            stage: lastError()!.stage,
            code: lastError()!.code
              ? ` · ${lastError()!.code}${lastError()!.statusCode ? ` (HTTP ${lastError()!.statusCode})` : ""}`
              : "",
            message: lastError()!.message,
          })}
        </Text>
      </If>

      {/* Footer Metadata + Independent Actions */}
      <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
        <Text class="text-muted-foreground text-xs font-mono tabular-nums" style={{ numberOfLines: 1 }}>
          {`${techName()} · ~${formatDecimalMB(totalBytes())}`}
        </Text>
        <If when={!isLoading()}>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={state() === "ready" || state() === "partial"}>
              <Button
                testID={`cascaded-model-delete-${props.modelId}`}
                hitSlop={4}
                disabled={props.busyAction}
                onPress={() => void confirmDelete()}
                class="min-h-9 px-3 rounded-lg border border-destructive/40 bg-card items-center justify-center active:opacity-70 disabled:opacity-40"
              >
                <Text class="text-destructive text-xs font-medium">{t("cascadedModelDeleteBtn")}</Text>
              </Button>
            </If>
            <If when={state() === "downloading" || state() === "verifying"}>
              <Button
                testID={`cascaded-model-cancel-${props.modelId}`}
                hitSlop={4}
                onPress={props.onCancel}
                class="min-h-9 px-3 rounded-lg border border-border bg-card items-center justify-center active:bg-muted"
              >
                <Text class="text-foreground text-xs font-medium">{t("cascadedModelCancelBtn")}</Text>
              </Button>
            </If>
            <If when={state() === "not_installed" || state() === "partial"}>
              <Button
                testID={`cascaded-model-download-${props.modelId}`}
                hitSlop={4}
                disabled={props.busyAction}
                onPress={props.onDownload}
                class="min-h-9 px-3 rounded-lg bg-primary items-center justify-center active:opacity-80 disabled:opacity-40"
              >
                <Text class="text-primary-foreground text-xs font-semibold">
                  {state() === "partial" ? t("cascadedModelResumeBtn") : t("cascadedModelDownloadBtn")}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

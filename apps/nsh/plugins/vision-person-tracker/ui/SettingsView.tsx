import {
  Canvas,
  cleanup,
  computed,
  createMotion,
  effect,
  lifecycle,
  reduceMotion,
  Scroll,
  Text,
  token,
  View,
  windowSize,
} from "nsh";
import { t } from "../../../i18n";
import { ActionButton } from "../../../ui/Controls";
import { DeviceCameraPreview } from "../../../ui/DeviceCameraPreview";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  SmoothedPersonTarget,
  VisionPersonTrackerCommand,
  VisionPersonTrackerState,
} from "../contracts";
import { VisionCalibrationPanels } from "./VisionCalibrationPanels";

const unmountCloseTokens = new WeakMap<object, number>();

export function VisionPersonTrackerSettingsView(props: {
  ctx: PluginViewContext<VisionPersonTrackerState, VisionPersonTrackerCommand>;
}) {
  const previewReveal = createMotion();
  const viewMountToken = (unmountCloseTokens.get(props.ctx) ?? 0) + 1;
  unmountCloseTokens.set(props.ctx, viewMountToken);

  const wide = () => windowSize().width >= 600;
  const zh = () => props.ctx.locale() === "zh-CN";
  const enabled = () => props.ctx.enabled();
  const busy = () => props.ctx.busy();
  const st = () => props.ctx.state();

  const permission = () => st()?.permission ?? "undetermined";
  const streaming = () => Boolean(st()?.streaming);
  const subscribers = () => st()?.activeSubscribers ?? 0;
  const calibrationOpen = () => Boolean(st()?.calibrationPreviewOpen);
  const previewSessionId = computed(() =>
    calibrationOpen() ? (st()?.previewSessionId ?? null) : null,
  );
  const previewSessionIds = computed(() => {
    const id = previewSessionId();
    return id ? [id] : [];
  });
  const primaryTarget = (): SmoothedPersonTarget | null => st()?.primaryTarget ?? null;

  const errorText = () => {
    const uiErr = props.ctx.uiError();
    if (uiErr) return uiErr;
    const stateErr = st()?.lastError;
    if (stateErr) return stateErr;
    const hostErr = props.ctx.lastError();
    if (hostErr) {
      const code = hostErr.code !== undefined ? ` code=${String(hostErr.code)}` : "";
      return `[stage=${hostErr.stage}${code}] ${hostErr.reason}`;
    }
    return "";
  };

  let revealedSessionId: string | null = null;
  effect(() => {
    const sessionId = previewSessionId();
    if (!sessionId) {
      revealedSessionId = null;
      previewReveal.stop();
      previewReveal.reset();
      return;
    }
    if (revealedSessionId !== sessionId) {
      revealedSessionId = sessionId;
      if (lifecycle() === "active" && !reduceMotion()) {
        void previewReveal.play("fadeIn");
      } else {
        previewReveal.reset();
      }
    }
  });

  cleanup(() => {
    previewReveal.stop();
    const current = props.ctx.state();
    if (!props.ctx.enabled() || !current?.calibrationPreviewOpen) return;
    if (!props.ctx.busy()) {
      void props.ctx.sendCommand({ type: "set_calibration_preview", open: false });
      return;
    }
    setTimeout(() => {
      if (
        unmountCloseTokens.get(props.ctx) === viewMountToken &&
        props.ctx.enabled() &&
        props.ctx.state()?.calibrationPreviewOpen
      ) {
        void props.ctx.sendCommand({ type: "set_calibration_preview", open: false });
      }
    }, 60);
  });

  const permissionDotClass = () => {
    if (!enabled()) return "w-2 h-2 rounded-full bg-subtle-text";
    const p = permission();
    if (p === "granted") return "w-2 h-2 rounded-full bg-verified";
    if (p === "undetermined") return "w-2 h-2 rounded-full bg-warning";
    return "w-2 h-2 rounded-full bg-destructive";
  };

  const permissionLabel = () => {
    const p = permission();
    if (zh()) {
      if (p === "granted") return "系统前摄已授权";
      if (p === "undetermined") return "待授权前置摄像头";
      if (p === "denied") return "前摄权限已被系统拒绝";
      return "当前宿主前摄不可用";
    }
    if (p === "granted") return "Front camera granted";
    if (p === "undetermined") return "Permission undetermined";
    if (p === "denied") return "Camera permission denied";
    return "Front camera unavailable";
  };

  const streamBadgeText = () => {
    if (!enabled()) return zh() ? "已停用" : "Disabled";
    if (!streaming()) return zh() ? "按需待机 · 已熄灯" : "Standby · Off";
    const subCount = subscribers();
    if (subCount > 0) {
      return zh()
        ? `实时采集中 · ${subCount} 路订阅`
        : `Streaming · ${subCount} consumer${subCount === 1 ? "" : "s"}`;
    }
    return zh() ? "本地跟脸采集中" : "Companion Streaming";
  };

  const alignmentHint = () => {
    const target = primaryTarget();
    if (!target) return zh() ? "未锁定人脸" : "No face";
    if (Math.abs(target.offsetX) <= 0.12) {
      return zh() ? "水平已居中" : "Centered";
    }
    return target.offsetX < 0
      ? zh()
        ? "偏左 · 右转"
        : "Left · Turn R"
      : zh()
        ? "偏右 · 左转"
        : "Right · Turn L";
  };

  return (
    <View
      testID="vision-person-tracker-settings"
      class={wide() ? "flex-1 min-h-0 flex-row gap-3.5" : "flex-1 min-h-0 gap-3"}
    >
      {/* Left Column: Permission + Landscape Calibration Viewport */}
      <View class="flex-1 min-w-0 min-h-0 rounded-2xl border border-border bg-card overflow-hidden">
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text
              class="text-foreground text-sm font-bold flex-1 min-w-0"
              role="header"
              style={{ numberOfLines: 1 }}
            >
              {zh() ? "前置相机与取景校准" : "Front Camera & Calibration"}
            </Text>
            <View class="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-muted border border-border shrink-0">
              <View
                class={
                  streaming()
                    ? "w-2 h-2 rounded-full bg-verified"
                    : "w-2 h-2 rounded-full bg-subtle-text"
                }
              />
              <Text testID="vision-stream-status" class="text-muted-foreground text-xs font-medium">
                {streamBadgeText()}
              </Text>
            </View>
          </View>

          <View class="flex-row items-center justify-between gap-2.5 rounded-xl bg-muted border border-border px-2.5 py-1.5">
            <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
              <View class="w-8 h-8 rounded-xl bg-card border border-border items-center justify-center shrink-0">
                <PluginVectorIcon name="eye" tone="foreground" size={16} />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1 }}>
                  {zh() ? "系统前置摄像头" : "Front Camera"}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <View class={permissionDotClass()} />
                  <Text
                    testID="vision-permission-state"
                    class="text-muted-foreground text-xs"
                    style={{ numberOfLines: 1 }}
                  >
                    {permissionLabel()}
                  </Text>
                </View>
              </View>
            </View>

            <If when={permission() !== "granted"}>
              <If
                when={permission() === "denied" && Boolean(props.ctx.openSystemSettings)}
                else={
                  <ActionButton
                    testID="vision-request-permission"
                    compact
                    kind="primary"
                    label={zh() ? "授权相机" : "Grant"}
                    disabled={!enabled() || busy()}
                    onPress={() => {
                      void props.ctx.sendCommand({ type: "request_permission" });
                    }}
                  />
                }
              >
                <ActionButton
                  testID="vision-open-camera-settings"
                  compact
                  kind="primary"
                  label={t("visionOpenCameraSettings")}
                  onPress={() => {
                    void props.ctx.openSystemSettings?.();
                  }}
                />
              </If>
            </If>
          </View>

          <View class="w-full h-32 rounded-xl overflow-hidden border border-border bg-secondary items-center justify-center relative">
            <Each of={previewSessionIds()} key={(id) => id}>
              {(id) => (
                <View class="absolute inset-0" style={previewReveal.style}>
                  <DeviceCameraPreview
                    testID="vision-camera-preview"
                    sessionId={id()}
                    class="absolute inset-0"
                  />
                </View>
              )}
            </Each>

            <Canvas
              accessibilityElementsHidden={true}
              class="absolute inset-0"
              style={{ pointerEvents: "none" }}
              draw={(cx, size) => {
                cx.clearRect(0, 0, size.width, size.height);
                const midX = size.width / 2;
                const midY = size.height / 2;

                cx.strokeStyle = token("border");
                cx.lineWidth = 1;
                cx.beginPath();
                cx.moveTo(midX - 14, midY);
                cx.lineTo(midX + 14, midY);
                cx.moveTo(midX, midY - 14);
                cx.lineTo(midX, midY + 14);
                cx.stroke();

                const target = primaryTarget();
                if (!target || !streaming()) return;

                const cxPos = midX + target.offsetX * (size.width / 2);
                const cyPos = midY + target.offsetY * (size.height / 2);
                const boxW = Math.max(28, target.width * size.width);
                const boxH = Math.max(28, target.height * size.height);
                const aligned = Math.abs(target.offsetX) <= 0.12;

                cx.strokeStyle = token(aligned ? "verified" : "warning");
                cx.lineWidth = 2;
                cx.strokeRect(cxPos - boxW / 2, cyPos - boxH / 2, boxW, boxH);

                cx.fillStyle = token(aligned ? "verified" : "warning");
                cx.beginPath();
                cx.arc(cxPos, cyPos, 3.5, 0, Math.PI * 2);
                cx.fill();
              }}
            />

            <If when={!previewSessionId() && !streaming()}>
              <View class="items-center gap-1.5 px-4">
                <PluginVectorIcon name="eye" tone="muted" size={22} />
                <Text class="text-muted-foreground text-xs font-medium text-center">
                  {zh()
                    ? "无调用时自动关流熄灯，仅在跟脸或校准时开启前摄"
                    : "Camera stays off until face follow or calibration is active"}
                </Text>
              </View>
            </If>
            <If when={!previewSessionId() && streaming()}>
              <View
                class="absolute top-2 left-2.5 px-2 py-0.5 rounded-md bg-card/85 border border-border"
                style={{ pointerEvents: "none" }}
              >
                <Text class="text-muted-foreground text-[11px]">
                  {zh() ? "后台采集中（取景预览未开启）" : "Background capture (preview hidden)"}
                </Text>
              </View>
            </If>
          </View>

          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <View class="flex-row items-center gap-2 shrink-0">
              <ActionButton
                testID="vision-toggle-calibration"
                compact
                kind={calibrationOpen() ? "quiet" : "primary"}
                label={
                  calibrationOpen()
                    ? zh()
                      ? "关闭实时取景校准"
                      : "Stop Calibration"
                    : zh()
                      ? "开启实时取景校准"
                      : "Start Calibration"
                }
                disabled={!enabled() || busy()}
                onPress={() => {
                  void props.ctx.sendCommand({
                    type: "set_calibration_preview",
                    open: !calibrationOpen(),
                  });
                }}
              />
              <ActionButton
                testID="vision-capture-portrait"
                compact
                kind="quiet"
                label={zh() ? "抓拍头像" : "Capture"}
                disabled={!enabled() || busy()}
                onPress={() => {
                  void props.ctx.sendCommand({ type: "capture_portrait" });
                }}
              />
            </View>
            <Text
              testID="vision-alignment-hint"
              class="text-muted-foreground text-xs shrink-0"
              style={{ numberOfLines: 1 }}
            >
              {alignmentHint()}
            </Text>
          </View>
        </Scroll>
      </View>

      <VisionCalibrationPanels
        ctx={props.ctx}
        zh={zh}
        enabled={enabled}
        busy={busy}
        errorText={errorText}
      />
    </View>
  );
}
